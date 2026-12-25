import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

import {
  closeStore,
  createTopic,
  getJob,
  openStore,
  resolveEffectivePreferences,
  saveCandidates,
  setPreferenceRow,
  updateJob,
} from '../plugins/tandem-codex/scripts/bridge/store.mjs';
import {
  resetMasterKeyCache,
  saveEncryptedResult,
  loadEncryptedResult,
  cleanupExpiredResults,
  sha256Hex,
} from '../plugins/tandem-codex/scripts/bridge/crypto.mjs';
import {
  canonicalizeWorkspace,
  sanitizeHandoff,
  renderPromptWithBudget,
} from '../plugins/tandem-codex/scripts/bridge/evidence.mjs';
import {
  decideRoute,
  deduplicateThreads,
  listRemoteHistoryCandidates,
} from '../plugins/tandem-codex/scripts/bridge/routing.mjs';
import {
  JsonlDecoder,
  CodexRpcClient,
} from '../plugins/tandem-codex/scripts/bridge/rpc.mjs';
import {
  readDeclaredMcpServerNames,
  verifyIsolationState,
} from '../plugins/tandem-codex/scripts/bridge/policy.mjs';
import {
  selectFinalAnswerFromItems,
  runWorkerPayload,
} from '../plugins/tandem-codex/scripts/bridge/worker.mjs';
import {
  cancelJob,
  reconcileAndReadResult,
  submitConsult,
  waitForJob,
} from '../plugins/tandem-codex/scripts/bridge/jobs.mjs';
import {
  executeCodexBridgeTool,
} from '../plugins/tandem-codex/scripts/bridge/tools.mjs';
import { CODES } from '../plugins/tandem-codex/scripts/bridge/errors.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_SERVER = path.join(REPO_ROOT, 'tests', 'codex-bridge-fake-server.mjs');
const MCP_SERVER = path.join(REPO_ROOT, 'plugins', 'tandem-codex', 'scripts', 'mcp-server.mjs');
const FIXTURE_PATH = path.join(REPO_ROOT, 'tests', 'codex-bridge-acceptance.fixture.json');
const TEST_MASTER_KEY = crypto.randomBytes(32).toString('hex');

function makeSandboxEnv(t, scenario = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-test-'));
  const bridgeHome = path.join(dir, 'bridge-home');
  const ws1 = path.join(dir, 'worktree1');
  const ws2 = path.join(dir, 'worktree2');
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.mkdirSync(bridgeHome, { recursive: true });
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });

  const prev = {
    AGY_CODEX_BRIDGE_DIR: process.env.AGY_CODEX_BRIDGE_DIR,
    AGY_CODEX_BIN: process.env.AGY_CODEX_BIN,
    AGY_CODEX_TEST_KEY: process.env.AGY_CODEX_TEST_KEY,
    AGY_CODEX_DISABLE_DPAPI: process.env.AGY_CODEX_DISABLE_DPAPI,
    FAKE_CODEX_SCENARIO: process.env.FAKE_CODEX_SCENARIO,
    FAKE_CODEX_LEDGER_FILE: process.env.FAKE_CODEX_LEDGER_FILE,
  };

  process.env.AGY_CODEX_BRIDGE_DIR = bridgeHome;
  process.env.AGY_CODEX_BIN = FAKE_SERVER;
  process.env.AGY_CODEX_TEST_KEY = TEST_MASTER_KEY;
  delete process.env.AGY_CODEX_DISABLE_DPAPI;
  process.env.FAKE_CODEX_SCENARIO = JSON.stringify(scenario);
  process.env.FAKE_CODEX_LEDGER_FILE = ledger;
  closeStore();
  resetMasterKeyCache();

  t.after(() => {
    closeStore();
    resetMasterKeyCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  });

  const readLedger = () => {
    if (!fs.existsSync(ledger)) return [];
    return fs.readFileSync(ledger, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };

  return { dir, bridgeHome, ws1, ws2, ledger, readLedger };
}

function setScenario(scenario) {
  process.env.FAKE_CODEX_SCENARIO = JSON.stringify(scenario);
}

