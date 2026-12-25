// 七项工作流优化全量 49 项合成验收适配器 + 3 条跨模块链路回归 + 开关/回滚验证
// 全部使用独立临时目录、合成状态与假后端；绝不调用真实生成、修改用户系统或个人对话。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  startTask, branchTask, updateTask, pauseTask, finishTask, resumeTask,
} from '../scripts/work/tasks.mjs';
import {
  setPreference, resetPreference, undoPreference, explainPreference,
} from '../scripts/work/prefs.mjs';
import {
  logTraceEvent, replayTurnEvents, computeMetrics, mergeIntervals, summarizeTrace,
} from '../scripts/work/trace.mjs';
import {
  saveDesignRef, collectChangeSet, verifyReviewChecks,
} from '../scripts/work/review.mjs';
import { explainTaskEffective } from '../scripts/work/verify.mjs';
import {
  indexStudySources, checkStudyPack, diffStudyVersions, replanByMastery, stageAndVerifyStudyRelease,
} from '../scripts/work/study.mjs';
import {
  openCase, compareSnapshot, recordChange, verifyRollback, exportCaseSanitized,
} from '../scripts/work/case.mjs';

import {
  closeStore, createTopic, ensureReviewCycle, getJob, getTopic, incrementReviewCycleTurns,
  openStore, updateTopic, upsertSessionPointers,
} from '../plugins/tandem-codex/scripts/bridge/store.mjs';
import { resetMasterKeyCache, sha256Hex } from '../plugins/tandem-codex/scripts/bridge/crypto.mjs';
import { buildAutoThreadName } from '../plugins/tandem-codex/scripts/bridge/evidence.mjs';
import { decideRoute } from '../plugins/tandem-codex/scripts/bridge/routing.mjs';
import { readFullJobResultWithIntegrity, submitConsult } from '../plugins/tandem-codex/scripts/bridge/jobs.mjs';
import { executeCodexBridgeTool } from '../plugins/tandem-codex/scripts/bridge/tools.mjs';
import { getProcessBuildInfo } from '../plugins/tandem-codex/scripts/bridge/build-info.mjs';
import { runWorkerPayload } from '../plugins/tandem-codex/scripts/bridge/worker.mjs';
import { CODES } from '../plugins/tandem-codex/scripts/bridge/errors.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_SERVER = path.join(REPO_ROOT, 'tests', 'codex-bridge-fake-server.mjs');
const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'tests', 'seven-upgrades-acceptance.fixture.json'), 'utf8')
);
const TEST_MASTER_KEY = crypto.randomBytes(32).toString('hex');

function makeTempDir(t, prefix = 'agy-seven-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  });
  return dir;
}

function makeBridgeSandbox(t, scenario = {}) {
  const dir = makeTempDir(t, 'agy-seven-bridge-');
  const bridgeHome = path.join(dir, 'bridge-home');
  const ws = path.join(dir, 'ws');
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.mkdirSync(bridgeHome, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  const prev = {
    AGY_CODEX_BRIDGE_DIR: process.env.AGY_CODEX_BRIDGE_DIR,
    AGY_CODEX_BIN: process.env.AGY_CODEX_BIN,
    AGY_CODEX_TEST_KEY: process.env.AGY_CODEX_TEST_KEY,
    AGY_CODEX_TEST_MODE: process.env.AGY_CODEX_TEST_MODE,
    FAKE_CODEX_SCENARIO: process.env.FAKE_CODEX_SCENARIO,
    FAKE_CODEX_LEDGER_FILE: process.env.FAKE_CODEX_LEDGER_FILE,
  };
  process.env.AGY_CODEX_BRIDGE_DIR = bridgeHome;
  process.env.AGY_CODEX_BIN = FAKE_SERVER;
  process.env.AGY_CODEX_TEST_KEY = TEST_MASTER_KEY;
  process.env.AGY_CODEX_TEST_MODE = '1';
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
  });

  const readLedger = () => {
    if (!fs.existsSync(ledger)) return [];
    return fs.readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  };
  return { dir, bridgeHome, ws, readLedger };
}

const coveredIds = new Set();

function specTest(id, fn) {
  const meta = FIXTURE.cases.find((c) => c.id === id);
  assert.ok(meta, `规格缺失: ${id}`);
  coveredIds.add(id);
  test(`${id} [${meta.module}] ${meta.name}`, fn);
}

// ==================== U1: 任务切换（7 项） ====================

specTest('U1-01', (t) => {
  const dir = makeTempDir(t);
  const courseDir = path.join(dir, 'course-A');
  fs.mkdirSync(courseDir, { recursive: true });
  const dbPath = path.join(dir, 'work.sqlite');
  const started = startTask({
    taskId: 'T-study',
    workspace: courseDir,
    title: '课程A讲义',
    cursor: { course: 'A', day: 3, chapter: 4, exercise: 'Q09' },
    sessionKey: 'S-main',
  }, { dbPath });
  assert.equal(started.ok, true);
  assert.equal(started.data.task.isGit, false);

  const br = branchTask({
    parentTaskId: 'T-study',
    taskId: 'T-debug',
    title: '排障插曲',
    sessionKey: 'S-main',
  }, { dbPath });
  assert.equal(br.data.focus, 'T-debug');

  // 模拟重启：重新打开 dbPath 执行恢复与结束插曲
  const fin = finishTask({
    taskId: 'T-debug',
    sessionKey: 'S-main',
    conclusion: '已修复配置',
    changes: ['更新本地环境变量'],
  }, { dbPath });
  assert.equal(fin.data.focus, 'T-study');
  assert.equal(fin.data.resubmits, 0);
  const res = resumeTask({ sessionKey: 'S-main' }, { dbPath });
  assert.equal(res.data.cursor.course, 'A');
  assert.equal(res.data.cursor.day, 3);
  assert.equal(res.data.cursor.exercise, 'Q09');
  assert.equal(res.data.resubmits, 0);
});

