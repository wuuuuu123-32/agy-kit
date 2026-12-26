import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  startTask, updateTask, resumeTask, finishTask, branchTask, pauseAndBranchTask, inspectTask, buildShortHandoff,
} from '../scripts/work/tasks.mjs';
import { saveDesignRef, verifyReviewChecks } from '../scripts/work/review.mjs';
import { showSnapshot } from '../scripts/work/snapshot.mjs';
import { withReadOnlyWorkDb, withWorkDb } from '../scripts/work/db.mjs';
import { observeFile, runRecordedCheck, workspaceKeyFor } from '../scripts/work/evidence.mjs';
import {
  readCodexBridgeReceipt, buildCodexRetrievedReceipt, readDesktopRelayReceipt, recordLocalTestReceipt,
} from '../scripts/work/adapters.mjs';
import { peekDesktopRelayJob } from '../gemlatch-web/desktop-relay.mjs';
import { replayTurnEvents, computeMetrics } from '../scripts/work/trace.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
function setup(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-foundation-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const options = { dbPath: path.join(workspace, 'work.sqlite') };
  const task = { workspace, taskId: 'primary', title: '示例' };
  return { workspace, options, task };
}

test('X-03 无库查询不建目录，CLI 与模块一致', t => {
  const { workspace } = setup(t);
  const dbPath = path.join(workspace, 'absent', 'state.sqlite');
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../scripts/agy-work.mjs'),
    'snapshot', 'show', '--db', dbPath, '--workspace', workspace], { encoding: 'utf8' });
  assert.equal(JSON.parse(out).data.sources[0].status, 'absent');
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test('X-08 文件变更、缺失、无工作区和已核对四种结论', t => {
  const { task, workspace, options } = setup(t);
  const ref = 'file.txt';
  fs.writeFileSync(path.join(workspace, ref), 'new');
  startTask({ ...task, state:'paused', evidence: [{ ref, digest: hash('old') }] }, options);
  const preview = x => resumeTask({ ...x, activate:false }, options).data.reconcile;
  assert.deepEqual(preview({ taskId: task.taskId }).unknown, [ref]);
  assert.deepEqual(preview(task).recheck, [ref]);
  assert.deepEqual(preview({...task,currentDigests:{[ref]:hash('old')}}).recheck,[ref]);
  assert.equal(resumeTask(task, options).data.task.state, 'paused');
  fs.writeFileSync(path.join(workspace, ref), 'old');
  assert.deepEqual(preview(task).reuse, [ref]);
  fs.unlinkSync(path.join(workspace, ref));
  assert.deepEqual(preview(task).missing, [ref]);
});

test('工作目录外和目录联接目标不读取', t => {
  const { workspace } = setup(t);
  const root = path.join(workspace, 'root');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(workspace,'hidden'), 'out');
  fs.symlinkSync(workspace, path.join(root, 'outside'), 'junction');
  for (const ref of ['../hidden', 'outside/hidden', path.join(workspace,'hidden')]) {
    assert.equal(observeFile(root, ref).status, 'unknown');
  }
});

