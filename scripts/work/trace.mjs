// ⑦ 模型和工具的实际调用追踪（决策->提交->等待->终态->交付，严格去重与 QC 门禁）
import { randomUUID } from 'node:crypto';
import { ensureWritableDb, parseJsonSafe, withWorkDb } from './db.mjs';
import { envelope, isModuleEnabled, redactObject, redactText } from './redact.mjs';

export const TRACE_EVENT_TYPES = Object.freeze([
  'route_decided',
  'route_skipped',
  'submit_intent',
  'accepted',
  'submit_unknown',
  'first_progress',
  'first_answer_text',
  'completed',
  'failed',
  'interrupted',
  'retrieved',
  'validated',
  'adopted',
  'discarded',
  'module_loaded',
  'module_invoke',
  'module_result',
]);

export const ROUTE_REASON_LABELS = Object.freeze({
  USER_EXPLICIT: '用户明确指定',
  SHORT_LOCAL: '短任务留在本地处理',
  DIFFICULT_REASONING: '复杂推理留给主力模型',
  BULK_DRAFT: '长稿按规则分流外部通道',
  CHANNEL_OFFLINE: '目标通道当前离线',
  FOCUS_GUARD: '前台保护限制未抢占窗口',
  ACTIVE_JOB: '存在在途作业避免重复提交',
  NEEDS_AUTH: '缺少有效登录态',
  EVIDENCE_LIMIT: '超出单次证据预算',
});

