// Stage 3 (Unit E3)：Codex 显式额度查询（零 thread/turn 创建，严格按真实时长识别窗口，跨账号缓存隔离）
import { canonicalizeWorkspace } from './evidence.mjs';
import { saltedHash } from './crypto.mjs';
import { createConnectedClient, resolveRuntimeCandidate } from './runtime.mjs';

const QUOTA_CACHE_TTL_MS = 60 * 1000;
const quotaCache = new Map(); // key: `${accountHash}::${workspaceKey || 'global'}`

function formatLocalWithOffset(unixSec, timezoneOffsetMinutes) {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return { resetsAt: null, resetsAtLocal: 'unknown', resetsAtMs: null };
  const ms = Math.round(unixSec * 1000);
  const offsetMins = Number.isFinite(timezoneOffsetMinutes) ? timezoneOffsetMinutes : -new Date(ms).getTimezoneOffset();
  const shifted = new Date(ms + offsetMins * 60 * 1000);
  const iso = shifted.toISOString().replace('Z', '');
  const sign = offsetMins >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMins);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return { resetsAt: unixSec, resetsAtLocal: `${iso.slice(0, 19)}${sign}${hh}:${mm}`, resetsAtMs: ms };
}

function normalizeWindow(win, timezoneOffsetMinutes) {
  const mins = Number(win?.windowDurationMins);
  const hasValidMins = Number.isFinite(mins) && mins > 0;
  let windowLabel = 'unknown_duration';
  if (hasValidMins) {
    if (mins === 300) windowLabel = '5h';
    else if (mins === 10080) windowLabel = '7d';
    else windowLabel = `${mins}m`;
  }
  const usedRaw = win?.usedPercent;
  const usedValid = typeof usedRaw === 'number' && Number.isFinite(usedRaw) && usedRaw >= 0 && usedRaw <= 100;
  const usedPercent = usedValid ? usedRaw : null;
  const remainingPercent = usedValid ? Math.round((100 - usedRaw) * 100) / 100 : null;
  const reset = formatLocalWithOffset(Number(win?.resetsAt), timezoneOffsetMinutes);
  return {
    windowDurationMins: hasValidMins ? mins : null,
    windowLabel,
    usedPercent,
    remainingPercent,
    resetsAt: reset.resetsAt,
    resetsAtLocal: reset.resetsAtLocal,
    resetsAtMs: reset.resetsAtMs,
  };
}

function extractGroupWindows(group, timezoneOffsetMinutes) {
  const rawWindows = [];
  if (Array.isArray(group?.windows)) {
    rawWindows.push(...group.windows);
  } else {
    if (group?.primary) rawWindows.push(group.primary);
    if (group?.secondary) rawWindows.push(group.secondary);
  }
  return rawWindows.filter((w) => w && typeof w === 'object').map((w) => normalizeWindow(w, timezoneOffsetMinutes));
}

/**
 * 严格按真实 windowDurationMins 识别窗口（300->5h, 10080->7d, 缺失->unknown_duration）。
 * 严禁按数组位置猜测 5h/7d，严禁将多窗口相加。
 */
export function parseRateLimitsPayload(raw = {}, {
  observedAt = new Date().toISOString(),
  source = 'account/rateLimits/read',
  timezoneOffsetMinutes = null,
} = {}) {
  const byId = raw?.rateLimitsByLimitId;
  const seenIds = new Set();
  const groups = [];

  const pushGroup = (limitId, groupObj) => {
    const id = String(limitId || groupObj?.limitId || 'default');
    if (seenIds.has(id)) return;
    seenIds.add(id);
    const windows = extractGroupWindows(groupObj, timezoneOffsetMinutes);
    groups.push({
      limitId: id,
      limitName: groupObj?.limitName ? String(groupObj.limitName) : id,
      windows,
    });
  };

  if (Array.isArray(byId) && byId.length > 0) {
    for (const item of byId) pushGroup(item?.limitId, item);
  } else if (byId && typeof byId === 'object' && Object.keys(byId).length > 0) {
    for (const [k, v] of Object.entries(byId)) pushGroup(k, v);
  } else if (raw?.rateLimits && typeof raw.rateLimits === 'object') {
    pushGroup(raw.rateLimits.limitId || 'default', raw.rateLimits);
  }

  let earliestResetMs = null;
  for (const g of groups) {
    for (const w of g.windows) {
      if (w.resetsAtMs !== null && (earliestResetMs === null || w.resetsAtMs < earliestResetMs)) {
        earliestResetMs = w.resetsAtMs;
      }
    }
  }

  return {
    source,
    observedAt,
    groups,
    earliestResetMs,
    windowsSummed: false,
    scheduledResetNote: '仅反映常规计划重置时间，临时活动或额外额度未单独确认（未知）。',
    otherChannels: {
      agyCli: { status: 'unknown', reason: 'cli_not_verified' },
      geminiDesktop: { status: 'unknown', reason: 'no_official_quota_source' },
    },
  };
}

