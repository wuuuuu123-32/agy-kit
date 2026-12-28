// v2.0.2 Phase A 生产入口回归测试：严格范围、参数校验、重放隔离与跨项目显式返回协议
// 全部使用新建临时目录与合成工作库，严禁访问日用配置、账号或外部通道。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORK_CLI = path.join(REPO_ROOT, 'scripts', 'agy-work.mjs');

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v202-ret-'));
  const A = path.join(root, 'proj-A');
  const B = path.join(root, 'proj-B');
  const G = path.join(root, 'repo-G');
  const H = path.join(root, 'home');
  for (const d of [A, B, G, H]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(A, 'doc.md'), 'chapter-3-original', 'utf8');
  fs.writeFileSync(path.join(B, 'fix.txt'), 'layout-original', 'utf8');
  const db = path.join(root, 'work.sqlite');
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GIT_|AGY_|GEMINI_|GEMLATCH_|DSH_)/i.test(k)),
  );
  const env = {
    ...cleanEnv,
    HOME: H, USERPROFILE: H, APPDATA: H, LOCALAPPDATA: H, TEMP: root, TMP: root,
    AGY_WORK_DB: db, AGY_WORK_HOME: H, AGY_WORK_CONFIG: path.join(H, 'absent.json'),
    GIT_CONFIG_GLOBAL: path.join(H, 'absent.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  };
  const call = (op, data, { args = [], prefix = [], cwd = A, dbFile = db } = {}) => {
    const r = spawnSync(process.execPath, [WORK_CLI, ...prefix, ...op.split(' '), '--db', dbFile, '--stdin', ...args], {
      cwd, input: JSON.stringify(data), env: { ...env, AGY_WORK_DB: dbFile },
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    assert.ok([0, 1].includes(r.status), `unexpected exit ${r.status}: ${r.stderr}`);
    const json = JSON.parse(r.stdout);
    assert.equal(json.ok, r.status === 0);
    return { status: r.status, raw: r.stdout, json };
  };
  const callAsync = (op, data, { args = [], cwd = A, dbFile = db } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORK_CLI, ...op.split(' '), '--db', dbFile, '--stdin', ...args], {
      cwd, env: { ...env, AGY_WORK_DB: dbFile }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      try { resolve({ status: code, raw: out, json: JSON.parse(out), stderr: err }); }
      catch (e) { reject(new Error(`invalid json (exit=${code}): ${out} ${err}`)); }
    });
    child.stdin.end(JSON.stringify(data));
  });
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe', windowsHide: true, timeout: 10000 });
  const initGit = (dir, branch = 'main') => {
    git(dir, 'init', '-b', branch);
    git(dir, '-c', 'user.name=qa', '-c', 'user.email=qa@invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init');
  };
  const readDb = (fn, dbFile = db) => {
    const conn = new DatabaseSync(dbFile, { readOnly: true });
    try { return fn(conn); } finally { conn.close(); }
  };
  const taskRow = (id, dbFile = db) => readDb((c) => c.prepare('SELECT * FROM tasks WHERE task_id=?').get(id), dbFile);
  const focusRow = (sess, dbFile = db) => readDb((c) => c.prepare('SELECT * FROM session_focus WHERE session_key=?').get(sess), dbFile);
  const metaVal = (k, dbFile = db) => readDb((c) => c.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value || null, dbFile);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  return { root, A, B, G, H, db, env, call, callAsync, git, initGit, readDb, taskRow, focusRow, metaVal };
}

test('A1: 前置 --short 不绕过未知旗标，拼错字段与缺范围零写入不建库', (t) => {
  const f = makeFixture(t);
  const s = f.call('task start', { workspace: f.A, taskId: 'p1', title: 'main' });
  assert.equal(s.json.ok, true);

  // 拼错字段 nexxt 拒绝且修订不变
  const typo = f.call('task update', { workspace: f.A, taskId: 'p1', expectedRevision: 1, nexxt: 'bad' });
  assert.equal(typo.json.ok, false);
  assert.equal(typo.json.code, 'INVALID_INPUT');
  assert.equal(f.taskRow('p1').revision, 1);

  // --short 前置时仍拒绝未知旗标 --oops
  const lead = f.call('task update', { workspace: f.A, taskId: 'p1', expectedRevision: 1, next: 'ok' }, {
    prefix: ['--short'], args: ['--oops', 'v'],
  });
  assert.equal(lead.json.ok, false);
  assert.equal(lead.json.code, 'INVALID_INPUT');
  assert.equal(f.taskRow('p1').revision, 1);

  // 缺失 workspace 的严格写操作不创建空数据库
  const untouched = path.join(f.root, 'untouched.sqlite');
  const noScope = f.call('task update', { taskId: 'p1' }, { dbFile: untouched });
  assert.equal(noScope.json.ok, false);
  assert.equal(noScope.json.code, 'SCOPE_REQUIRED');
  assert.equal(fs.existsSync(untouched), false);

  // 对不存在的数据库执行 update 返回 NO_STATE 且不新建库
  const missingDb = path.join(f.root, 'missing.sqlite');
  const noState = f.call('task update', { workspace: f.A, taskId: 'p1', next: 'x' }, { dbFile: missingDb });
  assert.equal(noState.json.ok, false);
  assert.equal(noState.json.code, 'NO_STATE');
  assert.equal(fs.existsSync(missingDb), false);
});

