// 当前安装批次生效证据核验（严格区分 installed / loaded / invoked / succeeded / not_ready / unverified / unavailable）
// 历史调用、测试/模拟事件、--help、失败、冲突结果、时间不明与未配对记录均不得计入 succeeded。
import fs from 'node:fs';
import { withReadOnlySqliteSafe } from '../work/db.mjs';

const isKnownStr = (x) => typeof x === 'string' && x.trim().length > 0;

export const COMPONENT_FOR = Object.freeze({
  agy_read: 'core_scripts',
  agy_map_resume: 'core_scripts',
  agy_run_brief: 'core_scripts',
  page_qa: 'core_scripts',
  token_guard: 'plugins',
  gemlatch_quiet_background: 'gemlatch',
  gemlatch_mcp_channel: 'gemlatch',
});

/**
 * 解析某功能期望的当前安装批次 buildId。
 * - 若产品显式提供了按功能 ID 命名的 buildIds[moduleId]，优先使用；
 * - 否则仅按 COMPONENT_FOR 关联所属组件指纹（严禁跨组件回退至 core_scripts）；
 * - global_rules_managed 等保留规则在无可靠指纹时返回 null。
 */
export function expectedBuild(installMeta, moduleId) {
  if (!isKnownStr(moduleId)) return null;
  const buildIds = installMeta?.buildIds;
  if (buildIds && typeof buildIds === 'object') {
    if (Object.hasOwn(buildIds, moduleId) && isKnownStr(buildIds[moduleId])) {
      return buildIds[moduleId];
    }
    if (Object.hasOwn(COMPONENT_FOR, moduleId)) {
      const comp = COMPONENT_FOR[moduleId];
      return isKnownStr(buildIds[comp]) ? buildIds[comp] : null;
    }
  }
  return null;
}

/**
 * 对同一安装批次的事件流做严格配对：
 * - 不信任任何事件自带的 paired: true 自报标记，一律依据事件流重新配对；
 * - 若传入 updatedAt / now，则 invoke 与 result 都必须落在 [updatedAt, now] 窗口内；
 * - result 必须存在同一 (moduleId, installId, buildId, callId) 的前置 invoke（invoke.at <= result.at）；
 * - 同一 callId 若同时出现失败/非成功结果，标记 conflict=true 且不得配对为成功。
 */
