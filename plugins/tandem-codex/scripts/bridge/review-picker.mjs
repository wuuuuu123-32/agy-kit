import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULTS, HISTORY_SOURCE_KINDS, resolveBridgePaths } from './constants.mjs';
import { BridgeError, CODES, shortId } from './errors.mjs';
import { randomToken } from './crypto.mjs';
import { cwdShortName, sanitizeTitle } from './routing.mjs';
import {
  getPickerSnapshot,
  listBridgeOwnedThreadIds,
  savePickerSnapshot,
} from './store.mjs';

const BRIDGE_PREFIX_RE = /^(?:\[AGY(?:·[^\]]+)?\]|AGY\s+(?:测试|复验|盲审|独立)｜)/i;
const SUBAGENT_SOURCE_RE = /^subAgent/i;
const DEFAULT_MAX_SCAN_PAGES = 100;

function isInsideScratchDir(cwd, scratchDir) {
  if (!cwd || !scratchDir) return false;
  const norm = (p) => path.resolve(String(p)).replace(/^\\\\\?\\/, '').toLowerCase().replace(/[\\/]+$/, '');
  const a = norm(cwd);
  const b = norm(scratchDir);
  return a === b || a.startsWith(b + path.sep);
}

export function normalizeMatchTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function cleanPersonalThreadTitle(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return [...cleaned].slice(0, 60).join('');
}

export function isBridgeOwnedThread(thread, bridgeIds, scratchDir) {
  if (!thread || !thread.id) return true;
  if (bridgeIds && bridgeIds.has(thread.id)) return true;
  const name = String(thread.name || thread.title || '').trim();
  if (BRIDGE_PREFIX_RE.test(name)) return true;
  if (thread.cwd && isInsideScratchDir(thread.cwd, scratchDir)) return true;
  return false;
}

export function isEligiblePersonalThread(thread, bridgeIds, scratchDir) {
  if (isBridgeOwnedThread(thread, bridgeIds, scratchDir)) return false;
  if (thread.archived || thread.ephemeral) return false;
  if (thread.source && SUBAGENT_SOURCE_RE.test(String(thread.source))) return false;
  if (thread.modelProvider && thread.modelProvider !== 'openai') return false;
  return true;
}