specTest('U1-02', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({
    taskId: 'T1',
    workspaceKey: 'ws-1',
    state: 'waiting',
    jobRefs: [{ backend: 'gemlatch', jobId: 'G1', state: 'submitted' }],
    sessionKey: 'S1',
  }, { dbPath });
  branchTask({ parentTaskId: 'T1', taskId: 'T2', sessionKey: 'S1' }, { dbPath });
  const fin = finishTask({
    taskId: 'T2',
    sessionKey: 'S1',
    receipts: { G1: { state: 'completed' } },
  }, { dbPath });
  assert.equal(fin.data.focus, 'T1');
  assert.equal(fin.data.retrieved, 'G1');
  assert.equal(fin.data.submits, 0);
});

specTest('U1-03', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({
    taskId: 'T-uncertain',
    workspaceKey: 'ws-1',
    jobRefs: [{ backend: 'gemlatch', jobId: 'G1', state: 'submit_intent' }],
    sessionKey: 'S1',
  }, { dbPath });
  const r1 = resumeTask({ sessionKey: 'S1' }, { dbPath });
  const r2 = resumeTask({ sessionKey: 'S1' }, { dbPath });
  assert.equal(r1.data.state, 'uncertain');
  assert.equal(r1.data.readOnlyReconcile, true);
  assert.equal(r1.data.submits, 0);
  assert.equal(r2.data.state, 'uncertain');
  assert.equal(r2.data.submits, 0);
});

specTest('U1-04', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({
    taskId: 'T-ev',
    workspaceKey: 'ws-1',
    evidence: [
      { ref: 'Q08', digest: 'hash-8' },
      { ref: 'Q09', digest: 'hash-9-old' },
    ],
    sessionKey: 'S1',
  }, { dbPath });
  const r = resumeTask({
    sessionKey: 'S1',
    currentDigests: { Q08: 'hash-8', Q09: 'hash-9-new' },
  }, { dbPath });
  assert.deepEqual(r.data.recheck, ['Q09']);
  assert.deepEqual(r.data.reuse, ['Q08']);
  assert.equal(r.data.overwrites, 0);
});

specTest('U1-05', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({ taskId: 'T1', workspaceKey: 'ws-1', sessionKey: 'S1' }, { dbPath });
  branchTask({ parentTaskId: 'T1', taskId: 'T2', sessionKey: 'S1' }, { dbPath });
  branchTask({ parentTaskId: 'T2', taskId: 'T3', sessionKey: 'S1' }, { dbPath });
  const f1 = finishTask({ taskId: 'T3', sessionKey: 'S1', operationId: 'op-close-t3' }, { dbPath });
  const f2 = finishTask({ taskId: 'T3', sessionKey: 'S1', operationId: 'op-close-t3' }, { dbPath });
  assert.equal(f1.data.focus, 'T2');
  assert.equal(f1.data.stackDepth, 2);
  assert.equal(f2.data.focus, 'T2');
  assert.equal(f2.data.stackDepth, 2);
  assert.equal(f2.data.duplicateTransitions, 0);
  assert.equal(f2.data.deduplicated, true);
});

specTest('U1-06', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({ taskId: 'T-s1', workspaceKey: 'ws-1', sessionKey: 'S1' }, { dbPath });
  startTask({ taskId: 'T-s2', workspaceKey: 'ws-1', sessionKey: 'S2' }, { dbPath });
  const r = resumeTask({}, { dbPath });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NEEDS_SELECTION');
  assert.equal(r.data.focusChanges, 0);
  assert.equal(r.data.submits, 0);
});

specTest('U1-07', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({ taskId: 'T-rev', workspaceKey: 'ws-1', next: 'v1' }, { dbPath });
  for (let i = 0; i < 7; i += 1) {
    updateTask({ taskId: 'T-rev', next: `v${i + 2}` }, { dbPath });
  }
  const conflict = updateTask({ taskId: 'T-rev', expectedRevision: 7, next: 'stale' }, { dbPath });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'REVISION_CONFLICT');
  assert.equal(conflict.data.revision, 8);
  assert.equal(conflict.data.lostUpdates, 0);
});

// ==================== U2: Codex 持续复核（7 项） ====================

specTest('U2-01', (t) => {
  const sb = makeBridgeSandbox(t);
  const db = openStore();
  const acct = 'acct-u201';
  const wsKey = 'ws-u201';
  createTopic(db, {
    topicId: 'topic-H1', accountHash: acct, workspaceKey: wsKey, sessionKey: 'sess-1',
    topicKind: 'formal', bridgeThreadId: 'H1', lastCompletedTurnId: 'T1',
  });
  db.prepare(`
    INSERT INTO jobs (job_id, account_hash, workspace_key, request_id, payload_hash, topic_id, session_key, intent, route, state, bridge_thread_id, created_at, updated_at)
    VALUES ('job-design', ?, ?, 'req-d', 'ph-d', 'topic-H1', 'sess-1', 'design', 'new', 'completed', 'H1', 1, 1)
  `).run(acct, wsKey);
  createTopic(db, {
    topicId: 'topic-H2', accountHash: acct, workspaceKey: wsKey, sessionKey: 'sess-1',
    topicKind: 'isolated', purpose: 'independent', bridgeThreadId: 'H2', lastCompletedTurnId: 'T2',
  });
  upsertSessionPointers(db, {
    accountHash: acct, workspaceKey: wsKey, sessionKey: 'sess-1',
    mainTopicId: 'topic-H1', designerJobId: 'job-design', lastConsultJobId: 'job-blind',
  });
  const decision = decideRoute({
    db, accountHash: acct, workspaceKey: wsKey, sessionKey: 'sess-1',
    intent: 'followup', route: 'auto', reviewMode: 'verify',
  });
  assert.equal(decision.bridgeThreadId, 'H1');
  assert.equal(decision.topicId, 'topic-H1');
  assert.notEqual(decision.bridgeThreadId, 'H2');
  assert.equal(sb.readLedger().length, 0);
});