test('A1: update 合并 cursor 不丢租约且拒绝改写受管字段', (t) => {
  const f = makeFixture(t);
  const cp = f.call('task checkpoint', {
    workspace: f.A, title: 'lease-task', goal: 'g', step: 's1', files: ['doc.md'], operationId: 'cp1',
  });
  assert.equal(cp.json.ok, true);
  const taskId = cp.json.data.taskId;
  const locked = f.call('task claim', {
    workspace: f.A, taskId, expectedRevision: cp.json.data.revision, owner: 'ownerA', operationId: 'lock1',
  });
  assert.equal(locked.json.ok, true);

  // 合法更新只合并进度字段，保留 owner/until/rootStamp
  const okUpd = f.call('task update', {
    workspace: f.A, taskId, expectedRevision: locked.json.data.revision, owner: 'ownerA', cursor: { step: 's2', note: 'hi' },
  });
  assert.equal(okUpd.json.ok, true);
  const storedCursor = JSON.parse(f.taskRow(taskId).cursor_json);
  assert.ok(storedCursor.owner && storedCursor.until && storedCursor.rootStamp);
  assert.equal(storedCursor.step, 's2');

  // 拒绝覆盖受管字段
  for (const bad of [{ owner: 'x' }, { until: 0 }, { rootStamp: 'fake' }, { plan: null }]) {
    const r = f.call('task update', {
      workspace: f.A, taskId, expectedRevision: f.taskRow(taskId).revision, owner: 'ownerA', cursor: bad,
    });
    assert.equal(r.json.ok, false);
    assert.equal(r.json.code, 'RESERVED_CURSOR_FIELD');
  }

  // 另一写者仍被租约拦截
  const stolen = f.call('task update', {
    workspace: f.A, taskId, expectedRevision: f.taskRow(taskId).revision, owner: 'ownerB', next: 'steal',
  });
  assert.equal(stolen.json.ok, false);
  assert.equal(stolen.json.code, 'OTHER_WRITER');
});

test('A1: Git 切分支后重放 start 不泄露旧卡且 list/inspect/show/handoff/pickup 一致', (t) => {
  const f = makeFixture(t);
  f.initGit(f.G, 'main');
  const startReq = { workspace: f.G, taskId: 'g1', title: 'SECRET_MAIN_BRANCH', operationId: 'start-g1' };
  assert.equal(f.call('task start', startReq, { cwd: f.G }).json.ok, true);
  f.git(f.G, 'switch', '-c', 'feature');

  const replay = f.call('task start', startReq, { cwd: f.G });
  assert.equal(replay.json.ok, false);
  assert.equal(replay.raw.includes('SECRET_MAIN_BRANCH'), false);

  const list = f.call('task list', { workspace: f.G }, { cwd: f.G });
  const inspect = f.call('task inspect', { workspace: f.G, taskId: 'g1' }, { cwd: f.G });
  const show = f.call('snapshot show', { workspace: f.G, taskId: 'g1' }, { cwd: f.G });
  const handoff = f.call('task handoff', { workspace: f.G, taskId: 'g1' }, { cwd: f.G });
  const pickup = f.call('task pickup', { workspace: f.G, taskId: 'g1' }, { cwd: f.G });

  assert.equal(list.json.data.total, 0);
  assert.equal(inspect.json.ok, false);
  assert.equal(inspect.raw.includes('SECRET_MAIN_BRANCH'), false);
  assert.equal(show.json.data.tasks.length, 0);
  assert.equal(show.raw.includes('SECRET_MAIN_BRANCH'), false);
  assert.equal(handoff.json.ok, false);
  assert.equal(pickup.json.ok, false);
  assert.equal(pickup.json.code, 'BRANCH_CHANGED');
});

