import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { resolveRelayRoute, route } from '../gemlatch-web/desktop.mjs';
import { runCli } from '../gemlatch-web/gemlatch-cli.mjs';
import { TOOLS, handleRequest } from '../gemlatch-web/mcp-server.mjs';
import {
  scope as hostScope,
  status as hostStatus,
  plan as hostPlan,
  control as hostControl,
  collect as hostCollect,
  rebind as hostRebind,
  prune as hostPrune,
  hostEvents as hostGetEvents,
  outbox as hostOutbox,
  ackOutbox as hostAckOutbox,
  checkContinue as hostCheckContinue,
} from '../gemlatch-web/relay-host.mjs';
import { journal } from '../gemlatch-web/relay-journal.mjs';
import { locations, load } from '../gemlatch-web/relay-scan.mjs';
import { submitAndWait, checkFirstSendIntent, createDryRunAdapter } from '../gemlatch-web/relay-oneshot.mjs';
import { executeRestrictedContinue, createSerialGate, parseBoundSessionEvidence } from '../gemlatch-web/relay-ui.mjs';
import { isAllowedRelayTrigger } from '../gemlatch-web/relay-win-ui.mjs';
import { resolveTrustedAccountHash } from '../gemlatch-web/relay-account.mjs';
import {
  buildJobQaManifest,
  collectDesktopRelayJob,
  peekDesktopRelayJob,
  recordDesktopRelayRevision,
} from '../gemlatch-web/desktop-relay.mjs';
import { readDesktopRelayReceipt } from '../scripts/work/adapters.mjs';
import { showSnapshot } from '../scripts/work/snapshot.mjs';
import { openWorkDb } from '../scripts/work/db.mjs';
import { scopedKey } from '../scripts/work/evidence.mjs';

const hostScript = fileURLToPath(new URL('../gemlatch-web/relay-host.mjs', import.meta.url));
const watchScript = fileURLToPath(new URL('../gemlatch-web/relay-watch.mjs', import.meta.url));
const pageQaScript = fileURLToPath(new URL('../scripts/page-qa.mjs', import.meta.url));

const ACCT = 'c'.repeat(64);
const ACCT_OTHER = 'a'.repeat(64);
const BINDING = 'b'.repeat(64);
const BINDING_OTHER = 'e'.repeat(64);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function makeEnv(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'relay-r2-'));
  const jobs = join(dir, 'jobs');
  const root = join(dir, 'agy-desktop-r2test');
  const work = join(dir, 'work');
  for (const d of [jobs, root, work]) fs.mkdirSync(d, { recursive: true });
  const sc = hostScope(jobs, root, work, ACCT);
  const children = new Set();
  const prevRoot = process.env.AGY_DESKTOP_ROOT;
  const prevAcct = process.env.AGY_ACCOUNT_HASH;
  process.env.AGY_DESKTOP_ROOT = root;
  process.env.AGY_ACCOUNT_HASH = ACCT;

  const startHost = async () => {
    const child = spawn(process.execPath, [hostScript, 'serve', jobs, root, work], {
      cwd: dir,
      windowsHide: true,
      env: { ...process.env, AGY_ACCOUNT_HASH: ACCT },
    });
    children.add(child);
    child.once('exit', () => children.delete(child));
    const line = await once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) });
    assert.equal(JSON.parse(String(line[0])).state, 'host_ready');
    // stdout 仅表示进程已启动。等父进程在 SQLite 里也能读到有效租约。
    for(let i=0;i<50;i++){
      if(hostStatus(sc).host==='live')break;
      await wait(40);
    }
    assert.equal(hostStatus(sc).host,'live','host heartbeat not observable after ready');
    return child;
  };

  const stopHost = async (child) => {
    if (!child || !children.has(child)) return;
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    await done;
  };

  const writeUnitOutput = (jobId, unitId, { text = '# Synthetic\n\nValid offline content for relay-r2 check.', attempt = null } = {}) => {
    const loc = locations(jobId, jobs, root);
    const { m } = load(loc);
    const u = m.units.find((x) => x.unit_id === unitId);
    const uDir = join(loc.dir, 'units', unitId);
    const token = fs.readFileSync(join(uDir, 'request.txt'), 'utf8').match(/"token"\s*:\s*"([^"]+)"/)[1];
    const att = attempt ?? u.attempt;
    fs.writeFileSync(join(uDir, 'output', u.artifact), text, 'utf8');
    fs.writeFileSync(join(uDir, 'output', 'DONE.json'), JSON.stringify({
      schema: 'agy.desktop.done.v2',
      job_id: jobId,
      unit_id: unitId,
      attempt: att,
      token,
      status: 'ok',
      artifact: u.artifact,
    }), 'utf8');
  };

  t.after(async () => {
    if (prevRoot === undefined) delete process.env.AGY_DESKTOP_ROOT;
    else process.env.AGY_DESKTOP_ROOT = prevRoot;
    if (prevAcct === undefined) delete process.env.AGY_ACCOUNT_HASH;
    else process.env.AGY_ACCOUNT_HASH = prevAcct;
    for (const c of children) {
      const done = once(c, 'exit');
      c.kill('SIGKILL');
      await done;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  });

  return { dir, jobs, root, work, sc, startHost, stopHost, writeUnitOutput };
}

