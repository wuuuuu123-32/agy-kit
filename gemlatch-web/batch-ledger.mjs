// 多日/多批任务可续作台账与路由调度模块（零外部依赖，严格基于证据推进状态）。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { FORBID_REDISPATCH_STAGES, canRedispatch, computeLogicalTaskId, writeJsonAtomic } from './handoff.mjs';

// 真正的共享环境故障：立即冻结整批新派单。
export const SHARED_ENV_FAULTS = new Set([
  'auth_required',
  'auth_unknown',
  'auth_signal_conflict',
  'guest_session_blocked',
  'browser_disconnected',
  'quiet_browser_conflict',
  'quiet_profile_busy',
  'quiet_proxy_unavailable',
  'services_not_ready',
  'rate_limited',
  'web_rate_limited',
  'agy_quota_429',
]);

// 单页提取类故障：默认仅隔离当前单元；10 分钟窗口内 ≥2 个不同单元同类故障才升级为共享暂停。
export const UNIT_EXTRACT_FAULTS = new Set([
  'copy_button_missing',
  'extract_failed',
  'copy_unverified',
  'no_progress_timeout',
  'empty_response_shell',
  'waiting_response',
  'generation_stalled',
  'detector_mismatch',
  'probe_unavailable',
  'probe_error',
  'response_not_found',
  'still_generating',
]);

// 独立内容故障：只隔离对应单元，不阻塞其他健康单元。
export const UNIT_ISOLATE_FAULTS = new Set([
  'incomplete_document',
  'refusal',
  'task_marker_mismatch',
  'empty_body',
]);

const EXTRACT_ESCALATION_WINDOW_MS = 10 * 60 * 1000;
const IN_FLIGHT_STAGES = new Set(['submitting', 'chat_bound', 'accepted', 'generating', 'send_unknown', 'needs_review']);

export function estimateBatchRouting({
  units = [],
  explicitChannel = '',
  totalEstimatedChars = 0,
  actualChannel = '',
  deviationReason = '',
  nativeSubagentCalls = null,
} = {}) {
  const estChars = totalEstimatedChars > 0
    ? Number(totalEstimatedChars)
    : units.reduce((sum, u) => sum + (Number(u?.estimated_chars) || 0), 0);
  let plannedChannel = 'local';
  if (explicitChannel) {
    plannedChannel = String(explicitChannel).trim();
  } else if (estChars >= 8000) {
    plannedChannel = 'gemlatch_background';
  }
  const actual = actualChannel ? String(actualChannel).trim() : plannedChannel;
  const deviated = actual !== plannedChannel;
  return {
    unit_count: units.length,
    total_estimated_chars: estChars,
    explicit_channel: explicitChannel || null,
    planned_channel: plannedChannel,
    actual_channel: actual,
    deviated,
    deviation_reason: deviated ? (deviationReason || 'unspecified_deviation') : '',
    native_subagent_calls: nativeSubagentCalls === null ? null : Number(nativeSubagentCalls),
    web_usage: 'unknown',
  };
}

