// Separate long-lived host. No browser, network, UI transport, or model loop.
// One registry per trusted workdir/account/root. Only explicit registrations are eligible.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {locations,load,scanAsync} from './relay-scan.mjs';
import {journal,summary} from './relay-journal.mjs';
import {compile} from './relay-brief.mjs';
import {prepareDesktopRelayJob,collectDesktopRelayJob} from './desktop-relay.mjs';
import {readTrustedPreferences,evaluateShadowContinue} from './relay-ui.mjs';
import {resolveTrustedAccountHash} from './relay-account.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const norm=p=>path.resolve(p).replaceAll('\\','/').toLowerCase();
const ttl=15000;
const check=(ok,code)=>{if(!ok)throw Error(code);};
const dbFile=(file)=>{
  for(const suffix of ['','-journal','-wal','-shm']){
    const s=fs.lstatSync(file+suffix,{throwIfNoEntry:false});
    check(!s||(s.isFile()&&s.nlink===1&&!s.isSymbolicLink()),'unsafe_db');
  }
};
export function scope(jobs,root,work,account){
  const resolvedAccount=account===undefined?resolveTrustedAccountHash().accountHash:account;
  check(/^[a-f0-9]{64}$/i.test(resolvedAccount||''),'account_hash_required');
  const normAccount=resolvedAccount.toLowerCase();
  for(const d of [jobs,root,work]){
    check(path.isAbsolute(d)&&fs.lstatSync(d).isDirectory()&&
      path.relative(fs.realpathSync.native(d),path.resolve(d))==='','unsafe_dir');
  }
  locations('dr_20000101_000000_000000',jobs,root);
  for(const rel of [path.relative(root,work),path.relative(work,root)])
    check(path.isAbsolute(rel)||rel.startsWith('..'+path.sep)||rel==='..','work_overlap');
  const key=hash(JSON.stringify([normAccount,norm(work),norm(root)]));
  const file=path.join(jobs,'relay-host-'+key+'.sqlite');
  dbFile(file);
  return {file,jobs,root,work,account:normAccount,key,workHash:hash(norm(work))};
}
function scopedJob(sc,id,expected){
  const loc=locations(id,sc.jobs,sc.root);
  const {m,round}=load(loc);
  check(m.account_hash===sc.account&&m.workdir_hash===sc.workHash,'scope_mismatch');
  if(expected)check(round===expected,'round_changed');
  return {m,loc,round};
}
function registry(sc,mode='read'){
  dbFile(sc.file);
  check(mode==='init'||fs.existsSync(sc.file),'host_not_started');
  const db=new DatabaseSync(sc.file,{readOnly:mode==='read',timeout:2500});
  if(mode==='init') db.exec(
    'CREATE TABLE IF NOT EXISTS host(id INTEGER PRIMARY KEY,owner TEXT,pid INTEGER,born INTEGER,beat INTEGER);'+
    'CREATE TABLE IF NOT EXISTS jobs(job TEXT PRIMARY KEY,round TEXT,until_ms INTEGER,phase TEXT,owner TEXT,last_ok INTEGER,error TEXT);'+
    'CREATE TABLE IF NOT EXISTS host_events(id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER,kind TEXT,owner TEXT,pid INTEGER,ppid INTEGER,proc_born INTEGER,reason TEXT,last_scan_at INTEGER);'+
    'CREATE TABLE IF NOT EXISTS jobs_history(id INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT,round TEXT,phase TEXT,archived_at INTEGER,reason TEXT);');
  return db;
}
function recordHostEvent(db,kind,owner,procBorn,reason=null,lastScanAt=null){
  try{
    db.prepare('INSERT INTO host_events(at,kind,owner,pid,ppid,proc_born,reason,last_scan_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(Date.now(),kind,owner||null,process.pid,process.ppid||null,procBorn||null,reason||null,lastScanAt??null);
  }catch{}
}
function query(db){return db.prepare('SELECT * FROM host WHERE id=1').get();}
function live(h,t=Date.now()){return !!h?.owner&&t>=h.beat&&t-h.beat<ttl;}
const entry=(db,id)=>db.prepare('SELECT * FROM jobs WHERE job=?').get(id);
const rowActive=r=>r&&['queued','observing','lease_wait'].includes(r.phase);
function briefError(e){
  return ['scope_mismatch','round_changed','relay_invalid','lease_lost','unsafe_db'].includes(e?.message)
    ?e.message:'scan_failed';
}
function instrument(db,owner,id,phase,error=null){
  db.prepare('UPDATE jobs SET phase=?,owner=?,last_ok=?,error=? WHERE job=? AND EXISTS (SELECT 1 FROM host WHERE id=1 AND owner=?)')
    .run(phase,owner,Date.now(),error,id,owner);
}

// Async IO is outside transactions. Host fencing complements the per-job lease.
async function tick(sc,db,h,row){
  const {job:id,round}=row;
  const {loc,m}=scopedJob(sc,id,round);
  if(m.status==='verified'||m.relay_cleaned){instrument(db,h,id,'collected');return;}
  const j=journal(loc.db,id,{namespace:sc.key});
  try{
    let s=j.read();
    if(s?.round&&s.round!==round)throw Error('round_changed');
    if(s?.stop||['format_ready','invalid','send_unknown','resume_unresolved'].includes(s?.state)){
      instrument(db,h,id,s.stop?'stopped':s.state);return;
    }
    if(Date.now()>=row.until_ms){
      j.release(h,'expired');instrument(db,h,id,'expired');return;
    }
    let fresh=false;
    if(s?.owner!==h){
      s=j.claim(round,m.units.length,h);
      if(!s){instrument(db,h,id,'lease_wait');return;}
      fresh=true;
    }
    const now=Date.now();
    const wake=now-s.beat>30000;
    if(wake){s=j.markWakeRescan(h,now);if(!s)return;}
    let sample=await scanAsync(loc,s,now,{forceHash:fresh||wake});
    // Cached metadata alone must not certify completion.
    if(sample.ok===m.units.length)sample=await scanAsync(loc,s,Date.now(),{forceHash:true});
    const cur=query(db);
    if(!live(cur)||cur.owner!==h||!rowActive(entry(db,id)))return;
    const next=j.sample(h,s.rev,sample);
    if(!next)return; // concurrent control event: re-read next tick
    instrument(db,h,id,next.owner?'observing':next.state);
  }catch(e){j.release(h,'observer_error');throw e;}
  finally{j.close();}
}

export async function serve(sc,{signal,onReady=()=>{}}={}){
  const db=registry(sc,'init'), owner=randomUUID(), pending=new Map();
  const now=Date.now();
  let lastScanAt=null;
  let exitReason='aborted';
  let claimedHost=false;
  try{
    const claimed=db.prepare('INSERT INTO host(id,owner,pid,born,beat) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,pid=excluded.pid,born=excluded.born,beat=excluded.beat WHERE host.owner IS NULL OR host.beat<=?')
      .run(owner,process.pid,now,now,now-ttl);
    check(claimed.changes===1,'host_busy');
    claimedHost=true;
    recordHostEvent(db,'host_ready',owner,now,null,null);
    onReady({ok:true,state:'host_ready',pid:process.pid});
    let beat=now;
    while(!signal?.aborted){
      const t=Date.now();
      if(t<beat){exitReason='clock_skew';recordHostEvent(db,'clock_skew',owner,now,'clock_skew',lastScanAt);throw Error('clock_skew');}
      if(t-beat>=3000){
        if(db.prepare('UPDATE host SET beat=? WHERE id=1 AND owner=?').run(t,owner).changes!==1){
          exitReason='host_fenced';
          recordHostEvent(db,'host_fenced',owner,now,'host_fenced',lastScanAt);
          throw Error('host_fenced');
        }
        beat=t;
      }
      if(query(db)?.owner!==owner){exitReason='host_fenced';break;}
      const rows=db.prepare("SELECT * FROM jobs WHERE phase IN ('queued','observing','lease_wait') ORDER BY last_ok ASC LIMIT 32").all();
      for(const row of rows){
        if(pending.has(row.job))continue;
        lastScanAt=Date.now();
        const p=tick(sc,db,owner,row)
          .catch(e=>instrument(db,owner,row.job,'observer_error',briefError(e)))
          .finally(()=>pending.delete(row.job));
        pending.set(row.job,p);
      }
      await delay(rows.length?1000:1500);
    }
  }catch(e){
    exitReason=/^[a-z_]{3,40}$/.test(e?.message||'')?e.message:'error';
    if(claimedHost&&!['clock_skew','host_fenced'].includes(exitReason)){
      recordHostEvent(db,'error',owner,now,exitReason,lastScanAt);
    }
    throw e;
  }finally{
    await Promise.allSettled([...pending.values()]);
    if(claimedHost){
      recordHostEvent(db,'exit',owner,now,exitReason,lastScanAt);
    }
    for(const r of db.prepare("SELECT * FROM jobs WHERE owner=? AND phase IN ('queued','observing','lease_wait')").all(owner)){
      try{
        const {loc}=scopedJob(sc,r.job,r.round);
        const j=journal(loc.db,r.job);
        try{j.release(owner,'paused');}finally{j.close();}
      }catch{} // Do not operate on a changed round or an untrusted path.
    }
    db.prepare('UPDATE host SET owner=NULL WHERE id=1 AND owner=?').run(owner);
    db.close();
  }
}

function register(sc,id){
  const {m,round}=scopedJob(sc,id);
  check(!m.relay_cleaned&&m.status!=='verified','already_collected');
  const db=registry(sc,'write');
  try{
    check(live(query(db)),'host_offline');
    const old=entry(db,id);
    if(old){
      check(old.round===round,'round_changed');
      check(rowActive(old)||old.phase==='format_ready','registration_closed');
    }
    db.prepare("INSERT OR IGNORE INTO jobs(job,round,until_ms,phase,last_ok) VALUES(?,?,?,'queued',0)")
      .run(id,round,Date.now()+4*3600000);
    check(entry(db,id).round===round,'round_changed');
  }finally{db.close();}
}

export function status(sc,id){
  const db=registry(sc);
  try{
    const h=query(db);
    const host=live(h)?'live':'offline';
    if(!id){
      let lastEv=null;
      try{
        const has=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='host_events'").get();
        if(has)lastEv=db.prepare('SELECT ppid,proc_born AS born FROM host_events ORDER BY id DESC LIMIT 1').get()||null;
      }catch{}
      return {ok:host==='live',host,pid:h?.pid??null,ppid:lastEv?.ppid??null,born:lastEv?.born??h?.born??null,lastBeat:h?.beat??null};
    }
    const row=entry(db,id);
    check(row,'not_registered');
    const {loc,round,m}=scopedJob(sc,id,row.round);
    const j=fs.existsSync(loc.db)?journal(loc.db,id,{readOnly:true}):null;
    let s;
    try{s=j?.read();}finally{j?.close();}
    if(s)check(s.round===round,'round_changed');
    const state=s?.stop?'stopped':m.status==='verified'?'collected':
      !rowActive(row)?row.phase:s?.state||row.phase;
    const monitor=summaryOrMissing(s);
    const managed=host==='live'&&row.phase==='observing'&&row.owner===h.owner&&
      s?.owner===h.owner&&monitor==='live'&&s.rev>=2;
    return {ok:true,job:id,host,phase:row.phase,monitor,managed:!!managed,state,
      total:m.units.length,files:s?.files??0,formatOk:s?.ok??0,failed:s?.failed??0,
      rev:s?.rev??0,beat:s?.beat??null,progress:s?.progress??null,
      sent:!!s?.sentAt,bound:!!s?.binding,intent:s?.intent??null,
      error:row.error||null,contentVerified:false};
  }finally{db.close();}
}
function summaryOrMissing(s){return s?summary(s).monitor:'missing';}


// A single registration response cannot prove the process is still alive.
export async function attach(sc,id){
  register(sc,id);
  const end=Date.now()+12000;
  let first;
  do{
    const s=status(sc,id);
    if(s.state==='format_ready'||s.state==='collected')return s;
    if(s.host!=='live'||s.error||s.state==='stopped')break;
    if(s.managed){
      if(first&&s.rev>first.rev&&s.beat>first.beat)return s;
      first??=s;
    }else first=null;
    await delay(350);
  }while(Date.now()<end);
  return {ok:false,job:id,state:'host_unconfirmed',neverRedispatch:true};
}

export async function plan(sc,spec,opts={}) {
  // 前置拦截：在任何宿主检查、文件写入或数据库操作之前执行
  check(spec&&typeof spec==='object','empty_spec');
  if(opts?.localOnly||spec.localOnly||spec.local_only)throw Error('local_only_blocked');
  check(!spec.account_hash||String(spec.account_hash).toLowerCase()===sc.account,'scope_mismatch');
  const units=spec.groups?compile(spec).units:spec.units;
  check(Array.isArray(units)&&units.length>0,'empty_spec');
  if(opts?.dryRun||spec.dryRun||spec.dry_run){
    let hostState='offline';
    try{hostState=status(sc).host;}catch{hostState='offline';}
    return {ok:true,dryRun:true,state:'dry_run',host:hostState,units:units.length,registered:false,neverRedispatch:true};
  }
  check(status(sc).host==='live','host_offline');
  const r=prepareDesktopRelayJob({workdir:sc.work,jobsDir:sc.jobs,desktopRoot:sc.root,
    accountHash:sc.account,units,keepRelay:true});
  try{
    const s=await attach(sc,r.job_id);
    if(!s.ok)return s;
    const allow=!r.reused&&s.managed&&!s.sent&&s.state==='await_trigger'&&!s.files&&!s.intent;
    return {ok:true,job:s.job,state:s.state,managed:s.managed,total:s.total,reused:!!r.reused,
      ...(allow?{trigger:r.trigger_text}:{neverRedispatch:true})};
  }catch{return {ok:false,job:r.job_id,state:'check_registration',neverRedispatch:true};}
}

export function control(sc,id,kind,binding) {
  const s=status(sc,id);
  const db=registry(sc,kind==='stop'?'write':'read');
  try{
    const row=entry(db,id);
    const {loc,round}=scopedJob(sc,id,row.round);
    check(['stop','sent','ended'].includes(kind),'invalid_signal');
    if(kind!=='stop'){
      check(s.managed&&!s.intent,'not_active');
      if(kind==='ended'||binding)check(/^[0-9a-f]{64}$/.test(binding||''),'binding_required');
    }else{
      check(rowActive(row),'already_terminal');
      db.prepare("UPDATE jobs SET phase='stopped' WHERE job=?").run(id);
    }
    if(fs.existsSync(loc.db)){
      const j=journal(loc.db,id);
      try{
        const prior=j.read();
        if(kind!=='stop')check(prior?.owner===query(db)?.owner&&prior?.round===round,'not_active');
        if(kind==='ended')check(prior.binding&&binding===prior.binding,'binding_mismatch');
        if(kind==='sent')check(!prior.binding||prior.binding===binding,'binding_mismatch');
        const change=j.signal(kind,round,{binding,scoped:true});
        check(change||kind==='stop','signal_rejected');
      }finally{j.close();}
    }else check(kind==='stop','not_active');
    return {ok:true,job:id,recorded:kind};
  }finally{db.close();}
}

export async function waitResult(sc,id,ms=1800000) {
  check(Number.isSafeInteger(ms)&&ms>=100&&ms<=14400000,'invalid_timeout');
  const end=Date.now()+ms;
  let down=0;
  do {
    const s=status(sc,id);
    if(!rowActive({phase:s.phase})||['format_ready','collected','stopped','invalid',
      'needs_review','observer_error','send_unknown','check_stall','partial_file',
      'resume_unresolved','clock_skew'].includes(s.state))return s;
    if(!s.managed){
      down||=Date.now();
      if(Date.now()-down>=75000)return {...s,ok:false,reason:'monitor_lost',neverRedispatch:true};
    }else down=0;
    await delay(Math.min(1500,Math.max(1,end-Date.now())));
  }while(Date.now()<end);
  return {ok:false,job:id,state:'wait_timeout',neverRedispatch:true};
}

export async function collect(sc,id){
  const s=status(sc,id);
  check(s.state==='format_ready'&&s.phase==='format_ready'&&!s.intent,'not_ready');
  const {loc,m,round}=scopedJob(sc,id);
  const j=journal(loc.db,id,{readOnly:true});
  let snap;
  try{snap=j.read();}finally{j.close();}
  check(snap.round===round&&!snap.owner&&!snap.stop,'round_changed');
  const sample=await scanAsync(loc,snap,Date.now(),{forceHash:true});
  check(!sample.changed&&sample.ok===m.units.length,'changed_after_ready');
  const r=collectDesktopRelayJob(id,sc.jobs);
  return {ok:r.ready===true,job:id,state:r.status,verified:r.verified_units,
    total:r.total_units,failed:r.failed_units,contentVerified:false};
}

export async function rebind(sc,id){
  const {loc,round,m}=scopedJob(sc,id);
  check(!m.relay_cleaned&&m.status!=='verified','already_collected');
  const db=registry(sc,'init');
  try{
    check(live(query(db)),'host_offline');
    const old=entry(db,id);
    check(old,'not_registered');
    check(old.round!==round,'round_unchanged');
    if(fs.existsSync(loc.db)){
      const jr=journal(loc.db,id,{namespace:sc.key});
      try{
        const s=jr.read();
        if(s?.stop)throw Error('stopped');
        if(s?.intent==='reserved'||s?.intent==='unknown'||s?.state==='send_unknown')throw Error('unresolved_intent');
        if(s?.round&&s.round!==round){
          jr.rebindRound(round,m.units.length);
        }
      }finally{jr.close();}
    }
    db.prepare('INSERT INTO jobs_history(job,round,phase,archived_at,reason) VALUES(?,?,?,?,?)')
      .run(old.job,old.round,old.phase,Date.now(),'round_rebound');
    db.prepare("UPDATE jobs SET round=?,until_ms=?,phase='queued',owner=NULL,last_ok=0,error=NULL WHERE job=?")
      .run(round,Date.now()+4*3600000,id);
  }finally{db.close();}
  return await attach(sc,id);
}

export function prune(sc,{maxAgeMs=86400000}={}){
  check(Number.isSafeInteger(maxAgeMs)&&maxAgeMs>=0,'invalid_max_age');
  const db=registry(sc,'init');
  try{
    const cutoff=Date.now()-maxAgeMs;
    const rows=db.prepare("SELECT * FROM jobs WHERE phase IN ('collected','stopped','expired') AND last_ok<=?").all(cutoff);
    let archived=0,skipped=0;
    for(const r of rows){
      let canPrune=true;
      try{
        const loc=locations(r.job,sc.jobs,sc.root);
        if(fs.existsSync(loc.meta)){
          const {m}=load(loc);
          if(r.phase!=='stopped'){
            if(m.status!=='verified')canPrune=false;
            else if(!Array.isArray(m.units)||!m.units.every(u=>Boolean(u.promoted_path)||Boolean(u.read_confirmed)))canPrune=false;
          }
        }
        if(canPrune&&fs.existsSync(loc.db)){
          const jr=journal(loc.db,r.job,{readOnly:true});
          try{
            const s=jr.read();
            if(s?.intent==='reserved'||s?.intent==='unknown'||s?.state==='send_unknown')canPrune=false;
          }finally{jr.close();}
        }
      }catch{canPrune=false;}
      if(!canPrune){skipped++;continue;}
      db.prepare('INSERT INTO jobs_history(job,round,phase,archived_at,reason) VALUES(?,?,?,?,?)')
        .run(r.job,r.round,r.phase,Date.now(),'pruned_'+r.phase);
      db.prepare('DELETE FROM jobs WHERE job=? AND round=?').run(r.job,r.round);
      archived++;
    }
    return {ok:true,checked:rows.length,archived,skipped};
  }finally{db.close();}
}

export function hostEvents(sc,limit=8){
  const db=registry(sc);
  try{
    const has=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='host_events'").get();
    if(!has)return {ok:true,events:[]};
    const lim=Math.max(1,Math.min(12,Number(limit)||8));
    const events=db.prepare('SELECT id,at,kind,pid,ppid,proc_born AS born,reason,last_scan_at AS lastScanAt FROM host_events ORDER BY id DESC LIMIT ?').all(lim);
    return {ok:true,events};
  }finally{db.close();}
}

export function outbox(sc,id,{onlyPending=true,limit=10}={}){
  const {loc}=scopedJob(sc,id);
  if(!fs.existsSync(loc.db))return {ok:true,job:id,count:0,items:[]};
  const jr=journal(loc.db,id,{readOnly:true});
  try{
    const items=jr.outbox({onlyPending,limit:Math.max(1,Math.min(20,Number(limit)||10))}).map(x=>({
      key:x.dedupe_key,rev:x.rev,kind:x.kind,at:x.created_at,acked:x.acked_at!==null
    }));
    return {ok:true,job:id,count:items.length,items};
  }finally{jr.close();}
}

export function ackOutbox(sc,id,dedupeKey){
  check(typeof dedupeKey==='string'&&/^[0-9a-f]{64}$/i.test(dedupeKey),'invalid_dedupe_key');
  const {loc}=scopedJob(sc,id);
  check(fs.existsSync(loc.db),'unknown_monitor');
  const jr=journal(loc.db,id,{readOnly:false});
  try{return {ok:jr.ackOutbox(dedupeKey),job:id,acked:true};}finally{jr.close();}
}

export async function checkContinue(sc,id,{workDbPath='',trustedHost=null,probe=null,delay}={}){
  const {loc}=scopedJob(sc,id);
  check(fs.existsSync(loc.db),'unknown_monitor');
  const jr=journal(loc.db,id,{readOnly:true});
  try{
    const snap=jr.read();
    const prefs=readTrustedPreferences({workDbPath:workDbPath||process.env.AGY_WORK_DB||''});
    const hostCtx={prefs,binding:snap?.binding||null,...(trustedHost&&typeof trustedHost==='object'?trustedHost:{})};
    const res=await evaluateShadowContinue({journal:jr,trustedHost:hostCtx,probe,...(delay?{delay}:{})});
    return {ok:true,job:id,decision:res.decision,mode:res.mode,probeMode:'readonly_shadow',uiTouched:false,probeCalls:res.probeCalls,failedGates:(res.failedGates||[]).slice(0,8)};
  }finally{jr.close();}
}

export async function main([action,jobs,root,work,id,arg,more,...extra]) {
  check(!extra.length,'bad_arguments');
  const sc=scope(jobs,root,work);
  if(action==='serve'){
    check(!id,'bad_arguments');
    const ac=new AbortController();
    for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>ac.abort());
    return serve(sc,{signal:ac.signal,onReady:s=>console.log(JSON.stringify(s))});
  }
  if(action==='health')return status(sc);
  if(action==='events')return hostEvents(sc,id===undefined?5:Number(id));
  if(action==='prune')return prune(sc,id===undefined?{}:{maxAgeMs:Number(id)});
  check(id,'missing_job_or_spec');
  switch(action){
    case 'plan':return plan(sc,JSON.parse(fs.readFileSync(id,'utf8').replace(/^\uFEFF/,'')));
    case 'attach':return attach(sc,id);
    case 'rebind':return rebind(sc,id);
    case 'status':return status(sc,id);
    case 'outbox':return outbox(sc,id,{limit:arg===undefined?5:Number(arg)});
    case 'outbox-ack':return ackOutbox(sc,id,arg);
    case 'check-continue':return checkContinue(sc,id);
    case 'sent':case 'ended':case 'stop':return control(sc,id,action,arg);
    case 'collect':return collect(sc,id);
    case 'await':return waitResult(sc,id,arg===undefined?undefined:Number(arg));
    case 'follow':{
      if(more!==undefined)check(Number.isSafeInteger(Number(more))&&Number(more)>=100&&Number(more)<=14400000,'invalid_timeout');
      // Called once only after confirmed delivery. No implicit send, UI or collection.
      control(sc,id,'sent',arg==='-'?undefined:arg);
      return waitResult(sc,id,more===undefined?undefined:Number(more));
    }
    default:throw Error('bad_action');
  }
}
if(path.resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
  try{
    const result=await main(process.argv.slice(2));
    if(result){
      const line=JSON.stringify(result);
      check(Buffer.byteLength(line)<=1024,'summary_too_large');
      console.log(line);
      if(!result.ok)process.exitCode=2;
    }
  }catch(e){
    const code=/^[a-z_]{3,40}$/.test(e.message)?e.message:'host_command_failed';
    console.log(JSON.stringify({ok:false,reason:code,neverRedispatch:true}));
    process.exitCode=2;
  }
}
