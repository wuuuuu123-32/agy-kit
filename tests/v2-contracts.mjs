// agy-kit v2.0.0 生产入口契约测试（覆盖 I01-I06, Q01-Q05, H01-H02, N01-N02, P02-P03, R01）
// 全部使用独立临时合成库与目录，严禁触碰真实工作库、账号或窗口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { resolveTrustedScope, probeGitContext, scopeArgs } from '../scripts/work/scope.mjs';
import { overview, selectOrdinal, checkIdentity, assessResumeIdentity } from '../scripts/work/index-query.mjs';
import { purgePreview, purgeApply, dbIdentityFor, observationCache } from '../scripts/work/maintenance.mjs';
import { startTask, updateTask, inspectTask, listTasks, exportTasksSanitized, purgeExpiredTasks } from '../scripts/work/tasks.mjs';
import { createRequestObserver, workspaceKeyFor } from '../scripts/work/evidence.mjs';
import { redactText } from '../scripts/work/redact.mjs';
import { adoption, summarizeBatchAdoption } from '../scripts/health/adoption.mjs';
import { buildInstallEvidenceSnapshot } from '../scripts/health/manifest.mjs';
import { noticeDecision, deliverNoticeOnce } from '../plugins/mailbox-notify/scripts/notice-policy.mjs';
import { inbox } from '../plugins/mailbox-notify/scripts/digest.mjs';
import { formatShortReceipt, sanitizeDetail } from '../gemlatch-web/gemlatch-cli.mjs';
import { plan as regressPlan } from '../scripts/agy-regress.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORK_CLI = path.join(REPO_ROOT, 'scripts', 'agy-work.mjs');
const MAP_CLI = path.join(REPO_ROOT, 'scripts', 'agy-map.mjs');
const HEALTH_CLI = path.join(REPO_ROOT, 'scripts', 'agy-health.mjs');

function makeTempRoot(t, prefix = 'agy-v2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function runNode(script, args, { cwd, input = '', env = {} } = {}) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, ...env },
  });
  let json = null;
  try { json = JSON.parse(res.stdout.trim()); } catch {}
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function initGitRepo(dir, branch = 'main') {
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-b', branch);
  git('-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init');
  return git('rev-parse', 'HEAD');
}

// I01：跨项目编号与焦点隔离
test('I01: 两个项目跨范围读写拒绝且不泄露他项目信息', (t) => {
  const tmp = makeTempRoot(t);
  const wsA = path.join(tmp, 'projA');
  const wsB = path.join(tmp, 'projB');
  fs.mkdirSync(wsA);
  fs.mkdirSync(wsB);
  const dbPath = path.join(tmp, 'work.sqlite');
  const secretTitle = 'SECRET_PROJECT_B_TITLE';

  startTask({ workspace: wsA, taskId: 'T-A', title: '项目A任务', sessionKey: 'S1' }, { dbPath });
  startTask({ workspace: wsB, taskId: 'T-B', title: secretTitle, sessionKey: 'S2' }, { dbPath });

  // CLI 强制范围，缺 --workspace 返回 SCOPE_REQUIRED
  const noScope = runNode(WORK_CLI, ['task', 'list', '--db', dbPath], { cwd: wsA });
  assert.equal(noScope.status, 1);
  assert.equal(noScope.json.code, 'SCOPE_REQUIRED');

  // 从 A 查 B 的编号返回 TASK_NOT_FOUND，且不含 B 的标题或路径
  const crossInspect = runNode(WORK_CLI, ['task', 'inspect', 'T-B', '--workspace', wsA, '--db', dbPath], { cwd: wsA });
  assert.equal(crossInspect.status, 1);
  assert.equal(crossInspect.json.code, 'TASK_NOT_FOUND');
  assert.ok(!crossInspect.stdout.includes(secretTitle));
  assert.ok(!crossInspect.stdout.includes('projB'));

  // 跨范围 update 同样被拒绝
  const crossUpdate = updateTask({ workspace: wsA, taskId: 'T-B', next: 'hack' }, { dbPath });
  assert.equal(crossUpdate.ok, false);
  assert.equal(crossUpdate.code, 'TASK_NOT_FOUND');
  assert.equal(inspectTask({ workspace: wsB, taskId: 'T-B' }, { dbPath }).data.task.title, secretTitle);

  // export 支持分页与完整性标记，不再偷偷截断到 50 项
  for (let i = 0; i < 55; i += 1) {
    startTask({ workspace: wsA, taskId: `EA-${i}`, title: `导出${i}` }, { dbPath });
  }
  const page1 = exportTasksSanitized({ workspace: wsA, offset: 0, limit: 20 }, { dbPath });
  assert.equal(page1.ok, true);
  assert.equal(page1.data.total, 56);
  assert.equal(page1.data.tasks.length, 20);
  assert.equal(page1.data.more, true);
  assert.equal(page1.data.complete, false);
  const all = exportTasksSanitized({ workspace: wsA, offset: 0, limit: 200 }, { dbPath });
  assert.equal(all.data.tasks.length, 56);
  assert.equal(all.data.complete, true);
});