test('X-09 X-22 预览、快照、真实取回和乱序回执', t => {
  const { task, options } = setup(t);
  const job = { backend:'codex', jobId:'abc', state:'running' };
  startTask({ ...task, jobRefs:[job], constraints:['保留原稿'] }, options);
  const preview = resumeTask({ ...task, activate:false, sessionKey:'new',
    receipts:{ 'codex:abc':{ state:'completed' } } }, options).data;
  assert.deepEqual(preview.retrieved, []);
  assert.deepEqual(preview.reconcile.completed, ['abc']);
  assert.equal(inspectTask(task, options).data.task.jobRefs[0].state, 'running');
  updateTask({ ...task, jobRefs:[{ ...job, state:'completed' }] }, options);
  const before = inspectTask(task, options);
  for (let i=0;i<2;i++) {
    const data = showSnapshot(task, options).data;
    assert.match(data.summary,/完成待取回/);
    assert.equal(data.tasks[0].jobs[0].state,'completed');
  }
  assert.deepEqual(inspectTask(task, options),before);
  withReadOnlyWorkDb(options.dbPath, db => {
    assert.equal(db.prepare('SELECT count(*) n FROM session_focus').get().n,0);
    assert.throws(() => db.exec('DELETE FROM tasks'));
  });
  assert.equal(buildShortHandoff(task,options).data.pendingJobs.length,1);
  updateTask({ ...task, jobRefs:[{ ...job, state:'retrieved',payload:{resultDigest:hash('answer')} }] },options);
  updateTask({ ...task, jobRefs:[job] },options);
  assert.equal(showSnapshot(task,options).data.tasks[0].jobs[0].state,'retrieved');
  assert.deepEqual(buildShortHandoff(task,options).data.pendingJobs,[]);
});

test('同名作业不能跨通道认领裸回执；旧取回状态无凭据时提示核实',t=>{
  const { task, options }=setup(t);
  startTask({...task,jobRefs:['a','b'].map(backend=>({backend,jobId:'1',state:'running'}))},options);
  const r=resumeTask({...task,activate:false,receipts:{'1':'completed','b:1':'retrieved'}},options);
  assert.deepEqual(r.data.reconcile.jobs.map(j=>j.state).sort(),['uncertain','uncertain']);
});

test('X-10 其他项目的单个任务不可被猜中或显示', t => {
  const { task, workspace, options } = setup(t);
  startTask({ ...task, sessionKey:'s' },options);
  const other = {workspace:path.join(workspace,'elsewhere'),sessionKey:'s'};
  assert.deepEqual(showSnapshot(other,options).data.tasks,[]);
  const r=resumeTask(other,options);
  assert.deepEqual(r.data.candidates,[]);
  assert.equal(resumeTask({...other,taskId:task.taskId},options).code,'TASK_NOT_FOUND');
});

test('X-11 幂等重放区分操作内容和动作', t => {
  const { task, options } = setup(t);
  const op = {...task,operationId:'op'};
  startTask(op,options);
  assert.equal(startTask(op,options).data.deduplicated,true);
  assert.equal(startTask({...op,title:'新内容'},options).code,'OPERATION_CONFLICT');
  assert.equal(updateTask(op,options).code,'OPERATION_CONFLICT');
  assert.equal(inspectTask(task,options).data.task.title,task.title);
});

test('插曲结束发现原文件变化时不激活主线', t => {
  const { task, options } = setup(t);
  startTask({...task,evidence:[{ref:'x',digest:'1'}]},options);
  branchTask({parentTaskId:task.taskId,taskId:'child'},options);
  const fin=finishTask({taskId:'child',currentDigests:{x:'2'}},options);
  assert.equal(fin.data.parent.state,'blocked');
  assert.deepEqual(fin.data.reconcile.recheck,['x']);
});

test('X-01 X-02 仅编号、漏项、重复、擅自跳过都不能通过', t => {
  const { options }=setup(t);
  saveDesignRef({designRef:'D',criteria:['A','B','C'].map(id=>({id}))},options);
  const checks=[{id:'A',verdict:'pass',evidence:['self']}];
  const verify=()=>verifyReviewChecks({designRef:'D',checks,localEvidence:[{id:'self',verified:true}]},options).data;
  assert.deepEqual(verify().unresolved,['A','B','C']);
  checks.push({id:'B',verdict:'not_applicable',reason:'skip'},{id:'B',verdict:'fail'});
  assert.equal(verify().overall,'fail');
  checks.pop();
  assert.equal(verify().verdicts.B,'insufficient');
  assert.equal(verifyReviewChecks({},options).data.overall,'insufficient');
});