export function formatRelativeTime(tsSecOrMs, nowMs = Date.now()) {
  const raw = Number(tsSecOrMs || 0);
  if (!raw || Number.isNaN(raw)) return '时间未知';
  const ms = raw > 1e12 ? raw : raw * 1000;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const d = new Date(ms);
  const n = new Date(nowMs);
  const pad = (x) => String(x).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const isSameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  if (isSameDay) return `今天 ${hm}`;
  const y = new Date(nowMs - 86400000);
  const isYesterday = d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate();
  if (isYesterday) return `昨天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function getRecencyMs(thread) {
  const raw = Number(thread?.recencyAt || thread?.updatedAt || thread?.createdAt || 0);
  if (!raw || Number.isNaN(raw)) return 0;
  return raw > 1e12 ? raw : raw * 1000;
}

function rawThreadTitle(thread) {
  if (!thread) return '';
  if (typeof thread.name === 'string' && thread.name.trim()) return thread.name;
  if (typeof thread.title === 'string' && thread.title.trim()) return thread.title;
  return '';
}

/**
 * 完整扫描当前账号下符合条件的个人 Codex 对话。
 * 区分查询失败（抛 QUERY_FAILED）与零命中；跟踪 searchComplete，绝不把截断首页误判为唯一命中。
 */
export async function scanPersonalThreadsComplete({
  client,
  db,
  searchTerm = '',
  maxPages = DEFAULT_MAX_SCAN_PAGES,
}) {
  const collected = [];
  let cursor = null;
  let searchComplete = true;
  let useSearchTerm = Boolean(searchTerm && String(searchTerm).trim());

  const runLoop = async (withSearchTerm) => {
    collected.length = 0;
    cursor = null;
    searchComplete = true;
    for (let i = 0; i < maxPages; i += 1) {
      const params = {
        currentAccountOnly: true,
        archived: false,
        sourceKinds: [...HISTORY_SOURCE_KINDS],
        sortKey: 'recency_at',
        sortDirection: 'desc',
        limit: 100,
      };
      if (withSearchTerm) params.searchTerm = String(searchTerm).trim();
      if (cursor) params.cursor = cursor;
      const resp = await client.call('thread/list', params);
      const rows = Array.isArray(resp?.data) ? resp.data : [];
      for (const r of rows) collected.push(r);
      if (!resp?.nextCursor) {
        cursor = null;
        break;
      }
      if (resp.nextCursor === cursor) {
        searchComplete = false;
        break;
      }
      cursor = resp.nextCursor;
      if (i === maxPages - 1) {
        searchComplete = false;
      }
    }
  };

  try {
    await runLoop(useSearchTerm);
  } catch (err) {
    if (useSearchTerm) {
      // 某些服务端/旧 mock 可能不接受 searchTerm，降级做完整无过滤扫描；仍失败则报 QUERY_FAILED
      try {
        await runLoop(false);
        useSearchTerm = false;
      } catch (err2) {
        throw new BridgeError(
          CODES.QUERY_FAILED,
          `未能查询 Codex 对话列表，请稍后重试（${err2?.message || 'query_error'}）`
        );
      }
    } else {
      throw new BridgeError(
        CODES.QUERY_FAILED,
        `未能查询 Codex 对话列表，请稍后重试（${err?.message || 'query_error'}）`
      );
    }
  }

  const byId = new Map();
  for (const t of collected) {
    if (!t || !t.id) continue;
    const prev = byId.get(t.id);
    if (!prev || getRecencyMs(t) > getRecencyMs(prev)) {
      byId.set(t.id, t);
    }
  }

  const bridgeIds = db ? listBridgeOwnedThreadIds(db) : new Set();
  const { scratchCwd } = resolveBridgePaths();
  const threads = [...byId.values()]
    .filter((t) => isEligiblePersonalThread(t, bridgeIds, scratchCwd))
    .sort((a, b) => {
      const dt = getRecencyMs(b) - getRecencyMs(a);
      if (dt !== 0) return dt;
      return String(a.id).localeCompare(String(b.id));
    });

  return { threads, searchComplete, usedSearchTerm: useSearchTerm };
}

function buildSnapshotItems(slice, nowMs = Date.now(), { forceShortTail = false } = {}) {
  const titleCounts = new Map();
  for (const t of slice) {
    const norm = normalizeMatchTitle(rawThreadTitle(t) || sanitizeTitle(rawThreadTitle(t)));
    titleCounts.set(norm, (titleCounts.get(norm) || 0) + 1);
  }
  const rawShorts = slice.map((t) => shortId(t.id, 8));
  const shortCounts = new Map();
  for (const s of rawShorts) shortCounts.set(s, (shortCounts.get(s) || 0) + 1);
  return slice.map((t, idx) => {
    const rawTitle = rawThreadTitle(t);
    const titleSanitized = sanitizeTitle(rawTitle);
    const norm = normalizeMatchTitle(rawTitle || titleSanitized);
    const cwdShort = cwdShortName(t.cwd);
    const recencyMs = getRecencyMs(t);
    const needsShortTail = forceShortTail || (titleCounts.get(norm) || 0) > 1;
    let threadShort = rawShorts[idx];
    if ((shortCounts.get(threadShort) || 0) > 1 && typeof t.id === 'string') {
      threadShort = t.id.length > 6 ? t.id.slice(-6) : t.id;
    }
    return {
      index: idx + 1,
      ref: randomToken('rc', 5),
      threadId: t.id,
      threadShort,
      titleSanitized,
      cwdShort,
      cwdRaw: typeof t.cwd === 'string' ? t.cwd.replace(/^\\\\\?\\/, '') : null,
      recencyMs,
      timeLabel: formatRelativeTime(recencyMs, nowMs),
      sourceKind: t.source || 'vscode',
      needsShortTail,
    };
  });
}

function formatTaskNoun(pendingReview) {
  const kind = pendingReview?.taskKind || null;
  if (kind === 'plan') return '方案/安排请求';
  if (kind === 'verify') return '复验';
  if (kind === 'review') return '审核';
  if (pendingReview?.goal) return '请求';
  return null;
}

export function buildPickerPromptText({
  purpose = 'bind',
  header = null,
  snapshotItems = [],
  hasPrev = false,
  hasNext = false,
  query = '',
  pendingReview = null,
}) {
  const newOpt = DEFAULTS.pickerNewOptionNumber;
  const taskNoun = formatTaskNoun(pendingReview);
  const lines = [];
  if (header) {
    lines.push(header);
  } else if (purpose === 'rebind') {
    lines.push('要换绑到哪条 Codex 对话？选定前保留原绑定。');
  } else if (taskNoun) {
    lines.push(`这个 AGY 对话还没有绑定 Codex。你想把这次${taskNoun}交给哪个对话？`);
  } else {
    lines.push('这个 AGY 对话还没有绑定 Codex。你想绑定哪个对话？');
  }

  for (const item of snapshotItems) {
    const tail = item.needsShortTail ? ` · #${item.threadShort}` : '';
    lines.push(`${item.index}  ${item.titleSanitized} · ${item.cwdShort}${tail} · ${item.timeLabel}`);
  }
  if (snapshotItems.length === 0 && query) {
    lines.push(`（未找到标题包含「${query}」的个人 Codex 对话）`);
  } else if (snapshotItems.length === 0) {
    lines.push('（当前没有可选的个人 Codex 对话）');
  }
  lines.push(`${newOpt}  新开 Codex 对话并绑定`);

  const navHints = [];
  if (hasPrev) navHints.push('“上一页”');
  if (hasNext) navHints.push('“下一页”');
  navHints.push('“按名称找 XXX”', '“刷新”', '“取消”');
  lines.push(`回复编号即可（${newOpt} 固定代表新建），也可以说${navHints.join('、')}。`);
  return lines.join('\n');
}