// I02：Git 状态、detached HEAD、非 Git、无首个提交、矛盾 workspaceKey
test('I02: Git 探测区分非 Git 与异常，矛盾 key 拒绝', (t) => {
  const tmp = makeTempRoot(t);
  const nonGit = path.join(tmp, 'plain');
  fs.mkdirSync(nonGit);
  const ngScope = resolveTrustedScope(nonGit);
  assert.equal(ngScope.isGit, false);
  assert.equal(ngScope.nonGitConfirmed, true);
  assert.deepEqual(scopeArgs(ngScope), [ngScope.workspaceKey, 0, null]);

  // 矛盾 workspaceKey 必须拒绝
  assert.throws(() => resolveTrustedScope(nonGit, 'deadbeef00000000'), { code: 'WORKSPACE_MISMATCH' });
  // 仅传 key 不允许需验证身份的操作
  assert.throws(() => resolveTrustedScope('', 'deadbeef00000000'), { code: 'SCOPE_UNVERIFIED' });

  // 空 Git 仓库（无首个提交）不得静默当非 Git
  const emptyRepo = path.join(tmp, 'empty-repo');
  fs.mkdirSync(emptyRepo);
  execFileSync('git', ['init', '-b', 'main'], { cwd: emptyRepo, windowsHide: true, stdio: 'pipe' });
  assert.equal(probeGitContext(emptyRepo).status, 'no_commits');
  assert.throws(() => resolveTrustedScope(emptyRepo), { code: 'GIT_UNVERIFIED' });

  // 正常 Git + detached HEAD 保留短码显示同时核对完整 HEAD
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const head = initGitRepo(repo, 'main');
  const sMain = resolveTrustedScope(repo);
  assert.equal(sMain.isGit, true);
  assert.equal(sMain.gitBranch, 'main');
  assert.equal(sMain.gitHead, head);

  execFileSync('git', ['switch', '--detach'], { cwd: repo, windowsHide: true, stdio: 'pipe' });
  const sDetached = resolveTrustedScope(repo);
  assert.equal(sDetached.isGit, true);
  assert.equal(sDetached.detached, true);
  assert.equal(sDetached.gitBranch, `@${head.slice(0, 8)}`);
  assert.equal(sDetached.gitHead, head);
});