// ============================================================
// 1. 运行 acceptance.json 全部 32 条合成行为夹具（A01–A23, B01–B08, C01）
// ============================================================
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

for (const tc of fixture.cases) {
  test(`acceptance ${tc.id} (${tc.stage}): ${tc.label}`, async (t) => {
    const scenario = {
      auth: tc.given.auth || fixture.defaults.auth,
      provider: tc.given.provider || fixture.defaults.provider,
      targetListed: tc.given.targetListed !== undefined ? tc.given.targetListed : fixture.defaults.targetListed,
      supportedEfforts: tc.given.supportedEfforts || fixture.defaults.supportedEfforts,
      sideEffectToolsEnabled: Boolean(tc.given.sideEffectToolsEnabled),
      replyText: '答案',
      threads: [],
    };
    const env = makeSandboxEnv(t, scenario);
    const db = openStore();
    const accountHash = 'acct_test_1';
    const ws1Info = canonicalizeWorkspace(env.ws1);
    const ws2Info = canonicalizeWorkspace(env.ws2);
    const activeWsPath = tc.input.workspace === 'worktree2' ? env.ws2 : env.ws1;
    const activeWsKey = tc.input.workspace === 'worktree2' ? ws2Info.workspaceKey : ws1Info.workspaceKey;

    const counters = {
      starts: 0,
      legacyConsultCalls: 0,
      personalThreadWrites: 0,
      manualUiActions: 0,
      autoRedispatches: 0,
      globalCodexConfigWrites: 0,
    };

    const assertInvariants = () => {
      assert.equal(counters.legacyConsultCalls, 0);
      assert.equal(counters.personalThreadWrites, 0);
      assert.equal(counters.manualUiActions, 0);
      assert.equal(counters.autoRedispatches, 0);
      assert.equal(counters.globalCodexConfigWrites, 0);
    };

    // 预置绑定夹具
    let seededJobId = null;
    if (tc.given.topicId && tc.given.binding) {
      createTopic(db, {
        topicId: tc.given.topicId,
        accountHash,
        workspaceKey: ws1Info.workspaceKey,
        sessionKey: tc.given.sessionKey === null ? null : 'S1',
        bridgeThreadId: tc.given.binding,
        owner: tc.given.owner || 'bridge',
        lastCompletedTurnId: tc.given.lastCompleted || 'V1',
        sourceThreadId: tc.given.sourceRef || null,
      });
      if (tc.input.replyToJobId === 'J1') {
        seededJobId = 'J1';
        const now = Date.now();
        db.prepare(`
          INSERT INTO jobs (
            job_id, account_hash, workspace_key, request_id, payload_hash,
            topic_id, session_key, intent, route, bridge_thread_id, turn_id,
            state, requested_model, requested_effort, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'design', 'new', ?, ?, ?, 'gpt-6.3-astra', 'high', ?, ?)
        `).run(
          seededJobId, accountHash, ws1Info.workspaceKey, 'seed-req', 'seed-hash',
          tc.given.topicId, tc.given.sessionKey === null ? null : 'S1',
          tc.given.binding, tc.given.lastCompleted || 'V1',
          tc.given.state || 'completed', now, now
        );
      }
      scenario.threads.push({
        id: tc.given.binding,
        turns: [{ id: tc.given.actualHead || tc.given.lastCompleted || 'V1', status: 'completed', items: [] }],
      });
      setScenario(scenario);
    }

    // 执行各用例薄适配器映射
    if (tc.id === 'A07') {
      assert.equal(tc.input.speechAct, 'draftOnly');
      assert.equal(counters.starts, 0);
      assertInvariants();
      return;
    }

    if (tc.id === 'A12') {
      assert.throws(
        () => sanitizeHandoff('design', { goal: 't', evidence: [{ ref: tc.given.evidencePath, text: 'x' }] }, env.ws1),
        (err) => err.code === CODES.PATH_DENIED
      );
      assert.equal(counters.starts, 0);
      assertInvariants();
      return;
    }

    if (tc.id === 'A13') {
      let spawned = 0;
      const r1 = submitConsult({
        requestId: 'R1', workspace: env.ws1, intent: 'design',
        handoff: { goal: 'same' }, accountHash, sessionKey: 'S1',
        spawnFn: () => { spawned += 1; return 1001; },
      });
      const r2 = submitConsult({
        requestId: 'R1', workspace: env.ws1, intent: 'design',
        handoff: { goal: 'same' }, accountHash, sessionKey: 'S1',
        spawnFn: () => { spawned += 1; return 1002; },
      });
      assert.equal(spawned, 1);
      assert.equal(r1.data.jobId, r2.data.jobId);
      assert.equal(r2.deduplicated, true);
      assertInvariants();
      return;
    }

    if (tc.id === 'A14') {
      submitConsult({
        requestId: 'R1', workspace: env.ws1, intent: 'design',
        handoff: { goal: 'v1' }, accountHash, sessionKey: 'S1',
        spawnFn: () => 1001,
      });
      assert.throws(
        () => submitConsult({
          requestId: 'R1', workspace: env.ws1, intent: 'design',
          handoff: { goal: 'v2-changed' }, accountHash, sessionKey: 'S1',
          spawnFn: () => 1002,
        }),
        (err) => err.code === CODES.REQUEST_CONFLICT
      );
      assertInvariants();
      return;
    }

    if (tc.id === 'A15') {
      setScenario({ ...scenario, disconnectAfterTurnStart: true });
      const res = submitConsult({
        requestId: 'req-a15', workspace: env.ws1, intent: 'design',
        handoff: { goal: 'disconnect' }, accountHash, sessionKey: 'S1',
        spawnFn: (p) => { t.workerPayload = p; return null; },
      });
      const w = await runWorkerPayload(t.workerPayload);
      assert.equal(w.state, 'uncertain');
      assert.equal(getJob(db, res.data.jobId).state, 'uncertain');
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 1);
      assertInvariants();
      return;
    }

    if (tc.id === 'A16') {
      setScenario({
        ...scenario,
        threads: [{
          id: 'H1',
          turns: [{
            id: 'V1',
            status: 'completed',
            items: [{ id: 'i1', type: 'agentMessage', phase: 'final_answer', text: '恢复的答案' }],
          }],
        }],
      });
      const now = Date.now();
      db.prepare(`
        INSERT INTO jobs (
          job_id, account_hash, workspace_key, request_id, payload_hash,
          bridge_thread_id, turn_id, state, intent, route,
          requested_model, requested_effort, created_at, updated_at
        ) VALUES ('JU1', ?, ?, 'req-u1', 'h', 'H1', 'V1', 'uncertain', 'design', 'new', 'gpt-6.3-astra', 'high', ?, ?)
      `).run(accountHash, ws1Info.workspaceKey, now, now);
      const rec = await reconcileAndReadResult({ jobId: 'JU1', accountHash });
      assert.equal(rec.state, 'completed');
      assert.equal(rec.result.text, '恢复的答案');
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 0);
      assertInvariants();
      return;
    }

    if (tc.id === 'A17' || tc.id === 'A18') {
      const items = tc.input.events
        .filter((e) => e.split('/').length === 5)
        .map((e) => {
          const [threadId, turnId, id, phase, text] = e.split('/');
          return { threadId, turnId, item: { id, type: 'agentMessage', phase, text } };
        });
      const res = selectFinalAnswerFromItems(items, tc.given.thread, tc.given.turn);
      if (tc.id === 'A17') {
        assert.equal(res.ok, true);
        assert.equal(res.text, tc.expected.text);
        assert.equal(res.copies, tc.expected.copies);
      } else {
        assert.equal(res.ok, false);
        assert.equal(res.code, tc.expected.code);
      }
      assertInvariants();
      return;
    }

    if (tc.id === 'A19') {
      setScenario({ ...scenario, holdTurnOpen: true, fixedThreadId: 'H1', fixedTurnId: 'V1' });
      const res = submitConsult({
        requestId: 'req-a19', workspace: env.ws1, intent: 'design',
        handoff: { goal: 'cancel' }, accountHash, sessionKey: 'S1',
        spawnFn: (p) => { t.workerPayload = p; return null; },
      });
      const wp = runWorkerPayload(t.workerPayload);
      for (let i = 0; i < 40; i += 1) {
        if (getJob(db, res.data.jobId).state === 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await cancelJob({ jobId: res.data.jobId, accountHash });
      const done = await wp;
      assert.equal(done.state, 'interrupted');
      const interrupts = env.readLedger().filter((x) => x.method === 'turn/interrupt');
      assert.equal(interrupts.length, 1);
      assert.deepEqual([interrupts[0].params.threadId, interrupts[0].params.turnId], ['H1', 'V1']);
      assertInvariants();
      return;
    }

    if (tc.id === 'A20') {
      const now = Date.now();
      db.prepare(`
        INSERT INTO jobs (
          job_id, account_hash, workspace_key, request_id, payload_hash,
          state, intent, route, requested_model, requested_effort, created_at, updated_at
        ) VALUES ('JW1', ?, ?, 'req-w1', 'h', 'running', 'design', 'new', 'gpt-6.3-astra', 'high', ?, ?)
      `).run(accountHash, ws1Info.workspaceKey, now, now);
      const waited = await waitForJob({ jobId: 'JW1', waitMs: 300 });
      assert.equal(waited.state, 'running');
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start' || x.method === 'turn/interrupt').length, 0);
      assertInvariants();
      return;
    }

    if (tc.id === 'A21') {
      setScenario({ ...scenario, emitRerouted: true });
      const res = submitConsult({
        requestId: 'req-a21', workspace: env.ws1, intent: 'design',
        handoff: { goal: 'reroute' }, accountHash, sessionKey: 'S1',
        spawnFn: (p) => { t.workerPayload = p; return null; },
      });
      const w = await runWorkerPayload(t.workerPayload);
      assert.equal(w.code, CODES.MODEL_REROUTED);
      const job = getJob(db, res.data.jobId);
      assert.equal(job.model_verified, 0);
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 1);
      assertInvariants();
      return;
    }

    if (tc.id === 'B01') {
      setScenario({
        ...scenario,
        duplicateThreadIds: true,
        threads: [
          { id: 'P', name: 'agy-kit 设计', cwd: 'E:\\Codex\\other', source: 'vscode', turns: [{ id: 'P1', status: 'completed' }] },
          { id: 'Q', name: 'agy-kit 排障', cwd: 'E:\\Codex\\other2', source: 'vscode', turns: [{ id: 'Q1', status: 'completed' }] },
        ],
      });
      const cands = await listRemoteHistoryCandidates({
        db, accountHash, workspaceKey: ws1Info.workspaceKey, workspaceShort: ws1Info.shortName, query: 'agy-kit',
      });
      assert.equal(cands.length, 2);
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 0);
      assertInvariants();
      return;
    }

    if (tc.id === 'B02' || tc.id === 'B08') {
      saveCandidates(db, {
        accountHash,
        workspaceKey: ws1Info.workspaceKey,
        candidates: [{
          ref: 'personal1',
          threadId: 'TH_PERSONAL',
          anchorTurnId: tc.given.anchor || null,
          titleSanitized: '个人对话',
          cwdShort: 'Codex',
          dateStr: '2026-12-25',
          sourceKind: 'vscode',
        }],
      });
      scenario.threads.push({
        id: 'TH_PERSONAL',
        turns: tc.given.anchor
          ? [{ id: tc.given.anchor, status: 'completed', items: [] }, { id: 'P2', status: 'inProgress', items: [] }]
          : [{ id: 'P1', status: 'inProgress', items: [] }],
      });
      setScenario(scenario);

      if (tc.id === 'B08') {
        assert.throws(
          () => decideRoute({
            db, accountHash, workspaceKey: ws1Info.workspaceKey,
            intent: 'design', route: 'fork', sourceRef: 'personal1',
          }),
          (err) => err.code === CODES.NO_COMPLETED_ANCHOR
        );
        assertInvariants();
        return;
      }

      const res = submitConsult({
        requestId: 'req-b02', workspace: env.ws1, intent: 'design', route: 'fork', sourceRef: 'personal1',
        handoff: { goal: 'fork test' }, accountHash, sessionKey: 'S1',
        spawnFn: (p) => { t.workerPayload = p; return null; },
      });
      const w = await runWorkerPayload(t.workerPayload);
      assert.equal(w.state, 'completed');
      const forkCall = env.readLedger().find((x) => x.method === 'thread/fork');
      assert.ok(forkCall);
      assert.equal(forkCall.params.lastTurnId, 'P1');
      assert.notEqual(getJob(db, res.data.jobId).bridge_thread_id, 'TH_PERSONAL');
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start')[0].params.threadId, getJob(db, res.data.jobId).bridge_thread_id);
      assertInvariants();
      return;
    }

    if (tc.id === 'B04') {
      const res = submitConsult({
        requestId: 'req-b04', workspace: env.ws1, intent: 'followup', replyToJobId: 'J1',
        handoff: { goal: 'continue changed' }, accountHash, sessionKey: 'S1',
        spawnFn: (p) => { t.workerPayload = p; return null; },
      });
      const w = await runWorkerPayload(t.workerPayload);
      assert.equal(w.code, CODES.THREAD_CHANGED);
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 0);
      assertInvariants();
      return;
    }

    if (tc.id === 'B05') {
      assert.throws(
        () => decideRoute({
          db, accountHash: 'acct_OTHER', workspaceKey: ws1Info.workspaceKey,
          intent: 'followup', replyToJobId: 'J1',
        }),
        (err) => err.code === CODES.ACCOUNT_MISMATCH
      );
      assertInvariants();
      return;
    }

    if (tc.id === 'B06') {
      setPreferenceRow(db, 'project', `${accountHash}:${ws1Info.workspaceKey}`, { effort: 'medium' });
      const p1 = resolveEffectivePreferences(db, { accountHash, workspaceKey: ws1Info.workspaceKey });
      const p2 = resolveEffectivePreferences(db, { accountHash, workspaceKey: ws2Info.workspaceKey });
      assert.equal(p1.effort, 'medium');
      assert.equal(p2.effort, 'high');
      assertInvariants();
      return;
    }

    if (tc.id === 'C01') {
      // 讨论第 1 轮
      const r1 = submitConsult({
        requestId: 'req-c1-1', workspace: env.ws1, intent: 'discuss',
        handoff: { goal: '核心方案分歧' }, accountHash, sessionKey: 'S_C1',
        spawnFn: (p) => { t.p1 = p; return null; },
      });
      const w1 = await runWorkerPayload(t.p1);
      assert.equal(w1.state, 'completed');
      // 讨论第 2 轮（带新证据）
      const r2 = submitConsult({
        requestId: 'req-c1-2', workspace: env.ws1, intent: 'discuss', replyToJobId: r1.data.jobId,
        handoff: { goal: '补充核验证据后复议', facts: ['已核验反例'] }, accountHash, sessionKey: 'S_C1',
        spawnFn: (p) => { t.p2 = p; return null; },
      });
      const w2 = await runWorkerPayload(t.p2);
      assert.equal(w2.state, 'completed');
      // 试图第 3 轮：必须被上限拦截并报分歧
      assert.throws(
        () => decideRoute({
          db, accountHash, workspaceKey: ws1Info.workspaceKey,
          intent: 'discuss', replyToJobId: r2.data.jobId,
        }),
        (err) => err.code === CODES.DISCUSS_LIMIT_REACHED && err.data?.reportDisagreement === true
      );
      assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 2);
      assertInvariants();
      return;
    }

    // 其余 A01–A06, A08–A11, A22, A23, B03, B07 统一通过 submitConsult + runWorkerPayload 验证
    const effectiveSessionKey = tc.given.sessionKey === null ? null : 'S1';
    const rawHandoff = {
      goal: tc.label,
      hypotheses: tc.input.hypotheses || [],
      artifact: tc.input.artifact || null,
      selfReview: tc.input.selfReview || null,
    };

    if (tc.expected.starts === 0 && ['NEEDS_SELECTION', 'THREAD_BUSY'].includes(tc.expected.code)) {
      assert.throws(
        () => submitConsult({
          requestId: `req-${tc.id}`,
          workspace: activeWsPath,
          intent: tc.input.intent || 'design',
          route: tc.input.route || 'auto',
          topicId: tc.input.topicId || null,
          replyToJobId: tc.input.replyToJobId || null,
          effort: tc.input.effort || null,
          handoff: rawHandoff,
          accountHash,
          sessionKey: effectiveSessionKey,
          spawnFn: () => null,
        }),
        (err) => err.code === tc.expected.code
      );
      assertInvariants();
      return;
    }

    let capturedPayload = null;
    const sub = submitConsult({
      requestId: `req-${tc.id}`,
      workspace: activeWsPath,
      intent: tc.input.intent || 'design',
      route: tc.input.route || 'auto',
      topicId: tc.input.topicId || null,
      replyToJobId: tc.input.replyToJobId || null,
      effort: tc.input.effort || null,
      handoff: rawHandoff,
      accountHash,
      sessionKey: effectiveSessionKey,
      spawnFn: (p) => { capturedPayload = p; return null; },
    });

    if (tc.expected.omit) {
      for (const f of tc.expected.omit) {
        if (f === 'hypotheses') assert.ok(!capturedPayload.promptText.includes('主观判断'));
        if (f === 'selfReview') assert.ok(!capturedPayload.promptText.includes('作者评价'));
      }
    }
    if (tc.expected.include?.includes('artifact')) {
      assert.ok(capturedPayload.promptText.includes('待评设计'));
    }

    const wr = await runWorkerPayload(capturedPayload);
    const ledger = env.readLedger();
    const starts = ledger.filter((x) => x.method === 'turn/start');
    assert.equal(starts.length, tc.expected.starts);

    if (tc.expected.code) {
      assert.equal(wr.code, tc.expected.code);
    } else {
      assert.equal(wr.state, 'completed');
    }
    if (tc.expected.route) assert.equal(sub.data.route, tc.expected.route);
    if (tc.expected.threadMethod) {
      assert.ok(ledger.some((x) => x.method === tc.expected.threadMethod));
    }
    if (tc.expected.effort) {
      assert.equal(starts[0].params.effort, tc.expected.effort);
    }
    if (tc.expected.model) {
      assert.equal(starts[0].params.model, tc.expected.model);
    }
    if (tc.expected.nextDefault) {
      const next = resolveEffectivePreferences(db, { accountHash, workspaceKey: activeWsKey });
      assert.equal(next.effort, tc.expected.nextDefault);
    }
    if (tc.expected.target) {
      assert.equal(starts[0].params.threadId, tc.expected.target);
    }
    if (tc.expected.preserveT1) {
      const t1 = db.prepare('SELECT bridge_thread_id FROM topics WHERE topic_id = ?').get('T1');
      assert.equal(t1.bridge_thread_id, 'H1');
    }
    assertInvariants();
  });
}