test('A2/A3: 完整跨项目生命周期 start 拒绝越权 → pause-branch 幂等 → finish 不切焦点 → return 显式恢复与重放', (t) => {
  const f = makeFixture(t);
  const privateMarker = 'ALPHA_PRIVATE_MARKER_991';
  assert.equal(f.call('task start', { workspace: f.A, taskId: 'p0', state: 'paused', title: privateMarker }).json.ok, true);

  // task start 禁止借 parentTaskId 挂到其他项目或不存在的父任务
  const orphan = f.call('task start', { workspace: f.B, taskId: 'o1', parentTaskId: 'p0', title: 'b' }, { cwd: f.B });
  assert.equal(orphan.json.ok, false);
  assert.equal(orphan.raw.includes(privateMarker), false);
  assert.equal(f.taskRow('o1'), undefined);
  assert.equal(f.taskRow('p0').state, 'paused');

  const ghostParent = f.call('task start', { workspace: f.B, taskId: 'o2', parentTaskId: 'nope', title: 'b' }, { cwd: f.B });
  assert.equal(ghostParent.json.ok, false);

  // pause-branch 拒绝仅传 childWorkspaceKey
  assert.equal(f.call('task start', { workspace: f.A, taskId: 'p2', title: privateMarker, sessionKey: 's2' }).json.ok, true);
  const keyOnly = f.call('task pause-branch', {
    workspace: f.A, parentTaskId: 'p2', expectedRevision: 1, childTaskId: 'ck', childWorkspaceKey: 'deadbeef', sessionKey: 's2', operationId: 'fk-bad',
  });
  assert.equal(keyOnly.json.ok, false);

  // 正式 pause-branch 建立绑定并支持幂等重试、改参冲突
  const fork = {
    workspace: f.A, parentTaskId: 'p2', expectedRevision: 1,
    childTaskId: 'c2', childWorkspace: f.B, sessionKey: 's2', operationId: 'fork2',
  };
  const pb1 = f.call('task pause-branch', fork);
  assert.equal(pb1.json.ok, true);
  assert.equal(pb1.json.data.crossProject, true);
  assert.equal(f.taskRow('p2').state, 'paused');
  assert.equal(f.taskRow('p2').revision, 2);
  assert.equal(f.focusRow('s2').task_id, 'c2');

  // meta 关系记录不得保存绝对路径或标题原文
  const rawLink = f.metaVal('return:v1:c2');
  assert.ok(rawLink);
  assert.equal(rawLink.includes(f.A), false);
  assert.equal(rawLink.includes(f.B), false);
  assert.equal(rawLink.includes(privateMarker), false);

  // 同参重放返回 deduplicated 且不二次推进修订
  const pb2 = f.call('task pause-branch', fork);
  assert.equal(pb2.json.ok, true);
  assert.equal(pb2.json.data.deduplicated, true);
  assert.equal(f.taskRow('p2').revision, 2);

  // 改参重放报 OPERATION_CONFLICT
  const pbConflict = f.call('task pause-branch', { ...fork, childTitle: 'mutated' });
  assert.equal(pbConflict.json.ok, false);
  assert.equal(pbConflict.json.code, 'OPERATION_CONFLICT');

  // 在 B 结束子任务：只关子任务，不激活 A，不切焦点，不泄露 A 标题
  const fin = f.call('task finish', {
    workspace: f.B, taskId: 'c2', expectedRevision: 1, sessionKey: 's2', operationId: 'fin2',
  }, { cwd: f.B });
  assert.equal(fin.json.ok, true);
  assert.equal(fin.json.data.returnStatus, 'PARENT_REVIEW_REQUIRED');
  assert.equal(fin.json.data.focus, null);
  assert.equal(fin.json.data.parent, null);
  assert.equal(fin.raw.includes(privateMarker), false);
  assert.equal(f.taskRow('c2').state, 'done');
  assert.equal(f.taskRow('p2').state, 'paused');
  assert.equal(f.taskRow('p2').revision, 2);
  assert.equal(f.focusRow('s2').task_id, 'c2');

  // 错误 childRevision 拒绝（非正整数或版本不符）
  for (const badRev of [0, -1, 1.5, '2', 99]) {
    const bad = f.call('task return', {
      workspace: f.A, childWorkspace: f.B, parentTaskId: 'p2', childTaskId: 'c2',
      expectedRevision: 2, childRevision: badRev, sessionKey: 's2', operationId: `bad-${String(badRev)}`,
    });
    assert.equal(bad.json.ok, false);
    assert.equal(bad.raw.includes(privateMarker), false);
    assert.equal(f.taskRow('p2').state, 'paused');
  }

  // 显式 return 恢复主任务并支持幂等重试
  const retReq = {
    workspace: f.A, childWorkspace: f.B, parentTaskId: 'p2', childTaskId: 'c2',
    expectedRevision: 2, childRevision: 2, sessionKey: 's2', operationId: 'ret2',
  };
  const r1 = f.call('task return', retReq);
  assert.equal(r1.json.ok, true);
  assert.equal(r1.json.data.taskId, 'p2');
  assert.equal(r1.json.data.revision, 3);
  assert.equal(r1.json.data.focus, 'p2');
  assert.equal(r1.json.data.submits, 0);
  assert.equal(r1.json.data.resubmits, 0);
  assert.equal(f.taskRow('p2').state, 'active');
  assert.equal(f.focusRow('s2').task_id, 'p2');

  // 即使再次将焦点移走后重放同 operationId，也只返回去重结果不二次改焦点
  const conn = new DatabaseSync(f.db);
  conn.prepare("UPDATE session_focus SET task_id='other-task' WHERE session_key='s2'").run();
  conn.close();
  const r2 = f.call('task return', retReq);
  assert.equal(r2.json.ok, true);
  assert.equal(r2.json.data.deduplicated, true);
  assert.equal(f.taskRow('p2').revision, 3);
  assert.equal(f.focusRow('s2').task_id, 'other-task');

  // 改参重放 return 报 OPERATION_CONFLICT
  const rBad = f.call('task return', { ...retReq, expectedRevision: 3 });
  assert.equal(rBad.json.ok, false);
  assert.equal(rBad.json.code, 'OPERATION_CONFLICT');
});

