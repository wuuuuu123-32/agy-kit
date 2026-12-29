import { ACTIVE_JOB_STATES, DEFAULTS } from './constants.mjs';
import { BridgeError, CODES, appendAuditLog, shortId } from './errors.mjs';
import { loadEncryptedResult, randomToken, saveEncryptedResult, sha256Hex } from './crypto.mjs';
import { canonicalizeWorkspace, isPathInside, sanitizeHandoff } from './evidence.mjs';
import {
  getJob,
  getJobByRequestId,
  getReviewBindingById,
  openStore,
  updateJob,
  updateReviewBinding,
} from './store.mjs';
import { createQueueClient, resolveRuntimeCandidate } from './runtime.mjs';
import { selectFinalAnswerFromItems } from './worker.mjs';

export function isBoundReviewFeatureEnabled() {
  return process.env.AGY_CODEX_BOUND_REVIEW !== '0';
}

export function formatDeliveryStateLabel(state, taskKind = null) {
  if (state === 'returned') {
    if (taskKind === 'plan') return '已收到实施安排';
    if (taskKind === 'review' || taskKind === 'verify') return '已收到审核意见';
    return '已收到回复';
  }
  const map = {
    unpaired: '待配对',
    bound_not_sent: '已绑定，未发送',
    queued: '已排队，等待当前轮结束',
    submitting: '投递中',
    delivered_queued: '已排队，等待当前轮结束',
    reviewing: '审核/处理中',
    paused: '已暂停',
    insufficient_material: '材料不足',
    delivery_unknown: '送达未知，禁止自动重发',
    target_unavailable: '未投递（目标不可用）',
    cancelled: '已取消',
  };
  return map[state] || state || '未知';
}

export function formatBoundJobSummary(job) {
  const durationMs = job.started_at
    ? (job.completed_at || Date.now()) - job.started_at
    : 0;
  const effState = job.delivery_state || job.state;
  const effTaskKind = job.task_kind || (job.review_mode === 'verify' ? 'verify' : (job.intent === 'design' ? 'plan' : 'review'));
  return {
    jobId: job.job_id,
    route: 'boundReview',
    taskKind: effTaskKind,
    deliveryMode: job.delivery_mode || 'queue_rpc',
    deliveryState: effState,
    deliveryLabel: formatDeliveryStateLabel(effState, effTaskKind),
    state: job.state,
    phase: job.phase || null,
    code: job.code || null,
    message: job.error_message || null,
    bindingId: job.binding_id || null,
    bindingRevision: job.binding_revision ?? null,
    displayTitle: job.topic_title || null,
    targetThreadShort: shortId(job.target_thread_id, 8),
    queuedSubmissionId: job.queued_submission_id || null,
    clientUserMessageId: job.client_user_message_id || null,
    targetTurnShort: shortId(job.target_turn_id, 8),
    parentJobId: job.parent_job_id || null,
    artifactHash: job.artifact_hash || null,
    mixedTurnDetected: Boolean(job.mixed_turn_detected),
    targetCanReadFiles: Boolean(job.target_can_read_files),
    durationMs: Math.max(0, Math.round(durationMs)),
    resultSha256: job.result_sha256 || null,
    resultTotalChars: job.result_total_chars ?? null,
    note: '沿用原桌面对话的模型与权限设置（分析与规划仅请求建议，不擅自替你修改文件）',
  };
}

/**
 * 探测当前运行时是否支持官方队列投递（仅做只读 list，不发消息、不碰个人主线程）。
 */
export async function probeQueueCapability({ client = null, targetThreadId = null } = {}) {
  let ownedClient = null;
  const active = client || (() => {
    const rt = resolveRuntimeCandidate();
    ownedClient = createQueueClient(rt);
    return ownedClient;
  })();
  try {
    if (ownedClient) {
      await ownedClient.initialize({ experimentalApi: true });
    }
    if (!targetThreadId) {
      return { supported: true, mode: 'queue_rpc', reason: 'runtime_initialized_with_experimental_api' };
    }
    await active.call('thread/queue/list', { threadId: targetThreadId });
    return {
      supported: true,
      mode: 'queue_rpc',
      perTurnReadOnlyEnforced: false,
      note: '支持无抢占队列入队与回执查询；沿用原对话权限与模型，不修改全局配置',
    };
  } catch (err) {
    return {
      supported: false,
      mode: 'unavailable',
      perTurnReadOnlyEnforced: false,
      reason: err?.message || 'queue_rpc_unavailable',
    };
  } finally {
    if (ownedClient) {
      await ownedClient.close().catch(() => {});
    }
  }
}

