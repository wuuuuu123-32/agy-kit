import { setTimeout as sleep } from 'node:timers/promises';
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

// turn/start 的宿主必须活到该轮结束，不能跟随 MCP 等待片结束。
// 仅在首轮执行期间保留连接。完成通知丢失时，即使 AGY 暂停等待也要释放写入权。
const initialOwners = new Map();
export function retainInitialTurn(client, job) {
  const id = job.job_id;
  return new Promise(resolve => {
    let settled = false;
    let timer;
    let probing = null;
    const finish = async (disconnected = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off('notification', onEvent);
      client.off('disconnect', onDisconnect);
      let result = null;
      try {
        if (!disconnected) {
          result = await pollBoundReviewOnce({ jobId: id, accountHash: job.account_hash, client });
        }
      } catch {
        // 已投递，正文尚未落盘时仍可按原 jobId recover。
      } finally {
        await client.close().catch(() => {});
        initialOwners.delete(id);
        resolve(result);
      }
    };
    const onDisconnect = () => void finish(true);
    const onEvent = msg => {
      if (msg?.method === 'turn/completed' && msg.params?.threadId === job.target_thread_id
          && msg.params?.turn?.id === job.target_turn_id) void finish();
    };
    const probe = () => {
      if (settled || probing) return probing;
      clearTimeout(timer);
      probing = scanTurnsForClientMessage(client, job.target_thread_id,
        job.client_user_message_id, { expectedTurnId: job.target_turn_id })
        .then(({ match }) => {
          if (match.turnId === job.target_turn_id &&
              ['completed', 'failed', 'answer_uncertain'].includes(match.status)) return finish();
        }).finally(() => {
          probing = null;
          if (!settled) scheduleProbe();
        });
      return probing;
    };
    const scheduleProbe = () => {
      timer = setTimeout(() => { probe()?.catch(() => {}); }, DEFAULTS.maxWaitMs);
      timer.unref();
    };
    initialOwners.set(id, { client, probe });
    scheduleProbe();
    client.on('notification', onEvent);
    client.once('disconnect', onDisconnect);
    if (client.closed) onDisconnect();
    else for (const msg of client.drainBufferedNotifications()) onEvent(msg);
  });
}

export function isBoundReviewFeatureEnabled() {
  return process.env.AGY_CODEX_BOUND_REVIEW !== '0';
}

export function isUserStoppedBoundJob(job) {
  if (!job) return false;
  return Boolean(
    job.cancel_requested ||
    job.phase === 'retracted_from_queue' ||
    job.phase === 'stopped_waiting_no_interrupt'
  );
}

export function canReconcileOriginInterrupted(job) {
  if (!job) return false;
  return job.state === 'interrupted'
    && job.phase === 'origin_turn_interrupted'
    && !job.cancel_requested;
}

export function isVerifyingBoundJob(job) {
  if (!job || isUserStoppedBoundJob(job)) return false;
  if (job.state === 'running' && (job.phase === 'verifying_origin_status' || job.phase === 'verifying_final_answer')) {
    return true;
  }
  if (job.state === 'uncertain' && job.phase === 'answer_uncertain') {
    return true;
  }
  return canReconcileOriginInterrupted(job);
}

export function shouldContinueWaitingBoundJob(job) {
  if (!job || isUserStoppedBoundJob(job)) return false;
  if (job.state === 'completed' || job.state === 'failed') return false;
  if (ACTIVE_JOB_STATES.has(job.state)) return true;
  if (job.state === 'uncertain' && job.phase === 'answer_uncertain') return true;
  return canReconcileOriginInterrupted(job);
}

function computeBackoffMs(attempt = 0, verifying = false) {
  if (!verifying) return DEFAULTS.queuePollIntervalMs;
  const sched = DEFAULTS.boundReviewBackoffScheduleMs;
  const idx = Math.max(0, Math.min(attempt, sched.length - 1));
  return sched[idx];
}

function isNonRetryableBridgeError(err) {
  if (!(err instanceof BridgeError)) return false;
  return [
    CODES.JOB_NOT_FOUND,
    CODES.ACCOUNT_MISMATCH,
    CODES.SESSION_IDENTITY_MISSING,
    CODES.SESSION_IDENTITY_MISMATCH,
    CODES.MIXED_USER_TURN,
    CODES.THREAD_CHANGED,
    CODES.QUEUE_UNSUPPORTED,
  ].includes(err.code);
}

