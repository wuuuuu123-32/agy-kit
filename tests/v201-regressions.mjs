// agy-kit v2.0.1 回归与生产入口集成测试
// 全部使用独立临时合成库与目录，严禁触碰个人配置、任务库、账号或窗口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { startTask, clearLocalIndex, purgeExpiredTasks } from '../scripts/work/tasks.mjs';
import { adoption, extractBatchAdoptionEvents } from '../scripts/health/adoption.mjs';
import { buildInstallEvidenceSnapshot, getExpectedRelease } from '../scripts/health/manifest.mjs';
import { deliverNoticeOnce, createSqliteNoticeStore, buildNoticeKey } from '../plugins/mailbox-notify/scripts/notice-policy.mjs';
import { inbox } from '../plugins/mailbox-notify/scripts/digest.mjs';
import { evaluateStopPayload } from '../plugins/quality-gate/scripts/hook.mjs';
import { peekDesktopRelayJob } from '../gemlatch-web/desktop-relay.mjs';
import { plan as regressPlan } from '../scripts/agy-regress.mjs';
import { readKitVersion } from '../scripts/core/digest.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORK_CLI = path.join(REPO_ROOT, 'scripts', 'agy-work.mjs');
const HEALTH_CLI = path.join(REPO_ROOT, 'scripts', 'agy-health.mjs');
const MAP_CLI = path.join(REPO_ROOT, 'scripts', 'agy-map.mjs');