function finalizePickerResponse({
  db,
  menuVersion,
  accountHash,
  hostId,
  agySessionKey,
  workspaceKey,
  topicKey,
  purpose,
  query,
  page,
  pageSize,
  snapshotItems,
  hasNext,
  hasPrev,
  totalCount,
  pendingReview,
  header = null,
}) {
  const snap = db ? savePickerSnapshot(db, {
    menuVersion,
    accountHash,
    hostId,
    agySessionKey,
    workspaceKey,
    topicKey,
    purpose,
    query,
    page,
    pageSize,
    items: snapshotItems,
    hasNext,
    hasPrev,
    totalCount,
    pendingReview,
  }) : null;

  return {
    pickerId: snap?.picker_id || null,
    menuVersion: snap?.menu_version || menuVersion,
    page,
    pageSize,
    totalCount,
    hasNext,
    hasPrev,
    hasNewOption: true,
    newOptionNumber: DEFAULTS.pickerNewOptionNumber,
    hasPendingTask: Boolean(pendingReview),
    purpose,
    query,
    expiresAt: snap ? new Date(snap.expires_at).toISOString() : null,
    promptText: buildPickerPromptText({
      purpose,
      header,
      snapshotItems,
      hasPrev,
      hasNext,
      query,
      pendingReview,
    }),
    items: snapshotItems.map((it) => ({
      index: it.index,
      ref: it.ref,
      threadShort: it.threadShort,
      title: it.titleSanitized,
      cwdShort: it.cwdShort,
      timeLabel: it.timeLabel,
      source: it.sourceKind,
    })),
  };
}

/**
 * 独立 recent 选择模式：按线程元数据分页列出个人 Codex 对话，
 * 不逐条调用 thread/read 拉正文，不强求 completed anchor；固定保留 4 为新开选项。
 */