export function clearQuotaCacheForTests() {
  quotaCache.clear();
}

export async function queryCodexQuota({ workspace = null, useCache = true } = {}) {
  const ws = workspace ? canonicalizeWorkspace(workspace) : null;
  const runtime = resolveRuntimeCandidate({ workspace: ws?.realPath || null });
  const client = createConnectedClient(runtime);
  const nowMs = Date.now();
  const observedAt = new Date(nowMs).toISOString();

  let accountHash = null;
  try {
    await client.initialize();
    const accountResp = await client.call('account/read', { refreshToken: false });
    const acct = accountResp?.account || accountResp || {};
    const authType = acct.type || 'chatgpt';
    const seed = accountResp?.userId || acct.userId || acct.accountId || `${authType}:${acct.workspaceName || 'default'}`;
    accountHash = saltedHash(`acct:${authType}:${seed}`);
    const cacheKey = `${accountHash}::${ws?.workspaceKey || 'global'}`;

    if (useCache && quotaCache.has(cacheKey)) {
      const cached = quotaCache.get(cacheKey);
      const ttlFresh = nowMs - cached.cachedAtMs < QUOTA_CACHE_TTL_MS;
      const beforeReset = cached.data.earliestResetMs === null || nowMs < cached.data.earliestResetMs;
      if (ttlFresh && beforeReset) {
        return {
          ok: true,
          status: 'cached',
          stale: false,
          refreshFailed: false,
          cached: true,
          threadsCreated: 0,
          turnsCreated: 0,
          accountHashShort: accountHash.slice(0, 8),
          ...cached.data,
        };
      }
    }

    try {
      const raw = await client.call('account/rateLimits/read', {});
      const parsed = parseRateLimitsPayload(raw, { observedAt, source: 'account/rateLimits/read' });
      quotaCache.set(cacheKey, { cachedAtMs: nowMs, data: parsed });
      return {
        ok: true,
        status: 'fresh',
        stale: false,
        refreshFailed: false,
        cached: false,
        threadsCreated: 0,
        turnsCreated: 0,
        accountHashShort: accountHash.slice(0, 8),
        ...parsed,
      };
    } catch (rpcErr) {
      const reason = rpcErr?.message || rpcErr?.code || 'rate_limits_unavailable';
      const old = quotaCache.get(cacheKey);
      if (old) {
        // 刷新失败绝不推算恢复 100%，仅同账号保留旧快照并标 stale
        return {
          ok: false,
          status: 'stale',
          stale: true,
          refreshFailed: true,
          cached: true,
          reason,
          threadsCreated: 0,
          turnsCreated: 0,
          accountHashShort: accountHash.slice(0, 8),
          previousSnapshot: old.data,
          groups: [],
          remainingPercent: null,
          observedAt,
          otherChannels: old.data.otherChannels,
          scheduledResetNote: old.data.scheduledResetNote,
        };
      }
      return {
        ok: false,
        status: 'unknown',
        stale: false,
        refreshFailed: true,
        cached: false,
        reason,
        threadsCreated: 0,
        turnsCreated: 0,
        accountHashShort: accountHash.slice(0, 8),
        groups: [],
        remainingPercent: null,
        observedAt,
        otherChannels: {
          agyCli: { status: 'unknown', reason: 'cli_not_verified' },
          geminiDesktop: { status: 'unknown', reason: 'no_official_quota_source' },
        },
      };
    }
  } finally {
    await client.close();
  }
}