test('文件回执必须匹配判据、轮次、当前文件摘要与测试结果', t => {
  const { workspace, options }=setup(t);
  const ref='test.json',targetRef='target.txt';
  const designRef='D',reviewCycleId='V';
  saveDesignRef({designRef,criteria:[{id:'A',targetRef},{id:'B',allowSkip:true}]},options);
  const record={schema:'agy.check.v1',kind:'test_receipt',id:'E',criterionId:'A',designRef,
    reviewCycleId,criteriaVersion:'v1',outcome:'pass',exitCode:0,observedAt:new Date().toISOString(),
    targetRef,targetDigest:hash('v1')};
  fs.writeFileSync(path.join(workspace,targetRef),'v1');
  function verify(patch={}) {
    const text=JSON.stringify({...record,...patch});
    fs.writeFileSync(path.join(workspace,ref),text);
    return verifyReviewChecks({designRef,reviewCycleId,workspace,
      localEvidence:[{id:'E',kind:'test_receipt',ref,digest:hash(text)}],
      checks:[{id:'A',verdict:'pass',evidence:['E']},{id:'B',verdict:'not_applicable',reason:'无此组件'}]},options).data;
  }
  assert.equal(verify().overall,'pass');
  for(const patch of [{exitCode:1},{criterionId:'B'},{reviewCycleId:'other'},{observedAt:'bad'}])
    assert.equal(verify(patch).overall,'insufficient');
  fs.writeFileSync(path.join(workspace,targetRef),'v2');
  assert.equal(verify().overall,'insufficient');
});


test('快照不在静止库旁创建文件，活动 WAL 能读到已提交的新值',t=>{
  const {task,workspace,options}=setup(t);
  startTask(task,options);
  const entries=fs.readdirSync(workspace);
  assert.equal(showSnapshot(task,options).data.tasks[0].title,task.title);
  assert.deepEqual(fs.readdirSync(workspace),entries);
  withWorkDb(options,db=>{
    db.prepare("UPDATE tasks SET title=?").run('最新值');
    assert.equal(showSnapshot(task,options).data.tasks[0].title,'最新值');
  });
});

test('真实本地检查能生成关联回执，测试期间更改目标就不发通过回执', async t => {
  const { workspace, options } = setup(t);
  const params = { workspace, targetRef:'input.txt', id:'case1', criterionId:'C',
    designRef:'design', reviewCycleId:'cycle' };
  const file = path.join(workspace,params.targetRef);
  fs.writeFileSync(file,'hello');
  saveDesignRef({ ...params, criteria:[{id:'C',targetRef:params.targetRef}] },options);
  const run = await runRecordedCheck(params, () => fs.readFileSync(file,'utf8') === 'hello' ? 0 : 1);
  fs.writeFileSync(path.join(workspace,'receipt.json'),run.text);
  const result = verifyReviewChecks({ ...params, localEvidence:[{...run.evidence,ref:'receipt.json'}],
    checks:[{id:'C',verdict:'pass',evidence:['case1']}] },options);
  assert.equal(result.data.overall,'pass');
  const fail = await runRecordedCheck(params, () => 1);
  assert.equal(fail.outcome,'fail');
  await assert.rejects(runRecordedCheck(params, () => { fs.writeFileSync(file,'changed'); return 0; }),/变化/);
});

test('CLI task preview 与实际安装参数一致，不能激活暂停任务',t=>{
  const { task,options,workspace }=setup(t);
  startTask({...task,state:'paused'},options);
  const cli=path.resolve(import.meta.dirname,'../scripts/agy-work.mjs');
  const out=execFileSync(process.execPath,[cli,'task','preview','--db',options.dbPath,'--stdin'],
    {input:JSON.stringify({taskId:task.taskId,workspace}),encoding:'utf8'});
  const r=JSON.parse(out);
  assert.equal(r.data.preview,true);
  assert.equal(r.data.focus,null);
  assert.equal(inspectTask(task,options).data.task.state,'paused');
});

// ======================== Stage 2 (A/C 真实来源与续作完善) 新增测试 ========================

