import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {continuity} from '../scripts/work/continuity.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-cont-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const workspace=path.join(root,'course'),dbPath=path.join(root,'test.sqlite');
  fs.mkdirSync(workspace);
  const file=path.join(workspace,'a.md');
  fs.writeFileSync(file,'first');
  const run=(a,x={})=>continuity(a,{workspace,...x},{dbPath,env:{},configPath:path.join(root,'absent')});
  const seed={operationId:'s1',title:'学习',goal:'第一章',step:'完成初稿',files:['a.md'],constraints:['保留原件']};
  return {run,seed,workspace,root,file,dbPath};
}
test('跨天续作、文件变化、范围与幂等',t=>{
  const {run,seed,file,root}=fixture(t);
  assert.equal(run('pickup').code,'NO_HISTORY');
  const first=run('checkpoint',seed);
  assert.equal(first.ok,true,first.code);
  const taskId=first.data.taskId;
  assert.equal(run('checkpoint',seed).data.replayed,true);
  assert.equal(run('checkpoint',{...seed,goal:'其他'}).code,'OPERATION_CONFLICT');
  assert.equal(run('pickup',{taskId,workspace:root}).code,'TASK_NOT_FOUND');
  assert.equal(run('pickup').data.state,'UNCHANGED');
  fs.writeFileSync(file,'changed');
  assert.equal(run('pickup').data.files.changed,1);
  fs.unlinkSync(file);
  assert.equal(run('pickup').data.files.missing,1);
  assert.equal(run('checkpoint',{...seed,operationId:'s2',taskId,expectedRevision:1}).code,'UNOBSERVED_FILE');
  assert.equal(run('pickup').data.revision,1);
});
test('并发领取、拒绝覆盖、释放',t=>{
  const {run,seed}=fixture(t);
  const taskId=run('checkpoint',seed).data.taskId;
  const p={taskId,owner:'a',operationId:'lock',expectedRevision:1};
  assert.equal(run('claim',p).data.revision,2);
  assert.equal(run('checkpoint',{...p,operationId:'s3'}).code,'REVISION_CONFLICT');
  assert.equal(run('checkpoint',{...p,operationId:'s4',owner:'b',expectedRevision:2}).code,'OTHER_WRITER');
  assert.equal(run('release',{...p,operationId:'free',expectedRevision:2}).data.revision,3);
});
test('多任务选择、按需展开、在途只查和空证据',t=>{
  const {run,seed}=fixture(t);
  const constraints=Array(10).fill('证据'.repeat(35));
  const {taskId}=run('checkpoint',{...seed,constraints}).data;
  assert.equal(run('pickup').data.more,true);
  assert.ok(Buffer.byteLength(JSON.stringify(run('pickup')))<1536);
  assert.equal(run('expand',{taskId,expectedRevision:1,section:'constraints'}).data.more,true);
  run('checkpoint',{...seed,title:'其他',operationId:'s2',files:[]});
  assert.equal(run('pickup').code,'NEEDS_SELECTION');
  assert.equal(run('pickup',{title:'其他'}).data.state,'INCOMPLETE');
  run('checkpoint',{taskId,expectedRevision:1,operationId:'s3',jobs:[{backend:'local',jobId:'one',state:'running'}]});
  assert.equal(run('pickup',{taskId}).data.state,'CHECK_JOB');
});
test('Stop 不存正文、不续轮、仅记录主会话交付位置',t=>{
  const {run,root,workspace,dbPath}=fixture(t);
  const transcriptPath=path.join(root,'t.jsonl'),conversationId=randomUUID();
  fs.writeFileSync(transcriptPath,[{type:'PLANNER_RESPONSE',step_index:3,tool_calls:[{name:'edit_file'}]},
    {type:'PLANNER_RESPONSE',step_index:5,content:'TEST_SECRET_MARKER'}].map(x=>JSON.stringify(x)).join('\n'));
  const stop=r=>execFileSync(process.execPath,['plugins/token-guard/scripts/hook.mjs'],{encoding:'utf8',env:{...process.env,AGY_WORK_DB:dbPath,AGY_WORK_HOME:root},input:JSON.stringify({hookEventName:'Stop',transcriptPath,workspacePaths:[workspace],conversationId,rootConversationId:r})});
  assert.equal(stop(randomUUID()).trim(),'{}');
  assert.equal(fs.existsSync(dbPath),false);
  assert.equal(stop(conversationId).trim(),'{}');
  assert.equal(run('pickup').data.lastDelivery.step,5);
  assert.equal(fs.readFileSync(dbPath).includes('TEST_SECRET_MARKER'),false);
});
