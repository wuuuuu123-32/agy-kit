// 当前安装批次生效证据核验（由 reference/policies.mjs 完善）
// 严格区分 installed / loaded / invoked / succeeded / not_ready / unverified。
// 历史调用、测试/模拟事件、--help、失败、时间不明与未配对记录均不得计入 succeeded。

const isKnownStr = (x) => typeof x === 'string' && x.trim().length > 0;

/**
 * 对同一安装批次的事件流做严格配对：
 * result 必须存在同一 (moduleId, installId, buildId, callId) 的前置 invoke（invoke.at <= result.at）。
 */
export function pairProductionEvents(events = []) {
  const invokes = new Map();
  for (const e of events) {
    if (!e || e.type !== 'invoke') continue;
    if (![e.moduleId, e.installId, e.buildId, e.callId].every(isKnownStr)) continue;
    if (!Number.isSafeInteger(e.at) || e.synthetic !== false || e.purpose !== 'production') continue;
    if (e.isHelp === true) continue;
    const key = `${e.moduleId}|${e.installId}|${e.buildId}|${e.callId}`;
    const prev = invokes.get(key);
    if (prev === undefined || e.at < prev) invokes.set(key, e.at);
  }
  return events.map((e) => {
    if (!e || e.type !== 'result') return e;
    if (e.paired === true) return e;
    if (![e.moduleId, e.installId, e.buildId, e.callId].every(isKnownStr)) return { ...e, paired: false };
    const key = `${e.moduleId}|${e.installId}|${e.buildId}|${e.callId}`;
    const invAt = invokes.get(key);
    const validPair = Number.isSafeInteger(invAt) && Number.isSafeInteger(e.at) && invAt <= e.at;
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
  const normalized = pairProductionEvents(Array.isArray(events) ? events : []);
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
