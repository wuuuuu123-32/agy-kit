import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {classify,acceptedUnits} from '../gemlatch-web/relay-delivery.mjs';
import {waitResult} from '../gemlatch-web/relay-host.mjs';
import {guardedAwait,supervise} from '../gemlatch-web/relay-await-guard.mjs';

const cli='scripts/bench/agy-delivery.mjs',hook='plugins/token-guard/scripts/hook.mjs';
const turn=(step_index,input_tokens,tool_calls=[])=>({step_index,input_tokens,tool_calls,content:'TEST_PRIVATE',
  model:'mock',type:'PLANNER_RESPONSE',cache_read_tokens:0,output_tokens:1});
const user=step_index=>({step_index,type:'USER_INPUT'});
const lines=rows=>rows.map(x=>JSON.stringify(x)+'\n').join('');
function fixture(t){
  const home=fs.mkdtempSync(join(tmpdir(),'p0 测试 ')),id=randomUUID(),child=randomUUID();
  const base=join(home,'.gemini','antigravity');
  const log=id=>join(base,'brain',id,'.system_generated','logs','transcript_full.jsonl');
  for(const k of [id,child])fs.mkdirSync(join(log(k),'..'),{recursive:true});
  const db=new DatabaseSync(join(base,'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?)').run(child,id);db.close();
  const run=(args,input,code=0)=>{
    const r=spawnSync(process.execPath,args,{encoding:'utf8',input:JSON.stringify(input),windowsHide:true,
      env:{...process.env,AGY_WORK_HOME:home,AGY_DELIVERY_AUTO:'1',HOME:home,USERPROFILE:home}});
    assert.equal(r.status,code,r.stdout+r.stderr);
    assert.ok(!r.stdout.includes('TEST_PRIVATE')&&!r.stdout.includes(home)&&!r.stdout.includes(id));
    return JSON.parse(r.stdout);
  };
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  return {home,id,child,log,run};
}
test('四栏、子会话索引、缺失、拒绝重叠区间和未知件数',t=>{
  const {id,child,log,run,home}=fixture(t);
  const rows=[user(1),turn(2,80,[{name:'invoke_subagent'}]),
    {type:'GENERIC',step_index:3,content:'Created the following subagent: '+JSON.stringify({conversationId:child})},
    {...turn(4,20),type:'CHECKPOINT'},turn(5,20),turn(6,50),user(7),turn(8,999)];
  fs.writeFileSync(log(id),lines(rows));
  const args=[cli,'--session',id,'--from','1','--to','5'];
  assert.equal(run(args).incomplete,true);
  fs.writeFileSync(log(child),lines([turn(1,30)]));
  const r=run(args);
  assert.deepEqual([r.main.input,r.compact.input,r.child.input,r.tail.input,r.total.input],[100,20,30,50,200]);
  assert.equal(r.incomplete,false);assert.equal(r.observedPerUnit,null);
  const seg=join(home,'segments.json');
  fs.writeFileSync(seg,JSON.stringify([{id,first:1,last:5},{id,first:1,last:5}]));
  assert.equal(run([cli,'--segments',seg],undefined,2).ok,false);
  fs.writeFileSync(log(child),lines([turn(1,30,[{name:'invoke_subagent'}])]));
  assert.equal(run(args).coverage.nested,1);
  fs.writeFileSync(log(child),lines([turn(1,undefined)]));
  assert.equal(run(args).incomplete,true);
});
test('纯命令 Stop 不续轮、主会话标记、半行增量、尾段与重建',t=>{
  const {home,id,log,run}=fixture(t);
  const file=log(id);
  fs.writeFileSync(file,lines([user(1),turn(2,10,[{name:'run_command'}]),turn(3,20)]));
  const stop={conversationId:id,transcriptPath:file.replace('_full',''),workspacePaths:[home],hookEventName:'Stop'};
  assert.deepEqual(run([hook],{...stop,rootConversationId:randomUUID()}),{});
  assert.equal(run([cli],undefined,1).reason,'no_delivery_marker');
  for(let i=0;i<2;i++)assert.deepEqual(run([hook],stop),{});
  assert.equal(run([cli,'--settle']).settled,1);
  assert.equal(run([cli,'--settle']).settled,0);
  const args=[cli,'--workspace',home,'--short'];
  const late=lines([turn(4,15,[{name:'manage_task'}]),user(5)]);
  fs.appendFileSync(file,late.slice(0,12));
  const partial=run(args);assert.equal(partial.coverage.partial,true);
  assert.equal(partial.total.input,30);
  fs.appendFileSync(file,late.slice(12));
  const after=run(args);assert.equal(after.input.tail,15);
  assert.equal(after.total.input,45);assert.equal(after.incomplete,true);
  fs.writeFileSync(file,lines([user(1),turn(2,1)]));
  assert.equal(run(args).total.input,1);
  for(const f of fs.readdirSync(join(home,'delivery')))
    assert.equal(fs.readFileSync(join(home,'delivery',f)).includes('TEST_PRIVATE'),false);
});
test('用户步号重复或回退隔离，历史段需明示',t=>{
  const {id,log,run}=fixture(t);
  fs.writeFileSync(log(id),lines([user(1),turn(2,100),user(1),turn(2,9),user(3)]));
  const args=[cli,'--session',id];
  assert.equal(run(args).total.input,9);
  const range=[...args,'--from','1','--to','2'];
  assert.equal(run(range,undefined,2).ok,false);
  const prior=run([...range,'--epoch','0']);
  assert.equal(prior.total.input,100);assert.equal(prior.incomplete,true);
});
test('同单状态查询候选严格排除混合、不同任务、切换与完成',()=>{
  const base=[{k:'main',step:1,started:[2],model:'a'},{k:'running',task:2,step:3},{k:'main',step:4,query:2,model:'a'}];
  assert.equal(classify(base).get(4),'candidate');
  for(const extra of [{k:'user'},{k:'mixed'},{k:'running',task:2},{k:'compact'}])
    assert.notEqual(classify([base[0],extra,...base.slice(1)]).get(4),'candidate');
  assert.equal(classify([...base.slice(0,2),{...base[2],query:7}]).get(4),'otherRunning');
  assert.equal(classify([base[0],{...base[1],k:'finished'},base[2]]).get(4),'finished');
  assert.equal(classify([...base.slice(0,2),{...base[2],model:'b'}]).get(4),'mixed');
});
test('原单提醒回放，只统计同一命令且标签不进总账',t=>{
  const {id,log,run}=fixture(t);
  const m={step_index:3,type:'SYSTEM_MESSAGE',content:'[Message] sender='+id+'/task-3 priority=HIGH background command still running'};
  fs.writeFileSync(log(id),lines([user(1),turn(2,10,[{name:'run_command'}]),m,
    turn(4,40,[{name:'manage_task',args:{Action:'status',TaskId:id+'/task-3'}}]),turn(5,1)]));
  const r=run([cli,'--session',id]);
  assert.equal(r.notices.candidate.input,40);assert.equal(r.total.input,51);
});
test('自动边界越过进度播报，排除独立守护退出回调',t=>{
  const {id,log,run}=fixture(t);
  const daemon={name:'run_command',args:{IsDaemon:true}};
  const m={step_index:8,type:'SYSTEM_MESSAGE',content:'[Message] sender='+id+'/task-3 priority=HIGH Task 3 finished'};
  fs.writeFileSync(log(id),lines([user(1),turn(2,11,[daemon]),turn(4,12),turn(5,13,[{name:'run_command'}]),turn(7,14),m,turn(9,32)]));
  const r=run([cli,'--session',id]);
  assert.equal(r.ranges[0].last,7);assert.equal(r.main.input,50);assert.equal(r.tail.input,32);
  assert.equal(r.notices.daemonExit.input,32);assert.equal(r.total.input,82);
});
test('验收件必须明确内容通过且版本吻合',t=>{
  const {home}=fixture(t),file=join(home,'x.md');
  fs.writeFileSync(file,'ok');
  const item={id:'u',format_ok:true,retrieved:true,doc_path:'x.md',final_digest:createHash('sha256').update('ok').digest('hex')};
  const m={schema:'agy.qa.manifest.v1',items:[item]};
  assert.equal(acceptedUnits(m,home),0);item.content_verified=true;
  assert.equal(acceptedUnits(m,home),1);
  fs.writeFileSync(file,'changed');assert.equal(acceptedUnits(m,home),0);
  item.doc_path='../bad';assert.throws(()=>acceptedUnits(m,home));
});
test('模拟时钟验证静默、终态、宿主掉线、用户取消、结果晚到',async()=>{
  let now=1000,reads=0;
  const run=(state,managed=true,ms=1800000)=>waitResult({},'same',ms,{now:()=>now,sleep:async n=>{now+=n;},
    read:()=>{reads++;return {state:typeof state==='function'?state():state,managed,phase:'observing'};}});
  assert.equal((await run(()=>now>=301000?'format_ready':'writing')).state,'format_ready');
  assert.equal(now,301000);assert.ok(reads>100);
  for(const state of ['send_unknown','needs_review','observer_error','stopped','partial_file']){
    assert.equal((await run(state)).state,state);assert.equal(now,301000);
  }
  assert.equal((await run('writing',false)).reason,'monitor_lost');assert.equal(now,376000);
  assert.equal((await run('writing',true,2000)).state,'wait_timeout');
  assert.equal((await run('format_ready')).state,'format_ready');
});
test('外层看护在观察卡死、被杀和取消时有界退出',async()=>{
  for(const reason of ['observer_timeout','observer_lost','wait_cancelled']){
    const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
    const ac=new AbortController();
    const wait=supervise(c,'same',{stopMs:reason==='observer_timeout'?150:4000,cleanupMs:2000,signal:ac.signal});
    if(reason==='observer_lost')c.kill();
    if(reason==='wait_cancelled')ac.abort();
    const r=await wait;
    assert.equal(r.reason,reason);assert.equal(r.neverRedispatch,true);assert.equal(r.ok,false);
  }
});
test('真实只读子进程固定入口、拒绝未经验证的工作区和单号',async()=>{
  const id='dr_20261226_194019_451c46';
  const r=await guardedAwait({account:'bad'},id,100);
  assert.equal(r.reason,'account_hash_required');assert.equal(r.neverRedispatch,true);
  await assert.rejects(guardedAwait({},'../bad',100));
});