/**
 * 构造一屏内可辨认的原对话回审消息正文。
 */
export function buildBoundReviewPrompt({
  displayTitle = '当前任务',
  roundLabel = 'R1',
  reviewMode = null,
  taskKind = null,
  parentJobId = null,
  designRef = null,
  sanitized,
  targetCanReadFiles = true,
  materialRefs = [],
}) {
  const effKind = taskKind || (reviewMode === 'verify' ? 'verify' : 'review');
  const tagMap = {
    verify: '定向复验',
    review: '回审',
    plan: '方案与安排',
    diagnose: '诊断分析',
    discuss: '分歧讨论',
    followup: '续聊',
  };
  const modeTag = tagMap[effKind] || '协作';
  const lines = [
    `[AGY ${modeTag} · ${displayTitle} · ${roundLabel}] ${sanitized.goal}`,
  ];
  if (parentJobId && (effKind === 'verify' || effKind === 'followup')) {
    lines.push(`关联上轮：${shortId(parentJobId, 8)}`);
  }
  if (designRef) {
    lines.push(`参照判据：${designRef}`);
  }
  if (effKind === 'plan') {
    lines.push('请求：请给出具体实施计划、执行顺序、里程碑与验收条件，保留我的全部具体要求；仅输出方案分析，不直接执行修改。');
  } else if (effKind === 'verify') {
    lines.push('约束：只复验，不改代码。请结合上轮意见和本次改动差异逐项核对，区分亲测、证据复用和未验证项，指出仍未闭合的问题。');
  } else if (effKind === 'review') {
    lines.push('约束：只审核，不改代码。请区分亲测、证据复用和未验证项，给出是否建议交付、阻断项及最小修复条件。');
  } else if (effKind === 'diagnose') {
    lines.push('约束：只分析定位，不改代码。请区分已证实事实与推测，给出下一步核验步骤。');
  } else {
    lines.push('约束：请按本次要求直接回答；仅做分析与建议，不擅自替用户执行修改。');
  }
  if (sanitized.constraints?.length) {
    lines.push(`要求：${sanitized.constraints.slice(0, 8).join('；')}`);
  }
  if (sanitized.facts?.length) {
    lines.push(`事实：${sanitized.facts.slice(0, 10).join('；')}`);
  }
  if (sanitized.deliverable) {
    lines.push(`期望输出：${sanitized.deliverable}`);
  }
  if (targetCanReadFiles && materialRefs.length) {
    lines.push(`材料路径（本机只读核对）：${materialRefs.join(' | ')}`);
  } else if (!targetCanReadFiles) {
    lines.push('注意：当前无法确认目标具备本地文件读取能力，仅基于下方附带节选分析，未附带内容请标为未验证。');
  }
  if (sanitized.artifact) {
    lines.push(`补充材料：\n${sanitized.artifact.slice(0, 4000)}`);
  }
  if (sanitized.evidence?.length) {
    for (const ev of sanitized.evidence.slice(0, 8)) {
      lines.push(`[${ev.ref}] ${String(ev.text || '').slice(0, 1200)}`);
    }
  }
  return lines.join('\n');
}

/**
 * 纯函数：从 thread/turns/list 返回的轮次列表中精确匹配 clientUserMessageId。
 * 绝不按“最后一条回答”取结果；若同轮混入非审核用户消息立即标 MIXED_USER_TURN。
 */