export async function listRecentPersonalThreads({
  client,
  db,
  accountHash,
  hostId,
  agySessionKey,
  workspaceKey,
  topicKey = 'default',
  query = '',
  page = 1,
  pageSize = DEFAULTS.pickerPageSize,
  purpose = 'bind',
  menuVersion = 1,
  pendingReview = null,
  header = null,
  titleOnly = false,
}) {
  const { threads } = await scanPersonalThreadsComplete({ client, db });
  const qRaw = typeof query === 'string' ? query.trim() : '';
  const qNorm = normalizeMatchTitle(qRaw);
  const qLower = qRaw.toLowerCase();

  const filtered = threads.filter((t) => {
    if (!qRaw) return true;
    const normTitle = normalizeMatchTitle(rawThreadTitle(t));
    if (normTitle.includes(qNorm)) return true;
    if (!titleOnly) {
      const wsShort = cwdShortName(t.cwd).toLowerCase();
      return wsShort.includes(qLower);
    }
    return false;
  });

  const safePageSize = Math.max(1, Math.min(DEFAULTS.pickerPageSize, Number(pageSize) || DEFAULTS.pickerPageSize));
  const totalCount = filtered.length;
  const maxPage = Math.max(1, Math.ceil(totalCount / safePageSize));
  const safePage = Math.max(1, Math.min(Number(page) || 1, maxPage));
  const start = (safePage - 1) * safePageSize;
  const slice = filtered.slice(start, start + safePageSize);
  const snapshotItems = buildSnapshotItems(slice, Date.now());
  const hasNext = start + safePageSize < totalCount;
  const hasPrev = safePage > 1;

  return finalizePickerResponse({
    db,
    menuVersion,
    accountHash,
    hostId,
    agySessionKey,
    workspaceKey,
    topicKey,
    purpose,
    query: qRaw,
    page: safePage,
    pageSize: safePageSize,
    snapshotItems,
    hasNext,
    hasPrev,
    totalCount,
    pendingReview,
    header,
  });
}

/**
 * 按完整原始标题精确查找并判定唯一性（任务书 §3）。
 * - 绝不用截断/脱敏显示名做匹配；
 * - 绝不把目录名或相似度当成标题精确命中；
 * - 仅当 searchComplete === true 且唯一精确命中时返回 unique_exact；
 * - 部分命中即使只有 1 条也不自动绑定；
 * - 零命中返回 not_found 并给出近期候选与新建选项，绝不自动新建；
 * - 查询失败抛 QUERY_FAILED，不当成零命中。
 */