// I03：损坏库、未来 schema、缺根戳、HEAD 前进
test('I03: 损坏库不重建不改写；缺根戳 LEGACY_REVIEW_REQUIRED；HEAD 前进 RECHECK', (t) => {
  const tmp = makeTempRoot(t);
  const ws = path.join(tmp, 'repo');
  fs.mkdirSync(ws);
  const head = initGitRepo(ws, 'main');
  const scope = resolveTrustedScope(ws);

  const brokenDb = path.join(tmp, 'broken.sqlite');
  fs.writeFileSync(brokenDb, 'NOT_A_DB');
  const r = runNode(WORK_CLI, ['snapshot', 'inbox', '--workspace', ws, '--db', brokenDb], { cwd: ws });
  assert.equal(r.status, 1);
  assert.equal(r.json.code, 'SNAPSHOT_UNAVAILABLE');
  assert.equal(fs.readFileSync(brokenDb, 'utf8'), 'NOT_A_DB');

  // assessResumeIdentity：缺 rootStamp 返回 LEGACY_REVIEW_REQUIRED，HEAD 变更映射为 RECHECK
  const baseRow = {
    workspace_key: scope.workspaceKey,
    is_git: 1,
    git_branch: 'main',
    git_head: head,
    revision: 3,
    cursor_json: JSON.stringify({ rootStamp: scope.rootStamp }),
  };
  assert.equal(assessResumeIdentity(baseRow, scope, 3).status, 'OK');
  assert.equal(assessResumeIdentity({ ...baseRow, cursor_json: '{}' }, scope, 3).status, 'LEGACY_REVIEW_REQUIRED');
  assert.equal(assessResumeIdentity({ ...baseRow, git_head: 'b'.repeat(40) }, scope, 3).status, 'RECHECK');
  assert.throws(() => checkIdentity({ ...baseRow, git_head: 'b'.repeat(40) }, scope, 3), { code: 'HEAD_CHANGED' });
});

// I04：有效租约阻止 update 绕过，operationId 跨范围冲突
test('I04: 租约保护 update 不被绕过，operationId 跨范围不返回他项目数据', (t) => {
  const tmp = makeTempRoot(t);
  const wsA = path.join(tmp, 'A');
  const wsB = path.join(tmp, 'B');
  fs.mkdirSync(wsA);
  fs.mkdirSync(wsB);
  const dbPath = path.join(tmp, 'work.sqlite');

  startTask({
    workspace: wsA, taskId: 'T-lease', title: '有租约任务', operationId: 'shared-op-1',
    cursor: { owner: 'owner-1', until: Date.now() + 600_000 },
  }, { dbPath });

  // 不同 owner 或无 owner 必须被租约拒绝
  const blocked = updateTask({ workspace: wsA, taskId: 'T-lease', next: 'steal' }, { dbPath });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'OTHER_WRITER');

  // 跨范围重放同 operationId 不返回 A 的任务
  const crossOp = startTask({ workspace: wsB, taskId: 'T-B2', title: 'B任务', operationId: 'shared-op-1' }, { dbPath });
  assert.equal(crossOp.ok, false);
  assert.equal(crossOp.code, 'OPERATION_CONFLICT');
  assert.equal(crossOp.data.task, undefined);
});

