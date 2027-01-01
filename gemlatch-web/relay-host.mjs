// Long-lived file observer. Optional bound UI checks run outside the heartbeat loop.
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
import {readTrustedPreferences,evaluateShadowContinue,executeRestrictedContinue,PRACTICAL_CONTINUE_POLICY} from './relay-ui.mjs';
import {resolveTrustedAccountHash} from './relay-account.mjs';
import {probeLiveGeminiWindow,createLocalContinueTransport} from './relay-win-ui.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const norm=p=>path.resolve(p).replaceAll('\\','/').toLowerCase();
const ttl=15000;
export const POLL_MIN_MS=1000;
export const POLL_IDLE_BASE_MS=1500;
export const POLL_MAX_IDLE_MS=3000;
// 仅在无热活动（无变更、无写入、无新任务、无待决续跑探针）时温和退避，上限 3000ms 以对齐心跳节拍。
export function nextPollDelay({activeCount=0,hot=false,idleMs=0,hasPending=false}={}){
  if(hasPending||(activeCount>0&&hot))return POLL_MIN_MS;
  const idle=Math.max(0,Number(idleMs)||0);
  if(activeCount>0){
    if(idle>=60000)return POLL_MAX_IDLE_MS;
    if(idle>=15000)return 2000;
    return POLL_MIN_MS;
  }
  if(idle>=90000)return POLL_MAX_IDLE_MS;
  if(idle>=30000)return 2500;
  return POLL_IDLE_BASE_MS;
}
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
  if(mode==='init') {
    db.exec(
      'CREATE TABLE IF NOT EXISTS host(id INTEGER PRIMARY KEY,owner TEXT,pid INTEGER,born INTEGER,beat INTEGER);'+
      'CREATE TABLE IF NOT EXISTS jobs(job TEXT PRIMARY KEY,round TEXT,until_ms INTEGER,phase TEXT,owner TEXT,last_ok INTEGER,error TEXT,auto_continue_status TEXT,auto_continue_at INTEGER);'+
      'CREATE TABLE IF NOT EXISTS host_events(id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER,kind TEXT,owner TEXT,pid INTEGER,ppid INTEGER,proc_born INTEGER,reason TEXT,last_scan_at INTEGER);'+
      'CREATE TABLE IF NOT EXISTS jobs_history(id INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT,round TEXT,phase TEXT,archived_at INTEGER,reason TEXT);'+
      'CREATE INDEX IF NOT EXISTS idx_jobs_phase_last_ok ON jobs(phase,last_ok);'+
      'CREATE INDEX IF NOT EXISTS idx_jobs_owner_phase ON jobs(owner,phase);'+
      'CREATE INDEX IF NOT EXISTS idx_jobs_history_job_at ON jobs_history(job,archived_at);');
    // 兼容迁移旧版 jobs 表
    const cols=new Set(db.prepare('PRAGMA table_info(jobs)').all().map(c=>c.name));
    if(!cols.has('auto_continue_status'))db.exec('ALTER TABLE jobs ADD COLUMN auto_continue_status TEXT');
    if(!cols.has('hold_reason'))db.exec('ALTER TABLE jobs ADD COLUMN hold_reason TEXT');
    if(!cols.has('auto_continue_at'))db.exec('ALTER TABLE jobs ADD COLUMN auto_continue_at INTEGER');
  }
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
async function tick(sc,db,h,row,autoOpts={}){
  const {job:id,round}=row;
  const {loc,m}=scopedJob(sc,id,round);
  if(m.status==='verified'||m.relay_cleaned){instrument(db,h,id,'collected');return {hot:true};}
  const j=journal(loc.db,id,{namespace:sc.key});
  try{
    let s=j.read();
    if(s?.round&&s.round!==round)throw Error('round_changed');
    if(s?.stop||['format_ready','invalid','send_unknown','resume_unresolved'].includes(s?.state)){
      instrument(db,h,id,s.stop?'stopped':s.state);return {hot:true};
    }
    if(Date.now()>=row.until_ms){
      j.release(h,'expired');instrument(db,h,id,'expired');return {hot:true};
    }
    let fresh=false;
    if(s?.owner!==h){
      s=j.claim(round,m.units.length,h);
      if(!s){instrument(db,h,id,'lease_wait');return {hot:true};}
      fresh=true;
    }
    const now=Date.now();
    const wake=now-s.beat>30000;
    if(wake){s=j.markWakeRescan(h,now);if(!s)return {hot:true};}
    let sample=await scanAsync(loc,s,now,{forceHash:fresh||wake});
    // Cached metadata alone must not certify completion.
    if(sample.ok===m.units.length){
      const checked=await scanAsync(loc,{...s,marks:sample.marks},Date.now(),{forceHash:true});
      checked.changed ||= sample.changed;
      sample=checked;
    }
    const cur=query(db);
    if(!live(cur)||cur.owner!==h||!rowActive(entry(db,id)))return {hot:true};
    const next=j.sample(h,s.rev,sample);
    if(!next)return {hot:true}; // concurrent control event: re-read next tick
    instrument(db,h,id,next.owner?'observing':next.state);
    const lastRefBase=Math.max(next.sentAt||0,next.progress||0,next.continuedAt||0,next.resumedFromSleepAt||0);
    let hot=Boolean(
      fresh||wake||sample.changed||sample.writing||sample.ok<sample.files||
      !next.owner||next.state==='check_stall'||next.rev<4||
      (lastRefBase>0&&Date.now()-lastRefBase<15000)
    );

    // 可选受限断联自动续跑（默认关闭，仅在显式 --auto-continue 时启用；同一串行 tick 内执行，零 rev 冲突）
    if(!autoOpts.signal?.aborted&&autoOpts.autoContinue&&next.owner&&next.sentAt&&next.binding&&next.sessionMeta){
      const policy=autoOpts.continuePolicy||PRACTICAL_CONTINUE_POLICY;
      const readPrefs=autoOpts.prefsReader||(()=>readTrustedPreferences({workDbPath:process.env.AGY_WORK_DB||'',overrides:{autoAllowed:true}}));
      const prefs=readPrefs();
      // 延迟补绑 conversationHash：Gemini Desktop 有时在发单 >4 秒后才更新 /app/<chat_id> URL
      if(!next.sessionMeta.conversationHash&&!autoOpts.probeFactory&&!prefs.quietOn&&!prefs.noFocus&&!prefs.noPopup&&prefs.autoAllowed===true){
        const lastBindMap=autoOpts.lastProbeAt;
        const lastTry=lastBindMap?.get('bind:'+id)||0;
        if(Date.now()-lastTry>=15000){
          lastBindMap?.set('bind:'+id,Date.now());
          try{
            const bp=await probeLiveGeminiWindow({job:id,round:next.round,binding:next.binding,sessionMeta:next.sessionMeta,prefs,practical:policy.practical===true});
            const sameWin=bp?.raw?.ok&&String(bp.raw.windowId)===String(next.sessionMeta.windowId);
            const sameAcct=!next.sessionMeta.accountUiHash||!bp.raw.accountUiHash||bp.raw.accountUiHash===next.sessionMeta.accountUiHash;
            if(sameWin&&sameAcct&&bp.raw.appInstance===next.sessionMeta.appInstance&&bp.raw.hasJobIdInDom&&bp.raw.conversationHash){
              const updated=j.signal('session_meta',round,{sessionMeta:{conversationHash:bp.raw.conversationHash,accountUiHash:bp.raw.accountUiHash}});
              if(updated)next.sessionMeta=updated.sessionMeta;
            }
          }catch{}
        }
      }
      if(sample.changed){
        autoOpts.silentTracker.delete(id);
        autoOpts.silentDetectedMap.delete(id);
      }
      const canContinueCount=policy.practical===true
        ?(!next.intent||(next.intent==='accepted'&&(Number(next.continueCount)||0)<(Number(policy.maxContinues)||5)&&((Number.isFinite(next.continueBaselineOk)&&next.ok>next.continueBaselineOk)||(next.progress!=null&&next.progress!==next.continueBaselineProgress))))
        :(next.ok>=1&&next.ok===next.total-1&&next.onlyLast&&!next.intent);
      const hasBoundIdentity=policy.practical===true
        ?Boolean(next.sessionMeta.conversationHash||next.sessionMeta.windowId)
        :Boolean(next.sessionMeta.conversationHash);
      if(hasBoundIdentity&&next.ok<next.total&&(!next.failed||next.state==='check_stall')&&!next.writing&&canContinueCount){
        if(prefs.quietOn||prefs.noFocus||prefs.noPopup||prefs.autoAllowed!==true){
          if(next.state==='check_stall'){
            db.prepare("UPDATE jobs SET auto_continue_status='held',hold_reason='quiet',auto_continue_at=? WHERE job=?").run(Date.now(),id);
          }
          return {hot};
        }
        const silentTracker=autoOpts.silentTracker;
        const silentDetectedMap=autoOpts.silentDetectedMap;
        const lastRef=Math.max(next.sentAt||0,next.progress||0,next.continuedAt||0,next.resumedFromSleepAt||0);
        const lastProbeMap=autoOpts.lastProbeAt;
        const lastProbe=lastProbeMap?.get(id)||0;
        const readProbe=autoOpts.probeFactory
          ?autoOpts.probeFactory(next,prefs)
          :(()=>{
              let prevDigest='';
              return async()=>{
                const r=await probeLiveGeminiWindow({
                  job:id,round:next.round,binding:next.binding,sessionMeta:next.sessionMeta,
                  prefs,observerHealthy:true,remainingConfirmed:true,prevDomDigest:prevDigest,
                  silentStall:Boolean(silentDetectedMap?.get(id)),
                  practical:policy.practical===true,
                });
                prevDigest=r.domTextDigest||'';
                return r.evidence;
              };
            })();
        let lastEvidence=null;
        const probeFn=async()=>{
          lastEvidence=await readProbe();
          return lastEvidence;
        };
        // 双通道断联/停滞感知：距上次进展/发送/续跑 >=15s 且尚未有有效 ended，每 15s 探测一次
        const hasFreshEnd=next.endAt&&next.endAt>=lastRef;
        if(next.state!=='check_stall'&&!hasFreshEnd&&Date.now()-lastRef>=15000&&Date.now()-lastProbe>=15000){
          lastProbeMap?.set(id,Date.now());
          try{
            const ev=await probeFn();
            if(ev&&ev.sameAccount&&ev.sameWindow&&ev.sameConversation&&ev.notGenerating&&ev.unlocked){
              if(ev.explicitDisconnect){
                hot=true;
                silentDetectedMap?.delete(id);
                silentTracker?.delete(id);
                j.signal('ended',round,{binding:next.binding,scoped:true,graceMs:policy.fastGraceMs});
                recordHostEvent(db,'disconnect_detected',h,autoOpts.procBorn,null,Date.now());
              }else if(policy.allowSilentStall&&ev.draftEmpty&&(ev.domTextDigest||ev.silentStall)){
                const nowMs=Date.now();
                if(ev.silentStall&&!ev.domTextDigest){
                  hot=true;
                  silentDetectedMap?.set(id,true);
                  j.signal('ended',round,{binding:next.binding,scoped:true,graceMs:policy.fastGraceMs});
                  recordHostEvent(db,'silent_stall_detected',h,autoOpts.procBorn,null,nowMs);
                }else{
                  const prev=silentTracker?.get(id);
                  if(prev&&prev.digest===ev.domTextDigest){
                    if(nowMs-prev.since>=policy.silentConfirmMs&&nowMs-lastRef>=policy.silentIdleMs){
                      hot=true;
                      silentDetectedMap?.set(id,true);
                      j.signal('ended',round,{binding:next.binding,scoped:true,graceMs:policy.fastGraceMs});
                      recordHostEvent(db,'silent_stall_detected',h,autoOpts.procBorn,null,nowMs);
                    }
                  }else{
                    silentTracker?.set(id,{digest:ev.domTextDigest,since:nowMs});
                    silentDetectedMap?.delete(id);
                  }
                }
              }else{
                silentTracker?.delete(id);
                silentDetectedMap?.delete(id);
              }
            }else{
              silentTracker?.delete(id);
              silentDetectedMap?.delete(id);
            }
          }catch{}
        }
        // 真正执行受限续跑：进入 check_stall，unknown 永久停住，其余遵守冷却时间
        const cooldownMs=autoOpts.continueCooldownMs??(policy.practical===true?(policy.cooldownMs??30000):Infinity);
        const cooling=row.auto_continue_status==='accepted'||row.auto_continue_status==='held'
          ?Boolean(row.auto_continue_at&&Date.now()-row.auto_continue_at<cooldownMs)
          :false;
        if(next.state==='check_stall'&&row.auto_continue_status!=='unknown'&&!cooling){
          db.prepare("UPDATE jobs SET auto_continue_status='probing',hold_reason=NULL,auto_continue_at=? WHERE job=?").run(Date.now(),id);
          const transport=autoOpts.transportFactory
            ?autoOpts.transportFactory(next)
            :createLocalContinueTransport({sessionMeta:next.sessionMeta,job:id,record:(kind,data)=>j.recordWindow(round,kind,data),practical:policy.practical===true});
          // File activity or user settings may change while UIA is waiting.
          const stillSafe=transport?.confirmStillSafe?.bind(transport);
          const guardedTransport={
            confirmStillSafe:async(...args)=>{
              if(stillSafe&&!await stillSafe(...args))return false;
              const current=readPrefs();
              if(autoOpts.signal?.aborted||current.quietOn||current.noFocus||current.noPopup||!current.autoAllowed)return false;
              const fresh=await scanAsync(loc,next,Date.now(),{forceHash:true});
              return !fresh.changed&&!fresh.writing&&!fresh.failed&&fresh.ok===next.ok&&
                query(db)?.owner===h&&rowActive(entry(db,id));
            },
            sendLiteralOnce:(...args)=>autoOpts.signal?.aborted?false:transport.sendLiteralOnce(...args),
          };
          // Permit observation of pending units on a soft failure, never a send.
          if(next.failed)await probeFn();
          const runRes=next.failed?{result:'hold'}:await executeRestrictedContinue({
            journal:j,owner:h,
            trustedHost:{binding:next.binding,prefs},
            probe:probeFn,
            transport:typeof transport?.sendLiteralOnce==='function'?guardedTransport:null,
            policy,
            liveUiAllowed:true,
            ...(autoOpts.continueDelay?{delay:autoOpts.continueDelay}:{}),
          });
          const outcome=String(runRes?.result||'hold');
          const st=outcome==='accepted'?'accepted':(outcome==='unknown'?'unknown':'held');
          const reason=st==='held'?holdReason(lastEvidence):null;
          db.prepare('UPDATE jobs SET auto_continue_status=?,auto_continue_at=?,hold_reason=? WHERE job=? AND round=? AND owner=?')
            .run(st,Date.now(),reason,id,round,h);
          recordHostEvent(db,'auto_continue_'+st,h,autoOpts.procBorn,reason||outcome,Date.now());
          if(st==='accepted'){
            hot=true;
            silentTracker?.delete(id);
            silentDetectedMap?.delete(id);
            instrument(db,h,id,'observing');
          }
        }
      }
    }
    return {hot};
  }catch(e){j.release(h,'observer_error');throw e;}
  finally{j.close();}
}