function createFakeBridgeDb(dbPath, jobs = []) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE jobs (
      job_id TEXT PRIMARY KEY,
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      bridge_thread_id TEXT,
      turn_id TEXT,
      state TEXT NOT NULL,
      code TEXT,
      requested_model TEXT,
      requested_effort TEXT,
      server_model TEXT,
      server_effort TEXT,
      evidence_source TEXT,
      rerouted_to TEXT,
      model_verified INTEGER NOT NULL DEFAULT 0,
      result_stored INTEGER NOT NULL DEFAULT 0,
      result_sha256 TEXT,
      result_total_chars INTEGER,
      started_at INTEGER,
      completed_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO jobs (
      job_id, account_hash, workspace_key, request_id, bridge_thread_id, turn_id,
      state, code, requested_model, requested_effort, server_model, server_effort,
      evidence_source, rerouted_to, model_verified, result_stored, result_sha256,
      result_total_chars, started_at, completed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const j of jobs) {
    stmt.run(
      j.jobId, j.accountHash, j.workspaceKey, j.requestId || 'req-1',
      j.threadId || 'thr-1', j.turnId || 'trn-1', j.state, j.code || 'OK',
      j.requestedModel || 'gpt-6.3-astra', j.requestedEffort || 'high',
      j.serverModel || 'gpt-6.3-astra', j.serverEffort || 'high',
      'serverReported', null, 1, j.resultStored ? 1 : 0, j.resultSha256 || null,
      j.resultTotalChars ?? null, Date.now(), Date.now(), Date.now()
    );
  }
  db.close();
}