// I05 + I06：purge 参数校验、默认零写入预演、clear 裸调用拒绝、受控执行与一致性备份、PLAN_CHANGED
test('I05/I06: purge 严格校验、默认预演零删除、一致备份与计划变更阻断', (t) => {
  const tmp = makeTempRoot(t);
  const ws = path.join(tmp, 'proj');
  fs.mkdirSync(ws);
  const dbPath = path.join(tmp, 'work.sqlite');
  const backupPath = path.join(tmp, 'backup.sqlite');
  const scope = resolveTrustedScope(ws);
  const oldTs = 1700000000000;
  const now = oldTs + 40 * 86400_000;

  startTask({
    workspace: ws, taskId: 'T-old', title: '旧已完成', state: 'done',
    cursor: { rootStamp: scope.rootStamp },
  }, { dbPath });
  const db0 = new DatabaseSync(dbPath);
  db0.prepare('UPDATE tasks SET closed_at=?, updated_at=? WHERE task_id=?').run(oldTs, oldTs, 'T-old');
  db0.close();

  // clear 裸调用拒绝
  const clearDenied = runNode(WORK_CLI, ['task', 'clear', '--db', dbPath], { cwd: ws });
  assert.equal(clearDenied.status, 1);
  assert.equal(clearDenied.json.code, 'CONFIRMATION_REQUIRED');

  // purge 不支持未知参数或按编号清理
  assert.equal(runNode(WORK_CLI, ['task', 'purge', 'T-old', '--workspace', ws, '--db', dbPath], { cwd: ws }).json.code, 'INVALID_INPUT');
  assert.equal(runNode(WORK_CLI, ['task', 'purge', '--workspace', ws, '--finishedTaskDays', '-1', '--db', dbPath], { cwd: ws }).json.code, 'INVALID_INPUT');
  assert.equal(runNode(WORK_CLI, ['task', 'purge', '--workspace', ws, '--bogus', '1', '--db', dbPath], { cwd: ws }).json.code, 'INVALID_INPUT');

  // 合法预演零删除
  const prev = purgeExpiredTasks({ workspace: ws, finishedTaskDays: 30 }, { dbPath, now });
  assert.equal(prev.ok, true);
  assert.equal(prev.data.mode, 'preview');
  assert.equal(prev.data.count, 1);
  assert.ok(prev.data.planId);
  assert.equal(listTasks({ workspace: ws }, { dbPath }).data.total, 1);

  // 未授权拒绝执行
  const noAuth = purgeExpiredTasks({
    workspace: ws, finishedTaskDays: 30, apply: true, planId: prev.data.planId, at: prev.data.at,
  }, { dbPath, now, backupPath });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.code, 'AUTHORIZATION_REQUIRED');

  // 预演后任务变化 → PLAN_CHANGED 零删除
  updateTask({ workspace: ws, taskId: 'T-old', next: 'changed' }, { dbPath });
  const changed = purgeExpiredTasks({
    workspace: ws, finishedTaskDays: 30, apply: true, planId: prev.data.planId, at: prev.data.at, confirmUserAuthorized: true,
  }, { dbPath, now, backupPath });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'PLAN_CHANGED');
  assert.equal(listTasks({ workspace: ws }, { dbPath }).data.total, 1);

  // 重新重置时间戳模拟 40 天前老任务，重新预演并正式执行，验证一致性备份可打开并通过 integrity_check
  const dbReset = new DatabaseSync(dbPath);
  dbReset.prepare('UPDATE tasks SET closed_at=?, updated_at=? WHERE task_id=?').run(oldTs, oldTs, 'T-old');
  dbReset.close();
  const prev2 = purgeExpiredTasks({ workspace: ws, finishedTaskDays: 30 }, { dbPath, now });
  assert.equal(prev2.data.count, 1);
  const applied = purgeExpiredTasks({
    workspace: ws, finishedTaskDays: 30, apply: true, planId: prev2.data.planId, at: prev2.data.at, confirmUserAuthorized: true,
  }, { dbPath, now, backupPath: path.join(tmp, 'backup2.sqlite') });
  assert.equal(applied.ok, true);
  assert.equal(applied.data.deletedTasks, 1);
  assert.equal(listTasks({ workspace: ws }, { dbPath }).data.total, 0);

  const bdb = new DatabaseSync(path.join(tmp, 'backup2.sqlite'), { readOnly: true });
  assert.equal(Object.values(bdb.prepare('PRAGMA integrity_check').get())[0], 'ok');
  assert.equal(bdb.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1);
  bdb.close();
});