// Optional single-command monitor. It cannot outlive the caller. The normal
// durable host remains the default. An inline owner never adopts other jobs.
const inlineOwner=h=>typeof h?.owner==='string'&&h.owner.startsWith('inline:');
function allowedOwner(h,sc) {
  if(sc.inline)return h?.owner===sc.inline.owner;
  return !inlineOwner(h);
}
export async function withInlineMonitor(sc,{job=null,autoContinue=false}={},work){
  check(typeof work==='function'&&!sc.inline,'invalid_operation');
  // Resuming is file-only, and is restricted to an existing registration.
  if(job){
    const prior=status(sc,job);
    check(!autoContinue,'resume_read_only');
    if(!rowActive({phase:prior.phase}))return {...prior,neverRedispatch:true};
    check(!['unknown','reserved'].includes(prior.intent),'unresolved_intent');
  }
  const controller=new AbortController();
  const inline={job,owner:'inline:'+randomUUID()};
  const local={...sc,inline};
  let ready=false,failure=null,result;
  const serving=serve(local,{
    signal:controller.signal,autoContinue,
    onReady(){ready=true;},
  }).catch(e=>{failure=e;});
  try{
    // serve claims synchronously before its first await. Never start a send
    // without a live claim, even in the presence of another concurrent host.
    if(!ready){
      await serving;
      throw failure||Error('host_unconfirmed');
    }
    result=await work(local);
  }finally{
    controller.abort();
    await serving;
  }
  if(failure) return {ok:false,job:inline.job,state:'monitor_lost',neverRedispatch:true};
  return {...result,host:'offline',monitor:'offline',managed:false,inlineEnded:true,
    ...(result?.job?{neverRedispatch:true}:{})};
}