function createFakeRelayJob(jobsDir, relayDir, jobId, units) {
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(relayDir, { recursive: true });
  const metaPath = path.join(jobsDir, `${jobId}.json`);
  const meta = {
    schema: 'agy.desktop.job.v2',
    job_id: jobId,
    mode: 'auto',
    status: 'awaiting_user',
    relay_dir: relayDir,
    relay_cleaned: false,
    units,
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  return metaPath;
}

test('Stage2 peekDesktopRelayJob 连续调用两次严格只读，零改动元数据与产物', t => {
  const { workspace } = setup(t);
  const jobsDir = path.join(workspace, 'relay-jobs');
  const relayDir = path.join(workspace, 'relay-dir');
  fs.mkdirSync(path.join(relayDir, 'out'), { recursive: true });
  const outFile = path.join(relayDir, 'out', 'u1.md');
  fs.writeFileSync(outFile, '# draft\n', 'utf8');
  const metaPath = createFakeRelayJob(jobsDir, relayDir, 'desk-1', [
    { unit_id: 'u1', attempt: 1, format: 'md', status: 'awaiting_user' },
    { unit_id: 'u2', attempt: 1, format: 'md', status: 'awaiting_user' },
  ]);
  const beforeMeta = fs.readFileSync(metaPath, 'utf8');
  const beforeMetaHash = hash(beforeMeta);
  const beforeOutHash = hash(fs.readFileSync(outFile));

  const p1 = peekDesktopRelayJob('desk-1', jobsDir);
  const p2 = peekDesktopRelayJob('desk-1', jobsDir);
  assert.equal(p1.readOnly, true);
  assert.equal(p1.observingUnits, 1);
  assert.equal(p1.awaitingUnits, 1);
  assert.equal(p2.status, 'observing');
  assert.equal(hash(fs.readFileSync(metaPath)), beforeMetaHash);
  assert.equal(hash(fs.readFileSync(outFile)), beforeOutHash);
});

test('Stage2 readCodexBridgeReceipt 只读/缺库不建/跨账号隔离/显式取回回执', t => {
  const { workspace, task, options } = setup(t);
  const wsKey = workspaceKeyFor(workspace);
  const absentDb = path.join(workspace, 'no-bridge', 'bridge.sqlite');
  assert.equal(readCodexBridgeReceipt({ bridgeDbPath: absentDb, jobId: 'J1' }).status, 'absent');
  assert.equal(fs.existsSync(absentDb), false);

  const bridgeDb = path.join(workspace, 'bridge.sqlite');
  const digest = hash('real-codex-answer');
  createFakeBridgeDb(bridgeDb, [
    { jobId: 'job_ok', accountHash: 'acct-A', workspaceKey: wsKey, state: 'completed', resultStored: true, resultSha256: digest, resultTotalChars: 42 },
  ]);

  // 跨账号拒绝泄露
  const crossAcct = readCodexBridgeReceipt({ bridgeDbPath: bridgeDb, jobId: 'job_ok', accountHash: 'acct-B', workspaceKey: wsKey });
  assert.equal(crossAcct.status, 'account_mismatch');
  assert.equal(crossAcct.receipt.state, 'uncertain');
  assert.equal(crossAcct.receipt.reason, 'ACCOUNT_MISMATCH');

  // 同账号 completed 绝不自动标 retrieved
  const okRead = readCodexBridgeReceipt({ bridgeDbPath: bridgeDb, jobId: 'job_ok', accountHash: 'acct-A', workspaceKey: wsKey });
  assert.equal(okRead.status, 'observed');
  assert.equal(okRead.receipt.state, 'completed');

  // 无效摘要被拒
  assert.equal(buildCodexRetrievedReceipt({ jobId: 'job_ok', resultSha256: 'bad' }).code, 'INVALID_DIGEST');

  // 显式取回后写入 task update（不含正文）
  startTask({ ...task, jobRefs: [{ backend: 'codex', jobId: 'job_ok', state: 'running', accountHash: 'acct-A' }] }, options);
  const ret = buildCodexRetrievedReceipt({ jobId: 'job_ok', resultSha256: digest, resultTotalChars: 42, accountHash: 'acct-A' });
  assert.equal(ret.ok, true);
  updateTask({ ...task, jobRefs: [ret.data] }, options);
  const stored = inspectTask(task, options).data.task.jobRefs[0];
  assert.equal(stored.state, 'retrieved');
  assert.equal(stored.payload.resultDigest, digest);
  assert.equal(stored.payload.accountHash, 'acct-A');
  assert.equal(stored.payload.text, undefined);
});

test('Stage2 pauseAndBranchTask 原子切换/幂等/异内容冲突/跨项目隔离', t => {
  const { workspace, options } = setup(t);
  const studyWs = path.join(workspace, 'study');
  const pcWs = path.join(workspace, 'pc');
  fs.mkdirSync(studyWs); fs.mkdirSync(pcWs);
  startTask({ taskId: 'P1', workspace: studyWs, title: '第三天讲义', sessionKey: 'S1' }, options);

  const req = {
    operationId: 'pb-op-1',
    parentTaskId: 'P1',
    childTaskId: 'C1',
    childWorkspace: pcWs,
    childTitle: '排查热点',
    parentCursor: { day: 3, problem: '9b', step: '分情况' },
    parentEvidence: [{ ref: 'day3.txt', digest: hash('v1') }],
    sessionKey: 'S1',
  };
  const r1 = pauseAndBranchTask(req, options);
  assert.equal(r1.ok, true);
  assert.equal(r1.data.parent.state, 'paused');
  assert.equal(r1.data.task.state, 'active');
  assert.equal(r1.data.crossProject, true);
  assert.deepEqual(r1.data.task.evidence, []); // 不泄露父任务私有文件

  // 相同 operationId 同内容幂等
  const rIdem = pauseAndBranchTask(req, options);
  assert.equal(rIdem.ok, true);
  assert.equal(rIdem.data.deduplicated, true);

  // 相同 operationId 异内容报冲突
  const rConflict = pauseAndBranchTask({ ...req, childTitle: '恶意覆盖' }, options);
  assert.equal(rConflict.ok, false);
  assert.equal(rConflict.code, 'OPERATION_CONFLICT');

  // 单会话仅一个焦点（指向 C1）
  withReadOnlyWorkDb(options.dbPath, db => {
    const focuses = db.prepare('SELECT * FROM session_focus WHERE session_key = ?').all('S1');
    assert.equal(focuses.length, 1);
    assert.equal(focuses[0].task_id, 'C1');
  });
});

test('Stage2 blocked 任务必须显式确认方可解锁', t => {
  const { task, options } = setup(t);
  startTask({ ...task, state: 'blocked', sessionKey: 'S-blk' }, options);
  const res = resumeTask({ ...task, sessionKey: 'S-blk' }, options);
  assert.equal(res.data.task.state, 'blocked');
  assert.equal(res.data.requiresExplicitUnblock, true);
  assert.equal(res.data.focus, null);

  const denied = updateTask({ ...task, state: 'active' }, options);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'BLOCKED_REQUIRES_EXPLICIT_CONFIRM');
  assert.equal(inspectTask(task, options).data.task.state, 'blocked');

  const unlocked = updateTask({ ...task, state: 'active', unblockConfirmed: true }, options);
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.data.task.state, 'active');
});

