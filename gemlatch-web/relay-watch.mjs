// Node 24+. Explicit shadow monitor. Does not activate an app or send anything.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {journal,summary} from './relay-journal.mjs';
import {locations,load,scan,scanAsync} from './relay-scan.mjs';
import {prepareDesktopRelayJob} from './desktop-relay.mjs';
import {DatabaseSync} from 'node:sqlite';
import {evaluateShadowContinue,readTrustedPreferences} from './relay-ui.mjs';
const self=fileURLToPath(import.meta.url);
const WAKE_JUMP_MS = 30000;

function logWorkerEvent(dbPath, owner, kind, procBorn, reason, lastScanAt) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { timeout: 1500 });
    db.exec('CREATE TABLE IF NOT EXISTS worker_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, kind TEXT, owner TEXT, pid INTEGER, ppid INTEGER, proc_born INTEGER, exit_reason TEXT, last_scan_at INTEGER);');
    db.prepare('INSERT INTO worker_log (at, kind, owner, pid, ppid, proc_born, exit_reason, last_scan_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(Date.now(), kind, owner || null, process.pid, process.ppid || null, procBorn || null, reason || null, lastScanAt ?? null);
  } catch {} finally {
    try { db?.close(); } catch {}
  }
}

function readStatus(loc) {
  if(!fs.existsSync(loc.db))return null;
  const j=journal(loc.db,loc.id,{readOnly:true});
  try{return j.read();}finally{j.close();}
}

async function run(loc,owner) {
  const {m,round}=load(loc);
  const j=journal(loc.db,loc.id);
  let watcher,wake,claimed=false;
  const procBorn=Date.now();
  const deadline=procBorn+4*3600000;
  let lastTickAt=procBorn;
  let lastScanAt=null;
  let exitReason='loop_exit';
  try {
    let s=j.claim(round,m.units.length,owner);
    if(!s){exitReason='claim_refused';logWorkerEvent(loc.db,owner,'exit',procBorn,exitReason,lastScanAt);return;}
    claimed=true;
    logWorkerEvent(loc.db,owner,'start',procBorn,null,null);
    try{
      watcher=fs.watch(loc.dir,{recursive:true},()=>wake?.());
      watcher.on('error',()=>wake?.());
    }catch{} // Polling also works without fs.watch.
    while(Date.now()<deadline){
      const nowTick=Date.now();
      const wokeFromSleep=(nowTick-lastTickAt)>WAKE_JUMP_MS;
      lastTickAt=nowTick;
      const before=j.read();
      if(!before||before.owner!==owner||before.stop){
        exitReason=before?.stop?'stopped':'lease_lost';
        return;
      }
      // 休眠唤醒：先强制全量补扫盘面，再重置停滞计时基线
      if(wokeFromSleep){
        j.markWakeRescan(owner, nowTick);
      }
      const latestBefore=wokeFromSleep ? j.read() : before;
      if(!latestBefore||latestBefore.owner!==owner||latestBefore.stop){
        exitReason=latestBefore?.stop?'stopped':'lease_lost';
        return;
      }
      lastScanAt=Date.now();
      const sample=await scanAsync(loc,latestBefore,lastScanAt,{forceHash:wokeFromSleep});
      s=j.sample(owner,latestBefore.rev,sample);
      if(!s){
        const latest=j.read();
        if(latest?.owner===owner&&latest.rev!==latestBefore.rev)continue;
        exitReason='lease_lost';
        return;
      }
      if(!s.owner){exitReason=s.state||'terminal';return;}
      const ms=sample.writing?1000:5000;
      await new Promise(resolve=>{
        const timer=setTimeout(resolve,ms);
        wake=()=>{clearTimeout(timer);resolve();};
      });
      wake=null;
      await wait(150);
    }
    exitReason='deadline_expired';
    j.release(owner);
  }catch(e){
    exitReason=/^[a-z_]{3,40}$/.test(e?.message||'')?e.message:'observer_error';
    if(claimed)j.release(owner,'observer_error');
  }finally{
    watcher?.close();
    j.close();
    if(claimed)logWorkerEvent(loc.db,owner,'exit',procBorn,exitReason,lastScanAt);
  }
}

async function start(loc,jobs){
  const {round}=load(loc);
  let prev=readStatus(loc);
  if(prev?.round && prev.round!==round)throw Error('round_changed');
  if(prev?.stop)throw Error('stopped');
  if(prev?.state==='format_ready'){
    const check=scan(loc,prev);
    if(check.ok!==prev.total || check.changed)throw Error('artifacts_changed');
    return {...summary(prev),reused:true};
  }
  const owner=randomUUID();
  if(!prev||summary(prev).monitor!=='live'){
    const c=spawn(process.execPath,['--disable-warning=ExperimentalWarning',self,'worker',loc.id,jobs,loc.root,owner],
      {windowsHide:true,detached:true,stdio:'ignore'});
    let failed=false;
    c.once('error',()=>{failed=true;});
    c.unref();
    await wait(70);
    if(failed)throw Error('spawn_failed');
  }
  for(let i=0;i<60;i++){
    let s;
    try{s=readStatus(loc);}catch(e){if(e.code!=='ERR_SQLITE_ERROR')throw e;}
    if(s?.round===round&&s.state!=='starting'&&(summary(s).monitor==='live'||s.state==='format_ready'))
      return {...summary(s),reused:s.owner!==owner};
    if(s?.state==='observer_error'&&s.rev!==prev?.rev)break;
    await wait(100);
  }
  throw Error('not_ready');
}