export async function serve(sc,{signal,onReady=()=>{},autoContinue=false,continuePolicy=PRACTICAL_CONTINUE_POLICY,continueCooldownMs=null,probeFactory=null,transportFactory=null,prefsReader=null,continueDelay=null}={}){
  const db=registry(sc,'init'), owner=sc.inline?.owner??randomUUID(), pending=new Map(), lastProbeAt=new Map();
  const silentTracker=new Map(), silentDetectedMap=new Map();
  const now=Date.now();
  let lastScanAt=null;
  let exitReason='aborted';
  let claimedHost=false;
  const autoOpts={signal,autoContinue:Boolean(autoContinue),continuePolicy,continueCooldownMs,probeFactory,transportFactory,prefsReader,continueDelay,lastProbeAt,silentTracker,silentDetectedMap,procBorn:now};
  try{
    if(sc.inline){
      const other=db.prepare("SELECT 1 FROM jobs WHERE phase IN ('queued','observing','lease_wait') AND job<>? LIMIT 1").get(sc.inline.job||'');
      check(!other,'existing_jobs_require_host');
    }
    const claimed=db.prepare('INSERT INTO host(id,owner,pid,born,beat) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,pid=excluded.pid,born=excluded.born,beat=excluded.beat WHERE host.owner IS NULL OR host.beat<=?')
      .run(owner,process.pid,now,now,now-ttl);
    check(claimed.changes===1,'host_busy');
    claimedHost=true;
    recordHostEvent(db,'host_ready',owner,now,autoContinue?'auto_continue_on':null,null);
    onReady({ok:true,state:'host_ready',pid:process.pid,autoContinue:Boolean(autoContinue)});
    let beat=now;
    let lastHotAt=now;
    let prevActiveCount=0;
    const jobHot=new Map();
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
      const activeIds=new Set();
      let roundHot=false;
      for(const row of rows){
        if(sc.inline&&row.job!==sc.inline.job)continue;
        activeIds.add(row.job);
        if(row.phase!=='observing'||jobHot.get(row.job)===true)roundHot=true;
        if(pending.has(row.job))continue;
        lastScanAt=Date.now();
        const p=tick(sc,db,owner,row,autoOpts)
          .then(res=>{
            const isHot=Boolean(res?.hot);
            jobHot.set(row.job,isHot);
            if(isHot)lastHotAt=Date.now();
          })
          .catch(e=>{
            jobHot.set(row.job,true);
            lastHotAt=Date.now();
            instrument(db,owner,row.job,'observer_error',briefError(e));
          })
          .finally(()=>pending.delete(row.job));
        pending.set(row.job,p);
      }
      for(const k of jobHot.keys())if(!activeIds.has(k))jobHot.delete(k);
      if(activeIds.size>0){
        if(roundHot||prevActiveCount===0)lastHotAt=Date.now();
      }else if(prevActiveCount>0){
        lastHotAt=Date.now();
      }
      prevActiveCount=activeIds.size;
      const waitMs=nextPollDelay({
        activeCount:activeIds.size,
        hot:roundHot,
        idleMs:Date.now()-lastHotAt,
        hasPending:pending.size>0,
      });
      try{
        await delay(waitMs,undefined,signal?{signal}:undefined);
      }catch(e){
        if(signal?.aborted)break;
        throw e;
      }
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
    const h=query(db);
    check(live(h),'host_offline');
    check(allowedOwner(h,sc),'inline_host_busy');
    if(sc.inline){
      check(!sc.inline.job||sc.inline.job===id,'inline_host_busy');
      sc.inline.job=id;
    }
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
      if(host==='live'&&!allowedOwner(h,sc))return {ok:false,host:'busy',reason:'inline_host_busy'};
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
    let s,windowAudit;
    try{s=j?.read();windowAudit=j?.windowSummary(round);}finally{j?.close();}
    if(s)check(s.round===round,'round_changed');
    const state=s?.stop?'stopped':m.status==='verified'?'collected':
      !rowActive(row)?row.phase:s?.state||row.phase;
    const monitor=summaryOrMissing(s);
    const managed=host==='live'&&row.phase==='observing'&&row.owner===h.owner&&
      s?.owner===h.owner&&monitor==='live'&&s.rev>=2;
    return {ok:true,job:id,host,phase:row.phase,monitor,managed:!!managed,state,
      total:m.units.length,files:s?.files??0,formatOk:s?.ok??0,failed:s?.failed??0,
      rev:s?.rev??0,beat:s?.beat??null,progress:s?.progress??null,
      lastActivity:Math.max(s?.sentAt||0,s?.progress||0,s?.continuedAt||0,s?.resumedFromSleepAt||0),
      sent:!!s?.sentAt,bound:!!s?.binding,intent:s?.intent??null,
      continueCount:s?.continueCount??0,
      autoContinueStatus:row.auto_continue_status??null,autoContinueAt:row.auto_continue_at??null,
      holdReason:row.hold_reason??null,windowAudit:windowAudit??null,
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
  const currentHost=status(sc);
  check(currentHost.host==='live',currentHost.reason||'host_offline');
  check(!sc.inline?.job,'inline_host_busy');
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

export function control(sc,id,kind,binding,sessionMeta=null) {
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
        const change=j.signal(kind,round,{binding,sessionMeta:kind==='sent'?sessionMeta:null,scoped:true});
        check(change||kind==='stop','signal_rejected');
      }finally{j.close();}
    }else check(kind==='stop','not_active');
    return {ok:true,job:id,recorded:kind};
  }finally{db.close();}
}

