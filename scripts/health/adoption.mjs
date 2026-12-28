// 当前安装批次生效证据核验（严格区分 installed / loaded / invoked / succeeded / not_ready / unverified）
// 历史调用、测试/模拟事件、--help、失败、时间不明与未配对记录均不得计入 succeeded。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const isKnownStr = (x) => typeof x === 'string' && x.trim().length > 0;

/**
 * 对同一安装批次的事件流做严格配对：
 * - 不信任任何事件自带的 paired: true 自报标记，一律依据事件流重新配对；
 * - 若传入 updatedAt / now，则 invoke 与 result 都必须落在 [updatedAt, now] 窗口内；
 * - result 必须存在同一 (moduleId, installId, buildId, callId) 的前置 invoke（invoke.at <= result.at）。
 */
export function pairProductionEvents(events = [], { updatedAt = null, now = null } = {}) {
  const hasWindow = Number.isSafeInteger(updatedAt) && Number.isSafeInteger(now);
  const inWindow = (at) => Number.isSafeInteger(at) && (!hasWindow || (at >= updatedAt && at <= now));
  const invokes = new Map();
  for (const e of events) {
    if (!e || e.type !== 'invoke') continue;
    if (![e.moduleId, e.installId, e.buildId, e.callId].every(isKnownStr)) continue;
    if (!inWindow(e.at) || e.synthetic !== false || e.purpose !== 'production') continue;
    if (e.isHelp === true) continue;
    const key = `${e.moduleId}|${e.installId}|${e.buildId}|${e.callId}`;
    const prev = invokes.get(key);
    if (prev === undefined || e.at < prev) invokes.set(key, e.at);
  }
  return events.map((e) => {
    if (!e || e.type !== 'result') return e;
    if (![e.moduleId, e.installId, e.buildId, e.callId].every(isKnownStr)) return { ...e, paired: false };
    if (!inWindow(e.at) || e.synthetic !== false || e.purpose !== 'production' || e.isHelp === true) {
      return { ...e, paired: false };
    }
    const key = `${e.moduleId}|${e.installId}|${e.buildId}|${e.callId}`;
    const invAt = invokes.get(key);
    const validPair = Number.isSafeInteger(invAt) && invAt <= e.at;
    return { ...e, paired: validPair };
  });
}

export function adoption({ ready, installId, buildId, updatedAt, moduleId, now }, events = []) {
  if (ready !== true) return 'not_ready';
  if (
    ![installId, buildId, moduleId].every(isKnownStr) ||
    !Number.isSafeInteger(updatedAt) ||
    !Number.isSafeInteger(now) ||
    updatedAt > now
  ) {
    return 'unverified';
  }
  const normalized = pairProductionEvents(Array.isArray(events) ? events : [], { updatedAt, now });
  let best = 0;
  for (const e of normalized) {
    if (
      !e ||
      e.moduleId !== moduleId ||
      e.installId !== installId ||
      e.buildId !== buildId ||
      !Number.isSafeInteger(e.at) ||
      e.at < updatedAt ||
      e.at > now ||
      e.synthetic !== false ||
      e.purpose !== 'production' ||
      e.isHelp === true
    ) {
      continue;
    }
    if (e.type === 'loaded') best = Math.max(best, 1);
    if (e.type === 'invoke' && isKnownStr(e.callId)) best = Math.max(best, 2);
    if (e.type === 'result' && isKnownStr(e.callId) && e.success === true && e.paired === true) {
      best = 3;
    }
  }
  return ['installed', 'loaded', 'invoked', 'succeeded'][best];
}

export function summarizeBatchAdoption(installMeta, moduleIds = [], events = []) {
  const now = installMeta?.now ?? Date.now();
  const updatedAt = typeof installMeta?.updatedAt === 'string'
    ? Date.parse(installMeta.updatedAt)
    : installMeta?.updatedAt;
  const result = {};
  const counts = { installed: 0, loaded: 0, invoked: 0, succeeded: 0, not_ready: 0, unverified: 0 };
  for (const moduleId of moduleIds) {
    const buildId = installMeta?.buildIds?.[moduleId] || installMeta?.buildId || null;
    const status = adoption(
      {
        ready: installMeta?.ready === true,
        installId: installMeta?.installId || null,
        buildId,
        updatedAt: Number.isFinite(updatedAt) ? Math.trunc(updatedAt) : NaN,
        moduleId,
        now,
      },
      events,
    );
    result[moduleId] = status;
    counts[status] = (counts[status] || 0) + 1;
  }
  return {
    installId: installMeta?.installId || null,
    ready: installMeta?.ready === true,
    counts,
    modules: result,
  };
}

/**
 * 严格只读：从工作库 trace_events 中提取可信的当前批次生产配对事件。
 * - 不建库、不补表、不写任何记录；
 * - 缺库、缺表、缺字段或无批次标识时返回空数组（绝不伪造成功）。
 */
export function extractBatchAdoptionEvents(workDbPath, installId, { updatedAt = 0, now = Date.now() } = {}) {
  if (!isKnownStr(workDbPath) || !isKnownStr(installId) || !fs.existsSync(workDbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(workDbPath, { readOnly: true, timeout: 1000 });
    db.exec('PRAGMA query_only=ON;');
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_events'").get();
    if (!hasTable) return [];
    const rows = db.prepare(`
      SELECT event_type, at_utc, build_id, purpose, reason_code, meta_json
      FROM trace_events
      WHERE purpose='production' AND meta_json IS NOT NULL
      ORDER BY at_utc DESC
      LIMIT 1000
    `).all();
    const out = [];
    for (const r of rows) {
      let meta;
      try { meta = JSON.parse(r.meta_json); } catch { continue; }
      if (!meta || meta.installId !== installId) continue;
      if (meta.synthetic !== false || meta.isHelp === true) continue;
      const at = Date.parse(r.at_utc);
      if (!Number.isSafeInteger(at) || at < updatedAt || at > now) continue;
      const type = meta.type || (r.event_type === 'module_invoke' ? 'invoke' : r.event_type === 'module_result' ? 'result' : r.event_type === 'module_loaded' ? 'loaded' : '');
      if (!['loaded', 'invoke', 'result'].includes(type)) continue;
      const moduleId = meta.moduleId;
      const buildId = meta.buildId || r.build_id;
      const callId = meta.callId;
      if (!isKnownStr(moduleId) || !isKnownStr(buildId)) continue;
      out.push({
        moduleId,
        installId: meta.installId,
        buildId,
        callId: isKnownStr(callId) ? callId : null,
        type,
        at,
        synthetic: false,
        purpose: 'production',
        isHelp: false,
        success: meta.success === true,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}