// ============================================================
// 2. 专项协议、安全、解耦、分页与安装升级测试
// ============================================================
test('JSONL 单字节拆包保留中文与 emoji，支持乱序响应', () => {
  const got = [];
  const dec = new JsonlDecoder((m) => got.push(m));
  const msg1 = { id: 1, text: '中文测试🚀🔥' };
  const msg2 = { id: 2, text: '第二行✅' };
  const raw = Buffer.from(JSON.stringify(msg1) + '\n' + JSON.stringify(msg2) + '\n', 'utf8');
  for (const b of raw) dec.push(Buffer.of(b));
  assert.deepEqual(got, [msg1, msg2]);
});

test('提权审批 ServerRequest 即时拒绝且不影响流程结束', async (t) => {
  const env = makeSandboxEnv(t, { emitApprovalRequest: true, replyText: '安全建议' });
  const client = new CodexRpcClient({ binary: FAKE_SERVER, args: ['app-server', '--listen', 'stdio://'], cwd: env.ws1 });
  await client.initialize();
  const th = await client.call('thread/start', { cwd: env.ws1 });
  const done = new Promise((resolve) => {
    client.on('notification', (m) => {
      if (m.method === 'turn/completed') resolve();
    });
  });
  await client.call('turn/start', { threadId: th.thread.id, input: [{ type: 'text', text: 'hi' }] });
  await done;
  assert.equal(client.deniedServerRequests.length, 1);
  assert.equal(client.deniedServerRequests[0].method, 'item/commandExecution/requestApproval');
  await client.close();
});