export function matchTurnByClientMessageId(turns, clientUserMessageId, targetThreadId) {
  if (!Array.isArray(turns) || !clientUserMessageId) {
    return { status: 'not_found' };
  }
  for (const turn of turns) {
    if (!turn || !Array.isArray(turn.items)) continue;
    const userMessages = turn.items.filter((it) => it && it.type === 'userMessage');
    const matched = userMessages.filter((it) => it.clientId === clientUserMessageId);
    if (!matched.length) continue;

    // 防混入校验：同一 turn 内出现多条 userMessage 或其他 clientId，停止自动回传！
    const foreignUsers = userMessages.filter((it) => it.clientId !== clientUserMessageId);
    if (foreignUsers.length > 0 || userMessages.length > 1) {
      return {
        status: 'mixed_user_turn',
        turnId: turn.id || null,
        userMessageCount: userMessages.length,
      };
    }

    if (turn.status === 'inProgress') {
      return { status: 'in_progress', turnId: turn.id || null };
    }
    if (turn.status === 'interrupted') {
      return { status: 'interrupted', turnId: turn.id || null };
    }
    if (turn.status === 'failed') {
      return { status: 'failed', turnId: turn.id || null };
    }
    if (turn.status === 'completed') {
      const wrapped = turn.items.map((item) => ({
        threadId: targetThreadId,
        turnId: turn.id,
        item,
      }));
      const ans = selectFinalAnswerFromItems(wrapped, targetThreadId, turn.id, {
        allowPhaseUnknownFallback: true,
      });
      if (ans.ok) {
        return {
          status: 'completed',
          turnId: turn.id || null,
          text: ans.text,
          evidenceSource: ans.source,
        };
      }
      return {
        status: 'answer_uncertain',
        turnId: turn.id || null,
        code: ans.code,
      };
    }
    return { status: 'unknown_turn_status', turnId: turn.id || null, turnStatus: turn.status };
  }
  return { status: 'not_found' };
}

/**
 * 严格单次投递到已绑定的个人 Codex 原线程队列。
 * 绝不调用 thread/start / thread/fork / thread/resume / turn/start / turn/interrupt。
 */