export function holdReason(e) {
  if(e?.minimized===true)return 'minimized';
  if(!e?.unlocked||!e.sameWindow||!e.sameAccount||!e.sameConversation)return 'unobservable';
  if(e.pendingPermission||!e.draftEmpty)return 'user_action';
  return e.generating===true?'generating':'review';
}

// A hold is not always actionable. Bound extra waiting by both clocks, even
// when the caller repeatedly reattaches or the UI shows a stale Stop button.
export function waitOnHold(s,now) {
  if(!s.managed||s.state!=='check_stall'||s.autoContinueStatus!=='held')return false;
  if(!['generating','minimized'].includes(s.holdReason))return false;
  return s.autoContinueAt<=now && now-s.autoContinueAt<=60000 &&
    s.lastActivity>0 && now>=s.lastActivity && now-s.lastActivity<600000;
}

export async function waitResult(sc,id,ms=1800000,{now=Date.now,read=status,sleep=delay}={}) {
  check(Number.isSafeInteger(ms)&&ms>=100&&ms<=14400000,'invalid_timeout');
  const end=now()+ms;
  let down=0;
  let stallGraceStart=0;
  do {
    const s=read(sc,id);
    // Wait through the bounded probe and its in-flight reservation, never a committed unknown.
    const probingContinue=['check_stall','send_unknown'].includes(s.state)&&s.intent!=='unknown'&&
      s.managed&&s.autoContinueStatus==='probing'&&s.autoContinueAt&&(now()-s.autoContinueAt<55000);
    let waitingFirstTick=false;
    if(s.state==='check_stall'&&(!s.autoContinueStatus||s.autoContinueAt<s.lastActivity)&&s.managed){
      stallGraceStart||=now();
      waitingFirstTick=now()-stallGraceStart<5000;
    }else{
      stallGraceStart=0;
    }
    if(!probingContinue&&!waitingFirstTick&&!waitOnHold(s,now())&&(!rowActive({phase:s.phase})||['format_ready','collected','stopped','invalid',
      'needs_review','observer_error','send_unknown','check_stall','partial_file',
      'resume_unresolved','clock_skew'].includes(s.state)))return s;
    if(!s.managed){
      down||=now();
      if(now()-down>=75000)return {...s,ok:false,reason:'monitor_lost',neverRedispatch:true};
    }else down=0;
    await sleep(Math.min(1500,Math.max(1,end-now())));
  }while(now()<end);
  return {ok:false,job:id,state:'wait_timeout',neverRedispatch:true};
}