export async function matchPersonalThreadByTitle({
  client,
  db,
  queryTitle,
  accountHash,
  hostId,
  agySessionKey,
  workspaceKey,
  topicKey = 'default',
  purpose = 'bind',
  menuVersion = 1,
  page = 1,
  pageSize = DEFAULTS.pickerPageSize,
  pendingReview = null,
  maxPages = DEFAULT_MAX_SCAN_PAGES,
}) {
  const rawQuery = typeof queryTitle === 'string' ? queryTitle.trim() : '';
  const normQuery = normalizeMatchTitle(rawQuery);
  if (!normQuery) {
    throw new BridgeError(CODES.INVALID_INPUT, '请提供要绑定的 Codex 对话标题');
  }

  // 先尝试服务端 searchTerm；若含有非 ASCII/全角/多空格或首次命中 0 条，补做完整无过滤扫描，防止漏掉规范化等价标题
  let scan = await scanPersonalThreadsComplete({ client, db, searchTerm: rawQuery, maxPages });
  let exactMatches = scan.threads.filter((t) => normalizeMatchTitle(rawThreadTitle(t)) === normQuery);
  let partialMatches = scan.threads.filter((t) => {
    const nt = normalizeMatchTitle(rawThreadTitle(t));
    return nt !== normQuery && nt.includes(normQuery);
  });

  if (scan.usedSearchTerm && exactMatches.length === 0) {
    const fullScan = await scanPersonalThreadsComplete({ client, db, searchTerm: '', maxPages });
    scan = fullScan;
    exactMatches = fullScan.threads.filter((t) => normalizeMatchTitle(rawThreadTitle(t)) === normQuery);
    partialMatches = fullScan.threads.filter((t) => {
      const nt = normalizeMatchTitle(rawThreadTitle(t));
      return nt !== normQuery && nt.includes(normQuery);
    });
  }

  if (exactMatches.length === 1 && scan.searchComplete) {
    const t = exactMatches[0];
    return {
      status: 'unique_exact',
      searchComplete: true,
      match: {
        threadId: t.id,
        threadShort: shortId(t.id, 8),
        rawTitle: rawThreadTitle(t),
        titleSanitized: sanitizeTitle(rawThreadTitle(t)),
        cwdRaw: typeof t.cwd === 'string' ? t.cwd.replace(/^\\\\\?\\/, '') : null,
        cwdShort: cwdShortName(t.cwd),
        recencyMs: getRecencyMs(t),
        sourceKind: t.source || 'vscode',
      },
    };
  }

  const safePageSize = Math.max(1, Math.min(DEFAULTS.pickerPageSize, Number(pageSize) || DEFAULTS.pickerPageSize));

  if (exactMatches.length > 1 || (exactMatches.length === 1 && !scan.searchComplete)) {
    const totalCount = exactMatches.length;
    const maxPage = Math.max(1, Math.ceil(totalCount / safePageSize));
    const safePage = Math.max(1, Math.min(Number(page) || 1, maxPage));
    const start = (safePage - 1) * safePageSize;
    const slice = exactMatches.slice(start, start + safePageSize);
    const snapshotItems = buildSnapshotItems(slice, Date.now(), { forceShortTail: true });
    const header = exactMatches.length > 1
      ? `找到 ${exactMatches.length} 个同名 Codex 对话「${rawQuery}」，请按项目名、时间或短尾号选一个：`
      : `搜索范围尚未扫描完整，无法确认「${rawQuery}」是否唯一同名，请先确认：`;
    const menu = finalizePickerResponse({
      db,
      menuVersion,
      accountHash,
      hostId,
      agySessionKey,
      workspaceKey,
      topicKey,
      purpose,
      query: rawQuery,
      page: safePage,
      pageSize: safePageSize,
      snapshotItems,
      hasNext: start + safePageSize < totalCount,
      hasPrev: safePage > 1,
      totalCount,
      pendingReview,
      header,
    });
    return {
      status: exactMatches.length > 1 ? 'ambiguous_exact' : 'search_incomplete',
      searchComplete: scan.searchComplete,
      code: exactMatches.length > 1 ? CODES.TITLE_AMBIGUOUS : CODES.SEARCH_INCOMPLETE,
      menu,
    };
  }

  if (partialMatches.length > 0) {
    const totalCount = partialMatches.length;
    const maxPage = Math.max(1, Math.ceil(totalCount / safePageSize));
    const safePage = Math.max(1, Math.min(Number(page) || 1, maxPage));
    const start = (safePage - 1) * safePageSize;
    const slice = partialMatches.slice(start, start + safePageSize);
    const snapshotItems = buildSnapshotItems(slice, Date.now());
    const header = `未找到完全叫「${rawQuery}」的对话，仅找到标题部分匹配的候选，请确认是否选其中一个：`;
    const menu = finalizePickerResponse({
      db,
      menuVersion,
      accountHash,
      hostId,
      agySessionKey,
      workspaceKey,
      topicKey,
      purpose,
      query: rawQuery,
      page: safePage,
      pageSize: safePageSize,
      snapshotItems,
      hasNext: start + safePageSize < totalCount,
      hasPrev: safePage > 1,
      totalCount,
      pendingReview,
      header,
    });
    return {
      status: 'partial_only',
      searchComplete: scan.searchComplete,
      code: CODES.TITLE_AMBIGUOUS,
      menu,
    };
  }

  // 零命中：明确告知未找到，附近期候选 + 固定 4 新建，绝不自动新建
  const recentSlice = scan.threads.slice(0, safePageSize);
  const snapshotItems = buildSnapshotItems(recentSlice, Date.now());
  const header = `未找到名为「${rawQuery}」的个人 Codex 对话（未自动新建）。你可以选近期对话、换关键词重搜，或回复 ${DEFAULTS.pickerNewOptionNumber} 新开：`;
  const menu = finalizePickerResponse({
    db,
    menuVersion,
    accountHash,
    hostId,
    agySessionKey,
    workspaceKey,
    topicKey,
    purpose,
    query: rawQuery,
    page: 1,
    pageSize: safePageSize,
    snapshotItems,
    hasNext: scan.threads.length > safePageSize,
    hasPrev: false,
    totalCount: scan.threads.length,
    pendingReview,
    header,
  });
  return {
    status: 'not_found',
    searchComplete: scan.searchComplete,
    code: CODES.TITLE_NOT_FOUND,
    menu,
  };
}