test('P0-06) hosted 路由互斥、无 scope/宿主离线 fail-closed、MCP 保持 6 工具且旧契约不回归', async (t) => {
  const { dir, jobs, root, work, startHost } = makeEnv(t);
  // 旧契约：route({}) === 'web'，MCP TOOLS === 6
  assert.equal(route({}), 'web');
  assert.equal(TOOLS.length, 6);

  // hosted 与 watch 互斥，hosted 仅允许 desktop
  assert.equal(resolveRelayRoute({ hosted: true, watch: true }).code, 'param_conflict');
  assert.equal(resolveRelayRoute({ hosted: true, backend: 'web' }).code, 'param_conflict');
  assert.equal(resolveRelayRoute({ hosted: true, backend: 'desktop' }).mode, 'desktop_hosted');

  const specPath = join(dir, 'single-spec.json');
  fs.writeFileSync(specPath, JSON.stringify({
    units: [{ unit_id: 'u1', format: 'md', out_file: 'out.md', prompt: 'offline test', min_chars: 10 }],
  }), 'utf8');

  // 宿主离线：CLI 与 MCP 均 fail-closed，绝不建包不回退 Web
  const offCli = await runCli(['batch', 'plan', '--hosted', '--spec', specPath, '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(offCli.ok, false);
  assert.equal(offCli.neverRedispatch, true);
  assert.deepEqual(fs.readdirSync(root), []);

  const conflictCli = await runCli(['batch', 'plan', '--hosted', '--watch', '--spec', specPath, '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(conflictCli.ok, false);
  assert.equal(conflictCli.status, 'param_conflict');

  // 无合法 64-hex account_hash 拒绝
  const prevAcct = process.env.AGY_ACCOUNT_HASH;
  process.env.AGY_ACCOUNT_HASH = 'short';
  try {
    const badAcct = await runCli(['host', 'health', '--workdir', work, '--jobs-dir', jobs]);
    assert.equal(badAcct.ok, false);
    assert.equal(badAcct.status, 'account_hash_required');
  } finally {
    process.env.AGY_ACCOUNT_HASH = prevAcct;
  }

  // MCP TOOLS 仍为 6，且 hosted+watch 冲突与宿主离线拒绝
  const mcpConflict = await handleRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'gemlatch_delegate', arguments: { workdir: work, jobs_dir: jobs, hosted: true, watch: true, prompt: 'x' } },
  });
  assert.equal(mcpConflict.result.isError, true);
  assert.match(mcpConflict.result.content[0].text, /param_conflict/);

  // 宿主上线后：MCP hosted 建单成功，<=1KiB
  await startHost();
  const mcpOk = await handleRequest({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'gemlatch_prepare_handoff', arguments: { workdir: work, jobs_dir: jobs, hosted: true, prompt: 'offline', out_file: 'a.md', account_hash: ACCT } },
  });
  assert.equal(mcpOk.result.isError, false);
  const parsed = JSON.parse(mcpOk.result.content[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.managed, true);
  assert.ok(Buffer.byteLength(JSON.stringify(parsed)) <= 1024);

  // MCP status --hosted
  const mcpSt = await handleRequest({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'gemlatch_status', arguments: { job_id: parsed.job, workdir: work, jobs_dir: jobs, hosted: true, account_hash: ACCT } },
  });
  assert.equal(mcpSt.result.isError, false);
  assert.equal(JSON.parse(mcpSt.result.content[0].text).managed, true);
});