export async function collect(sc,id){
  const s=status(sc,id);
  // 允许从未决为 null 或已完成一次性续跑（intent === 'accepted'）且格式全过的任务显式收取；
  // 仍严禁收取 reserved / unknown 未决发送。
  check(s.state==='format_ready'&&s.phase==='format_ready'&&(!s.intent||s.intent==='accepted'),'not_ready');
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
    check(!inlineOwner(query(db)),'inline_host_busy');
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
    db.prepare("UPDATE jobs SET round=?,until_ms=?,phase='queued',owner=NULL,last_ok=0,error=NULL,hold_reason=NULL,auto_continue_at=NULL,auto_continue_status=NULL WHERE job=?")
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

export async function checkContinue(sc,id,{workDbPath='',trustedHost=null,probe=null,delay,allowAuto=false,practical=false}={}){
  const {loc}=scopedJob(sc,id);
  check(fs.existsSync(loc.db),'unknown_monitor');
  const jr=journal(loc.db,id,{readOnly:true});
  try{
    const snap=jr.read();
    const prefs=readTrustedPreferences({
      workDbPath:workDbPath||process.env.AGY_WORK_DB||'',
      ...(allowAuto?{overrides:{autoAllowed:true}}:{}),
    });
    const hostCtx={prefs,binding:snap?.binding||null,...(trustedHost&&typeof trustedHost==='object'?trustedHost:{})};
    const pFn=typeof probe==='function'?()=>probe({job:id,round:snap?.round||'',binding:snap?.binding||null,sessionMeta:snap?.sessionMeta||null,prefs}):null;
    const res=await evaluateShadowContinue({journal:jr,trustedHost:hostCtx,probe:pFn,policy:practical?PRACTICAL_CONTINUE_POLICY:null,...(delay?{delay}:{})});
    return {ok:true,job:id,decision:res.decision,mode:res.mode,probeMode:'readonly_shadow',uiTouched:false,probeCalls:res.probeCalls,failedGates:(res.failedGates||[]).slice(0,8)};
  }finally{jr.close();}
}

export async function main([action,jobs,root,work,id,arg,more,...extra]) {
  if(action==='serve'){
    const autoFlag=id==='--auto-continue'||process.env.AGY_AUTO_CONTINUE==='1';
    check(!arg&&!more&&!extra.length&&(!id||id==='--auto-continue'),'bad_arguments');
    const sc=scope(jobs,root,work);
    const ac=new AbortController();
    for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>ac.abort());
    const worker=new URL('../../../scripts/bench/agy-delivery.mjs',import.meta.url);
    if(path.basename(path.dirname(fileURLToPath(import.meta.url)))==='scripts'&&fs.existsSync(worker)){
      try{(await import(worker)).consumeOnChange(ac.signal);}catch{}
    }
    try{return await serve(sc,{signal:ac.signal,autoContinue:autoFlag,onReady:s=>console.log(JSON.stringify(s))});}
    finally{ac.abort();}
  }
  check(!extra.length,'bad_arguments');
  const sc=scope(jobs,root,work);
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
