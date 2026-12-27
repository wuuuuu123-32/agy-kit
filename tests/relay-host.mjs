import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {scope,serve,status,control,collect,waitResult,plan} from '../gemlatch-web/relay-host.mjs';
import {locations} from '../gemlatch-web/relay-scan.mjs';
import {prepareDesktopRelayJob} from '../gemlatch-web/desktop-relay.mjs';
const script=fileURLToPath(new URL('../gemlatch-web/relay-host.mjs',import.meta.url));
const account='c'.repeat(64), binding='d'.repeat(64);
const spec={units:[{unit_id:'u1',out_file:'out.md',prompt:'offline fixture',min_chars:10}]};

function env(t){
  const dir=fs.mkdtempSync(join(tmpdir(),'host-check-'));
  const args=['jobs','agy-desktop-temp','work'].map(n=>join(dir,n));
  for(const p of args)fs.mkdirSync(p);
  const sc=scope(...args,account);
  const file=join(dir,'spec.json');fs.writeFileSync(file,JSON.stringify(spec));
  const options={cwd:dir,windowsHide:true,env:{...process.env,AGY_ACCOUNT_HASH:account}};
  const children=new Set();
  const launch=(cmd,...rest)=>{
    const c=spawn(process.execPath,[script,cmd,...args,...rest],options);
    children.add(c);c.on('exit',()=>children.delete(c));return c;
  };
  const cli=(cmd,...rest)=>{
    const r=spawnSync(process.execPath,[script,cmd,...args,...rest],{...options,timeout:20000,encoding:'utf8'});
    assert.ok(Buffer.byteLength(r.stdout)<1024,r.stdout);
    assert.equal(r.status,0,r.stderr+r.stdout);return JSON.parse(r.stdout);
  };
  const start=async()=>{
    const c=launch('serve');
    const line=await once(c.stdout,'data',{signal:AbortSignal.timeout(7000)});
    assert.equal(JSON.parse(String(line[0])).state,'host_ready');return c;
  };
  const output=(id,body='# Offline test\n\nSynthetic fixture only.')=>{
    const u=join(sc.root,'relay-'+id,'units','u1');
    const token=fs.readFileSync(join(u,'request.txt'),'utf8').match(/"token"\s*:\s*"([^"]+)"/)[1];
    fs.writeFileSync(join(u,'output','result.md'),body);
    fs.writeFileSync(join(u,'output','DONE.json'),JSON.stringify({schema:'agy.desktop.done.v2',job_id:id,unit_id:'u1',attempt:1,token,status:'ok',artifact:'result.md'}));
  };
  t.after(async()=>{
    for(const c of children){const exited=once(c,'exit');c.kill();await exited;}
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  });
  return {dir,args,sc,file,launch,cli,start,output};
}

test('separate host: plan exits, confirmation persists, only a final receipt, explicit collect',async t=>{
  const {start,cli,sc,file,output,launch}=env(t);
  await start();
  const p=cli('plan',file);
  assert.ok(p.trigger&&p.managed);
  const id=p.job;
  const dup=cli('plan',file);
  assert.ok(dup.reused&&!dup.trigger&&dup.job===id);
  const watcher=launch('follow',id,binding,'18000');
  let lines='';
  watcher.stdout.on('data',b=>lines+=b);
  const done=once(watcher,'close');
  await wait(1800);
  const s=status(sc,id);assert.ok(s.sent&&s.bound&&s.managed);
  assert.throws(()=>control(sc,id,'ended','e'.repeat(64)));
  cli('ended',id,binding);
  output(id);
  assert.equal((await done)[0],0,lines);
  assert.equal(JSON.parse(lines).state,'format_ready');
  const {guardedAwait}=await import('../gemlatch-web/relay-await-guard.mjs');
  const recovered=await guardedAwait(sc,id,2000);
  assert.equal(recovered.state,'format_ready');
  assert.equal(recovered.neverRedispatch,true);
  assert.equal(status(sc,id).host,'live');
  assert.ok(!fs.existsSync(join(sc.work,'out.md')));
  const meta=locations(id,sc.jobs,sc.root).meta;
  const raw=fs.readFileSync(meta);
  for(let i=0;i<20;i++)assert.equal(status(sc,id).formatOk,1);
  assert.deepEqual(fs.readFileSync(meta),raw);
  const c=cli('collect',id);
  assert.equal(c.verified,1);assert.equal(c.contentVerified,false);
  assert.equal(status(sc,id).state,'collected');
  assert.ok(fs.readFileSync(join(sc.work,'out.md'),'utf8').includes('Synthetic'));
});

