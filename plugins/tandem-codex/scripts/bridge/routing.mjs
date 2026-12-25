import { ACTIVE_JOB_STATES, DEFAULTS, HISTORY_SOURCE_KINDS } from './constants.mjs';
import { BridgeError, CODES, shortId } from './errors.mjs';
import { randomToken } from './crypto.mjs';
import {
  getBinding,
  getCandidate,
  getJob,
  getTopic,
  saveCandidates,
} from './store.mjs';
import { createConnectedClient, resolveRuntimeCandidate } from './runtime.mjs';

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
  if (!sessionKey) return null;
  return db.prepare(
    'SELECT * FROM topics WHERE account_hash = ? AND workspace_key = ? AND session_key = ? ORDER BY updated_at DESC LIMIT 1'
  ).get(accountHash, workspaceKey, sessionKey) || null;
}

/**
 * 确定性路由决策引擎（DESIGN.md §4.2）
 */
export function decideRoute({
  db,
  accountHash,
  workspaceKey,
  sessionKey = null,
  intent,
  route = 'auto',
  topicId = null,
  replyToJobId = null,
  sourceRef = null,
  headCommit = null,
}) {
  // 规则 1：冲突指令检测
  if ((intent === 'independent' || intent === 'blindReview') && (route === 'resume' || route === 'fork' || replyToJobId || sourceRef)) {
    throw new BridgeError(
      CODES.NEEDS_SELECTION,
      '独立判断/盲审不能同时继承旧对话或分支历史，请确认要走全新盲审还是续聊'
    );
  }

  // 规则 2：强制新建 / 独立判断 / 盲审 优先，保留原议题绑定
  if (intent === 'independent' || intent === 'blindReview' || route === 'new') {
    const reason = intent === 'independent'
      ? '独立判断：新建隔离对话且不继承历史'
      : intent === 'blindReview'
        ? '盲审：新建隔离对话且剔除作者自评与历史'
        : '显式新建议题对话';
    return {
      route: 'new',
      threadMethod: 'thread/start',
      reason,
      topicId: null, // 新开独立议题，不覆盖已有 T1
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
    } else if (sessionKey) {
      topic = findTopicBySession(db, accountHash, workspaceKey, sessionKey, null);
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
    if (topic.owner !== 'bridge') {
      throw new BridgeError(
        CODES.POLICY_UNVERIFIED,
        '拒绝直接续写非桥接拥有的个人对话，请先通过 fork 分支'
      );
    }
    const activeOnTopic = findActiveJobForTopic(db, topic.topic_id)
      || findActiveJobForThread(db, topic.bridge_thread_id);
    if (activeOnTopic) {
      throw new BridgeError(
        CODES.THREAD_BUSY,
        '该议题上一轮任务仍在执行中，请先等待取回或取消后再追问',
        { activeJobId: activeOnTopic.job_id }
      );
    }
    if (parentJob && ACTIVE_JOB_STATES.has(parentJob.state)) {
      throw new BridgeError(
        CODES.THREAD_BUSY,
        '父任务仍在执行中，请先等待取回或取消后再追问',
        { activeJobId: parentJob.job_id }
      );
    }
    if (intent === 'discuss' && topic.discuss_turns >= DEFAULTS.maxDiscussTurns) {
      throw new BridgeError(
        CODES.DISCUSS_LIMIT_REACHED,
        `受限讨论已达上限（${DEFAULTS.maxDiscussTurns} 轮），请基于现有结论与分歧由用户裁决`,
        { discussTurns: topic.discuss_turns, reportDisagreement: true }
      );
    }

    const rolloverSuggested = Boolean(
      topic.turn_count >= DEFAULTS.rolloverTurnThreshold ||
      (topic.head_commit && headCommit && topic.head_commit !== headCommit)
    );

    return {
      route: 'resume',
      threadMethod: 'thread/resume',
      reason: '精确续聊同一桥接议题',
      topicId: topic.topic_id,
      preserveExistingTopic: false,
      bridgeThreadId: topic.bridge_thread_id,
      expectedLastTurnId: topic.last_completed_turn_id,
      sourceThreadId: topic.source_thread_id,
      anchorTurnId: topic.last_completed_turn_id,
      rolloverSuggested,
    };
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
    return {
      route: 'fork',
      threadMethod: 'thread/fork',
      reason: '从已确认完成的源对话锚点安全分支（不修改源对话）',
      topicId: null,
      preserveExistingTopic: true,
      bridgeThreadId: null,
      sourceThreadId: cand.thread_id,
      anchorTurnId: cand.anchor_turn_id,
      rolloverSuggested: false,
    };
  }

  // 规则 5：普通 auto
  if (topicId) {
    const existing = getTopic(db, topicId);
    if (existing && existing.account_hash !== accountHash) {
      throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与目标议题不一致，已拒绝旧绑定');
    }
    if (existing && existing.workspace_key === workspaceKey && existing.bridge_thread_id) {
      const active = findActiveJobForTopic(db, existing.topic_id)
        || findActiveJobForThread(db, existing.bridge_thread_id);
      if (active) {
        throw new BridgeError(CODES.THREAD_BUSY, '该议题上一轮仍在运行', { activeJobId: active.job_id });
      }
      if (intent === 'discuss' && existing.discuss_turns >= DEFAULTS.maxDiscussTurns) {
        throw new BridgeError(
          CODES.DISCUSS_LIMIT_REACHED,
          `受限讨论已达上限（${DEFAULTS.maxDiscussTurns} 轮）`,
          { discussTurns: existing.discuss_turns, reportDisagreement: true }
        );
      }
      const rolloverSuggested = Boolean(
        existing.turn_count >= DEFAULTS.rolloverTurnThreshold ||
        (existing.head_commit && headCommit && existing.head_commit !== headCommit)
      );
      return {
        route: 'resume',
        threadMethod: 'thread/resume',
        reason: '复用同议题健康桥接绑定',
        topicId: existing.topic_id,
        preserveExistingTopic: false,
        bridgeThreadId: existing.bridge_thread_id,
        expectedLastTurnId: existing.last_completed_turn_id,
        sourceThreadId: existing.source_thread_id,
        anchorTurnId: existing.last_completed_turn_id,
        rolloverSuggested,
      };
    }
  } else if (sessionKey) {
    const existingBySession = findTopicBySession(db, accountHash, workspaceKey, sessionKey, null);
    if (existingBySession && existingBySession.bridge_thread_id) {
      const active = findActiveJobForTopic(db, existingBySession.topic_id)
        || findActiveJobForThread(db, existingBySession.bridge_thread_id);
      if (active) {
        throw new BridgeError(CODES.THREAD_BUSY, '当前会话议题上一轮仍在运行', { activeJobId: active.job_id });
      }
      if (intent === 'discuss' && existingBySession.discuss_turns >= DEFAULTS.maxDiscussTurns) {
        throw new BridgeError(
          CODES.DISCUSS_LIMIT_REACHED,
          `受限讨论已达上限（${DEFAULTS.maxDiscussTurns} 轮）`,
          { discussTurns: existingBySession.discuss_turns, reportDisagreement: true }
        );
      }
      const rolloverSuggested = Boolean(
        existingBySession.turn_count >= DEFAULTS.rolloverTurnThreshold ||
        (existingBySession.head_commit && headCommit && existingBySession.head_commit !== headCommit)
      );
      return {
        route: 'resume',
        threadMethod: 'thread/resume',
        reason: '复用当前会话同工作区绑定',
        topicId: existingBySession.topic_id,
        preserveExistingTopic: false,
        bridgeThreadId: existingBySession.bridge_thread_id,
        expectedLastTurnId: existingBySession.last_completed_turn_id,
        sourceThreadId: existingBySession.source_thread_id,
        anchorTurnId: existingBySession.last_completed_turn_id,
        rolloverSuggested,
      };
    }
  }

  // 有用户显式固定的项目来源时首次 fork，否则新建专用线程
  const pinnedBinding = getBinding(db, accountHash, workspaceKey, topicId || 'default');
  if (pinnedBinding && pinnedBinding.source_thread_id && pinnedBinding.anchor_turn_id) {
    return {
      route: 'fork',
      threadMethod: 'thread/fork',
      reason: '首次使用用户固定的项目历史来源分支（不修改源对话）',
      topicId: null,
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
    reason: '未绑定议题，新建专用桥接对话',
    topicId: null,
    preserveExistingTopic: true,
    bridgeThreadId: null,
    sourceThreadId: null,
    anchorTurnId: null,
    rolloverSuggested: false,
  };
}