// 仅重启失联/离线且未终态、未停止的观察者，绝不发送任何 UI 命令、绝不清除未决 intent。
export async function recoverStaleWatchers(jobsDir, root) {
  const absJobs = path.resolve(jobsDir);
  const absRoot = path.resolve(root);
  const results = [];
  if (!fs.existsSync(absJobs)) return {ok: true, checked: 0, restarted: 0, results};
  for (const name of fs.readdirSync(absJobs)) {
    if (!/^dr_\d{8}_\d{6}_[0-9a-f]{6}\.json$/.test(name)) continue;
    const jobId = name.slice(0, -5);
    let loc;
    try { loc = locations(jobId, absJobs, absRoot); } catch { continue; }
    let meta;
    try { meta = load(loc).m; } catch { continue; }
    if (meta.status === 'verified' || meta.relay_cleaned) continue;
    const prev = readStatus(loc);
    if (prev?.stop || prev?.state === 'format_ready' || prev?.state === 'invalid') continue;
    if (prev && summary(prev).monitor === 'live') {
      results.push({job: jobId, action: 'alive', monitor: 'live'});
      continue;
    }
    try {
      const restarted = await start(loc, absJobs);
      results.push({job: jobId, action: 'restarted', monitor: restarted.monitor, state: restarted.state});
    } catch (e) {
      results.push({job: jobId, action: 'failed', reason: e.message});
    }
  }
  return {
    ok: results.every((r) => r.action !== 'failed'),
    checked: results.length,
    restarted: results.filter((r) => r.action === 'restarted').length,
    uiCommandsSent: 0,
    results,
  };
}

export async function main([cmd,id,jobs,root,arg,...extra]){
  if(extra.length)throw Error('bad_args');
  if(cmd==='recover-watchers'){
    if(!id||!jobs||!path.isAbsolute(id)||!path.isAbsolute(jobs))throw Error('absolute_paths_required');
    return recoverStaleWatchers(id,jobs);
  }
  if(cmd==='submit'){
    // submit SPEC JOBS ROOT WORKDIR. Spec is local, trusted input. No UI or clipboard.
    if(![id,jobs,root,arg].every(v=>v&&path.isAbsolute(v)))throw Error('absolute_paths_required');
    const spec=JSON.parse(fs.readFileSync(id,'utf8').replace(/^\uFEFF/,''));
    if(!Array.isArray(spec.units)||!spec.units.length)throw Error('empty_units');
    const res=prepareDesktopRelayJob({units:spec.units,jobsDir:jobs,desktopRoot:root,workdir:arg,keepRelay:true});
    const loc=locations(res.job_id,jobs,root);
    try{
      const status=await start(loc,jobs);
      return {...status,reusedJob:!!res.reused,...(!res.reused&&status.state==='await_trigger'?{trigger:res.trigger_text}:{})};
    }catch{return {job:loc.id,state:'check_monitor',ok:false,neverRedispatch:true};}
  }
  const loc=locations(id,jobs,root);
  if(cmd==='worker'){
    if(!/^[a-f0-9-]{36}$/.test(arg||''))throw Error('bad_owner');
    return run(loc,arg);
  }
  if(cmd==='outbox-ack'){
    if(!arg||!fs.existsSync(loc.db))throw Error('unknown_monitor');
    const j=journal(loc.db,id,{readOnly:false});
    try{return {ok:j.ackOutbox(arg),dedupeKey:arg};}finally{j.close();}
  }
  if(cmd==='sent'||cmd==='ended'){
    if(!fs.existsSync(loc.db))throw Error('unknown_monitor');
    const j=journal(loc.db,id,{readOnly:false});
    try{
      const round=load(loc).round;
      const opts=cmd==='ended'
        ?(arg?{binding:String(arg),scoped:true}:{scoped:false})
        :(arg?{binding:String(arg),scoped:true}:{});
      const s=j.signal(cmd,round,opts);
      if(!s)throw Error('signal_rejected');
      return summary(s);
    }finally{j.close();}
  }
  if(arg!==undefined)throw Error('extra_arg');
  if(cmd==='start')return start(loc,jobs);
  if(cmd==='check-continue'){
    if(!fs.existsSync(loc.db))throw Error('unknown_monitor');
    const j=journal(loc.db,id,{readOnly:true});
    try{
      const snap=j.read();
      const prefs=readTrustedPreferences({workDbPath:process.env.AGY_WORK_DB||''});
      // 默认只判不发（影子模式），不触碰窗口、不修改 intent。
      return await evaluateShadowContinue({journal:j,trustedHost:{prefs,binding:snap?.binding||null}});
    }finally{j.close();}
  }
  if(!['status','events','outbox','stop'].includes(cmd)||!fs.existsSync(loc.db))throw Error('unknown_monitor');
  const j=journal(loc.db,id,{readOnly:['status','events','outbox'].includes(cmd)});
  try{
    if(cmd==='events')return j.events();
    if(cmd==='outbox')return j.outbox({onlyPending:true});
    if(cmd==='status')return summary(j.read());
    const round=j.read().round;
    const s=j.signal(cmd,round);
    if(!s)throw Error('signal_rejected');
    return summary(s);
  }finally{j.close();}
}
if(path.resolve(process.argv[1]||'')===self) {
  try{
    const r=await main(process.argv.slice(2));
    if(r)console.log(JSON.stringify(r));
    if(r?.ok===false)process.exitCode=2;
  }catch(e){
    const reason=/^[a-z_]{3,35}$/.test(e.message)?e.message:'observer_command_failed';
    console.log(JSON.stringify({ok:false,reason}));process.exitCode=2;
  }
}