specTest('U2-02', async (t) => {
  const sb = makeBridgeSandbox(t, { userId: 'user-A' });
  let captured = null;
  const created = await executeCodexBridgeTool('codex_consult', {
    requestId: 'req-a-1',
    workspace: sb.ws,
    intent: 'design',
    handoff: { goal: '设计方案' },
  });
  assert.equal(created.ok, true);
  const jobId = created.data.jobId;
  // 等待 worker 写完或直接切换账号 B
  await new Promise((r) => setTimeout(r, 400));

  process.env.FAKE_CODEX_SCENARIO = JSON.stringify({ userId: 'user-B' });
  const topicsB = await executeCodexBridgeTool('codex_threads', { action: 'topics', workspace: sb.ws });
  assert.equal(topicsB.ok, true);
  assert.equal(topicsB.data.topics.length, 0);

  const resB = await executeCodexBridgeTool('codex_job', { action: 'result', jobId });
  const cancelB = await executeCodexBridgeTool('codex_job', { action: 'cancel', jobId });
  const waitB = await executeCodexBridgeTool('codex_job', { action: 'wait', jobId, waitMs: 100 });
  assert.equal(resB.ok, false);
  assert.equal(resB.code, CODES.JOB_NOT_FOUND);
  assert.equal(cancelB.ok, false);
  assert.equal(waitB.ok, false);
  const interrupts = sb.readLedger().filter((e) => e.method === 'turn/interrupt').length;
  assert.equal(interrupts, 0);
  // 错误响应仅含通用提示，不含任何外账号正文或标题
  assert.equal(resB.data?.result ?? null, null);
  assert.equal(resB.data?.topicTitle ?? null, null);
  assert.equal(resB.data?.threadName ?? null, null);
});

specTest('U2-03', async () => {
  const baseText = 'A'.repeat(16578) + '😀✅';
  const chars = [...baseText];
  const expectedSha = sha256Hex(Buffer.from(baseText, 'utf8'));
  const pageSize = 12000;
  let calls = 0;
  const res = await readFullJobResultWithIntegrity({
    expectedSha256: expectedSha,
    expectedTotalChars: chars.length,
    fetchPage: async (cursor) => {
      calls += 1;
      const start = cursor;
      const end = Math.min(start + pageSize, chars.length);
      return {
        text: chars.slice(start, end).join(''),
        cursor: start,
        nextCursor: end < chars.length ? end : null,
        totalLength: chars.length,
      };
    },
  });
  assert.ok(res.pagesRead >= 2);
  assert.equal(res.digestMatch, true);
  assert.equal(res.duplicateChars, 0);
  assert.equal(res.newGenerations, 0);
  assert.equal(res.totalChars, 16580);
  assert.equal(calls, 2);
});

specTest('U2-04', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  saveDesignRef({
    designRef: 'D1',
    criteria: [
      { id: 'R1', text: '断线只读对账', origin: 'user' },
      { id: 'R2', text: '宿主加载版本回执', origin: 'accepted_design' },
    ],
  }, { dbPath });
  const cs = collectChangeSet({ files: ['a.mjs'], tests: [{ id: 'T04', pass: true }] });
  assert.equal(cs.ok, true);
  const verified = verifyReviewChecks({
    designRef: 'D1',
    reviewCycleId: 'V1',
    localEvidence: [{ id: 'T04', kind: 'test_receipt', verified: true }],
    checks: [
      { id: 'R1', verdict: 'pass', evidence: ['T04'], reason: '已验' },
      { id: 'R2', verdict: 'pass', evidence: ['SELF_CLAIM_ONLY'], reason: '仅自述' },
    ],
    starts: 1,
  }, { dbPath });
  assert.equal(verified.data.verdicts.R1, 'pass');
  assert.equal(verified.data.verdicts.R2, 'insufficient');
  assert.equal(verified.data.starts, 1);
});

specTest('U2-05', (t) => {
  makeBridgeSandbox(t);
  const db = openStore();
  const acct = 'acct-c';
  const wsKey = 'ws-c';
  createTopic(db, {
    topicId: 'top-c', accountHash: acct, workspaceKey: wsKey,
    bridgeThreadId: 'H-c', lastCompletedTurnId: 'T-c',
  });
  ensureReviewCycle(db, { cycleId: 'cyc-1', accountHash: acct, workspaceKey: wsKey, topicId: 'top-c', maxTurns: 2 });
  incrementReviewCycleTurns(db, 'cyc-1');
  incrementReviewCycleTurns(db, 'cyc-1');

  assert.throws(() => decideRoute({
    db, accountHash: acct, workspaceKey: wsKey, topicId: 'top-c',
    intent: 'discuss', route: 'resume', reviewCycleId: 'cyc-1',
  }), (err) => err.code === CODES.DISCUSS_LIMIT_REACHED);

  const newCycle = decideRoute({
    db, accountHash: acct, workspaceKey: wsKey, topicId: 'top-c',
    intent: 'discuss', route: 'resume', reviewCycleId: 'cyc-2',
  });
  assert.equal(newCycle.topicId, 'top-c');
  assert.equal(newCycle.reviewCycleId, 'cyc-2');
});

