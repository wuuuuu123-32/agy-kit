import { DEFAULTS } from './constants.mjs';
import { BridgeError, CODES, appendAuditLog } from './errors.mjs';
import { saveEncryptedResult, sha256Hex } from './crypto.mjs';
import {
  buildThreadPolicyParams,
  buildTurnStartParams,
  verifyThreadResponsePolicy,
} from './policy.mjs';
import {
  createConnectedClient,
  ensureScratchCwd,
  resolveRuntimeCandidate,
  runProbe,
} from './runtime.mjs';
import {
  acquireLock,
  closeStore,
  createTopic,
  ensureReviewCycle,
  getJob,
  getTopic,
  incrementReviewCycleTurns,
  openStore,
  releaseLock,
  renewLock,
  updateJob,
  updateTopic,
  upsertSessionPointers,
} from './store.mjs';
import { findLastCompletedTurnId } from './routing.mjs';

/**
 * 纯函数：从事件流中按 threadId + turnId 双重过滤、item.id 去重提取最终答案
 */
export function selectFinalAnswerFromItems(items, targetThreadId, targetTurnId, { allowPhaseUnknownFallback = false } = {}) {
  const seen = new Set();
  const finalCandidates = [];
  const unknownPhaseCandidates = [];

  for (const entry of items || []) {
    if (!entry) continue;
    const item = entry.item || entry;
    if (entry.threadId && targetThreadId && entry.threadId !== targetThreadId) continue;
    if (entry.turnId && targetTurnId && entry.turnId !== targetTurnId) continue;
    if (!item || item.type !== 'agentMessage') continue;
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    if (typeof item.text !== 'string' || !item.text.trim()) continue;
    if (item.phase === 'final_answer') {
      finalCandidates.push({ id: item.id, text: item.text, phase: 'final_answer' });
    } else if (item.phase === 'commentary' || item.phase === 'partial_answer') {
      continue;
    } else if (!item.phase) {
      unknownPhaseCandidates.push({ id: item.id, text: item.text, phase: null });
    }
  }

  if (finalCandidates.length === 1) {
    return { ok: true, text: finalCandidates[0].text, source: 'phase_final_answer', copies: 1 };
  }
  if (finalCandidates.length > 1) {
    return { ok: false, code: CODES.ANSWER_UNCERTAIN, reason: 'multiple_final_answers' };
  }
  if (allowPhaseUnknownFallback && unknownPhaseCandidates.length === 1) {
    return { ok: true, text: unknownPhaseCandidates[0].text, source: 'history_single_unknown_phase', copies: 1 };
  }
  return { ok: false, code: CODES.ANSWER_UNCERTAIN, reason: 'no_final_answer' };
}