function makeTemp(t, prefix = 'agy-v201-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function isolatedEnv(root, dbPath) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GIT_|AGY_|GEMINI_|GEMLATCH_|DSH_)/i.test(k)),
  );
  return {
    ...base,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: root,
    TMP: root,
    AGY_WORK_DB: dbPath,
    AGY_WORK_HOME: home,
    AGY_WORK_CONFIG: path.join(home, 'absent.json'),
    GIT_CONFIG_GLOBAL: path.join(home, 'absent.gitconfig'),
    // TEMP 可位于工作树内。子进程只识别夹具自己创建的 Git 仓库。
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function runWork(args, { cwd, env, stdin = null }) {
  const finalArgs = stdin !== null ? [...args, '--stdin'] : args;
  const r = spawnSync(process.execPath, [WORK_CLI, ...finalArgs], {
    cwd,
    env,
    input: stdin !== null ? JSON.stringify(stdin) : undefined,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  return { status: r.status, json: JSON.parse(r.stdout.trim()) };
}

test('P0-1: 跨项目 finish/update/resume、跨分支、HEAD 前进、租约与矛盾 key 全部阻断', (t) => {
  const root = makeTemp(t);
  const A = path.join(root, 'A');
  const B = path.join(root, 'B');
  const G = path.join(root, 'G');
  for (const d of [A, B, G]) fs.mkdirSync(d);
  const db = path.join(root, 'work.sqlite');
  const env = isolatedEnv(root, db);
  const git = (...args) => execFileSync('git', args, { cwd: G, env, stdio: 'pipe', windowsHide: true });

  assert.ok(runWork(['task', 'start'], { cwd: A, env, stdin: { workspace: A, taskId: 'A1', title: 'A1' } }).json.ok);
  assert.ok(runWork(['task', 'start'], { cwd: B, env, stdin: { workspace: B, taskId: 'B1', title: 'B1', state: 'paused' } }).json.ok);
  assert.ok(runWork(['task', 'start'], { cwd: B, env, stdin: { workspace: B, taskId: 'B2', title: 'B2' } }).json.ok);

  // 显式传 A 但带 B 任务编号 -> TASK_NOT_FOUND 且 B1 仍 paused
  const finCross = runWork(['task', 'finish'], { cwd: A, env, stdin: { workspace: A, taskId: 'B1', expectedRevision: 1 } });
  assert.equal(finCross.json.ok, false);
  assert.equal(finCross.json.code, 'TASK_NOT_FOUND');
  assert.equal(runWork(['task', 'inspect'], { cwd: B, env, stdin: { workspace: B, taskId: 'B1' } }).json.data.task.state, 'paused');

  // 缺省 workspace 写入 -> SCOPE_REQUIRED
  assert.equal(runWork(['task', 'update'], { cwd: A, env, stdin: { taskId: 'B2', next: 'bad' } }).json.code, 'SCOPE_REQUIRED');
  assert.equal(runWork(['task', 'resume'], { cwd: A, env, stdin: { taskId: 'B1', sessionKey: 'SA' } }).json.code, 'SCOPE_REQUIRED');

  // Git 切分支与 HEAD 前进
  git('init', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'c1');
  assert.ok(runWork(['task', 'start'], { cwd: G, env, stdin: { workspace: G, taskId: 'M', title: 'M', state: 'paused' } }).json.ok);
  git('-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'c2');
  assert.equal(runWork(['task', 'update'], { cwd: G, env, stdin: { workspace: G, taskId: 'M', expectedRevision: 1, next: 'stale-head' } }).json.code, 'HEAD_CHANGED');
  git('switch', '-c', 'other');
  assert.equal(runWork(['task', 'resume'], { cwd: G, env, stdin: { workspace: G, taskId: 'M', expectedRevision: 1, sessionKey: 's' } }).json.code, 'BRANCH_CHANGED');
  assert.equal(runWork(['task', 'update'], { cwd: G, env, stdin: { workspace: G, taskId: 'M', next: 'wrong-branch' } }).json.code, 'BRANCH_CHANGED');

  // 矛盾 workspaceKey
  assert.equal(runWork(['task', 'pickup'], { cwd: A, env, stdin: { workspace: A, workspaceKey: 'badkey', taskId: 'A1' } }).json.code, 'WORKSPACE_MISMATCH');

  // 租约保护 finish 和 pause-branch
  fs.writeFileSync(path.join(A, 'f.txt'), 'v1');
  const cp = runWork(['task', 'checkpoint'], { cwd: A, env, stdin: { workspace: A, title: 'cp', goal: 'g', step: 's', files: ['f.txt'], operationId: 'cp-op' } }).json.data;
  const cl = runWork(['task', 'claim'], { cwd: A, env, stdin: { workspace: A, taskId: cp.taskId, owner: 'w1', operationId: 'cl-op', expectedRevision: cp.revision } }).json.data;
  assert.equal(runWork(['task', 'finish'], { cwd: A, env, stdin: { workspace: A, taskId: cp.taskId, owner: 'w2', expectedRevision: cl.revision } }).json.code, 'OTHER_WRITER');
  assert.equal(runWork(['task', 'pause-branch'], { cwd: A, env, stdin: { workspace: A, parentTaskId: cp.taskId, owner: 'w2', expectedRevision: cl.revision, childTaskId: 'c-sub' } }).json.code, 'OTHER_WRITER');
});

test('P0-2: clear 必须显式 --db、一致性备份、单事务回滚与失效重放阻断', (t) => {
  const root = makeTemp(t);
  const A = path.join(root, 'A');
  fs.mkdirSync(A);
  const db = path.join(root, 'target.sqlite');
  const env = isolatedEnv(root, db);
  fs.writeFileSync(path.join(A, 'file.txt'), 'hello');

  // 1) 缺 --db 拒绝清空环境变量库
  const cp = runWork(['task', 'checkpoint'], { cwd: A, env, stdin: { workspace: A, title: 'mark', goal: 'g', step: 's', files: ['file.txt'], operationId: 'op-mark-1' } }).json.data;
  const noDbClear = runWork(['task', 'clear', '--confirm-clear-all', '--backup-confirmed'], { cwd: A, env });
  assert.equal(noDbClear.status, 1);
  assert.equal(noDbClear.json.code, 'DB_REQUIRED');
  assert.equal(runWork(['task', 'list'], { cwd: A, env, stdin: { workspace: A } }).json.data.total, 1);

  // 2) 合法授权清空：生成可校验备份 + 清除 checkpoint 回放 + 旧 operationId 返回 OPERATION_INVALIDATED
  const okClear = runWork(['task', 'clear', '--db', db, '--confirm-clear-all', '--backup-confirmed'], { cwd: A, env });
  assert.equal(okClear.status, 0);
  assert.ok(okClear.json.data.backupPath && fs.existsSync(okClear.json.data.backupPath));
  const bak = new DatabaseSync(okClear.json.data.backupPath, { readOnly: true });
  assert.equal(Object.values(bak.prepare('PRAGMA integrity_check;').get())[0], 'ok');
  assert.equal(bak.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1);
  bak.close();
  const replay = runWork(['task', 'checkpoint'], { cwd: A, env, stdin: { workspace: A, title: 'mark', goal: 'g', step: 's', files: ['file.txt'], operationId: 'op-mark-1' } });
  assert.equal(replay.json.ok, false);
  assert.equal(replay.json.code, 'OPERATION_INVALIDATED');

  // 3) 备份失败中止，任务不受损
  startTask({ workspace: A, taskId: 'BKP', title: 'safe' }, { dbPath: db });
  const badBkp = clearLocalIndex({ dbPath: db, strictV2: true, explicitDb: true, confirmClearAll: true, backupFn: () => { throw new Error('disk full'); } });
  assert.equal(badBkp.ok, false);
  assert.equal(badBkp.code, 'BACKUP_FAILED');
  assert.equal(runWork(['task', 'list'], { cwd: A, env, stdin: { workspace: A } }).json.data.total, 1);

  // 4) clear 途中触发器中止 -> 事务回滚，任务与证据 100% 保留
  const dbAtom = path.join(root, 'atom.sqlite');
  const envAtom = isolatedEnv(root, dbAtom);
  startTask({ workspace: A, taskId: 'AT1', title: 'at1', evidence: [{ ref: 'file.txt', digest: 'a'.repeat(64) }] }, { dbPath: dbAtom });
  const d = new DatabaseSync(dbAtom);
  d.exec("CREATE TRIGGER stop_clear BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT,'boom'); END");
  d.close();
  const failClear = runWork(['task', 'clear', '--db', dbAtom, '--confirm-clear-all', '--backup-confirmed'], { cwd: A, env: envAtom });
  assert.equal(failClear.status, 1);
  assert.equal(failClear.json.ok, false);
  const d2 = new DatabaseSync(dbAtom, { readOnly: true });
  assert.equal(d2.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1);
  assert.equal(d2.prepare('SELECT COUNT(*) n FROM task_evidence').get().n, 1);
  d2.close();

  // 5) purge 后旧 checkpoint 回放也失效
  const dbPurge = path.join(root, 'purge.sqlite');
  const envPurge = isolatedEnv(root, dbPurge);
  const cp2 = runWork(['task', 'checkpoint'], { cwd: A, env: envPurge, stdin: { workspace: A, title: 'old-cp', goal: 'g', step: 's', files: ['file.txt'], operationId: 'op-purge-cp' } }).json.data;
  assert.ok(runWork(['task', 'finish'], { cwd: A, env: envPurge, stdin: { workspace: A, taskId: cp2.taskId, expectedRevision: 1 } }).json.ok);
  const dp = new DatabaseSync(dbPurge);
  dp.prepare('UPDATE tasks SET updated_at=1, closed_at=1 WHERE task_id=?').run(cp2.taskId);
  dp.close();
  const pre = runWork(['task', 'purge'], { cwd: A, env: envPurge, stdin: { workspace: A } }).json.data;
  assert.equal(pre.count, 1);
  const del = runWork(['task', 'purge'], { cwd: A, env: envPurge, stdin: { workspace: A, at: pre.at, planId: pre.planId, apply: true, confirmUserAuthorized: true } });
  assert.equal(del.json.ok, true);
  assert.equal(runWork(['task', 'checkpoint'], { cwd: A, env: envPurge, stdin: { workspace: A, title: 'old-cp', goal: 'g', step: 's', files: ['file.txt'], operationId: 'op-purge-cp' } }).json.code, 'OPERATION_INVALIDATED');

  // 6) 旧无范围 JS purge 已停用
  assert.equal(purgeExpiredTasks({}, { dbPath: dbPurge }).code, 'SCOPE_REQUIRED');
});

test('P1-retry & P1-cli: 同请求幂等、冲突检测、非法日期与分页', (t) => {
  const root = makeTemp(t);
  const A = path.join(root, 'A');
  fs.mkdirSync(A);
  const db = path.join(root, 'retry.sqlite');
  const env = isolatedEnv(root, db);

  assert.ok(runWork(['task', 'start'], { cwd: A, env, stdin: { workspace: A, taskId: 'P1', title: 'P1' } }).json.ok);
  const br = { workspace: A, parentTaskId: 'P1', taskId: 'C1', operationId: 'op-br', title: 'br' };
  assert.equal(runWork(['task', 'branch'], { cwd: A, env, stdin: br }).json.ok, true);
  assert.equal(runWork(['task', 'branch'], { cwd: A, env, stdin: br }).json.data.deduplicated, true);

  const pb = { workspace: A, parentTaskId: 'P1', childTaskId: 'C2', operationId: 'op-pb', title: 'pb' };
  assert.equal(runWork(['task', 'pause-branch'], { cwd: A, env, stdin: pb }).json.ok, true);
  assert.equal(runWork(['task', 'pause-branch'], { cwd: A, env, stdin: pb }).json.data.deduplicated, true);

  const fin = { workspace: A, taskId: 'C1', expectedRevision: 1, operationId: 'op-fin' };
  assert.equal(runWork(['task', 'finish'], { cwd: A, env, stdin: fin }).json.ok, true);
  assert.equal(runWork(['task', 'finish'], { cwd: A, env, stdin: fin }).json.data.deduplicated, true);

  // 位置参数与 stdin taskId 冲突 & 未知旗标
  assert.equal(runWork(['task', 'update', 'C1'], { cwd: A, env, stdin: { workspace: A, taskId: 'C2', next: 'x' } }).json.code, 'INVALID_INPUT');
  assert.equal(runWork(['task', 'update', '--mistypedFlag', 'yes'], { cwd: A, env, stdin: { workspace: A, taskId: 'C2', next: 'x' } }).json.code, 'INVALID_INPUT');

  // 非法日历日期
  for (const d of ['bad-date', '2026-02-31', '2026-13-01']) {
    assert.equal(runWork(['task', 'pickup'], { cwd: A, env, stdin: { workspace: A, date: d } }).json.code, 'INVALID_INPUT');
  }

  // 分页
  for (let i = 0; i < 7; i++) {
    runWork(['task', 'start'], { cwd: A, env, stdin: { workspace: A, taskId: `PG${i}`, title: `PG${i}` } });
  }
  const p1 = runWork(['task', 'pickup'], { cwd: A, env, stdin: { workspace: A, offset: 0, limit: 5 } }).json.data;
  const p2 = runWork(['task', 'pickup'], { cwd: A, env, stdin: { workspace: A, offset: 5, limit: 5 } }).json.data;
  const ids1 = p1.candidates.map((c) => c.id);
  const ids2 = p2.candidates.map((c) => c.id);
  assert.equal(p1.more, true);
  assert.ok(ids2.length > 0 && !ids2.some((id) => ids1.includes(id)));
});

test('P1-evidence: 严格配对、缺件不自证完整、trace_events 只读提取', (t) => {
  const root = makeTemp(t);
  const ctx = { ready: true, installId: 'inst1', buildId: 'b1', updatedAt: 100, moduleId: 'm1', now: 200 };
  const baseEv = { moduleId: 'm1', installId: 'inst1', buildId: 'b1', callId: 'c1', purpose: 'production', synthetic: false };

  // 安装前 invoke 与自报 paired:true 均不得计为 succeeded
  assert.notEqual(adoption(ctx, [{ ...baseEv, type: 'invoke', at: 90 }, { ...baseEv, type: 'result', at: 110, success: true }]), 'succeeded');
  assert.notEqual(adoption(ctx, [{ ...baseEv, type: 'result', at: 110, success: true, paired: true }]), 'succeeded');
  // 合法同窗配对 -> succeeded
  assert.equal(adoption(ctx, [{ ...baseEv, type: 'invoke', at: 105 }, { ...baseEv, type: 'result', at: 110, success: true }]), 'succeeded');

  // 缺件清单不得报 verified_batch / evidenceComplete:true
  const cfg = path.join(root, 'config');
  fs.mkdirSync(path.join(cfg, '.state'), { recursive: true });
  fs.writeFileSync(path.join(cfg, '.state', 'agy-install-manifest.json'), JSON.stringify({
    schema_version: 3,
    release_version: readKitVersion().version,
    install_ready: true,
    install_id: 'batch-1',
    updated_at: new Date().toISOString(),
    gemlatch_managed: false,
    files: { 'scripts/missing.mjs': 'a'.repeat(64) },
  }));
  const snap = buildInstallEvidenceSnapshot(cfg, []);
  assert.equal(snap.currentInstall.evidenceComplete, false);
  assert.equal(snap.currentInstall.status, 'missing_files');

  // 完整但无事件 -> installed_unobserved
  const snapClean = buildInstallEvidenceSnapshot(cfg, [], { bundleReady: true, missingCount: 0, events: [] });
  assert.equal(snapClean.currentInstall.status, 'installed_unobserved');
  assert.equal(snapClean.currentInstall.evidenceComplete, false);

  // readKitVersion / getExpectedRelease 单源一致
  assert.equal(getExpectedRelease().version, readKitVersion().version);

  // 从只读 trace_events 提取配对事件
  const dbPath = path.join(root, 'trace.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE trace_events(event_type TEXT, at_utc TEXT, build_id TEXT, purpose TEXT, reason_code TEXT, meta_json TEXT)');
  const t1 = new Date(Date.now() - 1000).toISOString();
  const t2 = new Date(Date.now() - 500).toISOString();
  const ins = db.prepare('INSERT INTO trace_events VALUES(?,?,?,?,?,?)');
  ins.run('module_invoke', t1, 'b1', 'production', null, JSON.stringify({ type: 'invoke', moduleId: 'm1', installId: 'inst1', buildId: 'b1', callId: 'k1', synthetic: false }));
  ins.run('module_result', t2, 'b1', 'production', null, JSON.stringify({ type: 'result', moduleId: 'm1', installId: 'inst1', buildId: 'b1', callId: 'k1', synthetic: false, success: true }));
  ins.run('module_result', t2, 'b1', 'production', null, JSON.stringify({ type: 'result', moduleId: 'm1', installId: 'inst1', buildId: 'b1', callId: 'k2', synthetic: true, success: true }));
  db.close();
  const extracted = extractBatchAdoptionEvents(dbPath, 'inst1', { updatedAt: Date.now() - 5000 });
  assert.equal(extracted.length, 2);
  assert.equal(adoption({ ready: true, installId: 'inst1', buildId: 'b1', updatedAt: Date.now() - 5000, moduleId: 'm1', now: Date.now() }, extracted), 'succeeded');
});

test('P1-notice: 并发原子占位、SQLite 持久化、digest 与 quality-gate 复用', async (t) => {
  const root = makeTemp(t);
  let sent = 0;
  const ack = new Set();
  const memStore = { acknowledged: ack, acknowledge: (k) => ack.add(k) };
  const ev = (source) => ({ scope: 's', taskId: 't1', source, kind: 'blocked', reasonCode: 'err', episode: 'e1' });
  await Promise.all([
    deliverNoticeOnce(ev('srcA'), memStore, async () => { sent += 1; await new Promise((r) => setTimeout(r, 15)); }),
    deliverNoticeOnce(ev('srcB'), memStore, async () => { sent += 1; await new Promise((r) => setTimeout(r, 15)); }),
  ]);
  assert.equal(sent, 1);

  // SQLite 持久去重 + 失败释放重试 + 新 episode 复发提醒
  const store1 = createSqliteNoticeStore(root);
  await assert.rejects(() => deliverNoticeOnce(ev('s1'), store1, async () => { throw new Error('smtp down'); }));
  let sent2 = 0;
  await deliverNoticeOnce(ev('s1'), store1, async () => { sent2 += 1; });
  assert.equal(sent2, 1);
  store1.close();
  const store2 = createSqliteNoticeStore(root);
  await deliverNoticeOnce(ev('s2'), store2, async () => { sent2 += 1; });
  assert.equal(sent2, 1);
  await deliverNoticeOnce({ ...ev('s2'), episode: 'e2' }, store2, async () => { sent2 += 1; });
  assert.equal(sent2, 2);
  store2.close();

  // digest.mjs 真实接入 notice-policy（observeOnly 不消费，正式发送成功标记 sent）
  const box = inbox(path.join(root, 'digest'));
  assert.equal(box.add('conv-1', 1000, '标题1'), true);
  let flushed = 0;
  assert.equal(await box.flush({ smartDigest: true, observeOnly: true, focusUntil: '2020-01-01T00:00:00Z' }, async () => { flushed += 1; }), 0);
  assert.equal(flushed, 0);
  assert.equal(await box.flush({ smartDigest: true, focusUntil: '2020-01-01T00:00:00Z' }, async () => { flushed += 1; }), 1);
  assert.equal(flushed, 1);
  box.close();

  // quality-gate 真实接入 buildNoticeKey + noticeStore 跨源去重，且不污染 nudgedRunIds 计数
  const marked = [];
  const gateAck = new Set();
  const gateStore = { acknowledged: gateAck, acknowledge: (k) => gateAck.add(k) };
  const gateDeps = {
    loadState: () => ({
      receipts: [{ checker: 'study', target: 'x.md', status: 'failed', exitCode: 1, runId: 'r1', hardFailures: [{ code: 'E', message: 'fail' }] }],
      requiredChecks: [],
      nudgedRunIds: new Set(),
      corruptFiles: [],
    }),
    computeDigest: () => ({ status: 'ok', exists: true, digest: 'd' }),
    computeDepsDigest: () => ({ status: 'ok', digest: 'd' }),
    markMany: (_id, keys) => marked.push(...keys),
    buildNoticeKey,
    noticeStore: gateStore,
  };
  const res = evaluateStopPayload(
    { hookEventName: 'Stop', conversationId: 'conv-q', terminationReason: 'NO_TOOL_CALL' },
    gateDeps,
  );
  assert.equal(res.decision, 'continue');
  assert.equal(marked.length, 1);
  assert.equal(gateAck.size, 1);
  const res2 = evaluateStopPayload(
    { hookEventName: 'Stop', conversationId: 'conv-q', terminationReason: 'NO_TOOL_CALL' },
    gateDeps,
  );
  assert.deepEqual(res2, {});
});

test('P2-verify, relay/meta, agy-map --brief 与选测路由去重', (t) => {
  const root = makeTemp(t);
  const A = path.join(root, 'A');
  fs.mkdirSync(A);
  const db = path.join(root, 'v.sqlite');
  const env = isolatedEnv(root, db);
  fs.writeFileSync(path.join(A, 'shared.md'), 'content');
  const cp1 = runWork(['task', 'checkpoint'], { cwd: A, env, stdin: { workspace: A, title: 'T1', goal: 'g', step: 's', files: ['shared.md'], operationId: 'v1' } }).json.data;
  runWork(['task', 'checkpoint'], { cwd: A, env, stdin: { workspace: A, title: 'T2', goal: 'g', step: 's', files: ['shared.md'], operationId: 'v2' } });

  const shortVerify = runWork(['snapshot', 'show', '--short', '--verify'], { cwd: A, env, stdin: { workspace: A } }).json.data;
  assert.ok(shortVerify.tasks[0].verification, 'short+verify 必须保留 verification 摘要');
  assert.ok(shortVerify.tasks.some((x) => x.verification.cacheHits >= 1), '同一请求共享文件应命中缓存');

  // relay/meta 接入 peekDesktopRelayJob
  assert.throws(() => peekDesktopRelayJob('../evil', root), /invalid_job_id/);
  const jobsDir = path.join(root, 'jobs');
  fs.mkdirSync(jobsDir);
  fs.writeFileSync(path.join(jobsDir, 'dr_20261228_000000_000001.json'), JSON.stringify({
    schema: 'agy.desktop.job.v2',
    job_id: 'dr_20261228_000000_000001',
    mode: 'batch',
    status: 'awaiting_user',
    units: [{ unit_id: 'u1', format: 'md', status: 'awaiting_user' }],
  }));
  const peek = peekDesktopRelayJob('dr_20261228_000000_000001', jobsDir);
  assert.equal(peek.metaSummary.total, 1);
  assert.equal(peek.metaSummary.awaitingUser, 1);

  // agy-map --brief 区分 no_commits vs non_git_confirmed
  const mapPlain = JSON.parse(execFileSync(process.execPath, [MAP_CLI, '--brief'], { cwd: A, env, encoding: 'utf8', windowsHide: true }));
  assert.equal(mapPlain.probeStatus, 'non_git_confirmed');
  const emptyRepo = path.join(root, 'empty-git');
  fs.mkdirSync(emptyRepo);
  execFileSync('git', ['init', '-b', 'main'], { cwd: emptyRepo, env, stdio: 'pipe', windowsHide: true });
  const mapEmpty = JSON.parse(execFileSync(process.execPath, [MAP_CLI, '--brief'], { cwd: emptyRepo, env, encoding: 'utf8', windowsHide: true }));
  assert.equal(mapEmpty.probeStatus, 'no_commits');

  // 选测路由覆盖与文件级去重
  const pAdopt = regressPlan(['scripts/health/adoption.mjs']);
  assert.ok(pAdopt.commands.flat().includes('tests/v2-contracts.mjs'));
  const pSnap = regressPlan(['scripts/work/snapshot.mjs']);
  assert.ok(pSnap.commands.flat().includes('tests/evolution-and-control-center.mjs'));
  const pCombo = regressPlan(['scripts/work/scope.mjs', 'scripts/health/adoption.mjs']);
  assert.equal(pCombo.commands.length, 1);
  assert.equal(pCombo.commands[0].filter((x) => x === 'tests/daily-cli.mjs').length, 1);
});

test('P1-health: 缺失必装文件时 agy-health --effective --short 返回 ready=false & evidenceComplete=false', (t) => {
  const root = makeTemp(t);
  const home = path.join(root, 'gem');
  fs.mkdirSync(path.join(home, 'config', '.state'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', '.state', 'agy-install-manifest.json'), JSON.stringify({
    schema_version: 3,
    release_version: readKitVersion().version,
    install_ready: true,
    install_id: 'test-batch',
    updated_at: new Date().toISOString(),
    gemlatch_managed: false,
    files: { 'scripts/cli/args.mjs': 'a'.repeat(64) },
  }));
  const res = JSON.parse(execFileSync(process.execPath, [HEALTH_CLI, '--skip-version', '--effective', '--short', '--gemini-home', home], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  }));
  assert.equal(res.bundle.ready, false);
  assert.equal(res.currentInstall.evidenceComplete, false);
  assert.ok(res.bundle.missing >= 1);
});