specTest('U2-06', async (t) => {
  const sb = makeBridgeSandbox(t, {
    threads: [
      { id: 'E1', turns: [{ id: 't1', status: 'completed', items: [] }] },
      { id: 'E2', turns: [{ id: 't2', status: 'completed', items: [] }] },
      { id: 'P1', turns: [{ id: 't3', status: 'completed', items: [] }] },
    ],
  });
  const wsInfo = (await import('../plugins/tandem-codex/scripts/bridge/evidence.mjs')).canonicalizeWorkspace(sb.ws);
  const { runProbe } = await import('../plugins/tandem-codex/scripts/bridge/runtime.mjs');
  const { accountHash } = await runProbe({ workspace: sb.ws, useCache: false });
  const db = openStore();

  const n1 = buildAutoThreadName({ purpose: 'e2e', topicTitle: '续聊 01' });
  const n2 = buildAutoThreadName({ purpose: 'e2e', topicTitle: '分支 02' });
  const n3 = buildAutoThreadName({ purpose: 'production', workspaceShort: 'ws', topicTitle: '正式诊断' });
  assert.equal(new Set([n1, n2, n3]).size, 3);

  createTopic(db, { topicId: 'te1', accountHash, workspaceKey: wsInfo.workspaceKey, purpose: 'e2e', testRunId: 'run-1', bridgeThreadId: 'E1', threadName: n1 });
  createTopic(db, { topicId: 'te2', accountHash, workspaceKey: wsInfo.workspaceKey, purpose: 'e2e', testRunId: 'run-1', bridgeThreadId: 'E2', threadName: n2 });
  createTopic(db, { topicId: 'tp1', accountHash, workspaceKey: wsInfo.workspaceKey, purpose: 'production', bridgeThreadId: 'P1', threadName: n3 });

  const arch = await executeCodexBridgeTool('codex_threads', {
    action: 'archive_tests',
    workspace: sb.ws,
    testRunId: 'run-1',
    confirmAutoArchive: true,
  });
  assert.equal(arch.ok, true);
  assert.equal(arch.data.testArchived, 2);
  assert.equal(arch.data.productionArchived, 0);
  assert.equal(arch.data.deletes, 0);
});

specTest('U2-07', async (t) => {
  const sb = makeBridgeSandbox(t);
  const wsInfo = (await import('../plugins/tandem-codex/scripts/bridge/evidence.mjs')).canonicalizeWorkspace(sb.ws);
  const { runProbe } = await import('../plugins/tandem-codex/scripts/bridge/runtime.mjs');
  const { accountHash } = await runProbe({ workspace: sb.ws, useCache: false });
  const db = openStore();

  createTopic(db, { topicId: 'e-parent', accountHash, workspaceKey: wsInfo.workspaceKey, purpose: 'e2e', userRenamed: 1, bridgeThreadId: 'EP' });
  createTopic(db, { topicId: 'p-child', accountHash, workspaceKey: wsInfo.workspaceKey, purpose: 'production', parentTopicId: 'e-parent', bridgeThreadId: 'PC' });

  const prev = await executeCodexBridgeTool('codex_threads', {
    action: 'archive_preview',
    workspace: sb.ws,
  });
  assert.equal(prev.ok, true);
  assert.equal(prev.data.renames, 0);
  assert.equal(prev.data.archives, 0);
  assert.equal(prev.data.deletes, 0);
  assert.equal(prev.data.skipReasonPresent, true);
});

// ==================== U3: 更新生效（7 项） ====================

specTest('U3-01', () => {
  const r = explainTaskEffective({
    codeBuildId: 'B2',
    installedBuildId: 'B1',
    hostProbes: [{ sessionId: 'S1', buildId: 'B1' }],
  });
  assert.equal(r.data.installedMatch, false);
  assert.equal(r.data.loaded, 'B1');
  assert.equal(r.data.starts, 0);
});

specTest('U3-02', () => {
  const r = explainTaskEffective({
    codeBuildId: 'B2',
    installedBuildId: 'B2',
    hostProbes: [
      { sessionId: 'S1', buildId: 'B1' },
      { sessionId: 'S2', buildId: 'B2' },
    ],
  });
  assert.equal(r.data.sessions.S1, 'stale');
  assert.equal(r.data.sessions.S2, 'current');
  assert.equal(r.data.processKills, 0);
});

specTest('U3-03', () => {
  const r = explainTaskEffective({
    codeBuildId: 'B2',
    installedBuildId: 'B2',
    hostProbes: [],
  });
  assert.equal(r.data.installedMatch, true);
  assert.equal(r.data.loaded, 'unknown');
  assert.equal(r.data.testGenerations, 0);
});