export function formatDeliveryStateLabel(state, taskKind = null, phase = null) {
  if (phase === 'origin_unresolved') return '旧轮未取得正文，已释放占用，可按原任务补查';
  if (phase === 'stopped_waiting_no_interrupt') return '已停止本地等待（原 Codex 仍可能继续）';
  if (phase === 'retracted_from_queue') return '已从队列撤回';
  if (phase === 'verifying_origin_status') return '已送达，正在核实审核状态，未重发';
  if (phase === 'verifying_final_answer' || phase === 'answer_uncertain') return '已完成，正文暂未核实';
  if (phase === 'origin_turn_interrupted' && state !== 'returned') return '待核实（旧记录曾见中断信号，未重发）';
  if (phase === 'mixed_user_turn') return '已暂停回传（同轮混入其他发言）';
  if (phase === 'turn_id_conflict') return '已暂停回传（轮次标识冲突）';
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
    verifying: '已送达，正在核实审核状态，未重发',
    paused: '已暂停',
    insufficient_material: '材料不足',
    delivery_unknown: '送达未知，禁止自动重发',
    target_unavailable: '未投递（目标不可用）',
    cancelled: '已取消',
  };
  return map[state] || state || '未知';
}

export function formatBoundJobSummary(job, { observationSource = 'cache', nextWaitDelayMs = null, waitSliceExhausted = false } = {}) {
  const durationMs = job.started_at
    ? (job.completed_at || Date.now()) - job.started_at
    : 0;
  const effState = job.delivery_state || job.state;
  const effTaskKind = job.task_kind || (job.review_mode === 'verify' ? 'verify' : (job.intent === 'design' ? 'plan' : 'review'));
  const verifying = isVerifyingBoundJob(job);
  const canContinue = shouldContinueWaitingBoundJob(job);
  const userStopped = isUserStoppedBoundJob(job);
  const needsRecheck = job.phase === 'origin_unresolved' || verifying || (job.state === 'delivery_unknown' && !userStopped);
  const suggestedPollMs = canContinue
    ? (nextWaitDelayMs ?? computeBackoffMs(verifying ? 1 : 0, verifying))
    : null;
  return {
    jobId: job.job_id,
    route: 'boundReview',
    taskKind: effTaskKind,
    deliveryMode: job.delivery_mode || 'queue_rpc',
    deliveryState: effState,
    deliveryLabel: formatDeliveryStateLabel(effState, effTaskKind, job.phase || null),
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
    hasFinalResult: Boolean(job.result_stored),
    observationSource,
    shouldContinueWaiting: canContinue,
    needsRecheck,
    userCancelConfirmed: userStopped,
    waitSliceExhausted: Boolean(waitSliceExhausted),
    suggestedPollMs,
    durationMs: Math.max(0, Math.round(durationMs)),
    resultSha256: job.result_sha256 || null,
    resultTotalChars: job.result_total_chars ?? null,
    note: needsRecheck
      ? '状态仍待实时核实，请勿当作已取消或重发；请继续 wait 或 result 核对同一 jobId。'
      : '沿用原桌面对话的模型与权限设置（分析与规划仅请求建议，不擅自替你修改文件）',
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
export function matchTurnByClientMessageId(turns, clientUserMessageId, targetThreadId, { expectedTurnId = null } = {}) {
  if (!Array.isArray(turns) || !clientUserMessageId) {
    return { status: 'not_found' };
  }
  for (const turn of turns) {
    if (!turn || !Array.isArray(turn.items)) continue;
    const userMessages = turn.items.filter((it) => it && it.type === 'userMessage');
    const matched = userMessages.filter((it) => it.clientId === clientUserMessageId);
    if (!matched.length) continue;

    // 已知 targetTurnId 时交叉核对，冲突立即拒绝回传
    if (expectedTurnId && turn.id && turn.id !== expectedTurnId) {
      return {
        status: 'turn_id_conflict',
        turnId: turn.id,
        expectedTurnId,
      };
    }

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

  // 有新请求才复核同一会话遗留的运行单，不重投旧任务。RPC 期间不持有数据库锁。
  const prior = db.prepare(`
    SELECT * FROM jobs WHERE target_thread_id = ? AND route = 'boundReview'
      AND state = 'running' AND account_hash = ? AND session_key = ? LIMIT 1
  `).get(liveBinding.target_thread_id, accountHash, sessionKey);
  if (prior &&
      !getJobByRequestId(db, accountHash, ws.workspaceKey, reqId)) {
    try {
      await pollBoundReviewOnce({ jobId: prior.job_id, accountHash, client, deepScan: true });
    } catch { /* 不确定时仍由事务内 THREAD_BUSY 保护 */ }
    const current = getReviewBindingById(db, binding.binding_id);
    if (!current || current.status !== 'active' || current.revision !== liveBinding.revision ||
        current.target_thread_id !== liveBinding.target_thread_id) {
      throw new BridgeError(CODES.BINDING_STALE, '复核期间绑定发生变化，未投递');
    }
  }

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
 * 并发安全的条件状态更新：写库前在 IMMEDIATE 事务内复核最新行。
 * - 已 completed 且有结果的记录绝不被较晚到达的 verifying/in_progress/not_found/interrupted 覆盖；
 * - 用户已停止等待/撤回（cancel_requested=1 等）绝不被迟到响应恢复；
 * - 已确认 mixed_user_turn / turn_id_conflict / origin_turn_failed 绝不被倒退覆盖。
 */
function applyBoundPollTransition(db, jobId, patch, { isFinalCompletion = false } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const cur = getJob(db, jobId);
    if (!cur) {
      db.exec('COMMIT');
      return { applied: false, reason: 'missing', job: null };
    }
    if (isUserStoppedBoundJob(cur)) {
      db.exec('COMMIT');
      return { applied: false, reason: 'user_stopped', job: cur };
    }
    if (cur.state === 'completed' && cur.result_stored) {
      db.exec('COMMIT');
      return { applied: false, reason: 'already_completed', job: cur };
    }
    if (!isFinalCompletion && (
      cur.phase === 'origin_unresolved' ||
      cur.phase === 'mixed_user_turn' ||
      cur.phase === 'turn_id_conflict' ||
      cur.phase === 'origin_turn_failed'
    )) {
      db.exec('COMMIT');
      return { applied: false, reason: 'terminal_protected', job: cur };
    }
    if (patch.target_turn_id && cur.target_turn_id && patch.target_turn_id !== cur.target_turn_id) {
      const conflictJob = updateJob(db, jobId, {
        state: 'failed',
        delivery_state: 'paused',
        phase: 'turn_id_conflict',
        code: CODES.THREAD_CHANGED,
        error_message: '检测到目标轮次 ID 与先前记录冲突，已停止自动回传以防串轮',
        completed_at: Date.now(),
      });
      db.exec('COMMIT');
      return { applied: true, conflict: true, job: conflictJob };
    }
    // 相同核实信号不反复刷新 updated_at，以它记录本段连续核实的起点。
    if (patch.delivery_state === 'verifying' && cur.phase === patch.phase &&
        cur.state === 'running' && cur.target_turn_id === patch.target_turn_id) {
      db.exec('COMMIT');
      return { applied: false, reason: 'still_verifying', job: cur };
    }
    if (patch.phase === 'origin_unresolved' && (cur.phase !== patch.expectedPhase ||
        cur.updated_at !== patch.expectedUpdated || cur.target_turn_id !== patch.target_turn_id)) {
      db.exec('COMMIT');
      return { applied: false, reason: 'newer_observation', job: cur };
    }
    const updated = updateJob(db, jobId, patch);
    db.exec('COMMIT');
    return { applied: true, job: updated };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

async function scanTurnsForClientMessage(client, targetThreadId, clientUserMessageId, {
  expectedTurnId = null,
  deepScan = false,
} = {}) {
  const maxPages = (deepScan || expectedTurnId) ? DEFAULTS.boundReviewMaxTurnScanPages : 1;
  let listCursor = null;
  let pagesRead = 0;
  let newerCompleted = false;
  for (let i = 0; i < maxPages; i += 1) {
    const params = {
      threadId: targetThreadId,
      itemsView: 'full',
      sortDirection: 'desc',
      limit: 20,
    };
    if (listCursor) params.cursor = listCursor;
    const tResp = await client.call('thread/turns/list', params);
    pagesRead += 1;
    const m = matchTurnByClientMessageId(tResp?.data, clientUserMessageId, targetThreadId, { expectedTurnId });
    if (m.status !== 'not_found') {
      const index = tResp.data.findIndex(t => t?.id === m.turnId);
      const newer = tResp.data.slice(0, Math.max(0, index));
      return { match: m, pagesRead, newerCompleted: newerCompleted || newer.some(t => t?.status === 'completed') };
    }
    if (Array.isArray(tResp?.data) && tResp.data.some(t => t?.status === 'completed')) newerCompleted = true;
    if (!tResp?.nextCursor || tResp.nextCursor === listCursor) break;
    listCursor = tResp.nextCursor;
  }
  return { match: { status: 'not_found' }, pagesRead };
}

/**
 * 只读轮询原线程队列与轮次，精确按 clientUserMessageId 提取对应审核结论。
 * - 遇到未主动取消的 interrupted，不判定为 cancelled，也不写 completed_at；转入 verifying_origin_status 持续核实。
 * - 写库前复核最新数据库状态，防止迟到响应覆盖 completed 或复活已停止任务。
 */
export async function pollBoundReviewOnce({
  jobId,
  accountHash,
  cursor = 0,
  client = null,
  nowFn = Date.now,
  deepScan = false,
}) {
  const db = openStore();
  const job = getJob(db, jobId);
  if (!job || (accountHash && job.account_hash !== accountHash)) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定回审任务');
  }
  if (job.result_stored) {
    const cached = loadEncryptedResult(jobId);
    if (cached && typeof cached.text === 'string') {
      return {
        ...formatBoundJobSummary(job, { observationSource: 'cache' }),
        result: sliceResultPage(cached.text, cursor),
        source: 'encrypted_cache',
      };
    }
  }
  if (isUserStoppedBoundJob(job)) {
    return { ...formatBoundJobSummary(job, { observationSource: 'cache' }), result: null };
  }
  // 其他 app-server 读取尚未落盘的首轮可能误见 interrupted。
  const owner = initialOwners.get(jobId);
  if (owner && owner.client !== client) {
    if (deepScan) await owner.probe();
    const latest = getJob(db, jobId);
    if (latest?.result_stored) {
      const cached = loadEncryptedResult(jobId);
      return { ...formatBoundJobSummary(latest, { observationSource: 'cache' }),
        result: cached?.text ? sliceResultPage(cached.text, cursor) : null };
    }
    return { ...formatBoundJobSummary(latest || job, { observationSource: 'cache' }), result: null };
  }
  const canPoll = job.phase === 'origin_unresolved' || ACTIVE_JOB_STATES.has(job.state)
    || job.state === 'delivery_unknown'
    || (job.state === 'uncertain' && job.phase === 'answer_uncertain')
    || canReconcileOriginInterrupted(job);
  if (!canPoll) {
    return { ...formatBoundJobSummary(job, { observationSource: 'cache' }), result: null };
  }

  let ownedClient = null;
  const activeClient = client || (() => {
    const rt = resolveRuntimeCandidate();
    ownedClient = createQueueClient(rt);
    return ownedClient;
  })();

  const pollStartMs = nowFn();
  const prevState = job.state;
  const prevPhase = job.phase;
  const recordAudit = (nextJob, source, code = nextJob?.code) => {
    if (!nextJob) return;
    if (nextJob.state !== prevState || nextJob.phase !== prevPhase || nextJob.result_stored) {
      appendAuditLog({
        event: 'bound_review_poll',
        jobId,
        route: 'boundReview',
        state: nextJob.state,
        code: code || undefined,
        durationMs: Math.max(0, Math.round(nowFn() - pollStartMs)),
        errorClass: `${source}:${nextJob.phase || ''}`.slice(0, 48),
      });
    }
  };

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
        const tx = applyBoundPollTransition(db, jobId, {
          queued_submission_id: qHit.id,
          state: 'queued',
          delivery_state: 'delivered_queued',
          phase: 'queued_waiting_idle',
          code: CODES.ACCEPTED,
          error_message: null,
          completed_at: null,
        });
        recordAudit(tx.job, 'live_queue');
        if (!tx.applied && tx.reason === 'already_completed' && tx.job?.result_stored) {
          const cached = loadEncryptedResult(jobId);
          return {
            ...formatBoundJobSummary(tx.job, { observationSource: 'cache' }),
            result: cached?.text ? sliceResultPage(cached.text, cursor) : null,
            source: 'encrypted_cache',
          };
        }
        return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null, queuePosition: qItems.indexOf(qHit) + 1 };
      }
    }

    const { match: m, newerCompleted } = await scanTurnsForClientMessage(
      activeClient,
      job.target_thread_id,
      job.client_user_message_id,
      { expectedTurnId: job.target_turn_id || null, deepScan }
    );

    if (m.status === 'turn_id_conflict') {
      const tx = applyBoundPollTransition(db, jobId, {
        state: 'failed',
        delivery_state: 'paused',
        phase: 'turn_id_conflict',
        code: CODES.THREAD_CHANGED,
        error_message: '检测到目标轮次 ID 与先前记录冲突，已停止自动回传以防串轮',
        completed_at: nowFn(),
      });
      recordAudit(tx.job, 'live_conflict', CODES.THREAD_CHANGED);
      return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
    }

    if (m.status === 'mixed_user_turn') {
      const tx = applyBoundPollTransition(db, jobId, {
        target_turn_id: m.turnId,
        mixed_turn_detected: 1,
        state: 'failed',
        delivery_state: 'paused',
        phase: 'mixed_user_turn',
        code: CODES.MIXED_USER_TURN,
        error_message: '检测到审核轮混入用户其他发言，已停止自动回传以防隐私混杂，请在原 Codex 对话查看',
        completed_at: nowFn(),
      });
      recordAudit(tx.job, 'live_mixed', CODES.MIXED_USER_TURN);
      return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
    }

    if (m.status === 'in_progress') {
      const tx = applyBoundPollTransition(db, jobId, {
        target_turn_id: m.turnId,
        state: 'running',
        delivery_state: 'reviewing',
        phase: 'reviewing_in_origin_thread',
        code: CODES.ACCEPTED,
        error_message: null,
        completed_at: null,
      });
      recordAudit(tx.job, 'live_progress');
      if (!tx.applied && tx.reason === 'already_completed' && tx.job?.result_stored) {
        const cached = loadEncryptedResult(jobId);
        return {
          ...formatBoundJobSummary(tx.job, { observationSource: 'cache' }),
          result: cached?.text ? sliceResultPage(cached.text, cursor) : null,
          source: 'encrypted_cache',
        };
      }
      return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
    }

    // 仅限同线程、同消息、同轮。新轮正文绝不能算作旧任务结果。
    const verifyingPhase = m.status === 'interrupted' ? 'verifying_origin_status'
      : m.status === 'answer_uncertain' ? 'verifying_final_answer' : null;
    if (verifyingPhase && job.target_turn_id && m.turnId === job.target_turn_id &&
        job.phase === verifyingPhase && !initialOwners.has(jobId) &&
        (newerCompleted || nowFn() - job.updated_at >= boundWaitBudget(job))) {
      const tx = applyBoundPollTransition(db, jobId, {
        expectedPhase: job.phase, expectedUpdated: job.updated_at, target_turn_id: m.turnId,
        state: 'uncertain', phase: 'origin_unresolved', delivery_state: 'paused',
        code: CODES.ANSWER_UNCERTAIN, completed_at: null,
        error_message: '反复核实未取得该轮正文，已释放占用。可按原 jobId 补查，不会自动重发。',
      });
      recordAudit(tx.job, 'unresolved_released');
      return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
    }

    if (m.status === 'interrupted') {
      // 核心修复：未主动取消的 interrupted 只视为待核实的瞬态观察！
      // 不写 cancelled、不填 completed_at、不释放去重保护，保留全部关联标识继续核实。
      const tx = applyBoundPollTransition(db, jobId, {
        target_turn_id: m.turnId,
        state: 'running',
        delivery_state: 'verifying',
        phase: 'verifying_origin_status',
        code: CODES.ACCEPTED,
        error_message: '已送达，正在核实审核状态，未重发',
        completed_at: null,
      });
      recordAudit(tx.job, 'live_interrupted_verifying');
      if (!tx.applied && tx.reason === 'already_completed' && tx.job?.result_stored) {
        const cached = loadEncryptedResult(jobId);
        return {
          ...formatBoundJobSummary(tx.job, { observationSource: 'cache' }),
          result: cached?.text ? sliceResultPage(cached.text, cursor) : null,
          source: 'encrypted_cache',
        };
      }
      return {
        ...formatBoundJobSummary(tx.job, { observationSource: 'live' }),
        observedTurnStatus: 'interrupted',
        result: null,
      };
    }

    if (m.status === 'failed') {
      const tx = applyBoundPollTransition(db, jobId, {
        target_turn_id: m.turnId,
        state: 'failed',
        delivery_state: 'target_unavailable',
        phase: 'origin_turn_failed',
        code: CODES.RPC_ERROR,
        error_message: '原 Codex 对话执行该审核轮失败',
        completed_at: nowFn(),
      });
      recordAudit(tx.job, 'live_failed', CODES.RPC_ERROR);
      return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
    }

    if (m.status === 'completed') {
      // 先检查用户是否已在 RPC 途中停止或已经写完
      const preCheck = getJob(db, jobId);
      if (!preCheck || isUserStoppedBoundJob(preCheck)) {
        return { ...formatBoundJobSummary(preCheck || job, { observationSource: 'cache' }), result: null };
      }
      if (preCheck.state === 'completed' && preCheck.result_stored) {
        const cached = loadEncryptedResult(jobId);
        return {
          ...formatBoundJobSummary(preCheck, { observationSource: 'cache' }),
          result: cached?.text ? sliceResultPage(cached.text, cursor) : null,
          source: 'encrypted_cache',
        };
      }
      if (preCheck.target_turn_id && m.turnId && preCheck.target_turn_id !== m.turnId) {
        const tx = applyBoundPollTransition(db, jobId, { target_turn_id: m.turnId });
        return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
      }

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
      const tx = applyBoundPollTransition(db, jobId, {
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
        completed_at: nowFn(),
      }, { isFinalCompletion: true });
      if (!tx.applied && tx.reason === 'user_stopped') {
        return { ...formatBoundJobSummary(tx.job, { observationSource: 'cache' }), result: null };
      }
      if (tx.conflict) {
        return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
      }
      if (job.binding_id) {
        const b = getReviewBindingById(db, job.binding_id);
        if (b && b.status === 'active') {
          updateReviewBinding(db, b.binding_id, { last_verified_at: nowFn(), last_error: null });
        }
      }
      recordAudit(tx.job, 'live_completed', CODES.OK);
      return {
        ...formatBoundJobSummary(tx.job, { observationSource: 'live' }),
        result: sliceResultPage(m.text, cursor),
        source: 'origin_thread_readonly_poll',
      };
    }

    if (m.status === 'answer_uncertain') {
      // 同轮已完成但暂缺唯一最终正文：短暂复查，禁止拿进度消息或工具输出顶替
      const tx = applyBoundPollTransition(db, jobId, {
        target_turn_id: m.turnId,
        state: 'running',
        delivery_state: 'verifying',
        phase: 'verifying_final_answer',
        code: CODES.ANSWER_UNCERTAIN,
        error_message: '已完成，正文暂未核实（不会拿进度消息顶替）',
        completed_at: null,
      });
      recordAudit(tx.job, 'live_answer_pending', CODES.ANSWER_UNCERTAIN);
      if (!tx.applied && tx.reason === 'already_completed' && tx.job?.result_stored) {
        const cached = loadEncryptedResult(jobId);
        return {
          ...formatBoundJobSummary(tx.job, { observationSource: 'cache' }),
          result: cached?.text ? sliceResultPage(cached.text, cursor) : null,
          source: 'encrypted_cache',
        };
      }
      return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
    }

    // 既不在队列也没出现在近期 turns 中：
    // 若先前已看到该轮次/正在核实，保持核实中，绝不当作取消！
    const latest = getJob(db, jobId);
    if (latest && (latest.target_turn_id || latest.phase === 'verifying_origin_status' || latest.phase === 'verifying_final_answer' || latest.phase === 'reviewing_in_origin_thread')) {
      return { ...formatBoundJobSummary(latest, { observationSource: 'live' }), result: null };
    }

    // 新提交刚出队列的落盘过渡期（queueSettleGraceMs）
    const elapsed = nowFn() - (job.started_at || job.created_at || 0);
    if (elapsed < DEFAULTS.queueSettleGraceMs && job.queued_submission_id) {
      return { ...formatBoundJobSummary(job, { observationSource: 'live' }), result: null };
    }
    const tx = applyBoundPollTransition(db, jobId, {
      state: 'delivery_unknown',
      delivery_state: 'delivery_unknown',
      phase: 'not_found_in_queue_or_turns',
      code: CODES.DELIVERY_UNKNOWN,
      error_message: '未在原对话队列或近期轮次中定位到该回审请求，禁止自动重投',
    });
    recordAudit(tx.job, 'live_not_found', CODES.DELIVERY_UNKNOWN);
    return { ...formatBoundJobSummary(tx.job, { observationSource: 'live' }), result: null };
  } finally {
    if (ownedClient) {
      await ownedClient.close().catch(() => {});
    }
  }
}

