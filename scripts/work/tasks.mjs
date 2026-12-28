// ① 主任务、插曲与可靠恢复（非 Git 课程 + Git 工作树通用，零外部依赖）
import { reconcileTask, isRegression } from './reconcile.mjs';
import { scopedKey, workspaceKeyFor } from './evidence.mjs';
import { detectWorkspaceMeta, resolveTrustedScope } from './scope.mjs';
import { backupSqliteConsistent, dbIdentityFor, purgeApply, purgePreview } from './maintenance.mjs';
import { assessResumeIdentity, checkIdentity } from './index-query.mjs';
import { sha256Hex } from '../core/digest.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureWritableDb, parseJsonSafe, resolveWorkDbPath, withWorkDb, withReadOnlyWorkDb } from './db.mjs';
import { envelope, isModuleEnabled, redactObject, redactText } from './redact.mjs';

export { detectWorkspaceMeta };

const VALID_STATES = new Set(['active', 'paused', 'waiting', 'blocked', 'done', 'cancelled']);
const TERMINAL_STATES = new Set(['done', 'cancelled']);

function nowMs() {
  return Date.now();
}

function makeTaskId(prefix = 'T') {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function checkLeaseConflict(row, rawOwner = null, now = nowMs()) {
  const cur = parseJsonSafe(row?.cursor_json, null);
  if (!cur || !cur.until || !(Number(cur.until) > now) || !cur.owner) return false;
  if (!rawOwner) return true;
  const hashed = sha256Hex(String(rawOwner));
  return cur.owner !== hashed && cur.owner !== String(rawOwner);
}

function resolveScopeKey(input = {}, opts = {}, { allowKeyOnly = true } = {}) {
  const hasWs = Boolean(input.workspace && String(input.workspace).trim());
  const hasKey = Boolean(input.workspaceKey && String(input.workspaceKey).trim());
  if (!hasWs && !hasKey) {
    if (opts.strictScope) return { ok: false, code: 'SCOPE_REQUIRED', error: '请显式传入 --workspace <绝对路径> 限定项目范围；旧跨项目调用已迁移。' };
    return { ok: true, key: null, scoped: false, trusted: null };
  }
  if (hasWs && !hasKey) {
    if (opts.strictScope) {
      try {
        const trusted = resolveTrustedScope(String(input.workspace).trim(), '', { requireVerified: true });
        return { ok: true, key: trusted.workspaceKey, scoped: true, trusted };
      } catch (err) {
        return { ok: false, code: err?.code || 'SCOPE_UNVERIFIED', error: err?.message || '工作区无法核实。' };
      }
    }
    const key = workspaceKeyFor(String(input.workspace).trim());
    return { ok: true, key, scoped: true, trusted: null };
  }
  if (!hasWs && hasKey) {
    if (!allowKeyOnly || opts.strictScope) {
      return { ok: false, code: 'SCOPE_UNVERIFIED', error: '该操作需要提供可核实的 --workspace 绝对路径。' };
    }
    return { ok: true, key: String(input.workspaceKey).trim(), scoped: true, trusted: null };
  }
  if (opts.strictScope) {
    try {
      const trusted = resolveTrustedScope(String(input.workspace).trim(), String(input.workspaceKey).trim(), { requireVerified: true });
      return { ok: true, key: trusted.workspaceKey, scoped: true, trusted };
    } catch (err) {
      return { ok: false, code: err?.code || 'SCOPE_UNVERIFIED', error: err?.message || '工作区无法核实。' };
    }
  }
  const key = scopedKey(input);
  if (!key) return { ok: false, code: 'WORKSPACE_MISMATCH', error: '显式 workspaceKey 与工作区路径不匹配。' };
  return { ok: true, key, scoped: true, trusted: null };
}

function getTrustedScopeIfProvided(input = {}, sc = null, opts = {}) {
  if (sc?.trusted) return { ok: true, ws: sc.trusted };
  if (input.workspace && String(input.workspace).trim()) {
    const rawWs = String(input.workspace).trim();
    if (opts.strictScope !== true && !fs.existsSync(path.resolve(rawWs))) {
      const k = scopedKey(input);
      if (!k) return { ok: false, code: 'WORKSPACE_MISMATCH', error: '显式 workspaceKey 与工作区路径不匹配。' };
      return { ok: true, ws: null };
    }
    try {
      const ws = resolveTrustedScope(rawWs, String(input.workspaceKey || '').trim(), { requireVerified: true });
      return { ok: true, ws };
    } catch (err) {
      return { ok: false, code: err?.code || 'SCOPE_UNVERIFIED', error: err?.message };
    }
  }
  return { ok: true, ws: null };
}

function verifyRowIdentityForWrite(row, ws, input = {}) {
  if (!ws) return { ok: true };
  if (row.workspace_key !== ws.workspaceKey) return { ok: false, code: 'TASK_NOT_FOUND' };
  if (Boolean(row.is_git) !== ws.isGit || (row.git_branch || null) !== (ws.gitBranch || null)) {
    return { ok: false, code: 'BRANCH_CHANGED' };
  }
  const cur = parseJsonSafe(row.cursor_json, null);
  if (cur && typeof cur.rootStamp === 'string' && cur.rootStamp.length > 0 && cur.rootStamp !== ws.rootStamp) {
    return { ok: false, code: 'ROOT_CHANGED' };
  }
  if (ws.isGit && row.git_head && row.git_head !== ws.gitHead && input.reviewedHead !== ws.gitHead) {
    return { ok: false, code: 'HEAD_CHANGED' };
  }
  return { ok: true };
}

export function hydrateTask(db, row) {
  if (!row) return null;
  const evidence = db.prepare('SELECT ref, digest, meta_json, updated_at FROM task_evidence WHERE task_id = ? ORDER BY ref')
    .all(row.task_id)
    .map((e) => ({
      ref: e.ref,
      digest: e.digest,
      meta: parseJsonSafe(e.meta_json, null),
      updatedAt: e.updated_at,
    }));
  const jobRefs = db.prepare('SELECT backend, job_id, request_id, state, last_seen, payload_json, updated_at FROM task_job_refs WHERE task_id = ? ORDER BY updated_at')
    .all(row.task_id)
    .map((j) => ({
      backend: j.backend,
      jobId: j.job_id,
      requestId: j.request_id || null,
      state: j.state,
      lastSeen: j.last_seen || j.state,
      payload: parseJsonSafe(j.payload_json, null),
      updatedAt: j.updated_at,
    }));
  return {
    taskId: row.task_id,
    parentTaskId: row.parent_task_id || null,
    workspaceKey: row.workspace_key,
    workspaceRef: row.workspace_ref || null,
    gitBranch: row.git_branch || null,
    gitHead: row.git_head || null,
    isGit: Boolean(row.is_git),
    title: row.title || null,
    goal: row.goal || '',
    episodeId: row.episode_id || 'E1',
    state: row.state,
    cursor: parseJsonSafe(row.cursor_json, null),
    constraints: parseJsonSafe(row.constraints_json, []),
    unresolved: parseJsonSafe(row.unresolved_json, []),
    next: row.next_action || '',
    prefRefs: parseJsonSafe(row.pref_ref_json, []),
    consultations: parseJsonSafe(row.consultations_json, {}),
    summary: parseJsonSafe(row.summary_json, null),
    evidence,
    jobRefs,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at || null,
  };
}

function getStackDepth(db, taskId) {
  let depth = 0;
  let cur = taskId;
  const seen = new Set();
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const row = db.prepare('SELECT parent_task_id FROM tasks WHERE task_id = ?').get(cur);
    if (!row) break;
    depth += 1;
    cur = row.parent_task_id || null;
  }
  return depth;
}

