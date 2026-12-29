import { ACTIVE_JOB_STATES, DEFAULTS, HISTORY_SOURCE_KINDS } from './constants.mjs';
import { BridgeError, CODES, shortId } from './errors.mjs';
import { randomToken } from './crypto.mjs';
import {
  ensureReviewCycle,
  findActiveReviewBinding,
  findFormalTopicBySession,
  findTopicByKeyOrId,
  getBinding,
  getCandidate,
  getJob,
  getReviewBindingById,
  getReviewCycle,
  getSessionPointers,
  getTopic,
  resolveHostId,
  saveCandidates,
} from './store.mjs';
import { normalizeTopicKey } from './evidence.mjs';
import { createConnectedClient, resolveRuntimeCandidate } from './runtime.mjs';

export function isValidStableSessionKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length < 2) return false;
  if (/^sess_/i.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'default' || lower === 'agy-session' || lower === 'unknown' || lower === 'null' || lower === 'undefined') {
    return false;
  }
  return true;
}

export function sanitizeTitle(title) {
  if (typeof title !== 'string') return '未命名对话';
  return title.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '未命名对话';
}

export function cwdShortName(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return 'unknown';
  const norm = cwd.replace(/[\\/]+$/, '');
  const parts = norm.split(/[\\/]/);
  return parts[parts.length - 1] || norm;
}

export function findLastCompletedTurnId(turns) {
  if (!Array.isArray(turns) || !turns.length) return null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (t && t.id && t.status === 'completed') {
      return t.id;
    }
  }
  return null;
}

export function scoreThreadMatch(thread, query, workspaceShort) {
  const title = sanitizeTitle(thread.name || thread.title || '');
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const idLower = String(thread.id || '').toLowerCase();
  const titleLower = title.toLowerCase();
  const cwdLower = String(thread.cwd || '').toLowerCase();
  const wsLower = String(workspaceShort || '').toLowerCase();

  let score = 0;
  if (q) {
    if (idLower === q || idLower.startsWith(q)) score += 1000;
    else if (titleLower === q) score += 800;
    else if (titleLower.includes(q)) score += 400;
    else {
      const tokens = q.split(/[\s,，、/]+/).filter(Boolean);
      for (const tok of tokens) {
        if (titleLower.includes(tok)) score += 120;
        if (cwdLower.includes(tok)) score += 60;
      }
    }
  } else {
    score += 50;
  }
  if (wsLower && cwdLower.includes(wsLower)) score += 40;
  const recency = Number(thread.recencyAt || thread.updatedAt || thread.createdAt || 0);
  return { score, recency, title };
}

export function deduplicateThreads(rawList) {
  const map = new Map();
  for (const t of rawList || []) {
    if (!t || !t.id) continue;
    const existing = map.get(t.id);
    if (!existing) {
      map.set(t.id, t);
    } else {
      const tTime = Number(t.recencyAt || t.updatedAt || 0);
      const eTime = Number(existing.recencyAt || existing.updatedAt || 0);
      if (tTime > eTime) map.set(t.id, t);
    }
  }
  return [...map.values()];
}