test('Stage2 联测链路①：9b暂停→跨项目排故→两次模拟压缩→原稿变化→结束阻断', t => {
  const { workspace, options } = setup(t);
  const studyWs = path.join(workspace, 'study-d3');
  const pcWs = path.join(workspace, 'pc-debug');
  fs.mkdirSync(studyWs); fs.mkdirSync(pcWs);
  const lessonFile = path.join(studyWs, 'day3-q9.md');
  fs.writeFileSync(lessonFile, '原版 9b 题干', 'utf8');

  startTask({
    taskId: 'study-9b', workspace: studyWs, title: '第三天第9题', sessionKey: 'sess-1',
    constraints: ['不改旧版'], evidence: [{ ref: 'day3-q9.md', digest: hash('原版 9b 题干') }],
  }, options);
  pauseAndBranchTask({
    operationId: 'chain1-pb', parentTaskId: 'study-9b', childTaskId: 'pc-temp',
    childWorkspace: pcWs, childTitle: '排查卡顿',
    parentCursor: { day: 3, problem: '9', subPart: '9b', step: '讨论边界' },
    sessionKey: 'sess-1',
  }, options);

  // 第一次模拟压缩：仅凭短交接恢复
  const h1 = buildShortHandoff({ taskId: 'study-9b', workspace: studyWs }, options).data;
  assert.equal(h1.cursor.subPart, '9b');
  assert.ok(h1.constraints.includes('不改旧版'));
  assert.equal(typeof h1.recordedAt, 'number');

  // 第二次模拟压缩 + 磁盘原稿在后台被改动
  fs.writeFileSync(lessonFile, '改版后变成第10题', 'utf8');
  const h2 = buildShortHandoff({ taskId: 'study-9b', workspace: studyWs }, options).data;
  assert.equal(h2.needsReview, true);

  // 结束跨项目插曲，父任务必须被标为 blocked 并报 recheck
  const fin = finishTask({
    taskId: 'pc-temp', workspace: studyWs, sessionKey: 'sess-1',
    conclusion: '已定位驱动冲突（短结论）',
  }, options);
  assert.equal(fin.ok, true);
  assert.equal(fin.data.parent.state, 'blocked');
  assert.deepEqual(fin.data.reconcile.recheck, ['day3-q9.md']);
});