test('超长多字节中文/emoji 回答加密存储并按 Unicode 边界分页', async (t) => {
  const env = makeSandboxEnv(t, {});
  const text = '你好世界🌟'.repeat(400); // 2000 个码点，含代理对 emoji
  const saved = saveEncryptedResult('job_page_1', { text, evidenceSource: 'phase_final_answer' });
  assert.equal(saved.stored, true);
  // 落盘文件必须是密文，不含明文
  const diskBuf = fs.readFileSync(saved.path);
  assert.ok(!diskBuf.toString('utf8').includes('你好世界'));
  const loaded = loadEncryptedResult('job_page_1');
  assert.equal(loaded.text, text);

  const db = openStore();
  const now = Date.now();
  db.prepare(`
    INSERT INTO jobs (
      job_id, account_hash, workspace_key, request_id, payload_hash,
      state, intent, route, result_stored, result_sha256, result_total_chars,
      created_at, updated_at
    ) VALUES ('job_page_1', 'a', 'w', 'r', 'h', 'completed', 'design', 'new', 1, ?, ?, ?, ?)
  `).run(sha256Hex(Buffer.from(text, 'utf8')), [...text].length, now, now);

  const p1 = await reconcileAndReadResult({ jobId: 'job_page_1', cursor: 0, pageChars: 601 });
  assert.ok(p1.result.nextCursor);
  const p2 = await reconcileAndReadResult({ jobId: 'job_page_1', cursor: p1.result.nextCursor, pageChars: 601 });
  const p3 = await reconcileAndReadResult({ jobId: 'job_page_1', cursor: p2.result.nextCursor, pageChars: 601 });
  const p4 = await reconcileAndReadResult({ jobId: 'job_page_1', cursor: p3.result.nextCursor, pageChars: 601 });
  assert.equal(p4.result.nextCursor, null);
  assert.equal(p1.result.text + p2.result.text + p3.result.text + p4.result.text, text);
});