export function createBatchLedger({
  batchGroupId,
  units = [],
  explicitChannel = '',
  totalEstimatedChars = 0,
  maxParallel = 1,
} = {}) {
  if (!batchGroupId || !Array.isArray(units) || units.length === 0) {
    throw new Error('createBatchLedger 需要非空 batchGroupId 与 units');
  }
  const normalized = units.map((u, idx) => {
    const dayId = String(u.day_id || `day_${idx + 1}`);
    const batchId = String(u.batch_id || `b_${String(idx + 1).padStart(2, '0')}`);
    const unitId = String(u.unit_id || batchId);
    const inputVersion = String(u.input_version || 'v1');
    const outFile = String(u.out_file || '');
    const logicalTaskId = u.logical_task_id || computeLogicalTaskId({
      batchId: `${batchGroupId}:${batchId}`,
      taskKey: unitId,
      inputVersion,
      outputSpecHash: String(u.output_spec_hash || outFile || 'md'),
    });
    return {
      day_id: dayId,
      batch_id: batchId,
      unit_id: unitId,
      out_file: outFile,
      prompt_file: String(u.prompt_file || ''),
      prompt: String(u.prompt || ''),
      context_files: Array.isArray(u.context_files) ? [...u.context_files] : [],
      min_chars: Number(u.min_chars) || 1,
      input_version: inputVersion,
      logical_task_id: logicalTaskId,
      estimated_chars: Number(u.estimated_chars) || 0,
      required_sections: Array.isArray(u.required_sections) ? [...u.required_sections] : [],
      expected_refs: Array.isArray(u.expected_refs) ? [...u.expected_refs] : [],
      is_pilot: idx === 0 || Boolean(u.is_pilot),
      stage: 'prepared',
      status: 'prepared',
      clicked: false,
      chat_url: '',
      target_id: '',
      run_id: '',
      attempt_no: 0,
      isolated: false,
      last_reason: '',
      detail_reason: '',
      last_confirmed_stage: 'prepared',
      cleanup_reason: '',
      first_text_ms: null,
      last_text_ms: null,
      effective_body_len: null,
      last_body_progress_at: null,
      ready_observed_at: null,
      verified_at: null,
      ready_to_verified_ms: null,
      content_approved: false,
      events: [],
      updated_at: new Date().toISOString(),
    };
  });

  const routing = estimateBatchRouting({
    units: normalized,
    explicitChannel,
    totalEstimatedChars,
  });

  return {
    schema_version: 2,
    batch_group_id: String(batchGroupId),
    concurrency: Math.min(4, Math.max(1, Number(maxParallel) || 1)),
    max_parallel: Math.max(1, Number(maxParallel) || 1),
    paused: false,
    pause_reason: '',
    stop_requested: false,
    deadline_at: null,
    last_effective_progress_at: new Date().toISOString(),
    extract_fault_window: [],
    routing,
    agy_measured_usage: {
      orchestration_tokens: null,
      review_tokens: null,
      retry_tokens: null,
    },
    web_usage: 'unknown',
    units: normalized,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

export function loadBatchLedger(filePath) {
  return JSON.parse(readFileSync(resolve(filePath), 'utf8').replace(/^\uFEFF/, ''));
}

export function saveBatchLedger(filePath, ledger) {
  ledger.updated_at = new Date().toISOString();
  writeJsonAtomic(resolve(filePath), ledger);
  return ledger;
}

export function recordUnitOutcome(ledger, unitId, patch = {}) {
  const unit = ledger.units.find((u) => u.unit_id === unitId || u.batch_id === unitId);
  if (!unit) throw new Error(`未找到批次单元: ${unitId}`);
  const prevStage = unit.stage;
  if (patch.stage) unit.stage = patch.stage;
  if (patch.status) unit.status = patch.status;
  if (patch.clicked !== undefined) unit.clicked = Boolean(patch.clicked);
  if (patch.chat_url !== undefined) unit.chat_url = String(patch.chat_url || '');
  if (patch.target_id !== undefined) unit.target_id = String(patch.target_id || '');
  if (patch.run_id !== undefined) unit.run_id = String(patch.run_id || '');
  if (patch.last_reason !== undefined) unit.last_reason = String(patch.last_reason || '');
  if (patch.detail_reason !== undefined) unit.detail_reason = String(patch.detail_reason || '');
  if (patch.last_confirmed_stage !== undefined) unit.last_confirmed_stage = String(patch.last_confirmed_stage || unit.last_confirmed_stage || 'prepared');
  if (patch.cleanup_reason !== undefined) unit.cleanup_reason = String(patch.cleanup_reason || '');
  if (patch.first_text_ms !== undefined) unit.first_text_ms = patch.first_text_ms === null ? null : Number(patch.first_text_ms);
  if (patch.last_text_ms !== undefined) unit.last_text_ms = patch.last_text_ms === null ? null : Number(patch.last_text_ms);
  if (patch.effective_body_len !== undefined) unit.effective_body_len = patch.effective_body_len === null ? null : Number(patch.effective_body_len);
  if (patch.ready_observed_at !== undefined) unit.ready_observed_at = patch.ready_observed_at || null;
  if (patch.verified_at !== undefined) unit.verified_at = patch.verified_at || null;
  if (patch.ready_to_verified_ms !== undefined) unit.ready_to_verified_ms = patch.ready_to_verified_ms;
  if (patch.content_approved !== undefined) unit.content_approved = Boolean(patch.content_approved);
  if (patch.isolated !== undefined) unit.isolated = Boolean(patch.isolated);
  if (patch.attempt_no !== undefined) unit.attempt_no = Number(patch.attempt_no);
  const nowIso = new Date().toISOString();
  unit.updated_at = nowIso;
  if (patch.body_progress_at) {
    unit.last_body_progress_at = String(patch.body_progress_at);
    ledger.last_effective_progress_at = String(patch.body_progress_at);
  }
  if (!Array.isArray(unit.events)) unit.events = [];
  if (patch.stage && patch.stage !== prevStage) {
    unit.events.push({
      at: nowIso,
      stage: patch.stage,
      reason: String(patch.last_reason || patch.reason || ''),
      detail_reason: String(patch.detail_reason || ''),
      body_len_bucket: patch.body_len_bucket !== undefined ? patch.body_len_bucket : null,
    });
    if (unit.events.length > 40) unit.events = unit.events.slice(-40);
    if (['accepted', 'generating', 'extracted', 'verified', 'content_approved'].includes(patch.stage)) {
      ledger.last_effective_progress_at = nowIso;
    }
  }

  const reason = String(patch.last_reason || patch.reason || '');
  if (SHARED_ENV_FAULTS.has(reason)) {
    ledger.paused = true;
    ledger.pause_reason = reason;
  } else if (UNIT_EXTRACT_FAULTS.has(reason)) {
    const nowMs = Date.now();
    if (!Array.isArray(ledger.extract_fault_window)) ledger.extract_fault_window = [];
    ledger.extract_fault_window = ledger.extract_fault_window.filter(
      (ev) => ev && nowMs - (Date.parse(ev.at) || 0) <= EXTRACT_ESCALATION_WINDOW_MS
    );
    const keyUnit = String(unit.unit_id || unit.batch_id);
    if (!ledger.extract_fault_window.some((ev) => ev.unit_id === keyUnit && ev.reason === reason)) {
      ledger.extract_fault_window.push({
        unit_id: keyUnit,
        target_id: String(unit.target_id || ''),
        reason,
        at: nowIso,
      });
    }
    const distinctUnits = new Set(
      ledger.extract_fault_window.filter((ev) => ev.reason === reason).map((ev) => ev.unit_id)
    );
    if (distinctUnits.size >= 2) {
      ledger.paused = true;
      ledger.pause_reason = `escalated_shared:${reason}`;
    } else if (patch.isolated !== false) {
      unit.isolated = true;
    }
  } else if (UNIT_ISOLATE_FAULTS.has(reason)) {
    unit.isolated = true;
  }
  ledger.updated_at = nowIso;
  return { prevStage, unit };
}

export function selectNextBatchAction(ledger) {
  if (ledger.paused) {
    return {
      action: 'pause_batch',
      reason: ledger.pause_reason || 'shared_env_fault',
      unit: null,
      forbid_redispatch: true,
    };
  }

  // 优先检查已有未决单元（禁止重派，只能原单恢复或人工复核）
  const unresolved = ledger.units.find((u) =>
    !u.isolated &&
    !['verified', 'content_approved', 'prepared'].includes(u.stage) &&
    FORBID_REDISPATCH_STAGES.has(u.stage)
  );
  if (unresolved) {
    return {
      action: 'recover_or_review',
      reason: `unit_unresolved:${unresolved.stage}`,
      unit: unresolved,
      forbid_redispatch: true,
    };
  }

  // 代表性 pilot 单元未通过验收前，不放行后续单元
  const pilot = ledger.units.find((u) => u.is_pilot);
  if (pilot && !['verified', 'content_approved'].includes(pilot.stage)) {
    if (pilot.isolated) {
      return {
        action: 'pause_batch',
        reason: 'pilot_isolated',
        unit: pilot,
        forbid_redispatch: true,
      };
    }
    const guard = canRedispatch(pilot);
    if (!guard.allowed) {
      return {
        action: 'recover_or_review',
        reason: guard.reason,
        unit: pilot,
        forbid_redispatch: true,
      };
    }
    return {
      action: 'dispatch_pilot',
      reason: 'pilot_first',
      unit: pilot,
      forbid_redispatch: false,
    };
  }

  for (const unit of ledger.units) {
    if (unit.isolated) continue;
    if (unit.stage === 'verified' || unit.stage === 'content_approved') continue;
    const guard = canRedispatch(unit);
    if (!guard.allowed) {
      return {
        action: 'recover_or_review',
        reason: guard.reason,
        unit,
        forbid_redispatch: true,
      };
    }
    return {
      action: 'dispatch_unit',
      reason: 'next_serial_unit',
      unit,
      forbid_redispatch: false,
    };
  }

  const isolatedCount = ledger.units.filter((u) => u.isolated).length;
  return {
    action: isolatedCount > 0 ? 'completed_with_isolated' : 'all_verified',
    reason: isolatedCount > 0 ? `isolated:${isolatedCount}` : 'ok',
    unit: null,
    forbid_redispatch: false,
  };
}

export function verifyBatchDeliverables(ledger, workdir = '.') {
  const root = resolve(workdir);
  const seenOutFiles = new Set();
  const duplicateOutFiles = [];
  const missingFiles = [];
  const missingSections = [];
  const brokenRefs = [];
  let verifiedCount = 0;
  let approvedCount = 0;

  for (const u of ledger.units) {
    if (u.out_file) {
      const normOut = resolve(root, u.out_file).toLowerCase();
      if (seenOutFiles.has(normOut)) duplicateOutFiles.push(u.out_file);
      else seenOutFiles.add(normOut);

      const absOut = resolve(root, u.out_file);
      if (!existsSync(absOut) || !statSync(absOut).isFile()) {
        missingFiles.push(u.unit_id);
        continue;
      }
      const body = readFileSync(absOut, 'utf8');
      for (const sec of u.required_sections || []) {
        if (!body.includes(sec)) {
          missingSections.push({ unit_id: u.unit_id, section: sec });
        }
      }
      for (const ref of u.expected_refs || []) {
        const refPath = resolve(root, ref);
        if (!existsSync(refPath)) {
          brokenRefs.push({ unit_id: u.unit_id, ref });
        }
      }
    }
    if (u.stage === 'verified' || u.stage === 'content_approved') verifiedCount += 1;
    if (u.content_approved || u.stage === 'content_approved') approvedCount += 1;
  }

  const structuralOk =
    missingFiles.length === 0 &&
    duplicateOutFiles.length === 0 &&
    missingSections.length === 0 &&
    brokenRefs.length === 0 &&
    verifiedCount === ledger.units.length;

  return {
    structural_ok: structuralOk,
    total_units: ledger.units.length,
    verified_count: verifiedCount,
    content_approved_count: approvedCount,
    missing_files: missingFiles,
    duplicate_out_files: duplicateOutFiles,
    missing_sections: missingSections,
    broken_refs: brokenRefs,
  };
}

export function selectBatchDispatchPlan(ledger, { maxConcurrency = 1 } = {}) {
  const cap = Math.min(4, Math.max(1, Number(maxConcurrency) || Number(ledger.concurrency) || 1));
  if (ledger.paused || ledger.stop_requested) {
    return {
      paused: true,
      pause_reason: ledger.stop_requested ? 'stop_requested' : (ledger.pause_reason || 'shared_env_fault'),
      recover_units: [],
      dispatchable_units: [],
      in_flight_count: 0,
      remaining_slots: 0,
      forbid_redispatch: true,
    };
  }

  // 在途及未决单均计入槽位占用，避免转移到复核区后无限补发新单。
  const recoverUnits = ledger.units.filter((u) =>
    !u.isolated &&
    IN_FLIGHT_STAGES.has(u.stage)
  );
  const inFlightCount = recoverUnits.length;

  const pilot = ledger.units.find((u) => u.is_pilot);
  const pilotPassed = !pilot || ['verified', 'content_approved'].includes(pilot.stage);
  if (pilot && pilot.isolated && !pilotPassed) {
    return {
      paused: true,
      pause_reason: 'pilot_isolated',
      recover_units: recoverUnits,
      dispatchable_units: [],
      in_flight_count: inFlightCount,
      remaining_slots: 0,
      forbid_redispatch: true,
    };
  }

  const effectiveCap = pilotPassed ? cap : 1;
  const remainingSlots = Math.max(0, effectiveCap - inFlightCount);
  const dispatchableUnits = [];

  if (remainingSlots > 0) {
    const candidates = pilotPassed
      ? ledger.units.filter((u) => !u.isolated && !['verified', 'content_approved'].includes(u.stage) && !IN_FLIGHT_STAGES.has(u.stage))
      : (pilot && !IN_FLIGHT_STAGES.has(pilot.stage) ? [pilot] : []);
    for (const unit of candidates) {
      if (dispatchableUnits.length >= remainingSlots) break;
      const guard = canRedispatch(unit);
      if (guard.allowed) dispatchableUnits.push(unit);
    }
  }

  return {
    paused: false,
    pause_reason: '',
    recover_units: recoverUnits,
    dispatchable_units: dispatchableUnits,
    in_flight_count: inFlightCount,
    remaining_slots: remainingSlots,
    effective_cap: effectiveCap,
    forbid_redispatch: false,
  };
}

export function formatBatchStatusSummary(ledger, { runnerActive = false, nowMs = Date.now() } = {}) {
  const total = ledger.units.length;
  let verified = 0;
  let generating = 0;
  let recoverNeeded = 0;
  let prepared = 0;
  let isolated = 0;
  for (const u of ledger.units) {
    if (u.isolated) {
      isolated += 1;
    } else if (u.stage === 'verified' || u.stage === 'content_approved') {
      verified += 1;
    } else if (u.stage === 'send_unknown' || u.stage === 'needs_review') {
      recoverNeeded += 1;
    } else if (['submitting', 'chat_bound', 'accepted', 'generating', 'extracted'].includes(u.stage)) {
      generating += 1;
    } else {
      prepared += 1;
    }
  }
  const allDone = (verified + isolated) === total && total > 0;
  const state = allDone
    ? (isolated > 0 ? 'completed_with_isolated' : 'completed')
    : (ledger.stop_requested || ledger.paused
        ? 'paused'
        : (runnerActive ? 'running' : 'paused'));
  const lastProgMs = Date.parse(ledger.last_effective_progress_at || ledger.updated_at || '');
  const secondsSinceLastProgress = Number.isFinite(lastProgMs)
    ? Math.max(0, Math.floor((nowMs - lastProgMs) / 1000))
    : null;
  const summary = `${total} 批中 ${verified} 批已验、${generating} 批生成、${recoverNeeded} 批待只读恢复、${prepared} 批未发` +
    (isolated > 0 ? `、${isolated} 批已隔离` : '') +
    (secondsSinceLastProgress !== null ? `。最近有效进展距今 ${secondsSinceLastProgress} 秒` : '');
  return {
    batch_group_id: ledger.batch_group_id,
    state,
    paused: Boolean(ledger.paused || ledger.stop_requested),
    pause_reason: ledger.stop_requested ? 'stop_requested' : (ledger.pause_reason || ''),
    total,
    verified,
    generating,
    recover_needed: recoverNeeded,
    prepared,
    isolated,
    mutex_sum: verified + generating + recoverNeeded + prepared + isolated,
    seconds_since_last_progress: secondsSinceLastProgress,
    last_effective_progress_at: ledger.last_effective_progress_at || null,
    summary,
    routing: ledger.routing,
    web_usage: 'unknown',
    agy_measured_usage: ledger.agy_measured_usage,
  };
}

export function formatBatchProgress(ledger) {
  const total = ledger.units.length;
  const counts = {
    prepared: 0,
    submitting: 0,
    chat_bound: 0,
    accepted: 0,
    generating: 0,
    extracted: 0,
    verified: 0,
    send_unknown: 0,
    needs_review: 0,
    content_approved: 0,
    isolated: 0,
  };
  for (const u of ledger.units) {
    if (u.isolated) counts.isolated += 1;
    if (Object.hasOwn(counts, u.stage)) counts[u.stage] += 1;
  }
  const boundTotal = counts.chat_bound + counts.accepted + counts.generating + counts.extracted;
  const doneTotal = counts.verified + counts.content_approved;
  const summary = `${total} 批中 ${boundTotal} 批已取得会话地址，${doneTotal} 批通过验收，${counts.send_unknown + counts.needs_review} 批待恢复/复核，其余 ${counts.prepared} 批未发` +
    (counts.isolated > 0 ? `（隔离 ${counts.isolated} 批）` : '');
  return {
    summary,
    total,
    counts,
    paused: Boolean(ledger.paused),
    pause_reason: ledger.pause_reason || '',
    routing: ledger.routing,
    agy_measured_usage: ledger.agy_measured_usage,
    web_usage: 'unknown',
  };
}
