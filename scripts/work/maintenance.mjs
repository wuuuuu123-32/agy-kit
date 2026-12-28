// 保守清理预演、受控执行与请求内观测缓存（由 reference/policies.mjs 完善）
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, isSafeTaskId, requireCode } from '../core/digest.mjs';
import { scopeArgs } from './scope.mjs';

const PURGE_PLAN_TTL_MS = 10 * 60 * 1000; // 10 分钟有效期

export function dbIdentityFor(dbPath) {
  const st = fs.statSync(dbPath);
  return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}

function queryPurgeAnalysis(db, scope, days, now) {
  const args = scopeArgs(scope);
  const cutoff = now - days * 86400000;
  const rows = db.prepare(`
    SELECT t.task_id,t.revision,t.closed_at,t.updated_at,t.state,t.cursor_json,t.git_head,t.parent_task_id,
      EXISTS (SELECT 1 FROM task_job_refs j WHERE j.task_id=t.task_id) AS has_jobs,
      EXISTS (SELECT 1 FROM session_focus f WHERE f.task_id=t.task_id) AS has_focus,
      EXISTS (SELECT 1 FROM tasks c WHERE c.parent_task_id=t.task_id) AS has_children,
      EXISTS (SELECT 1 FROM review_designs d WHERE d.task_id=t.task_id) AS has_review
    FROM tasks t
    WHERE t.workspace_key=? AND t.is_git=? AND t.git_branch IS ?
    ORDER BY t.task_id`).all(...args);

  // 保护仍存在未消费跨项目返回关系（return:v1:*）的父/子任务
  const protectedReturnIds = new Set();
  const returnMetaRows = db.prepare("SELECT value FROM meta WHERE key LIKE 'return:v1:%'").all();
  for (const mr of returnMetaRows) {
    try {
      const link = JSON.parse(mr.value || '{}');
      if (link && !link.invalidated && link.state !== 'consumed') {
        if (link.parentTaskId) protectedReturnIds.add(String(link.parentTaskId));
        if (link.childTaskId) protectedReturnIds.add(String(link.childTaskId));
      }
    } catch {}
  }

  const candidates = [];
  const skipped = {
    activeOrRecent: 0,
    hasJobs: 0,
    hasFocus: 0,
    hasParentOrChild: 0,
    hasReview: 0,
    leased: 0,
    legacyOrDifferentRoot: 0,
    invalidId: 0,
  };

  for (const row of rows) {
    if (
      !['done', 'cancelled'].includes(row.state) ||
      !(row.closed_at > 0) ||
      !(row.closed_at < cutoff) ||
      !(row.updated_at < cutoff)
    ) {
      skipped.activeOrRecent += 1;
      continue;
    }
    if (row.parent_task_id !== null || row.has_children || protectedReturnIds.has(row.task_id)) {
      skipped.hasParentOrChild += 1;
      continue;
    }
    if (row.has_jobs) {
      skipped.hasJobs += 1;
      continue;
    }
    if (row.has_focus) {
      skipped.hasFocus += 1;
      continue;
    }
    if (row.has_review) {
      skipped.hasReview += 1;
      continue;
    }
    if (!isSafeTaskId(row.task_id)) {
      skipped.invalidId += 1;
      continue;
    }
    let cursor;
    try {
      cursor = JSON.parse(row.cursor_json || '{}');
    } catch {
      skipped.legacyOrDifferentRoot += 1;
      continue;
    }
    if (cursor?.rootStamp !== scope.rootStamp) {
      skipped.legacyOrDifferentRoot += 1;
      continue;
    }
    if (cursor.owner || cursor.until) {
      skipped.leased += 1;
      continue;
    }
    candidates.push({
      task_id: row.task_id,
      revision: row.revision,
      closed_at: row.closed_at,
      updated_at: row.updated_at,
      state: row.state,
      cursor_json: row.cursor_json,
      git_head: row.git_head,
    });
  }
  return { args, candidates, skipped };
}

/**
 * 仅用于 purge 预览。默认 30 天，不删除任务、事件或文件。
 */
export function purgePreview(db, scope, input = {}, { now = Date.now(), dbIdentity = '' } = {}) {
  requireCode(
    input && typeof input === 'object' && !Array.isArray(input) &&
      Object.keys(input).every((k) => k === 'finishedTaskDays'),
    'INVALID_INPUT',
  );
  const days = Object.hasOwn(input, 'finishedTaskDays') ? input.finishedTaskDays : 30;
  requireCode(
    Number.isSafeInteger(days) && days >= 1 && days <= 3650 &&
      Number.isSafeInteger(now) && now > 0 &&
      typeof dbIdentity === 'string' && dbIdentity.length > 0,
    'INVALID_INPUT',
  );
  const { args, candidates, skipped } = queryPurgeAnalysis(db, scope, days, now);
  const planId = digest(['purge-v2', dbIdentity, args, scope.rootStamp, scope.gitHead, days, now, candidates]);
  return { count: candidates.length, days, at: now, planId, skipped };
}

/**
 * SQLite 一致性备份（使用 VACUUM INTO，避免只复制活跃 WAL 主文件）。
 * 备份后立即以只读方式校验 PRAGMA integrity_check === 'ok'。
 */