export function mergeIntervals(intervals = []) {
  const valid = intervals
    .filter((it) => Array.isArray(it) && it.length === 2 && Number.isFinite(it[0]) && Number.isFinite(it[1]) && it[1] >= it[0])
    .map(([s, e]) => [Number(s), Number(e)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const sum = valid.reduce((acc, [s, e]) => acc + (e - s), 0);
  const merged = [];
  for (const [s, e] of valid) {
    if (merged.length === 0 || s > merged[merged.length - 1][1]) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }
  const active = merged.reduce((acc, [s, e]) => acc + (e - s), 0);
  return { activeSeconds: active, sumSeconds: sum, merged };
}

export function logTraceEvent(input = {}, opts = {}) {
  if (!isModuleEnabled('trace', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'trace' } });
  }
  const eventType = String(input.eventType || '').trim();
  if (!TRACE_EVENT_TYPES.includes(eventType)) {
    return envelope({ ok: false, code: 'INVALID_EVENT_TYPE', data: { eventType } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const eventId = input.eventId ? String(input.eventId) : `ev-${randomUUID().slice(0, 10)}`;
    const dedupKey = input.dedupKey ? String(input.dedupKey) : null;
    const atUtc = input.atUtc ? String(input.atUtc) : new Date().toISOString();
    const isModuleEvent = ['module_loaded', 'module_invoke', 'module_result'].includes(eventType);
    const metaType = input.meta && typeof input.meta === 'object' ? input.meta.type : undefined;
    const isCliUntrusted = opts.fromCli === true && (isModuleEvent || ['loaded', 'invoke', 'result'].includes(metaType));
    const effectiveReasonCode = isCliUntrusted
      ? 'external_log'
      : (opts.internalAudit === true && isModuleEvent ? 'internal_module_audit' : (input.reasonCode ?? null));
    const row = {
      eventId,
      schemaVersion: 1,
      traceId: input.traceId ?? null,
      taskId: input.taskId ?? null,
      episodeId: input.episodeId ?? null,
      attemptId: input.attemptId ?? null,
      backend: input.backend ?? null,
      backendRef: input.backendRef ?? null,
      eventType,
      atUtc,
      elapsedMs: Number.isFinite(input.elapsedMs) ? Math.round(input.elapsedMs) : null,
      reasonCode: effectiveReasonCode,
      requestedModel: input.requestedModel ?? null,
      reportedModel: input.reportedModel ?? null,
      effortEvidence: input.effortEvidence ?? null,
      buildId: input.buildId ?? null,
      qualityFlag: input.qualityFlag ?? null,
      purpose: input.purpose === 'e2e' || input.purpose === 'test' ? 'test' : 'production',
      dedupKey,
      meta: input.meta ? redactObject(input.meta) : null,
    };

    if (dedupKey) {
      const exists = db.prepare('SELECT event_id FROM trace_events WHERE dedup_key = ?').get(dedupKey);
      if (exists) {
        return envelope({
          ok: true,
          code: 'OK',
          data: { event: row, inserted: false, deduplicated: true },
        });
      }
    }

    const res = db.prepare(`
      INSERT INTO trace_events (
        event_id, schema_version, trace_id, task_id, episode_id, attempt_id,
        backend, backend_ref, event_type, at_utc, elapsed_ms, reason_code,
        requested_model, reported_model, effort_evidence, build_id, quality_flag,
        purpose, dedup_key, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.eventId, row.schemaVersion, row.traceId, row.taskId, row.episodeId, row.attemptId,
      row.backend, row.backendRef, row.eventType, row.atUtc, row.elapsedMs, row.reasonCode,
      row.requestedModel, row.reportedModel, row.effortEvidence, row.buildId, row.qualityFlag,
      row.purpose, row.dedupKey, row.meta ? JSON.stringify(row.meta) : null
    );
    return envelope({
      ok: true,
      code: 'OK',
      data: { event: row, inserted: Number(res.changes || 0) > 0 },
    });
  });
}

export function replayTurnEvents(input = {}) {
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const events = Array.isArray(input.events) ? input.events : [];
  const uniqueThreads = new Set();
  const uniqueGenerations = new Map();
  const verifiedGenerations = new Set();
  const completedKeys = new Set();
  const retrievalKeys = new Set();

  for (const t of turns) {
    if (!t || t.inherited === true) continue;
    const threadKey = `${t.backend || 'codex'}:${t.threadId}`;
    uniqueThreads.add(threadKey);
    const genKey = `${threadKey}:${t.turnId}`;
    if (t.threadId && t.turnId) verifiedGenerations.add(genKey);
    if (!uniqueGenerations.has(genKey)) {
      uniqueGenerations.set(genKey, { purpose: t.purpose === 'production' ? 'production' : 'test' });
    }
  }

  let planned = 0;
  let accepted = 0;
  let queries = 0;
  let deduplicatedEvents = 0;
  const seenEventKeys = new Set();
  let skipReason = null;
  let firstProgressSec = null;
  let firstAnswerSec = null;
  let completedSec = null;

  for (const ev of events) {
    if (!ev) continue;
    const evDedupKey = ev.eventId
      ? `id:${ev.eventId}`
      : (ev.eventType && ev.threadId && ev.turnId && ev.atUtc
        ? `sig:${ev.eventType}:${ev.backend || 'codex'}:${ev.threadId}:${ev.turnId}:${ev.atUtc}`
        : null);
    if (evDedupKey) {
      if (seenEventKeys.has(evDedupKey)) {
        deduplicatedEvents += 1;
        continue;
      }
      seenEventKeys.add(evDedupKey);
    }
    const genKey = ev.threadId && ev.turnId
      ? `${ev.backend || 'codex'}:${ev.threadId}:${ev.turnId}`
      : (ev.jobId ? `${ev.backend || 'local'}:${ev.jobId}` : null);
    if (ev.eventType === 'route_decided') planned += 1;
    if (ev.eventType === 'accepted') accepted += 1;
    if (['status', 'wait', 'result', 'query'].includes(ev.eventType)) queries += 1;
    if (ev.eventType === 'route_skipped' && ev.reasonCode) skipReason = ev.reasonCode;
    if (ev.eventType === 'generation' && genKey && !ev.inherited) {
      uniqueThreads.add(`${ev.backend || 'codex'}:${ev.threadId || ev.jobId}`);
      if (ev.threadId && ev.turnId) verifiedGenerations.add(genKey);
      if (!uniqueGenerations.has(genKey)) {
        uniqueGenerations.set(genKey, { purpose: ev.purpose === 'production' ? 'production' : 'test' });
      }
    }
    if (ev.eventType === 'completed' && genKey) {
      completedKeys.add(genKey);
      if (Number.isFinite(ev.sec)) completedSec = completedSec === null ? ev.sec : Math.min(completedSec, ev.sec);
    }
    if (ev.eventType === 'retrieved' && genKey) {
      retrievalKeys.add(genKey);
    }
    if (ev.eventType === 'first_progress' && Number.isFinite(ev.sec)) {
      firstProgressSec = firstProgressSec === null ? ev.sec : Math.min(firstProgressSec, ev.sec);
    }
    if (ev.eventType === 'first_answer_text' && Number.isFinite(ev.sec)) {
      firstAnswerSec = firstAnswerSec === null ? ev.sec : Math.min(firstAnswerSec, ev.sec);
    }
  }

  let test = 0;
  let production = 0;
  for (const v of uniqueGenerations.values()) {
    if (v.purpose === 'production') production += 1;
    else test += 1;
  }

  const completed = completedKeys.size || (completedSec !== null ? 1 : 0);
  const retrievals = retrievalKeys.size;
  const missingLogs = Array.isArray(input.missingLogs) ? input.missingLogs.map((x) => redactText(x)) : [];
  const untraceableGenerations = events.filter(
    (ev) => ev && ev.eventType === 'generation' && !ev.inherited && (!ev.threadId || !ev.turnId),
  ).length;
  const hasMissingLogs = missingLogs.length > 0 || untraceableGenerations > 0;
  return envelope({
    ok: true,
    code: 'OK',
    data: {
      threads: uniqueThreads.size,
      generations: uniqueGenerations.size,
      generationsLowerBound: verifiedGenerations.size,
      hasMissingLogs,
      missingLogs,
      untraceableGenerations,
      billingClaimForbidden: true,
      test,
      production,
      completed,
      retrievals,
      queries,
      deduplicatedEvents,
      planned,
      accepted,
      reason: skipReason,
      firstProgressSec,
      firstAnswerSec,
      completedSec,
    },
  });
}

export function computeMetrics(input = {}) {
  const jobs = Array.isArray(input.jobs) ? input.jobs : [];
  const accepted = jobs.length;
  let succeeded = 0;
  let failed = 0;
  let interrupted = 0;
  let inFlight = 0;
  let unknown = 0;
  let adoptedKnown = 0;
  let adoptedYes = 0;

  for (const j of jobs) {
    const st = String(j?.state || j?.status || 'unknown');
    if (st === 'completed' || st === 'succeeded' || st === 'success') {
      succeeded += 1;
      if (j.adopted === true) { adoptedKnown += 1; adoptedYes += 1; }
      else if (j.adopted === false) { adoptedKnown += 1; }
    } else if (st === 'failed') {
      failed += 1;
    } else if (st === 'interrupted' || st === 'cancelled') {
      interrupted += 1;
    } else if (st === 'running' || st === 'queued' || st === 'submitted' || st === 'in_flight') {
      inFlight += 1;
    } else {
      unknown += 1;
    }
  }

  const resolved = succeeded + failed + interrupted;
  const completionRate = resolved > 0 ? succeeded / resolved : null;
  const adoptionRate = adoptedKnown > 0 ? adoptedYes / adoptedKnown : null;
  const qcMismatch = Number(input.qc?.mismatch ?? 0);
  const affectedDurationsTrusted = qcMismatch === 0;
  const intervals = Array.isArray(input.intervals) ? mergeIntervals(input.intervals) : null;

  return envelope({
    ok: true,
    code: qcMismatch > 0 ? 'QC_MISMATCH' : 'OK',
    data: {
      accepted,
      resolved,
      succeeded,
      failed,
      interrupted,
      inFlight,
      unknown,
      completionRate,
      adoptionRate,
      adoptionUnknownCount: Math.max(0, succeeded - adoptedKnown),
      qcMismatch,
      affectedDurationsTrusted,
      speedupClaim: affectedDurationsTrusted ? null : false,
      quotaSavingsPercent: null,
      activeSeconds: intervals ? intervals.activeSeconds : null,
      sumSeconds: intervals ? intervals.sumSeconds : null,
    },
    warnings: qcMismatch > 0 ? [`检测到 ${qcMismatch} 处计时错配，已禁用提速与节省宣称`] : [],
  });
}

export function showTaskTrace(input = {}, opts = {}) {
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { taskId: input.taskId || null, events: [] } });
    const rows = input.taskId
      ? db.prepare('SELECT * FROM trace_events WHERE task_id = ? ORDER BY at_utc ASC').all(String(input.taskId))
      : db.prepare('SELECT * FROM trace_events ORDER BY at_utc ASC LIMIT 200').all();
    const events = rows.map((r) => ({
      eventId: r.event_id,
      schemaVersion: r.schema_version,
      traceId: r.trace_id,
      taskId: r.task_id,
      episodeId: r.episode_id,
      attemptId: r.attempt_id,
      backend: r.backend,
      backendRef: r.backend_ref,
      eventType: r.event_type,
      atUtc: r.at_utc,
      elapsedMs: r.elapsed_ms,
      reasonCode: r.reason_code,
      reasonLabel: r.reason_code ? (ROUTE_REASON_LABELS[r.reason_code] || r.reason_code) : null,
      requestedModel: r.requested_model,
      reportedModel: r.reported_model,
      effortEvidence: r.effort_evidence,
      buildId: r.build_id,
      qualityFlag: r.quality_flag,
      purpose: r.purpose,
      meta: parseJsonSafe(r.meta_json, null),
    }));
    return envelope({ ok: true, code: 'OK', data: { taskId: input.taskId || null, events } });
  });
}

export function formatOneLineSummary({ localNote = '', gemlatchReason = '', codexReviews = 0, insufficientCount = 0 } = {}) {
  const parts = [];
  if (localNote) parts.push(redactText(localNote));
  if (gemlatchReason) parts.push(`GemLatch 未派单，原因是${ROUTE_REASON_LABELS[gemlatchReason] || gemlatchReason}`);
  if (codexReviews > 0) {
    parts.push(`Codex 已复核 ${codexReviews} 次${insufficientCount > 0 ? `，仍有 ${insufficientCount} 个判据缺实测` : ''}`);
  }
  return parts.join('，') + (parts.length ? '。' : '');
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function summarizeTrace(input = {}, opts = {}) {
  const format = input.format === 'html' ? 'html' : 'json';
  const show = showTaskTrace({}, opts);
  const events = show.data.events || [];
  const byType = {};
  const byReason = {};
  for (const e of events) {
    byType[e.eventType] = (byType[e.eventType] || 0) + 1;
    if (e.reasonCode) byReason[e.reasonCode] = (byReason[e.reasonCode] || 0) + 1;
  }
  const qcMismatch = Number(input.qc?.mismatch ?? 0);
  const payload = {
    totalEvents: events.length,
    byType,
    byReason,
    qcMismatch,
    affectedDurationsTrusted: qcMismatch === 0,
    speedupClaim: qcMismatch > 0 ? false : null,
    quotaSavingsPercent: null,
  };
  if (format === 'html') {
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>调度复盘摘要</title></head><body><h1>调度追踪周复盘（静态只读）</h1><p>事件总数：${escapeHtml(payload.totalEvents)}｜QC 错配：${escapeHtml(payload.qcMismatch)}</p><pre>${escapeHtml(JSON.stringify(payload, null, 2))}</pre></body></html>`;
    return envelope({ ok: true, code: 'OK', data: { ...payload, html } });
  }
  return envelope({ ok: true, code: 'OK', data: payload });
}

export function handleTraceCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'log': return logTraceEvent(payload, opts);
    case 'show': return showTaskTrace(payload, opts);
    case 'summary': return summarizeTrace(payload, opts);
    case 'replay': return replayTurnEvents(payload);
    case 'metrics': return computeMetrics(payload);
    case 'merge-intervals': return envelope({ ok: true, code: 'OK', data: mergeIntervals(payload.intervals || []) });
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'trace', action } });
  }
}