// 一个调用内复用同一连接。已持有首轮的进程仍由 retainInitialTurn 管理。
async function withReviewClient(jobId, client, run) {
  if (client || initialOwners.has(jobId)) return run(client);
  const owned = createQueueClient(resolveRuntimeCandidate());
  try {
    await owned.initialize({ experimentalApi: true });
    return await run(owned);
  } finally {
    await owned.close().catch(() => {});
  }
}

/**
 * 在单个等待时间片（默认 15s，上限 20s）内持续探测同一 job。
 * - 复用单个 RPC client，避免高频重启子进程；
 * - 遇排队、运行或核实中（含瞬态 interrupted / 正文暂未核实）均继续等待；
 * - 仅在终态、用户停止、混入消息、权限/冲突错误或时间片耗尽时返回。
 */
export async function waitForBoundReview({
  jobId,
  waitMs = DEFAULTS.defaultWaitMs,
  accountHash = null,
  client = null,
  nowFn = Date.now,
  sleepFn = null,
  initialAttempt = 0,
  deepScanOnFinal = false,
  signal,
}) {
  const capped = Math.max(0, Math.min(waitMs === 0 ? 0 : Number(waitMs) || DEFAULTS.defaultWaitMs, DEFAULTS.maxWaitMs));
  const deadline = nowFn() + capped;
  const doSleep = sleepFn || (ms => sleep(ms, undefined, {signal}));

  let attempt = initialAttempt;
  let last = null;
  signal?.throwIfAborted();
  return withReviewClient(jobId, client, async activeClient => {
    const pollOnceSafe = async (deepScan = false) => {
      signal?.throwIfAborted();
      try {
        return await pollBoundReviewOnce({ jobId, accountHash, client: activeClient, nowFn, deepScan });
      } catch (err) {
        if (isNonRetryableBridgeError(err)) throw err;
        const db = openStore();
        const cur = getJob(db, jobId);
        if (!cur || (accountHash && cur.account_hash !== accountHash)) throw err;
        if (isUserStoppedBoundJob(cur) || (cur.state === 'completed' && cur.result_stored)) {
          return formatBoundJobSummary(cur, { observationSource: 'cache' });
        }
        return {
          ...formatBoundJobSummary(cur, { observationSource: 'cache' }),
          shouldContinueWaiting: shouldContinueWaitingBoundJob(cur),
          needsRecheck: true,
          transientError: true,
          message: '审核状态暂时无法确认，将继续核对原任务，不会重发',
          result: null,
        };
      }
    };

    last = await pollOnceSafe(false);
    while (last.shouldContinueWaiting && nowFn() < deadline) {
      const verifying = last.needsRecheck || last.phase === 'verifying_origin_status' || last.phase === 'verifying_final_answer' || Boolean(last.transientError);
      const plannedDelay = computeBackoffMs(attempt, verifying);
      const remaining = Math.max(0, deadline - nowFn());
      if (remaining <= 0) break;
      const delay = Math.min(plannedDelay, remaining);
      await doSleep(Math.max(1, delay));
      attempt += 1;
      last = await pollOnceSafe(false);
    }

    if (last.shouldContinueWaiting && deepScanOnFinal) {
      last = await pollOnceSafe(true);
    }

    if (last.shouldContinueWaiting) {
      const nextDelay = computeBackoffMs(attempt, true);
      return {
        ...last,
        waitSliceExhausted: true,
        suggestedPollMs: nextDelay,
        attemptsUsed: attempt + 1,
      };
    }
    return {
      ...last,
      waitSliceExhausted: false,
      attemptsUsed: attempt + 1,
    };
  });
}