export function pairProductionEvents(events = [], { updatedAt = null, now = null } = {}) {
  const hasWindow = Number.isSafeInteger(updatedAt) && Number.isSafeInteger(now);
  const inWindow = (at) => Number.isSafeInteger(at) && (!hasWindow || (at >= updatedAt && at <= now));
  const invokes = new Map();
  const resultStates = new Map();

  for (const e of events) {
    if (!e) continue;
    if (![e.moduleId, e.installId, e.buildId, e.callId].every(isKnownStr)) continue;
    if (!inWindow(e.at) || e.synthetic !== false || e.purpose !== 'production' || e.isHelp === true) continue;
    const key = `${e.moduleId}|${e.installId}|${e.buildId}|${e.callId}`;
    if (e.type === 'invoke') {
      const prev = invokes.get(key);
      if (prev === undefined || e.at < prev) invokes.set(key, e.at);
    } else if (e.type === 'result') {
      let st = resultStates.get(key);
      if (!st) { st = { sawOk: false, sawFail: false }; resultStates.set(key, st); }
      if (e.success === true) st.sawOk = true;
      else st.sawFail = true;
    }
  }

  return events.map((e) => {
    if (!e || e.type !== 'result') return e;
    if (![e.moduleId, e.installId, e.buildId, e.callId].every(isKnownStr)) return { ...e, paired: false };
    if (!inWindow(e.at) || e.synthetic !== false || e.purpose !== 'production' || e.isHelp === true) {
      return { ...e, paired: false };
    }
    const key = `${e.moduleId}|${e.installId}|${e.buildId}|${e.callId}`;
    const invAt = invokes.get(key);
    const st = resultStates.get(key);
    const conflict = Boolean(st && st.sawFail);
    const validPair = Number.isSafeInteger(invAt) && invAt <= e.at && !conflict;
    return { ...e, paired: validPair, conflict };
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
    if (e.type === 'result' && isKnownStr(e.callId) && e.success === true && e.paired === true && !e.conflict) {
      best = Math.max(best, 3);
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
  const counts = { installed: 0, loaded: 0, invoked: 0, succeeded: 0, not_ready: 0, unverified: 0, unavailable: 0 };
  for (const moduleId of moduleIds) {
    const buildId = expectedBuild(installMeta, moduleId);
    if (!buildId) {
      result[moduleId] = installMeta?.ready === true ? 'unavailable' : 'not_ready';
      counts[result[moduleId]] = (counts[result[moduleId]] || 0) + 1;
      continue;
    }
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
 * 严格只读：从工作库 trace_events 中提取可信的当前批次生产配对事件（带覆盖截断与可读性元数据）。
 * 复用 withReadOnlySqliteSafe：静止 WAL 使用 ?immutable=1 不产生 -wal/-shm 旁文件；
 * 活跃 WAL 使用正常只读事务读取尚未 checkpoint 的已提交行；兼容缺 meta 表的旧夹具。
 */
export function extractBatchAdoptionEventsDetailed(workDbPath, installId, { updatedAt = 0, now = Date.now(), maxRows = 1000 } = {}) {
  if (!isKnownStr(workDbPath) || !isKnownStr(installId) || !fs.existsSync(workDbPath)) {
    return { events: [], coverageTruncated: false, readable: false };
  }
  const limit = Number.isSafeInteger(maxRows) && maxRows >= 1 ? maxRows : 1000;
  try {
    return withReadOnlySqliteSafe(workDbPath, (db) => {
      if (!db) return { events: [], coverageTruncated: false, readable: false };
      const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_events'").get();
      if (!hasTable) return { events: [], coverageTruncated: false, readable: true };
      const rows = db.prepare(`
        SELECT event_type, at_utc, build_id, purpose, reason_code, meta_json
        FROM trace_events
        WHERE purpose='production' AND meta_json IS NOT NULL
        ORDER BY at_utc DESC
        LIMIT ?
      `).all(limit + 1);
      const coverageTruncated = rows.length > limit;
      const slice = coverageTruncated ? rows.slice(0, limit) : rows;
      const out = [];
      for (const r of slice) {
        let meta;
        try { meta = JSON.parse(r.meta_json); } catch { continue; }
        if (!meta || meta.installId !== installId) continue;
        if (meta.synthetic !== false || meta.isHelp === true) continue;
        // 拒绝通用 CLI trace log 写入的外部日志冒充生产模块执行事件
        if (r.reason_code === 'external_log') continue;
        const at = Date.parse(r.at_utc);
        if (!Number.isSafeInteger(at) || at < updatedAt || at > now) continue;
        const topType = r.event_type === 'module_invoke'
          ? 'invoke'
          : r.event_type === 'module_result'
            ? 'result'
            : r.event_type === 'module_loaded'
              ? 'loaded'
              : '';
        // 顶层事件类型必须严格匹配模块事件；若 meta.type 存在则必须与顶层一致
        if (!topType) continue;
        if (meta.type !== undefined && meta.type !== topType) continue;
        const moduleId = meta.moduleId;
        // 顶层 build_id 与 meta.buildId 必须同时存在且完全一致
        if (!isKnownStr(r.build_id) || !isKnownStr(meta.buildId) || r.build_id !== meta.buildId) continue;
        const callId = meta.callId;
        if (!isKnownStr(moduleId)) continue;
        out.push({
          moduleId,
          installId: meta.installId,
          buildId: r.build_id,
          callId: isKnownStr(callId) ? callId : null,
          type: topType,
          at,
          synthetic: false,
          purpose: 'production',
          isHelp: false,
          success: meta.success === true,
        });
      }
      return { events: out, coverageTruncated, readable: true };
    }, { requireSchemaVersion: null });
  } catch {
    return { events: [], coverageTruncated: false, readable: false };
  }
}

export function extractBatchAdoptionEvents(workDbPath, installId, options = {}) {
  return extractBatchAdoptionEventsDetailed(workDbPath, installId, options).events;
}