export function backupSqliteConsistent(db, backupPath) {
  requireCode(typeof backupPath === 'string' && backupPath.trim().length > 0, 'BACKUP_FAILED');
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  const escaped = backupPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}';`);
  const verify = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const row = verify.prepare('PRAGMA integrity_check;').get();
    const ok = row && Object.values(row)[0] === 'ok';
    requireCode(ok, 'BACKUP_INTEGRITY_FAILED');
  } finally {
    verify.close();
  }
  return backupPath;
}

/**
 * 执行经过用户明确授权的保守清理。
 * 校验：planId、原始预演时间戳（≤10 分钟且拒绝未来时间）、数据库身份、一致备份、事务内重算计划。
 */
export function purgeApply(
  db,
  scope,
  { finishedTaskDays = 30, planId, at } = {},
  {
    now = Date.now(),
    dbIdentity = '',
    backupPath = '',
    backupFn = backupSqliteConsistent,
    beforeDeleteHook = null,
  } = {},
) {
  requireCode(typeof planId === 'string' && planId.length > 0, 'INVALID_INPUT');
  requireCode(Number.isSafeInteger(at) && at > 0, 'INVALID_INPUT');
  requireCode(Number.isSafeInteger(now) && now > 0, 'INVALID_INPUT');
  requireCode(at <= now, 'PLAN_FUTURE_TIME');
  requireCode(now - at <= PURGE_PLAN_TTL_MS, 'PLAN_EXPIRED');
  requireCode(Number.isSafeInteger(finishedTaskDays) && finishedTaskDays >= 1 && finishedTaskDays <= 3650, 'INVALID_INPUT');
  requireCode(typeof dbIdentity === 'string' && dbIdentity.length > 0, 'INVALID_INPUT');

  // 先做一致性备份，失败立即中止不进写事务
  const savedBackup = backupPath ? backupFn(db, backupPath) : null;
  if (backupPath && !savedBackup) {
    requireCode(false, 'BACKUP_FAILED');
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    const { args, candidates, skipped } = queryPurgeAnalysis(db, scope, finishedTaskDays, at);
    const recomputed = digest(['purge-v2', dbIdentity, args, scope.rootStamp, scope.gitHead, finishedTaskDays, at, candidates]);
    if (recomputed !== planId) {
      db.exec('ROLLBACK;');
      return { ok: false, code: 'PLAN_CHANGED', data: { backupPath: savedBackup, deletedTasks: 0, skipped } };
    }

    let deletedTasks = 0;
    const deletedIds = new Set();
    const [wsKey, isGitInt, gitBranch] = args;
    for (const c of candidates) {
      if (typeof beforeDeleteHook === 'function') beforeDeleteHook(c, deletedTasks);
      const delTask = db.prepare(`
        DELETE FROM tasks
        WHERE workspace_key=? AND is_git=? AND git_branch IS ? AND task_id=? AND revision=?
          AND state IN ('done','cancelled')
      `).run(wsKey, isGitInt, gitBranch, c.task_id, c.revision);
      requireCode(Number(delTask.changes) === 1, 'PLAN_CHANGED');
      db.prepare('DELETE FROM task_evidence WHERE task_id=?').run(c.task_id);
      db.prepare('DELETE FROM task_operations WHERE task_id=?').run(c.task_id);
      deletedIds.add(c.task_id);
      deletedTasks += 1;
    }
    if (deletedIds.size > 0) {
      const prefix = `checkpoint:${wsKey}:`;
      const metaRows = db.prepare('SELECT key, value FROM meta WHERE key LIKE ?').all(`${prefix}%`);
      const markInvalid = db.prepare('UPDATE meta SET value=?, updated_at=? WHERE key=?');
      for (const mr of metaRows) {
        try {
          const parsed = JSON.parse(mr.value || '{}');
          if (parsed?.result?.taskId && deletedIds.has(parsed.result.taskId)) {
            markInvalid.run(
              JSON.stringify({ invalidated: true, reason: 'purged', taskId: parsed.result.taskId, at: now }),
              now,
              mr.key,
            );
          }
        } catch {}
      }
      const linkRows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'return:v1:%'").all();
      for (const lr of linkRows) {
        try {
          const parsed = JSON.parse(lr.value || '{}');
          if ((parsed?.parentTaskId && deletedIds.has(parsed.parentTaskId)) ||
              (parsed?.childTaskId && deletedIds.has(parsed.childTaskId))) {
            markInvalid.run(
              JSON.stringify({ ...parsed, invalidated: true, reason: 'purged', updatedAt: now }),
              now,
              lr.key,
            );
          }
        } catch {}
      }
    }

    db.exec('COMMIT;');
    return {
      ok: true,
      code: 'OK',
      data: { deletedTasks, skipped, backupPath: savedBackup, planId, at },
    };
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    return {
      ok: false,
      code: err?.code || 'PURGE_FAILED',
      data: { backupPath: savedBackup, deletedTasks: 0, error: err?.message || String(err) },
    };
  }
}

/**
 * 仅在单次查询生命周期内有效的观测缓存。
 * 只复用成功的同一文件观测（status==='observed'），不复用预期摘要比较结果。
 */
export function observationCache(read) {
  const values = new Map();
  return (key, identity) => {
    requireCode(typeof key === 'string' && key && typeof identity === 'string' && identity, 'INVALID_INPUT');
    const prior = values.get(key);
    if (prior?.identity === identity) return prior.result;
    values.delete(key);
    const result = read(key);
    if (result?.status === 'observed') values.set(key, { identity, result });
    return result;
  };
}
