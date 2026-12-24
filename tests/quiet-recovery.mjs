import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
const base=path.resolve(process.argv[2]||'.');
const plugin=path.join(base,'plugins','mailbox-notify','scripts');
const {inbox}=await import(pathToFileURL(path.join(plugin,'digest.mjs')));
const {formatDigestMail}=await import(pathToFileURL(path.join(plugin,'worker.mjs')));
const {runCli}=await import(pathToFileURL(path.join(base,process.argv[2]?'skills/gemlatch-web/scripts':'gemlatch-web','gemlatch-cli.mjs')));
const decodeMimeSubject=s=>String(s).replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g,(_,b)=>Buffer.from(b,'base64').toString('utf8'));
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

  // 1) 旧版 digest.sqlite（无 title 列）平滑迁移测试
  const legacyDir=path.join(tmp,'legacy-db');
  fs.mkdirSync(legacyDir,{recursive:true});
  const legacyRaw=new DatabaseSync(path.join(legacyDir,'digest.sqlite'));
  legacyRaw.exec("CREATE TABLE events(id TEXT PRIMARY KEY, conv TEXT, stamp INTEGER, state TEXT)");
  legacyRaw.prepare("INSERT INTO events VALUES('old1','c1',10,'pending')").run();
  legacyRaw.close();
  const legacyBox=inbox(legacyDir);
  try{
    assert(legacyBox.add('conv2',20,'新任务标题'));
    let gotN=0,gotTitles=null;
    await legacyBox.flush({smartDigest:true,focusUntil:'2020-01-01T00:00:00Z'},(n,titles)=>{gotN=n;gotTitles=titles;},Date.parse('2026-12-24T00:00:00Z'));
    assert.equal(gotN,2);
    assert.deepEqual(gotTitles,['','新任务标题']);
  }finally{legacyBox.close();}

  // 2) formatDigestMail 单任务、多任务、空标题兜底测试
  const m1=formatDigestMail({mailTag:'[agy-notify]',link:'https://antigravity.google.com'},1,['修复邮件清理']);
  assert.equal(m1.subject,'[agy-notify] 完成汇总 · 1 · 修复邮件清理');
  assert.match(m1.text,/共 1 项任务完成：[\s\S]*1\. 修复邮件清理/);
  const m2=formatDigestMail({mailTag:'[agy-notify]'},2,['任务甲','任务乙']);
  assert.equal(m2.subject,'[agy-notify] 完成汇总 · 2 · 任务甲、任务乙');
  assert.match(m2.text,/1\. 任务甲[\s\S]*2\. 任务乙/);
  const m3=formatDigestMail({mailTag:'[agy-notify]'},2,['','   ']);
  assert(m3.subject.startsWith('[agy-notify] 完成汇总 · 2 · 未命名对话'));
  assert.match(m3.text,/1\. 未命名对话[\s\S]*2\. 未命名对话/);

  // 3) worker.mjs flush 端到端 mock 上游测试（默认 cleanupOld=true + 任务名贯通）
  const mockUpstream=path.join(tmp,'mock-upstream');
  const mockState=path.join(tmp,'e2e-state');
  const mockLog=path.join(tmp,'mock-calls.jsonl');
  const mockConf=path.join(tmp,'e2e-conf.json');
  fs.mkdirSync(mockUpstream,{recursive:true});
  fs.mkdirSync(mockState,{recursive:true});
  fs.writeFileSync(path.join(mockUpstream,'index.js'),`
import fs from 'node:fs';
const LOG=${JSON.stringify(mockLog)};
export async function dropOldMails(cfg){
  fs.appendFileSync(LOG,JSON.stringify({op:'dropOldMails',mailTag:cfg.mailTag,cleanupOld:cfg.cleanupOld})+'\\n');
  return 3;
}
export async function sendMail(mailCfg,subject,text){
  fs.appendFileSync(LOG,JSON.stringify({op:'sendMail',subject,text})+'\\n');
}
`,'utf8');
  const e2eEnv={...process.env,PLUGIN_DATA:mockState,AGY_MAILBOX_NOTIFY_DIR:mockUpstream,AGY_MAILBOX_NOTIFY_CONFIG:mockConf};
  delete e2eEnv.AGY_NOTIFY_DRYRUN;
  const e2eHook=(event,convId,userText)=>execFileSync(process.execPath,[path.join(plugin,'hook.mjs')],{env:e2eEnv,windowsHide:true,
    input:JSON.stringify({hookEventName:event,conversationId:convId,lastUserInput:userText}),encoding:'utf8'});
  const e2eFlush=()=>execFileSync(process.execPath,[path.join(plugin,'worker.mjs'),'flush'],{env:e2eEnv,windowsHide:true,encoding:'utf8'});
  const readCalls=()=>fs.existsSync(mockLog)?fs.readFileSync(mockLog,'utf8').trim().split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l)):[];

  write(mockConf,{smartDigest:true,notifyOn:'all',debounceMs:0,digestMs:1000,focusUntil:'2090-01-01T00:00:00Z',mail:{host:'127.0.0.1',user:'u',pass:'p',to:'t'}});
  e2eHook('PreInvocation','e2e-1','完成概率论复习提纲');
  e2eHook('Stop','e2e-1','完成概率论复习提纲');
  e2eHook('PreInvocation','e2e-2','检查邮件自动清理');
  e2eHook('Stop','e2e-2','检查邮件自动清理');
  await new Promise(done=>setTimeout(done,1400));
  assert.equal(readCalls().length,0);

  write(mockConf,{smartDigest:true,notifyOn:'all',debounceMs:0,digestMs:1000,focusUntil:'2020-01-01T00:00:00Z',mail:{host:'127.0.0.1',user:'u',pass:'p',to:'t'}});
  e2eFlush();
  let calls=readCalls();
  assert.equal(calls.filter(c=>c.op==='dropOldMails').length,1);
  assert.equal(calls.filter(c=>c.op==='sendMail').length,1);
  const dropCall=calls.find(c=>c.op==='dropOldMails');
  assert.equal(dropCall.mailTag,'[agy-notify]');
  assert.equal(dropCall.cleanupOld,true);
  const sendCall=calls.find(c=>c.op==='sendMail');
  assert(sendCall.subject.startsWith('[agy-notify] '));
  const decodedSubj=decodeMimeSubject(sendCall.subject);
  assert(decodedSubj.includes('完成概率论复习提纲')&&decodedSubj.includes('检查邮件自动清理'),decodedSubj);
  assert(sendCall.text.includes('完成概率论复习提纲')&&sendCall.text.includes('检查邮件自动清理'),sendCall.text);

  // 4) 显式 cleanupOld: false 尊重测试
  write(mockConf,{smartDigest:true,cleanupOld:false,notifyOn:'all',debounceMs:0,digestMs:1000,focusUntil:'2090-01-01T00:00:00Z',mail:{host:'127.0.0.1',user:'u',pass:'p',to:'t'}});
  e2eHook('PreInvocation','e2e-3','禁用清理验证任务');
  e2eHook('Stop','e2e-3','禁用清理验证任务');
  await new Promise(done=>setTimeout(done,1400));
  write(mockConf,{smartDigest:true,cleanupOld:false,notifyOn:'all',debounceMs:0,digestMs:1000,focusUntil:'2020-01-01T00:00:00Z',mail:{host:'127.0.0.1',user:'u',pass:'p',to:'t'}});
  e2eFlush();
  calls=readCalls();
  assert.equal(calls.filter(c=>c.op==='dropOldMails').length,1);
  assert.equal(calls.filter(c=>c.op==='sendMail').length,2);
  assert(decodeMimeSubject(calls.filter(c=>c.op==='sendMail')[1].subject).includes('禁用清理验证任务'));

  await new Promise(done=>setTimeout(done,800));
}finally{box.close();fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5});}