export async function submitBoundReview({
  requestId,
  workspace,
  binding,
  intent,
  taskKind = null,
  handoff,
  sessionKey = null,
  accountHash,
  hostId,
  reviewMode = null,
  designRef = null,
  parentJobId = null,
  artifactHash = null,
  roundLabel = 'R1',
  targetCanReadFiles = true,
  materialRefs = [],
  client = null,
}) {
  if (!isBoundReviewFeatureEnabled()) {
    throw new BridgeError(CODES.QUEUE_UNSUPPORTED, '原对话回审功能开关已关闭（AGY_CODEX_BOUND_REVIEW=0），未新建聊天');
  }
  if (!requestId || typeof requestId !== 'string' || !requestId.trim()) {
    throw new BridgeError(CODES.INVALID_INPUT, 'requestId 不能为空');
  }
  if (!binding) {
    throw new BridgeError(CODES.REVIEW_NOT_BOUND, '当前任务尚未绑定原 Codex 对话，请先通过最近对话选择器配对');
  }
  if (binding.account_hash !== accountHash || binding.host_id !== hostId) {
    throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号或宿主与绑定不一致，已暂停回审');
  }
  if (sessionKey && binding.agy_session_key !== sessionKey) {
    throw new BridgeError(CODES.SESSION_IDENTITY_MISMATCH, '绑定不属于当前 AGY 对话，已拒绝跨会话投递');
  }

  const ws = canonicalizeWorkspace(workspace);
  const db = openStore();

  // 发送前二次核对最新绑定状态与修订号：换绑/解绑/暂停后，旧的未发任务立即作废
  const liveBinding = getReviewBindingById(db, binding.binding_id);
  if (!liveBinding || liveBinding.status === 'revoked') {
    throw new BridgeError(CODES.BINDING_STALE, '绑定已解绑或已换绑，本次未发送任务已作废');
  }
  if (liveBinding.revision !== binding.revision || liveBinding.target_thread_id !== binding.target_thread_id) {
    throw new BridgeError(CODES.BINDING_STALE, '绑定版本已变更，已取消向旧目标发送');
  }
  if (liveBinding.status === 'paused') {
    throw new BridgeError(CODES.REVIEW_PAUSED, '当前回审绑定已暂停，待发任务保持挂起');
  }
  if (liveBinding.status !== 'active') {
    throw new BridgeError(CODES.TARGET_UNAVAILABLE, `当前回审绑定状态为 ${liveBinding.status}，未新建聊天`);
  }
  if (liveBinding.delivery_mode !== 'queue_rpc') {
    throw new BridgeError(CODES.QUEUE_UNSUPPORTED, '当前绑定不支持自动队列投递，未新建聊天');
  }

  // 材料范围越界检查：不允许默默扩大原绑定允许的材料目录范围
  if (liveBinding.allowed_artifact_roots_json && Array.isArray(materialRefs) && materialRefs.length > 0) {
    let allowedRoots = [];
    try { allowedRoots = JSON.parse(liveBinding.allowed_artifact_roots_json) || []; } catch { allowedRoots = []; }
    if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
      for (const ref of materialRefs) {
        if (!ref || typeof ref !== 'string') continue;
        const okRoot = allowedRoots.some((root) => {
          try { return isPathInside(ref, root); } catch { return false; }
        });
        if (!okRoot) {
          throw new BridgeError(
            CODES.SCOPE_EXPAND_CONFIRMATION_REQUIRED,
            '材料路径超出当前绑定允许的目录范围，请用户确认是否扩大材料范围后再投递'
          );
        }
      }
    }
  }

  const reqId = requestId.trim();
  const sanitized = sanitizeHandoff(intent, handoff, ws.realPath);
  const effTaskKind = taskKind || (reviewMode === 'verify' ? 'verify' : (intent === 'design' ? 'plan' : (intent === 'diagnose' ? 'diagnose' : (intent === 'discuss' ? 'discuss' : (intent === 'followup' ? 'followup' : 'review')))));
  const effectiveDesignRef = designRef || liveBinding.design_ref || null;
  const computedArtifactHash = artifactHash || sha256Hex(JSON.stringify({
    artifact: sanitized.artifact || null,
    evidence: sanitized.evidence || [],
    materialRefs,
  })).slice(0, 16);

  const payloadHash = sha256Hex(JSON.stringify({
    mode: 'boundReview',
    bindingId: liveBinding.binding_id,
    bindingRevision: liveBinding.revision,
    intent,
    taskKind: effTaskKind,
    reviewMode: reviewMode || null,
    parentJobId: parentJobId || null,
    artifactHash: computedArtifactHash,
    handoff: sanitized,
  }));

  // 事务性幂等检查 + 落盘 submitting（严禁 RPC 先发后落盘）
  db.exec('BEGIN IMMEDIATE');
  let jobId;
  try {
    const existing = getJobByRequestId(db, accountHash, ws.workspaceKey, reqId);
    if (existing) {
      db.exec('COMMIT');
      if (existing.payload_hash !== payloadHash) {
        throw new BridgeError(CODES.REQUEST_CONFLICT, '相同的 requestId 已存在但请求内容不一致');
      }
      return {
        code: CODES.ACCEPTED,
        deduplicated: true,
        data: formatBoundJobSummary(existing),
      };
    }

    // 同一目标线程已有未完成的 boundReview 时，不并发双发
    const activeSameTarget = db.prepare(`
      SELECT * FROM jobs
      WHERE target_thread_id = ? AND route = 'boundReview'
        AND state IN ('queued','submitting','running')
      ORDER BY created_at ASC LIMIT 1
    `).get(liveBinding.target_thread_id);
    if (activeSameTarget) {
      db.exec('COMMIT');
      throw new BridgeError(
        CODES.THREAD_BUSY,
        '目标 Codex 对话已有上一单协作请求正在排队或执行中，请等待其完成或取消后再发下一单',
        { activeJobId: activeSameTarget.job_id, targetThreadShort: shortId(liveBinding.target_thread_id, 8) }
      );
    }

    jobId = randomToken('job', 8);
    const now = Date.now();
    db.prepare(`
      INSERT INTO jobs (
        job_id, account_hash, workspace_key, request_id, payload_hash,
        topic_id, topic_title, session_key, intent, route, route_reason,
        reply_to_job_id, bridge_thread_id, client_user_message_id,
        state, phase, code, purpose, review_mode, task_kind, design_ref,
        delivery_mode, binding_id, binding_revision, target_thread_id,
        parent_job_id, artifact_hash, delivery_state, target_can_read_files,
        started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'boundReview', ?, ?, NULL, ?, 'submitting', 'queue_add', 'ACCEPTED', 'review', ?, ?, ?, 'queue_rpc', ?, ?, ?, ?, ?, 'submitting', ?, ?, ?, ?)
    `).run(
      jobId, accountHash, ws.workspaceKey, reqId, payloadHash,
      liveBinding.topic_key, liveBinding.display_title || '原对话协作', sessionKey || null, intent,
      '命中个人原对话绑定，经官方队列无抢占投递',
      parentJobId || null, reqId,
      reviewMode || null, effTaskKind, effectiveDesignRef,
      liveBinding.binding_id, liveBinding.revision, liveBinding.target_thread_id,
      parentJobId || null, computedArtifactHash, targetCanReadFiles ? 1 : 0,
      now, now, now
    );
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  const promptText = buildBoundReviewPrompt({
    displayTitle: liveBinding.display_title || ws.shortName,
    roundLabel,
    reviewMode,
    taskKind: effTaskKind,
    parentJobId,
    designRef: effectiveDesignRef,
    sanitized,
    targetCanReadFiles,
    materialRefs,
  });

  let ownedClient = null;
  const activeClient = client || (() => {
    const rt = resolveRuntimeCandidate({ workspace: ws.realPath });
    ownedClient = createQueueClient(rt);
    return ownedClient;
  })();

  try {
    if (ownedClient) {
      await ownedClient.initialize({ experimentalApi: true });
    }
    const resp = await activeClient.call('thread/queue/add', {
      threadId: binding.target_thread_id,
      clientUserMessageId: reqId,
      input: [{ type: 'text', text: promptText }],
    });
    const queuedId = resp?.queuedSubmission?.id || null;
    if (!queuedId) {
      // 回执异常：立即进入只读对账，不自动重发
      const reconciled = await _reconcileSubmission(activeClient, binding.target_thread_id, reqId);
      if (reconciled.found) {
        const updated = updateJob(db, jobId, {
          queued_submission_id: reconciled.queuedSubmissionId || null,
          target_turn_id: reconciled.turnId || null,
          state: reconciled.turnId ? 'running' : 'queued',
          delivery_state: reconciled.turnId ? 'reviewing' : 'delivered_queued',
          phase: reconciled.turnId ? 'reviewing' : 'queued_waiting_idle',
          code: CODES.ACCEPTED,
        });
        return { code: CODES.ACCEPTED, data: formatBoundJobSummary(updated) };
      }
      const unknownJob = updateJob(db, jobId, {
        state: 'delivery_unknown',
        delivery_state: 'delivery_unknown',
        phase: 'missing_queue_receipt',
        code: CODES.DELIVERY_UNKNOWN,
        error_message: '投递回执缺失且未在队列/轮次中定位到该请求，已标为送达未知（禁止自动重投）',
      });
      return { code: CODES.DELIVERY_UNKNOWN, data: formatBoundJobSummary(unknownJob) };
    }

    const updated = updateJob(db, jobId, {
      queued_submission_id: queuedId,
      state: 'queued',
      delivery_state: 'delivered_queued',
      phase: 'queued_waiting_idle',
      code: CODES.ACCEPTED,
    });
    updateReviewBinding(db, binding.binding_id, {
      last_verified_at: Date.now(),
      last_error: null,
    });
    appendAuditLog({
      event: 'bound_review_queued',
      jobId,
      route: 'boundReview',
      state: 'queued',
      code: CODES.ACCEPTED,
    });
    return { code: CODES.ACCEPTED, data: formatBoundJobSummary(updated) };
  } catch (err) {
    // RPC 异常：先只读对账该 clientUserMessageId 是否实际已入队/开跑
    let reconciled = { found: false };
    try {
      reconciled = await _reconcileSubmission(activeClient, binding.target_thread_id, reqId);
    } catch {}
    if (reconciled.found) {
      const updated = updateJob(db, jobId, {
        queued_submission_id: reconciled.queuedSubmissionId || null,
        target_turn_id: reconciled.turnId || null,
        state: reconciled.turnId ? 'running' : 'queued',
        delivery_state: reconciled.turnId ? 'reviewing' : 'delivered_queued',
        phase: 'reconciled_after_error',
        code: CODES.ACCEPTED,
      });
      return { code: CODES.ACCEPTED, data: formatBoundJobSummary(updated) };
    }
    const msg = err instanceof BridgeError ? err.message : (err?.message || '队列投递异常');
    const isUnsupported = /requires experimentalApi|Method not found|not support thread\/queue/i.test(msg);
    const code = isUnsupported ? CODES.QUEUE_UNSUPPORTED : CODES.DELIVERY_UNKNOWN;
    const updated = updateJob(db, jobId, {
      state: isUnsupported ? 'failed' : 'delivery_unknown',
      delivery_state: isUnsupported ? 'target_unavailable' : 'delivery_unknown',
      phase: 'submit_error',
      code,
      error_message: isUnsupported
        ? '当前 Codex 运行时不支持无抢占队列投递，未新建聊天'
        : `投递结果未知（${msg}），已禁止自动重投，请先只读查询状态`,
    });
    updateReviewBinding(db, binding.binding_id, {
      last_error: code,
      ...(isUnsupported ? { status: 'unavailable', delivery_mode: 'unavailable' } : {}),
    });
    return { code, data: formatBoundJobSummary(updated) };
  } finally {
    if (ownedClient) {
      await ownedClient.close().catch(() => {});
    }
  }
}

