// 单路与批量共用的正文观测状态机（零外部依赖，时钟由调用方注入便于确定性测试）。

export const DETAIL_REASONS = Object.freeze({
  SEND_UNKNOWN: 'send_unknown',
  WAITING_RESPONSE: 'waiting_response',
  EMPTY_RESPONSE_SHELL: 'empty_response_shell',
  DETECTOR_MISMATCH: 'detector_mismatch',
  PROBE_UNAVAILABLE: 'probe_unavailable',
  GENERATION_STALLED: 'generation_stalled',
  COPY_BUTTON_MISSING: 'copy_button_missing',
  COPY_UNVERIFIED: 'copy_unverified',
  TASK_MARKER_MISMATCH: 'task_marker_mismatch',
  CHAT_UNAVAILABLE: 'chat_unavailable',
  IDENTITY_CONFLICT: 'identity_conflict',
  RATE_LIMITED: 'rate_limited',
  AUTH_REQUIRED: 'auth_required',
  PAGE_ERROR: 'page_error',
});

export function resolveStageBudgets({
  totalTimeoutMs = 240000,
  firstTextTimeoutMs = 0,
  stallTimeoutMs = 0,
  legacyNoProgressMs = 0,
  firstTextSoftMs = 60000,
  stallSoftMs = 60000,
} = {}) {
  const total = Math.max(5000, Number(totalTimeoutMs) || 240000);
  const hasExplicitFirst = Number(firstTextTimeoutMs) > 0;
  const hasExplicitStall = Number(stallTimeoutMs) > 0;
  const hasLegacy = Number(legacyNoProgressMs) > 0;

  let firstMs = hasExplicitFirst
    ? Number(firstTextTimeoutMs)
    : (hasLegacy ? Number(legacyNoProgressMs) : 150000);
  let stallMs = hasExplicitStall
    ? Number(stallTimeoutMs)
    : (hasLegacy ? Number(legacyNoProgressMs) : 90000);

  firstMs = Math.min(total, Math.max(3000, Math.floor(firstMs)));
  stallMs = Math.min(total, Math.max(3000, Math.floor(stallMs)));

  const firstSoft = Math.min(Math.max(1000, Math.floor(firstTextSoftMs)), Math.max(1000, firstMs - 1000));
  const stallSoft = Math.min(Math.max(1000, Math.floor(stallSoftMs)), Math.max(1000, stallMs - 1000));

  return {
    total_timeout_ms: total,
    first_text_timeout_ms: firstMs,
    first_text_soft_ms: firstSoft,
    stall_timeout_ms: stallMs,
    stall_soft_ms: stallSoft,
  };
}