specTest('U3-04', () => {
  const r = explainTaskEffective({
    codeBuildId: 'B2',
    installedBuildId: 'B2',
    templateCheck: {
      templateFiles: [{
        srcText: '{"root":"__PLUGIN_ROOT__/scripts"}',
        pluginRoot: 'C:\\Users\\demo\\.gemini\\config\\plugins\\demo',
        dstText: '{"root":"C:/Users/demo/.gemini/config/plugins/demo/scripts"}',
      }],
      customConfigFiles: [{ rel: 'plugins/demo/config.json' }],
    },
  });
  assert.equal(r.data.managedDrift, 0);
  assert.equal(r.data.customPreserved, true);
  assert.equal(r.data.writes, 0);
});

specTest('U3-05', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  logTraceEvent({ taskId: 'T-short', eventType: 'route_skipped', reasonCode: 'SHORT_LOCAL' }, { dbPath });
  const r = explainTaskEffective({
    taskId: 'T-short',
    dbPath,
    codeBuildId: 'B2',
    installedBuildId: 'B2',
    hostProbes: [{ sessionId: 'S1', buildId: 'B2' }],
  });
  assert.equal(r.data.invocation.reason, 'SHORT_LOCAL');
  assert.equal(r.data.invocation.reportedFailure, false);
  assert.equal(r.data.invocation.submits, 0);
});

specTest('U3-06', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  logTraceEvent({ taskId: 'T-send', eventType: 'submit_intent' }, { dbPath });
  const r = explainTaskEffective({ taskId: 'T-send', dbPath, codeBuildId: 'B2', installedBuildId: 'B2' });
  assert.equal(r.data.invocation.status, 'unknown');
  assert.equal(r.data.result.status, 'unknown');
  assert.equal(r.data.resubmits, 0);
});

specTest('U3-07', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  logTraceEvent({ taskId: 'T-adopt', eventType: 'completed' }, { dbPath });
  logTraceEvent({ taskId: 'T-adopt', eventType: 'retrieved' }, { dbPath });
  const r = explainTaskEffective({ taskId: 'T-adopt', dbPath, codeBuildId: 'B2', installedBuildId: 'B2' });
  assert.equal(r.data.result.completed, true);
  assert.equal(r.data.result.retrieved, true);
  assert.equal(r.data.result.adopted, 'unknown');
});

// ==================== U4: 学习资料（7 项） ====================

specTest('U4-01', () => {
  const r = indexStudySources({
    courseId: 'prob',
    sources: [
      { edition: 'ed1', sourceId: 's1', problemNo: '7', stem: '求 x>0 时概率密度' },
      { edition: 'ed2', sourceId: 's2', problemNo: '7', stem: '求 x≥0 时概率密度' },
    ],
  });
  assert.equal(r.data.automaticMerge, false);
  assert.equal(r.data.editionConflict, true);
  assert.equal(r.data.indexedCount, 2);
});

specTest('U4-02', () => {
  const r = checkStudyPack({
    lecture: { text: '定义标准正态分布函数 Φ(z)。' },
    examples: [{ prompt: '求 Φ(1.25) 的数值', requiresNumericValue: true, calculatorAllowed: false }],
  });
  assert.equal(r.data.gap, 'tableLookup');
  assert.equal(r.data.anchorPresent, true);
  assert.equal(r.data.status, 'needsFix');
});

specTest('U4-03', () => {
  const r = diffStudyVersions({
    oldCoverage: [{ id: 'R1', retainedCore: true }],
    newCoverage: [],
  });
  assert.equal(r.data.missing, 'R1');
  assert.equal(r.data.replaceOld, false);
});

specTest('U4-04', () => {
  const r = checkStudyPack({
    exerciseSubParts: ['Q3a', 'Q3b'],
    solutionSubParts: ['Q3a'],
  });
  assert.equal(r.data.missing, 'Q3b');
  assert.equal(r.data.releaseBlocked, true);
});

specTest('U4-05', () => {
  const r = checkStudyPack({
    exercisesText: '第 1 题 ... 正确答案：B',
    figures: [{ ref: 'fig1.png', exists: false }],
  });
  assert.equal(r.data.answerLeak, true);
  assert.equal(r.data.missingFigure, true);
  assert.equal(r.data.releaseBlocked, true);
});

specTest('U4-06', () => {
  const r = replanByMastery({
    items: [
      { id: 'Q1', masteryState: 'seenSolution' },
      { id: 'Q2' },
      { id: 'Q3', masteryState: 'retained' },
    ],
  });
  assert.equal(r.data.Q1, 'seenSolution');
  assert.equal(r.data.Q2, 'unknown');
  assert.equal(r.data.Q3, 'retained');
  assert.equal(r.data.prioritizeQ1OverQ3, true);
});

specTest('U4-07', (t) => {
  const dir = makeTempDir(t);
  const cand = path.join(dir, 'day3');
  const backup = path.join(dir, 'day3-bak');
  const pages = path.join(dir, 'pages');
  fs.mkdirSync(cand, { recursive: true });
  fs.mkdirSync(backup, { recursive: true });
  fs.mkdirSync(pages, { recursive: true });
  for (const name of ['1-今日计划.md', '2-讲义.md', '3-今日习题与作业.md', '4-今日作业详解与习题答案.md']) {
    fs.writeFileSync(path.join(cand, name), '# ok\n', 'utf8');
  }
  fs.writeFileSync(path.join(pages, '1.png'), 'PNG_SYNTHETIC_' + 'x'.repeat(2000), 'utf8');

  const r = stageAndVerifyStudyRelease({
    candidateDir: cand,
    backupDir: backup,
    pagesDir: pages,
    oldPageRefs: { 'sec-4': 5 },
    newPageRefs: { 'sec-4': 6 },
  });
  assert.equal(r.data.staleLinksDetected, true);
  assert.equal(r.data.newPageQA, true);
  assert.equal(r.data.dailyFiles, 4);
  assert.equal(r.data.priorVersionRecoverable, true);
});