async function _reconcileSubmission(client, targetThreadId, clientUserMessageId) {
  const qResp = await client.call('thread/queue/list', { threadId: targetThreadId });
  const qItems = Array.isArray(qResp?.data) ? qResp.data : [];
  const qHit = qItems.find((x) => x && x.clientUserMessageId === clientUserMessageId);
  if (qHit) {
    return { found: true, location: 'queue', queuedSubmissionId: qHit.id };
  }
  const tResp = await client.call('thread/turns/list', {
    threadId: targetThreadId,
    itemsView: 'full',
    sortDirection: 'desc',
    limit: 20,
  });
  const m = matchTurnByClientMessageId(tResp?.data, clientUserMessageId, targetThreadId);
  if (m.status !== 'not_found') {
    return { found: true, location: 'turn', turnId: m.turnId, match: m };
  }
  return { found: false };
}

function sliceResultPage(text, cursor = 0, maxChars = DEFAULTS.maxPageChars) {
  const chars = [...String(text ?? '')];
  const totalLength = chars.length;
  const start = Math.max(0, Math.min(Number(cursor) || 0, totalLength));
  const end = Math.min(start + Math.max(1, maxChars), totalLength);
  return {
    text: chars.slice(start, end).join(''),
    cursor: start,
    nextCursor: end < totalLength ? end : null,
    totalLength,
  };
}