export async function listRemoteHistoryCandidates({
  db,
  accountHash,
  workspaceKey,
  workspaceShort,
  query = '',
  client = null,
  limit = 3,
}) {
  let ownedClient = null;
  const activeClient = client || (() => {
    const rt = resolveRuntimeCandidate();
    ownedClient = createConnectedClient(rt);
    return ownedClient;
  })();

  try {
    if (ownedClient) {
      await ownedClient.initialize();
    }
    const collected = [];
    let cursor = null;
    for (let page = 0; page < 10; page += 1) {
      const params = {
        currentAccountOnly: true,
        archived: false,
        sourceKinds: [...HISTORY_SOURCE_KINDS],
        limit: 50,
      };
      if (cursor) params.cursor = cursor;
      const resp = await activeClient.call('thread/list', params);
      const items = Array.isArray(resp?.data) ? resp.data : [];
      for (const item of items) collected.push(item);
      if (!resp?.nextCursor) break;
      cursor = resp.nextCursor;
    }

    const deduped = deduplicateThreads(collected);
    const ranked = deduped
      .map((t) => ({ thread: t, ...scoreThreadMatch(t, query, workspaceShort) }))
      .filter((x) => !query || x.score > 0)
      .sort((a, b) => (b.score - a.score) || (b.recency - a.recency))
      .slice(0, Math.max(1, Math.min(3, limit)));

    const candidates = [];
    for (const r of ranked) {
      const t = r.thread;
      let anchorTurnId = findLastCompletedTurnId(t.turns);
      if (!anchorTurnId) {
        try {
          const readResp = await activeClient.call('thread/read', { threadId: t.id, includeTurns: true });
          anchorTurnId = findLastCompletedTurnId(readResp?.thread?.turns);
        } catch {}
      }
      if (!anchorTurnId) {
        try {
          const turnsResp = await activeClient.call('thread/turns/list', {
            threadId: t.id,
            itemsView: 'summary',
            sortDirection: 'desc',
            limit: 10,
          });
          anchorTurnId = findLastCompletedTurnId(turnsResp?.data);
        } catch {}
      }
      const ts = Number(t.recencyAt || t.updatedAt || t.createdAt || 0);
      const dateStr = ts > 0 ? new Date(ts > 1e12 ? ts : ts * 1000).toISOString().slice(0, 10) : '';
      candidates.push({
        ref: randomToken('cand', 6),
        threadId: t.id,
        threadShort: shortId(t.id, 8),
        anchorTurnId,
        anchorShort: shortId(anchorTurnId, 8),
        titleSanitized: r.title,
        cwdShort: cwdShortName(t.cwd),
        dateStr,
        sourceKind: t.source || 'unknown',
      });
    }

    if (db && candidates.length) {
      saveCandidates(db, { accountHash, workspaceKey, candidates });
    }

    // 脱敏输出：默认不返回 preview、不返回完整绝对 cwd 或完整 threadId
    return candidates.map((c) => ({
      ref: c.ref,
      threadShort: c.threadShort,
      title: c.titleSanitized,
      cwdShort: c.cwdShort,
      date: c.dateStr,
      source: c.sourceKind,
      hasCompletedAnchor: Boolean(c.anchorTurnId),
      anchorShort: c.anchorShort,
    }));
  } finally {
    if (ownedClient) {
      await ownedClient.close();
    }
  }
}

export function findActiveJobForTopic(db, topicId) {
  if (!topicId) return null;
  const rows = db.prepare('SELECT job_id, state FROM jobs WHERE topic_id = ?').all(topicId);
  return rows.find((r) => ACTIVE_JOB_STATES.has(r.state)) || null;
}

export function findActiveJobForThread(db, bridgeThreadId) {
  if (!bridgeThreadId) return null;
  const rows = db.prepare('SELECT job_id, state FROM jobs WHERE bridge_thread_id = ?').all(bridgeThreadId);
  return rows.find((r) => ACTIVE_JOB_STATES.has(r.state)) || null;
}

export function findTopicBySession(db, accountHash, workspaceKey, sessionKey, topicId = null) {
  if (topicId) {
    const t = getTopic(db, topicId);
    if (t && t.account_hash === accountHash && t.workspace_key === workspaceKey) return t;
    return null;
  }
  return findFormalTopicBySession(db, accountHash, workspaceKey, sessionKey);
}

