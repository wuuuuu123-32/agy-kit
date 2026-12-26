import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { startTask, updateTask, resumeTask, finishTask, branchTask, inspectTask, buildShortHandoff } from '../scripts/work/tasks.mjs';
import { saveDesignRef, verifyReviewChecks } from '../scripts/work/review.mjs';
import { showSnapshot } from '../scripts/work/snapshot.mjs';
import { withReadOnlyWorkDb, withWorkDb } from '../scripts/work/db.mjs';
import { observeFile, runRecordedCheck } from '../scripts/work/evidence.mjs';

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
