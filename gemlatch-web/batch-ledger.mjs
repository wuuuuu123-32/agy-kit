// 多日/多批任务可续作台账与路由调度模块（零外部依赖，严格基于证据推进状态）。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { FORBID_REDISPATCH_STAGES, canRedispatch, computeLogicalTaskId, writeJsonAtomic } from './handoff.mjs';

export const SHARED_ENV_FAULTS = new Set([
  'auth_required',
  'auth_unknown',
  'auth_signal_conflict',
  'guest_session_blocked',
  'browser_disconnected',
  'quiet_browser_conflict',
  'quiet_profile_busy',
  'quiet_proxy_unavailable',
  'copy_button_missing',
  'extract_failed',
  'services_not_ready',
]);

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
      attempt_no: 0,
      isolated: false,
      last_reason: '',
      content_approved: false,
      updated_at: new Date().toISOString(),
    };
  });

  const routing = estimateBatchRouting({
    units: normalized,
    explicitChannel,
    totalEstimatedChars,
  });

  return {
    schema_version: 1,
    batch_group_id: String(batchGroupId),
    max_parallel: Math.max(1, Number(maxParallel) || 1),
    paused: false,
    pause_reason: '',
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
  if (patch.last_reason !== undefined) unit.last_reason = String(patch.last_reason || '');
  if (patch.content_approved !== undefined) unit.content_approved = Boolean(patch.content_approved);
  if (patch.isolated !== undefined) unit.isolated = Boolean(patch.isolated);
  if (patch.attempt_no !== undefined) unit.attempt_no = Number(patch.attempt_no);
  unit.updated_at = new Date().toISOString();

  const reason = String(patch.last_reason || patch.reason || '');
  if (SHARED_ENV_FAULTS.has(reason)) {
    ledger.paused = true;
    ledger.pause_reason = reason;
  } else if (reason === 'incomplete_document') {
    unit.isolated = true;
  }
  ledger.updated_at = new Date().toISOString();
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