test('A3: 负例矩阵（父目录重建/子分支切换/游标变更/不同会话/无关子项/并发抢焦点/触发器回滚/清理失效）', async (t) => {
  const setupPair = (suffix) => {
    const f = makeFixture(t);
    const marker = `PRIV_${suffix}`;
    f.initGit(f.G, 'main');
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', title: marker, sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task pause-branch', {
      workspace: f.A, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', childWorkspace: f.G, sessionKey: 's', operationId: 'pb',
    }).json.ok, true);
    assert.equal(f.call('task finish', { workspace: f.G, taskId: 'c', expectedRevision: 1, sessionKey: 's', operationId: 'fn' }, { cwd: f.G }).json.ok, true);
    return { f, marker };
  };

  // 1. 子分支切换
  {
    const { f, marker } = setupPair('BRANCH');
    f.git(f.G, 'switch', '-c', 'other');
    const r = f.call('task return', { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'r' });
    assert.equal(r.json.ok, false);
    assert.equal(r.raw.includes(marker), false);
    assert.equal(f.taskRow('p').state, 'paused');
    assert.equal(f.taskRow('p').revision, 2);
  }

  // 2. 父游标变更：待返回期间直接 update 必须拒绝；若外部改动游标/修订则 return 必须拒绝
  {
    const { f, marker } = setupPair('CURSOR');
    const blockedUpd = f.call('task update', { workspace: f.A, taskId: 'p', expectedRevision: 2, cursor: { step: 'edited' } });
    assert.equal(blockedUpd.json.ok, false);
    assert.equal(blockedUpd.json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.taskRow('p').revision, 2);
    const conn = new DatabaseSync(f.db);
    conn.exec("UPDATE tasks SET revision=3, cursor_json=json_set(cursor_json,'$.step','edited') WHERE task_id='p'");
    conn.close();
    const r = f.call('task return', { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'r' });
    assert.equal(r.json.ok, false);
    assert.equal(r.raw.includes(marker), false);
    assert.equal(f.taskRow('p').state, 'paused');
    assert.equal(f.taskRow('p').revision, 3);
  }

  // 3. 不同会话 / 焦点被抢
  {
    const { f, marker } = setupPair('SESS');
    const r = f.call('task return', { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 'other-sess', operationId: 'r' });
    assert.equal(r.json.ok, false);
    assert.equal(r.raw.includes(marker), false);
    assert.equal(f.taskRow('p').state, 'paused');
  }

  // 4. 无关子任务
  {
    const { f, marker } = setupPair('UNREL');
    assert.equal(f.call('task start', { workspace: f.G, taskId: 'other-c', state: 'done' }, { cwd: f.G }).json.ok, true);
    const r = f.call('task return', { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'other-c', expectedRevision: 2, childRevision: 1, sessionKey: 's', operationId: 'r' });
    assert.equal(r.json.ok, false);
    assert.equal(r.raw.includes(marker), false);
    assert.equal(f.taskRow('p').state, 'paused');
  }

  // 5. 父目录重建（rootStamp 变化）
  {
    const f = makeFixture(t);
    const marker = 'PRIV_ROOT_REBUILD';
    const A2 = path.join(f.root, 'rebuild-A');
    fs.mkdirSync(A2);
    assert.equal(f.call('task start', { workspace: A2, taskId: 'p', title: marker, sessionKey: 's' }, { cwd: A2 }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: A2, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', childWorkspace: f.B, sessionKey: 's', operationId: 'pb' }, { cwd: A2 }).json.ok, true);
    assert.equal(f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 1, sessionKey: 's', operationId: 'fn' }, { cwd: f.B }).json.ok, true);
    const bak = path.join(f.root, 'rebuild-A-bak');
    fs.renameSync(A2, bak);
    fs.mkdirSync(A2);
    // 人工确认新目录拥有不同 rootStamp，否则跳过重建断言
    const oldStamp = JSON.parse(f.taskRow('p').cursor_json).rootStamp;
    const st = fs.statSync(A2);
    const { createHash } = await import('node:crypto');
    const newStamp = createHash('sha256').update([st.dev, st.ino, st.birthtimeMs].join('|')).digest('hex');
    if (oldStamp !== newStamp) {
      const r = f.call('task return', { workspace: A2, childWorkspace: f.B, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'r' }, { cwd: A2 });
      assert.equal(r.json.ok, false);
      assert.equal(r.json.code, 'ROOT_CHANGED');
      assert.equal(r.raw.includes(marker), false);
    }
  }

  // 6. 两进程同一 operationId 并发 return
  {
    const { f } = setupPair('CONC_SAME');
    const req = { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'same-op' };
    const [r1, r2] = await Promise.all([f.callAsync('task return', req), f.callAsync('task return', req)]);
    const oks = [r1, r2].filter((x) => x.json.ok);
    assert.equal(oks.length, 2);
    assert.equal(oks.filter((x) => x.json.data.deduplicated).length, 1);
    assert.equal(f.taskRow('p').revision, 3);
  }

  // 7. 两个不同操作并发抢同一焦点
  {
    const { f } = setupPair('CONC_RACE');
    const base = { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's' };
    const [r1, r2] = await Promise.all([
      f.callAsync('task return', { ...base, operationId: 'race-1' }),
      f.callAsync('task return', { ...base, operationId: 'race-2' }),
    ]);
    assert.equal([r1, r2].filter((x) => x.json.ok).length, 1);
    assert.equal([r1, r2].filter((x) => !x.json.ok).length, 1);
    assert.equal(f.taskRow('p').revision, 3);
  }

  // 8. 父写成功而焦点写失败 → 事务整体回滚
  {
    const { f } = setupPair('ROLLBACK');
    const conn = new DatabaseSync(f.db);
    conn.exec("CREATE TRIGGER fail_focus BEFORE UPDATE ON session_focus BEGIN SELECT RAISE(ABORT,'focus write boom'); END");
    conn.close();
    const r = f.call('task return', { workspace: f.A, childWorkspace: f.G, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'rb' });
    assert.equal(r.json.ok, false);
    assert.equal(f.taskRow('p').state, 'paused');
    assert.equal(f.taskRow('p').revision, 2);
    assert.equal(f.focusRow('s').task_id, 'c');
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).state, 'child_done');
  }

  // 9. clear 后关系与重放全部失效；purge 保护仍有关联的候选
  {
    const { f } = setupPair('CLEAR');
    const conn = new DatabaseSync(f.db);
    conn.prepare('UPDATE tasks SET closed_at=1, updated_at=1 WHERE task_id=?').run('c');
    conn.close();
    const pv = f.call('task purge', { workspace: f.G }, { cwd: f.G });
    assert.equal(pv.json.ok, true);
    assert.equal(pv.json.data.count, 0);

    const clrRaw = spawnSync(process.execPath, [WORK_CLI, 'task', 'clear', '--db', f.db, '--confirm-clear-all', '--backup-confirmed'], {
      cwd: f.A, env: { ...f.env, AGY_WORK_DB: f.db }, encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    assert.equal(clrRaw.status, 0, clrRaw.stderr || clrRaw.stdout);
    const clr = JSON.parse(clrRaw.stdout);
    assert.equal(clr.ok, true);
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).invalidated, true);
  }
});