/**
 * 只读轮询原线程队列与轮次，精确按 clientUserMessageId 提取对应审核结论。
 */
export async function pollBoundReviewOnce({ jobId, accountHash, cursor = 0, client = null }) {
  const db = openStore();
  const job = getJob(db, jobId);
  if (!job || (accountHash && job.account_hash !== accountHash)) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定回审任务');
  }
  if (job.result_stored) {
    const cached = loadEncryptedResult(jobId);
    if (cached && typeof cached.text === 'string') {
      return {
        ...formatBoundJobSummary(job),
        result: sliceResultPage(cached.text, cursor),
        source: 'encrypted_cache',
      };
    }
  }
  const canReconcileOriginInterrupted = job.state === 'interrupted'
    && job.phase === 'origin_turn_interrupted'
    && !job.cancel_requested;
  if (!ACTIVE_JOB_STATES.has(job.state) && job.state !== 'delivery_unknown' && !canReconcileOriginInterrupted) {
    return { ...formatBoundJobSummary(job), result: null };
  }

  let ownedClient = null;
  const activeClient = client || (() => {
    const rt = resolveRuntimeCandidate();
    ownedClient = createQueueClient(rt);
    return ownedClient;
  })();

  try {
    if (ownedClient) {
      await ownedClient.initialize({ experimentalApi: true });
    }
    if (job.delivery_mode !== 'initial_turn') {
      const qResp = await activeClient.call('thread/queue/list', { threadId: job.target_thread_id });
      const qItems = Array.isArray(qResp?.data) ? qResp.data : [];
      const qHit = qItems.find((x) =>
        x && (x.clientUserMessageId === job.client_user_message_id || (job.queued_submission_id && x.id === job.queued_submission_id))
      );
      if (qHit) {
        const updated = updateJob(db, jobId, {
          queued_submission_id: qHit.id,
          state: 'queued',
          delivery_state: 'delivered_queued',
          phase: 'queued_waiting_idle',
        });
        return { ...formatBoundJobSummary(updated), result: null, queuePosition: qItems.indexOf(qHit) + 1 };
      }
    }

    const tResp = await activeClient.call('thread/turns/list', {
      threadId: job.target_thread_id,
      itemsView: 'full',
      sortDirection: 'desc',
      limit: 20,
    });
    const m = matchTurnByClientMessageId(tResp?.data, job.client_user_message_id, job.target_thread_id);

    if (m.status === 'mixed_user_turn') {
      const updated = updateJob(db, jobId, {
        target_turn_id: m.turnId,
        mixed_turn_detected: 1,
        state: 'failed',
        delivery_state: 'paused',
        phase: 'mixed_user_turn',
        code: CODES.MIXED_USER_TURN,
        error_message: '检测到审核轮混入用户其他发言，已停止自动回传以防隐私混杂，请在原 Codex 对话查看',
        completed_at: Date.now(),
      });
      return { ...formatBoundJobSummary(updated), result: null };
    }

    if (m.status === 'in_progress') {
      const updated = updateJob(db, jobId, {
        target_turn_id: m.turnId,
        state: 'running',
        delivery_state: 'reviewing',
        phase: 'reviewing_in_origin_thread',
      });
      return { ...formatBoundJobSummary(updated), result: null };
    }

    if (m.status === 'interrupted') {
      const updated = updateJob(db, jobId, {
        target_turn_id: m.turnId,
        state: 'interrupted',
        delivery_state: 'cancelled',
        phase: 'origin_turn_interrupted',
        completed_at: Date.now(),
      });
      return { ...formatBoundJobSummary(updated), result: null };
    }

    if (m.status === 'failed') {
      const updated = updateJob(db, jobId, {
        target_turn_id: m.turnId,
        state: 'failed',
        delivery_state: 'target_unavailable',
        phase: 'origin_turn_failed',
        code: CODES.RPC_ERROR,
        error_message: '原 Codex 对话执行该审核轮失败',
        completed_at: Date.now(),
      });
      return { ...formatBoundJobSummary(updated), result: null };
    }

    if (m.status === 'completed') {
      const contentSha = sha256Hex(Buffer.from(m.text, 'utf8'));
      const totalChars = [...m.text].length;
      const stored = saveEncryptedResult(jobId, {
        jobId,
        threadId: job.target_thread_id,
        turnId: m.turnId,
        clientUserMessageId: job.client_user_message_id,
        text: m.text,
        evidenceSource: m.evidenceSource,
        route: 'boundReview',
      });
      const updated = updateJob(db, jobId, {
        target_turn_id: m.turnId,
        state: 'completed',
        delivery_state: 'returned',
        phase: 'done',
        code: CODES.OK,
        error_message: null,
        evidence_source: m.evidenceSource,
        result_stored: stored.stored ? 1 : 0,
        result_sha256: contentSha,
        result_total_chars: totalChars,
        completed_at: Date.now(),
      });
      if (job.binding_id) {
        const b = getReviewBindingById(db, job.binding_id);
        if (b && b.status === 'active') {
          updateReviewBinding(db, b.binding_id, { last_verified_at: Date.now(), last_error: null });
        }
      }
      return {
        ...formatBoundJobSummary(updated),
        result: sliceResultPage(m.text, cursor),
        source: 'origin_thread_readonly_poll',
      };
    }

    if (m.status === 'answer_uncertain') {
      const updated = updateJob(db, jobId, {
        target_turn_id: m.turnId,
        state: 'uncertain',
        delivery_state: 'delivery_unknown',
        phase: 'answer_uncertain',
        code: CODES.ANSWER_UNCERTAIN,
        error_message: '原对话轮次已完成但未提取到唯一最终审核结论，请在原 Codex 对话查看',
      });
      return { ...formatBoundJobSummary(updated), result: null };
    }

    // 既不在队列也没出现在 turns 中：给足落盘过渡期（queueSettleGraceMs），否则标送达未知
    const elapsed = Date.now() - (job.started_at || job.created_at || 0);
    if (elapsed < DEFAULTS.queueSettleGraceMs && job.queued_submission_id) {
      return { ...formatBoundJobSummary(job), result: null };
    }
    const unknownJob = updateJob(db, jobId, {
      state: 'delivery_unknown',
      delivery_state: 'delivery_unknown',
      phase: 'not_found_in_queue_or_turns',
      code: CODES.DELIVERY_UNKNOWN,
      error_message: '未在原对话队列或近期轮次中定位到该回审请求，禁止自动重投',
    });
    return { ...formatBoundJobSummary(unknownJob), result: null };
  } finally {
    if (ownedClient) {
      await ownedClient.close().catch(() => {});
    }
  }
}

