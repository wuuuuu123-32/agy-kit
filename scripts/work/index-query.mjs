// 任务全范围聚合索引、分页视图、序号重验与统一身份检查（只读、零外部访问）
// 由 reference/work-index.mjs 工程化完善，新增 UTF-8 字节预算裁剪与 viewId 重算。
import { digest, isSafeTaskId, requireCode, truncateUnicode } from '../core/digest.mjs';
import { scopeArgs } from './scope.mjs';
import { redactText } from './redact.mjs';

export const OVERVIEW_LABELS = Object.freeze([
  'review',
  'awaitingUser',
  'collect',
  'inProgress',
  'paused',
  'closed',
]);

const HINTS = Object.freeze([
  '核对原记录',
  '确认原单是否需要操作',
  '按原编号核对取回',
  '查看在途记录',
  '预览续作条件',
  '查看交付记录',
]);

const KNOWN_STATES = new Set(['active', 'waiting', 'paused', 'blocked', 'done', 'cancelled']);

/**
 * 写入前严格身份断言。
 * - 不匹配项目统一抛 TASK_NOT_FOUND（避免泄露其他项目存在性）
 * - 缺 rootStamp 返回 LEGACY_REVIEW_REQUIRED
 * - HEAD 变更返回 HEAD_CHANGED（preview / assessResume 层映射为 RECHECK）
 */
export function checkIdentity(row, scope, revision) {
  const [key, git, branch] = scopeArgs(scope);
  requireCode(row && row.workspace_key === key, 'TASK_NOT_FOUND');
  requireCode(row.is_git === git && row.git_branch === branch, 'BRANCH_CHANGED');
  requireCode(Number.isSafeInteger(revision) && row.revision === revision, 'REVISION_CONFLICT');
  let cursor;
  try {
    cursor = JSON.parse(row.cursor_json || '{}');
  } catch {
    requireCode(false, 'INVALID_CURSOR');
  }
  requireCode(cursor && typeof cursor.rootStamp === 'string' && cursor.rootStamp.length > 0, 'LEGACY_REVIEW_REQUIRED');
  requireCode(cursor.rootStamp === scope.rootStamp, 'ROOT_CHANGED');
  requireCode(row.git_head === scope.gitHead, 'HEAD_CHANGED');
  return cursor;
}

/**
 * resume 与 pickup 共享的身份前置评估。
 * 将 HEAD_CHANGED 映射为 RECHECK，允许只读展示差异而不拒绝预览。
 */
export function assessResumeIdentity(row, scope, expectedRevision = undefined) {
  try {
    const rev = expectedRevision === undefined || expectedRevision === null ? row?.revision : Number(expectedRevision);
    const cursor = checkIdentity(row, scope, rev);
    return { ok: true, status: 'OK', cursor, headChanged: false };
  } catch (err) {
    const code = err?.code || 'SCOPE_UNVERIFIED';
    if (code === 'HEAD_CHANGED') {
      let cursor = {};
      try { cursor = JSON.parse(row?.cursor_json || '{}') || {}; } catch {}
      return { ok: true, status: 'RECHECK', code: 'HEAD_CHANGED', cursor, headChanged: true };
    }
    return { ok: false, status: code, code, cursor: null, headChanged: false };
  }
}

const FROM_SQL = `
  FROM tasks t LEFT JOIN task_job_refs j ON t.task_id=j.task_id
  WHERE t.workspace_key=? AND t.is_git=? AND t.git_branch IS ?
  GROUP BY t.task_id`;

const ROLLUP_SQL = `
  WITH roll AS (
    SELECT t.task_id,t.state,t.revision,t.updated_at,
      MAX(CASE WHEN j.state='completed' THEN 1 ELSE 0 END) collect,
      MAX(CASE WHEN j.backend='desktop' AND j.state='queued' THEN 1 ELSE 0 END) waitingUser,
      MAX(CASE WHEN j.job_id IS NOT NULL AND j.state NOT IN
        ('running','submitted','queued','retrieved','validated','adopted','discarded','completed')
        THEN 1 ELSE 0 END) uncertain,
      MAX(CASE WHEN j.state IN ('running','submitted','queued') THEN 1 ELSE 0 END) pending
    ${FROM_SQL}
  ), ranked AS (
    SELECT *, CASE
      WHEN state='blocked' OR uncertain OR state NOT IN
        ('active','waiting','paused','done','cancelled') OR
        (state IN ('done','cancelled') AND (collect OR pending)) THEN 0
      WHEN waitingUser THEN 1 WHEN collect THEN 2
      WHEN pending OR state IN ('active','waiting') THEN 3
      WHEN state='paused' THEN 4 ELSE 5 END AS priority
    FROM roll
  )`;

/**
 * 固定只读 SQL 聚合作业；在分组、计数、排序与分页之前严格核对每条记录的目录根戳与游标完整性。
 * 无法确认归属的记录（ROOT_CHANGED / 缺 rootStamp / 损坏 cursor_json）仅计数，绝不展示标题、编号、文件或下一步。
 * 若传入 maxBytes 且超出 UTF-8 预算，按完整记录裁剪并用实际页长重算 viewId，保证 select/翻页不跳项。
 */