function buildResumeDecision(topic, intent, headCommit, reason, { reviewCycleId = null } = {}) {
  const active = findActiveJobForTopic(topic._db, topic.topic_id)
    || findActiveJobForThread(topic._db, topic.bridge_thread_id);
  if (active) {
    throw new BridgeError(
      CODES.THREAD_BUSY,
      '该议题上一轮任务仍在执行中，请先等待取回或取消后再追问',
      { activeJobId: active.job_id }
    );
  }
  if (topic.owner !== 'bridge') {
    throw new BridgeError(
      CODES.POLICY_UNVERIFIED,
      '拒绝直接续写非桥接拥有的个人对话，请先通过 fork 分支'
    );
  }
  let effectiveCycleId = reviewCycleId || null;
  if (intent === 'discuss') {
    if (effectiveCycleId) {
      const cycle = getReviewCycle(topic._db, effectiveCycleId);
      const used = cycle ? cycle.turns_used : 0;
      const limit = cycle ? cycle.max_turns : DEFAULTS.maxDiscussTurns;
      if (used >= limit) {
        throw new BridgeError(
          CODES.DISCUSS_LIMIT_REACHED,
          `受限讨论周期 ${effectiveCycleId} 已达上限（${limit} 轮），请基于现有结论裁决或发起新周期`,
          { reviewCycleId: effectiveCycleId, discussTurns: used, reportDisagreement: true }
        );
      }
    } else if (topic.discuss_turns >= DEFAULTS.maxDiscussTurns) {
      throw new BridgeError(
        CODES.DISCUSS_LIMIT_REACHED,
        `受限讨论已达上限（${DEFAULTS.maxDiscussTurns} 轮），请基于现有结论与分歧由用户裁决`,
        { discussTurns: topic.discuss_turns, reportDisagreement: true }
      );
    }
  }
  const rolloverSuggested = Boolean(
    topic.turn_count >= DEFAULTS.rolloverTurnThreshold ||
    (topic.head_commit && headCommit && topic.head_commit !== headCommit)
  );
  return {
    route: 'resume',
    threadMethod: 'thread/resume',
    reason,
    topicId: topic.topic_id,
    topicKey: topic.topic_key || null,
    topicKind: topic.topic_kind || 'formal',
    reusedTopic: true,
    preserveExistingTopic: false,
    bridgeThreadId: topic.bridge_thread_id,
    expectedLastTurnId: topic.last_completed_turn_id,
    sourceThreadId: topic.source_thread_id,
    anchorTurnId: topic.last_completed_turn_id,
    threadName: topic.thread_name || null,
    reviewCycleId: effectiveCycleId,
    rolloverSuggested,
  };
}

/**
 * 确定性路由决策引擎（DESIGN.md §4.2 + 正式咨询按议题复用增强 + 原设计者角色指针）
 */