test('no host, no package; bad account and crossed roots fail closed',async t=>{
  const {sc,args}=env(t);
  await assert.rejects(plan(sc,spec),/host_not_started/);
  assert.deepEqual(fs.readdirSync(sc.root),[]);
  assert.throws(()=>scope(...args,'default'));
  assert.throws(()=>scope(sc.jobs,sc.root,sc.root,account));
});
test('independent host reclaim after crash, no historical sweep and no duplicate send',async t=>{
  const {start,sc,cli,file,output}=env(t);
  const old=prepareDesktopRelayJob({desktopRoot:sc.root,workdir:sc.work,jobsDir:sc.jobs,accountHash:account,
    units:[{unit_id:'old',prompt:'unregistered',out_file:'old.md'}]});
  const host=await start();
  const p=cli('plan',file);
  const id=p.job;
  cli('sent',id,binding);
  const exited=once(host,'exit');host.kill();await exited;
  const loc=locations(id,sc.jobs,sc.root);
  // Simulate elapsed leases, without changing the OS clock.
  const db=new DatabaseSync(sc.file);
  db.exec('UPDATE host SET beat=beat-65000');db.close();
  const j=new DatabaseSync(loc.db);
  j.exec("UPDATE state SET body=json_set(body,'$.beat',json_extract(body,'$.beat')-65000)");
  j.close();
  assert.equal(status(sc,id).monitor,'stale');
  output(id);
  await start();
  const r=await waitResult(sc,id,16000);
  assert.equal(r.state,'format_ready');
  assert.ok(r.sent&&r.bound&&!r.intent);
  assert.ok(!fs.existsSync(locations(old.job_id,sc.jobs,sc.root).db));
  output(id,'# Changed after receipt');
  await assert.rejects(collect(sc,id),/changed_after_ready/);
  assert.deepEqual(fs.readdirSync(sc.work),[]);
});
test('exclusive host, rejected duplicate sent, wait timeout does not send, stop wins',async t=>{
  const {start,sc,cli,file,args}=env(t);
  await start();
  await assert.rejects(serve(sc),/host_busy/);
  const p=cli('plan',file);
  assert.throws(()=>status(scope(...args,'a'.repeat(64)),p.job));
  cli('sent',p.job,'');
  assert.throws(()=>control(sc,p.job,'sent'));
  assert.throws(()=>control(sc,p.job,'ended',binding));
  assert.equal((await waitResult(sc,p.job,120)).state,'wait_timeout');
  cli('stop',p.job);
  await wait(1500);
  assert.equal(status(sc,p.job).state,'stopped');
  assert.ok(!status(sc,p.job).intent);
});


import {analyze} from '../gemlatch-web/relay-cost.mjs';
test('per-unit counters, scoped budget, unknowns and omitted transcript text',async t=>{
  const {dir}=env(t),file=join(dir,'mock.jsonl');
  const row={type:'PLANNER_RESPONSE',step_index:3,input_tokens:400,output_tokens:50,cache_read_tokens:800,
    tool_calls:[{name:'schedule'},{name:'call_mcp_tool',args:{ServerName:'desktop-control',ToolName:'screen_shot',note:'do-not-return'}}]};
  const write=rows=>fs.writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\n'));
  write([row,{...row,step_index:4}]);
  const r=await analyze(file,3,4,2,[[3,3],[4,4]]);
  assert.equal(r.total.schedules,2);assert.equal(r.total.screenshots,2);
  assert.equal(r.perUnit.input,400);assert.equal(r.phase[1].output,50);
  assert.ok(!JSON.stringify(r).includes('do-not-return'));
  await assert.rejects(analyze(file,3,4,2,[[3,3],[3,4]]));
  write([row,row]);await assert.rejects(analyze(file,3,4,2));
  write([{...row,input_tokens:undefined}]);assert.equal((await analyze(file,3,4,2)).perUnit.input,null);
});