async function readTurnItemsFull(client, threadId, targetTurnId) {
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const params = {
      threadId,
      itemsView: 'full',
      sortDirection: 'desc',
      limit: 20,
    };
    if (cursor) params.cursor = cursor;
    const resp = await client.call('thread/turns/list', params);
    const turns = Array.isArray(resp?.data) ? resp.data : [];
    const hit = turns.find((t) => t && t.id === targetTurnId);
    if (hit) return hit;
    if (!resp?.nextCursor) break;
    cursor = resp.nextCursor;
  }
  return null;
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runWorkerPayload(payload) {
  const {
    jobId,
    workspaceRealPath,
    workspaceKey,
    sessionKey,
    headCommit,
    intent,
    route,
    topicId,
    newTopicId = null,
    topicKey = null,
    topicKind = 'formal',
    purpose = 'production',
    testRunId = null,
    reviewMode = null,
    reviewCycleId = null,
    threadName: desiredThreadName = null,
    bridgeThreadId: existingBridgeThreadId,
    expectedLastTurnId,
    sourceThreadId,
    anchorTurnId,
    requestedModel,
    requestedEffort,
    clientUserMessageId,
    promptText,
    globalLockKey,
  } = payload;

  const db = openStore();
  const startedAt = Date.now();
  let client = null;
  let heartbeatTimer = null;
  let cancelTimer = null;
  let lockGen = null;
  let threadLockKey = null;
  let activeThreadId = existingBridgeThreadId || null;
  let activeTurnId = null;
  let submitted = false;
  let finished = false;
  let binVersion = null;
  let reroutedTo = null;
  let needsInputTriggered = false;
  let policyBlockedTriggered = false;

  const lockAcq = acquireLock(db, globalLockKey, jobId, process.pid, DEFAULTS.workerLeaseMs);
  if (!lockAcq.acquired) {
    // 若竞争到锁说明其他任务正在执行，重新排队或标记繁忙
    updateJob(db, jobId, {
      state: 'failed',
      code: CODES.THREAD_BUSY,
      error_message: '当前已有其他 Codex 咨询任务执行中，请稍后重试',
      completed_at: Date.now(),
    });
    return { ok: false, code: CODES.THREAD_BUSY };
  }
  lockGen = lockAcq.gen;

  const renewAll = () => {
    try {
      renewLock(db, globalLockKey, jobId, lockGen);
      if (threadLockKey) renewLock(db, threadLockKey, jobId, lockGen);
      updateJob(db, jobId, { worker_lease_until: Date.now() + DEFAULTS.workerLeaseMs });
    } catch {}
  };

  heartbeatTimer = setInterval(renewAll, DEFAULTS.workerHeartbeatMs);
  heartbeatTimer.unref?.();

  try {
    const job = getJob(db, jobId);
    if (!job || job.cancel_requested) {
      updateJob(db, jobId, {
        state: 'interrupted',
        code: CODES.OK,
        completed_at: Date.now(),
      });
      return { ok: true, state: 'interrupted' };
    }

    updateJob(db, jobId, {
      state: 'preparing',
      phase: 'probe',
      worker_pid: process.pid,
      worker_lease_until: Date.now() + DEFAULTS.workerLeaseMs,
      worker_gen: lockGen,
      started_at: startedAt,
    });

    // 预检：入口、官方账号、模型/强度支持与只读隔离策略
    const probe = await runProbe({
      workspace: workspaceRealPath,
      targetModel: requestedModel,
      targetEffort: requestedEffort,
      useCache: true,
    });
    binVersion = probe.runtime.version;

    // 再次检查取消标记（准备阶段取消无需发单）
    if (getJob(db, jobId)?.cancel_requested) {
      updateJob(db, jobId, { state: 'interrupted', code: CODES.OK, completed_at: Date.now() });
      return { ok: true, state: 'interrupted' };
    }

    // 建连并启动隔离 App Server
    const runtime = resolveRuntimeCandidate({ workspace: workspaceRealPath });
    client = createConnectedClient(runtime);
    await client.initialize();

    const scratchCwd = ensureScratchCwd();
    const policyParams = buildThreadPolicyParams({
      cwd: scratchCwd,
      model: requestedModel,
      effort: requestedEffort,
    });

    let threadResp;
    if (route === 'resume') {
      // 续聊前检查远端最新完成轮次，防止手动追加导致静默分叉
      try {
        const metaResp = await client.call('thread/read', { threadId: existingBridgeThreadId, includeTurns: true });
        const remoteTurns = metaResp?.thread?.turns;
        if (Array.isArray(remoteTurns) && remoteTurns.length > 0) {
          const actualHead = findLastCompletedTurnId(remoteTurns);
          if (expectedLastTurnId && actualHead && actualHead !== expectedLastTurnId) {
            throw new BridgeError(
              CODES.THREAD_CHANGED,
              '该桥接对话已被外部追加新轮次，已停止续聊以防上下文错位，请改用分支或新建'
            );
          }
        }
      } catch (err) {
        if (err instanceof BridgeError && err.code === CODES.THREAD_CHANGED) throw err;
      }

      threadResp = await client.call('thread/resume', {
        ...policyParams,
        threadId: existingBridgeThreadId,
        excludeTurns: true,
      });
    } else if (route === 'fork') {
      if (!sourceThreadId || !anchorTurnId) {
        throw new BridgeError(CODES.NO_COMPLETED_ANCHOR, '缺少已确认完成的分支锚点，无法执行 fork');
      }
      threadResp = await client.call('thread/fork', {
        ...policyParams,
        threadId: sourceThreadId,
        lastTurnId: anchorTurnId,
        excludeTurns: true,
      });
    } else {
      threadResp = await client.call('thread/start', policyParams);
    }

    const returnedThreadId = threadResp?.thread?.id;
    if (!returnedThreadId) {
      throw new BridgeError(CODES.RPC_ERROR, '服务端未返回有效 threadId');
    }
    if (route === 'fork' && returnedThreadId === sourceThreadId) {
      throw new BridgeError(CODES.POLICY_UNVERIFIED, 'fork 返回的线程 ID 与源线程相同，已中止以保护个人对话');
    }

    activeThreadId = returnedThreadId;
    threadLockKey = `thread:${activeThreadId}`;
    const thLock = acquireLock(db, threadLockKey, jobId, process.pid, DEFAULTS.workerLeaseMs);
    if (!thLock.acquired) {
      throw new BridgeError(CODES.THREAD_BUSY, '目标桥接线程当前正被其他任务占用');
    }

    const policyCheck = verifyThreadResponsePolicy(threadResp, {
      model: requestedModel,
      effort: requestedEffort,
    });

    // 确保议题存在并在发送前持久化 submitting 状态 + 目标 threadId
    const isFreshBridgeThread = (route === 'new' || (route === 'fork' && activeThreadId !== sourceThreadId));
    let threadNamed = false;
    let appliedThreadName = desiredThreadName || null;

    const trySetThreadName = async () => {
      if (!isFreshBridgeThread || !appliedThreadName || threadNamed) return;
      if (topicId) {
        const existingTopic = getTopic(db, topicId);
        if (existingTopic?.user_renamed) return;
      }
      try {
        await client.call('thread/name/set', {
          threadId: activeThreadId,
          name: appliedThreadName,
        });
        threadNamed = true;
      } catch (err) {
        appendAuditLog({
          event: 'thread_name_retry_needed',
          jobId,
          route,
          errorClass: err?.name || 'Error',
        });
      }
    };

    // 仅对桥接新创建的线程自动命名，绝不重命名个人源对话或覆盖 resume 已有名称
    if (isFreshBridgeThread && appliedThreadName) {
      await trySetThreadName();
    }

    let finalTopicId = topicId;
    if (!finalTopicId) {
      const created = createTopic(db, {
        ...(newTopicId ? { topicId: newTopicId } : {}),
        accountHash: job.account_hash,
        workspaceKey,
        sessionKey,
        label: payload.topicLabel || null,
        topicKey: topicKey || null,
        topicKind: topicKind || 'formal',
        purpose: purpose || 'production',
        testRunId: purpose === 'e2e' ? (testRunId || null) : null,
        role: intent === 'design' ? 'designer' : (intent === 'blindReview' ? 'blind_reviewer' : (intent === 'independent' ? 'independent' : null)),
        threadName: appliedThreadName,
        threadNamed: threadNamed ? 1 : 0,
        bridgeThreadId: activeThreadId,
        owner: 'bridge',
        sourceThreadId: route === 'fork' ? sourceThreadId : null,
        derivedFromThreadId: route === 'fork' ? sourceThreadId : null,
        sourceAnchorTurnId: route === 'fork' ? anchorTurnId : null,
        headCommit,
      });
      finalTopicId = created.topic_id;
    } else {
      const existingTopic = getTopic(db, finalTopicId);
      if (existingTopic?.thread_name) {
        appliedThreadName = existingTopic.thread_name;
        threadNamed = Boolean(existingTopic.thread_named);
      }
    }

    // 检查取消标记
    if (getJob(db, jobId)?.cancel_requested) {
      updateJob(db, jobId, {
        topic_id: finalTopicId,
        bridge_thread_id: activeThreadId,
        state: 'interrupted',
        code: CODES.OK,
        completed_at: Date.now(),
      });
      return { ok: true, state: 'interrupted' };
    }

    // 关键契约：在写 turn/start 之前先持久化 submitting，防止断线后丢失状态导致重发
    updateJob(db, jobId, {
      topic_id: finalTopicId,
      thread_name: appliedThreadName,
      bridge_thread_id: activeThreadId,
      state: 'submitting',
      phase: 'turn_start',
      server_model: policyCheck.model,
      server_effort: policyCheck.reasoningEffort,
      server_provider: policyCheck.modelProvider,
    });

    // 准备通知监听（先挂监听再 drain 早到缓冲，按 threadId + turnId 双重过滤）
    const collectedItems = [];
    let turnCompletedResolve;
    const turnCompletedPromise = new Promise((resolve) => {
      turnCompletedResolve = resolve;
    });

    const handleNotification = (msg) => {
      const method = msg?.method;
      const params = msg?.params || {};
      if (method === 'turn/started') {
        if (params.threadId === activeThreadId && !activeTurnId && params.turn?.id) {
          activeTurnId = params.turn.id;
          updateJob(db, jobId, { turn_id: activeTurnId, state: 'running', phase: 'streaming' });
        }
        return;
      }
      if (method === 'model/rerouted') {
        if (params.threadId === activeThreadId && (!activeTurnId || params.turnId === activeTurnId)) {
          reroutedTo = params.toModel || 'unknown';
          updateJob(db, jobId, { rerouted_to: reroutedTo, model_verified: 0 });
        }
        return;
      }
      if (method === 'item/completed') {
        collectedItems.push({
          threadId: params.threadId,
          turnId: params.turnId,
          item: params.item,
        });
        return;
      }
      if (method === 'turn/completed') {
        if (params.threadId === activeThreadId && (!activeTurnId || params.turn?.id === activeTurnId)) {
          if (!activeTurnId && params.turn?.id) activeTurnId = params.turn.id;
          finished = true;
          turnCompletedResolve({ status: params.turn?.status || 'completed', turn: params.turn });
        }
      }
    };

    const early = client.drainBufferedNotifications();
    client.on('notification', handleNotification);
    client.on('needsInput', () => { needsInputTriggered = true; });
    client.on('policyBlocked', () => { policyBlockedTriggered = true; });
    client.on('disconnect', () => {
      if (!finished) {
        turnCompletedResolve({ status: 'disconnected' });
      }
    });
    for (const msg of early) handleNotification(msg);

    // 启动 turn/interrupt 轮询，响应 cancel_requested
    let interruptSent = false;
    cancelTimer = setInterval(() => {
      if (finished || interruptSent) return;
      try {
        const cur = getJob(db, jobId);
        if (cur && cur.cancel_requested && activeThreadId && activeTurnId) {
          interruptSent = true;
          updateJob(db, jobId, { state: 'cancelling', phase: 'interrupting' });
          client.call('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }).catch(() => {});
        }
      } catch {}
    }, 300);
    cancelTimer.unref?.();

    const turnParams = buildTurnStartParams({
      threadId: activeThreadId,
      clientUserMessageId,
      model: requestedModel,
      effort: requestedEffort,
      promptText,
    });

    submitted = true;
    const turnStartResp = await client.call('turn/start', turnParams);
    if (turnStartResp?.turn?.id) {
      activeTurnId = turnStartResp.turn.id;
      updateJob(db, jobId, { turn_id: activeTurnId, state: 'running', phase: 'streaming' });
    } else {
      updateJob(db, jobId, { state: 'running', phase: 'awaiting_turn_id' });
    }

    // 执行超时守卫（仅标记 uncertain，绝不自动重派）
    const timeoutTimer = setTimeout(() => {
      if (!finished) turnCompletedResolve({ status: 'timeout' });
    }, DEFAULTS.turnExecutionTimeoutMs);
    timeoutTimer.unref?.();

    const outcome = await turnCompletedPromise;
    clearTimeout(timeoutTimer);

    if (outcome.status === 'disconnected' || outcome.status === 'timeout') {
      updateJob(db, jobId, {
        state: 'uncertain',
        phase: outcome.status,
        code: CODES.RPC_ERROR,
        error_message: outcome.status === 'timeout'
          ? '等待模型响应超时，任务状态未知，请通过结果查询只读对账，不会自动重派'
          : '与 Codex App Server 连接断开，任务状态未知，请通过结果查询只读对账，不会自动重派',
      });
      appendAuditLog({ event: 'job_uncertain', jobId, topicId: finalTopicId, state: 'uncertain', route, binVersion, durationMs: Date.now() - startedAt });
      return { ok: false, state: 'uncertain' };
    }

    if (outcome.status === 'interrupted') {
      updateJob(db, jobId, {
        state: 'interrupted',
        phase: 'done',
        code: CODES.OK,
        completed_at: Date.now(),
      });
      appendAuditLog({ event: 'job_interrupted', jobId, topicId: finalTopicId, state: 'interrupted', route, binVersion, durationMs: Date.now() - startedAt });
      return { ok: true, state: 'interrupted' };
    }

    if (outcome.status === 'failed') {
      updateJob(db, jobId, {
        state: 'failed',
        phase: 'done',
        code: CODES.RPC_ERROR,
        error_message: '服务端报告本轮执行失败',
        completed_at: Date.now(),
      });
      return { ok: false, state: 'failed' };
    }

    // 终态：按双重过滤与去重提取最终答复
    let ans = selectFinalAnswerFromItems(collectedItems, activeThreadId, activeTurnId);
    if (!ans.ok && activeThreadId && activeTurnId) {
      // phase 缺失时回读该轮完整项，仅在存在唯一终态候选时兼容
      const fullTurn = await readTurnItemsFull(client, activeThreadId, activeTurnId).catch(() => null);
      if (fullTurn && Array.isArray(fullTurn.items)) {
        const wrapped = fullTurn.items.map((item) => ({ threadId: activeThreadId, turnId: activeTurnId, item }));
        ans = selectFinalAnswerFromItems(wrapped, activeThreadId, activeTurnId, { allowPhaseUnknownFallback: true });
      }
    }

    if (!ans.ok) {
      const code = needsInputTriggered
        ? CODES.NEEDS_INPUT
        : policyBlockedTriggered
          ? CODES.POLICY_UNVERIFIED
          : CODES.ANSWER_UNCERTAIN;
      updateJob(db, jobId, {
        state: 'failed',
        phase: 'done',
        code,
        error_message: code === CODES.NEEDS_INPUT
          ? 'Codex 请求补充额外输入，已安全结束本轮'
          : code === CODES.POLICY_UNVERIFIED
            ? 'Codex 试图发起被策略拒绝的提权或工具调用'
            : '本轮已结束但未提取到唯一最终答复（仅存在进度或空答）',
        completed_at: Date.now(),
      });
      return { ok: false, code };
    }

    const modelEvidence = reroutedTo
      ? 'rerouted'
      : (policyCheck.model && policyCheck.model === requestedModel ? 'serverReported' : 'requested');
    const finalCode = reroutedTo ? CODES.MODEL_REROUTED : CODES.OK;
    const resultPayload = {
      jobId,
      topicId: finalTopicId,
      threadId: activeThreadId,
      turnId: activeTurnId,
      text: ans.text,
      evidenceSource: ans.source,
      requested: { model: requestedModel, effort: requestedEffort },
      serverReported: {
        model: policyCheck.model,
        effort: policyCheck.reasoningEffort,
        provider: policyCheck.modelProvider,
      },
      modelEvidence,
      reroutedTo,
      verifiedAsRequested: !reroutedTo && modelEvidence === 'serverReported',
      completedAt: new Date().toISOString(),
    };

    const stored = saveEncryptedResult(jobId, resultPayload);
    const totalChars = [...ans.text].length;
    const contentSha = sha256Hex(Buffer.from(ans.text, 'utf8'));

    // 若首次建线程后命名失败（部分版本要求至少完成一轮），完成后兜底再试一次，仍失败不阻断交付
    if (isFreshBridgeThread && appliedThreadName && !threadNamed) {
      await trySetThreadName();
    }

    // 先原子持久化结果与议题推进，再发布 completed
    const currentTopic = getTopic(db, finalTopicId);
    if (currentTopic) {
      updateTopic(db, finalTopicId, {
        bridge_thread_id: activeThreadId,
        last_completed_turn_id: activeTurnId || currentTopic.last_completed_turn_id,
        head_commit: headCommit || currentTopic.head_commit,
        turn_count: (currentTopic.turn_count || 0) + 1,
        discuss_turns: intent === 'discuss'
          ? (currentTopic.discuss_turns || 0) + 1
          : (currentTopic.discuss_turns || 0),
        ...(isFreshBridgeThread && appliedThreadName && !currentTopic.user_renamed ? {
          thread_name: appliedThreadName,
          thread_named: threadNamed ? 1 : 0,
        } : {}),
      });
    }

    if (intent === 'discuss' && reviewCycleId) {
      ensureReviewCycle(db, {
        cycleId: reviewCycleId,
        accountHash: job.account_hash,
        workspaceKey,
        topicId: finalTopicId,
        maxTurns: DEFAULTS.maxDiscussTurns,
      });
      incrementReviewCycleTurns(db, reviewCycleId);
    }

    // 更新显式会话指针：independent / blindReview / e2e 绝不覆盖 mainTopicId 与 designerJobId
    if (sessionKey) {
      const isIsolatedOrTest = intent === 'independent' || intent === 'blindReview' || purpose === 'e2e';
      const patch = {
        accountHash: job.account_hash,
        workspaceKey,
        sessionKey,
        lastConsultJobId: jobId,
      };
      if (!isIsolatedOrTest) {
        patch.mainTopicId = finalTopicId;
        if (intent === 'design' || (intent === 'diagnose' && !reviewMode)) {
          patch.designerJobId = jobId;
        }
      }
      upsertSessionPointers(db, patch);
    }

    updateJob(db, jobId, {
      state: 'completed',
      phase: 'done',
      code: finalCode,
      error_message: reroutedTo ? `服务端报告模型被改路由至 ${reroutedTo}` : null,
      evidence_source: ans.source,
      rerouted_to: reroutedTo,
      model_verified: (!reroutedTo && modelEvidence === 'serverReported') ? 1 : 0,
      result_stored: stored.stored ? 1 : 0,
      result_sha256: contentSha,
      result_total_chars: totalChars,
      completed_at: Date.now(),
    });

    appendAuditLog({
      event: 'job_completed',
      jobId,
      topicId: finalTopicId,
      state: 'completed',
      code: finalCode,
      route,
      binVersion,
      durationMs: Date.now() - startedAt,
    });

    return { ok: true, state: 'completed', code: finalCode };
  } catch (err) {
    const code = err instanceof BridgeError ? err.code : CODES.INTERNAL_ERROR;
    const msg = err instanceof BridgeError ? err.message : '执行咨询任务失败';
    if (submitted && !finished) {
      updateJob(db, jobId, {
        state: 'uncertain',
        phase: 'error_after_submit',
        code,
        error_message: `${msg}（已发出提交请求，状态未知，不会自动重派）`,
      });
    } else {
      updateJob(db, jobId, {
        state: 'failed',
        phase: 'done',
        code,
        error_message: msg,
        completed_at: Date.now(),
      });
    }
    appendAuditLog({
      event: 'job_error',
      jobId,
      state: submitted && !finished ? 'uncertain' : 'failed',
      code,
      route,
      binVersion,
      errorClass: err?.name || 'Error',
      durationMs: Date.now() - startedAt,
    });
    return { ok: false, state: submitted && !finished ? 'uncertain' : 'failed', code };
  } finally {
    if (cancelTimer) clearInterval(cancelTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (client) {
      await client.close().catch(() => {});
    }
    try {
      if (threadLockKey) releaseLock(db, threadLockKey, jobId);
      releaseLock(db, globalLockKey, jobId);
    } catch {}
  }
}

// 作为独立 detached 进程运行时从 stdin 读取一次性 JSON 载荷（提示词明文不落盘）
const isDirectMain = process.argv[1] && /worker\.mjs$/i.test(process.argv[1]);
if (isDirectMain) {
  (async () => {
    try {
      const raw = await readAllStdin();
      if (!raw.trim()) process.exit(1);
      const payload = JSON.parse(raw);
      await runWorkerPayload(payload);
    } catch {
      process.exit(1);
    } finally {
      closeStore();
    }
  })();
}