export function decideRoute({
  db,
  accountHash,
  workspaceKey,
  sessionKey = null,
  hostId = resolveHostId(),
  intent,
  route = 'auto',
  topicId = null,
  topicTitle = null,
  bindingId = null,
  explicitIsolation = false,
  replyToJobId = null,
  sourceRef = null,
  headCommit = null,
  reviewMode = null,
  reviewCycleId = null,
}) {
  const normalizedTopicKey = normalizeTopicKey(topicTitle || '');
  const attachDb = (t) => (t ? { ...t, _db: db } : null);

  // 规则 0：原对话回审绑定检查（绑定后防止模型在普通审核/规划时擅自改走 fork/new/blindReview）
  let matchedReviewBinding = null;
  let sessionDefaultBinding = null;
  if (sessionKey && db) {
    sessionDefaultBinding = findActiveReviewBinding(db, {
      accountHash,
      hostId,
      agySessionKey: sessionKey,
      topicKey: topicId || normalizedTopicKey || 'default',
      includePaused: true,
    });
  }
  if (bindingId) {
    matchedReviewBinding = getReviewBindingById(db, bindingId);
    if (!matchedReviewBinding) {
      throw new BridgeError(CODES.REVIEW_NOT_BOUND, '指定的 bindingId 不存在');
    }
    if (matchedReviewBinding.account_hash !== accountHash || matchedReviewBinding.host_id !== hostId) {
      throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号或宿主与绑定不一致，已拒绝回审');
    }
    if (sessionKey && matchedReviewBinding.agy_session_key !== sessionKey) {
      throw new BridgeError(CODES.SESSION_IDENTITY_MISMATCH, '指定的 bindingId 不属于当前 AGY 对话，已拒绝跨会话投递');
    }
    if (
      sessionDefaultBinding &&
      sessionDefaultBinding.status === 'active' &&
      matchedReviewBinding.binding_id !== sessionDefaultBinding.binding_id
    ) {
      throw new BridgeError(CODES.NEEDS_SELECTION, '指定的 bindingId 与当前会话默认绑定冲突，请先确认要发往哪个对话');
    }
  } else {
    matchedReviewBinding = sessionDefaultBinding;
  }

  // 规则 0a：显式要求走 boundReview
  if (route === 'boundReview') {
    if (!matchedReviewBinding) {
      throw new BridgeError(
        CODES.REVIEW_NOT_BOUND,
        '当前 AGY 对话尚未绑定 Codex。请先调用 codex_collab / codex_threads(action="recent") 展示最近 3 个个人对话与新建选项'
      );
    }
    if (matchedReviewBinding.status === 'paused') {
      throw new BridgeError(CODES.REVIEW_PAUSED, '当前绑定已暂停，待发任务保持挂起（未新建聊天）');
    }
    if (matchedReviewBinding.status !== 'active') {
      throw new BridgeError(
        CODES.TARGET_UNAVAILABLE,
        `当前绑定状态为 ${matchedReviewBinding.status}，未新建聊天`
      );
    }
    if (intent === 'blindReview' || intent === 'independent') {
      throw new BridgeError(
        CODES.REVIEW_BINDING_REQUIRED,
        '已绑定个人对话时不能同时发起独立盲审包；普通审核请改用 intent="followup"/"design" + route="boundReview"'
      );
    }
    return {
      route: 'boundReview',
      threadMethod: 'thread/queue/add',
      reason: '命中当前 AGY 对话的个人 Codex 绑定，经官方队列无抢占投递',
      bindingId: matchedReviewBinding.binding_id,
      bindingRevision: matchedReviewBinding.revision,
      targetThreadId: matchedReviewBinding.target_thread_id,
      topicId: matchedReviewBinding.topic_key,
      topicKey: matchedReviewBinding.topic_key,
      topicKind: 'personal-desktop',
      reusedTopic: true,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: null,
      anchorTurnId: null,
      rolloverSuggested: false,
    };
  }

  // 规则 0b：已有绑定时，若缺少用户明确隔离依据，拦截模型自行推断的 blindReview/independent
  if (
    matchedReviewBinding &&
    matchedReviewBinding.status === 'active' &&
    (intent === 'blindReview' || intent === 'independent') &&
    explicitIsolation !== true
  ) {
    throw new BridgeError(
      CODES.REVIEW_BINDING_REQUIRED,
      '当前 AGY 对话已绑定 Codex。缺少用户明确隔离依据时，禁止新建独立/盲审线程；请改走 boundReview（仅当用户明确要求另开独立盲审时传 explicitIsolation=true）',
      {
        bindingId: matchedReviewBinding.binding_id,
        targetTitle: matchedReviewBinding.display_title || null,
        suggestedRoute: 'boundReview',
      }
    );
  }

  // 规则 0c：已有绑定且非显式隔离盲审 -> 无论模型传 auto/new/fork、sourceRef、旧 topicId 或 replyToJobId，一律强制回到当前绑定！
  if (
    matchedReviewBinding &&
    !(explicitIsolation === true && (intent === 'blindReview' || intent === 'independent'))
  ) {
    if (matchedReviewBinding.status === 'paused') {
      throw new BridgeError(CODES.REVIEW_PAUSED, '当前绑定已暂停，待发任务保持挂起（禁止改走分支或新建）');
    }
    if (matchedReviewBinding.status !== 'active') {
      throw new BridgeError(CODES.TARGET_UNAVAILABLE, `当前绑定状态为 ${matchedReviewBinding.status}，请重新选择对话（禁止改走分支或新建）`);
    }
    const redirectedFrom = (route === 'fork' || route === 'new' || sourceRef || replyToJobId)
      ? `（已拦截模型传入的 ${route}${sourceRef ? '/sourceRef' : ''}${replyToJobId ? '/replyToJobId' : ''} 并纠正回当前绑定）`
      : '';
    return {
      route: 'boundReview',
      threadMethod: 'thread/queue/add',
      reason: `当前 AGY 对话已绑定个人 Codex 对话，统一回到原目标${redirectedFrom}`,
      bindingId: matchedReviewBinding.binding_id,
      bindingRevision: matchedReviewBinding.revision,
      targetThreadId: matchedReviewBinding.target_thread_id,
      topicId: matchedReviewBinding.topic_key,
      topicKey: matchedReviewBinding.topic_key,
      topicKind: 'personal-desktop',
      reusedTopic: true,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: null,
      anchorTurnId: null,
      rolloverSuggested: false,
    };
  }

  // 规则 1：冲突指令检测
  if ((intent === 'independent' || intent === 'blindReview') && (route === 'resume' || route === 'fork' || replyToJobId || sourceRef)) {
    throw new BridgeError(
      CODES.NEEDS_SELECTION,
      '独立判断/盲审不能同时继承旧对话或分支历史，请确认要走全新盲审还是续聊'
    );
  }

  // 规则 2：强制新建 / 独立判断 / 盲审 优先，保留原议题绑定
  if (intent === 'independent' || intent === 'blindReview' || route === 'new') {
    const isIsolated = intent === 'independent' || intent === 'blindReview';
    const reason = intent === 'independent'
      ? '独立判断：新建隔离对话且不继承历史'
      : intent === 'blindReview'
        ? '盲审：新建隔离对话且剔除作者自评与历史'
        : '显式新建议题对话';
    // 强制新建时：isolated 不占用自定义 topicId；正式 route=new 若传自定义 topicId 且未被占用则保留以便后续复用
    let requestedTopicId = null;
    if (!isIsolated && topicId && !getTopic(db, topicId)) {
      requestedTopicId = topicId;
    }
    return {
      route: 'new',
      threadMethod: 'thread/start',
      reason,
      topicId: null,
      newTopicId: requestedTopicId,
      topicKey: isIsolated ? null : (normalizedTopicKey || (requestedTopicId ? normalizeTopicKey(requestedTopicId) : null)),
      topicKind: isIsolated ? 'isolated' : 'formal',
      reusedTopic: false,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: null,
      anchorTurnId: null,
      rolloverSuggested: false,
    };
  }

  // 规则 3：明确追问或显式 resume
  if (intent === 'followup' || route === 'resume' || replyToJobId) {
    let parentJob = null;
    let topic = null;

    if (replyToJobId) {
      parentJob = getJob(db, replyToJobId);
      if (!parentJob) {
        throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定的父任务 replyToJobId');
      }
      if (parentJob.account_hash !== accountHash) {
        throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与父任务所属账号不一致，已拒绝读取或续聊');
      }
      if (parentJob.workspace_key !== workspaceKey) {
        throw new BridgeError(CODES.NEEDS_SELECTION, '父任务属于其他工作区或工作树，请明确要新建还是切回原工作区');
      }
      if (parentJob.topic_id) {
        topic = getTopic(db, parentJob.topic_id);
      }
    } else if (topicId) {
      topic = getTopic(db, topicId);
      if (topic && topic.account_hash !== accountHash) {
        throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与目标议题所属账号不一致，已拒绝续聊');
      }
      if (topic && topic.workspace_key !== workspaceKey) {
        topic = null;
      }
      if (!topic && normalizedTopicKey) {
        topic = findTopicByKeyOrId(db, accountHash, workspaceKey, { topicKey: normalizedTopicKey, formalOnly: false });
      }
    } else if (normalizedTopicKey) {
      topic = findTopicByKeyOrId(db, accountHash, workspaceKey, { topicKey: normalizedTopicKey, formalOnly: true });
    } else if (sessionKey) {
      // 优先使用显式角色指针：verify 指向原设计者 H1，不误落到晚完成的盲审 H2
      const ptr = getSessionPointers(db, accountHash, workspaceKey, sessionKey);
      if (reviewMode === 'verify' && ptr?.designer_job_id) {
        const dj = getJob(db, ptr.designer_job_id);
        if (dj && dj.account_hash === accountHash && dj.workspace_key === workspaceKey && dj.topic_id) {
          topic = getTopic(db, dj.topic_id);
        }
      }
      if (!topic && ptr?.main_topic_id) {
        const mt = getTopic(db, ptr.main_topic_id);
        if (mt && mt.account_hash === accountHash && mt.workspace_key === workspaceKey && mt.topic_kind === 'formal') {
          topic = mt;
        }
      }
      if (!topic) {
        topic = findFormalTopicBySession(db, accountHash, workspaceKey, sessionKey);
      }
    } else {
      throw new BridgeError(
        CODES.NEEDS_SELECTION,
        '无法确定当前 AGY 会话，请提供 replyToJobId 或明确的 topicId 再追问'
      );
    }

    if (!topic || !topic.bridge_thread_id) {
      throw new BridgeError(
        CODES.NEEDS_SELECTION,
        '未找到可恢复的桥接议题绑定，请指定 replyToJobId 或改为新建'
      );
    }
    if (parentJob && ACTIVE_JOB_STATES.has(parentJob.state)) {
      throw new BridgeError(
        CODES.THREAD_BUSY,
        '父任务仍在执行中，请先等待取回或取消后再追问',
        { activeJobId: parentJob.job_id }
      );
    }

    return buildResumeDecision(attachDb(topic), intent, headCommit, '精确续聊同一桥接议题', { reviewCycleId });
  }

  // 规则 4：显式 fork 或引用 sourceRef
  if (route === 'fork' || sourceRef) {
    if (!sourceRef) {
      throw new BridgeError(CODES.NEEDS_SELECTION, 'fork 路由需要提供有效的候选句柄 sourceRef');
    }
    const cand = getCandidate(db, sourceRef, accountHash, workspaceKey);
    if (!cand) {
      throw new BridgeError(CODES.CANDIDATE_EXPIRED, '候选句柄无效、越界或已过期，请重新查询历史对话');
    }
    if (!cand.anchor_turn_id) {
      throw new BridgeError(CODES.NO_COMPLETED_ANCHOR, '选定来源对话没有已确认完成的轮次锚点，无法安全分支');
    }
    let requestedTopicId = null;
    if (topicId && !getTopic(db, topicId)) {
      requestedTopicId = topicId;
    }
    return {
      route: 'fork',
      threadMethod: 'thread/fork',
      reason: '从已确认完成的源对话锚点安全分支（不修改源对话）',
      topicId: null,
      newTopicId: requestedTopicId,
      topicKey: normalizedTopicKey || (requestedTopicId ? normalizeTopicKey(requestedTopicId) : null),
      topicKind: 'formal',
      reusedTopic: false,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: cand.thread_id,
      anchorTurnId: cand.anchor_turn_id,
      rolloverSuggested: false,
    };
  }

  // 规则 5：正式咨询（route='auto'）：优先按 topicId / topicTitle 归一键跨会话复用，再按当前会话 formal 议题复用
  if (topicId) {
    const rawTopic = getTopic(db, topicId);
    if (rawTopic && rawTopic.account_hash !== accountHash) {
      throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与目标议题不一致，已拒绝旧绑定');
    }
    const existing = (rawTopic && rawTopic.workspace_key === workspaceKey)
      ? rawTopic
      : findTopicByKeyOrId(db, accountHash, workspaceKey, {
          topicId,
          topicKey: normalizeTopicKey(topicId) || null,
          formalOnly: true,
        });
    if (existing && existing.bridge_thread_id) {
      return buildResumeDecision(attachDb(existing), intent, headCommit, '按议题 ID 复用已有桥接对话', { reviewCycleId });
    }
    // 未命中：新建并持久化该自定义 topicId，后续再次传同一 topicId 即可直接复用
    const canKeepId = !getTopic(db, topicId);
    return {
      route: 'new',
      threadMethod: 'thread/start',
      reason: '按指定新议题创建桥接对话（保留其他议题）',
      topicId: null,
      newTopicId: canKeepId ? topicId : null,
      topicKey: normalizedTopicKey || normalizeTopicKey(topicId) || null,
      topicKind: 'formal',
      reusedTopic: false,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: null,
      anchorTurnId: null,
      rolloverSuggested: false,
    };
  }

  if (normalizedTopicKey) {
    const existingByTitle = findTopicByKeyOrId(db, accountHash, workspaceKey, {
      topicKey: normalizedTopicKey,
      formalOnly: true,
    });
    if (existingByTitle && existingByTitle.bridge_thread_id) {
      return buildResumeDecision(attachDb(existingByTitle), intent, headCommit, '按议题标题复用已有桥接对话（跨会话免新建）', { reviewCycleId });
    }
    // 显式传了新的 topicTitle：新开命名议题，不串入同会话的旧议题
    const pinnedForTitle = getBinding(db, accountHash, workspaceKey, normalizedTopicKey);
    if (pinnedForTitle && pinnedForTitle.source_thread_id && pinnedForTitle.anchor_turn_id) {
      return {
        route: 'fork',
        threadMethod: 'thread/fork',
        reason: '首次使用用户固定的项目历史来源分支（不修改源对话）',
        topicId: null,
        newTopicId: null,
        topicKey: normalizedTopicKey,
        topicKind: 'formal',
        reusedTopic: false,
        preserveExistingTopic: true,
        bridgeThreadId: null,
        sourceThreadId: pinnedForTitle.source_thread_id,
        anchorTurnId: pinnedForTitle.anchor_turn_id,
        rolloverSuggested: false,
      };
    }
    return {
      route: 'new',
      threadMethod: 'thread/start',
      reason: '为新议题创建并自动命名桥接对话',
      topicId: null,
      newTopicId: null,
      topicKey: normalizedTopicKey,
      topicKind: 'formal',
      reusedTopic: false,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: null,
      anchorTurnId: null,
      rolloverSuggested: false,
    };
  }

  // 未传 topicId 与 topicTitle：优先主线指针，再复用当前会话最近的 formal 议题（绝不误复用 independent/blindReview 隔离线程）
  if (sessionKey) {
    const ptr = getSessionPointers(db, accountHash, workspaceKey, sessionKey);
    if (reviewMode === 'verify' && ptr?.designer_job_id) {
      const dj = getJob(db, ptr.designer_job_id);
      if (dj && dj.account_hash === accountHash && dj.workspace_key === workspaceKey && dj.topic_id) {
        const dt = getTopic(db, dj.topic_id);
        if (dt && dt.bridge_thread_id) {
          return buildResumeDecision(attachDb(dt), intent, headCommit, '回到原设计者主线进行增量复验', { reviewCycleId });
        }
      }
    }
    if (ptr?.main_topic_id) {
      const mt = getTopic(db, ptr.main_topic_id);
      if (mt && mt.account_hash === accountHash && mt.workspace_key === workspaceKey && mt.bridge_thread_id && mt.topic_kind === 'formal') {
        return buildResumeDecision(attachDb(mt), intent, headCommit, '复用当前会话主线正式议题', { reviewCycleId });
      }
    }
    const existingBySession = findFormalTopicBySession(db, accountHash, workspaceKey, sessionKey);
    if (existingBySession && existingBySession.bridge_thread_id) {
      return buildResumeDecision(attachDb(existingBySession), intent, headCommit, '复用当前会话同工作区正式议题', { reviewCycleId });
    }
  }

  // 有用户显式固定的项目来源时首次 fork，否则新建专用线程
  const pinnedBinding = getBinding(db, accountHash, workspaceKey, 'default');
  if (pinnedBinding && pinnedBinding.source_thread_id && pinnedBinding.anchor_turn_id) {
    return {
      route: 'fork',
      threadMethod: 'thread/fork',
      reason: '首次使用用户固定的项目历史来源分支（不修改源对话）',
      topicId: null,
      newTopicId: null,
      topicKey: null,
      topicKind: 'formal',
      reusedTopic: false,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: pinnedBinding.source_thread_id,
      anchorTurnId: pinnedBinding.anchor_turn_id,
      rolloverSuggested: false,
    };
  }

  return {
    route: 'new',
    threadMethod: 'thread/start',
    reason: '未绑定议题，新建并自动命名专用桥接对话',
    topicId: null,
    newTopicId: null,
    topicKey: null,
    topicKind: 'formal',
    reusedTopic: false,
    preserveExistingTopic: true,
    bridgeThreadId: null,
    sourceThreadId: null,
    anchorTurnId: null,
    rolloverSuggested: false,
  };
}
