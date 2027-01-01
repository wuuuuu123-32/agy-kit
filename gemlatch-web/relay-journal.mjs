import {recordWindow,windowSummary} from './relay-window-audit.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {decide, limits} from './relay-policy.mjs';

const OUTBOX_KINDS = new Set([
  'check_stall',
  'partial_file',
  'needs_review',
  'format_ready',
  'send_unknown',
  'resume_unresolved',
  'observer_error',
  'stopped',
  'expired',
  'invalid',
]);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function buildNoticeEnvelope({namespace = 'local', job, round, rev, at, kind, ok, total}) {
  if (!OUTBOX_KINDS.has(kind)) return null;
  const subject = sha256(JSON.stringify([namespace, job, round]));
  const key = sha256(JSON.stringify([subject, rev, kind]));
  return {
    schema: 'relay.notice.v1',
    subject,
    key,
    revision: rev,
    kind,
    observedAt: at,
    formatOk: ok,
    total,
    contentVerified: false,
  };
}

export function summary(s, now=Date.now()) {
  const state=s.state;
  const stale=now-s.beat>=limits.lease || now<s.beat;
  return {job:s.job,state,monitor:s.owner?(stale?'stale':'live'):'offline',
    total:s.total,formatOk:s.ok,files:s.files,receipts:s.receipts,failed:s.failed,
    pending:s.total-s.ok,progressAt:s.progress,beat:s.beat,revision:s.rev,
    intent:s.intent||null,binding:s.binding||null,contentVerified:false,promotedByMonitor:false};
}