/**
 * 有界多时间片等待循环（总等待预算默认 5 分钟，不重置总起点）。
 * 到预算后做最后一次定向深查；仍未决则返回“已送达，暂未取得最终回复，未重发”。
 */
export async function waitForBoundReviewUntilDone({
  jobId,
  accountHash = null,
  client = null,
  totalBudgetMs = DEFAULTS.boundReviewWaitBudgetMs,
  sliceWaitMs = DEFAULTS.maxWaitMs,
  nowFn = Date.now,
  sleepFn = null,
  deepScanOnFinal = true,
  signal,
}) {
  const startMs = nowFn();
  const totalDeadline = startMs + Math.max(0, totalBudgetMs);
  signal?.throwIfAborted();
  return withReviewClient(jobId, client, activeClient => runReviewSlices({
    jobId, accountHash, client:activeClient, startMs, totalDeadline, nowFn, sleepFn, signal, deepScanOnFinal,
    sliceWaitMs: Math.max(1, Math.min(sliceWaitMs, DEFAULTS.maxWaitMs)),
  }));
}

async function runReviewSlices({
  jobId, accountHash, client, startMs, totalDeadline, nowFn, sleepFn, signal, deepScanOnFinal, sliceWaitMs,
}) {
  let attempt = 0;
  let last = null;
  let slices = 0;

  while (true) {
    const remaining = Math.max(0, totalDeadline - nowFn());
    const thisSlice = Math.min(sliceWaitMs, remaining);
    slices += 1;
    last = await waitForBoundReview({
      jobId,
      waitMs: thisSlice,
      accountHash,
      client,
      nowFn,
      sleepFn,
      initialAttempt: attempt,
      deepScanOnFinal: deepScanOnFinal && remaining <= sliceWaitMs,
      signal,
    });
    attempt = (last.attemptsUsed ?? (attempt + 1));
    if (!last.shouldContinueWaiting) {
      return { ...last, budgetExhausted: false, slicesUsed: slices, totalWaitedMs: Math.max(0, nowFn() - startMs) };
    }
    if (nowFn() >= totalDeadline) {
      break;
    }
  }

  return {
    ...last,
    budgetExhausted: true,
    slicesUsed: slices,
    totalWaitedMs: Math.max(0, nowFn() - startMs),
    message: '已送达，暂未取得最终回复，未重发；之后可说“取回上次结果”或“继续等 Codex”继续查询。',
  };
}