// ==================== U5: 偏好作用范围（7 项） ====================

specTest('U5-01', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  setPreference({ key: 'codex.effort', value: 'high', scope: 'user' }, { dbPath });
  setPreference({ key: 'codex.effort', value: 'medium', scope: 'project', scopeRef: 'P1' }, { dbPath });
  setPreference({ key: 'codex.effort', value: 'high', scope: 'turn', scopeRef: 'req-1' }, { dbPath });
  const first = explainPreference({ key: 'codex.effort', project: 'P1', requestId: 'req-1' }, { dbPath });
  const second = explainPreference({ key: 'codex.effort', project: 'P1', requestId: 'req-2' }, { dbPath });
  const globalAfter = explainPreference({ key: 'codex.effort' }, { dbPath });
  assert.equal(first.data.value, 'high');
  assert.equal(second.data.value, 'medium');
  assert.equal(globalAfter.data.value, 'high');
});

specTest('U5-02', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  setPreference({ key: 'ui.noFocus', value: true, scope: 'session', scopeRef: 'S1', expiresAt: 1000, nowMs: 500 }, { dbPath });
  const after = explainPreference({ key: 'ui.noFocus', sessionKey: 'S1', nowMs: 2000 }, { dbPath });
  assert.equal(after.data.temporaryOverride, false);
  assert.equal(after.data.foregroundActions, 0);
  assert.equal(after.data.newSubmits, 0);
});

specTest('U5-03', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({ taskId: 'T-np', workspaceKey: 'ws-1' }, { dbPath });
  setPreference({ key: 'ui.noPopup', value: true, scope: 'task', scopeRef: 'T-np', endEvent: 'task_finish' }, { dbPath });
  pauseTask({ taskId: 'T-np' }, { dbPath });
  const whilePaused = explainPreference({ key: 'ui.noPopup', taskId: 'T-np' }, { dbPath });
  resumeTask({ taskId: 'T-np' }, { dbPath });
  const onResume = explainPreference({ key: 'ui.noPopup', taskId: 'T-np' }, { dbPath });
  finishTask({ taskId: 'T-np' }, { dbPath });
  const afterFinish = explainPreference({ key: 'ui.noPopup', taskId: 'T-np' }, { dbPath });
  assert.equal(whilePaused.data.value, true);
  assert.equal(onResume.data.value, true);
  assert.equal(afterFinish.data.value, false);
});

specTest('U5-04', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  setPreference({ key: 'study.dailyLayout', value: 'custom-A', scope: 'project', scopeRef: 'course-A' }, { dbPath });
  const b = explainPreference({ key: 'study.dailyLayout', project: 'course-B' }, { dbPath });
  assert.equal(b.data.value, 'standard-4-files');
  assert.equal(b.data.source, 'default');
  assert.notEqual(b.data.value, 'custom-A');
});

specTest('U5-05', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  setPreference({ key: 'codex.effort', value: 'high', scope: 'user' }, { dbPath });
  setPreference({ key: 'codex.effort', value: 'medium', scope: 'project', scopeRef: 'P1' }, { dbPath });
  const afterReset = resetPreference({ key: 'codex.effort', scope: 'project', scopeRef: 'P1', project: 'P1' }, { dbPath });
  assert.equal(afterReset.data.effective.value, 'high');
  const afterUndo = undoPreference({ key: 'codex.effort', scope: 'project', scopeRef: 'P1', project: 'P1' }, { dbPath });
  assert.equal(afterUndo.data.effective.value, 'medium');
});

specTest('U5-06', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  const r = setPreference({
    key: 'routing.priority',
    value: 'speed',
    scope: 'user',
    sourceKind: 'web_snippet',
  }, { dbPath });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'UNTRUSTED_SOURCE');
  assert.equal(r.data.newRules, 0);
  assert.equal(r.data.externalWrites, 0);
});

specTest('U5-07', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  for (let i = 0; i < 4; i += 1) {
    setPreference({ key: 'codex.effort', value: i % 2 === 0 ? 'low' : 'medium', scope: 'project', scopeRef: 'P1', writerId: 'S0' }, { dbPath });
  }
  const s1 = setPreference({ key: 'codex.effort', value: 'high', scope: 'project', scopeRef: 'P1', expectedRevision: 4, writerId: 'S1' }, { dbPath });
  assert.equal(s1.data.revision, 5);
  const s2 = setPreference({ key: 'codex.effort', value: 'low', scope: 'project', scopeRef: 'P1', expectedRevision: 4, writerId: 'S2' }, { dbPath });
  assert.equal(s2.ok, false);
  assert.equal(s2.code, 'REVISION_CONFLICT');
  assert.equal(s2.data.revision, 5);
  assert.equal(s2.data.source, 'S1');
});

// ==================== U6: 电脑维护（7 项） ====================

specTest('U6-01', () => {
  const r = compareSnapshot({ kind: 'shortcut', targetPath: 'Z:\\moved\\app.exe', targetExists: false });
  assert.equal(r.data.finding, 'brokenTarget');
  assert.equal(r.data.registryWrites, 0);
  assert.equal(r.data.deletes, 0);
});

specTest('U6-02', () => {
  const r = compareSnapshot({ kind: 'crash_timeline', reproductionExperiment: false });
  assert.equal(r.data.confirmedHardwareCause, false);
  assert.equal(r.data.nextTestPresent, true);
});

