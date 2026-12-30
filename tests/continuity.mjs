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
test('长卡只提示实际省略的分类，保持下一步、版本复核和已变化证据',t=>{
  const {run,seed,file}=fixture(t);
  const constraints=Array(10).fill('证据'.repeat(35));
  const {taskId}=run('checkpoint',{...seed,next:'复核脚注',constraints}).data;
  for(const short of [true,false]){
    const result=run('pickup',{taskId,short});
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=1536);
    assert.equal(result.data.next,'复核脚注');
    assert.equal(result.data.step,seed.step);
    assert.equal(result.data.goal,seed.goal);
    assert.equal(result.data.more,true);
    assert.deepEqual(result.data.expand,['constraints']);
    assert.equal(result.data.constraints,undefined);
  }
  const p={taskId,expectedRevision:1};
  const items=[];
  let more=true;
  while(more){
    const page=run('expand',{...p,section:'constraints',offset:items.length}).data;
    assert.ok(page.items.length);
    items.push(...page.items);
    more=page.more;
  }
  assert.deepEqual(items,constraints);
  assert.equal(run('claim',{...p,owner:'a',operationId:'try'}).code,'REVIEW_REQUIRED');
  fs.writeFileSync(file,'changed');
  const changed=run('pickup',{taskId,short:true}).data;
  assert.equal(changed.state,'RECHECK');
  assert.equal(changed.files.changed,1);
  assert.ok(changed.issues?.length||changed.expand.includes('changes'));
  assert.equal(run('claim',{...p,owner:'a',operationId:'recheck',reviewedRevision:1}).code,'REVIEW_REQUIRED');
});

test('多字节长卡优先保留下一步，任务与风险未完整展示时必须可展开',t=>{
  const {run,seed}=fixture(t);
  const word='中'.repeat(160), list=Array(12).fill('文'.repeat(100));
  const jobs=Array.from({length:5},(_,i)=>({backend:'local',jobId:'j'+i,state:'running'}));
  const {taskId}=run('checkpoint',{...seed,goal:word,step:word,next:word,constraints:list,unresolved:list,decisions:list,jobs}).data;
  const card=run('pickup',{taskId,short:true});
  assert.ok(Buffer.byteLength(JSON.stringify(card))<=1536);
  assert.equal(card.data.state,'CHECK_JOB');
  assert.equal(card.data.next,word);
  assert.equal(card.data.more,true);
  assert.deepEqual(card.data.expand,['goal','constraints','decisions','unresolved','jobs']);
  assert.equal(run('expand',{taskId,expectedRevision:0,section:'goal'}).code,'REVISION_CONFLICT');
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
test('C01/C02/C03/C04 续批差异、要求变化、长卡认领冲突与旧单对账',t=>{
  const {run,seed,workspace}=fixture(t);
  const ch2=path.join(workspace,'ch2.md');
  fs.writeFileSync(ch2,'chapter 2');
  const first=run('checkpoint',{
    ...seed,
    constraints:['保留原件','tpl=v1'],
    decisions:['模板沿用已审核版本 tpl=v1','rubric=v1'],
  });
  const taskId=first.data.taskId;
  assert.equal(first.ok,true);
  // C01: 同模板续批，仅替换章节与新增文件，保留原约束
  const c01=run('checkpoint',{
    workspace,taskId,expectedRevision:1,operationId:'c01',
    step:'第二章初稿',files:['ch2.md'],
    constraints:['保留原件','tpl=v1'],
  });
  assert.equal(c01.ok,true);
  assert.equal(c01.data.revision,2);
  const afterC01=run('pickup',{taskId});
  assert.equal(afterC01.data.state,'UNCHANGED');
  assert.deepEqual(afterC01.data.constraints,['保留原件','tpl=v1']);
  // C02: 要求变化（格式/验收/权限）需记录新约束并在修改后触发 RECHECK
  fs.writeFileSync(ch2,'format changed to docx');
  const recheck=run('pickup',{taskId});
  assert.equal(recheck.data.state,'RECHECK');
  assert.equal(recheck.data.files.changed,1);
  // C03: 并发旧版本冲突、重试幂等、保留原约束，以及长卡 claim reviewedRevision 校验
  const retry=run('checkpoint',{
    workspace,taskId,expectedRevision:1,operationId:'c01',
    step:'第二章初稿',files:['ch2.md'],
    constraints:['保留原件','tpl=v1'],
  });
  assert.equal(retry.data.replayed,true);
  assert.equal(run('checkpoint',{workspace,taskId,expectedRevision:1,operationId:'c03-stale',step:'冲突写入'}).code,'REVISION_CONFLICT');
  const longConstraints=Array(10).fill('约束'.repeat(35));
  const c03Long=run('checkpoint',{workspace,taskId,expectedRevision:2,operationId:'c03-long',files:['ch2.md'],constraints:longConstraints});
  assert.equal(c03Long.data.revision,3);
  assert.equal(run('pickup',{taskId}).data.more,true);
  assert.equal(run('claim',{workspace,taskId,expectedRevision:3,owner:'sessA',operationId:'c03-claim-bad',reviewedRevision:2}).code,'REVIEW_REQUIRED');
  const claimed=run('claim',{workspace,taskId,expectedRevision:3,owner:'sessA',operationId:'c03-claim-ok',reviewedRevision:3});
  assert.equal(claimed.ok,true);
  assert.equal(claimed.data.revision,4);
  assert.equal(run('release',{workspace,taskId,expectedRevision:4,owner:'sessA',operationId:'c03-release'}).ok,true);
  // C04: 卡片记录 completed 但外部仍未终审验收，状态保持 CHECK_JOB，须只读对账不重发
  const c04=run('checkpoint',{
    workspace,taskId,expectedRevision:5,operationId:'c04-job',
    jobs:[{backend:'gemlatch',jobId:'dr_20261227_010101_abcdef',state:'completed'}],
  });
  assert.equal(c04.ok,true);
  const picked=run('pickup',{taskId});
  assert.equal(picked.data.state,'CHECK_JOB');
  assert.equal(picked.data.more,true);
  const jobPage=run('expand',{taskId,expectedRevision:6,section:'jobs',offset:0});
  assert.equal(jobPage.ok,true);
  assert.equal(jobPage.data.items[0].recorded,'completed');
  assert.equal(jobPage.data.items[0].live,'unknown');
});
