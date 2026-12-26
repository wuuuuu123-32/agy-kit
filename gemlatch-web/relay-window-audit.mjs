// Only booleans, event names and timestamps are persisted. No titles or handles.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
const watcher=fileURLToPath(new URL('./relay-window-watch.ps1',import.meta.url));
const allowed=new Set(['start','end','change','heartbeat','foreground_event',
  'minimize_start','minimize_end','sample_gap','target_lost','unavailable',
  'prepare','trigger','return','continue']);
const bit=x=>typeof x==='boolean'?Number(x):null;
export function recordWindow(db,round,kind,data={}) {
  if(!allowed.has(kind))return;
  const at=Date.parse(data.at);
  db.prepare('INSERT INTO window_events(round,at,kind,minimized,foreground,restored,before_min,before_fg) VALUES(?,?,?,?,?,?,?,?)')
    .run(round,Number.isFinite(at)?at:Date.now(),kind,bit(data.minimized??data.minimizedAfter),
      bit(data.foreground??data.foregroundAfter),bit(data.restoreRequested),bit(data.minimizedBefore),bit(data.foregroundBefore));
}
export function windowSummary(db,round) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='window_events'").get())return null;
  const r=db.prepare(`SELECT count(*) n, max(at) last,
    max(kind='start') started,max(kind='end') ended,
    max(kind IN ('sample_gap','target_lost','unavailable') OR
      (kind IN ('start','change','end','heartbeat') AND foreground IS NULL)) gap,
    max(CASE WHEN kind='start' THEN minimized END) initial_min,
    max(CASE WHEN minimized=0 OR kind='minimize_end' THEN 1 ELSE 0 END) expanded,
    max(kind='foreground_event' OR foreground=1 OR before_fg=1) fg,
    max(CASE WHEN kind='prepare' THEN restored END) restored,
    max(CASE WHEN kind='return' THEN minimized END) returned,
    max(CASE WHEN kind='start' THEN foreground END) initial_fg
    FROM window_events WHERE round=?`).get(round);
  if(!r.n)return null;
  const coverage=!r.started||r.gap?'partial':r.ended?'ended':Date.now()-r.last>20000?'partial':'running';
  return {coverage,expandedFromMinimized:r.initial_min===1&&r.expanded?true:
      coverage==='ended'&&r.initial_min===1?false:null,
    initialForeground:r.initial_fg===null?null:!!r.initial_fg,
    restoreRequested:r.restored===null?null:!!r.restored,
    minimizedAfterReturn:r.returned===null?null:!!r.returned,
    foreground:r.fg?'observed':coverage==='ended'?'not_observed':'unknown'};
}

export async function startWindowAudit(j) {
  const round=j.read().round;
  let lost=false,finished=false;
  function record(kind,data) {
    if(finished)return;
    try{j.recordWindow(round,kind,data);}catch{lost=true;}
  }
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',watcher],
    {windowsHide:true,stdio:['pipe','pipe','ignore']});
  const ready=Promise.withResolvers(),closed=Promise.withResolvers();
  let ended=false;
  child.stdin.on('error',()=>{lost=true;});
  child.on('error',()=>{lost=true;ready.resolve(null);});
  child.on('close',()=>{closed.resolve();ready.resolve(null);});
  const reader=createInterface({input:child.stdout,crlfDelay:Infinity});
  reader.on('line',line=>{
    try {
      const ev=JSON.parse(line);
      record(ev.kind,ev);
      if(ev.kind==='start'&&/^\d+$/.test(ev.window)&&Number.isSafeInteger(ev.pid))
        ready.resolve({window:ev.window,pid:ev.pid,minimized:ev.minimized});
      if(ev.kind==='end')ended=true;
    } catch {lost=true;}
  });
  const timeout=setTimeout(()=>ready.resolve(null),10000);
  const target=await ready.promise;
  clearTimeout(timeout);
  return {target,record,async stop(){
    child.stdin.end();
    const kill=setTimeout(()=>child.kill(),3000);
    await closed.promise;
    clearTimeout(kill);
    if(!ended||lost)record('unavailable');
    finished=true;
    try{return j.windowSummary(round);}finally{j.close();}
  }};
}