export async function waitForBoundReview({ jobId, waitMs = DEFAULTS.defaultWaitMs, accountHash = null, client = null }) {
  const capped = Math.max(0, Math.min(Number(waitMs) || DEFAULTS.defaultWaitMs, DEFAULTS.maxWaitMs));
  const deadline = Date.now() + capped;
  let last = await pollBoundReviewOnce({ jobId, accountHash, client });
  while (
    ACTIVE_JOB_STATES.has(last.state) &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, Math.min(DEFAULTS.queuePollIntervalMs, Math.max(200, deadline - Date.now()))));
    last = await pollBoundReviewOnce({ jobId, accountHash, client });
  }
  return last;
}

/**
 * 安全取消回审任务：
 * - 若仍在远端队列中未开始，调用 thread/queue/delete 撤回；
 * - 若已在原对话运行中，仅停止本地等待，绝不调用 turn/interrupt！
 */
export async function cancelBoundReviewJob({ jobId, accountHash = null, client = null }) {
  const db = openStore();
  const job = getJob(db, jobId);
  if (!job || (accountHash && job.account_hash !== accountHash)) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定回审任务');
  }
  if (!ACTIVE_JOB_STATES.has(job.state)) {
    return formatBoundJobSummary(job);
  }
  if (job.state === 'queued' && job.queued_submission_id) {
    let ownedClient = null;
    const activeClient = client || (() => {
      const rt = resolveRuntimeCandidate();
      ownedClient = createQueueClient(rt);
      return ownedClient;
    })();
    try {
      if (ownedClient) {
        await ownedClient.initialize({ experimentalApi: true });
      }
      const delResp = await activeClient.call('thread/queue/delete', {
        threadId: job.target_thread_id,
        queuedSubmissionId: job.queued_submission_id,
      });
      if (delResp?.deleted) {
        const updated = updateJob(db, jobId, {
          cancel_requested: 1,
          state: 'interrupted',
          delivery_state: 'cancelled',
          phase: 'retracted_from_queue',
          code: CODES.OK,
          error_message: '已从原对话队列安全撤回',
          completed_at: Date.now(),
        });
        return formatBoundJobSummary(updated);
      }
    } catch {
      // 可能已被桌面端取走开始执行，降级为仅停止本地等待
    } finally {
      if (ownedClient) {
        await ownedClient.close().catch(() => {});
      }
    }
  }
  const updated = updateJob(db, jobId, {
    cancel_requested: 1,
    state: 'interrupted',
    delivery_state: 'cancelled',
    phase: 'stopped_waiting_no_interrupt',
    code: CODES.OK,
    error_message: '已停止本地等待（不会向个人原对话发送 turn/interrupt）',
    completed_at: Date.now(),
  });
  return formatBoundJobSummary(updated);
}