// 仅宿主环境可放宽单次等待。未知超时能力时维持已有的 20 秒上限。
export function reviewWindowMs(env = process.env) {
  const raw = env.AGY_CODEX_REVIEW_WINDOW_MS;
  const ms = Number(raw);
  return /^[1-9]\d{4,5}$/.test(raw) && ms >= DEFAULTS.maxWaitMs && ms <= 120000
    ? ms : DEFAULTS.maxWaitMs;
}

// 跨进程读正在执行的轮次可能一直显示 interrupted。已定位原轮才延长等待，
// 单纯排队或完成后正文仍有歧义时，不额外空等。
function boundWaitBudget(job) {
  return job?.target_turn_id && job.phase !== 'verifying_final_answer'
    ? DEFAULTS.boundTurnWaitBudgetMs : DEFAULTS.boundReviewWaitBudgetMs;
}

// 调用方已核对账号、工作区和稳定会话。总预算绑定原投递时间，跨 MCP 请求和重启不续期。
export async function waitForBoundReviewWindow({
  job, accountHash, client = null, nowFn = Date.now, sleepFn = null, signal,
}) {
  if (!job || job.route !== 'boundReview' || !accountHash || job.account_hash !== accountHash) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定回审任务');
  }
  signal?.throwIfAborted();
  const start = job.started_at ?? job.created_at;
  const now = nowFn();
  const validStart = Number.isSafeInteger(start) && start > 0 && start <= now;
  const deadline = validStart ? start + boundWaitBudget(job) : now;
  const windowMs = Math.min(reviewWindowMs(), Math.max(0, deadline - now));
  const params = {jobId:job.job_id, accountHash, client, nowFn};
  let data;
  if (job.result_stored || !shouldContinueWaitingBoundJob(job) || !windowMs) {
    // 已耗尽时不再连接远端。待核实记录由 result 显式补查。
    data = job.result_stored ? await pollBoundReviewOnce(params) : formatBoundJobSummary(job);
    data = {...data, slicesUsed:0, totalWaitedMs:0};
  } else {
    data = await waitForBoundReviewUntilDone({
      ...params, sleepFn, signal, totalBudgetMs:windowMs, deepScanOnFinal:now + windowMs >= deadline,
    });
  }
  // 本窗口内可能刚从排队进入执行，包括恰好在第 5 分钟出队。
  const latest = getJob(openStore(), job.job_id);
  const remainingMs = validStart ? Math.max(0, start + boundWaitBudget(latest) - nowFn()) : 0;
  if (!data.shouldContinueWaiting) return {...data, windowMs, remainingMs, budgetExhausted:false};
  // 未决时只回传决策所需字段，不反复回传标题、绑定信息、哈希等。
  const budgetExhausted = remainingMs === 0;
  return {
    jobId:job.job_id, route:job.route, state:data.state, phase:data.phase, code:data.code,
    deliveryState:data.deliveryState, needsRecheck:data.needsRecheck, userCancelConfirmed:false,
    windowMs, remainingMs, budgetExhausted, slicesUsed:data.slicesUsed, totalWaitedMs:data.totalWaitedMs,
    shouldContinueWaiting:!budgetExhausted, result:null,
    message:budgetExhausted
      ? '已到等待上限，暂未取得最终回复，未重发。可用 result 补查原任务。'
      : '继续 wait_auto 等待同一任务，无需用户切换或刷新桌面对话，禁止重发。',
  };
}