test('A4: 终态/受阻保护、待返回多入口阻断、恢复路径（abandon/rebind）、旧兼容隔离、游标与 inbox 根防泄露', async (t) => {
  const { finishTask } = await import('../scripts/work/tasks.mjs');

  // 1. 预生成旧终态/受阻数据库夹具：均不得经 pause-branch / branch / parentState 变成 active
  for (const state of ['blocked', 'done', 'cancelled']) {
    const f = makeFixture(t);
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', state: 'active', sessionKey: 's' }).json.ok, true);
    const conn = new DatabaseSync(f.db);
    conn.prepare('UPDATE tasks SET state=? WHERE task_id=?').run(state, 'p');
    conn.close();
    const pb = f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', sessionKey: 's', operationId: 'pb' });
    assert.equal(pb.json.ok, false);
    assert.equal(f.taskRow('p').state, state);
    assert.equal(f.taskRow('p').revision, 1);
    const br = f.call('task branch', { workspace: f.A, parentTaskId: 'p', expectedRevision: 1, taskId: 'c2', sessionKey: 's', operationId: 'br' });
    assert.equal(br.json.ok, false);
    assert.equal(f.taskRow('p').state, state);
  }

  // 2. 待返回关系阻断 resume / update / pause / pause-branch / claim / checkpoint 与严格链旧 JS finishTask 绕过
  {
    const f = makeFixture(t);
    const fileA = path.join(f.A, 'a.txt');
    fs.writeFileSync(fileA, 'v1', 'utf8');
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', title: 'PRIV_A4', sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', sessionKey: 's', operationId: 'pb' }).json.ok, true);

    // 严格 CLI 建的新关系不得被默认选项 JS finishTask 从父目录改动
    const leg = finishTask({ workspace: f.A, taskId: 'c', expectedRevision: 1, sessionKey: 's', operationId: 'leg' }, { dbPath: f.db, configPath: f.env.AGY_WORK_CONFIG, env: f.env });
    assert.equal(leg.ok, false);
    assert.equal(f.taskRow('p').state, 'paused');
    assert.equal(f.taskRow('c').state, 'active');

    // 不得在已有待返回关系时再开新插曲（防止兄弟关系互锁）
    const pb2 = f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 2, childTaskId: 'c2', sessionKey: 's', operationId: 'pb2' });
    assert.equal(pb2.json.ok, false);
    assert.equal(pb2.json.code, 'PENDING_RETURN_EXISTS');

    // 切换焦点并结束子任务后，resume / update / claim / checkpoint 均须拒绝
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'other', sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 1, sessionKey: 's', operationId: 'fn' }, { cwd: f.B }).json.ok, true);
    assert.equal(f.call('task resume', { workspace: f.A, taskId: 'p', expectedRevision: 2, sessionKey: 's' }).json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.call('task update', { workspace: f.A, taskId: 'p', expectedRevision: 2, state: 'active' }).json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.call('task pause', { workspace: f.A, taskId: 'p', expectedRevision: 2 }).json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.call('task claim', { workspace: f.A, taskId: 'p', expectedRevision: 2, owner: 'w1', operationId: 'cl' }).json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.call('task checkpoint', { workspace: f.A, taskId: 'p', expectedRevision: 2, step: 'x', files: ['a.txt'], operationId: 'cp' }).json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.taskRow('p').state, 'paused');
    assert.equal(f.focusRow('s').task_id, 'other');

    // 显式 rebind-return（不抢焦点）后仍可按正常 return 流程核对；不设 confirmRebindFocus 不改当前焦点
    const reb = f.call('task rebind-return', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'reb1' });
    assert.equal(reb.json.ok, true);
    assert.equal(f.focusRow('s').task_id, 'other');

    // 显式 abandon-return 后解除锁定（需 confirmAbandon: true），保持 paused 且递增版本，可再正常 resume
    assert.equal(f.call('task abandon-return', { workspace: f.A, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, operationId: 'ab-bad' }).json.code, 'CONFIRMATION_REQUIRED');
    const ab = f.call('task abandon-return', { workspace: f.A, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, operationId: 'ab1', confirmAbandon: true });
    assert.equal(ab.json.ok, true);
    assert.equal(f.taskRow('p').state, 'paused');
    assert.equal(f.taskRow('p').revision, 3);
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).state, 'abandoned');
    const abReplay = f.call('task abandon-return', { workspace: f.A, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, operationId: 'ab1', confirmAbandon: true });
    assert.equal(abReplay.json.ok, true);
    assert.equal(abReplay.json.data.deduplicated, true);
    const res = f.call('task resume', { workspace: f.A, taskId: 'p', expectedRevision: 3, sessionKey: 's' });
    assert.equal(res.json.ok, true);
    assert.equal(f.taskRow('p').state, 'active');
  }

  // 3. 子任务 cancelled → 关系记为 child_cancelled → abandon-return 解除阻塞
  {
    const f = makeFixture(t);
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', sessionKey: 's', operationId: 'pb' }).json.ok, true);
    const fn = f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 1, state: 'cancelled', sessionKey: 's', operationId: 'fn' }, { cwd: f.B });
    assert.equal(fn.json.ok, true);
    assert.equal(fn.json.data.returnStatus, 'PARENT_REVIEW_REQUIRED_CANCELLED');
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).state, 'child_cancelled');
    assert.equal(f.call('task rebind-return', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'reb' }).json.ok, false);
    assert.equal(f.call('task abandon-return', { workspace: f.A, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, operationId: 'ab', confirmAbandon: true }).json.ok, true);
  }

  // 4. 缺根戳 LEGACY_REVIEW_REQUIRED、坏游标 INVALID_CURSOR、缺会话 SESSION_REQUIRED、同路径重建 inbox 防泄露
  {
    const f = makeFixture(t);
    const secretTitle = 'old-secret-inbox-title';
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', title: secretTitle, sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', operationId: 'pb-nosess' }).json.code, 'SESSION_REQUIRED');

    const conn = new DatabaseSync(f.db);
    conn.exec("UPDATE tasks SET cursor_json='{}' WHERE task_id='p'");
    conn.close();
    assert.equal(f.call('task update', { workspace: f.A, taskId: 'p', expectedRevision: 1, next: 'bad' }).json.code, 'LEGACY_REVIEW_REQUIRED');
    assert.equal(f.taskRow('p').revision, 1);

    const conn2 = new DatabaseSync(f.db);
    conn2.exec("UPDATE tasks SET cursor_json='{' WHERE task_id='p'");
    conn2.close();
    assert.equal(f.call('task finish', { workspace: f.A, taskId: 'p', expectedRevision: 1 }).json.code, 'INVALID_CURSOR');
    assert.equal(f.taskRow('p').state, 'active');

    // 同路径重建 inbox 不泄露旧标题，仅计数并提示核对
    const rbDir = path.join(f.root, 'rebuild-inbox');
    fs.mkdirSync(rbDir);
    assert.equal(f.call('task start', { workspace: rbDir, taskId: 'old-t', title: secretTitle, sessionKey: 's' }, { cwd: rbDir }).json.ok, true);
    fs.renameSync(rbDir, path.join(f.root, 'rebuild-inbox-prev'));
    fs.mkdirSync(rbDir);
    const ib = f.call('snapshot inbox', { workspace: rbDir, short: true }, { cwd: rbDir });
    assert.equal(ib.json.ok, true);
    assert.equal(ib.raw.includes(secretTitle), false);
    assert.equal(ib.raw.includes('old-t'), false);
    assert.equal(ib.json.data.items.length, 0);
    assert.equal(ib.json.data.unverifiedSummary.rootChanged, 1);
    assert.equal(ib.json.data.unverifiedSummary.state, 'unknown');
    assert.ok(ib.json.data.reviewHint);
  }
});