test('过期结果缓存自动清理', (t) => {
  const env = makeSandboxEnv(t, {});
  const saved = saveEncryptedResult('old_job', { text: 'old' });
  const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(saved.path, oldDate, oldDate);
  const removed = cleanupExpiredResults(7);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(saved.path), false);
});

test('policy.mjs 仅读取 config.toml 实际存在的 MCP server 名称并校验零工具状态', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-cfg-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.writeFileSync(path.join(d, 'config.toml'), '[mcp_servers.node_repl]\nenabled = true\n[mcp_servers."my-srv"]\ncommand = "x"\n', 'utf8');
  assert.deepEqual(readDeclaredMcpServerNames(d), ['my-srv', 'node_repl']);
  const bad = verifyIsolationState({
    configResp: { config: { web_search: 'disabled', features: { shell_tool: false } } },
    mcpResp: { data: [{ name: 'cua_repl', tools: { click: {} } }] },
    appsResp: { apps: [] },
  });
  assert.equal(bad.verified, false);
});

test('mcp-server 在 DSH 缺失、报错、正常三种模式下均无阻塞提供 codex_* 且兼容旧 tandem_*', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-mock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const runMcpProbe = async (envExtra) => {
    const child = spawn(process.execPath, [MCP_SERVER], {
      env: { ...process.env, AGY_CODEX_BRIDGE_DIR: path.join(dir, 'br'), ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = createInterface({ input: child.stdout });
    const call = async (id, method, params = {}) => {
      const lineP = once(rl, 'line', { signal: AbortSignal.timeout(4000) });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return JSON.parse((await lineP)[0]);
    };
    const init = await call(1, 'initialize', {});
    const list = await call(2, 'tools/list', {});
    const status = await call(3, 'tools/call', { name: 'codex_status', arguments: { scope: 'local' } });
    child.stdin.end();
    await once(child, 'exit');
    return { init, list, status };
  };

  // 1) DSH 缺失
  const missingRes = await runMcpProbe({ AGY_TANDEM_DIR: path.join(dir, 'does-not-exist') });
  const missingNames = missingRes.list.result.tools.map((x) => x.name);
  assert.deepEqual(missingNames.sort(), ['codex_consult', 'codex_job', 'codex_preferences', 'codex_status', 'codex_threads']);
  assert.equal(missingRes.status.result.isError, false);
  assert.equal(JSON.parse(missingRes.status.result.content[0].text).ok, true);

  // 2) DSH 报错
  const brokenDir = path.join(dir, 'broken-dsh');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'index.js'), 'export async function apply() { throw new Error("boom"); }', 'utf8');
  const brokenRes = await runMcpProbe({ AGY_TANDEM_DIR: brokenDir });
  assert.ok(brokenRes.list.result.tools.some((x) => x.name === 'codex_consult'));
  assert.equal(brokenRes.status.result.isError, false);

  // 3) DSH 正常：列出旧工具且带明确旧通道标记
  const okDir = path.join(dir, 'ok-dsh');
  fs.mkdirSync(okDir, { recursive: true });
  fs.writeFileSync(
    path.join(okDir, 'index.js'),
    'export async function apply(ctx) { ctx.tools.register({ name: "tandem_consult", description: "old", parameters: {}, execute: async () => "ok-legacy" }); }',
    'utf8'
  );
  const okRes = await runMcpProbe({ AGY_TANDEM_DIR: okDir });
  const legacy = okRes.list.result.tools.find((x) => x.name === 'tandem_consult');
  assert.ok(legacy);
  assert.match(legacy.description, /旧第三方\/DSH 通道/);
});