// Single writer at a time. Slow IO occurs outside the SQLite transaction.
// rev fences stale reads, owner fences a suspended worker after takeover.
export function journal(file,job,{readOnly=false,clock=Date.now,namespace='local'}={}) {
  const db=new DatabaseSync(file,{readOnly,timeout:3000});
  if(!readOnly) db.exec(`
    CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS window_events (
      round TEXT,at INTEGER,kind TEXT,minimized INTEGER,foreground INTEGER,restored INTEGER,before_min INTEGER,before_fg INTEGER
    );
    CREATE TABLE IF NOT EXISTS events (rev INTEGER PRIMARY KEY, at INTEGER, kind TEXT, ok INTEGER);
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT UNIQUE NOT NULL,
      job TEXT NOT NULL,
      round TEXT NOT NULL,
      rev INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      acked_at INTEGER DEFAULT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_window_events_round_at ON window_events (round, at);
  `);
  function hasOutboxTable() {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox'").get();
    return Boolean(row);
  }
  function read(){
    const row=db.prepare('SELECT body FROM state WHERE id=1').get();
    if(!row)return null;
    const s=JSON.parse(row.body);
    if(s.job!==job)throw Error('wrong_job');
    return s;
  }
  function enqueueNotice(next, now) {
    if (!OUTBOX_KINDS.has(next.state)) return;
    const notice = buildNoticeEnvelope({
      namespace,
      job: next.job,
      round: next.round,
      rev: next.rev,
      at: now,
      kind: next.state,
      ok: next.ok,
      total: next.total,
    });
    if (!notice) return;
    const dedupeKey = sha256(JSON.stringify([next.job, next.round, next.rev, next.state]));
    db.prepare(`
      INSERT OR IGNORE INTO outbox (dedupe_key, job, round, rev, kind, payload, created_at, acked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(dedupeKey, next.job, next.round, next.rev, next.state, JSON.stringify(notice), now);
  }
  function tx(update) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const s=read();
      const now=clock();
      const next=update(s?structuredClone(s):null,now);
      if(next) {
        next.rev=(s?.rev||0)+1;
        db.prepare('INSERT OR REPLACE INTO state VALUES(1,?)').run(JSON.stringify(next));
        if(s?.state!==next.state || s?.ok!==next.ok || s?.intent!==next.intent || s?.owner!==next.owner) {
          db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(next.rev,now,next.state,next.ok);
        }
        if(s?.state!==next.state) {
          enqueueNotice(next, now);
        }
      }
      db.exec('COMMIT');
      return next||null;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  const active=(s,id,t)=>s && s.owner===id && !!id && !s.stop && t>=s.beat && t-s.beat<limits.lease;
  return {
    recordWindow:(round,kind,data)=>recordWindow(db,round,kind,data),
    windowSummary:round=>windowSummary(db,round),
    read,close:()=>db.close(),
    events:()=>db.prepare('SELECT * FROM events ORDER BY rev DESC LIMIT 20').all(),
    outbox({onlyPending=true, limit=50}={}) {
      if (!hasOutboxTable()) return [];
      const lim = Math.max(1, Math.min(200, Number(limit) || 50));
      const rows = onlyPending
        ? db.prepare('SELECT id, dedupe_key, job, round, rev, kind, payload, created_at, acked_at FROM outbox WHERE acked_at IS NULL ORDER BY id ASC LIMIT ?').all(lim)
        : db.prepare('SELECT id, dedupe_key, job, round, rev, kind, payload, created_at, acked_at FROM outbox ORDER BY id ASC LIMIT ?').all(lim);
      return rows.map((r) => ({...r, payload: JSON.parse(r.payload)}));
    },
    ackOutbox(dedupeKey) {
      if (readOnly || !hasOutboxTable()) return false;
      const res = db.prepare('UPDATE outbox SET acked_at=? WHERE dedupe_key=? AND acked_at IS NULL').run(clock(), String(dedupeKey));
      return Number(res?.changes || 0) > 0;
    },
    claim(round,total,owner=randomUUID()){
      return tx((s,t)=>{
        if(s && (s.stop || s.round!==round || s.total!==total || (s.owner&&t-s.beat<limits.lease)))return null;
        return {...(s||{job,round,total,ok:0,files:0,receipts:0,failed:0,progress:null,
          created:t,intent:null}),owner,beat:t,state:'starting'};
      });
    },
    bindSession(owner, bindingMeta) {
      return tx((s,t)=>{
        if(!active(s,owner,t) || !bindingMeta || typeof bindingMeta !== 'string') return null;
        if(s.binding && s.binding !== bindingMeta) return null;
        return {...s, binding: bindingMeta, beat: t};
      });
    },
    markWakeRescan(owner, at = null) {
      return tx((s,t)=>{
        // 休眠通常会超过 60s 租约；只要仍由同一 owner 持有且未 stop、未发生时钟回退，允许唤醒后重新续期并重置停滞计时。
        if(!s || s.owner!==owner || !owner || s.stop || t<s.beat) return null;
        const ts = Number.isFinite(at) ? at : t;
        return {...s, resumedFromSleepAt: ts, beat: t};
      });
    },
    rebindRound(newRound, total) {
      return tx((s,t)=>{
        if(!s || s.stop || !newRound || s.round === newRound) return null;
        const history = Array.isArray(s.intent_history) ? [...s.intent_history] : [];
        if(s.intent || s.ticket) {
          history.push({round: s.round, intent: s.intent || null, ticket: s.ticket || null, archivedAt: t});
        }
        return {
          ...s,
          round: newRound,
          total,
          owner: null,
          files: 0,
          receipts: 0,
          failed: 0,
          marks: [],
          writing: false,
          valid: true,
          onlyLast: false,
          sentAt: null,
          endAt: null,
          continuedAt: null,
          continueCount: 0,
          continueBaselineOk: null,
          continueBaselineProgress: null,
          graceMs: null,
          resumedFromSleepAt: null,
          sessionMeta: null,
          progress: null,
          intent: null,
          ticket: null,
          intent_history: history,
          state: 'await_trigger',
          beat: t,
        };
      });
    },
    sample(owner,rev,sample){
      return tx((s,t)=>{
        if(!active(s,owner,t)||s.rev!==rev)return null;
        if(sample.changed)s.progress=t;
        const {ok,files,receipts,failed,onlyLast,writing,valid,marks}=sample;
        Object.assign(s,{ok,files,receipts,failed,onlyLast,writing,valid,marks,beat:t});
        s.state=decide(s,t);
        if(['format_ready','invalid'].includes(s.state))s.owner=null;
        return s;
      });
    },
    signal(kind,round,opts={}){
      return tx((s,t)=>{
        if(!s||s.round!==round||s.stop||!s.owner)return null;
        if(kind==='stop'){s.stop=true;s.owner=null;s.state='stopped';}
        else if(kind==='sent'&&!s.sentAt){
          s.sentAt=t;
          if(typeof opts.binding === 'string' && opts.binding) s.binding = opts.binding;
          if(opts.sessionMeta && typeof opts.sessionMeta === 'object'){
            const sm = opts.sessionMeta;
            const clean = {};
            if(typeof sm.windowId === 'string' && /^\d+$/.test(sm.windowId)) clean.windowId = sm.windowId;
            if(Number.isSafeInteger(sm.pid) && sm.pid > 0) clean.pid = sm.pid;
            if(typeof sm.appInstance === 'string' && /^[\d:]{1,40}$/.test(sm.appInstance)) clean.appInstance = sm.appInstance;
            if(typeof sm.conversationHash === 'string' && /^[a-f0-9]{64}$/i.test(sm.conversationHash)) clean.conversationHash = sm.conversationHash.toLowerCase();
            if(typeof sm.accountUiHash === 'string' && /^[a-f0-9]{64}$/i.test(sm.accountUiHash)) clean.accountUiHash = sm.accountUiHash.toLowerCase();
            if(typeof sm.rootChip === 'string' && /^agy-desktop-[a-z0-9_-]{4,}$/i.test(sm.rootChip)) clean.rootChip = sm.rootChip;
            if(Object.keys(clean).length > 0) s.sessionMeta = clean;
          }
        }
        else if(kind==='session_meta'&&s.sentAt&&!s.sessionMeta?.conversationHash){
          if(opts.sessionMeta && typeof opts.sessionMeta.conversationHash === 'string' && /^[a-f0-9]{64}$/i.test(opts.sessionMeta.conversationHash)){
            const cur = s.sessionMeta && typeof s.sessionMeta === 'object' ? {...s.sessionMeta} : {};
            cur.conversationHash = opts.sessionMeta.conversationHash.toLowerCase();
            if(typeof opts.sessionMeta.accountUiHash === 'string' && /^[a-f0-9]{64}$/i.test(opts.sessionMeta.accountUiHash)) {
              cur.accountUiHash = opts.sessionMeta.accountUiHash.toLowerCase();
            }
            s.sessionMeta = cur;
          } else return null;
        }
        else if(kind==='ended'&&s.sentAt&&(!s.endAt||s.endAt<Math.max(s.progress||0,s.continuedAt||0))){
          // 若请求显式标记未绑定全局信号，或会话已绑定且信号绑定不匹配，一律拒收
          if(opts.scoped === false) return null;
          if(s.binding && opts.binding !== s.binding) return null;
          if(!s.binding && opts.binding) return null;
          s.endAt=t;
          if(Number.isSafeInteger(opts.graceMs)&&opts.graceMs>=1000&&opts.graceMs<=limits.grace){
            s.graceMs=opts.graceMs;
          }
        }
        else return null;
        return s;
      });
    },
    release(owner,state='expired'){
      return tx(s=>s?.owner===owner&&owner?{...s,owner:null,state}:null);
    },
    // Host must authenticate the supplied binding and obtain current policy
    // outside SQLite. A ticket is never cleared by a restart or timeout.
    reserve(owner,expected,opts={}){
      const ticket=randomUUID();
      return tx((s,t)=>{
        if(!active(s,owner,t)||s.rev!==expected.rev||s.round!==expected.round||decide(s,t)!=='check_stall')return null;
        if(opts?.practical===true){
          if(s.ok>=s.total||s.failed||s.writing)return null;
          if(s.intent&&s.intent!=='accepted')return null;
          const maxC=Math.max(1,Math.min(10,Number(opts.maxContinues)||5));
          const prevCount=Number(s.continueCount)||0;
          if(s.intent==='accepted'){
            const progressed=(Number.isFinite(s.continueBaselineOk)&&s.ok>s.continueBaselineOk)||
              (s.progress!=null&&s.progress!==s.continueBaselineProgress);
            if(prevCount>=maxC||!progressed)return null;
          }
          return {
            ...s,
            ticket,
            intent:'reserved',
            state:'send_unknown',
            continueMax:maxC,
            pendingContinueBaselineOk:s.ok,
            pendingContinueBaselineProgress:s.progress??null,
          };
        }
        if(s.intent||!s.onlyLast||s.ok<1||s.ok!==s.total-1)return null;
        return {...s,ticket,intent:'reserved',state:'send_unknown'};
      })?.ticket||null;
    },
    current(owner,ticket){
      const s=read();
      return active(s,owner,clock())&&s.ticket===ticket&&s.intent==='reserved';
    },
    finish(owner,ticket,outcome){
      return tx((s,t)=>{
        if(!active(s,owner,t)||s.ticket!==ticket||s.intent!=='reserved')return null;
        // 'blocked' can only originate before deliver(). Preserve earlier
        // accepted attempts and keep scanning files. Unknown stays frozen.
        if(outcome==='blocked'){
          return {...s,intent:s.continuedAt?'accepted':null,ticket:null,
            pendingContinueBaselineOk:null,pendingContinueBaselineProgress:null,
            state:'watch'};
        }
        const accepted=outcome==='accepted';
        if(accepted){
          return {
            ...s,
            intent:'accepted',
            continuedAt:t,
            continueCount:(Number(s.continueCount)||0)+1,
            continueBaselineOk:Number.isFinite(s.pendingContinueBaselineOk)?s.pendingContinueBaselineOk:s.ok,
            continueBaselineProgress:s.pendingContinueBaselineProgress!==undefined?s.pendingContinueBaselineProgress:(s.progress??null),
            pendingContinueBaselineOk:null,
            pendingContinueBaselineProgress:null,
            endAt:null,
            graceMs:null,
            state:'watch',
          };
        }
        return {...s,intent:'unknown',continuedAt:null,
          pendingContinueBaselineOk:null,pendingContinueBaselineProgress:null,
          state:'send_unknown'};
      });
    }
  };
}