function normalizeUrlBase(rawUrl) {
  return String(rawUrl || '').split(/[?#]/)[0].replace(/\/+$/, '');
}

function isGeminiHomeUrl(rawUrl) {
  return /^https:\/\/gemini\.google\.com\/app\/?$/i.test(normalizeUrlBase(rawUrl));
}

function isChatUrl(rawUrl) {
  return /^https:\/\/gemini\.google\.com\/app\/[0-9a-f]{12,32}$/i.test(normalizeUrlBase(rawUrl));
}

export function createProgressState({
  nowMs = 0,
  initialStage = 'accepted',
  firstTextTimeoutMs = 150000,
  firstTextSoftMs = 60000,
  stallTimeoutMs = 90000,
  stallSoftMs = 60000,
  stablePollsRequired = 2,
  maxProbeFailures = 4,
  hashWindowSize = 8,
} = {}) {
  const start = Number.isFinite(Number(nowMs)) ? Number(nowMs) : 0;
  return {
    startedAtMs: start,
    firstTextMs: null,
    lastTextMs: null,
    lastEffectiveLen: null,
    lastBlockCount: 0,
    lastHash: '',
    seenHashes: [],
    hashWindowSize: Math.max(2, Number(hashWindowSize) || 8),
    readyStableCount: 0,
    stablePollsRequired: Math.max(1, Number(stablePollsRequired) || 2),
    consecutiveProbeErrors: 0,
    maxProbeFailures: Math.max(1, Number(maxProbeFailures) || 4),
    consecutiveMismatch: 0,
    responseShellSeen: false,
    lastConfirmedStage: String(initialStage || 'accepted'),
    firstSoftEmitted: false,
    stallSoftEmittedForLastText: null,
    softChecks: [],
    firstTextTimeoutMs: Math.max(1000, Number(firstTextTimeoutMs) || 150000),
    firstTextSoftMs: Math.max(500, Number(firstTextSoftMs) || 60000),
    stallTimeoutMs: Math.max(1000, Number(stallTimeoutMs) || 90000),
    stallSoftMs: Math.max(500, Number(stallSoftMs) || 60000),
  };
}

function recordHash(state, hash) {
  if (!hash) return;
  if (!state.seenHashes.includes(hash)) {
    state.seenHashes.push(hash);
    if (state.seenHashes.length > state.hashWindowSize) {
      state.seenHashes.shift();
    }
  }
}

export function stepProgressState(state, snapshot, {
  nowMs = state.startedAtMs,
  expectedUrl = '',
} = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : state.startedAtMs;
  const elapsed = Math.max(0, now - state.startedAtMs);
  let softCheck = null;

  const baseResult = (overrides) => ({
    action: 'continue',
    stage: state.lastConfirmedStage,
    last_confirmed_stage: state.lastConfirmedStage,
    reason: '',
    detail_reason: '',
    can_recover: true,
    forbid_redispatch: true,
    next_action: 'continue_polling',
    progressed: false,
    first_text_ms: state.firstTextMs,
    last_text_ms: state.lastTextMs,
    effective_text_len: state.lastEffectiveLen,
    response_shell: state.responseShellSeen,
    soft_check: softCheck,
    elapsed_ms: elapsed,
    ...overrides,
  });

  // 1) 探测异常与断连：不按空正文计入，连续超限才失败
  if (!snapshot || typeof snapshot !== 'object' || snapshot.probeError) {
    state.consecutiveProbeErrors += 1;
    state.readyStableCount = 0;
    if (state.consecutiveProbeErrors >= state.maxProbeFailures) {
      return baseResult({
        action: 'fail',
        stage: 'needs_review',
        reason: DETAIL_REASONS.PROBE_UNAVAILABLE,
        detail_reason: DETAIL_REASONS.PROBE_UNAVAILABLE,
        can_recover: true,
        forbid_redispatch: true,
        next_action: 'read_only_recover',
      });
    }
    return baseResult({
      detail_reason: DETAIL_REASONS.PROBE_UNAVAILABLE,
    });
  }
  state.consecutiveProbeErrors = 0;

  // 2) 明确页面异常/限流/登录墙
  if (snapshot.authBlocked) {
    return baseResult({
      action: 'fail',
      stage: 'needs_review',
      reason: DETAIL_REASONS.AUTH_REQUIRED,
      detail_reason: DETAIL_REASONS.AUTH_REQUIRED,
      can_recover: false,
      forbid_redispatch: true,
      next_action: 'manual_auth',
    });
  }
  if (snapshot.rateLimited) {
    return baseResult({
      action: 'fail',
      stage: 'needs_review',
      reason: DETAIL_REASONS.RATE_LIMITED,
      detail_reason: DETAIL_REASONS.RATE_LIMITED,
      can_recover: false,
      forbid_redispatch: true,
      next_action: 'pause_channel',
    });
  }
  if (snapshot.pageError) {
    return baseResult({
      action: 'fail',
      stage: 'needs_review',
      reason: DETAIL_REASONS.PAGE_ERROR,
      detail_reason: DETAIL_REASONS.PAGE_ERROR,
      can_recover: true,
      forbid_redispatch: true,
      next_action: 'manual_review',
    });
  }

  // 3) 已绑定 chat_url 时严查跳回首页或跨会话串单
  const expBase = normalizeUrlBase(expectedUrl);
  const curBase = normalizeUrlBase(snapshot.pageUrl);
  if (expBase && isChatUrl(expBase) && curBase && curBase !== expBase) {
    const detail = isGeminiHomeUrl(curBase)
      ? DETAIL_REASONS.CHAT_UNAVAILABLE
      : DETAIL_REASONS.IDENTITY_CONFLICT;
    return baseResult({
      action: 'fail',
      stage: 'needs_review',
      reason: 'chat_url_mismatch',
      detail_reason: detail,
      can_recover: false,
      forbid_redispatch: true,
      next_action: 'manual_review',
    });
  }

  // 4) 有效正文判定：缺失为 null，明确为空为 0，仅壳/标题绝不算有效正文
  const rawEff = snapshot.effectiveTextLen !== undefined ? snapshot.effectiveTextLen : snapshot.bodyLen;
  const effectiveLen = (typeof rawEff === 'number' && Number.isFinite(rawEff) && rawEff >= 0) ? Math.floor(rawEff) : null;
  const blockCount = (typeof snapshot.blockCount === 'number' && Number.isFinite(snapshot.blockCount) && snapshot.blockCount >= 0)
    ? Math.floor(snapshot.blockCount)
    : 0;
  const effectiveHash = typeof snapshot.effectiveTextHash === 'string' ? snapshot.effectiveTextHash : '';
  const responseShell = Boolean(snapshot.responseShell || Number(snapshot.responseCount) > 0);
  if (responseShell) state.responseShellSeen = true;

  const hasEffective = effectiveLen !== null && effectiveLen > 0;
  const altLen = Number(snapshot.altVisibleTextLen) || 0;
  const altBlocks = Number(snapshot.altBlockCount) || 0;
  const mismatchObserved = !hasEffective && (altLen >= 20 || altBlocks > 0);
  if (mismatchObserved) {
    state.consecutiveMismatch += 1;
  } else if (hasEffective) {
    state.consecutiveMismatch = 0;
  }

  if (effectiveLen !== null && state.lastEffectiveLen === null && effectiveLen === 0) {
    // 明确采到空壳时只记 0，绝不刷新 firstTextMs / lastTextMs 或切 generating
    state.lastEffectiveLen = 0;
  }

  let progressed = false;
  if (hasEffective) {
    if (state.firstTextMs === null) {
      state.firstTextMs = elapsed;
      state.lastTextMs = elapsed;
      state.lastEffectiveLen = effectiveLen;
      state.lastBlockCount = blockCount;
      state.lastHash = effectiveHash;
      recordHash(state, effectiveHash);
      state.lastConfirmedStage = 'generating';
      state.readyStableCount = 0;
      progressed = true;
    } else if (effectiveLen > (state.lastEffectiveLen ?? 0) || blockCount > state.lastBlockCount) {
      state.lastTextMs = elapsed;
      state.lastEffectiveLen = effectiveLen;
      state.lastBlockCount = Math.max(state.lastBlockCount, blockCount);
      if (effectiveHash) {
        state.lastHash = effectiveHash;
        recordHash(state, effectiveHash);
      }
      state.readyStableCount = 0;
      progressed = true;
    } else if (effectiveHash && effectiveHash !== state.lastHash) {
      // 等长改写：仅在近期哈希窗口未出现过时视为实质更新，防 A<->B 往返振荡无限续期
      if (!state.seenHashes.includes(effectiveHash)) {
        state.lastTextMs = elapsed;
        state.lastEffectiveLen = effectiveLen;
        state.lastHash = effectiveHash;
        recordHash(state, effectiveHash);
        state.readyStableCount = 0;
        progressed = true;
      } else {
        state.lastHash = effectiveHash;
      }
    }
  }

  // 5) 候选取回判定：必须有有效正文、非 Stop、且有回复级复制按钮或干净尾标记，连续稳定 N 次
  const stopVisible = Boolean(snapshot.stopVisible);
  const copyBtnCount = Number(snapshot.copyBtnCount) || 0;
  const hasEndMarker = Boolean(snapshot.hasEndMarker);
  const readySignal = hasEffective && !stopVisible && (copyBtnCount > 0 || hasEndMarker);
  if (readySignal && !progressed) {
    state.readyStableCount += 1;
    if (state.readyStableCount >= state.stablePollsRequired) {
      return baseResult({
        action: 'candidate_ready',
        stage: 'generating',
        reason: 'candidate_ready',
        detail_reason: '',
        next_action: 'extract_candidate',
        effective_text_len: state.lastEffectiveLen,
      });
    }
    return baseResult({
      effective_text_len: state.lastEffectiveLen,
    });
  }
  if (readySignal && progressed) {
    // 刚出现有效正文且已完成（一次性完成、无 Stop），从第 1 次稳定计数起步
    state.readyStableCount = 1;
    if (state.stablePollsRequired <= 1) {
      return baseResult({
        action: 'candidate_ready',
        stage: 'generating',
        reason: 'candidate_ready',
        detail_reason: '',
        next_action: 'extract_candidate',
        progressed: true,
        effective_text_len: state.lastEffectiveLen,
      });
    }
    return baseResult({
      progressed: true,
      effective_text_len: state.lastEffectiveLen,
    });
  }
  if (!readySignal) {
    state.readyStableCount = 0;
  }

  // 6) 双阶段软/硬超时预算（首字等待 vs 正文后停滞）
  if (state.firstTextMs === null) {
    if (!state.firstSoftEmitted && elapsed >= state.firstTextSoftMs) {
      state.firstSoftEmitted = true;
      softCheck = state.consecutiveMismatch >= 1
        ? DETAIL_REASONS.DETECTOR_MISMATCH
        : (state.responseShellSeen ? DETAIL_REASONS.EMPTY_RESPONSE_SHELL : DETAIL_REASONS.WAITING_RESPONSE);
      state.softChecks.push({ phase: 'first_text', at_ms: elapsed, detail_reason: softCheck });
    }
    if (elapsed >= state.firstTextTimeoutMs) {
      const detail = state.consecutiveMismatch >= 2
        ? DETAIL_REASONS.DETECTOR_MISMATCH
        : (state.responseShellSeen ? DETAIL_REASONS.EMPTY_RESPONSE_SHELL : DETAIL_REASONS.WAITING_RESPONSE);
      return baseResult({
        action: 'fail',
        stage: 'needs_review',
        reason: 'no_progress_timeout',
        detail_reason: detail,
        can_recover: true,
        forbid_redispatch: true,
        next_action: detail === DETAIL_REASONS.DETECTOR_MISMATCH ? 'manual_review' : 'read_only_recover',
      });
    }
  } else {
    const sinceLastText = Math.max(0, elapsed - state.lastTextMs);
    if (state.stallSoftEmittedForLastText !== state.lastTextMs && sinceLastText >= state.stallSoftMs) {
      state.stallSoftEmittedForLastText = state.lastTextMs;
      softCheck = (!stopVisible && copyBtnCount === 0)
        ? DETAIL_REASONS.COPY_BUTTON_MISSING
        : DETAIL_REASONS.GENERATION_STALLED;
      state.softChecks.push({ phase: 'stall', at_ms: elapsed, detail_reason: softCheck });
    }
    if (sinceLastText >= state.stallTimeoutMs) {
      const detail = (!stopVisible && copyBtnCount === 0)
        ? DETAIL_REASONS.COPY_BUTTON_MISSING
        : DETAIL_REASONS.GENERATION_STALLED;
      const legacyReason = detail === DETAIL_REASONS.COPY_BUTTON_MISSING
        ? DETAIL_REASONS.COPY_BUTTON_MISSING
        : 'no_progress_timeout';
      return baseResult({
        action: 'fail',
        stage: 'needs_review',
        reason: legacyReason,
        detail_reason: detail,
        can_recover: true,
        forbid_redispatch: true,
        next_action: 'read_only_recover',
      });
    }
  }

  const idleDetail = state.firstTextMs === null
    ? (state.consecutiveMismatch >= 1
        ? DETAIL_REASONS.DETECTOR_MISMATCH
        : (state.responseShellSeen ? DETAIL_REASONS.EMPTY_RESPONSE_SHELL : DETAIL_REASONS.WAITING_RESPONSE))
    : '';
  return baseResult({
    progressed,
    detail_reason: idleDetail,
    effective_text_len: state.lastEffectiveLen,
  });
}
