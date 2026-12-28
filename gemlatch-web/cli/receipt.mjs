// GemLatch 短回执脱敏、错误分类与字节预算裁剪（单目录自包含，零外部依赖）
// 从 gemlatch-cli.mjs 抽取，保持原有行为与导出签名完全一致。

export function redactText(input, maxLen = 240) {
  let s = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '<email>');
  s = s.replace(/https?:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|io|dev)\S*/gi, '<ngrok-url>');
  s = s.replace(/(?:ghp_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{10,})/g, '<secret>');
  s = s.replace(/[A-Za-z]:\\(?:Users|Windows|Program Files|AppData)[^\s"',;)]*/gi, '<path>');
  s = s.replace(/\/(?:Users|home)\/[^\s"',;)]*/g, '<path>');
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

export function sanitizeDetail(raw) {
  if (raw == null) return { error_reason: '', detail: '', hint: '' };
  const rawStr = typeof raw === 'string' ? raw.trim() : JSON.stringify(raw);
  if (!rawStr) return { error_reason: '', detail: '', hint: '' };
  let errorReason = '';
  let hint = '';
  let parsed = null;
  try {
    parsed = typeof raw === 'object' ? raw : JSON.parse(rawStr);
  } catch {
    const start = rawStr.indexOf('{');
    const end = rawStr.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(rawStr.slice(start, end + 1)); } catch {}
    }
  }
  if (parsed && typeof parsed === 'object') {
    const cand = String(parsed.reason || parsed.error_reason || parsed.error || '').trim();
    if (/^[a-z0-9_.:-]{2,64}$/i.test(cand)) errorReason = cand;
    if (typeof parsed.hint === 'string' && parsed.hint.trim()) {
      hint = redactText(parsed.hint, 160);
    }
  }
  const detail = redactText(rawStr, 240);
  if (!errorReason && /^(quiet_proxy_unavailable|quiet_profile_busy|not_logged_in|model_option_missing|model_button_not_found|prepare_timeout)\b/i.test(detail)) {
    errorReason = detail.split(/[\s:]/)[0];
  }
  return { error_reason: errorReason, detail, hint };
}

export function formatShortReceiptWith(res, classifyErrorCode) {
  if (!res || typeof res !== 'object') return res;
  const maxBytes = res.ok === false ? 4095 : 1023;
  const job = res.job_id || res.job?.job_id || res.jobId || (typeof res.job === 'string' ? res.job : null);
  const status = res.status || res.state || res.job?.status || null;
  const reason = res.error || res.reason || res.error_reason || res.error_code || res.job?.error_reason;
  const recovery = typeof classifyErrorCode === 'function'
    ? classifyErrorCode(status, typeof reason === 'string' ? reason : reason?.code)
    : null;
  const action = res.next_action || res.job?.next_action || recovery?.action;
  const blocked = Boolean(
    res.neverRedispatch || res.never_redispatch || res.forbid_redispatch ||
    res.job?.forbid_redispatch || res.exit_code === 22 || res.job?.exit_code === 22 ||
    action === 'forbid_redispatch' || recovery?.code === 'send_unknown',
  );
  const rawError = typeof reason === 'string' ? reason : reason?.code || reason?.message;
  const error = rawError ? redactText(rawError, 240) : null;
  const base = {
    ok: Boolean(res.ok),
    job: typeof job === 'string' ? job : null,
    status: typeof status === 'string' ? status : null,
    backend: res.backend || res.job?.backend || null,
    mode: res.mode || res.job?.mode || null,
    monitor: res.monitor || null,
    watch_state: res.watch_state || null,
    total: res.total_units ?? res.totalUnits ?? res.unit_count ?? res.total ?? null,
    received: res.received_units ?? res.receivedUnits ?? null,
    format_ok: res.format_ok_units ?? res.formatOkUnits ?? res.formatOk ?? null,
    promoted: res.promoted_units ?? res.promotedUnits ?? null,
    retrieved: res.retrieved_units ?? res.retrievedUnits ?? null,
    failed: res.failed_units ?? res.failedUnits ?? res.failed ?? null,
    content_verified: false,
    reused: Boolean(res.reused || res.reusedJob),
    relay_cleaned: res.relay_cleaned ?? res.relayCleaned ?? null,
    error,
    never_redispatch: blocked,
    truncated: Boolean(rawError && String(rawError).length > 240),
  };
  if (typeof action === 'string' && /^[a-z_]{1,64}$/.test(action)) base.next_action = action;
  if (res.can_recover === true || res.job?.can_recover === true) base.can_recover = true;
  if (res.trigger_text && !res.reused && !res.reusedJob) base.trigger = res.trigger_text;
  if (res.resume_trigger_text) base.resume_trigger = res.resume_trigger_text;
  let encoded = JSON.stringify(base);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return base;
  base.truncated = true;
  if (base.error) base.error = String(base.error).slice(0, 120);
  if (base.trigger) delete base.trigger;
  if (base.resume_trigger) delete base.resume_trigger;
  encoded = JSON.stringify(base);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return base;
  return {
    ok: Boolean(res.ok),
    job: base.job && /^[a-z0-9_-]{1,128}$/i.test(base.job) ? base.job : null,
    status: base.status && /^[a-z0-9_-]{1,64}$/i.test(base.status) ? base.status : null,
    error: base.error ? base.error.slice(0, 60) : null,
    next_action: base.next_action,
    can_recover: base.can_recover,
    never_redispatch: blocked,
    content_verified: false,
    truncated: true,
  };
}
