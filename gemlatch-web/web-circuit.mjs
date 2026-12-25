// 无头 Web 备用通道快熔断器与人工接管隔离模块（零外部依赖）。
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_WEB_COOLDOWN_MS = 30 * 60 * 1000; // 30 分钟
const TRIP_REASONS = new Set([
  'no_progress_timeout',
  'empty_response_shell',
  'waiting_response',
  'rate_limited',
  'auth_required',
  'escalated_shared:no_progress_timeout',
  'web_ttft_timeout',
]);

function writeJsonAtomic(filePath, obj) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    renameSync(tmp, abs);
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function getWebCircuitState(stateFile, { nowMs = Date.now(), cooldownMs = DEFAULT_WEB_COOLDOWN_MS } = {}) {
  if (!stateFile || !existsSync(stateFile)) {
    return { state: 'closed', opened_at_ms: null, cooldown_until_ms: null, last_reason: '', trip_count: 0 };
  }
  try {
    const raw = readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, '');
    const st = JSON.parse(raw);
    if (st.state === 'open' && Number.isFinite(st.cooldown_until_ms) && nowMs >= st.cooldown_until_ms) {
      return { ...st, state: 'half_open' };
    }
    return {
      state: st.state || 'closed',
      opened_at_ms: st.opened_at_ms ?? null,
      cooldown_until_ms: st.cooldown_until_ms ?? null,
      last_reason: String(st.last_reason || ''),
      trip_count: Number(st.trip_count) || 0,
    };
  } catch {
    return { state: 'closed', opened_at_ms: null, cooldown_until_ms: null, last_reason: '', trip_count: 0 };
  }
}

export function canEnterWebCircuit(stateFile, { nowMs = Date.now(), cooldownMs = DEFAULT_WEB_COOLDOWN_MS } = {}) {
  const st = getWebCircuitState(stateFile, { nowMs, cooldownMs });
  if (st.state === 'open') {
    return {
      allowed: false,
      state: 'open',
      reason: 'web_circuit_open',
      last_reason: st.last_reason,
      retry_after_ms: Math.max(0, (st.cooldown_until_ms || nowMs) - nowMs),
    };
  }
  if (st.state === 'half_open') {
    return { allowed: true, state: 'half_open', reason: 'half_open_single_probe', retry_after_ms: 0 };
  }
  return { allowed: true, state: 'closed', reason: 'ok', retry_after_ms: 0 };
}

export function recordWebCircuitOutcome(stateFile, {
  ok = false,
  reason = '',
  detailReason = '',
  nowMs = Date.now(),
  cooldownMs = DEFAULT_WEB_COOLDOWN_MS,
} = {}) {
  if (!stateFile) return null;
  const cur = getWebCircuitState(stateFile, { nowMs, cooldownMs });
  let next;
  if (ok) {
    next = {
      state: 'closed',
      opened_at_ms: null,
      cooldown_until_ms: null,
      last_reason: '',
      trip_count: 0,
      updated_at: new Date(nowMs).toISOString(),
    };
  } else {
    const r = String(reason || '').trim();
    const d = String(detailReason || '').trim();
    const shouldTrip = TRIP_REASONS.has(r) || TRIP_REASONS.has(d) || cur.state === 'half_open';
    if (shouldTrip) {
      next = {
        state: 'open',
        opened_at_ms: nowMs,
        cooldown_until_ms: nowMs + Math.max(1000, Number(cooldownMs) || DEFAULT_WEB_COOLDOWN_MS),
        last_reason: d || r || 'web_ttft_timeout',
        trip_count: (Number(cur.trip_count) || 0) + 1,
        updated_at: new Date(nowMs).toISOString(),
      };
    } else {
      next = { ...cur, last_reason: d || r || cur.last_reason, updated_at: new Date(nowMs).toISOString() };
    }
  }
  writeJsonAtomic(stateFile, next);
  return next;
}

// 人工明确决定把挂起的 Web 任务转交 Desktop 时，撤销原 Web attempt 的自动发布权。
export function markWebJobSupersededByDesktop(webJobMeta, desktopJobId) {
  if (!webJobMeta || typeof webJobMeta !== 'object') {
    throw new Error('invalid_web_job_meta');
  }
  if (!desktopJobId || typeof desktopJobId !== 'string') {
    throw new Error('missing_desktop_job_id');
  }
  return {
    ...webJobMeta,
    status: 'web_result_unknown',
    auto_publish_allowed: false,
    superseded_by_desktop: desktopJobId,
    superseded_at: new Date().toISOString(),
  };
}