export function overview(db, scope, { offset = 0, limit = 5, redact = redactText, maxBytes = 0 } = {}) {
  const args = scopeArgs(scope);
  requireCode(
    Number.isSafeInteger(offset) && offset >= 0 &&
      Number.isSafeInteger(limit) && limit >= 1 && limit <= 20 &&
      typeof redact === 'function',
    'INVALID_INPUT',
  );

  const counts = Object.fromEntries(OVERVIEW_LABELS.map((k) => [k, 0]));
  const unverified = { rootChanged: 0, legacyMissingRoot: 0, invalidCursor: 0, total: 0 };

  const allRows = db.prepare(ROLLUP_SQL + `
    SELECT r.*, t.title, t.cursor_json FROM ranked r JOIN tasks t ON t.task_id=r.task_id
    ORDER BY r.priority, r.updated_at DESC, r.task_id`).all(...args);

  const verifiedRows = [];
  for (const r of allRows) {
    let cursor = null;
    let status = 'ok';
    if (r.cursor_json !== null && r.cursor_json !== undefined && r.cursor_json !== '') {
      try {
        cursor = JSON.parse(r.cursor_json);
        if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
          status = 'invalidCursor';
        }
      } catch {
        status = 'invalidCursor';
      }
    }
    if (status === 'ok') {
      const stamp = cursor?.rootStamp;
      if (typeof stamp !== 'string' || !stamp) {
        status = 'legacyMissingRoot';
      } else if (!scope.rootStamp || stamp !== scope.rootStamp) {
        status = 'rootChanged';
      }
    }
    if (status !== 'ok') {
      unverified[status] += 1;
      unverified.total += 1;
      counts.review += 1;
      continue;
    }
    counts[OVERVIEW_LABELS[r.priority]] += 1;
    verifiedRows.push(r);
  }

  const rows = verifiedRows.slice(offset, offset + limit);
  const rawItems = rows.map((r, i) => {
    const selectable =
      isSafeTaskId(r.task_id) &&
      redact(r.task_id) === r.task_id &&
      Number.isSafeInteger(r.revision) &&
      r.revision > 0;
    if (!selectable) {
      return {
        ordinal: i + 1,
        taskId: null,
        revision: null,
        group: OVERVIEW_LABELS[r.priority],
        state: 'unknown',
        action: '旧记录不可选择，请核对索引',
        needsCollection: !!r.collect,
        selectable: false,
      };
    }
    return {
      ordinal: i + 1,
      taskId: r.task_id,
      revision: r.revision,
      updatedAt: r.updated_at,
      title: truncateUnicode(redact(r.title || ''), 48),
      group: OVERVIEW_LABELS[r.priority],
      action: HINTS[r.priority],
      needsCollection: !!r.collect,
      state: KNOWN_STATES.has(r.state) ? r.state : 'unknown',
    };
  });

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const visibleTotal = verifiedRows.length;
  let items = rawItems;
  let effectiveLimit = limit;
  let trimmed = false;

  if (Number.isSafeInteger(maxBytes) && maxBytes >= 512) {
    while (items.length > 1) {
      const candidateViewId = digest([args, scope.rootStamp, scope.gitHead, offset, items.length, items, unverified]);
      const probe = {
        basis: 'recorded_only',
        filesChecked: false,
        externalChecked: false,
        total,
        offset,
        limit: items.length,
        more: offset + items.length < visibleTotal,
        viewId: candidateViewId,
        counts,
        items,
      };
      if (Buffer.byteLength(JSON.stringify(probe), 'utf8') <= maxBytes) break;
      items = items.slice(0, items.length - 1);
      trimmed = true;
    }
    if (trimmed) {
      effectiveLimit = items.length;
    }
  }

  const viewId = digest([args, scope.rootStamp, scope.gitHead, offset, effectiveLimit, items, unverified]);
  const out = {
    viewId,
    offset,
    limit: effectiveLimit,
    items,
    counts,
    total,
    more: offset + items.length < visibleTotal,
    basis: 'recorded_only',
    filesChecked: false,
    externalChecked: false,
  };
  if (unverified.total > 0) {
    out.unverifiedSummary = { ...unverified, state: 'unknown' };
    out.reviewHint = `有 ${unverified.total} 条记录因目录根变更、缺根戳或游标损坏未展示标题，请先核对目录与历史迁移`;
  }
  if (trimmed) {
    out.requestedLimit = limit;
    out.trimmedByBudget = true;
  }
  return out;
}

/**
 * 依据本会话最近展示页的 previous { viewId, offset, limit } 与页内序号重验并返回续作定位。
 * 若视图已变化（分支、根、HEAD、顺序、修订变更），抛 VIEW_CHANGED。
 */
export function selectOrdinal(db, scope, previous, ordinal, redact = redactText) {
  requireCode(
    previous &&
      typeof previous.viewId === 'string' &&
      previous.viewId.length > 0 &&
      Number.isSafeInteger(previous.offset) &&
      previous.offset >= 0 &&
      Number.isSafeInteger(previous.limit) &&
      previous.limit >= 1 &&
      previous.limit <= 20 &&
      Number.isSafeInteger(ordinal) &&
      ordinal > 0,
    'INVALID_INPUT',
  );
  const fresh = overview(db, scope, { offset: previous.offset, limit: previous.limit, redact });
  if (fresh.viewId !== previous.viewId) {
    const err = new Error('VIEW_CHANGED');
    err.code = 'VIEW_CHANGED';
    err.fresh = fresh;
    throw err;
  }
  const item = fresh.items[ordinal - 1];
  requireCode(item && item.taskId && item.selectable !== false, 'INVALID_SELECTION');
  return { taskId: item.taskId, expectedRevision: item.revision, action: 'pickup', fresh };
}
