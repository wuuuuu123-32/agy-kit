// Pure decision layer. All dates are milliseconds. Ignore untrusted text in deliverables.
export const limits = Object.freeze({first:300000, idle:240000, grace:30000, lease:60000, evidence:10000});

// Practical everyday policy for Gemini Desktop background auto-continue.
// Preserves identity/draft/anti-loop safety lines while removing overly strict friction gates.
export const PRACTICAL_CONTINUE_POLICY = Object.freeze({
  practical: true,
  anyPending: true,
  ignoreUserIdle: true,
  allowSilentStall: true,
  doubleCheckMs: 2000,
  maxContinues: 5,
  cooldownMs: 30000,
  fastGraceMs: 5000,
  silentIdleMs: 45000,
  silentConfirmMs: 20000,
});

function hasProgressSinceContinue(s) {
  return (Number.isFinite(s.continueBaselineOk) && s.ok > s.continueBaselineOk) ||
    (s.progress != null && s.progress !== s.continueBaselineProgress);
}

export function pendingReview(s) {
  if (!s.failed || !Array.isArray(s.marks) || s.marks.length!==s.total) return false;
  const soft=s.marks.filter(m=>m.kind==='failed' && m.reason==='missing_sections');
  return soft.length===s.failed && s.marks.some(m=>m.kind==='missing'||m.kind==='writing');
}

export function decide(s, now) {
  if (s.stop) return 'stopped';
  if (!s.valid || s.total<1 || s.total>12 || s.ok<0 || s.ok>s.total) return 'invalid';
  if (s.ok===s.total) return 'format_ready';
  // A complete pair with a missing section is reviewable. Observe the other
  // units without ever treating a malformed/lost pair as safe to resend.
  if (s.failed && !pendingReview(s)) return 'needs_review';
  if (s.intent==='reserved' || s.intent==='unknown') return 'send_unknown';
  if (!s.sentAt && !s.progress) return 'await_trigger';
  const last=Math.max(s.sentAt||0,s.progress||0,s.continuedAt||0,s.resumedFromSleepAt||0);
  if (now<last) return 'clock_skew';
  const grace = Number.isFinite(s.graceMs) && s.graceMs >= 0 ? s.graceMs : limits.grace;
  const ended=s.endAt && s.endAt>=last && now-s.endAt>=grace;
  if (!ended && now-last<(s.progress?limits.idle:limits.first)) return 'watch';
  if (s.writing) return 'partial_file';
  if (s.intent) {
    if (s.intent==='accepted' && (Number(s.continueMax)||1)>1 &&
        (Number(s.continueCount)||1)<Number(s.continueMax) &&
        hasProgressSinceContinue(s)) {
      return 'check_stall';
    }
    return 'resume_unresolved';
  }
  return 'check_stall';
}

// Only trusted, local UI adapters may provide evidence. Missing fields fail closed.
export function eligible(s, evidence, now, policy = null) {
  const e=evidence;
  if (policy?.practical === true) {
    const canIntent = !s.intent || s.intent==='accepted';
    if (decide(s,now)!=='check_stall' || s.ok>=s.total || s.failed || s.writing ||
        !canIntent || !s.binding || !s.round || !s.sentAt) return false;
    const required = ['auto','focusAllowed','unlocked','sameAccount','sameWindow',
      'sameConversation','draftEmpty','noNewMessages','notGenerating',
      'remainingConfirmed','quietOff','observerHealthy'];
    if (policy.ignoreUserIdle === false) required.push('userIdle');
    const disconnectOk = e?.explicitDisconnect===true ||
      (policy.allowSilentStall===true && e?.silentStall===true);
    return !!e && e.job===s.job && e.round===s.round && e.binding===s.binding &&
      Number.isFinite(e.at) && e.at<=now && now-e.at<=limits.evidence &&
      e.at>=Math.max(s.sentAt,s.progress||0) &&
      disconnectOk && required.every(k=>e[k]===true);
  }
  if (decide(s,now)!=='check_stall' || s.ok<1 || s.ok!==s.total-1 ||
      s.onlyLast!==true || s.intent || !s.binding || !s.round || !s.sentAt) return false;
  return !!e && e.job===s.job && e.round===s.round && e.binding===s.binding &&
    Number.isFinite(e.at) && e.at<=now && now-e.at<=limits.evidence &&
    e.at>=Math.max(s.sentAt,s.progress||0) &&
    ['auto','focusAllowed','unlocked','userIdle','sameAccount','sameWindow',
     'sameConversation','explicitDisconnect','draftEmpty','noNewMessages','notGenerating',
     'remainingConfirmed','quietOff','observerHealthy'].every(k=>e[k]===true);
}

// The caller provides a durable journal, not an in-memory flag. This interface
// deliberately has no live UI backend. Never retry an ambiguous delivery.
export async function continueOnce({read, probe, reserve, recheck, deliver, finish, delay, now=Date.now, policy=null}) {
  const practical = policy?.practical === true;
  const waitMs = practical ? Math.max(500, Number(policy.doubleCheckMs) || 2000) : 5000;
  const s=read();
  if (practical) {
    const canIntent = !s.intent || s.intent==='accepted';
    if (decide(s,now())!=='check_stall' || !canIntent || !s.binding || !s.sentAt ||
        s.ok>=s.total || s.failed || s.writing || !s.allowProbe) return 'hold';
  } else {
    if(decide(s,now())!=='check_stall' || s.intent || !s.binding || !s.sentAt ||
       s.ok<1 || !s.onlyLast || s.ok!==s.total-1 || !s.allowProbe) return 'hold';
  }
  const a=await probe();
  const dA = practical ? (a?.messageDigest || a?.domTextDigest || '') : (a?.messageDigest || '');
  if(!eligible(s,a,now(),policy) || !dA) return 'hold';
  await delay(waitMs);
  const t=read();
  if(!t.allowProbe || t.stop || t.job!==s.job || t.binding!==s.binding || t.round!==s.round ||
     t.progress!==s.progress || (practical && t.ok!==s.ok)) return 'hold';
  const b=await probe();
  const dB = practical ? (b?.messageDigest || b?.domTextDigest || '') : (b?.messageDigest || '');
  if(!eligible(t,b,now(),policy) || b.at-a.at<waitMs || !dB || dB!==dA ||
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
