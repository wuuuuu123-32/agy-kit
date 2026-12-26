import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {prepareDesktopRelayJob} from '../gemlatch-web/desktop-relay.mjs';
import {load,locations,scan} from '../gemlatch-web/relay-scan.mjs';
import {journal} from '../gemlatch-web/relay-journal.mjs';
import {continueOnce,decide} from '../gemlatch-web/relay-policy.mjs';

const script=fileURLToPath(new URL('../gemlatch-web/relay-watch.mjs',import.meta.url));
function fixture(t,count=2){
  const dir=fs.mkdtempSync(join(os.tmpdir(),'relay-kit-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const [jobs,root,work]=['jobs','agy-desktop-test01','work'].map(p=>join(dir,p));
  for(const d of [jobs,root,work])fs.mkdirSync(d);
  const units=Array.from({length:count},(_,i)=>({unit_id:'u'+i,prompt:'offline fixture '+i,out_file:i+'.md',min_chars:10}));
  const spec=join(dir,'spec.json');
  fs.writeFileSync(spec,JSON.stringify({units}));
  const make=()=>prepareDesktopRelayJob({units,desktopRoot:root,workdir:work,jobsDir:jobs,keepRelay:true});
  return {dir,jobs,root,work,make,spec};
}
function write(loc,i,{text='# Synthetic\n\nAn offline fixture',bad=false}={}){
  const {m}=load(loc),u=m.units[i];
  const d=join(loc.dir,'units',u.unit_id);
  const token=fs.readFileSync(join(d,'request.txt'),'utf8').match(/"token"\s*:\s*"([^"]+)"/)[1];
  const out=join(d,'output');
  fs.writeFileSync(join(out,u.artifact),text);
  fs.writeFileSync(join(out,'DONE.json'),JSON.stringify({schema:'agy.desktop.done.v2',job_id:m.job_id,
    unit_id:u.unit_id,attempt:1,token:bad?'invalid':token,status:'ok',artifact:u.artifact}));
}
function cli(...args){
  const r=spawnSync(process.execPath,[script,...args],{encoding:'utf8',timeout:12000,windowsHide:true});
  assert.equal(r.status,0,r.stderr+r.stdout);
  return JSON.parse(r.stdout);
}
test('detached worker outlives launcher, deduplicates start and validates without promoting',async t=>{
  const {jobs,root,work,spec}=fixture(t,1);
  const start=cli('submit',spec,jobs,root,work);
  assert.ok(start.trigger);
  const loc=locations(start.job,jobs,root);
  const call=cmd=>cli(cmd,start.job,jobs,root);
  try{
    const meta=fs.readFileSync(loc.meta);
    assert.equal(start.state,'await_trigger');
    assert.equal(call('start').reused,true);
    assert.ok(call('sent').beat);
    write(loc,0);
    let s;
    for(let i=0;i<24;i++){
      await wait(500);s=call('status');if(s.state==='format_ready')break;
    }
    assert.equal(s.state,'format_ready');
    assert.equal(s.formatOk,1);assert.equal(s.monitor,'offline');
    assert.equal(s.contentVerified,false);
    assert.deepEqual(fs.readdirSync(work),[]);
    assert.deepEqual(fs.readFileSync(loc.meta),meta);
    assert.equal(call('events')[0].kind,'format_ready');
    assert.ok(Buffer.byteLength(JSON.stringify(s))<1024);
    const before=fs.readFileSync(loc.db);
    for(let i=0;i<3;i++)call('status');
    assert.deepEqual(fs.readFileSync(loc.db),before);
  }finally{
    if(call('status').monitor==='live')call('stop');
  }
});
test('real v2 receipts: only the last missing, wrong token, late mutation, truncated output',t=>{
  const {make,jobs,root}=fixture(t);
  const loc=locations(make().job_id,jobs,root);
  const state={round:load(loc).round};
  function poll(ms){const r=scan(loc,state,ms);state.marks=r.marks;return r;}
  write(loc,0);
  assert.ok(poll(1).writing);
  assert.ok(poll(3001).onlyLast);
  write(loc,1,{bad:true});
  poll(4000);assert.equal(poll(8000).failed,1);
  write(loc,1,{text:'x'});poll(9000);assert.equal(poll(13000).failed,1);
  write(loc,1);poll(14000);assert.equal(poll(18000).ok,2);
  write(loc,0,{text:'y'});assert.equal(poll(19000).ok,1);
  assert.throws(()=>locations('../outside',jobs,root));
  assert.throws(()=>locations(loc.id,root,root));
  assert.throws(()=>scan(loc,{round:'old'}));
});
test('journal refuses concurrent owner, stale revisions and duplicate resume after crash',t=>{
  const {dir}=fixture(t);let ms=1000;
  const open=()=>journal(join(dir,'j.db'),'one',{clock:()=>ms});
  const j=open();try {
  const a=j.claim('r',2,'a');
  assert.equal(j.claim('r',2,'b'),null);
  j.signal('sent','r');
  assert.equal(j.sample('a',a.rev,{}),null);
  ms+=61000;
  const b=j.claim('r',2,'b');
  assert.equal(j.release('a'),null);
  assert.equal(j.sample('a',b.rev,{}),null);
  j.signal('ended','r');ms+=31000;
  const s=j.sample('b',j.read().rev,{valid:true,ok:1,files:1,receipts:1,onlyLast:true,failed:0,writing:false});
  assert.equal(s.state,'check_stall');
  const ticket=j.reserve('b',s);assert.ok(ticket);
  assert.ok(j.current('b',ticket));
  assert.equal(j.reserve('b',s),null);
  ms+=61000;
  const k=open();
  try{
    const recovered=k.claim('r',2,'c');
    assert.equal(decide(recovered,ms),'send_unknown');
    assert.equal(k.reserve('c',recovered),null);
    assert.equal(j.finish('b',ticket,'accepted'),null);
    k.signal('stop','r');
    assert.equal(k.claim('r',2),null);
  }finally{k.close();}
  }finally{j.close();}
});
test('one synthetic continuation with two confirmations, no delivery on drift or doubt',async()=>{
  for(const scenario of ['ok','quiet','unknown','drift','busy','no_probe','stopped','exception']){
    let ms=310000,sends=0,probes=0,outcome;
    const s={total:12,ok:11,valid:true,onlyLast:true,job:'job',round:'r',binding:'b',sentAt:1,
      progress:2000,allowProbe:scenario!=='no_probe'};
    const run=()=>continueOnce({read:()=>s,now:()=>ms,delay:async n=>{ms+=n;},
      probe:async()=>({at:ms,job:'job',round:'r',binding:'b',messageDigest:scenario==='drift'?String(++probes):'d',
        auto:true,focusAllowed:true,unlocked:true,userIdle:true,sameAccount:true,sameWindow:true,sameConversation:true,
        explicitDisconnect:true,draftEmpty:true,noNewMessages:true,notGenerating:scenario!=='busy',
        remainingConfirmed:true,quietOff:scenario!=='quiet',observerHealthy:true}),
      reserve:()=>{s.intent='reserved';return 'ticket';},recheck:()=>scenario!=='stopped',
      deliver:async msg=>{sends++;assert.equal(msg,'继续');if(scenario==='exception')throw Error('offline');return scenario!=='unknown';},
      finish:(_,status)=>{outcome=status;}});
    if(scenario==='exception')await assert.rejects(run);else await run();
    await run();
    assert.equal(sends,['ok','unknown','exception'].includes(scenario)?1:0);
    if(scenario==='ok')assert.equal(outcome,'accepted');
    if(['unknown','exception'].includes(scenario))assert.equal(outcome,'unknown');
  }
});
test('actual 11-unit timing, event and files-only paths; late end cannot trigger early',()=>{
  const s={total:12,ok:11,onlyLast:true,valid:true,progress:850000,sentAt:1,endAt:881000};
  assert.equal(decide(s,910999),'watch');assert.equal(decide(s,911000),'check_stall');
  delete s.endAt;
  assert.equal(decide(s,1089999),'watch');assert.equal(decide(s,1090000),'check_stall');
  assert.equal(decide({...s,writing:true},1090000),'partial_file');
  assert.equal(decide({...s,ok:12},1090000),'format_ready');
  assert.equal(decide({...s,stop:true},1090000),'stopped');
  assert.equal(decide({...s,progress:0,sentAt:0},999999),'await_trigger');
});
import {compile,usage} from '../gemlatch-web/relay-brief.mjs';
test('compile 4x3 offline, reject duplicate outputs, traversal and 13th item',()=>{
  const templates={lesson:{instruction:'teach'},practice:{instruction:'exercise'},answers:{instruction:'solution'}};
  const groups=Array.from({length:4},(_,i)=>({id:'d'+i,goal:'test',inputs:['x.md'],
    items:Object.keys(templates).map(type=>({type,out:i+'/'+type+'.md'}))}));
  const plan={templates,groups};
  assert.equal(compile(plan).units.length,12);
  assert.throws(()=>compile({...plan,groups:[...groups,{id:'d9',goal:'x',items:[{type:'lesson',out:'z.md'}]}]}));
  groups[0].items[0].out='0/practice.md';assert.throws(()=>compile(plan));
  groups[0].items[0].out='../abc.md';assert.throws(()=>compile(plan));
});
test('offline usage separates checkpoints, missing counters and duplicate rows',async t=>{
  const {dir}=fixture(t),file=join(dir,'sample.jsonl');
  const row={type:'PLANNER_RESPONSE',step_index:1,input_tokens:30001,cache_read_tokens:0,output_tokens:15};
  const checkpoint={type:'CHECKPOINT',step_index:2,input_tokens:20,output_tokens:2};
  const save=rows=>fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n'));
  save([row,checkpoint]);
  const r=await usage(file);
  assert.equal(r.input,30021);assert.equal(r.missing,1);assert.equal(r.checkpoints,1);
  assert.equal((await usage(file,1,1)).complete,true);
  save([row,row]);await assert.rejects(usage(file));
});
test('partial file stalls, bad receipt and removed file never authorize sending',t=>{
  const {make,jobs,root}=fixture(t,1);
  const loc=locations(make().job_id,jobs,root),s={round:load(loc).round};
  const target=join(loc.dir,'units','u0','output','result.md');
  fs.writeFileSync(target,'writing');
  s.marks=scan(loc,s,1).marks;
  assert.equal(scan(loc,s,240001).failed,1);
  fs.unlinkSync(target);
  assert.equal(scan(loc,s,240002).failed,1);
  fs.linkSync(loc.meta,target);
  assert.throws(()=>scan(loc,s,240003));
});