test('Stage2 snapshot 聚合 Bridge + Relay + 损坏外部源单区降级（刷新2次零写入）', t => {
  const { workspace, options } = setup(t);
  const wsKey = workspaceKeyFor(workspace);
  const bridgeDb = path.join(workspace, 'bridge.sqlite');
  const relayJobsDir = path.join(workspace, 'relay-jobs');
  const relayDir = path.join(workspace, 'relay-dir');
  createFakeBridgeDb(bridgeDb, [
    { jobId: 'J-codex', accountHash: 'acct-1', workspaceKey: wsKey, state: 'completed', resultStored: true },
  ]);
  const metaPath = createFakeRelayJob(relayJobsDir, relayDir, 'J-desk', [
    { unit_id: 'u1', attempt: 1, format: 'md', status: 'awaiting_user' },
  ]);
  startTask({
    taskId: 'T-agg', workspace, title: '联合快照任务',
    jobRefs: [
      { backend: 'codex', jobId: 'J-codex', state: 'running', accountHash: 'acct-1' },
      { backend: 'desktop', jobId: 'J-desk', state: 'queued' },
    ],
  }, options);

  const metaBefore = hash(fs.readFileSync(metaPath));
  const workBefore = inspectTask({ taskId: 'T-agg' }, options);
  for (let i = 0; i < 2; i++) {
    const snap = showSnapshot({ workspace, accountHash: 'acct-1' }, { ...options, bridgeDbPath: bridgeDb, relayJobsDir });
    assert.equal(snap.ok, true);
    assert.equal(snap.data.sources.find(s => s.name === 'codex-bridge').status, 'local');
    assert.equal(snap.data.sources.find(s => s.name === 'desktop-relay').status, 'local');
    assert.match(snap.data.summary, /完成待取回/);
  }
  assert.equal(hash(fs.readFileSync(metaPath)), metaBefore);
  assert.deepEqual(inspectTask({ taskId: 'T-agg' }, options), workBefore);

  // 损坏外部 Bridge 文件 → 单区 degraded，不影响 work 与 desktop 快照
  const badBridge = path.join(workspace, 'bad-bridge.sqlite');
  fs.writeFileSync(badBridge, 'not-a-sqlite-db', 'utf8');
  const deg = showSnapshot({ workspace }, { ...options, bridgeDbPath: badBridge, relayJobsDir });
  assert.equal(deg.ok, true);
  assert.equal(deg.data.sources.find(s => s.name === 'codex-bridge').status, 'degraded');
  assert.equal(deg.data.sources.find(s => s.name === 'desktop-relay').status, 'local');
});

test('Stage2 recordLocalTestReceipt 端到端生成回执并通过 verifyReviewChecks', async t => {
  const { workspace, options } = setup(t);
  const targetRef = 'mod.mjs';
  fs.writeFileSync(path.join(workspace, targetRef), 'export const ok = true;\n', 'utf8');
  saveDesignRef({ designRef: 'D-s2', criteria: [{ id: 'C1', targetRef }] }, options);
  const rec = await recordLocalTestReceipt({
    workspace, targetRef, designRef: 'D-s2', criterionId: 'C1', reviewCycleId: 'rc-1', id: 'ev-1',
  }, () => 0);
  const ver = verifyReviewChecks({
    workspace, designRef: 'D-s2', reviewCycleId: 'rc-1',
    localEvidence: [rec.evidence],
    checks: [rec.check],
  }, options);
  assert.equal(ver.data.overall, 'pass');
});

test('Stage2 trace R1-27 缺日志下界报告与 R1-28 QC 错配禁用提速宣称', () => {
  const rep = replayTurnEvents({
    turns: [{ backend: 'codex', threadId: 't1', turnId: 'u1', purpose: 'production' }],
    events: [{ eventType: 'generation', backend: 'codex', jobId: 'j-no-id' }],
    missingLogs: ['worker-2.log'],
  });
  assert.equal(rep.data.generationsLowerBound, 1);
  assert.equal(rep.data.hasMissingLogs, true);
  assert.equal(rep.data.billingClaimForbidden, true);
  assert.deepEqual(rep.data.missingLogs, ['worker-2.log']);

  const met = computeMetrics({ jobs: [{ state: 'completed' }], qc: { mismatch: 2 } });
  assert.equal(met.code, 'QC_MISMATCH');
  assert.equal(met.data.speedupClaim, false);
  assert.equal(met.data.quotaSavingsPercent, null);
});