test('P0-07) sent+binding 生效、无进度 300s 可报警、非本会话或 relay-watch 无绑定 ended 被拒收', async (t) => {
  const { jobs, root, work, sc, startHost } = makeEnv(t);
  await startHost();
  const p = await hostPlan(sc, { units: [{ unit_id: 'u1', format: 'md', out_file: 'o.md', prompt: 'test', min_chars: 10 }] });
  assert.equal(p.ok, true);
  hostControl(sc, p.job, 'sent', BINDING);
  const s = hostStatus(sc, p.job);
  assert.equal(s.sent, true);
  assert.equal(s.bound, true);
  assert.throws(() => hostControl(sc, p.job, 'ended', BINDING_OTHER));
  assert.equal(hostControl(sc, p.job, 'ended', BINDING).recorded, 'ended');

  // relay-watch CLI：无绑定 ended 必须拒收（scoped:false）
  const loc = locations(p.job, jobs, root);
  const rwNoBind = spawnSync(process.execPath, [watchScript, 'ended', p.job, jobs, root], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(rwNoBind.status, 0);
  assert.match(rwNoBind.stdout, /signal_rejected/);

  // 首份无进度 300 秒报警：通过 journal 离线时钟验证 check_stall
  const dbPath = join(jobs, 'stall-300s.watch.sqlite');
  let now = 1000;
  const jr = journal(dbPath, 'stall-300s', { clock: () => now });
  try {
    jr.claim('r1', 2, 'own1');
    jr.sample('own1', jr.read().rev, { ok: 0, files: 0, receipts: 0, failed: 0, onlyLast: false, writing: false, valid: true, marks: [], changed: false });
    jr.signal('sent', 'r1', { binding: BINDING, scoped: true });
    assert.equal(jr.signal('ended', 'r1', { scoped: false }), null);
    assert.equal(jr.signal('ended', 'r1', { binding: BINDING_OTHER, scoped: true }), null);
    now += 301000;
    const after = jr.sample('own1', jr.read().rev, { ok: 0, files: 0, receipts: 0, failed: 0, onlyLast: false, writing: false, valid: true, marks: [], changed: false });
    assert.equal(after, null); // 租约已过 60s，需正常心跳续期后判断
    const j2 = journal(dbPath, 'stall-300s', { clock: () => now });
    try {
      const rec = j2.claim('r1', 2, 'own2');
      const stalled = j2.sample('own2', rec.rev, { ok: 0, files: 0, receipts: 0, failed: 0, onlyLast: false, writing: false, valid: true, marks: [], changed: false });
      assert.equal(stalled.state, 'check_stall');
    } finally { j2.close(); }
  } finally { jr.close(); }
  assert.ok(fs.existsSync(loc.db));
});

test('P0-08) host_events 结构化退出记录、rebind 补单换轮、未决禁止 rebind 与安全 prune', async (t) => {
  const { jobs, root, work, sc, startHost, stopHost, writeUnitOutput } = makeEnv(t);
  const h1 = await startHost();
  const p = await hostPlan(sc, {
    units: [
      { unit_id: 'u1', format: 'md', out_file: '1.md', prompt: 'one', min_chars: 20 },
      { unit_id: 'u2', format: 'md', out_file: '2.md', prompt: 'two', min_chars: 20 },
    ],
  });
  const id = p.job;
  // 写入 u1 合法 + u2 过短导致失败，显式 collect --forceNew 推进 resume_round
  writeUnitOutput(id, 'u1', { text: '# One\n\nLong enough valid content for unit one check.' });
  writeUnitOutput(id, 'u2', { text: 'short' });
  const c1 = collectDesktopRelayJob(id, jobs, { stableWindowMs: 20, autoPrepareResume: true });
  assert.equal(c1.verified_units, 1);
  assert.ok(c1.resume_trigger_text);

  // rebind 应归档旧轮进 jobs_history 并重新托管新轮
  const rb = await hostRebind(sc, id);
  assert.equal(rb.ok, true);
  assert.equal(rb.managed, true);

  const regDb = new DatabaseSync(sc.file, { readOnly: true });
  try {
    const hist = regDb.prepare('SELECT * FROM jobs_history WHERE job=?').all(id);
    assert.equal(hist.length, 1);
    assert.equal(hist[0].reason, 'round_rebound');
  } finally { regDb.close(); }

  // stop 后可 prune（需未决 intent 为空）
  hostControl(sc, id, 'stop');
  const pr0 = hostPrune(sc, { maxAgeMs: 0 });
  assert.equal(pr0.archived, 1);

  // 未决 send_unknown 禁止 prune 与 rebind
  const p2 = await hostPlan(sc, { units: [{ unit_id: 'u1', format: 'md', out_file: 'x.md', prompt: 'two', min_chars: 10 }] });
  const loc2 = locations(p2.job, jobs, root);
  const jr2 = journal(loc2.db, p2.job);
  try {
    const s = jr2.read();
    const dbW = new DatabaseSync(loc2.db);
    try {
      dbW.prepare('UPDATE state SET body=? WHERE id=1').run(JSON.stringify({ ...s, state: 'send_unknown', intent: 'reserved' }));
    } finally { dbW.close(); }
  } finally { jr2.close(); }
  await assert.rejects(() => hostRebind(sc, p2.job), /round_unchanged|unresolved_intent/);
  // 直接手动模拟新轮 + reserved intent -> rebind 必须抛 unresolved_intent
  const metaPath2 = join(jobs, `${p2.job}.json`);
  const meta2 = JSON.parse(fs.readFileSync(metaPath2, 'utf8'));
  meta2.units[0].attempt = 2;
  fs.writeFileSync(metaPath2, JSON.stringify(meta2), 'utf8');
  await assert.rejects(() => hostRebind(sc, p2.job), /unresolved_intent/);

  // 验证 host_events 记录了 host_ready；注意 Windows 上 child.kill('SIGTERM') 直接 TerminateProcess 不走 finally，
  // 通过 in-process serve + AbortController 验证优雅退出事件，避免 Windows 信号差异。
  await stopHost(h1);
  const ev = hostGetEvents(sc, 10);
  assert.equal(ev.ok, true);
  assert.ok(ev.events.some((e) => e.kind === 'host_ready'));
  const { serve: hostServe } = await import('../gemlatch-web/relay-host.mjs');
  const ac = new AbortController();
  const serving = hostServe(sc, {
    signal: ac.signal,
    onReady: () => { setTimeout(() => ac.abort(), 50); },
  });
  // 等上一进程租约过期或直接用新目录验证 exit 事件
  await serving.catch(() => {});
  const dir2 = fs.mkdtempSync(join(os.tmpdir(), 'relay-r2-ev-'));
  try {
    const [j2, r2, w2] = ['jobs', 'agy-desktop-r2ev', 'work'].map((n) => join(dir2, n));
    for (const d of [j2, r2, w2]) fs.mkdirSync(d, { recursive: true });
    const sc2 = hostScope(j2, r2, w2, ACCT);
    const ac2 = new AbortController();
    await hostServe(sc2, { signal: ac2.signal, onReady: () => setTimeout(() => ac2.abort(), 50) });
    const ev2 = hostGetEvents(sc2, 10);
    assert.ok(ev2.events.some((e) => e.kind === 'host_ready'));
    assert.ok(ev2.events.some((e) => e.kind === 'exit' && e.reason === 'aborted'));
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test('P0-09) outbox 作用域隔离、adapters/snapshot 只读展示宿主状态与跨账号拦截', async (t) => {
  const { dir, jobs, root, work, sc, startHost } = makeEnv(t);
  await startHost();
  const p = await hostPlan(sc, { units: [{ unit_id: 'u1', format: 'md', out_file: 'o.md', prompt: 'p', min_chars: 10 }] });
  const id = p.job;
  const loc = locations(id, jobs, root);

  // 写入一条模拟关键状态通知到 outbox
  const jr = journal(loc.db, id);
  try {
    const cur = jr.read();
    jr.sample(cur.owner, cur.rev, { ok: 0, files: 1, receipts: 0, failed: 1, onlyLast: false, writing: false, valid: false, marks: [], changed: true });
  } finally { jr.close(); }

  const ob = hostOutbox(sc, id);
  assert.equal(ob.ok, true);
  assert.ok(ob.count >= 1);

  // 跨账号访问 outbox 拒绝
  const foreignSc = hostScope(jobs, root, work, ACCT_OTHER);
  assert.throws(() => hostOutbox(foreignSc, id), /scope_mismatch/);

  // peekDesktopRelayJob 纯只读显示 hostStatus
  const peek = peekDesktopRelayJob(id, jobs);
  assert.equal(peek.host_status, 'live');
  assert.equal(peek.readOnly, true);

  // adapters.mjs 自包含只读查询：正确账号返回宿主状态与待读通知，错误账号返回 ACCOUNT_MISMATCH
  const adOk = readDesktopRelayReceipt({ jobsDir: jobs, jobId: id, accountHash: ACCT, workspaceRoot: work });
  assert.equal(adOk.status, 'observed');
  assert.equal(adOk.receipt.hostStatus, 'live');
  assert.ok(adOk.receipt.pendingOutboxCount >= 1);
  assert.match(adOk.receipt.summary, /宿主=live/);
  assert.match(adOk.receipt.summary, /待读通知=/);

  const adBad = readDesktopRelayReceipt({ jobsDir: jobs, jobId: id, accountHash: ACCT_OTHER, workspaceRoot: work });
  assert.equal(adBad.status, 'account_mismatch');
  assert.equal(adBad.receipt.reason, 'ACCOUNT_MISMATCH');

  // snapshot.mjs 只读面板可见待读通知告警
  const workDbPath = join(dir, 'work.sqlite');
  const wdb = openWorkDb({ create: true, dbPath: workDbPath });
  const wsKey = scopedKey({ workspace: work });
  const nowTs = Date.now();
  wdb.prepare('INSERT INTO tasks(task_id, workspace_key, title, state, next_action, revision, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('t1', wsKey, '测试托管任务', 'waiting', '等通知', 1, nowTs, nowTs);
  wdb.prepare('INSERT INTO task_job_refs(task_id, backend, job_id, state, updated_at) VALUES(?,?,?,?,?)')
    .run('t1', 'desktop', id, 'running', Date.now());
  wdb.close();

  const snap = showSnapshot({ workspace: work, accountHash: ACCT }, { dbPath: workDbPath, relayJobsDir: jobs });
  assert.equal(snap.ok, true);
  assert.ok(snap.data.tasks.length >= 1, JSON.stringify(snap));
  assert.ok(snap.data.tasks[0].attention.some((a) => a.includes('待读通知')));

  // ackOutbox 后待读通知清零
  const ack = hostAckOutbox(sc, id, ob.items[0].key);
  assert.equal(ack.ok, true);
  assert.equal(hostOutbox(sc, id).count, ob.count - 1);
});

test('P1-01) batch plan --hosted 支持 groups 模板 9 单元且 <=1KiB；relay-oneshot 8 分支', async (t) => {
  const { dir, jobs, work, startHost } = makeEnv(t);
  await startHost();

  const tmpl = {
    common: '合成模板测试',
    templates: {
      lesson: { instruction: '讲动机', min: 10 },
      exercise: { instruction: '给题', min: 10 },
      answer: { instruction: '给答', min: 10 },
    },
    groups: ['d5', 'd6', 'd7'].map((id) => ({
      id,
      goal: `主题-${id}`,
      items: ['lesson', 'exercise', 'answer'].map((type) => ({ type, out: `${id}/${type}.md` })),
    })),
  };
  const specFile = join(dir, 'tmpl.json');
  fs.writeFileSync(specFile, JSON.stringify(tmpl), 'utf8');
  const res = await runCli(['batch', 'plan', '--hosted', '--spec', specFile, '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(res.ok, true);
  assert.equal(res.total, 9);
  assert.equal(res.managed, true);
  assert.ok(Buffer.byteLength(JSON.stringify(res)) <= 1024);

  // relay-oneshot 8 分支 + 默认 liveUiAllowed=false 保护
  for (const job of ['quiet', 'missing', 'reused', 'busy', 'drift', 'unknown', 'exception', 'ok']) {
    let calls = 0, sends = 0, waits = 0, sent = 0;
    const scMock = { root: 'test', jobs: dir, account: 'test', key: 'key' };
    const hostMock = {
      plan: () => ({ ok: true, reused: job === 'reused', managed: true, trigger: 'sim', job }),
      status: () => ({ managed: true, state: 'await_trigger', sent: !!sent, files: 0 }),
      control: () => { sent++; },
      waitResult: () => { waits++; return { ok: true, job, state: 'format_ready' }; },
    };
    const uiMock = {
      prepareEmptyTask: async () => {
        calls++;
        return {
          window: '1', conversation: '2', appInstance: '3', account: 'test', root: 'test',
          empty: true, userIdle: true, unlocked: true, draftEmpty: true, notGenerating: job !== 'busy', noPendingPermission: true,
        };
      },
      recheck: async () => job !== 'drift',
      deliverBoundTriggerOnce: async ({ binding }) => {
        sends++;
        if (job === 'exception') throw Error('mock');
        return { binding, confirmedJob: job, newTurn: job !== 'unknown' };
      },
    };
    const r = await submitAndWait({
      host: hostMock, sc: scMock, spec: {}, ui: uiMock, liveUiAllowed: true,
      policy: async () => (job === 'missing' ? null : { automatic: true, quiet: job === 'quiet', stop: false, noFocus: false, noPopup: false }),
    });
    if (['quiet', 'missing', 'reused'].includes(job)) assert.equal(calls, 0);
    assert.equal(sends, ['ok', 'unknown', 'exception'].includes(job) ? 1 : 0);
    assert.equal(waits, job === 'ok' ? 1 : 0);
    if (['ok', 'unknown', 'exception'].includes(job)) assert.equal(checkFirstSendIntent(dir, job), true);
    if (job === 'ok') assert.equal(r.state, 'format_ready');
  }

  // 默认 liveUiAllowed=false 永不触碰 UI
  const dry = await submitAndWait({
    host: { plan: () => ({ ok: true, reused: false, managed: true, trigger: 't', job: 'dry1' }) },
    sc: { root: 'r', jobs: dir, account: 'a', key: 'k' },
    spec: {},
    ui: createDryRunAdapter(),
  });
  assert.equal(dry.state, 'manual');
  assert.equal(dry.uiTouched, false);
});

test('P1-02 & P1-03) check-continue 影子判定（0 UI）及 serialGate 并发心跳防冲突', async (t) => {
  const { jobs, root, sc, startHost } = makeEnv(t);
  await startHost();
  const p = await hostPlan(sc, { units: [{ unit_id: 'u1', format: 'md', out_file: 'o.md', prompt: 'x', min_chars: 10 }] });
  const cc = await hostCheckContinue(sc, p.job, { delay: async () => {} });
  assert.equal(cc.ok, true);
  assert.equal(cc.mode, 'shadow');
  assert.equal(cc.uiTouched, false);
  assert.equal(cc.decision, 'hold');

  // serialGate 保护并发执行，重启后不重复投递
  const dbPath = join(jobs, 'gate.watch.sqlite');
  let now = 10000;
  const jr = journal(dbPath, 'gate', { clock: () => now });
  try {
    const s0 = jr.claim('r1', 2, 'ownA');
    jr.signal('sent', 'r1', { binding: BINDING, scoped: true });
    jr.sample('ownA', jr.read().rev, { ok: 1, files: 1, receipts: 1, failed: 0, onlyLast: true, writing: false, valid: true, marks: [], changed: true });
    jr.signal('ended', 'r1', { binding: BINDING, scoped: true });
    now += 31000;
    const s1 = jr.sample('ownA', jr.read().rev, { ok: 1, files: 1, receipts: 1, failed: 0, onlyLast: true, writing: false, valid: true, marks: [], changed: false });
    assert.equal(s1.state, 'check_stall');

    const gate = createSerialGate();
    let sends = 0;
    const probe = async () => ({
      job: 'gate', round: 'r1', binding: BINDING, at: now, messageDigest: 'msg-1',
      auto: true, focusAllowed: true, unlocked: true, userIdle: true, sameAccount: true,
      sameWindow: true, sameConversation: true, explicitDisconnect: true, draftEmpty: true,
      noNewMessages: true, notGenerating: true, remainingConfirmed: true, quietOff: true, observerHealthy: true,
    });
    const transport = {
      sendLiteralOnce: async (lit) => {
        assert.equal(lit, '继续');
        sends++;
        return { confirmedNewTurn: true };
      },
    };
    const [r1] = await Promise.all([
      executeRestrictedContinue({
        journal: jr, owner: 'ownA',
        trustedHost: { binding: BINDING, prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true } },
        probe, transport, liveUiAllowed: true, serialGate: gate, now: () => now,
        delay: async (ms) => { now += ms; },
      }),
      gate.runExclusive(() => jr.sample('ownA', jr.read().rev, { ok: 1, files: 1, receipts: 1, failed: 0, onlyLast: true, writing: false, valid: true, marks: [], changed: false })),
    ]);
    assert.equal(r1.sent, true);
    assert.equal(sends, 1);

    // 二次调用因已有 intent 不再发送
    const r2 = await executeRestrictedContinue({
      journal: jr, owner: 'ownA',
      trustedHost: { binding: BINDING, prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true } },
      probe, transport, liveUiAllowed: true, serialGate: gate, now: () => now,
      delay: async (ms) => { now += ms; },
    });
    assert.equal(r2.sent, false);
    assert.equal(sends, 1);
  } finally { jr.close(); }
});

test('P1-05) page-qa.mjs --manifest 纳入计划页与长稿页并校验 raw/final 版本摘要', (t) => {
  const { dir } = makeEnv(t);
  const qaDir = join(dir, 'qa');
  fs.mkdirSync(qaDir, { recursive: true });
  const png = Buffer.alloc(6000, 7);
  fs.writeFileSync(join(qaDir, 'plan_p1.png'), png);
  fs.writeFileSync(join(qaDir, 'lesson_p1.png'), Buffer.alloc(6000, 9));

  const planDoc = join(dir, 'plan.md');
  const lessonDoc = join(dir, 'lesson.md');
  fs.writeFileSync(planDoc, '# Plan', 'utf8');
  const rawBody = '# Lesson Raw';
  const finalBody = '# Lesson Revised';
  fs.writeFileSync(lessonDoc, finalBody, 'utf8');

  const manifestPath = join(dir, 'manifest.json');
  const manifest = {
    items: [
      { id: 'plan', doc_path: planDoc, raw_digest: sha256('# Plan'), final_digest: sha256('# Plan'), pages: ['plan_p1.png'], format_ok: true, content_verified: true, retrieved: true },
      { id: 'lesson', doc_path: lessonDoc, raw_digest: sha256(rawBody), final_digest: sha256(finalBody), pages: ['lesson_p1.png'], format_ok: true, content_verified: false, retrieved: true },
    ],
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');

  const r1 = spawnSync(process.execPath, [pageQaScript, qaDir, 'scan', '--manifest', manifestPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.version_mismatch, false);
  assert.equal(j1.docs.length, 2);
  assert.equal(j1.docs[1].revised, true);
  assert.equal(j1.docs[1].version_ok, true);

  // 文件被未登记修改 -> 检出 version_mismatch 且退出码 2
  fs.writeFileSync(lessonDoc, '# Lesson Tampered', 'utf8');
  const r2 = spawnSync(process.execPath, [pageQaScript, qaDir, 'scan', '--manifest', manifestPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(r2.status, 2);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.version_mismatch, true);
  assert.equal(j2.version_mismatches[0].id, 'lesson');
});

function treeSnapshot(baseDir) {
  if (!fs.existsSync(baseDir)) return [];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, ent.name);
      const rel = full.slice(baseDir.length).replaceAll('\\', '/');
      if (ent.isDirectory()) {
        out.push(`D:${rel}`);
        walk(full);
      } else {
        out.push(`F:${rel}:${sha256(fs.readFileSync(full))}`);
      }
    }
  };
  walk(baseDir);
  return out;
}

function hostJobsCount(sc) {
  if (!fs.existsSync(sc.file)) return 0;
  const db = new DatabaseSync(sc.file, { readOnly: true });
  try {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM jobs').get().c) || 0;
  } finally { db.close(); }
}

test('R3-01) dry-run 与 local-only 全入口矩阵防绕过（校验文件树与数据库记录不变）', async (t) => {
  const { dir, jobs, root, work, sc, startHost } = makeEnv(t);
  await startHost();

  const makeSpec = (tag, extra = {}) => {
    const p = join(dir, `spec-${tag}.json`);
    fs.writeFileSync(p, JSON.stringify({
      units: [{ unit_id: 'u1', format: 'md', out_file: `${tag}.md`, prompt: `matrix-${tag}`, min_chars: 10 }],
      ...extra,
    }), 'utf8');
    return p;
  };

  const beforeRoot = treeSnapshot(root);
  const beforeJobs = hostJobsCount(sc);
  const beforeMetaFiles = fs.readdirSync(jobs).filter((n) => n.endsWith('.json')).sort();

  // dry-run 矩阵：batch/host/prepare/delegate/MCP 均零写盘、零登记、无触发句
  for (const [name, fn] of [
    ['batch-dry', () => runCli(['batch', 'plan', '--hosted', '--dry-run', '--spec', makeSpec('b-dry'), '--workdir', work, '--jobs-dir', jobs])],
    ['host-dry', () => runCli(['host', 'plan', '--dry-run', '--spec', makeSpec('h-dry'), '--workdir', work, '--jobs-dir', jobs])],
    ['prep-dry', () => runCli(['prepare', '--hosted', '--dry-run', '--spec', makeSpec('p-dry'), '--workdir', work, '--jobs-dir', jobs])],
    ['del-dry', () => runCli(['delegate', '--hosted', '--dry-run', '--spec', makeSpec('d-dry'), '--workdir', work, '--jobs-dir', jobs])],
    ['mcp-prep-dry', async () => JSON.parse((await handleRequest({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'gemlatch_prepare_handoff', arguments: { workdir: work, jobs_dir: jobs, hosted: true, dry_run: true, prompt: 'mp-dry', out_file: 'mp-dry.md', account_hash: ACCT } } })).result.content[0].text)],
    ['mcp-del-dry', async () => JSON.parse((await handleRequest({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'gemlatch_delegate', arguments: { workdir: work, jobs_dir: jobs, hosted: true, dry_run: true, prompt: 'md-dry', out_file: 'md-dry.md', account_hash: ACCT } } })).result.content[0].text)],
    ['spec-dry', () => runCli(['host', 'plan', '--spec', makeSpec('s-dry', { dry_run: true }), '--workdir', work, '--jobs-dir', jobs])],
  ]) {
    const r = await fn();
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    assert.equal(r.dryRun, true, name);
    assert.equal(r.registered, false, name);
    assert.equal(r.trigger, undefined, name);
  }

  // local-only 矩阵：所有入口（含 spec.local_only）均返回 local_only_blocked
  for (const [name, fn] of [
    ['batch-local', () => runCli(['batch', 'plan', '--hosted', '--local-only', '--spec', makeSpec('b-loc'), '--workdir', work, '--jobs-dir', jobs])],
    ['host-local', () => runCli(['host', 'plan', '--local-only', '--spec', makeSpec('h-loc'), '--workdir', work, '--jobs-dir', jobs])],
    ['prep-local', () => runCli(['prepare', '--hosted', '--local-only', '--spec', makeSpec('p-loc'), '--workdir', work, '--jobs-dir', jobs])],
    ['del-local', () => runCli(['delegate', '--hosted', '--local-only', '--spec', makeSpec('d-loc'), '--workdir', work, '--jobs-dir', jobs])],
    ['spec-local', () => runCli(['host', 'plan', '--spec', makeSpec('s-loc', { local_only: true }), '--workdir', work, '--jobs-dir', jobs])],
    ['mcp-prep-local', async () => JSON.parse((await handleRequest({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'gemlatch_prepare_handoff', arguments: { workdir: work, jobs_dir: jobs, hosted: true, local_only: true, prompt: 'mp-loc', out_file: 'mp-loc.md', account_hash: ACCT } } })).result.content[0].text)],
    ['mcp-del-local', async () => JSON.parse((await handleRequest({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'gemlatch_delegate', arguments: { workdir: work, jobs_dir: jobs, hosted: true, local_only: true, prompt: 'md-loc', out_file: 'md-loc.md', account_hash: ACCT } } })).result.content[0].text)],
  ]) {
    const r = await fn();
    assert.equal(r.ok, false, `${name}: ${JSON.stringify(r)}`);
    assert.equal(r.status, 'local_only_blocked', name);
    assert.equal(r.trigger, undefined, name);
  }

  assert.deepEqual(treeSnapshot(root), beforeRoot);
  assert.equal(hostJobsCount(sc), beforeJobs);
  assert.deepEqual(fs.readdirSync(jobs).filter((n) => n.endsWith('.json')).sort(), beforeMetaFiles);
});

test('R3-02) 自动可信账号解析（SID+唯一profile、多账号/空/非法值阻断）与 host info/ensure', async (t) => {
  const { dir, jobs, work, startHost } = makeEnv(t);
  const fakeAppData = join(dir, 'fake-appdata');
  const dataDir = join(fakeAppData, 'Google', 'Gemini', 'Config', 'Data');
  fs.mkdirSync(join(dataDir, 'p0001'), { recursive: true });
  const fakeSid = () => 'S-1-5-21-123456789-1000-2000-1001';

  const r1 = resolveTrustedAccountHash({ env: {}, localAppData: fakeAppData, sidProvider: fakeSid });
  const r2 = resolveTrustedAccountHash({ env: {}, localAppData: fakeAppData, sidProvider: fakeSid });
  assert.match(r1.accountHash, /^[a-f0-9]{64}$/);
  assert.equal(r1.accountHash, r2.accountHash);
  assert.equal(r1.source, 'win_sid+gemini_profile');

  // 多账号 -> account_ambiguous
  fs.mkdirSync(join(dataDir, 'p0002'), { recursive: true });
  assert.throws(() => resolveTrustedAccountHash({ env: {}, localAppData: fakeAppData, sidProvider: fakeSid }), /account_ambiguous/);

  // 0 个 profile -> account_profile_missing
  fs.rmSync(join(dataDir, 'p0001'), { recursive: true, force: true });
  fs.rmSync(join(dataDir, 'p0002'), { recursive: true, force: true });
  assert.throws(() => resolveTrustedAccountHash({ env: {}, localAppData: fakeAppData, sidProvider: fakeSid }), /account_profile_missing/);

  // 显式非法值仍 fail-closed，不回落自动解析
  assert.throws(() => resolveTrustedAccountHash({ explicit: 'default', env: {}, localAppData: fakeAppData, sidProvider: fakeSid }), /account_hash_required/);

  // host ensure：离线返回 start_daemon_required（绝不静默回退），在线直接复用
  const off = await runCli(['host', 'ensure', '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(off.ok, false);
  assert.equal(off.action, 'start_daemon_required');
  assert.ok(off.daemonCommand && off.daemonCommand.includes('relay-host.mjs'));
  assert.equal(off.neverRedispatch, true);

  await startHost();
  const on = await runCli(['host', 'ensure', '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(on.ok, true);
  assert.equal(on.reused, true);
  assert.equal(on.host, 'live');
});

test('R3-03) parseBoundSessionEvidence 解耦权限与观测 + host oneshot/continue 入口默认零 UI', async (t) => {
  const { dir, jobs, work, sc, startHost } = makeEnv(t);
  // 权限全开但未提供窗口/会话观测 -> 所有身份门控必须为 false
  const evEmpty = parseBoundSessionEvidence(null, {
    job: 'j1', round: 'r1', binding: BINDING,
    prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true },
    expectedAccount: 'acc1', expectedWindow: 'w1', expectedConversation: 'c1',
    observerHealthy: true, remainingConfirmed: true,
  });
  assert.equal(evEmpty.auto, true);
  assert.equal(evEmpty.sameAccount, false);
  assert.equal(evEmpty.sameWindow, false);
  assert.equal(evEmpty.sameConversation, false);
  assert.equal(evEmpty.explicitDisconnect, false);
  assert.equal(evEmpty.draftEmpty, false);

  const evOk = parseBoundSessionEvidence({
    accountId: 'acc1', windowId: 'w1', conversationId: 'c1',
    lastMessageText: '连接已中断，请稍后重试。', draftText: '',
    isGenerating: false, newMessagesAfterDisconnect: false, unlocked: true, idleMs: 9000,
  }, {
    job: 'j1', round: 'r1', binding: BINDING,
    prefs: { quietOn: false, noFocus: false, noPopup: false, autoAllowed: true },
    expectedAccount: 'acc1', expectedWindow: 'w1', expectedConversation: 'c1',
    observerHealthy: true, remainingConfirmed: true,
  });
  assert.equal(evOk.sameAccount, true);
  assert.equal(evOk.sameWindow, true);
  assert.equal(evOk.sameConversation, true);
  assert.equal(evOk.explicitDisconnect, true);
  assert.ok(evOk.messageDigest);

  await startHost();
  const specFile = join(dir, 'os-spec.json');
  fs.writeFileSync(specFile, JSON.stringify({
    units: [{ unit_id: 'u1', format: 'md', out_file: 'os.md', prompt: 'oneshot test', min_chars: 10 }],
  }), 'utf8');
  const osRes = await runCli(['host', 'oneshot', '--spec', specFile, '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(osRes.state, 'manual');
  assert.equal(osRes.uiTouched, false);

  const contRes = await runCli(['host', 'continue', '--job', osRes.job, '--workdir', work, '--jobs-dir', jobs]);
  assert.equal(contRes.ok, true);
  assert.equal(contRes.sent, false);
  assert.equal(contRes.uiTouched, false);
  assert.equal(contRes.result, 'shadow_only');
});

test('R3-04) host follow 非法超时不改状态、revise 保留 raw_digest、prune 不删未取回单', async (t) => {
  const { dir, jobs, root, work, sc, startHost, writeUnitOutput } = makeEnv(t);
  await startHost();
  const p = await hostPlan(sc, {
    units: [{ unit_id: 'u1', format: 'md', out_file: 'doc.md', prompt: 'revise test', min_chars: 10 }],
  });
  const id = p.job;

  // 非法超时参数 -> 必须在写 sent 之前拦截
  for (const badMs of ['50', '-1', '99999999']) {
    const r = await runCli(['host', 'follow', '--job', id, '--binding', BINDING, '--timeout-ms', badMs, '--workdir', work, '--jobs-dir', jobs]);
    assert.equal(r.ok, false);
    assert.equal(r.status, 'invalid_timeout');
    assert.equal(hostStatus(sc, id).sent, false);
  }

  // 收取 -> 修改工作区 -> revise 保留 raw_digest 并更新 final_revision_digest -> buildJobQaManifest
  writeUnitOutput(id, 'u1', { text: '# Raw Version\n\nInitial valid content for revision tracking.' });
  const collected = collectDesktopRelayJob(id, jobs, { stableWindowMs: 20 });
  assert.equal(collected.verified_units, 1);
  const rawDigest = collected.units[0].sha256;
  const docPath = join(work, 'doc.md');
  fs.writeFileSync(docPath, '# Revised Version\n\nUpdated content after human review.', 'utf8');
  const rev = recordDesktopRelayRevision(id, jobs, { unitId: 'u1', note: '修复公式' });
  assert.equal(rev.ok, true);
  assert.equal(rev.raw_digest, rawDigest);
  assert.notEqual(rev.final_revision_digest, rawDigest);
  assert.equal(rev.revised, true);

  const qaDir = join(dir, 'qa3');
  fs.mkdirSync(qaDir, { recursive: true });
  fs.writeFileSync(join(qaDir, 'u1_p1.png'), Buffer.alloc(6000, 3));
  fs.writeFileSync(join(qaDir, 'plan_p1.png'), Buffer.alloc(6000, 5));
  const manifest = buildJobQaManifest(id, jobs, {
    pageMap: { u1: ['u1_p1.png'] },
    extraDocs: [{ id: 'plan', pages: ['plan_p1.png'], format_ok: true, content_verified: true, retrieved: true }],
  });
  const mPath = join(dir, 'qa-manifest.json');
  fs.writeFileSync(mPath, JSON.stringify(manifest), 'utf8');
  const scanOk = spawnSync(process.execPath, [pageQaScript, qaDir, 'scan', '--manifest', mPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(scanOk.status, 0, scanOk.stdout + scanOk.stderr);
  assert.equal(JSON.parse(scanOk.stdout).docs.length, 2);

  // 未确认取回（无 promoted_path 且无 read_confirmed）的终态任务禁止被 prune 清理
  const p2 = await hostPlan(sc, {
    units: [{ unit_id: 'u1', format: 'md', prompt: 'no out_file unit', min_chars: 10 }],
  });
  const meta2Path = join(jobs, `${p2.job}.json`);
  const meta2 = JSON.parse(fs.readFileSync(meta2Path, 'utf8'));
  meta2.status = 'verified';
  meta2.units[0].status = 'verified';
  meta2.units[0].promoted_path = '';
  meta2.units[0].read_confirmed = false;
  fs.writeFileSync(meta2Path, JSON.stringify(meta2), 'utf8');
  const regDb = new DatabaseSync(sc.file);
  try {
    regDb.prepare("UPDATE jobs SET phase='collected', last_ok=0 WHERE job=?").run(p2.job);
  } finally { regDb.close(); }
  const pr = hostPrune(sc, { maxAgeMs: 0 });
  assert.ok(pr.skipped >= 1, JSON.stringify(pr));
  // 验证 p2 仍然保留在 jobs 表且接力目录未被删除
  const checkDb = new DatabaseSync(sc.file, { readOnly: true });
  try {
    assert.ok(checkDb.prepare('SELECT 1 FROM jobs WHERE job=?').get(p2.job));
  } finally { checkDb.close(); }
  assert.ok(fs.existsSync(locations(p2.job, jobs, root).dir));
});

test('R4-01) isAllowedRelayTrigger 严格限定标准接力触发句', () => {
  assert.equal(isAllowedRelayTrigger('请读取已连接文件夹中的 relay-dr_20261226_194019_451c46/brief.txt，按其中要求完成。'), true);
  assert.equal(isAllowedRelayTrigger('请读取 relay-dr_20261226_194019_451c46/brief-resume-a2.txt'), true);
  assert.equal(isAllowedRelayTrigger('随便打一段话'), false);
  assert.equal(isAllowedRelayTrigger(''), false);
  assert.equal(isAllowedRelayTrigger('relay-dr_20261226_194019_451c46/brief.txt ' + 'x'.repeat(400)), false);
});

test('单命令 CLI 主动启用才建任务，预演、仅本地和免打扰无副作用',async t=>{
  const {dir,work,jobs,sc}=makeEnv(t);
  const spec=join(dir,'one.json');
  fs.writeFileSync(spec,JSON.stringify({units:[{unit_id:'u1',format:'md',out_file:'o.md',prompt:'fixture'}]}));
  const args=['host','oneshot','--spec',spec,'--workdir',work,'--jobs-dir',jobs,'--inline-host'];
  const dry=await runCli([...args,'--dry-run']);
  assert.equal(dry.dryRun,true);
  assert.equal((await runCli([...args,'--local-only'])).ok,false);
  assert.equal((await runCli([...args,'--start'])).ok,false);
  assert.equal((await runCli([...args,'--timeout-ms','0'])).ok,false);
  assert.equal(fs.existsSync(sc.file),false);
  const quiet=process.env.AGY_UI_QUIET;
  process.env.AGY_UI_QUIET='1';
  try{
    const r=await runCli([...args,'--live-ui']);
    assert.equal(r.state,'manual',JSON.stringify(r));
    assert.equal(r.uiTouched,false);
    assert.ok(r.inlineEnded);
    assert.equal(r.host,'offline');
    assert.ok(Buffer.byteLength(JSON.stringify(r))<=1024);
    const wait=['host','await','--job',r.job,'--inline-host','--workdir',work,'--jobs-dir',jobs,'--timeout-ms','500'];
    assert.equal((await runCli([...wait,'--live-ui'])).ok,false);
    assert.equal((await runCli(wait)).state,'wait_timeout');
  }finally{
    if(quiet===undefined)delete process.env.AGY_UI_QUIET;else process.env.AGY_UI_QUIET=quiet;
  }
});

test('批量 QA 短回执保留异常和审批边界，修改文稿只作废相关页',t=>{
  const {dir}=makeEnv(t);
  const pages=join(dir,'pages');
  fs.mkdirSync(pages);
  const files=Array.from({length:92},(_,i)=>'page_'+(i+1)+'.png');
  for(const name of files)fs.writeFileSync(join(pages,name),Buffer.alloc(5000,1));
  const doc=join(dir,'doc.md');
  const path=join(dir,'manifest.json');
  fs.writeFileSync(doc,'old');
  const items=[{id:'a',pages:[files[0]],doc_path:doc,final_digest:sha256('old')},{id:'b',pages:files.slice(1)}];
  const save=()=>fs.writeFileSync(path,JSON.stringify({items}));
  save();
  const run=(...args)=>{
    const r=spawnSync(process.execPath,[pageQaScript,pages,...args],{encoding:'utf8',windowsHide:true});
    if(args.includes('--short'))assert.ok(Buffer.byteLength(r.stdout)<=1024);
    return JSON.parse(r.stdout);
  };
  const scan=()=>run('scan','--manifest',path,'--short');
  const initial=scan();
  assert.equal(initial.pending.count,92);
  assert.deepEqual(initial.pending.ranges,['1-92']);
  assert.equal(initial.visual_qa_passed,false);
  const approve=['approve','--short','--scan',initial.scan_id,'--all-pending'];
  assert.equal(run(...approve).ok,false);
  fs.writeFileSync(doc,'new');
  assert.equal(run(...approve,'--manifest',path).reason,'version_mismatch');
  fs.writeFileSync(doc,'old');
  assert.equal(run(...approve,'--manifest',path).approved_count,92);
  assert.equal(scan().visual_qa_passed,true);
  fs.writeFileSync(doc,'new');
  items[0].final_digest=sha256('new');save();
  assert.deepEqual(scan().pending.ranges,['1']);
  for(let i=2;i<40;i+=2)fs.writeFileSync(join(pages,files[i]),Buffer.alloc(17,5));
  const changed=scan();
  assert.equal(changed.pending.more,true);
  assert.equal(changed.suspect_blank.count,19);
  items[1].pages.push(files[0]);save();
  assert.equal(scan().reason,'invalid_manifest');
  items[1].pages=[];save();
  assert.equal(scan().reason,'invalid_manifest');
});