// Q01 / Q02 / Q03：500+ 项全范围聚合、最老待取回置顶、非法旧 ID 隔离、snapshot select 重验
test('Q01/Q02/Q03: snapshot inbox 全范围聚合不漏报与 snapshot select 序号重验', (t) => {
  const tmp = makeTempRoot(t);
  const ws = path.join(tmp, 'proj');
  fs.mkdirSync(ws);
  const dbPath = path.join(tmp, 'work.sqlite');
  const scope = resolveTrustedScope(ws);

  // 通过 SQL 批量插入 502 项（包含 1 项最老待取回、1 项异常 ID）
  startTask({ workspace: ws, taskId: 'seed', title: 'seed' }, { dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('DELETE FROM tasks; BEGIN;');
  const ins = db.prepare(`INSERT INTO tasks
    (task_id,workspace_key,is_git,git_branch,git_head,state,revision,created_at,updated_at,cursor_json,title)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (let i = 1; i <= 500; i += 1) {
    ins.run(`T${i}`, scope.workspaceKey, 0, null, null, 'active', 1, 1, i + 10, JSON.stringify({ rootStamp: scope.rootStamp }), `任务${i}`);
  }
  ins.run('oldest-collect', scope.workspaceKey, 0, null, null, 'waiting', 1, 1, 1, JSON.stringify({ rootStamp: scope.rootStamp }), '<b>超长</b>'.repeat(20));
  db.prepare("INSERT INTO task_job_refs (task_id,backend,job_id,state,updated_at) VALUES ('oldest-collect','desktop','job1','completed',1)").run();
  ins.run('bad id!', scope.workspaceKey, 0, null, null, 'blocked', 1, 1, 5, JSON.stringify({ rootStamp: scope.rootStamp }), '异常旧记录');
  db.exec('COMMIT;');
  db.close();

  const inboxRes = runNode(WORK_CLI, ['snapshot', 'inbox', '--short', '--workspace', ws, '--db', dbPath], { cwd: ws });
  assert.equal(inboxRes.status, 0);
  const d = inboxRes.json.data;
  assert.equal(d.total, 502);
  assert.equal(d.counts.review, 1);
  assert.equal(d.counts.collect, 1);
  assert.equal(d.externalChecked, false);
  assert.equal(d.filesChecked, false);
  assert.equal(d.items[0].selectable, false); // 非法旧 ID 不吞整页
  assert.equal(d.items[1].taskId, 'oldest-collect');

  // 选择第 2 项有效任务返回续作卡
  const selInput = JSON.stringify({
    workspace: ws,
    previous: { viewId: d.viewId, offset: d.offset, limit: d.limit },
    ordinal: 2,
  });
  const selOk = runNode(WORK_CLI, ['snapshot', 'select', '--stdin', '--db', dbPath], { cwd: ws, input: selInput });
  assert.equal(selOk.status, 0);
  assert.equal(selOk.json.data.selected.taskId, 'oldest-collect');

  // 修改修订号后旧 viewId 必须返回 VIEW_CHANGED 与新页
  const db2 = new DatabaseSync(dbPath);
  db2.exec("UPDATE tasks SET revision=2 WHERE task_id='oldest-collect'");
  db2.close();
  const selStale = runNode(WORK_CLI, ['snapshot', 'select', '--stdin', '--db', dbPath], { cwd: ws, input: selInput });
  assert.equal(selStale.status, 1);
  assert.equal(selStale.json.code, 'VIEW_CHANGED');
  assert.ok(selStale.json.data.fresh);
});

// Q04：请求内观测缓存与越界保护
test('Q04: 请求内缓存去重、文件变化重读、越界返回 unknown', (t) => {
  const tmp = makeTempRoot(t);
  const file = path.join(tmp, 'a.txt');
  fs.writeFileSync(file, 'v1');
  const obs = createRequestObserver(tmp);
  const r1 = obs(tmp, 'a.txt');
  const r2 = obs(tmp, 'a.txt');
  assert.equal(r1.status, 'observed');
  assert.equal(r1.digest, r2.digest);
  assert.equal(obs(tmp, '../outside.txt').status, 'unknown');
  fs.writeFileSync(file, 'v2-longer');
  const r3 = obs(tmp, 'a.txt');
  assert.notEqual(r3.digest, r1.digest);

  // observationCache 不缓存失败结果
  let calls = 0;
  const cached = observationCache(() => ({ status: ++calls === 2 ? 'unknown' : 'observed' }));
  cached('k', 'v1');
  cached('k', 'v1');
  assert.equal(calls, 1);
  cached('k', 'v2');
  cached('k', 'v2');
  assert.equal(calls, 3);
});

// Q05：agy-map --brief 混合 Git 状态、非 Git、不执行建议命令
test('Q05: agy-map --brief 区分暂存/未暂存/未跟踪并安全降级非 Git', (t) => {
  const tmp = makeTempRoot(t);
  const nonGit = path.join(tmp, 'ng');
  fs.mkdirSync(nonGit);
  const ngRes = runNode(MAP_CLI, ['--brief'], { cwd: nonGit });
  assert.equal(ngRes.status, 0);
  assert.equal(ngRes.json.isGit, false);

  const repo = path.join(tmp, '中文 项目');
  fs.mkdirSync(repo);
  initGitRepo(repo, 'main');
  fs.writeFileSync(path.join(repo, 'staged.txt'), 'hello needle\n');
  execFileSync('git', ['add', 'staged.txt'], { cwd: repo, windowsHide: true, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'staged.txt'), 'hello needle modified\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');

  const brief = runNode(MAP_CLI, ['--brief', '--query', 'needle'], { cwd: repo });
  assert.equal(brief.status, 0);
  assert.equal(brief.json.isGit, true);
  assert.equal(brief.json.changes.counts.staged, 1);
  assert.equal(brief.json.changes.counts.unstaged, 1);
  assert.equal(brief.json.changes.counts.untracked, 1);
  assert.equal(brief.json.hits[0].count, 1);
  assert.equal(brief.json.suggestedValidation, null); // 普通项目不建议运行 agy-kit 测试
});

// H01 / H02：配对生效证据与清单批次分离
test('H01/H02: 生效证据严格配对当前安装批次，隔离模拟与未配对记录', (t) => {
  const env = { ready: true, installId: 'batch-2', buildId: 'b2', updatedAt: 1000, moduleId: 'm1', now: 5000 };
  const events = [
    { moduleId: 'm1', installId: 'batch-1', buildId: 'b1', callId: 'c0', type: 'result', purpose: 'production', synthetic: false, success: true, paired: true, at: 2000 },
    { moduleId: 'm1', installId: 'batch-2', buildId: 'b2', callId: 'c1', type: 'result', purpose: 'production', synthetic: false, success: true, at: 2000 }, // 无 invoke，不得配对成功
    { moduleId: 'm1', installId: 'batch-2', buildId: 'b2', callId: 'c2', type: 'invoke', purpose: 'test', synthetic: true, at: 2000 },
    { moduleId: 'm1', installId: 'batch-2', buildId: 'b2', callId: 'c3', type: 'invoke', purpose: 'production', synthetic: false, isHelp: true, at: 2000 },
  ];
  assert.equal(adoption(env, events), 'installed');

  const pairedEvents = [
    ...events,
    { moduleId: 'm1', installId: 'batch-2', buildId: 'b2', callId: 'c4', type: 'invoke', purpose: 'production', synthetic: false, at: 2100 },
    { moduleId: 'm1', installId: 'batch-2', buildId: 'b2', callId: 'c4', type: 'result', purpose: 'production', synthetic: false, success: true, at: 2200 },
  ];
  assert.equal(adoption(env, pairedEvents), 'succeeded');

  const batchSummary = summarizeBatchAdoption(
    { ready: true, installId: 'batch-2', buildIds: { m1: 'b2' }, updatedAt: 1000, now: 5000 },
    ['m1'],
    pairedEvents,
  );
  assert.equal(batchSummary.counts.succeeded, 1);

  // manifest 旧清单缺 install_id 时标 legacy_unverified
  const tmp = makeTempRoot(t);
  const cfg = path.join(tmp, 'config');
  fs.mkdirSync(path.join(cfg, '.state'), { recursive: true });
  fs.writeFileSync(path.join(cfg, '.state', 'agy-install-manifest.json'), JSON.stringify({
    schema_version: 2, release_version: 'v1.9.6', install_ready: true, updated_at: new Date().toISOString(), files: {},
  }));
  const snap = buildInstallEvidenceSnapshot(cfg, []);
  assert.equal(snap.currentInstall.status, 'legacy_unverified');
  assert.equal(snap.currentInstall.evidenceComplete, false);
});

// N01 / N02：跨源通知去重、失败不消耗去重、短回执预算保护
test('N01/N02: 跨源故障归一、失败不消耗去重与短回执保护', async (t) => {
  const acknowledged = new Set();
  const store = { acknowledged, acknowledge: (k) => acknowledged.add(k) };
  const e1 = { scope: 'ws', taskId: 'T1', source: 'quality-gate', kind: 'blocked', reasonCode: 'missing', episode: 'ep1' };
  const e2 = { scope: 'ws', taskId: 'T1', source: 'desktop-relay', kind: 'blocked', reasonCode: 'missing', episode: 'ep1' };

  // 发送失败不消耗去重
  await assert.rejects(() => deliverNoticeOnce(e1, store, async () => { throw new Error('boom'); }));
  assert.equal(acknowledged.size, 0);

  // 观察模式不消耗去重
  const obs = await deliverNoticeOnce(e1, store, async () => {}, { observeOnly: true });
  assert.equal(obs.delivered, false);
  assert.equal(acknowledged.size, 0);

  // 首次送达成功 → 跨源同故障跳过 → 复发新 episode 再次提醒
  const d1 = await deliverNoticeOnce(e1, store, async () => {});
  assert.equal(d1.delivered, true);
  assert.equal(noticeDecision(e2, acknowledged).mode, 'skip');
  assert.equal(noticeDecision({ ...e1, episode: 'ep2' }, acknowledged).mode, 'interrupt');
  assert.equal(noticeDecision({ ...e1, kind: 'success' }, acknowledged).mode, 'digest');

  // digest.mjs 发送结果未知时保持 review 防重复发信，不静默重复骚扰
  const tmp = makeTempRoot(t);
  const box = inbox(tmp);
  try {
    box.add('conv-1', 1000, '完成提醒');
    await assert.rejects(() => box.flush({ smartDigest: true, focusUntil: new Date(0).toISOString() }, async () => { throw new Error('mail unknown'); }));
    assert.deepEqual(box.counts(), [{ state: 'review', n: 1 }]);
    const resent = await box.flush({ smartDigest: true, focusUntil: new Date(0).toISOString() }, async () => {});
    assert.equal(resent, 0);
  } finally {
    box.close();
  }

  // gemlatch formatShortReceipt / sanitizeDetail 兼容保护
  const s = sanitizeDetail({ reason: 'not_logged_in', hint: 'C:\\Users\\demo\\file' });
  assert.equal(s.error_reason, 'not_logged_in');
  const rec = formatShortReceipt({ ok: false, job: { job_id: 'J1', exit_code: 22, can_recover: true }, error: 'x'.repeat(500) });
  assert.equal(rec.never_redispatch, true);
  assert.equal(rec.can_recover, true);
  assert.equal(rec.truncated, true);
});

// R01：依赖路由选测、重命名双路径、共享/未知/--release 强制全量
test('R01: agy-regress 选测路由覆盖新模块并在未知/共享/发布时全量', () => {
  const work = regressPlan(['scripts/work/scope.mjs', 'scripts/work/index-query.mjs']);
  assert.equal(work.mode, 'focused');
  assert.ok(work.groups.includes('work-and-index'));
  assert.equal(work.commands.length, 1); // 去重后单命令

  const docs = regressPlan(['docs/guides/quickstart-v2.md']);
  assert.equal(docs.mode, 'focused');
  assert.deepEqual(docs.groups, ['docs-only']);

  const unknown = regressPlan(['some/unknown/file.mjs']);
  assert.equal(unknown.mode, 'full');
  assert.equal(unknown.reason, 'shared_or_unknown');

  const shared = regressPlan(['scripts/core/version.json']);
  assert.equal(shared.mode, 'full');

  const rel = regressPlan(['docs/guides/quickstart-v2.md'], true);
  assert.equal(rel.mode, 'full');
  assert.equal(rel.reason, 'release');
});

// P03：帮助入口零副作用（不探测 Git、不建库）
test('P03: agy-work 与 agy-health --help 均即时返回且不创建文件', (t) => {
  const tmp = makeTempRoot(t);
  for (const cli of [WORK_CLI, HEALTH_CLI, MAP_CLI]) {
    const res = runNode(cli, ['--help'], { cwd: tmp });
    assert.equal(res.status, 0);
    assert.ok(res.json);
  }
  assert.deepEqual(fs.readdirSync(tmp), []);
});