function wouldCreateCycle(db, taskId, candidateParentId) {
  let cur = candidateParentId;
  const seen = new Set([taskId]);
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    const row = db.prepare('SELECT parent_task_id FROM tasks WHERE task_id = ?').get(cur);
    if (!row) break;
    cur = row.parent_task_id || null;
  }
  return false;
}

function operationDigest(input, scopeKey = '') {
  const payload = scopeKey ? { __scopeKey: scopeKey, ...input } : input;
  return sha256Hex(JSON.stringify(payload, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value));
}

function readExistingOperation(db, input, action, scopeKey = '') {
  if (!input.operationId) return null;
  const row = db.prepare('SELECT action, task_id, result_json FROM task_operations WHERE operation_id = ?').get(String(input.operationId));
  if (!row) return null;
  const cached = parseJsonSafe(row.result_json, null);
  if (scopeKey && row.task_id) {
    const taskRow = db.prepare('SELECT workspace_key FROM tasks WHERE task_id = ?').get(row.task_id);
    if (taskRow && taskRow.workspace_key !== scopeKey) {
      return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
    }
  }
  if (row.action !== action || cached?.operationDigest !== operationDigest(input, scopeKey)) {
    return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
  }
  return { ...cached.result, data: { ...cached.result.data, deduplicated: true, duplicateTransitions: 0 } };
}

