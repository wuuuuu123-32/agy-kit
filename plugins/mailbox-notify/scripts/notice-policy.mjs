// 统一通知判定与跨源故障去重（由 reference/policies.mjs 完善，零外部依赖）
import { createHash } from 'node:crypto';

const requireStr = (x) => typeof x === 'string' && x.trim().length > 0;

/**
 * 为同一故障事件生成跨源归一键。
 * 同一 (scope, taskId, kind, reasonCode, episode) 无论来自哪条来源，归一到同一 owner key；
 * 保留原始 source 供排查。只有成功送达后才写入 acknowledged！
 */
export function buildNoticeKey(event, { crossSource = true } = {}) {
  const { scope, taskId, source, kind, reasonCode, episode } = event || {};
  if (![scope, taskId, source, kind, reasonCode, episode].every(requireStr)) {
    const err = new Error('INVALID_NOTICE_EVENT');
    err.code = 'INVALID_INPUT';
    throw err;
  }
  const tuple = crossSource
    ? [scope.trim(), taskId.trim(), kind.trim(), reasonCode.trim(), episode.trim()]
    : [scope.trim(), taskId.trim(), source.trim(), kind.trim(), reasonCode.trim(), episode.trim()];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

export function noticeDecision(event, acknowledged = new Set(), { crossSource = true, observeOnly = false } = {}) {
  const key = buildNoticeKey(event, { crossSource });
  if (acknowledged && acknowledged.has(key)) {
    return { key, mode: 'skip', source: event.source, consume: false };
  }
  if (['success', 'progress'].includes(event.kind)) {
    return { key, mode: 'digest', source: event.source, consume: !observeOnly };
  }
  return { key, mode: 'interrupt', source: event.source, consume: !observeOnly };
}

/**
 * 持久化去重状态包装器：仅在 deliver() 成功后确认送达并记录 key；
 * 发送失败或观察模式均不消耗去重，也不重试外部作业！
 */
export async function deliverNoticeOnce(event, store, deliver, { crossSource = true, observeOnly = false } = {}) {
  const decision = noticeDecision(event, store.acknowledged, { crossSource, observeOnly });
  if (decision.mode === 'skip') {
    return { delivered: false, mode: 'skip', key: decision.key, source: event.source };
  }
  if (observeOnly) {
    return { delivered: false, mode: `observe_${decision.mode}`, key: decision.key, source: event.source };
  }
  await deliver(decision, event);
  if (decision.consume) {
    store.acknowledge(decision.key, event.source);
  }
  return { delivered: true, mode: decision.mode, key: decision.key, source: event.source };
}
