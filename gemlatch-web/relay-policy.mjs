// Pure decision layer. All dates are milliseconds. Ignore untrusted text in deliverables.
export const limits = Object.freeze({first:300000, idle:240000, grace:30000, lease:60000, evidence:10000});
export function decide(s, now) {
  if (s.stop) return 'stopped';
  if (!s.valid || s.total<1 || s.total>12 || s.ok<0 || s.ok>s.total) return 'invalid';
  if (s.ok===s.total) return 'format_ready';
  if (s.failed) return 'needs_review';
  if (s.intent==='reserved' || s.intent==='unknown') return 'send_unknown';
  if (!s.sentAt && !s.progress) return 'await_trigger';
  const last=Math.max(s.sentAt||0,s.progress||0,s.continuedAt||0,s.resumedFromSleepAt||0);
  if (now<last) return 'clock_skew';
  const ended=s.endAt && s.endAt>=last && now-s.endAt>=limits.grace;
  if (!ended && now-last<(s.progress?limits.idle:limits.first)) return 'watch';
  if (s.writing) return 'partial_file';
  if (s.intent) return 'resume_unresolved';
  return 'check_stall';
}

// Only trusted, local UI adapters may provide evidence. Missing fields fail closed.
export function eligible(s, evidence, now) {
  if (decide(s,now)!=='check_stall' || s.ok<1 || s.ok!==s.total-1 ||
      s.onlyLast!==true || s.intent || !s.binding || !s.round || !s.sentAt) return false;
  const e=evidence;
  return !!e && e.job===s.job && e.round===s.round && e.binding===s.binding &&
    Number.isFinite(e.at) && e.at<=now && now-e.at<=limits.evidence &&
    e.at>=Math.max(s.sentAt,s.progress||0) &&
    ['auto','focusAllowed','unlocked','userIdle','sameAccount','sameWindow',
     'sameConversation','explicitDisconnect','draftEmpty','noNewMessages','notGenerating',
     'remainingConfirmed','quietOff','observerHealthy'].every(k=>e[k]===true);
}

// The caller provides a durable journal, not an in-memory flag. This interface
// deliberately has no live UI backend. Never retry an ambiguous delivery.
export async function continueOnce({read, probe, reserve, recheck, deliver, finish, delay, now=Date.now}) {
  const s=read();
  if(decide(s,now())!=='check_stall' || s.intent || !s.binding || !s.sentAt ||
     s.ok<1 || !s.onlyLast || s.ok!==s.total-1 || !s.allowProbe) return 'hold';
  const a=await probe();
  if(!eligible(s,a,now()) || !a.messageDigest) return 'hold';
  await delay(5000);
  const t=read();
  if(!t.allowProbe || t.stop || t.job!==s.job || t.binding!==s.binding || t.round!==s.round || t.progress!==s.progress) return 'hold';
  const b=await probe();
  if(!eligible(t,b,now()) || b.at-a.at<5000 || b.messageDigest!==a.messageDigest ||
     b.binding!==a.binding || b.job!==a.job) return 'hold';
  const ticket=reserve(t,b);
  if(!ticket) return 'held_by_other';
  let result='unknown';
  try {
    if(!await recheck(ticket,b)) result='blocked';
    else if(await deliver('继续',ticket)===true) result='accepted';
  } finally {
    finish(ticket,result);
  }
  return result;
}