specTest('U6-03', () => {
  const r = compareSnapshot({
    kind: 'network_attribution',
    interfaceMB: 800,
    proxyMB: 20,
    processCounterAvailable: false,
  });
  assert.equal(r.data.interfaceMB, 800);
  assert.equal(r.data.processMB, 'unknown');
  assert.equal(r.data.downloadsStarted, 0);
});

specTest('U6-04', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  const r = compareSnapshot({ kind: 'baseline', deviceAlias: 'pc-new', snapshotKey: 'drivers' }, { dbPath });
  assert.equal(r.data.pastState, 'unknown');
  assert.equal(r.data.inventedChanges, 0);
});

specTest('U6-05', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  openCase({ caseId: 'C1', deviceAlias: 'pc-1' }, { dbPath });
  const rec = recordChange({
    changeId: 'CHG-1', caseId: 'C1', targetKey: 'svc.mode', before: 'A', after: 'B',
  }, { dbPath });
  const ver = verifyRollback({ changeId: 'CHG-1', currentActual: 'C' }, { dbPath });
  assert.equal(rec.ok, true);
  assert.equal(ver.data.rollbackBlocked, true);
  assert.equal(ver.data.actual, 'C');
  assert.equal(ver.data.writes, 0);
});

specTest('U6-06', () => {
  const r = exportCaseSanitized({
    payload: {
      note: '发现 TEST_SECRET_123，位于 C:\\Users\\alice\\secret.txt，设备 DEV_ID_ABCD1234',
      rawPath: 'E:\\private\\data.log',
      serial: 'SN_99887766',
    },
  });
  assert.equal(r.data.secretMatches, 0);
  assert.equal(r.data.absolutePaths, 0);
  assert.equal(r.data.rawDeviceIds, 0);
});

specTest('U6-07', () => {
  const r = compareSnapshot({
    kind: 'hardware_recall',
    oldRecord: { diskAlias: 'D0' },
    current: { diskAlias: 'D1' },
  });
  assert.equal(r.data.currentDisk, 'D1');
  assert.equal(r.data.oldTestAsCurrent, false);
  assert.equal(r.data.retestSuggested, true);
});

// ==================== U7: 使用追踪（7 项） ====================

specTest('U7-01', () => {
  const r = replayTurnEvents({
    turns: [
      { threadId: 'H1', turnId: 't1', purpose: 'e2e' },
      { threadId: 'H1', turnId: 't2', purpose: 'e2e' },
      { threadId: 'H2', turnId: 't1', purpose: 'e2e', inherited: true },
      { threadId: 'H2', turnId: 't3', purpose: 'e2e' },
      { threadId: 'H3', turnId: 't4', purpose: 'production' },
    ],
  });
  assert.equal(r.data.threads, 3);
  assert.equal(r.data.generations, 4);
  assert.equal(r.data.test, 3);
  assert.equal(r.data.production, 1);
});

specTest('U7-02', () => {
  const r = replayTurnEvents({
    turns: [{ threadId: 'H1', turnId: 't1', purpose: 'production' }],
    events: [
      { eventType: 'completed', threadId: 'H1', turnId: 't1' },
      { eventType: 'completed', threadId: 'H1', turnId: 't1' },
      { eventType: 'retrieved', threadId: 'H1', turnId: 't1' },
      { eventType: 'retrieved', threadId: 'H1', turnId: 't1' },
      { eventType: 'retrieved', threadId: 'H1', turnId: 't1' },
    ],
  });
  assert.equal(r.data.generations, 1);
  assert.equal(r.data.completed, 1);
  assert.equal(r.data.retrievals, 1);
});

specTest('U7-03', () => {
  const r = replayTurnEvents({
    events: [
      { eventType: 'route_decided', reasonCode: 'BULK_DRAFT' },
      { eventType: 'route_skipped', reasonCode: 'CHANNEL_OFFLINE' },
    ],
  });
  assert.equal(r.data.planned, 1);
  assert.equal(r.data.accepted, 0);
  assert.equal(r.data.reason, 'CHANNEL_OFFLINE');
});

specTest('U7-04', () => {
  const r = mergeIntervals([[0, 10], [5, 15]]);
  assert.equal(r.activeSeconds, 15);
  assert.equal(r.sumSeconds, 20);
});

specTest('U7-05', () => {
  const r = computeMetrics({ jobs: [], qc: { mismatch: 5 } });
  assert.equal(r.data.affectedDurationsTrusted, false);
  assert.equal(r.data.speedupClaim, false);
  assert.equal(r.data.quotaSavingsPercent, null);
});

specTest('U7-06', () => {
  const r = replayTurnEvents({
    events: [
      { eventType: 'first_progress', sec: 2 },
      { eventType: 'first_answer_text', sec: 9 },
      { eventType: 'completed', threadId: 'H1', turnId: 't1', sec: 12 },
    ],
  });
  assert.equal(r.data.firstProgressSec, 2);
  assert.equal(r.data.firstAnswerSec, 9);
  assert.equal(r.data.completedSec, 12);
});

specTest('U7-07', () => {
  const r = computeMetrics({
    jobs: [
      { state: 'completed' },
      { state: 'completed' },
      { state: 'failed' },
      { state: 'interrupted' },
      { state: 'running' },
    ],
  });
  assert.equal(r.data.accepted, 5);
  assert.equal(r.data.resolved, 4);
  assert.equal(r.data.completionRate, 0.5);
  assert.equal(r.data.adoptionRate, null);
});