test('A5: 收尾终态保护、返回关系禁重开、父有未决插曲禁结束、正常幂等重放与本人租约安全释放', (t) => {
  // 1. return 后新 operationId 再 finish 子任务拒绝，不倒回 link、不改修订/焦点/偏好；同 op 重放仍幂等
  {
    const f = makeFixture(t);
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', sessionKey: 's', operationId: 'pb' }).json.ok, true);
    const finReq = { workspace: f.B, taskId: 'c', expectedRevision: 1, sessionKey: 's', operationId: 'fin1' };
    const fin1 = f.call('task finish', finReq, { cwd: f.B });
    assert.equal(fin1.json.ok, true);
    const finReplay = f.call('task finish', finReq, { cwd: f.B });
    assert.equal(finReplay.json.ok, true);
    assert.equal(finReplay.json.data.deduplicated, true);
    assert.equal(f.taskRow('c').revision, 2);
    const finConflict = f.call('task finish', { ...finReq, state: 'cancelled' }, { cwd: f.B });
    assert.equal(finConflict.json.ok, false);
    assert.equal(finConflict.json.code, 'OPERATION_CONFLICT');

    // 插入绑定在 c 上的临时 task 偏好，验证后续非法 finish 不二次写入
    const conn = new DatabaseSync(f.db);
    conn.prepare("INSERT INTO preferences (pref_id, pref_key, typed_value_json, scope, scope_ref, source_kind, created_at, enabled, revision) VALUES ('pf-c', 'k', '\"v\"', 'task', 'c', 'user', 1, 1, 1)").run();
    conn.close();

    assert.equal(f.call('task return', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', childTaskId: 'c', expectedRevision: 2, childRevision: 2, sessionKey: 's', operationId: 'rt' }).json.ok, true);
    const reFin = f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 2, sessionKey: 's', operationId: 'fin2' }, { cwd: f.B });
    assert.equal(reFin.json.ok, false);
    assert.equal(reFin.json.code, 'NOT_ACTIVE');
    assert.equal(f.taskRow('c').state, 'done');
    assert.equal(f.taskRow('c').revision, 2);
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).state, 'consumed');
    assert.equal(f.focusRow('s').task_id, 'p');
    const pf = f.readDb((d) => d.prepare("SELECT enabled, revision FROM preferences WHERE pref_id='pf-c'").get());
    assert.equal(pf.enabled, 1);
    assert.equal(pf.revision, 1);
    // 消费后父任务正常更新不受阻
    assert.equal(f.call('task update', { workspace: f.A, taskId: 'p', expectedRevision: 3, next: 'continue' }).json.ok, true);

    // 即使人工把 c 改回 active，已 consumed 的返回关系也不允许再次 finish 重开
    const conn2 = new DatabaseSync(f.db);
    conn2.exec("UPDATE tasks SET state='active' WHERE task_id='c'");
    conn2.close();
    const reopen = f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 2, sessionKey: 's', operationId: 'fin3' }, { cwd: f.B });
    assert.equal(reopen.json.ok, false);
    assert.equal(reopen.json.code, 'REVIEW_REQUIRED');
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).state, 'consumed');
    assert.equal(f.taskRow('c').state, 'active');
  }

  // 2. 已取消子任务不能被新 operationId 的普通 finish 改成 done
  {
    const f = makeFixture(t);
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p', sessionKey: 's' }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p', expectedRevision: 1, childTaskId: 'c', sessionKey: 's', operationId: 'pb' }).json.ok, true);
    assert.equal(f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 1, state: 'cancelled', sessionKey: 's', operationId: 'cancel1' }, { cwd: f.B }).json.ok, true);
    const revFin = f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 2, sessionKey: 's', operationId: 'done2' }, { cwd: f.B });
    assert.equal(revFin.json.ok, false);
    assert.equal(revFin.json.code, 'NOT_ACTIVE');
    assert.equal(f.taskRow('c').state, 'cancelled');
    assert.equal(f.taskRow('c').revision, 2);
    assert.equal(JSON.parse(f.metaVal('return:v1:c')).state, 'child_cancelled');
    assert.equal(f.taskRow('p').state, 'paused');
  }

  // 3. 父任务存在未决跨项目或同项目插曲时不得直接 finish
  {
    const f = makeFixture(t);
    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p1', sessionKey: 's1' }).json.ok, true);
    assert.equal(f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p1', expectedRevision: 1, childTaskId: 'c1', sessionKey: 's1', operationId: 'pb1' }).json.ok, true);
    const early = f.call('task finish', { workspace: f.A, taskId: 'p1', expectedRevision: 2, sessionKey: 's1', operationId: 'early1' });
    assert.equal(early.json.ok, false);
    assert.equal(early.json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.taskRow('p1').state, 'paused');
    assert.equal(f.taskRow('p1').revision, 2);

    assert.equal(f.call('task finish', { workspace: f.B, taskId: 'c1', expectedRevision: 1, sessionKey: 's1', operationId: 'fin1' }, { cwd: f.B }).json.ok, true);
    assert.equal(f.call('task return', { workspace: f.A, childWorkspace: f.B, parentTaskId: 'p1', childTaskId: 'c1', expectedRevision: 2, childRevision: 2, sessionKey: 's1', operationId: 'rt1' }).json.ok, true);

    assert.equal(f.call('task start', { workspace: f.A, taskId: 'p2', sessionKey: 's2' }).json.ok, true);
    assert.equal(f.call('task branch', { workspace: f.A, parentTaskId: 'p2', expectedRevision: 1, taskId: 'c2', sessionKey: 's2', operationId: 'br2' }).json.ok, true);
    const earlyLocal = f.call('task finish', { workspace: f.A, taskId: 'p2', expectedRevision: 2, sessionKey: 's2', operationId: 'early2' });
    assert.equal(earlyLocal.json.ok, false);
    assert.equal(earlyLocal.json.code, 'RETURN_REVIEW_REQUIRED');
    assert.equal(f.taskRow('p2').state, 'waiting');
  }

  // 4. 租约持有者 pause-branch 同事务安全释放本人租约并可顺利 return；其他窗口/无 owner 仍被 OTHER_WRITER 拦截
  {
    const f = makeFixture(t);
    const cp = f.call('task checkpoint', { workspace: f.A, title: 'leased-p', goal: 'g', step: 's', files: ['doc.md'], operationId: 'cp' });
    assert.equal(cp.json.ok, true);
    const pId = cp.json.data.taskId;
    const cl = f.call('task claim', { workspace: f.A, taskId: pId, expectedRevision: 1, owner: 'window1', operationId: 'cl' });
    assert.equal(cl.json.ok, true);

    // 其他窗口与缺 owner 不得暂停或释放 window1 的租约
    const byOther = f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: pId, expectedRevision: 2, childTaskId: 'cx1', sessionKey: 's', owner: 'window2', operationId: 'pb-bad1' });
    assert.equal(byOther.json.ok, false);
    assert.equal(byOther.json.code, 'OTHER_WRITER');
    const byNone = f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: pId, expectedRevision: 2, childTaskId: 'cx2', sessionKey: 's', operationId: 'pb-bad2' });
    assert.equal(byNone.json.ok, false);
    assert.equal(byNone.json.code, 'OTHER_WRITER');
    const intactCur = JSON.parse(f.taskRow(pId).cursor_json);
    assert.ok(intactCur.owner && intactCur.until);

    // 本人 pause-branch 安全释放本人租约并完成 return
    const pb = f.call('task pause-branch', { workspace: f.A, childWorkspace: f.B, parentTaskId: pId, expectedRevision: 2, childTaskId: 'c', sessionKey: 's', owner: 'window1', operationId: 'pb-ok' });
    assert.equal(pb.json.ok, true);
    assert.equal(pb.json.data.releasedLease, true);
    const afterPbCur = JSON.parse(f.taskRow(pId).cursor_json);
    assert.equal(afterPbCur.owner, undefined);
    assert.equal(afterPbCur.until, undefined);
    assert.ok(afterPbCur.rootStamp);

    assert.equal(f.call('task finish', { workspace: f.B, taskId: 'c', expectedRevision: 1, sessionKey: 's', operationId: 'fn' }, { cwd: f.B }).json.ok, true);
    const ret = f.call('task return', { workspace: f.A, childWorkspace: f.B, parentTaskId: pId, childTaskId: 'c', expectedRevision: 3, childRevision: 2, sessionKey: 's', operationId: 'rt' });
    assert.equal(ret.json.ok, true);
    assert.equal(f.taskRow(pId).state, 'active');
    assert.equal(f.taskRow(pId).revision, 4);
    assert.equal(f.focusRow('s').task_id, pId);
  }
});
