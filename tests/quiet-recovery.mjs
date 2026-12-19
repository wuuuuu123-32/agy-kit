import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const base=path.resolve(process.argv[2]||'.');
const plugin=path.join(base,'plugins','mailbox-notify','scripts');
const {inbox}=await import(pathToFileURL(path.join(plugin,'digest.mjs')));
const {runCli}=await import(pathToFileURL(path.join(base,process.argv[2]?'skills/gemlatch-web/scripts':'gemlatch-web','gemlatch-cli.mjs')));
const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'quiet-')));
const write=(p,x)=>fs.writeFileSync(p,JSON.stringify(x));
const box=inbox(tmp);
try{
  const cfg={smartDigest:true,focusUntil:'2026-12-20T04:00:00+08:00'};
  const now=Date.parse(cfg.focusUntil),sent=[];
  const send=n=>sent.push(n);
  assert(box.add('a',1));assert(!box.add('a',1));
  box.add('b',1);box.add('b',2);box.read('a');
  for(const option of [{draft:true},{stopped:true},{smartDigest:false}])
    assert.equal(await box.flush({...cfg,...option},send,now),0);
  assert.equal(await box.flush(cfg,send,now-1),0);
  await Promise.all([box.flush(cfg,send,now),box.flush(cfg,send,now)]);
  assert.deepEqual(sent,[2]);
  box.add('c',1);
  await assert.rejects(box.flush(cfg,()=>{throw Error('unknown');},now));
  assert.equal(await box.flush(cfg,send,now),0);
  assert.equal(box.counts().find(x=>x.state==='review').n,1);
  const conf=path.join(tmp,'options.json');
  write(conf,{smartDigest:true,focusUntil:'2090-01-01T00:00:00Z',notifyOn:'all',draft:true});
  const env={...process.env,PLUGIN_DATA:tmp,AGY_MAILBOX_NOTIFY_CONFIG:conf,AGY_NOTIFY_DRYRUN:'1'};
  const hook=(event,extra={})=>execFileSync(process.execPath,[path.join(plugin,'hook.mjs')],{env,windowsHide:true,
    input:JSON.stringify({hookEventName:event,conversationId:'fixture',lastUserInput:'fixture',...extra}),encoding:'utf8'});
  hook('PreInvocation');hook('Stop');
  assert(!box.counts().some(x=>x.state==='pending'));
  write(conf,{smartDigest:true,notifyOn:'all',focusUntil:'2090-01-01T00:00:00Z',digestMs:1000});
  hook('PreInvocation');hook('Stop');hook('Stop');
  assert.equal(box.counts().find(x=>x.state==='pending').n,1);
  hook('PreInvocation');hook('Stop',{terminationReason:'ERROR'});
  const log=path.join(tmp,'notify.log');
  for(let i=0;i<40&&!fs.existsSync(log);i++)await new Promise(done=>setTimeout(done,100));
  assert.match(fs.readFileSync(log,'utf8'),/DRYRUN.*出错/);
  hook('Stop',{terminationReason:'USER_CANCELED'});
  assert(!box.counts().some(x=>x.state==='pending'));
  const root=path.join(tmp,'agy-desktop-test'),id='gl_20261220_040000_aa0001',dir=path.join(root,id);
  process.env.AGY_DESKTOP_ROOT=root;
  const out=path.join(dir,'output','result.md'),done=path.join(dir,'DONE.json');
  fs.mkdirSync(path.dirname(out),{recursive:true});
  const meta={job_id:id,backend:'desktop',handoff_dir:dir,out_file:out,created_at:new Date().toISOString(),
    receipt_hash:createHash('sha256').update('demo').digest('hex')};
  const set=status=>write(path.join(tmp,id+'.json'),{...meta,status});
  const recover=ms=>runCli(['recover',id,'--jobs-dir',tmp,'--wait-ms',String(ms)]);
  set('queued');
  assert.equal((await recover(10)).ok,false);
  setTimeout(()=>{fs.writeFileSync(out,'通过');write(done,{job_id:id,output:'result.md',token:'demo',status:'ok'});},20);
  assert.equal((await recover(1500)).content,'通过');
  for(const s of ['send_unknown','dispatching','prepared','draft','stopped']){
    set(s);assert.equal((await recover(0)).ok,false);
  }
  set('submitted');
  for(const f of ['STOP','EXIT.json','RESTART.json']){
    const p=path.join(root,f);write(p,{});assert.equal((await recover(0)).ok,false);fs.unlinkSync(p);
  }
  assert.deepEqual(fs.readdirSync(root),[id]);
  await new Promise(done=>setTimeout(done,800));
}finally{box.close();fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}