/**
 * 从不可变快照中按数字（1..N 或固定 4=新建）或 ref 单次消费选定目标，绝不重排或串线。
 */
export function selectFromPickerSnapshot({
  db,
  pickerId,
  menuVersion = null,
  choice = null,
  ref = null,
  accountHash,
  hostId,
  agySessionKey,
  topicKey = 'default',
  nowMs = Date.now(),
}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const snap = getPickerSnapshot(db, pickerId);
    if (!snap) {
      throw new BridgeError(CODES.PICKER_EXPIRED, '选择菜单已不存在，请重新列出最近对话');
    }
    if (snap.account_hash !== accountHash || snap.host_id !== hostId) {
      throw new BridgeError(CODES.ACCOUNT_MISMATCH, '菜单所属账号或宿主不匹配，已拒绝选择');
    }
    if (snap.agy_session_key !== agySessionKey || snap.topic_key !== (topicKey || 'default')) {
      throw new BridgeError(CODES.PICKER_INVALID_CHOICE, '该选择菜单不属于当前会话或议题，已拒绝跨会话消费');
    }
    if (menuVersion !== null && menuVersion !== undefined && Number(menuVersion) !== Number(snap.menu_version)) {
      throw new BridgeError(CODES.PICKER_EXPIRED, '菜单版本已过期，请按当前显示重新选择', {
        hasPendingTask: Boolean(snap.pending_review_json),
      });
    }
    if (snap.cancelled) {
      throw new BridgeError(CODES.PICKER_EXPIRED, '该选择菜单已取消或已被新页替换，原绑定保持不变');
    }
    if (snap.consumed) {
      throw new BridgeError(CODES.PICKER_EXPIRED, '该选择菜单已被使用，请勿重复回复数字');
    }
    if (snap.expires_at < nowMs) {
      throw new BridgeError(CODES.PICKER_EXPIRED, '该选择菜单已过期，请刷新后重新选择（待发请求未发送）', {
        hasPendingTask: Boolean(snap.pending_review_json),
      });
    }

    let items = [];
    try { items = JSON.parse(snap.items_json || '[]'); } catch { items = []; }

    let pendingReview = null;
    if (snap.pending_review_json) {
      try { pendingReview = JSON.parse(snap.pending_review_json); } catch {}
    }

    const newOpt = DEFAULTS.pickerNewOptionNumber;
    const numericChoice = (choice !== null && choice !== undefined) ? Number(choice) : null;
    if (!ref && numericChoice === newOpt) {
      db.prepare('UPDATE review_picker_snapshots SET consumed = 1 WHERE picker_id = ?').run(pickerId);
      db.exec('COMMIT');
      return {
        action: 'create_new',
        picked: null,
        purpose: snap.purpose,
        pendingReview,
      };
    }

    let picked = null;
    if (ref) {
      picked = items.find((it) => it && it.ref === ref) || null;
    } else if (numericChoice !== null) {
      if (Number.isInteger(numericChoice) && numericChoice >= 1 && numericChoice <= items.length) {
        picked = items[numericChoice - 1];
      }
    }
    if (!picked) {
      const hint = items.length > 0
        ? `无效选项，请回复 1–${items.length}，或 ${newOpt}（新开 Codex 对话并绑定）`
        : `无效选项，当前无现有候选，可回复 ${newOpt}（新开 Codex 对话并绑定）或重新搜索`;
      throw new BridgeError(CODES.PICKER_INVALID_CHOICE, hint);
    }

    db.prepare('UPDATE review_picker_snapshots SET consumed = 1 WHERE picker_id = ?').run(pickerId);
    db.exec('COMMIT');

    return {
      action: 'select_existing',
      picked,
      purpose: snap.purpose,
      pendingReview,
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function cancelPickerSnapshot({
  db,
  pickerId,
  accountHash,
  hostId,
  agySessionKey,
  topicKey = 'default',
}) {
  const snap = getPickerSnapshot(db, pickerId);
  if (!snap) {
    return { cancelled: false, reason: 'not_found' };
  }
  if (
    snap.account_hash !== accountHash ||
    snap.host_id !== hostId ||
    snap.agy_session_key !== agySessionKey ||
    snap.topic_key !== (topicKey || 'default')
  ) {
    throw new BridgeError(CODES.PICKER_INVALID_CHOICE, '不能取消其他会话或账号的选择菜单');
  }
  db.prepare('UPDATE review_picker_snapshots SET cancelled = 1 WHERE picker_id = ?').run(pickerId);
  return { cancelled: true, pickerId };
}

/**
 * 只读核验个人原线程元数据（不抢锁、不读取正文、不改动原线程）。
 */
export async function verifyPersonalTargetThread(client, targetThreadId) {
  if (!targetThreadId || typeof targetThreadId !== 'string') {
    throw new BridgeError(CODES.INVALID_INPUT, 'targetThreadId 不能为空');
  }
  let resp;
  try {
    resp = await client.call('thread/read', { threadId: targetThreadId.trim(), includeTurns: false });
  } catch {
    throw new BridgeError(CODES.TARGET_UNAVAILABLE, '无法只读读取目标 Codex 对话，请确认对话存在且账号一致');
  }
  const th = resp?.thread;
  if (!th || !th.id) {
    throw new BridgeError(CODES.TARGET_UNAVAILABLE, '目标 Codex 对话不存在或不可访问');
  }
  if (th.archived) {
    throw new BridgeError(CODES.TARGET_UNAVAILABLE, '目标 Codex 对话已归档，请勿自动恢复或改建新对话');
  }
  if (th.ephemeral) {
    throw new BridgeError(CODES.TARGET_UNAVAILABLE, '目标为临时对话，不支持持久回审绑定');
  }
  if (th.modelProvider && th.modelProvider !== 'openai') {
    throw new BridgeError(CODES.PROVIDER_MISMATCH, `目标对话 provider 为 ${th.modelProvider}，仅支持官方 openai 通道`);
  }
  const cleanCwd = typeof th.cwd === 'string' ? th.cwd.replace(/^\\\\\?\\/, '') : null;
  return {
    threadId: th.id,
    threadShort: shortId(th.id, 8),
    rawTitle: rawThreadTitle(th),
    titleSanitized: sanitizeTitle(rawThreadTitle(th)),
    cwdRaw: cleanCwd,
    cwdShort: cwdShortName(cleanCwd || ''),
    sourceKind: th.source || 'vscode',
    statusType: th.status?.type || 'unknown',
    model: th.model || null,
    reasoningEffort: th.reasoningEffort || null,
  };
}

/**
 * 检查新建个人线程在 thread/list 中是否可见且可再次按名称搜索到（不修改数据库）。
 */
export async function checkPersonalThreadDiscoverable(client, threadId, title = '') {
  try {
    const params = {
      currentAccountOnly: true,
      archived: false,
      sourceKinds: [...HISTORY_SOURCE_KINDS],
      includedThreadIds: [threadId],
      limit: 5,
    };
    const resp = await client.call('thread/list', params);
    const rows = Array.isArray(resp?.data) ? resp.data : [];
    const hit = rows.find((t) => t && t.id === threadId);
    if (hit) return { discoverable: true, listedTitle: rawThreadTitle(hit) || title };
  } catch {
    // 某些旧 mock 不支持 includedThreadIds，退回常规列表核查
  }
  try {
    const scan = await scanPersonalThreadsComplete({ client, db: null, searchTerm: title || '' });
    const hit = scan.threads.find((t) => t && t.id === threadId);
    return { discoverable: Boolean(hit), listedTitle: hit ? rawThreadTitle(hit) : '' };
  } catch {
    return { discoverable: false, listedTitle: '' };
  }
}

// 仅允许把刚创建的线程 ID 交给 Windows 注册的 Codex 协议。正文和标题均不进入命令行。
export async function openNewDesktopThread(threadId) {
  if (process.platform !== 'win32' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId)) {
    throw new BridgeError(CODES.TARGET_UNAVAILABLE, '当前平台或新对话标识不支持桌面接手');
  }
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await promisify(execFile)(shell, [
    '-NoProfile', '-NonInteractive', '-Command',
    `Start-Process -FilePath 'codex://threads/${threadId}' -ErrorAction Stop`,
  ], { windowsHide: true, timeout: 10000 });
}

/**
 * 显式创建独立个人 Codex 桌面对话（不 fork、不继承历史、不用 [AGY] 前缀、不用 scratchCwd、不设只读锁死策略）。
 * 若提供 initialPromptText，则仅发送真实任务作为唯一首条消息（不发占位消息）；
 * 桌面接手时不传首条消息，先关闭创建进程，再通过独立连接排队。
 */
export async function createAndVerifyPersonalThread({
  client,
  workspaceRealPath,
  title,
  initialPromptText = null,
  requestId = null,
  existingThreadId = null,
}) {
  const cleanTitle = cleanPersonalThreadTitle(title);
  if (cleanTitle && BRIDGE_PREFIX_RE.test(cleanTitle)) {
    throw new BridgeError(CODES.INVALID_INPUT, '新开个人 Codex 对话标题不能使用桥接专用前缀（如 [AGY]）');
  }

  let threadId = existingThreadId || null;
  let createdNow = false;
  if (!threadId) {
    const startResp = await client.call('thread/start', {
      cwd: workspaceRealPath,
      ephemeral: false,
      modelProvider: 'openai',
    });
    threadId = startResp?.thread?.id || null;
    if (!threadId) {
      throw new BridgeError(CODES.CREATE_UNCERTAIN, 'Codex 未返回新对话 ID，已停止并禁止重复新建');
    }
    createdNow = true;
  }

  let named = false;
  if (cleanTitle) {
    try {
      await client.call('thread/name/set', { threadId, name: cleanTitle });
      named = true;
    } catch {
      named = false;
    }
  }

  let turnId = null;
  let initialTurnStarted = false;
  if (initialPromptText && requestId) {
    const turnResp = await client.call('turn/start', {
      threadId,
      clientUserMessageId: requestId,
      input: [{ type: 'text', text: initialPromptText }],
    });
    turnId = turnResp?.turn?.id || null;
    initialTurnStarted = true;
    // 若宿主要求首轮后才能命名，补试一次命名
    if (cleanTitle && !named) {
      try {
        await client.call('thread/name/set', { threadId, name: cleanTitle });
        named = true;
      } catch {}
    }
  }

  let readable = false;
  let verifiedMeta = null;
  try {
    verifiedMeta = await verifyPersonalTargetThread(client, threadId);
    readable = true;
  } catch {
    readable = false;
  }

  const disc = await checkPersonalThreadDiscoverable(client, threadId, cleanTitle);
  return {
    threadId,
    threadShort: shortId(threadId, 8),
    title: cleanTitle || verifiedMeta?.titleSanitized || '新对话',
    named,
    createdNow,
    turnId,
    initialTurnStarted,
    readable,
    discoverable: disc.discoverable,
    cwdRaw: verifiedMeta?.cwdRaw || workspaceRealPath,
    cwdShort: verifiedMeta?.cwdShort || cwdShortName(workspaceRealPath),
  };
}