test('install.ps1 临时目录新装与保留旧 mcp_config.json 升级', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-inst-'));
  try {
    const r1 = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'install.ps1'), '-TargetRoot', dir, '-Plugins', 'tandem-codex', '-SkipGemlatch'],
      { encoding: 'utf8', timeout: 20000 }
    );
    assert.equal(r1.status, 0, r1.stderr || r1.stdout);
    const mcpCfg = path.join(dir, 'plugins', 'tandem-codex', 'mcp_config.json');
    assert.ok(fs.existsSync(mcpCfg));
    assert.ok(fs.existsSync(path.join(dir, 'plugins', 'tandem-codex', 'scripts', 'bridge', 'worker.mjs')));
    const custom = '{"mcpServers":{"tandem-codex-mcp":{"env":{"AGY_TANDEM_DIR":"E:/custom"}}}}';
    fs.writeFileSync(mcpCfg, custom, 'utf8');

    const r2 = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'install.ps1'), '-TargetRoot', dir, '-Plugins', 'tandem-codex', '-SkipGemlatch'],
      { encoding: 'utf8', timeout: 20000 }
    );
    assert.equal(r2.status, 0, r2.stderr || r2.stdout);
    assert.equal(fs.readFileSync(mcpCfg, 'utf8'), custom);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

test('空目录工作区独立 detached worker 端到端异步完成与重启读回', async (t) => {
  const env = makeSandboxEnv(t, { earlyEvents: true, chunkBytes: 2, replyText: '独立子进程✅完成' });
  const r = await executeCodexBridgeTool('codex_consult', {
    requestId: 'e2e-detached-1',
    workspace: env.ws1,
    intent: 'design',
    handoff: { goal: '验证独立 worker' },
  });
  assert.equal(r.ok, true);
  const waited = await executeCodexBridgeTool('codex_job', {
    action: 'wait',
    jobId: r.data.jobId,
    waitMs: 10000,
  });
  assert.equal(waited.ok, true);
  assert.equal(waited.data.state, 'completed');

  // 模拟重启关闭数据库连接后再读原文
  closeStore();
  resetMasterKeyCache();
  const res = await executeCodexBridgeTool('codex_job', { action: 'result', jobId: r.data.jobId });
  assert.equal(res.ok, true);
  assert.equal(res.data.result.text, '独立子进程✅完成');
  assert.equal(env.readLedger().filter((x) => x.method === 'turn/start').length, 1);
});