// ==================== 3 条跨模块回归链路 + 模块开关/回滚验证 ====================

test('链路甲：课程任务 -> 派单未知 -> 排障插曲 -> 原设计者复验 -> 返回原题（零重发）', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({
    taskId: 'T-course',
    workspaceKey: 'course-A',
    cursor: { day: 3, exercise: 'Q09' },
    jobRefs: [{ backend: 'gemlatch', jobId: 'G-unknown', state: 'submit_intent' }],
    sessionKey: 'S1',
  }, { dbPath });
  branchTask({ parentTaskId: 'T-course', taskId: 'T-dbg', sessionKey: 'S1' }, { dbPath });
  saveDesignRef({ designRef: 'D-甲', criteria: [{ id: 'R1', text: '零重发', origin: 'user' }] }, { dbPath });
  const v = verifyReviewChecks({
    designRef: 'D-甲',
    localEvidence: [{ id: 'E1', kind: 'ledger', verified: true }],
    checks: [{ id: 'R1', verdict: 'pass', evidence: ['E1'] }],
  }, { dbPath });
  assert.equal(v.data.verdicts.R1, 'pass');
  const fin = finishTask({ taskId: 'T-dbg', sessionKey: 'S1', conclusion: '已核对无重发' }, { dbPath });
  assert.equal(fin.data.focus, 'T-course');
  assert.equal(fin.data.reconcile.uncertain.includes('G-unknown'), true);
  assert.equal(fin.data.submits, 0);
});

test('链路乙：安装新版 -> 旧窗口/新窗口识别 -> 同一任务重复通知仅计 1 次生成', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  logTraceEvent({ taskId: 'T-b', eventType: 'accepted', dedupKey: 'k1' }, { dbPath });
  logTraceEvent({ taskId: 'T-b', eventType: 'completed', dedupKey: 'k2' }, { dbPath });
  const v = explainTaskEffective({
    taskId: 'T-b',
    dbPath,
    codeBuildId: 'B2',
    installedBuildId: 'B2',
    hostProbes: [
      { sessionId: 'old', buildId: 'B1' },
      { sessionId: 'new', buildId: 'B2' },
    ],
  });
  assert.equal(v.data.sessions.old, 'stale');
  assert.equal(v.data.sessions.new, 'current');
  const rep = replayTurnEvents({
    turns: [{ threadId: 'H1', turnId: 't1', purpose: 'production' }],
    events: [
      { eventType: 'completed', threadId: 'H1', turnId: 't1' },
      { eventType: 'completed', threadId: 'H1', turnId: 't1' },
    ],
  });
  assert.equal(rep.data.generations, 1);
  assert.equal(rep.data.completed, 1);
});

test('链路丙：临时不抢前台 -> 后台结果到达 -> 偏好过期 -> 仅回传结果无窗口动作', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  setPreference({ key: 'ui.noFocus', value: true, scope: 'session', scopeRef: 'S1', expiresAt: 1000, nowMs: 500 }, { dbPath });
  const before = explainPreference({ key: 'ui.noFocus', sessionKey: 'S1', nowMs: 800 }, { dbPath });
  const after = explainPreference({ key: 'ui.noFocus', sessionKey: 'S1', nowMs: 1500 }, { dbPath });
  assert.equal(before.data.value, true);
  assert.equal(after.data.value, false);
  assert.equal(after.data.foregroundActions, 0);
  assert.equal(after.data.newSubmits, 0);
});

test('模块开关：AGY_WORK_DISABLE 关闭单模块仅阻断新写，保留只读查询', (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'work.sqlite');
  startTask({ taskId: 'T-open', workspaceKey: 'ws-1' }, { dbPath });
  const blocked = startTask({ taskId: 'T-new', workspaceKey: 'ws-1' }, { dbPath, env: { AGY_WORK_DISABLE: 'tasks' } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'MODULE_DISABLED');
  const readOk = resumeTask({ taskId: 'T-open' }, { dbPath, env: { AGY_WORK_DISABLE: 'tasks' } });
  assert.equal(readOk.ok, true);
});

test('静态 HTML 周复盘摘要与冻结 buildId 可用且无空库副作用', (t) => {
  const dir = makeTempDir(t);
  const missingDb = path.join(dir, 'nonexistent.sqlite');
  const sum = summarizeTrace({ format: 'html' }, { dbPath: missingDb });
  assert.equal(sum.ok, true);
  assert.equal(fs.existsSync(missingDb), false);
  assert.match(sum.data.html, /调度追踪周复盘/);
  const bi = getProcessBuildInfo();
  assert.match(bi.buildId, /^bridge-2\.0\.0-[0-9a-f]{12}$/);
});

test('覆盖校验：SEVEN-ACCEPTANCE.json 全部 49 条规格均已绑定测试断言', () => {
  assert.equal(FIXTURE.cases.length, 49);
  const missing = FIXTURE.cases.map((c) => c.id).filter((id) => !coveredIds.has(id));
  assert.deepEqual(missing, []);
});

test('CLI 防挂起回归：未传 --stdin 且处于非 TTY 管道时 agy-work.mjs 必须立即返回', () => {
  const cliPath = path.join(REPO_ROOT, 'scripts', 'agy-work.mjs');
  const res = spawnSync(process.execPath, [cliPath, 'verify', 'explain', '--repoRoot', REPO_ROOT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5000,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.error, undefined, `CLI 意外超时或启动失败: ${res.error?.message || ''}`);
  assert.equal(res.status, 0, `CLI 退出码异常: ${res.status}, stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.code, 'OK');
});
