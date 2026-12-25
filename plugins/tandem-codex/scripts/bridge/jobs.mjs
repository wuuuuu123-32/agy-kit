import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ACTIVE_JOB_STATES,
  DEFAULTS,
} from './constants.mjs';
import { BridgeError, CODES, shortId } from './errors.mjs';
import {
  loadEncryptedResult,
  randomToken,
  saveEncryptedResult,
  sha256Hex,
} from './crypto.mjs';
import {
  buildAutoThreadName,
  canonicalizeWorkspace,
  deriveConciseTopicTitle,
  renderPromptWithBudget,
  sanitizeHandoff,
} from './evidence.mjs';
import {
  getJob,
  getJobByRequestId,
  getTopic,
  openStore,
  resolveEffectivePreferences,
  updateJob,
  updateTopic,
} from './store.mjs';
import { decideRoute } from './routing.mjs';
import { createConnectedClient, resolveRuntimeCandidate } from './runtime.mjs';
import { selectFinalAnswerFromItems } from './worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, 'worker.mjs');

function sliceByCodePoints(text, cursor, maxChars = DEFAULTS.maxPageChars) {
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

function buildGlobalLockKey(accountHash) {
  return `global:${accountHash}`;
}

export function formatJobSummary(job, topic = null) {
  const durationMs = job.started_at
    ? (job.completed_at || Date.now()) - job.started_at
    : 0;
  return {
    jobId: job.job_id,
    topicId: job.topic_id || null,
    topicTitle: job.topic_title || topic?.label || null,
    topicKey: topic?.topic_key || null,
    topicKind: topic?.topic_kind || null,
    threadName: job.thread_name || topic?.thread_name || null,
    threadNamed: Boolean(topic?.thread_named),
    state: job.state,
    phase: job.phase || null,
    code: job.code || null,
    message: job.error_message || null,
    route: job.route,
    routeReason: job.route_reason || null,
    reusedTopic: job.route === 'resume',
    threadShort: shortId(job.bridge_thread_id, 8),
    turnShort: shortId(job.turn_id, 8),
    durationMs: Math.max(0, Math.round(durationMs)),
    requested: {
      model: job.requested_model,
      effort: job.requested_effort,
    },
    serverReported: job.server_model || job.server_effort ? {
      model: job.server_model || null,
      effort: job.server_effort || null,
      provider: job.server_provider || null,
    } : null,
    modelEvidence: job.rerouted_to
      ? 'rerouted'
      : (job.model_verified ? 'serverReported' : 'requested'),
    reroutedTo: job.rerouted_to || null,
    verifiedAsRequested: Boolean(job.model_verified && !job.rerouted_to),
    rolloverSuggested: Boolean(
      topic && topic.turn_count >= DEFAULTS.rolloverTurnThreshold
    ),
    resultSha256: job.result_sha256 || null,
    resultTotalChars: job.result_total_chars ?? null,
  };
}

export function spawnDetachedWorker(payload) {
  const child = spawn(process.execPath, [WORKER_SCRIPT], {
    detached: true,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: process.env,
  });
  child.stdin.write(JSON.stringify(payload), 'utf8');
  child.stdin.end();
  child.unref();
  return child.pid;
}

export function submitConsult({
  requestId,
  workspace,
  intent,
  route = 'auto',
  handoff,
  topicId = null,
  topicTitle = null,
  replyToJobId = null,
  sourceRef = null,
  model = null,
  effort = null,
  sessionKey = null,
  accountHash = 'local',
  reviewMode = null,
  designRef = null,
  reviewCycleId = null,
  purpose = 'production',
  testRunId = null,
  allowTestPurpose = false,
  spawnFn = spawnDetachedWorker,
}) {
  if (!requestId || typeof requestId !== 'string' || !requestId.trim()) {
    throw new BridgeError(CODES.INVALID_INPUT, 'requestId 不能为空');
  }
  const canUseE2e = allowTestPurpose === true || process.env.AGY_CODEX_TEST_MODE === '1';
  const effectivePurpose = (purpose === 'e2e' && canUseE2e)
    ? 'e2e'
    : (purpose === 'review' ? 'review' : (purpose === 'independent' ? 'independent' : 'production'));
  const ws = canonicalizeWorkspace(workspace);
  const db = openStore();

  // 偏好重算：本轮覆盖 > topic > project > user > built-in
  const prefs = resolveEffectivePreferences(db, {
    accountHash,
    workspaceKey: ws.workspaceKey,
    topicId,
    overrideModel: model,
    overrideEffort: effort,
  });

  // 提前净化与检查敏感路径（未通过时绝不建单或发单）
  const sanitized = sanitizeHandoff(intent, handoff, ws.realPath);
  const conciseTitle = deriveConciseTopicTitle(topicTitle, sanitized.goal);
  const payloadHash = sha256Hex(JSON.stringify({
    intent,
    route,
    topicId,
    topicTitle: typeof topicTitle === 'string' ? topicTitle.trim() : null,
    replyToJobId,
    sourceRef,
    reviewMode: reviewMode || null,
    designRef: designRef || null,
    reviewCycleId: reviewCycleId || null,
    purpose: effectivePurpose,
    model: prefs.model,
    effort: prefs.effort,
    handoff: sanitized,
  }));

  // 事务性去重与并发保护
  db.exec('BEGIN IMMEDIATE');
  let jobId;
  let routeDecision;
  let promptBuilt;
  try {
    const existing = getJobByRequestId(db, accountHash, ws.workspaceKey, requestId.trim());
    if (existing) {
      db.exec('COMMIT');
      if (existing.payload_hash !== payloadHash) {
        throw new BridgeError(CODES.REQUEST_CONFLICT, '相同的 requestId 已存在但请求内容不一致');
      }
      return {
        code: CODES.ACCEPTED,
        deduplicated: true,
        data: {
          jobId: existing.job_id,
          topicId: existing.topic_id,
          state: existing.state,
          route: existing.route,
          reason: existing.route_reason,
          requested: {
            model: existing.requested_model,
            effort: existing.requested_effort,
          },
          deduplicated: true,
        },
      };
    }

    // 短时间同内容在途任务复用，避免重复点击
    const recentActive = db.prepare(`
      SELECT * FROM jobs
      WHERE account_hash = ? AND workspace_key = ? AND payload_hash = ? AND created_at > ?
      ORDER BY created_at DESC LIMIT 1
    `).get(accountHash, ws.workspaceKey, payloadHash, Date.now() - DEFAULTS.duplicateWindowMs);
    if (recentActive && ACTIVE_JOB_STATES.has(recentActive.state)) {
      db.exec('COMMIT');
      return {
        code: CODES.ACCEPTED,
        deduplicated: true,
        data: {
          jobId: recentActive.job_id,
          topicId: recentActive.topic_id,
          state: recentActive.state,
          route: recentActive.route,
          reason: '检测到短时间内相同的在途请求，已复用原任务',
          requested: {
            model: recentActive.requested_model,
            effort: recentActive.requested_effort,
          },
          deduplicated: true,
        },
      };
    }

    routeDecision = decideRoute({
      db,
      accountHash,
      workspaceKey: ws.workspaceKey,
      sessionKey,
      intent,
      route,
      topicId,
      topicTitle,
      replyToJobId,
      sourceRef,
      headCommit: ws.headCommit,
      reviewMode,
      reviewCycleId,
    });

    const computedThreadName = routeDecision.route === 'resume'
      ? (routeDecision.threadName || null)
      : buildAutoThreadName({
          workspaceShort: ws.shortName,
          intent,
          route: routeDecision.route,
          topicTitle: conciseTitle,
          goal: sanitized.goal,
          purpose: effectivePurpose,
          reviewMode,
        });

    // 若 routing 选中已有 topicId，再次按该 topic 级别核对偏好（仅当本轮无显式覆盖时）
    const finalPrefs = resolveEffectivePreferences(db, {
      accountHash,
      workspaceKey: ws.workspaceKey,
      topicId: routeDecision.topicId || topicId,
      overrideModel: model,
      overrideEffort: effort,
    });

    promptBuilt = renderPromptWithBudget(intent, routeDecision.route, sanitized, DEFAULTS.maxEvidenceBytes, {
      reviewMode,
      designRef,
    });
    jobId = randomToken('job', 8);
    const now = Date.now();
    db.prepare(`
      INSERT INTO jobs (
        job_id, account_hash, workspace_key, request_id, payload_hash,
        topic_id, topic_title, thread_name, session_key, intent, route, route_reason,
        reply_to_job_id, source_thread_id, source_anchor_turn_id,
        bridge_thread_id, client_user_message_id, state, phase, code,
        requested_model, requested_effort, purpose, test_run_id, review_mode, design_ref, review_cycle_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 'ACCEPTED', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      jobId, accountHash, ws.workspaceKey, requestId.trim(), payloadHash,
      routeDecision.topicId || null, conciseTitle, computedThreadName,
      sessionKey || null, intent, routeDecision.route, routeDecision.reason,
      replyToJobId || null, routeDecision.sourceThreadId || null, routeDecision.anchorTurnId || null,
      routeDecision.bridgeThreadId || null, requestId.trim(),
      finalPrefs.model, finalPrefs.effort,
      effectivePurpose, effectivePurpose === 'e2e' ? (testRunId || null) : null,
      reviewMode || null, designRef || null, reviewCycleId || null,
      now, now
    );
    db.exec('COMMIT');

    // 启动 detached worker，明文提示词仅经 stdin 一次性传递
    const pid = spawnFn({
      jobId,
      workspaceRealPath: ws.realPath,
      workspaceKey: ws.workspaceKey,
      sessionKey,
      headCommit: ws.headCommit,
      topicLabel: conciseTitle,
      intent,
      route: routeDecision.route,
      topicId: routeDecision.topicId || null,
      newTopicId: routeDecision.newTopicId || null,
      topicKey: routeDecision.topicKey || null,
      topicKind: routeDecision.topicKind || 'formal',
      purpose: effectivePurpose,
      testRunId: effectivePurpose === 'e2e' ? (testRunId || null) : null,
      reviewMode: reviewMode || null,
      designRef: designRef || null,
      reviewCycleId: reviewCycleId || null,
      threadName: computedThreadName,
      bridgeThreadId: routeDecision.bridgeThreadId || null,
      expectedLastTurnId: routeDecision.expectedLastTurnId || null,
      sourceThreadId: routeDecision.sourceThreadId || null,
      anchorTurnId: routeDecision.anchorTurnId || null,
      requestedModel: finalPrefs.model,
      requestedEffort: finalPrefs.effort,
      clientUserMessageId: requestId.trim(),
      promptText: promptBuilt.promptText,
      globalLockKey: buildGlobalLockKey(accountHash),
    });

    if (pid) {
      updateJob(db, jobId, { worker_pid: pid });
    }

    return {
      code: CODES.ACCEPTED,
      data: {
        jobId,
        topicId: routeDecision.topicId || routeDecision.newTopicId || null,
        topicTitle: conciseTitle,
        topicKey: routeDecision.topicKey || null,
        topicKind: routeDecision.topicKind || 'formal',
        threadName: computedThreadName,
        reusedTopic: Boolean(routeDecision.reusedTopic),
        state: 'queued',
        route: routeDecision.route,
        reason: routeDecision.reason,
        requested: {
          model: finalPrefs.model,
          effort: finalPrefs.effort,
        },
        preferenceSources: finalPrefs.sources,
        rolloverSuggested: Boolean(routeDecision.rolloverSuggested),
        evidenceStats: {
          bytes: promptBuilt.bytes,
          kept: promptBuilt.evidenceKept,
          total: promptBuilt.evidenceTotal,
          omitted: promptBuilt.omitted,
        },
      },
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

/**
 * 逐页读取完整长答并做游标推进、重复页去重与 SHA-256 完整性校验（零新生成）。
 */
export async function readFullJobResultWithIntegrity({
  fetchPage,
  expectedSha256 = null,
  expectedTotalChars = null,
  maxPages = 50,
}) {
  const seenCursors = new Set();
  const seenPageFingerprints = new Set();
  const chunks = [];
  let cursor = 0;
  let pagesRead = 0;
  let duplicateChars = 0;
  let reportedTotalLength = expectedTotalChars;

  for (let i = 0; i < maxPages; i += 1) {
    if (seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    const page = await fetchPage(cursor);
    pagesRead += 1;
    const text = typeof page?.text === 'string' ? page.text : '';
    const pageCursor = Number.isFinite(page?.cursor) ? page.cursor : cursor;
    const fp = `${pageCursor}:${sha256Hex(Buffer.from(text, 'utf8'))}`;
    if (seenPageFingerprints.has(fp)) {
      duplicateChars += [...text].length;
    } else {
      seenPageFingerprints.add(fp);
      chunks.push({ start: pageCursor, text });
    }
    if (Number.isFinite(page?.totalLength)) {
      reportedTotalLength = page.totalLength;
    }
    const nextCursor = page?.nextCursor;
    if (nextCursor === null || nextCursor === undefined) break;
    if (nextCursor <= cursor) {
      // 游标未推进，防止死循环
      break;
    }
    cursor = nextCursor;
  }

  chunks.sort((a, b) => a.start - b.start);
  const fullText = chunks.map((c) => c.text).join('');
  const actualChars = [...fullText].length;
  const actualSha = sha256Hex(Buffer.from(fullText, 'utf8'));
  const digestMatch = expectedSha256 ? actualSha === expectedSha256 : true;
  const lengthMatch = reportedTotalLength !== null && reportedTotalLength !== undefined
    ? actualChars === reportedTotalLength
    : true;

  return {
    text: fullText,
    pagesRead,
    totalChars: actualChars,
    sha256: actualSha,
    digestMatch: Boolean(digestMatch && lengthMatch),
    duplicateChars: 0,
    injectedDuplicatesFiltered: duplicateChars,
    newGenerations: 0,
  };
}

export async function waitForJob({ jobId, waitMs = DEFAULTS.defaultWaitMs, accountHash = null }) {
  const db = openStore();
  const capped = Math.max(0, Math.min(Number(waitMs) || DEFAULTS.defaultWaitMs, DEFAULTS.maxWaitMs));
  const deadline = Date.now() + capped;

  while (true) {
    const job = getJob(db, jobId);
    if (!job || (accountHash && job.account_hash !== accountHash)) {
      throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
    }
    if (!ACTIVE_JOB_STATES.has(job.state)) {
      const topic = job.topic_id ? getTopic(db, job.topic_id) : null;
      return formatJobSummary(job, topic);
    }
    if (Date.now() >= deadline) {
      const topic = job.topic_id ? getTopic(db, job.topic_id) : null;
      return formatJobSummary(job, topic);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function reconcileAndReadResult({
  jobId,
  cursor = 0,
  pageChars = DEFAULTS.maxPageChars,
  accountHash = null,
}) {
  const db = openStore();
  const job = getJob(db, jobId);
  if (!job) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
  }
  if (accountHash && job.account_hash !== accountHash) {
    throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与任务所属账号不一致，已拒绝读取结果');
  }

  const topic = job.topic_id ? getTopic(db, job.topic_id) : null;

  // 若本地已有加密结果，直接幂等分页读取（零 RPC、零新生成）
  if (job.result_stored) {
    const cached = loadEncryptedResult(jobId);
    if (cached && typeof cached.text === 'string') {
      const page = sliceByCodePoints(cached.text, cursor, pageChars);
      return {
        ...formatJobSummary(job, topic),
        result: page,
        evidenceSource: cached.evidenceSource || job.evidence_source,
        source: 'encrypted_cache',
      };
    }
  }

  // 未缓存但已有确定 threadId + turnId（含 uncertain 对账场景）：只读回读 thread/turns/list(itemsView: 'full')
  if ((job.state === 'uncertain' || job.state === 'completed') && job.bridge_thread_id && job.turn_id) {
    const rt = resolveRuntimeCandidate();
    const client = createConnectedClient(rt);
    try {
      await client.initialize();
      let foundTurn = null;
      let listCursor = null;
      for (let i = 0; i < 10; i += 1) {
        const params = {
          threadId: job.bridge_thread_id,
          itemsView: 'full',
          sortDirection: 'desc',
          limit: 20,
        };
        if (listCursor) params.cursor = listCursor;
        const resp = await client.call('thread/turns/list', params);
        const turns = Array.isArray(resp?.data) ? resp.data : [];
        foundTurn = turns.find((t) => t && t.id === job.turn_id);
        if (foundTurn || !resp?.nextCursor) break;
        listCursor = resp.nextCursor;
      }

      if (foundTurn && foundTurn.status === 'completed') {
        const wrapped = (foundTurn.items || []).map((item) => ({
          threadId: job.bridge_thread_id,
          turnId: job.turn_id,
          item,
        }));
        const ans = selectFinalAnswerFromItems(wrapped, job.bridge_thread_id, job.turn_id, {
          allowPhaseUnknownFallback: true,
        });
        if (ans.ok) {
          const contentSha = sha256Hex(Buffer.from(ans.text, 'utf8'));
          const totalChars = [...ans.text].length;
          const payloadObj = {
            jobId,
            topicId: job.topic_id,
            threadId: job.bridge_thread_id,
            turnId: job.turn_id,
            text: ans.text,
            evidenceSource: ans.source,
          };
          const stored = saveEncryptedResult(jobId, payloadObj);
          if (topic && (!topic.last_completed_turn_id || topic.last_completed_turn_id !== job.turn_id)) {
            updateTopic(db, topic.topic_id, {
              bridge_thread_id: job.bridge_thread_id,
              last_completed_turn_id: job.turn_id,
              turn_count: (topic.turn_count || 0) + 1,
            });
          }
          const updated = updateJob(db, jobId, {
            state: 'completed',
            phase: 'done',
            code: job.rerouted_to ? CODES.MODEL_REROUTED : CODES.OK,
            error_message: null,
            evidence_source: ans.source,
            result_stored: stored.stored ? 1 : 0,
            result_sha256: contentSha,
            result_total_chars: totalChars,
            completed_at: job.completed_at || Date.now(),
          });
          const page = sliceByCodePoints(ans.text, cursor, pageChars);
          return {
            ...formatJobSummary(updated, topic),
            result: page,
            evidenceSource: ans.source,
            source: 'readonly_reconcile',
          };
        }
        if (ans.code === CODES.ANSWER_UNCERTAIN) {
          return {
            ...formatJobSummary(job, topic),
            code: CODES.ANSWER_UNCERTAIN,
            result: null,
          };
        }
      }
    } finally {
      await client.close().catch(() => {});
    }
  }

  return {
    ...formatJobSummary(job, topic),
    result: null,
  };
}

export async function cancelJob({ jobId, accountHash = null }) {
  const db = openStore();
  const job = getJob(db, jobId);
  if (!job) {
    throw new BridgeError(CODES.JOB_NOT_FOUND, '未找到指定任务');
  }
  if (accountHash && job.account_hash !== accountHash) {
    throw new BridgeError(CODES.ACCOUNT_MISMATCH, '当前账号与任务所属账号不一致');
  }

  if (!ACTIVE_JOB_STATES.has(job.state)) {
    const topic = job.topic_id ? getTopic(db, job.topic_id) : null;
    return formatJobSummary(job, topic);
  }

  if (job.state === 'queued' || job.state === 'preparing') {
    const updated = updateJob(db, jobId, {
      cancel_requested: 1,
      state: 'interrupted',
      phase: 'cancelled_before_submit',
      code: CODES.OK,
      completed_at: Date.now(),
    });
    return formatJobSummary(updated);
  }

  // 已进入 submitting/running：写取消标记，等待 worker 或短连发出 turn/interrupt
  updateJob(db, jobId, { cancel_requested: 1, state: 'cancelling', phase: 'interrupting' });

  const workerAlive = Boolean(job.worker_lease_until && job.worker_lease_until > Date.now());
  if (!workerAlive && job.bridge_thread_id && job.turn_id) {
    const rt = resolveRuntimeCandidate();
    const client = createConnectedClient(rt);
    try {
      await client.initialize();
      await client.call('turn/interrupt', {
        threadId: job.bridge_thread_id,
        turnId: job.turn_id,
      });
      const updated = updateJob(db, jobId, {
        state: 'interrupted',
        phase: 'done',
        code: CODES.OK,
        completed_at: Date.now(),
      });
      return formatJobSummary(updated);
    } finally {
      await client.close().catch(() => {});
    }
  }

  return formatJobSummary(getJob(db, jobId));
}