/**
 * 安全取消回审任务：
 * - 若已在本地完成且有结果，不覆盖已完成结果；
 * - 若仍在远端队列中未开始，调用 thread/queue/delete 撤回；
 * - 若已在原对话运行中（含核实中）或旧版可核实记录，仅停止本地等待，绝不调用 turn/interrupt！
 */
export async function cancelBoundReviewJob({ jobId, accountHash = null, client = null, nowFn = Date.now }) {
  const db = openStore();
  const job = getJob(db, jobId);
  if (!job || (accountHash && job.account_hash !== accountHash)) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定回审任务');
  }
  if (job.state === 'completed' && job.result_stored) {
    return formatBoundJobSummary(job, { observationSource: 'cache' });
  }
  if (!ACTIVE_JOB_STATES.has(job.state) && !canReconcileOriginInterrupted(job) && !(job.state === 'uncertain' && job.phase === 'answer_uncertain')) {
    return formatBoundJobSummary(job, { observationSource: 'cache' });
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
          completed_at: nowFn(),
        });
        return formatBoundJobSummary(updated, { observationSource: 'live' });
      }
    } catch {
      // 可能已被桌面端取走开始执行，降级为仅停止本地等待
    } finally {
      if (ownedClient) {
        await ownedClient.close().catch(() => {});
      }
    }
  }
  // 写前复核：若就在撤回期间已 completed 且存了结果，保留结果
  const latest = getJob(db, jobId);
  if (latest && latest.state === 'completed' && latest.result_stored) {
    return formatBoundJobSummary(latest, { observationSource: 'cache' });
  }
  const updated = updateJob(db, jobId, {
    cancel_requested: 1,
    state: 'interrupted',
    delivery_state: 'cancelled',
    phase: 'stopped_waiting_no_interrupt',
    code: CODES.OK,
    error_message: '已停止本地等待（不会向个人原对话发送 turn/interrupt，原 Codex 仍可能继续）',
    completed_at: nowFn(),
  });
  return formatBoundJobSummary(updated, { observationSource: 'live' });
}