function saveOperation(db, input, taskId, action, result, scopeKey = '') {
  if (!input.operationId) return;
  const stored = { operationDigest: operationDigest(input, scopeKey), result };
  db.prepare('INSERT INTO task_operations (operation_id, task_id, action, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(String(input.operationId), taskId, action, JSON.stringify(stored), nowMs());
}

export function upsertEvidence(db, taskId, items = []) {
  const ts = nowMs();
  const stmt = db.prepare(`
    INSERT INTO task_evidence (task_id, ref, digest, meta_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(task_id, ref) DO UPDATE SET
      digest = excluded.digest,
      meta_json = excluded.meta_json,
      updated_at = excluded.updated_at
  `);
  for (const item of items) {
    if (!item || !item.ref || !item.digest) continue;
    stmt.run(taskId, String(item.ref), String(item.digest), item.meta ? JSON.stringify(item.meta) : null, ts);
  }
}

export function upsertJobRefs(db, taskId, items = []) {
  const ts = nowMs();
  const stmt = db.prepare(`
    INSERT INTO task_job_refs (task_id, backend, job_id, request_id, state, last_seen, payload_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, backend, job_id) DO UPDATE SET
      request_id = COALESCE(excluded.request_id, task_job_refs.request_id),
      state = excluded.state,
      last_seen = excluded.last_seen,
      payload_json = COALESCE(excluded.payload_json, task_job_refs.payload_json),
      updated_at = excluded.updated_at
  `);
  for (const item of items) {
    if (!item || !item.backend || !item.jobId) continue;
    const state = String(item.state || item.lastSeen || 'submitted');
    const prior = db.prepare('SELECT state, payload_json FROM task_job_refs WHERE task_id=? AND backend=? AND job_id=?')
      .get(taskId, String(item.backend), String(item.jobId));
    if (prior && isRegression(prior.state, state)) continue;
    const basePayload = item.payload && typeof item.payload === 'object' ? { ...item.payload } : null;
    if (item.accountHash && (!basePayload || !basePayload.accountHash)) {
      const merged = basePayload ? { ...basePayload, accountHash: String(item.accountHash) } : { accountHash: String(item.accountHash) };
      stmt.run(
        taskId,
        String(item.backend),
        String(item.jobId),
        item.requestId ? String(item.requestId) : null,
        state,
        String(item.lastSeen || state),
        JSON.stringify(redactObject(merged)),
        ts
      );
      continue;
    }
    stmt.run(
      taskId,
      String(item.backend),
      String(item.jobId),
      item.requestId ? String(item.requestId) : null,
      state,
      String(item.lastSeen || state),
      basePayload ? JSON.stringify(redactObject(basePayload)) : null,
      ts
    );
  }
}

function setFocus(db, sessionKey, taskId) {
  if (!sessionKey || !taskId) return;
  db.prepare(`
    INSERT INTO session_focus (session_key, task_id, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET task_id = excluded.task_id, updated_at = excluded.updated_at
  `).run(String(sessionKey), String(taskId), nowMs());
}

export function startTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
    if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'start', opScopeKey);
    if (prev) return prev;
    const ws = sc.trusted || detectWorkspaceMeta(input.workspace || '', input.workspaceKey || '');
    if (ws.probeStatus === 'workspace_mismatch') {
      return envelope({ ok: false, code: 'WORKSPACE_MISMATCH' });
    }
    const taskId = input.taskId ? String(input.taskId) : makeTaskId('T');
    const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : null;
    if (parentTaskId && wouldCreateCycle(db, taskId, parentTaskId)) {
      return envelope({ ok: false, code: 'CYCLE_DETECTED', data: { taskId, parentTaskId } });
    }
    const existing = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(taskId);
    if (existing) {
      return envelope({ ok: false, code: 'TASK_EXISTS', data: { taskId } });
    }

    const ts = nowMs();
    const state = VALID_STATES.has(input.state) ? input.state : 'active';
    const initialCursor = input.cursor && typeof input.cursor === 'object' ? { ...input.cursor } : null;
    const cursorToStore = ws.rootStamp && !(initialCursor && initialCursor.rootStamp)
      ? { ...(initialCursor || {}), rootStamp: ws.rootStamp }
      : initialCursor;
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare(`
        INSERT INTO tasks (
          task_id, parent_task_id, workspace_key, workspace_ref, git_branch, git_head, is_git,
          title, goal, episode_id, state, cursor_json, constraints_json, unresolved_json,
          next_action, pref_ref_json, consultations_json, summary_json, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)
      `).run(
        taskId,
        parentTaskId,
        ws.workspaceKey,
        ws.workspaceRef,
        ws.gitBranch,
        ws.gitHead,
        ws.isGit ? 1 : 0,
        input.title ? redactText(input.title) : null,
        redactText(input.goal || ''),
        input.episodeId ? String(input.episodeId) : 'E1',
        state,
        cursorToStore ? JSON.stringify(cursorToStore) : null,
        JSON.stringify(Array.isArray(input.constraints) ? input.constraints.map(redactText) : []),
        JSON.stringify(Array.isArray(input.unresolved) ? input.unresolved.map(redactText) : []),
        redactText(input.next || ''),
        JSON.stringify(Array.isArray(input.prefRefs) ? input.prefRefs : []),
        JSON.stringify(input.consultations || {}),
        ts,
        ts
      );
      if (Array.isArray(input.evidence)) upsertEvidence(db, taskId, input.evidence);
      if (Array.isArray(input.jobRefs)) upsertJobRefs(db, taskId, input.jobRefs);
      if (input.sessionKey) setFocus(db, input.sessionKey, taskId);
      const task = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
      const res = envelope({
        ok: true,
        code: 'OK',
        data: { task, focus: taskId, stackDepth: getStackDepth(db, taskId), submits: 0 },
      });
      saveOperation(db, input, taskId, 'start', res, opScopeKey);
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function branchTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
    if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'branch', opScopeKey);
    if (prev) return prev;
    const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : null;
    if (!parentTaskId) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentTaskId is required' } });
    }
    const parentTrustedRes = getTrustedScopeIfProvided(input, sc, opts);
    if (!parentTrustedRes.ok) return envelope({ ok: false, code: parentTrustedRes.code, data: { error: parentTrustedRes.error } });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const parent = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, parentTaskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId);
      if (!parent) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
      }
      if (checkLeaseConflict(parent, input.owner || null)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId: parentTaskId, revision: parent.revision } });
      }
      const parentIdCheck = verifyRowIdentityForWrite(parent, parentTrustedRes.ws, input);
      if (!parentIdCheck.ok) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: parentIdCheck.code, data: { taskId: parentTaskId } });
      }
      if (input.expectedRevision !== undefined && parent.revision !== Number(input.expectedRevision)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'REVISION_CONFLICT',
          data: { taskId: parentTaskId, revision: parent.revision, lostUpdates: 0 },
        });
      }

      const childId = input.taskId ? String(input.taskId) : makeTaskId('T');
      if (wouldCreateCycle(db, childId, parentTaskId)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'CYCLE_DETECTED', data: { taskId: childId, parentTaskId } });
      }
      const ws = sc.trusted || (input.workspace || input.workspaceKey
        ? detectWorkspaceMeta(input.workspace || '', input.workspaceKey || '')
        : {
            workspaceKey: parent.workspace_key,
            workspaceRef: parent.workspace_ref,
            rootStamp: parentTrustedRes.ws?.rootStamp || null,
            isGit: Boolean(parent.is_git),
            gitBranch: parent.git_branch,
            gitHead: parent.git_head,
          });
      const ts = nowMs();
      const parentNextState = input.parentState && VALID_STATES.has(input.parentState)
        ? input.parentState
        : 'waiting';
      const childCursor = input.cursor && typeof input.cursor === 'object' ? { ...input.cursor } : null;
      const childCursorToStore = ws.rootStamp && !(childCursor && childCursor.rootStamp)
        ? { ...(childCursor || {}), rootStamp: ws.rootStamp }
        : childCursor;

      // 原子保存父任务版本并切换当前指针（不把父任务私有历史/偏好带给子任务）
      const pUpd = db.prepare(`
        UPDATE tasks SET state = ?, revision = revision + 1, updated_at = ?
        WHERE workspace_key = ? AND task_id = ? AND revision = ?
      `).run(parentNextState, ts, parent.workspace_key, parentTaskId, parent.revision);
      if (Number(pUpd.changes) !== 1) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'REVISION_CONFLICT', data: { taskId: parentTaskId, lostUpdates: 0 } });
      }

      db.prepare(`
        INSERT INTO tasks (
          task_id, parent_task_id, workspace_key, workspace_ref, git_branch, git_head, is_git,
          title, goal, episode_id, state, cursor_json, constraints_json, unresolved_json,
          next_action, pref_ref_json, consultations_json, summary_json, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, '[]', '[]', ?, '[]', '{}', NULL, 1, ?, ?)
      `).run(
        childId,
        parentTaskId,
        ws.workspaceKey,
        ws.workspaceRef,
        ws.gitBranch,
        ws.gitHead,
        ws.isGit ? 1 : 0,
        input.title ? redactText(input.title) : '插曲排障',
        redactText(input.goal || ''),
        input.episodeId ? String(input.episodeId) : 'E1',
        childCursorToStore ? JSON.stringify(childCursorToStore) : null,
        redactText(input.next || ''),
        ts,
        ts
      );
      if (Array.isArray(input.evidence)) upsertEvidence(db, childId, input.evidence);
      if (Array.isArray(input.jobRefs)) upsertJobRefs(db, childId, input.jobRefs);
      if (input.sessionKey) setFocus(db, input.sessionKey, childId);

      const child = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(childId));
      const updatedParent = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId));
      const res = envelope({
        ok: true,
        code: 'OK',
        data: {
          focus: childId,
          parent: updatedParent,
          task: child,
          stackDepth: getStackDepth(db, childId),
          submits: 0,
        },
      });
      saveOperation(db, input, childId, 'branch', res, opScopeKey);
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function updateTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
    if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'update', opScopeKey);
    if (prev) return prev;
    const taskId = input.taskId ? String(input.taskId) : '';
    if (!taskId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'taskId required' } });
    const trustedRes = getTrustedScopeIfProvided(input, sc, opts);
    if (!trustedRes.ok) return envelope({ ok: false, code: trustedRes.code, data: { error: trustedRes.error } });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const row = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, taskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      if (!row) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId } });
      }
      const idCheck = verifyRowIdentityForWrite(row, trustedRes.ws, input);
      if (!idCheck.ok) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: idCheck.code, data: { taskId } });
      }
      if (checkLeaseConflict(row, input.owner || null)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId, revision: row.revision } });
      }
      if (input.expectedRevision !== undefined && row.revision !== Number(input.expectedRevision)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'REVISION_CONFLICT',
          data: { taskId, revision: row.revision, expectedRevision: Number(input.expectedRevision), lostUpdates: 0 },
        });
      }
      const sets = ['revision = revision + 1', 'updated_at = ?'];
      const params = [nowMs()];
      if (input.state && VALID_STATES.has(input.state)) {
        // 旧 blocked 必须显式确认核对后再解锁为 active，严禁静默解锁
        if (row.state === 'blocked' && input.state === 'active' && input.unblockConfirmed !== true) {
          db.exec('ROLLBACK;');
          return envelope({
            ok: false,
            code: 'BLOCKED_REQUIRES_EXPLICIT_CONFIRM',
            data: { taskId, state: row.state, revision: row.revision, requiresExplicitUnblock: true },
          });
        }
        sets.push('state = ?');
        params.push(input.state);
        if (TERMINAL_STATES.has(input.state)) {
          sets.push('closed_at = ?');
          params.push(nowMs());
        }
      }
      if (Array.isArray(input.constraints)) {
        sets.push('constraints_json = ?');
        params.push(JSON.stringify(input.constraints.map(redactText)));
      }
      if (input.cursor !== undefined) {
        let nextCursor = input.cursor;
        if (nextCursor && typeof nextCursor === 'object' && !Array.isArray(nextCursor) && !nextCursor.rootStamp) {
          const prevCur = parseJsonSafe(row.cursor_json, null);
          const keepStamp = (prevCur && typeof prevCur.rootStamp === 'string' && prevCur.rootStamp)
            ? prevCur.rootStamp
            : (trustedRes.ws?.rootStamp || null);
          if (keepStamp) nextCursor = { ...nextCursor, rootStamp: keepStamp };
        }
        sets.push('cursor_json = ?');
        params.push(JSON.stringify(nextCursor));
      }
      if (input.next !== undefined) { sets.push('next_action = ?'); params.push(redactText(input.next)); }
      if (input.goal !== undefined) { sets.push('goal = ?'); params.push(redactText(input.goal)); }
      if (input.episodeId !== undefined) { sets.push('episode_id = ?'); params.push(String(input.episodeId)); }
      if (input.unresolved !== undefined) {
        sets.push('unresolved_json = ?');
        params.push(JSON.stringify(Array.isArray(input.unresolved) ? input.unresolved.map(redactText) : []));
      }
      if (input.consultations !== undefined) {
        sets.push('consultations_json = ?');
        params.push(JSON.stringify(input.consultations || {}));
      }
      params.push(row.workspace_key, taskId, row.revision);
      const upd = db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE workspace_key = ? AND task_id = ? AND revision = ?`).run(...params);
      if (Number(upd.changes) !== 1) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'REVISION_CONFLICT', data: { taskId, lostUpdates: 0 } });
      }
      if (Array.isArray(input.evidence)) upsertEvidence(db, taskId, input.evidence);
      if (Array.isArray(input.jobRefs)) upsertJobRefs(db, taskId, input.jobRefs);

      const updated = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(row.workspace_key, taskId));
      const res = envelope({ ok: true, code: 'OK', data: { task: updated, revision: updated.revision } });
      saveOperation(db, input, taskId, 'update', res, opScopeKey);
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function pauseTask(input = {}, opts = {}) {
  return updateTask({ ...input, state: 'paused' }, opts);
}

/**
 * 原子暂停父任务并创建子任务（支持跨项目插曲，不复制父任务私有证据/约束/历史，单会话绝不出现双活动焦点）。
 */
export function pauseAndBranchTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
    if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'pause-branch', opScopeKey);
    if (prev) return prev;

    const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : '';
    if (!parentTaskId) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentTaskId is required' } });
    }
    const parentTrustedRes = getTrustedScopeIfProvided(input, sc, opts);
    if (!parentTrustedRes.ok) return envelope({ ok: false, code: parentTrustedRes.code, data: { error: parentTrustedRes.error } });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const parent = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, parentTaskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId);
      if (!parent) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
      }
      const pIdCheck = verifyRowIdentityForWrite(parent, parentTrustedRes.ws, input);
      if (!pIdCheck.ok) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: pIdCheck.code, data: { taskId: parentTaskId } });
      }
      if (checkLeaseConflict(parent, input.owner || null)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId: parentTaskId, revision: parent.revision } });
      }
      if (input.expectedRevision !== undefined && parent.revision !== Number(input.expectedRevision)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'REVISION_CONFLICT',
          data: { taskId: parentTaskId, revision: parent.revision, lostUpdates: 0 },
        });
      }

      const childId = input.childTaskId || input.taskId ? String(input.childTaskId || input.taskId) : makeTaskId('T');
      if (wouldCreateCycle(db, childId, parentTaskId)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'CYCLE_DETECTED', data: { taskId: childId, parentTaskId } });
      }

      const ts = nowMs();
      const parentState = input.parentState && VALID_STATES.has(input.parentState) ? input.parentState : 'paused';
      const pSets = ['state = ?', 'revision = revision + 1', 'updated_at = ?'];
      const pParams = [parentState, ts];
      if (input.parentCursor !== undefined) {
        let nextParentCursor = input.parentCursor;
        if (nextParentCursor && typeof nextParentCursor === 'object' && !Array.isArray(nextParentCursor) && !nextParentCursor.rootStamp) {
          const prevCur = parseJsonSafe(parent.cursor_json, null);
          const keepStamp = (prevCur && typeof prevCur.rootStamp === 'string' && prevCur.rootStamp)
            ? prevCur.rootStamp
            : (parentTrustedRes.ws?.rootStamp || null);
          if (keepStamp) nextParentCursor = { ...nextParentCursor, rootStamp: keepStamp };
        }
        pSets.push('cursor_json = ?');
        pParams.push(JSON.stringify(nextParentCursor));
      }
      if (input.parentNext !== undefined) { pSets.push('next_action = ?'); pParams.push(redactText(input.parentNext)); }
      if (Array.isArray(input.parentUnresolved)) { pSets.push('unresolved_json = ?'); pParams.push(JSON.stringify(input.parentUnresolved.map(redactText))); }
      if (Array.isArray(input.parentConstraints)) { pSets.push('constraints_json = ?'); pParams.push(JSON.stringify(input.parentConstraints.map(redactText))); }
      pParams.push(parent.workspace_key, parentTaskId, parent.revision);
      const pUpd = db.prepare(`UPDATE tasks SET ${pSets.join(', ')} WHERE workspace_key = ? AND task_id = ? AND revision = ?`).run(...pParams);
      if (Number(pUpd.changes) !== 1) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'REVISION_CONFLICT', data: { taskId: parentTaskId, lostUpdates: 0 } });
      }
      if (Array.isArray(input.parentEvidence)) upsertEvidence(db, parentTaskId, input.parentEvidence);
      if (Array.isArray(input.parentJobRefs)) upsertJobRefs(db, parentTaskId, input.parentJobRefs);

      let childWs;
      if (input.childWorkspace || input.childWorkspaceKey) {
        if (input.childWorkspace && opts.strictScope) {
          try {
            childWs = resolveTrustedScope(String(input.childWorkspace), String(input.childWorkspaceKey || ''), { requireVerified: true });
          } catch (err) {
            db.exec('ROLLBACK;');
            return envelope({ ok: false, code: err?.code || 'SCOPE_UNVERIFIED', data: { error: err?.message } });
          }
        } else {
          childWs = detectWorkspaceMeta(input.childWorkspace || '', input.childWorkspaceKey || '');
          if (childWs.probeStatus === 'workspace_mismatch') {
            db.exec('ROLLBACK;');
            return envelope({ ok: false, code: 'WORKSPACE_MISMATCH' });
          }
        }
      } else {
        childWs = {
          workspaceKey: parent.workspace_key,
          workspaceRef: parent.workspace_ref,
          rootStamp: parentTrustedRes.ws?.rootStamp || null,
          isGit: Boolean(parent.is_git),
          gitBranch: parent.git_branch,
          gitHead: parent.git_head,
        };
      }
      const cCursor = input.childCursor && typeof input.childCursor === 'object' ? { ...input.childCursor } : null;
      const cCursorToStore = childWs.rootStamp && !(cCursor && cCursor.rootStamp)
        ? { ...(cCursor || {}), rootStamp: childWs.rootStamp }
        : cCursor;

      db.prepare(`
        INSERT INTO tasks (
          task_id, parent_task_id, workspace_key, workspace_ref, git_branch, git_head, is_git,
          title, goal, episode_id, state, cursor_json, constraints_json, unresolved_json,
          next_action, pref_ref_json, consultations_json, summary_json, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, '[]', '[]', ?, '[]', '{}', NULL, 1, ?, ?)
      `).run(
        childId,
        parentTaskId,
        childWs.workspaceKey,
        childWs.workspaceRef,
        childWs.gitBranch,
        childWs.gitHead,
        childWs.isGit ? 1 : 0,
        input.childTitle || input.title ? redactText(input.childTitle || input.title) : '临时插曲',
        redactText(input.childGoal || input.goal || ''),
        input.episodeId ? String(input.episodeId) : 'E1',
        cCursorToStore ? JSON.stringify(cCursorToStore) : null,
        redactText(input.childNext || ''),
        ts,
        ts
      );
      if (Array.isArray(input.childEvidence)) upsertEvidence(db, childId, input.childEvidence);
      if (Array.isArray(input.childJobRefs)) upsertJobRefs(db, childId, input.childJobRefs);
      if (input.sessionKey) setFocus(db, input.sessionKey, childId);

      const updatedParent = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId));
      const child = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(childId));
      const res = envelope({
        ok: true,
        code: 'OK',
        data: {
          focus: childId,
          parent: updatedParent,
          task: child,
          crossProject: child.workspaceKey !== updatedParent.workspaceKey,
          stackDepth: getStackDepth(db, childId),
          submits: 0,
        },
      });
      saveOperation(db, input, childId, 'pause-branch', res, opScopeKey);
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function finishTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
    if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'finish', opScopeKey);
    if (prev) return prev;

    const taskId = input.taskId ? String(input.taskId) : '';
    if (!taskId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'taskId required' } });
    const trustedRes = getTrustedScopeIfProvided(input, sc, opts);
    if (!trustedRes.ok) return envelope({ ok: false, code: trustedRes.code, data: { error: trustedRes.error } });

    db.exec('BEGIN IMMEDIATE;');
    try {
      let row = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, taskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      let isCrossProjectChildReturn = false;
      if (!row && sc.scoped && !opts.strictScope) {
        const cand = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
        if (cand && cand.parent_task_id) {
          const candParent = db.prepare('SELECT workspace_key FROM tasks WHERE task_id = ?').get(cand.parent_task_id);
          if (candParent && candParent.workspace_key === sc.key) {
            row = cand;
            isCrossProjectChildReturn = true;
          }
        }
      }
      if (!row) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId } });
      }
      if (!isCrossProjectChildReturn) {
        const idCheck = verifyRowIdentityForWrite(row, trustedRes.ws, input);
        if (!idCheck.ok) {
          db.exec('ROLLBACK;');
          return envelope({ ok: false, code: idCheck.code, data: { taskId } });
        }
      }
      if (checkLeaseConflict(row, input.owner || null)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId, revision: row.revision } });
      }
      if (input.expectedRevision !== undefined && row.revision !== Number(input.expectedRevision)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'REVISION_CONFLICT',
          data: { taskId, revision: row.revision, lostUpdates: 0 },
        });
      }

      const ts = nowMs();
      const finalState = input.state === 'cancelled' ? 'cancelled' : 'done';
      // 仅向父任务回传脱敏结论，不携带调试日志全文
      const summary = {
        conclusion: redactText(input.conclusion || ''),
        changes: Array.isArray(input.changes) ? input.changes.map(redactText) : [],
        impact: redactText(input.impact || ''),
        openQuestions: Array.isArray(input.openQuestions) ? input.openQuestions.map(redactText) : [],
      };

      const upd = db.prepare(`
        UPDATE tasks SET state = ?, summary_json = ?, closed_at = ?, revision = revision + 1, updated_at = ?
        WHERE workspace_key = ? AND task_id = ? AND revision = ?
      `).run(finalState, JSON.stringify(summary), ts, ts, row.workspace_key, taskId, row.revision);
      if (Number(upd.changes) !== 1) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'REVISION_CONFLICT', data: { taskId, lostUpdates: 0 } });
      }

      // 将绑定在该任务上的 task 作用域偏好自动标记为失效（endEvent = task_finish）
      db.prepare(`
        UPDATE preferences SET enabled = 0, previous_revision = revision, revision = revision + 1
        WHERE scope = 'task' AND scope_ref = ? AND enabled = 1
      `).run(taskId);

      let nextFocus = null;
      let parentTask = null;
      let reconcile = {
        recheck: [], reuse: [], missing: [], unknown: [], completed: [], retrieved: [], uncertain: [], active: [],
        readOnlyReconcile: true, overwrites: 0, submits: 0, resubmits: 0,
      };
      if (row.parent_task_id) {
        const parentRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(row.parent_task_id);
        if (parentRow) {
          nextFocus = parentRow.task_id;
          parentTask = hydrateTask(db, parentRow);
          reconcile = reconcileTask(parentTask, {
            currentDigests: input.currentDigests, receipts: input.receipts, workspaceRoot: input.workspace,
          });
          const parentState = TERMINAL_STATES.has(parentRow.state) ? parentRow.state
            : reconcile.needsReview ? 'blocked' : reconcile.active.length ? 'waiting' : 'active';
          if (parentState !== parentRow.state) {
            if (checkLeaseConflict(parentRow, input.owner || null)) {
              db.exec('ROLLBACK;');
              return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId: parentRow.task_id, revision: parentRow.revision } });
            }
            const pUpd = db.prepare('UPDATE tasks SET state = ?, revision = revision + 1, updated_at = ? WHERE workspace_key = ? AND task_id = ? AND revision = ?')
              .run(parentState, ts, parentRow.workspace_key, parentRow.task_id, parentRow.revision);
            if (Number(pUpd.changes) !== 1) {
              db.exec('ROLLBACK;');
              return envelope({ ok: false, code: 'REVISION_CONFLICT', data: { taskId: parentRow.task_id, lostUpdates: 0 } });
            }
          }
          if (input.sessionKey) setFocus(db, input.sessionKey, nextFocus);
          parentTask = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(nextFocus));
        }
      }

      const closed = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
      const res = envelope({
        ok: true,
        code: 'OK',
        data: {
          closedTask: closed,
          focus: nextFocus,
          parent: parentTask,
          returnedSummary: summary,
          stackDepth: nextFocus ? getStackDepth(db, nextFocus) : 0,
          duplicateTransitions: 0,
          reconcile,
          retrieved: reconcile.retrieved.length === 1 ? reconcile.retrieved[0] : reconcile.retrieved,
          submits: 0,
          resubmits: 0,
        },
      });
      saveOperation(db, input, taskId, 'finish', res, opScopeKey);
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function resumeTask(input = {}, opts = {}) {
  const preview = input.activate === false;
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error, focus: null, focusChanges: 0, submits: 0 } });
  const trustedRes = getTrustedScopeIfProvided(input, sc, opts);
  if (!trustedRes.ok) return envelope({ ok: false, code: trustedRes.code, data: { error: trustedRes.error, focus: null, focusChanges: 0, submits: 0 } });
  const read = preview ? fn => withReadOnlyWorkDb(opts.dbPath, fn)
    : fn => withWorkDb({ create: false, dbPath: opts.dbPath }, fn);
  return read((db) => {
    if (!db) {
      return envelope({ ok: false, code: 'NO_STATE', data: { focusChanges: 0, submits: 0 } });
    }
    const sessionKey = input.sessionKey ? String(input.sessionKey).trim() : '';
    const explicitTaskId = input.taskId ? String(input.taskId).trim() : '';

    const key = sc.key || scopedKey(input);
    const scoped = Boolean(input.workspace || input.workspaceKey);
    if (!key) return envelope({ ok: false, code: 'WORKSPACE_MISMATCH', data: { focus: null, focusChanges: 0, submits: 0 } });
    let targetId = explicitTaskId;
    if (!targetId && sessionKey) {
      const f = db.prepare('SELECT task_id FROM session_focus WHERE session_key = ?').get(sessionKey);
      if (f && (!scoped || db.prepare('SELECT 1 FROM tasks WHERE task_id=? AND workspace_key=?').get(f.task_id, key))) {
        targetId = f.task_id;
      }
    }
    if (!targetId) {
      // 缺少会话键和句柄时，检查是否存在唯一未完成任务；多个任务必须要求用户选择，禁止猜焦点
      const activeRows = db.prepare(`
        SELECT task_id, title, state, is_git, git_branch, cursor_json, updated_at
        FROM tasks WHERE workspace_key = ? AND state IN ('active', 'paused', 'waiting', 'blocked')
        ORDER BY updated_at DESC, task_id ASC
      `).all(key).filter((r) => !trustedRes.ws || (Boolean(r.is_git) === trustedRes.ws.isGit && (r.git_branch || null) === (trustedRes.ws.gitBranch || null)));
      if (activeRows.length !== 1) {
        return envelope({
          ok: false,
          code: 'NEEDS_SELECTION',
          data: {
            candidates: activeRows.map((r) => ({
              taskId: r.task_id,
              title: r.title,
              state: r.state,
              cursor: parseJsonSafe(r.cursor_json, null),
            })),
            focusChanges: 0,
            submits: 0,
            resubmits: 0,
          },
        });
      }
      targetId = activeRows[0].task_id;
    }

    const row = scoped
      ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(key, targetId)
      : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(targetId);
    if (!row) {
      return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: targetId, focus: null, focusChanges: 0, submits: 0 } });
    }
    if (trustedRes.ws) {
      const idAssess = assessResumeIdentity(row, trustedRes.ws, input.expectedRevision);
      if (!idAssess.ok) {
        if (idAssess.code === 'LEGACY_REVIEW_REQUIRED' && preview) {
          // 预览允许继续返回旧卡状态
        } else if (idAssess.code === 'LEGACY_REVIEW_REQUIRED' && !opts.strictScope) {
          // 兼容旧 JS 调用无 rootStamp 任务
        } else {
          return envelope({ ok: false, code: idAssess.code, data: { taskId: targetId, focus: null, focusChanges: 0, submits: 0 } });
        }
      } else if (idAssess.headChanged && !preview && input.reviewedHead !== trustedRes.ws.gitHead) {
        return envelope({ ok: false, code: 'HEAD_CHANGED', data: { taskId: targetId, focus: null, focusChanges: 0, submits: 0 } });
      }
    } else if (input.expectedRevision !== undefined && row.revision !== Number(input.expectedRevision)) {
      return envelope({
        ok: false,
        code: 'REVISION_CONFLICT',
        data: { taskId: targetId, revision: row.revision, focus: null, lostUpdates: 0 },
      });
    }

    let task = hydrateTask(db, row);
    const reconcile = !db.readOnlyNewerSchema
      ? reconcileTask(task, {
          currentDigests: input.currentDigests || null,
          receipts: input.receipts || null,
          workspaceRoot: input.workspace || null,
        })
      : {
          recheck: [], reuse: [], missing: [], retrieved: [], uncertain: [], active: [], unknown: [], needsReview: true,
          readOnlyReconcile: true, overwrites: 0, submits: 0, resubmits: 0,
        };

    const headBlocked = Boolean(trustedRes.ws && trustedRes.ws.isGit && row.git_head && row.git_head !== trustedRes.ws.gitHead && input.reviewedHead !== trustedRes.ws.gitHead);
    const canActivate = !preview && !headBlocked && !reconcile.needsReview && !db.readOnlyNewerSchema
      && !TERMINAL_STATES.has(row.state) && row.state !== 'blocked'
      && !checkLeaseConflict(row, input.owner || null);
    const requiresExplicitUnblock = row.state === 'blocked';
    if (!preview && checkLeaseConflict(row, input.owner || null)) {
      return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId: targetId, revision: row.revision, focus: null, focusChanges: 0, submits: 0 } });
    }
    if (canActivate) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        if (['paused', 'waiting'].includes(row.state) && !reconcile.active.length) {
          const upd = db.prepare("UPDATE tasks SET state = 'active', revision = revision + 1, updated_at = ? WHERE workspace_key = ? AND task_id = ? AND revision = ?")
            .run(nowMs(), row.workspace_key, targetId, row.revision);
          if (Number(upd.changes) !== 1) {
            db.exec('ROLLBACK;');
            return envelope({ ok: false, code: 'REVISION_CONFLICT', data: { taskId: targetId, focus: null, focusChanges: 0, submits: 0 } });
          }
        }
        if (sessionKey) {
          setFocus(db, sessionKey, targetId);
        }
        db.exec('COMMIT;');
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    }
    task = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(row.workspace_key, targetId));

    const overallJobState = reconcile.uncertain.length > 0
      ? 'uncertain'
      : (row.state === 'blocked' || reconcile.needsReview) ? 'blocked'
        : (reconcile.active.length > 0 ? 'waiting' : (headBlocked ? 'recheck' : task.state));

    return envelope({
      ok: true,
      code: 'OK',
      data: {
        focus: canActivate ? task.taskId : null,
        preview, candidateTaskId: task.taskId,
        requiresExplicitUnblock,
        headChanged: Boolean(trustedRes.ws && row.git_head !== trustedRes.ws.gitHead),
        task,
        state: overallJobState,
        cursor: task.cursor,
        reconcile,
        readOnlyReconcile: true,
        retrieved: reconcile.retrieved.length === 1 ? reconcile.retrieved[0] : reconcile.retrieved,
        recheck: reconcile.recheck,
        reuse: reconcile.reuse,
        overwrites: 0,
        submits: 0,
        resubmits: 0,
      },
    });
  });
}

export function inspectTask(input = {}, opts = {}) {
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  return withReadOnlyWorkDb(opts.dbPath, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: null });
    const tid = String(input.taskId || '');
    const row = sc.scoped
      ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, tid)
      : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(tid);
    if (!row) return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: null });
    return envelope({ ok: true, code: 'OK', data: { task: hydrateTask(db, row) } });
  });
}

export function listTasks(input = {}, opts = {}) {
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: true });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'offset/limit 越界' } });
  }
  return withReadOnlyWorkDb(opts.dbPath, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { tasks: [], total: 0, offset, limit, more: false, complete: true } });
    const filterBranch = Boolean(sc.trusted && input.allBranches !== true);
    const total = sc.scoped
      ? filterBranch
        ? db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE workspace_key = ? AND is_git = ? AND git_branch IS ?').get(sc.key, Number(sc.trusted.isGit), sc.trusted.gitBranch).n
        : db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE workspace_key = ?').get(sc.key).n
      : db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
    const rows = sc.scoped
      ? filterBranch
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND is_git = ? AND git_branch IS ? ORDER BY updated_at DESC, task_id LIMIT ? OFFSET ?').all(sc.key, Number(sc.trusted.isGit), sc.trusted.gitBranch, limit, offset)
        : db.prepare('SELECT * FROM tasks WHERE workspace_key = ? ORDER BY updated_at DESC, task_id LIMIT ? OFFSET ?').all(sc.key, limit, offset)
      : db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC, task_id LIMIT ? OFFSET ?').all(limit, offset);
    const more = offset + rows.length < total;
    return envelope({
      ok: true,
      code: 'OK',
      data: { tasks: rows.map((r) => hydrateTask(db, r)), total, offset, limit, more, complete: !more },
    });
  });
}

export function buildShortHandoff(input = {}, opts = {}) {
  const res = inspectTask(input, opts);
  if (!res.ok) return res;
  const t = res.data.task;
  const rec = reconcileTask(t, { workspaceRoot: input.workspace || undefined });
  const oneLine = `${t.title || t.taskId} [${t.state}] · 位置=${JSON.stringify(redactObject(t.cursor || {}))} · 下一步=${t.next || '待定'}`;
  return envelope({
    ok: true,
    code: 'OK',
    data: {
      taskId: t.taskId,
      workspaceRef: redactText(t.workspaceRef || ''),
      sourceVersion: t.isGit ? { isGit: true, branch: t.gitBranch || null, head: t.gitHead || null } : { isGit: false, branch: null, head: null },
      recordedAt: t.updatedAt,
      needsReview: rec.needsReview,
      oneLine: redactText(oneLine),
      cursor: redactObject(t.cursor),
      next: t.next,
      unresolved: t.unresolved,
      revision: t.revision,
      updatedAt: t.updatedAt,
      constraints: t.constraints,
      evidence: t.evidence.map(({ ref, digest }) => ({ ref: redactText(ref), digest })),
      pendingJobs: rec.jobs.filter(j => !['retrieved', 'validated', 'adopted', 'discarded', 'failed', 'cancelled'].includes(j.state)),
      note: '短交接用于新会话恢复；未声称已自动清空既有对话历史',
    },
  });
}

export function purgeExpiredTasks(input = {}, opts = {}) {
  // v2 保守清理模式：严格校验参数、默认仅预演、不清理 trace_events
  if (opts.strictV2 || input.workspace !== undefined || input.apply === true || input.planId !== undefined || input.at !== undefined) {
    const allowedKeys = new Set(['workspace', 'finishedTaskDays', 'apply', 'planId', 'at', 'confirmUserAuthorized']);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => !allowedKeys.has(k))) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'purge 仅接受 workspace、finishedTaskDays 及受控执行参数，不支持按编号或事件清理。' } });
    }
    if (!input.workspace || typeof input.workspace !== 'string' || !path.isAbsolute(input.workspace)) {
      return envelope({ ok: false, code: 'SCOPE_REQUIRED', data: { error: 'purge 需要绝对路径 --workspace。' } });
    }
    const days = Object.hasOwn(input, 'finishedTaskDays') ? input.finishedTaskDays : 30;
    if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'finishedTaskDays 须为 1–3650 的整数。' } });
    }
    let scope;
    try {
      scope = resolveTrustedScope(input.workspace, '', { requireVerified: true });
    } catch (err) {
      return envelope({ ok: false, code: err?.code || 'SCOPE_UNVERIFIED', data: { error: err?.message } });
    }
    const now = opts.now ?? nowMs();
    const resolvedDb = resolveWorkDbPath(opts.dbPath);
    if (input.apply === true) {
      if (input.confirmUserAuthorized !== true && opts.confirmUserAuthorized !== true) {
        return envelope({ ok: false, code: 'AUTHORIZATION_REQUIRED', data: { error: '执行清理需要用户明确授权，摘要 planId 本身不是授权。' } });
      }
      return withWorkDb({ create: false, dbPath: resolvedDb }, (db) => {
        if (!db) return envelope({ ok: false, code: 'NO_STATE', data: { deletedTasks: 0 } });
        const w = ensureWritableDb(db);
        if (!w.ok) return envelope({ ok: false, code: w.code });
        let dbId;
        try { dbId = opts.dbIdentity || dbIdentityFor(resolvedDb); } catch { return envelope({ ok: false, code: 'DB_UNAVAILABLE' }); }
        const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
        const backupPath = opts.backupPath || `${resolvedDb}.purge-bak.${stamp}.sqlite`;
        try {
          const res = purgeApply(db, scope, { finishedTaskDays: days, planId: input.planId, at: input.at }, {
            now, dbIdentity: dbId, backupPath, backupFn: opts.backupFn, beforeDeleteHook: opts.beforeDeleteHook,
          });
          return envelope({ ok: res.ok, code: res.code, data: res.data });
        } catch (err) {
          return envelope({ ok: false, code: err?.code || 'PURGE_FAILED', data: { error: err?.message || String(err), deletedTasks: 0 } });
        }
      });
    }
    return withReadOnlyWorkDb(resolvedDb, (db) => {
      if (!db) return envelope({ ok: true, code: 'OK', data: { mode: 'preview', count: 0, days, at: now, planId: null, skipped: {} } });
      let dbId;
      try { dbId = opts.dbIdentity || dbIdentityFor(resolvedDb); } catch { return envelope({ ok: false, code: 'DB_UNAVAILABLE' }); }
      try {
        const preview = purgePreview(db, scope, { finishedTaskDays: days }, { now, dbIdentity: dbId });
        return envelope({ ok: true, code: 'OK', data: { mode: 'preview', ...preview } });
      } catch (err) {
        return envelope({ ok: false, code: err?.code || 'INVALID_INPUT', data: { error: err?.message || String(err) } });
      }
    });
  }

  // 已停用无范围旧 JS 跨项目直删与静默清事件逻辑，避免绕过保守清理保护。
  if (input.legacyAllowCrossProject !== true) {
    return envelope({ ok: false, code: 'SCOPE_REQUIRED', data: { error: 'purge 需要显式绝对路径 workspace，旧无范围清理分支已停用。' } });
  }
  const { finishedTaskDays = 30, eventDays = 14, now = nowMs(), deleteEvents = false } = input;
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { deletedTasks: 0, deletedEvents: 0 } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const taskCutoff = now - finishedTaskDays * 86400_000;
    const eventCutoff = new Date(now - eventDays * 86400_000).toISOString();

    const candidates = db.prepare(`
      SELECT task_id, workspace_key FROM tasks
      WHERE state IN ('done', 'cancelled') AND closed_at IS NOT NULL AND closed_at < ?
    `).all(taskCutoff);

    let deletedTasks = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const c of candidates) {
        const pendingJob = db.prepare(`
          SELECT 1 FROM task_job_refs
          WHERE task_id = ? AND state IN ('submit_intent', 'submitted', 'running', 'queued', 'uncertain', 'unknown', 'completed')
          LIMIT 1
        `).get(c.task_id);
        if (pendingJob) continue;
        db.prepare('DELETE FROM task_evidence WHERE task_id = ?').run(c.task_id);
        db.prepare('DELETE FROM task_job_refs WHERE task_id = ?').run(c.task_id);
        db.prepare('DELETE FROM task_operations WHERE task_id = ?').run(c.task_id);
        db.prepare('DELETE FROM tasks WHERE task_id = ?').run(c.task_id);
        deletedTasks += 1;
      }
      const evDel = deleteEvents === true
        ? db.prepare('DELETE FROM trace_events WHERE at_utc < ?').run(eventCutoff)
        : { changes: 0 };
      db.exec('COMMIT;');
      return envelope({
        ok: true,
        code: 'OK',
        data: { deletedTasks, deletedEvents: Number(evDel.changes || 0) },
      });
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function exportTasksSanitized(input = {}, opts = {}) {
  const actualOpts = (input && (input.dbPath || input.strictScope || input.configPath || input.env)) && !opts.dbPath
    ? input : opts;
  const actualInput = actualOpts === input ? {} : input;
  const offset = actualInput.offset === undefined ? 0 : Number(actualInput.offset);
  const limit = actualInput.limit === undefined ? 200 : Number(actualInput.limit);
  const listed = listTasks({ ...actualInput, offset, limit }, actualOpts);
  if (!listed.ok) return listed;
  return envelope({
    ok: true,
    code: 'OK',
    data: redactObject(listed.data),
  });
}

export function clearLocalIndex(opts = {}) {
  if (opts.strictV2) {
    if (opts.explicitDb !== true) {
      return envelope({
        ok: false,
        code: 'DB_REQUIRED',
        data: { error: 'task clear 必须显式传入 --db <路径>，避免误清空环境变量或默认工作库。' },
      });
    }
    if (opts.confirmClearAll !== true) {
      return withReadOnlyWorkDb(opts.dbPath, (db) => {
        const taskCount = db ? db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n : 0;
        return envelope({
          ok: false,
          code: 'CONFIRMATION_REQUIRED',
          data: {
            mode: 'preview',
            taskCount,
            hint: 'task clear 会清空整个工作库的任务索引（不支持按项目/编号过滤）。如确认执行，请显式传入 --db <路径> --confirm-clear-all --backup-confirmed。',
          },
        });
      });
    }
  }
  const resolvedDb = resolveWorkDbPath(opts.dbPath);
  return withWorkDb({ create: false, dbPath: resolvedDb }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { cleared: true, backupPath: null } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });
    let savedBackup = null;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = opts.backupPath || `${resolvedDb}.clear-bak.${stamp}.sqlite`;
      const backupFn = typeof opts.backupFn === 'function' ? opts.backupFn : backupSqliteConsistent;
      savedBackup = backupFn(db, backupPath);
      if (!savedBackup) {
        return envelope({ ok: false, code: 'BACKUP_FAILED', data: { cleared: false, error: '一致性备份未生成' } });
      }
    } catch (err) {
      return envelope({ ok: false, code: err?.code || 'BACKUP_FAILED', data: { cleared: false, error: err?.message || String(err) } });
    }
    db.exec('BEGIN IMMEDIATE;');
    try {
      const clearAt = nowMs();
      const cpMetaRows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'checkpoint:%'").all();
      const markInvalid = db.prepare('UPDATE meta SET value = ?, updated_at = ? WHERE key = ?');
      for (const mr of cpMetaRows) {
        let taskId = null;
        try {
          const parsed = JSON.parse(mr.value || '{}');
          taskId = parsed?.result?.taskId || parsed?.taskId || null;
        } catch {}
        markInvalid.run(
          JSON.stringify({ invalidated: true, reason: 'cleared', taskId, at: clearAt }),
          clearAt,
          mr.key,
        );
      }
      db.exec(`
        DELETE FROM task_operations;
        DELETE FROM task_evidence;
        DELETE FROM task_job_refs;
        DELETE FROM session_focus;
        DELETE FROM tasks;
      `);
      db.exec('COMMIT;');
      return envelope({ ok: true, code: 'OK', data: { cleared: true, backupPath: savedBackup } });
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      return envelope({ ok: false, code: err?.code || 'CLEAR_FAILED', data: { cleared: false, backupPath: savedBackup, error: err?.message || String(err) } });
    }
  });
}

export function handleTaskCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'start': return startTask(payload, opts);
    case 'branch': return branchTask(payload, opts);
    case 'pause-branch': return pauseAndBranchTask(payload, opts);
    case 'update': return updateTask(payload, opts);
    case 'pause': return pauseTask(payload, opts);
    case 'finish': return finishTask(payload, opts);
    case 'resume': return resumeTask(payload, opts);
    case 'preview': return resumeTask({
      ...payload, activate: false, workspace: payload.workspace || (payload.workspaceKey ? undefined : process.cwd()),
    }, opts);
    case 'reconcile': return resumeTask({ ...payload, activate: false }, opts);
    case 'inspect': return inspectTask(payload, opts);
    case 'list': return listTasks(payload, opts);
    case 'handoff': return buildShortHandoff(payload, opts);
    case 'export': return exportTasksSanitized(payload, opts);
    case 'purge': return purgeExpiredTasks(payload, opts);
    case 'clear': return clearLocalIndex({
      ...opts,
      explicitDb: opts.explicitDb === true,
      confirmClearAll: payload.confirmClearAll === true && payload.backupConfirmed === true,
    });
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'task', action } });
  }
}
