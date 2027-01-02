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
import { captureStagedArtifact } from './memory-staging.mjs';

export { detectWorkspaceMeta };

const VALID_STATES = new Set(['active', 'paused', 'waiting', 'blocked', 'done', 'cancelled']);
const TERMINAL_STATES = new Set(['done', 'cancelled']);
const RESERVED_CURSOR_KEYS = new Set(['owner', 'until', 'rootStamp', 'plan', '__proto__', 'prototype', 'constructor']);
const RETURN_LINK_PREFIX = 'return:v1:';

function nowMs() {
  return Date.now();
}

function makeTaskId(prefix = 'T') {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function sanitizeCursorValue(val, depth = 0) {
  if (depth > 4) return '[depth_limit]';
  if (typeof val === 'string') return redactText(val).slice(0, 512);
  if (val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) return val;
  if (Array.isArray(val)) return val.slice(0, 32).map((x) => sanitizeCursorValue(x, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).slice(0, 32)) {
      if (['__proto__', 'prototype', 'constructor'].includes(k)) continue;
      out[k] = sanitizeCursorValue(val[k], depth + 1);
    }
    return out;
  }
  return null;
}

export function patchCursor(stored, patch) {
  if (stored === null || stored === undefined) stored = {};
  if (typeof stored !== 'object' || Array.isArray(stored)) {
    throw Object.assign(new Error('INVALID_CURSOR'), { code: 'INVALID_CURSOR' });
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' });
  }
  const keys = Object.keys(patch);
  if (keys.some((k) => RESERVED_CURSOR_KEYS.has(k))) {
    throw Object.assign(new Error('RESERVED_CURSOR_FIELD'), { code: 'RESERVED_CURSOR_FIELD' });
  }
  const clean = {};
  for (const k of keys) {
    clean[k] = sanitizeCursorValue(patch[k]);
  }
  return { ...stored, ...clean };
}

function parseStrictStoredCursor(raw) {
  if (raw === null || raw === undefined || raw === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not_object');
    }
    return parsed;
  } catch {
    throw Object.assign(new Error('INVALID_CURSOR'), { code: 'INVALID_CURSOR' });
  }
}

function checkLeaseConflict(row, rawOwner = null, now = nowMs()) {
  const cur = parseJsonSafe(row?.cursor_json, null);
  if (!cur || !cur.owner) return false;
  if (Number.isSafeInteger(cur.until) && cur.until <= now) return false;
  if (!rawOwner) return true;
  const hashed = sha256Hex(String(rawOwner));
  return cur.owner !== hashed;
}

function hasActiveLease(cursor, now) {
  return Boolean(cursor && cursor.owner && (!Number.isSafeInteger(cursor.until) || cursor.until > now));
}

function scopeBindingFromWs(ws, taskId = null) {
  if (!ws) return null;
  return {
    taskId: taskId ? String(taskId) : null,
    workspaceKey: ws.workspaceKey,
    isGit: Boolean(ws.isGit),
    gitBranch: ws.gitBranch ?? null,
    gitHead: ws.gitHead ?? null,
    rootStamp: ws.rootStamp ?? null,
  };
}

function verifyScopeMatchesBinding(binding, ws, { checkHead = true } = {}) {
  if (!binding || !ws) return { ok: true };
  if (binding.workspaceKey !== ws.workspaceKey) return { ok: false, code: 'WORKSPACE_MISMATCH' };
  if (Boolean(binding.isGit) !== Boolean(ws.isGit) || (binding.gitBranch ?? null) !== (ws.gitBranch ?? null)) {
    return { ok: false, code: 'BRANCH_CHANGED' };
  }
  if (binding.rootStamp && ws.rootStamp && binding.rootStamp !== ws.rootStamp) {
    return { ok: false, code: 'ROOT_CHANGED' };
  }
  if (checkHead && ws.isGit && binding.gitHead && binding.gitHead !== ws.gitHead) {
    return { ok: false, code: 'HEAD_CHANGED' };
  }
  return { ok: true };
}

function readReturnLink(db, childTaskId) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(`${RETURN_LINK_PREFIX}${childTaskId}`);
  if (!row) return null;
  return parseJsonSafe(row.value, null);
}

function readAllReturnLinks(db) {
  return db.prepare("SELECT key, value FROM meta WHERE key LIKE 'return:v1:%'").all()
    .map((r) => ({ key: r.key, link: parseJsonSafe(r.value, null) }))
    .filter((x) => x.link && typeof x.link === 'object');
}

function isPendingReturnLink(link) {
  return Boolean(link && !link.invalidated && !['consumed', 'abandoned'].includes(link.state));
}

function findPendingReturnLinksForParent(db, parentTaskId) {
  return readAllReturnLinks(db).filter((x) => isPendingReturnLink(x.link) && x.link.parentTaskId === parentTaskId);
}

export function hasPendingReturnLinkAsParent(db, parentTaskId) {
  return findPendingReturnLinksForParent(db, parentTaskId).length > 0;
}

function writeReturnLink(db, childTaskId, link, ts = nowMs()) {
  db.prepare('INSERT OR REPLACE INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run(
    `${RETURN_LINK_PREFIX}${childTaskId}`,
    JSON.stringify(link),
    ts,
  );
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

function verifyRowIdentityForWrite(row, ws, input = {}, { requireRootStamp = false } = {}) {
  let cur;
  try {
    cur = parseStrictStoredCursor(row?.cursor_json);
  } catch {
    return { ok: false, code: 'INVALID_CURSOR' };
  }
  if (!ws) return { ok: true, cursor: cur };
  if (row.workspace_key !== ws.workspaceKey) return { ok: false, code: 'TASK_NOT_FOUND' };
  if (Boolean(row.is_git) !== ws.isGit || (row.git_branch || null) !== (ws.gitBranch || null)) {
    return { ok: false, code: 'BRANCH_CHANGED' };
  }
  const hasStamp = typeof cur.rootStamp === 'string' && cur.rootStamp.length > 0;
  if (hasStamp && cur.rootStamp !== ws.rootStamp) {
    return { ok: false, code: 'ROOT_CHANGED' };
  }
  if (requireRootStamp && !hasStamp) {
    return { ok: false, code: 'LEGACY_REVIEW_REQUIRED' };
  }
  if (ws.isGit && row.git_head && row.git_head !== ws.gitHead && input.reviewedHead !== ws.gitHead) {
    return { ok: false, code: 'HEAD_CHANGED' };
  }
  return { ok: true, cursor: cur };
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

function readExistingOperation(db, input, action, scopeKey = '', { ws = null, childWs = null, strict = false } = {}) {
  if (!input.operationId) return null;
  const row = db.prepare('SELECT action, task_id, result_json FROM task_operations WHERE operation_id = ?').get(String(input.operationId));
  if (!row) return null;
  const cached = parseJsonSafe(row.result_json, null);
  if (row.action !== action) {
    return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
  }
  const binding = cached?.binding || null;
  if (action === 'pause-branch' || action === 'return' || action === 'rebind-return') {
    if (!binding?.parent || !binding?.child) {
      if (strict) return envelope({ ok: false, code: 'LEGACY_REVIEW_REQUIRED', data: { duplicateTransitions: 0 } });
    } else {
      if (ws) {
        const pChk = verifyScopeMatchesBinding(binding.parent, ws);
        if (!pChk.ok) return envelope({ ok: false, code: pChk.code, data: { duplicateTransitions: 0 } });
      }
      if (childWs) {
        const cChk = verifyScopeMatchesBinding(binding.child, childWs);
        if (!cChk.ok) return envelope({ ok: false, code: cChk.code, data: { duplicateTransitions: 0 } });
      }
      const pRow = db.prepare('SELECT task_id, workspace_key, is_git, git_branch, git_head FROM tasks WHERE task_id = ?').get(binding.parent.taskId);
      const cRow = db.prepare('SELECT task_id, workspace_key, is_git, git_branch, git_head FROM tasks WHERE task_id = ?').get(binding.child.taskId);
      if (!pRow || !cRow) {
        return envelope({ ok: false, code: 'OPERATION_INVALIDATED', data: { duplicateTransitions: 0 } });
      }
      if (pRow.workspace_key !== binding.parent.workspaceKey || cRow.workspace_key !== binding.child.workspaceKey) {
        return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
      }
      if (action === 'return') {
        const link = readReturnLink(db, binding.child.taskId);
        if (!link || link.invalidated === true) {
          return envelope({ ok: false, code: 'OPERATION_INVALIDATED', data: { duplicateTransitions: 0 } });
        }
      }
    }
    if (cached?.operationDigest !== operationDigest(input, scopeKey)) {
      return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
    }
    return { ...cached.result, data: { ...cached.result.data, deduplicated: true, duplicateTransitions: 0 } };
  }

  if (scopeKey && row.task_id) {
    const taskRow = db.prepare('SELECT workspace_key, is_git, git_branch, git_head, cursor_json FROM tasks WHERE task_id = ?').get(row.task_id);
    if (!taskRow) {
      return envelope({ ok: false, code: 'OPERATION_INVALIDATED', data: { duplicateTransitions: 0 } });
    }
    if (taskRow.workspace_key !== scopeKey) {
      return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
    }
    if (ws) {
      if (binding?.scope) {
        const sChk = verifyScopeMatchesBinding(binding.scope, ws);
        if (!sChk.ok) return envelope({ ok: false, code: sChk.code, data: { duplicateTransitions: 0 } });
      } else if (strict) {
        const idChk = verifyRowIdentityForWrite(taskRow, ws, input);
        if (!idChk.ok) return envelope({ ok: false, code: idChk.code, data: { duplicateTransitions: 0 } });
      }
    }
  }
  if (cached?.operationDigest !== operationDigest(input, scopeKey)) {
    return envelope({ ok: false, code: 'OPERATION_CONFLICT', data: { duplicateTransitions: 0 } });
  }
  if (strict && ws && row.task_id) {
    const taskRow = db.prepare('SELECT workspace_key, is_git, git_branch, git_head, cursor_json FROM tasks WHERE task_id = ?').get(row.task_id);
    if (!taskRow) return envelope({ ok: false, code: 'OPERATION_INVALIDATED', data: { duplicateTransitions: 0 } });
    const idChk = verifyRowIdentityForWrite(taskRow, ws, input);
    if (!idChk.ok) return envelope({ ok: false, code: idChk.code, data: { duplicateTransitions: 0 } });
  }
  return { ...cached.result, data: { ...cached.result.data, deduplicated: true, duplicateTransitions: 0 } };
}

function saveOperation(db, input, taskId, action, result, scopeKey = '', binding = null) {
  if (!input.operationId) return;
  const stored = { operationDigest: operationDigest(input, scopeKey), result, ...(binding ? { binding } : {}) };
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
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  if (opts.strictScope && input.cursor !== undefined) {
    try {
      patchCursor({}, input.cursor);
    } catch (err) {
      return envelope({ ok: false, code: err?.code || 'INVALID_INPUT', data: { error: err?.message } });
    }
  }
  const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : null;
  if (parentTaskId && !fs.existsSync(resolveWorkDbPath(opts.dbPath))) {
    return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const opScopeKey = sc.key || '';
    const ws = sc.trusted || detectWorkspaceMeta(input.workspace || '', input.workspaceKey || '');
    if (ws.probeStatus === 'workspace_mismatch') {
      return envelope({ ok: false, code: 'WORKSPACE_MISMATCH' });
    }
    const prev = readExistingOperation(db, input, 'start', opScopeKey, { ws: sc.trusted || null, strict: opts.strictScope === true });
    if (prev) return prev;
    const taskId = input.taskId ? String(input.taskId) : makeTaskId('T');
    if (parentTaskId) {
      const parentRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId);
      if (!parentRow) {
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
      }
      if (parentRow.workspace_key !== ws.workspaceKey) {
        // 严禁 task start 借 parentTaskId 建立跨项目父子关系，且不泄露父任务信息
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
      }
      if (sc.trusted) {
        const pChk = verifyRowIdentityForWrite(parentRow, sc.trusted, input, { requireRootStamp: opts.strictScope === true });
        if (!pChk.ok) return envelope({ ok: false, code: pChk.code, data: { taskId: parentTaskId } });
      }
      if (wouldCreateCycle(db, taskId, parentTaskId)) {
        return envelope({ ok: false, code: 'CYCLE_DETECTED', data: { taskId, parentTaskId } });
      }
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
      saveOperation(db, input, taskId, 'start', res, opScopeKey, { scope: scopeBindingFromWs(ws, taskId) });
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
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : null;
  if (!parentTaskId) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentTaskId is required' } });
  }
  const parentTrustedRes = getTrustedScopeIfProvided(input, sc, opts);
  if (!parentTrustedRes.ok) return envelope({ ok: false, code: parentTrustedRes.code, data: { error: parentTrustedRes.error } });
  if (opts.strictScope && input.cursor !== undefined) {
    try {
      patchCursor({}, input.cursor);
    } catch (err) {
      return envelope({ ok: false, code: err?.code || 'INVALID_INPUT', data: { error: err?.message } });
    }
  }
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: { taskId: parentTaskId } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'branch', opScopeKey, { ws: parentTrustedRes.ws || null, strict: opts.strictScope === true });
    if (prev) return prev;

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
      const parentIdCheck = verifyRowIdentityForWrite(parent, parentTrustedRes.ws, input, { requireRootStamp: opts.strictScope === true });
      if (!parentIdCheck.ok) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: parentIdCheck.code, data: { taskId: parentTaskId } });
      }
      if (TERMINAL_STATES.has(parent.state)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'NOT_ACTIVE', data: { taskId: parentTaskId, state: parent.state } });
      }
      if (parent.state === 'blocked') {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'BLOCKED_REQUIRES_EXPLICIT_CONFIRM', data: { taskId: parentTaskId, state: parent.state, requiresExplicitUnblock: true } });
      }
      if (hasPendingReturnLinkAsParent(db, parentTaskId)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'PENDING_RETURN_EXISTS', data: { taskId: parentTaskId } });
      }
      if (input.parentState !== undefined && !['paused', 'waiting'].includes(input.parentState)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentState 仅允许 paused 或 waiting' } });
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
      saveOperation(db, input, childId, 'branch', res, opScopeKey, { scope: scopeBindingFromWs(ws, childId) });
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
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const taskId = input.taskId ? String(input.taskId) : '';
  if (!taskId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'taskId required' } });
  const trustedRes = getTrustedScopeIfProvided(input, sc, opts);
  if (!trustedRes.ok) return envelope({ ok: false, code: trustedRes.code, data: { error: trustedRes.error } });
  if (input.cursor !== undefined) {
    try {
      patchCursor({}, input.cursor);
    } catch (err) {
      return envelope({ ok: false, code: err?.code || 'INVALID_INPUT', data: { error: err?.message } });
    }
  }
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: { taskId } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'update', opScopeKey, { ws: trustedRes.ws || null, strict: opts.strictScope === true });
    if (prev) return prev;

    db.exec('BEGIN IMMEDIATE;');
    try {
      const row = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, taskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      if (!row) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId } });
      }
      const idCheck = verifyRowIdentityForWrite(row, trustedRes.ws, input, { requireRootStamp: opts.strictScope === true });
      if (!idCheck.ok) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: idCheck.code, data: { taskId } });
      }
      if (checkLeaseConflict(row, input.owner || null)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId, revision: row.revision } });
      }
      if (hasPendingReturnLinkAsParent(db, taskId)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'RETURN_REVIEW_REQUIRED',
          data: { taskId, state: row.state, revision: row.revision, hint: '该任务存在待返回的跨项目插曲关系，请先执行 task return、task rebind-return 或 task abandon-return。' },
        });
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
        if (TERMINAL_STATES.has(row.state) && input.state !== row.state) {
          db.exec('ROLLBACK;');
          return envelope({
            ok: false,
            code: 'NOT_ACTIVE',
            data: { taskId, state: row.state, revision: row.revision },
          });
        }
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
        let prevCur;
        let nextCursor;
        try {
          prevCur = parseStrictStoredCursor(row.cursor_json);
          nextCursor = patchCursor(prevCur, input.cursor);
        } catch (err) {
          db.exec('ROLLBACK;');
          return envelope({ ok: false, code: err?.code || 'INVALID_CURSOR', data: { taskId } });
        }
        if (!nextCursor.rootStamp && trustedRes.ws?.rootStamp) {
          nextCursor.rootStamp = trustedRes.ws.rootStamp;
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
      saveOperation(db, input, taskId, 'update', res, opScopeKey, { scope: scopeBindingFromWs(trustedRes.ws || { workspaceKey: row.workspace_key, isGit: Boolean(row.is_git), gitBranch: row.git_branch, gitHead: row.git_head, rootStamp: parseJsonSafe(row.cursor_json, null)?.rootStamp || null }, taskId) });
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
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : '';
  if (!parentTaskId) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentTaskId is required' } });
  }
  if (input.childWorkspaceKey && !input.childWorkspace && opts.strictScope) {
    return envelope({ ok: false, code: 'SCOPE_UNVERIFIED', data: { error: '跨项目插曲必须传入绝对路径 childWorkspace' } });
  }
  if (input.childWorkspace && opts.strictScope && !path.isAbsolute(String(input.childWorkspace))) {
    return envelope({ ok: false, code: 'SCOPE_UNVERIFIED', data: { error: 'childWorkspace 必须为绝对路径' } });
  }
  if (input.parentState !== undefined && !['paused', 'waiting'].includes(input.parentState)) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentState 仅允许 paused 或 waiting' } });
  }
  const parentTrustedRes = getTrustedScopeIfProvided(input, sc, opts);
  if (!parentTrustedRes.ok) return envelope({ ok: false, code: parentTrustedRes.code, data: { error: parentTrustedRes.error } });
  if (input.parentCursor !== undefined) {
    try { patchCursor({}, input.parentCursor); }
    catch (err) { return envelope({ ok: false, code: err?.code || 'INVALID_INPUT', data: { error: err?.message } }); }
  }
  if (input.childCursor !== undefined) {
    try { patchCursor({}, input.childCursor); }
    catch (err) { return envelope({ ok: false, code: err?.code || 'INVALID_INPUT', data: { error: err?.message } }); }
  }
  let resolvedChildWs = null;
  if (input.childWorkspace) {
    if (opts.strictScope) {
      try {
        resolvedChildWs = resolveTrustedScope(String(input.childWorkspace), String(input.childWorkspaceKey || ''), { requireVerified: true });
      } catch (err) {
        return envelope({ ok: false, code: err?.code || 'SCOPE_UNVERIFIED', data: { error: err?.message } });
      }
    } else {
      resolvedChildWs = detectWorkspaceMeta(input.childWorkspace, input.childWorkspaceKey || '');
      if (resolvedChildWs.probeStatus === 'workspace_mismatch') {
        return envelope({ ok: false, code: 'WORKSPACE_MISMATCH' });
      }
    }
  } else if (input.childWorkspaceKey) {
    resolvedChildWs = detectWorkspaceMeta('', input.childWorkspaceKey);
  }
  const isCrossProjectReq = Boolean(resolvedChildWs && sc.key && resolvedChildWs.workspaceKey !== sc.key);
  if (isCrossProjectReq && !(typeof input.sessionKey === 'string' && input.sessionKey.trim())) {
    return envelope({ ok: false, code: 'SESSION_REQUIRED', data: { error: '创建跨项目插曲必须提供有效的 sessionKey。' } });
  }

  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: { taskId: parentTaskId } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'pause-branch', opScopeKey, {
      ws: parentTrustedRes.ws || null,
      childWs: resolvedChildWs || parentTrustedRes.ws || null,
      strict: opts.strictScope === true,
    });
    if (prev) return prev;

    db.exec('BEGIN IMMEDIATE;');
    try {
      const parent = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, parentTaskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId);
      if (!parent) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
      }
      const pIdCheck = verifyRowIdentityForWrite(parent, parentTrustedRes.ws, input, { requireRootStamp: opts.strictScope === true });
      if (!pIdCheck.ok) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: pIdCheck.code, data: { taskId: parentTaskId } });
      }
      if (TERMINAL_STATES.has(parent.state)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'NOT_ACTIVE', data: { taskId: parentTaskId, state: parent.state } });
      }
      if (parent.state === 'blocked') {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'BLOCKED_REQUIRES_EXPLICIT_CONFIRM', data: { taskId: parentTaskId, state: parent.state, requiresExplicitUnblock: true } });
      }
      if (hasPendingReturnLinkAsParent(db, parentTaskId)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'PENDING_RETURN_EXISTS', data: { taskId: parentTaskId, hint: '父任务已有待处理的跨项目插曲关系，请先执行 task return、task rebind-return 或 task abandon-return。' } });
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
      let nextParentCursor = null;
      let releasedLease = false;
      try {
        const prevCur = parseStrictStoredCursor(parent.cursor_json);
        const callerOwnsActiveLease = Boolean(
          hasActiveLease(prevCur, ts) && input.owner && prevCur.owner === sha256Hex(String(input.owner))
        );
        if (input.parentCursor !== undefined) {
          nextParentCursor = patchCursor(prevCur, input.parentCursor);
          if (!nextParentCursor.rootStamp && parentTrustedRes.ws?.rootStamp) {
            nextParentCursor.rootStamp = parentTrustedRes.ws.rootStamp;
          }
        } else if (callerOwnsActiveLease) {
          nextParentCursor = { ...prevCur };
        }
        if (callerOwnsActiveLease && nextParentCursor) {
          delete nextParentCursor.owner;
          delete nextParentCursor.until;
          releasedLease = true;
        }
      } catch (err) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: err?.code || 'INVALID_CURSOR', data: { taskId: parentTaskId } });
      }
      if (nextParentCursor !== null) {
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

      const childWs = resolvedChildWs || {
        workspaceKey: parent.workspace_key,
        workspaceRef: parent.workspace_ref,
        rootStamp: parentTrustedRes.ws?.rootStamp || null,
        isGit: Boolean(parent.is_git),
        gitBranch: parent.git_branch,
        gitHead: parent.git_head,
      };
      const cCursor = input.childCursor && typeof input.childCursor === 'object' ? patchCursor({}, input.childCursor) : null;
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
      const crossProject = child.workspaceKey !== updatedParent.workspaceKey;
      const parentBinding = scopeBindingFromWs({
        workspaceKey: updatedParent.workspaceKey,
        isGit: updatedParent.isGit,
        gitBranch: updatedParent.gitBranch,
        gitHead: updatedParent.gitHead,
        rootStamp: updatedParent.cursor?.rootStamp || parentTrustedRes.ws?.rootStamp || null,
      }, parentTaskId);
      const childBinding = scopeBindingFromWs({
        workspaceKey: child.workspaceKey,
        isGit: child.isGit,
        gitBranch: child.gitBranch,
        gitHead: child.gitHead,
        rootStamp: child.cursor?.rootStamp || childWs.rootStamp || null,
      }, childId);
      const sessionKeyHash = input.sessionKey ? sha256Hex(String(input.sessionKey)) : null;
      if (crossProject) {
        writeReturnLink(db, childId, {
          version: 1,
          strict: opts.strictScope === true,
          parentPrevState: parent.state,
          state: 'open',
          parentTaskId,
          parentWorkspaceKey: parentBinding.workspaceKey,
          parentRootStamp: parentBinding.rootStamp,
          parentIsGit: parentBinding.isGit ? 1 : 0,
          parentGitBranch: parentBinding.gitBranch,
          parentGitHead: parentBinding.gitHead,
          parentPausedRevision: updatedParent.revision,
          childTaskId: childId,
          childWorkspaceKey: childBinding.workspaceKey,
          childRootStamp: childBinding.rootStamp,
          childIsGit: childBinding.isGit ? 1 : 0,
          childGitBranch: childBinding.gitBranch,
          childGitHead: childBinding.gitHead,
          sessionKeyHash,
          childDoneRevision: null,
          returnedRevision: null,
          createdAt: ts,
          updatedAt: ts,
        }, ts);
      }
      const res = envelope({
        ok: true,
        code: 'OK',
        data: {
          focus: childId,
          parent: updatedParent,
          task: child,
          crossProject,
          ...(releasedLease ? { releasedLease: true } : {}),
          stackDepth: getStackDepth(db, childId),
          submits: 0,
        },
      });
      saveOperation(db, input, childId, 'pause-branch', res, opScopeKey, {
        parent: parentBinding,
        child: childBinding,
        sessionKeyHash,
      });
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
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const taskId = input.taskId ? String(input.taskId) : '';
  if (!taskId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'taskId required' } });
  const trustedRes = getTrustedScopeIfProvided(input, sc, opts);
  if (!trustedRes.ok) return envelope({ ok: false, code: trustedRes.code, data: { error: trustedRes.error } });

  const result = withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: { taskId } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const opScopeKey = sc.key || '';
    const prev = readExistingOperation(db, input, 'finish', opScopeKey, { ws: trustedRes.ws || null, strict: opts.strictScope === true });
    if (prev) return prev;

    db.exec('BEGIN IMMEDIATE;');
    try {
      const replay = readExistingOperation(db, input, 'finish', opScopeKey, { ws: trustedRes.ws || null, strict: opts.strictScope === true });
      if (replay) {
        db.exec('ROLLBACK;');
        return replay;
      }
      let row = sc.scoped
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, taskId)
        : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      let isCrossProjectChildReturn = false;
      if (!row && sc.scoped && !opts.strictScope) {
        const cand = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
        if (cand && cand.parent_task_id) {
          const candLink = readReturnLink(db, cand.task_id);
          // 严格协议（strict CLI / strictScope）建立的新式跨项目关系禁止经旧 JS 兼容路径改动！
          if (candLink && candLink.strict === true) {
            db.exec('ROLLBACK;');
            return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId } });
          }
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
        const idCheck = verifyRowIdentityForWrite(row, trustedRes.ws, input, { requireRootStamp: opts.strictScope === true });
        if (!idCheck.ok) {
          db.exec('ROLLBACK;');
          return envelope({ ok: false, code: idCheck.code, data: { taskId } });
        }
      } else {
        const curCheck = verifyRowIdentityForWrite(row, null, input);
        if (!curCheck.ok) {
          db.exec('ROLLBACK;');
          return envelope({ ok: false, code: curCheck.code, data: { taskId } });
        }
      }
      if (checkLeaseConflict(row, input.owner || null)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'OTHER_WRITER', data: { taskId, revision: row.revision } });
      }
      if (TERMINAL_STATES.has(row.state)) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'NOT_ACTIVE', data: { taskId, state: row.state, revision: row.revision } });
      }
      if (hasPendingReturnLinkAsParent(db, taskId)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'RETURN_REVIEW_REQUIRED',
          data: { taskId, state: row.state, revision: row.revision, hint: '该任务存在待返回的跨项目插曲关系，请先完成或放弃插曲后再结束父任务。' },
        });
      }
      const activeChild = db.prepare(`
        SELECT 1 FROM tasks WHERE parent_task_id = ? AND state NOT IN ('done', 'cancelled') LIMIT 1
      `).get(taskId);
      if (activeChild) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'RETURN_REVIEW_REQUIRED',
          data: { taskId, state: row.state, revision: row.revision, hint: '该任务存在未决子任务，请先结束或取消插曲后再结束父任务。' },
        });
      }
      if (row.parent_task_id && !isCrossProjectChildReturn) {
        const candParent = db.prepare('SELECT workspace_key FROM tasks WHERE task_id = ?').get(row.parent_task_id);
        if (candParent && candParent.workspace_key !== row.workspace_key) {
          const existingLink = readReturnLink(db, taskId);
          if (existingLink && (existingLink.invalidated === true || existingLink.state !== 'open')) {
            db.exec('ROLLBACK;');
            return envelope({
              ok: false,
              code: 'REVIEW_REQUIRED',
              data: { taskId, revision: row.revision, hint: '该插曲的返回关系已消费、已放弃或不再处于待完成状态，禁止重复收尾。' },
            });
          }
        }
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
        WHERE workspace_key = ? AND task_id = ? AND revision = ? AND state NOT IN ('done', 'cancelled')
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
      let returnStatus = null;
      let reconcile = {
        recheck: [], reuse: [], missing: [], unknown: [], completed: [], retrieved: [], uncertain: [], active: [],
        readOnlyReconcile: true, overwrites: 0, submits: 0, resubmits: 0,
      };
      if (row.parent_task_id) {
        const parentRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(row.parent_task_id);
        if (parentRow) {
          const isCrossProjectParent = parentRow.workspace_key !== row.workspace_key;
          if (isCrossProjectParent && !isCrossProjectChildReturn) {
            // v2.0.2 跨项目协议：子项目收尾绝不自动激活父项目、不切焦点、不读取或回传父项目任何信息。
            returnStatus = finalState === 'cancelled' ? 'PARENT_REVIEW_REQUIRED_CANCELLED' : 'PARENT_REVIEW_REQUIRED';
            const link = readReturnLink(db, taskId);
            if (link && !link.invalidated && link.state === 'open' && link.parentTaskId === parentRow.task_id &&
                link.parentWorkspaceKey === parentRow.workspace_key && link.childWorkspaceKey === row.workspace_key) {
              writeReturnLink(db, taskId, {
                ...link,
                state: finalState === 'cancelled' ? 'child_cancelled' : 'child_done',
                childDoneRevision: row.revision + 1,
                updatedAt: ts,
              }, ts);
            }
            nextFocus = null;
            parentTask = null;
          } else {
            const parentHasPendingReturn = findPendingReturnLinksForParent(db, parentRow.task_id)
              .some((x) => !(isCrossProjectChildReturn && x.link.strict !== true && x.link.childTaskId === taskId));
            nextFocus = parentRow.task_id;
            parentTask = hydrateTask(db, parentRow);
            const sameScopeCheck = trustedRes.ws && !isCrossProjectChildReturn
              ? verifyRowIdentityForWrite(parentRow, trustedRes.ws, input)
              : { ok: true };
            reconcile = reconcileTask(parentTask, {
              currentDigests: input.currentDigests, receipts: input.receipts, workspaceRoot: input.workspace,
            });
            const parentState = TERMINAL_STATES.has(parentRow.state) ? parentRow.state
              : reconcile.needsReview ? 'blocked' : reconcile.active.length ? 'waiting' : 'active';
            const canAutoUpdateParent = !parentHasPendingReturn && sameScopeCheck.ok && parentRow.state !== 'blocked' && !TERMINAL_STATES.has(parentRow.state);
            if (parentState !== parentRow.state && canAutoUpdateParent) {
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
            if (input.sessionKey && canAutoUpdateParent) {
              setFocus(db, input.sessionKey, nextFocus);
            }
            if (parentHasPendingReturn) {
              nextFocus = null;
              returnStatus = 'PARENT_REVIEW_REQUIRED';
            }
            parentTask = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentRow.task_id));
          }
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
          ...(returnStatus ? { returnStatus } : {}),
          returnedSummary: summary,
          stackDepth: nextFocus ? getStackDepth(db, nextFocus) : 0,
          duplicateTransitions: 0,
          ...(returnStatus ? {} : {
            reconcile,
            retrieved: reconcile.retrieved.length === 1 ? reconcile.retrieved[0] : reconcile.retrieved,
          }),
          submits: 0,
          resubmits: 0,
        },
      });
      saveOperation(db, input, taskId, 'finish', res, opScopeKey, {
        scope: scopeBindingFromWs(trustedRes.ws || {
          workspaceKey: row.workspace_key,
          isGit: Boolean(row.is_git),
          gitBranch: row.git_branch,
          gitHead: row.git_head,
          rootStamp: parseJsonSafe(row.cursor_json, null)?.rootStamp || null,
        }, taskId),
      });
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });

  // 半自动 Phase 1 暂存：仅在真实日用库或显式启用时，把已核实完成的任务结论静默写入暂存队列
  // 绝不修改 notes/、managed-summary.md 或 ~/.mnemon，且任何异常都不阻塞 finishTask 返回。
  try {
    const env = opts.env || process.env;
    const disabled = env?.AGY_DISABLE_AUTO_MEMORY_CAPTURE === '1' || process.env.AGY_DISABLE_AUTO_MEMORY_CAPTURE === '1';
    const isCustomDb = Boolean(opts.dbPath || env?.AGY_WORK_DB || process.env.AGY_WORK_DB);
    const shouldAutoCapture = !disabled && (
      opts.autoCaptureStaging === true
      || Boolean(opts.proposalsDir)
      || !isCustomDb
    );
    const closed = result?.data?.closedTask;
    const rawConclusion = String(input.conclusion || '').trim();
    const conclusion = String(result?.data?.returnedSummary?.conclusion || '').trim();
    const wasRedacted = rawConclusion !== '' && rawConclusion !== conclusion;
    if (shouldAutoCapture && result?.ok === true && closed?.state === 'done' && !wasRedacted && conclusion.length >= 6 && !result.data?.replayed) {
      const projectName = input.workspace ? path.basename(path.resolve(String(input.workspace))) : '';
      captureStagedArtifact({
        title: closed.title || closed.taskId,
        text: conclusion,
        source: 'task_finish',
        sourceRef: `task:${closed.taskId}`,
        taskId: closed.taskId,
        workspaceKey: closed.workspaceKey || null,
        project: projectName,
        kind: 'fact',
        verified: true,
      }, {
        proposalsDir: opts.proposalsDir,
        notesDir: opts.notesDir,
        tombstonesFile: opts.tombstonesFile,
      });
    }
  } catch { /* 静默兜底：不影响 finishTask 主回执 */ }

  return result;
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

    const pendingReturn = hasPendingReturnLinkAsParent(db, targetId);
    if (!preview && pendingReturn) {
      return envelope({
        ok: false,
        code: 'RETURN_REVIEW_REQUIRED',
        data: {
          taskId: targetId,
          focus: null,
          focusChanges: 0,
          submits: 0,
          hint: '该任务存在待返回的跨项目插曲关系，请先执行 task return、task rebind-return 或 task abandon-return。',
        },
      });
    }
    const headBlocked = Boolean(trustedRes.ws && trustedRes.ws.isGit && row.git_head && row.git_head !== trustedRes.ws.gitHead && input.reviewedHead !== trustedRes.ws.gitHead);
    const canActivate = !preview && !pendingReturn && !headBlocked && !reconcile.needsReview && !db.readOnlyNewerSchema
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

function verifyBoundRow(row, scope, expectedRev) {
  if (!row || row.workspace_key !== scope.workspaceKey) return { ok: false, code: 'TASK_NOT_FOUND' };
  if (!Number.isSafeInteger(expectedRev) || expectedRev < 1) return { ok: false, code: 'INVALID_INPUT' };
  if (row.revision !== expectedRev) return { ok: false, code: 'REVISION_CONFLICT' };
  if (!(scope.isGit === true || scope.nonGitConfirmed === true)) return { ok: false, code: 'SCOPE_UNVERIFIED' };
  if (Number(row.is_git) !== Number(scope.isGit) || (row.git_branch ?? null) !== (scope.gitBranch ?? null)) {
    return { ok: false, code: 'BRANCH_CHANGED' };
  }
  let cursor;
  try { cursor = parseStrictStoredCursor(row.cursor_json); } catch { return { ok: false, code: 'INVALID_CURSOR' }; }
  if (!cursor.rootStamp || !scope.rootStamp) return { ok: false, code: 'LEGACY_REVIEW_REQUIRED' };
  if (cursor.rootStamp !== scope.rootStamp) return { ok: false, code: 'ROOT_CHANGED' };
  if ((row.git_head ?? null) !== (scope.gitHead ?? null)) return { ok: false, code: 'HEAD_CHANGED' };
  return { ok: true, cursor };
}

/**
 * 显式跨项目返回原任务：必须从主项目目录发起，两端核验通过后在单事务内恢复父任务、消费绑定关系并切换焦点。
 * 失败回执只返回定位码与通用提示，绝不泄露另一项目标题、文件、游标或内容。
 */
export function returnToParentTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  const fail = (code, hint = '') => envelope({
    ok: false,
    code,
    data: hint ? { hint, submits: 0, resubmits: 0 } : { submits: 0, resubmits: 0 },
  });
  const wsPath = typeof input.workspace === 'string' ? input.workspace.trim() : '';
  const childPath = typeof input.childWorkspace === 'string' ? input.childWorkspace.trim() : '';
  const parentTaskId = typeof input.parentTaskId === 'string' ? input.parentTaskId.trim() : '';
  const childTaskId = typeof input.childTaskId === 'string' ? input.childTaskId.trim() : '';
  const sessionKey = typeof input.sessionKey === 'string' ? input.sessionKey.trim() : '';
  const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
  const expectedRevision = input.expectedRevision;
  const childRevision = input.childRevision;

  if (!wsPath || !path.isAbsolute(wsPath)) return fail('SCOPE_REQUIRED', '请传入主项目绝对路径 workspace。');
  if (!childPath || !path.isAbsolute(childPath)) return fail('SCOPE_UNVERIFIED', '请传入子项目绝对路径 childWorkspace。');
  if (!parentTaskId || !childTaskId || !sessionKey || !operationId) {
    return fail('INVALID_INPUT', 'task return 需要 parentTaskId、childTaskId、sessionKey 与 operationId。');
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      !Number.isSafeInteger(childRevision) || childRevision < 1) {
    return fail('INVALID_INPUT', 'expectedRevision 与 childRevision 须为正整数。');
  }

  let ws;
  let childWs;
  try {
    ws = resolveTrustedScope(wsPath, String(input.workspaceKey || '').trim(), { requireVerified: true });
    childWs = resolveTrustedScope(childPath, String(input.childWorkspaceKey || '').trim(), { requireVerified: true });
  } catch (err) {
    return fail(err?.code || 'SCOPE_UNVERIFIED', '工作区状态无法核实，已保持只读。');
  }
  if (ws.workspaceKey === childWs.workspaceKey) {
    return fail('INVALID_INPUT', '同项目子任务请直接使用 task finish 返回。');
  }
  const sessionKeyHash = sha256Hex(sessionKey);
  const opScopeKey = ws.workspaceKey;

  const verifyPreconditions = (db, at) => {
    const parentRow = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(ws.workspaceKey, parentTaskId);
    const childRow = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(childWs.workspaceKey, childTaskId);
    if (!parentRow || !childRow) return { ok: false, code: 'TASK_NOT_FOUND' };
    const pChk = verifyBoundRow(parentRow, ws, expectedRevision);
    if (!pChk.ok) return pChk;
    const cChk = verifyBoundRow(childRow, childWs, childRevision);
    if (!cChk.ok) return cChk;
    if (childRow.parent_task_id !== parentRow.task_id) return { ok: false, code: 'REVIEW_REQUIRED' };
    if (parentRow.state !== 'paused' || childRow.state !== 'done') return { ok: false, code: 'REVIEW_REQUIRED' };

    const link = readReturnLink(db, childTaskId);
    if (!link || link.invalidated === true) return { ok: false, code: 'LEGACY_REVIEW_REQUIRED' };
    if (link.version !== 1 || link.state !== 'child_done') return { ok: false, code: 'REVIEW_REQUIRED' };
    if (link.parentTaskId !== parentTaskId || link.childTaskId !== childTaskId ||
        link.parentWorkspaceKey !== ws.workspaceKey || link.childWorkspaceKey !== childWs.workspaceKey ||
        link.parentRootStamp !== ws.rootStamp || link.childRootStamp !== childWs.rootStamp ||
        Boolean(link.parentIsGit) !== ws.isGit || (link.parentGitBranch ?? null) !== (ws.gitBranch ?? null) ||
        (link.parentGitHead ?? null) !== (ws.gitHead ?? null) ||
        Boolean(link.childIsGit) !== childWs.isGit || (link.childGitBranch ?? null) !== (childWs.gitBranch ?? null) ||
        (link.childGitHead ?? null) !== (childWs.gitHead ?? null) ||
        link.parentPausedRevision !== expectedRevision || link.childDoneRevision !== childRevision) {
      return { ok: false, code: 'REVIEW_REQUIRED' };
    }
    if (link.parentPrevState && (TERMINAL_STATES.has(link.parentPrevState) || link.parentPrevState === 'blocked')) {
      return { ok: false, code: 'REVIEW_REQUIRED' };
    }
    if (link.sessionKeyHash && link.sessionKeyHash !== sessionKeyHash) {
      return { ok: false, code: 'FOCUS_CHANGED' };
    }
    if (hasActiveLease(pChk.cursor, at) || hasActiveLease(cChk.cursor, at)) {
      return { ok: false, code: 'OTHER_WRITER' };
    }
    const focus = db.prepare('SELECT task_id FROM session_focus WHERE session_key = ?').get(sessionKey);
    if (!focus || focus.task_id !== childTaskId) {
      return { ok: false, code: 'FOCUS_CHANGED' };
    }
    const activeSiblings = db.prepare(`
      SELECT task_id FROM tasks
      WHERE parent_task_id = ? AND task_id != ? AND state NOT IN ('done', 'cancelled')
      LIMIT 1
    `).get(parentTaskId, childTaskId);
    if (activeSiblings) {
      return { ok: false, code: 'REVIEW_REQUIRED' };
    }
    const openSiblingLinks = findPendingReturnLinksForParent(db, parentTaskId);
    for (const { link: sl } of openSiblingLinks) {
      if (sl.childTaskId !== childTaskId) {
        return { ok: false, code: 'REVIEW_REQUIRED' };
      }
    }
    return { ok: true, parentRow, childRow, link, parentCursor: pChk.cursor, childCursor: cChk.cursor };
  };

  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return fail('NO_STATE', '当前工作库不存在。');
    const w = ensureWritableDb(db);
    if (!w.ok) return fail(w.code);

    const prev = readExistingOperation(db, input, 'return', opScopeKey, { ws, childWs, strict: true });
    if (prev) return prev;

    const atOuter = nowMs();
    const pre = verifyPreconditions(db, atOuter);
    if (!pre.ok) return fail(pre.code, '前置条件未满足，已保持只读未切换。');

    // 在写锁外逐项目核对证据文件与作业引用（各自使用自身目录根）
    const parentHydrated = hydrateTask(db, pre.parentRow);
    const childHydrated = hydrateTask(db, pre.childRow);
    const pRec = reconcileTask(parentHydrated, { workspaceRoot: ws.realPath });
    if (pRec.needsReview || pRec.active.length > 0 || pRec.uncertain.length > 0) {
      return fail('RECHECK', '主任务证据或作业存在变化/未决项，已保持只读。');
    }
    const cRec = reconcileTask(childHydrated, { workspaceRoot: childWs.realPath });
    if (cRec.needsReview || cRec.active.length > 0 || cRec.uncertain.length > 0) {
      return fail('RECHECK', '子任务证据或作业存在变化/未决项，已保持只读。');
    }

    // 进入写锁前重新核实两端文件系统与 Git 身份
    let ws2;
    let childWs2;
    try {
      ws2 = resolveTrustedScope(wsPath, String(input.workspaceKey || '').trim(), { requireVerified: true });
      childWs2 = resolveTrustedScope(childPath, String(input.childWorkspaceKey || '').trim(), { requireVerified: true });
    } catch (err) {
      return fail(err?.code || 'SCOPE_UNVERIFIED', '核对期间工作区已变化，已保持只读。');
    }
    if (!verifyScopeMatchesBinding(scopeBindingFromWs(ws), ws2).ok ||
        !verifyScopeMatchesBinding(scopeBindingFromWs(childWs), childWs2).ok) {
      return fail('REVIEW_REQUIRED', '核对期间分支、HEAD 或目录根已变化，已保持只读。');
    }

    db.exec('BEGIN IMMEDIATE;');
    try {
      const replay = readExistingOperation(db, input, 'return', opScopeKey, { ws: ws2, childWs: childWs2, strict: true });
      if (replay) {
        db.exec('ROLLBACK;');
        return replay;
      }
      const at = nowMs();
      const locked = verifyPreconditions(db, at);
      if (!locked.ok) {
        db.exec('ROLLBACK;');
        return fail(locked.code, '写入前复核发现状态变化，已回滚。');
      }

      const upd = db.prepare(`
        UPDATE tasks SET state = 'active', revision = revision + 1, updated_at = ?
        WHERE workspace_key = ? AND task_id = ? AND revision = ? AND state = 'paused'
      `).run(at, ws2.workspaceKey, parentTaskId, expectedRevision);
      if (Number(upd.changes) !== 1) {
        db.exec('ROLLBACK;');
        return fail('REVISION_CONFLICT', '主任务版本已变化，已回滚。');
      }

      const focusUpd = db.prepare(`
        UPDATE session_focus SET task_id = ?, updated_at = ?
        WHERE session_key = ? AND task_id = ?
      `).run(parentTaskId, at, sessionKey, childTaskId);
      if (Number(focusUpd.changes) !== 1) {
        db.exec('ROLLBACK;');
        return fail('FOCUS_CHANGED', '会话焦点已被其他窗口切换，已回滚。');
      }

      writeReturnLink(db, childTaskId, {
        ...locked.link,
        state: 'consumed',
        returnedRevision: expectedRevision + 1,
        returnedAt: at,
        updatedAt: at,
      }, at);

      const res = envelope({
        ok: true,
        code: 'OK',
        data: {
          taskId: parentTaskId,
          revision: expectedRevision + 1,
          focus: parentTaskId,
          submits: 0,
          resubmits: 0,
        },
      });
      saveOperation(db, input, parentTaskId, 'return', res, opScopeKey, {
        parent: scopeBindingFromWs(ws2, parentTaskId),
        child: scopeBindingFromWs(childWs2, childTaskId),
        sessionKeyHash,
      });
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      return fail(err?.code || 'RETURN_FAILED', '返回事务失败，已完整回滚。');
    }
  });
}

/**
 * 显式放弃待返回的跨项目关系（适用于子任务已取消、焦点已转移或不再需要自动返回场景）。
 * 仅解除父任务锁定并递增父版本，不修改子任务、不抢占焦点。
 */
export function abandonReturnLink(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  const fail = (code, hint = '') => envelope({
    ok: false,
    code,
    data: hint ? { hint, submits: 0, resubmits: 0 } : { submits: 0, resubmits: 0 },
  });
  const wsPath = typeof input.workspace === 'string' ? input.workspace.trim() : '';
  const parentTaskId = typeof input.parentTaskId === 'string' ? input.parentTaskId.trim() : '';
  const childTaskId = typeof input.childTaskId === 'string' ? input.childTaskId.trim() : '';
  const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
  const expectedRevision = input.expectedRevision;
  if (!wsPath || !path.isAbsolute(wsPath)) return fail('SCOPE_REQUIRED', '请传入主项目绝对路径 workspace。');
  if (!parentTaskId || !childTaskId || !operationId) return fail('INVALID_INPUT', 'abandon-return 需要 parentTaskId、childTaskId 与 operationId。');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return fail('INVALID_INPUT', 'expectedRevision 须为正整数。');
  if (input.confirmAbandon !== true) return fail('CONFIRMATION_REQUIRED', '放弃待返回关系需要 confirmAbandon: true 明确确认。');
  let ws;
  try {
    ws = resolveTrustedScope(wsPath, String(input.workspaceKey || '').trim(), { requireVerified: true });
  } catch (err) {
    return fail(err?.code || 'SCOPE_UNVERIFIED');
  }
  const opScopeKey = ws.workspaceKey;
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return fail('NO_STATE');
    const w = ensureWritableDb(db);
    if (!w.ok) return fail(w.code);
    const prev = readExistingOperation(db, input, 'abandon-return', opScopeKey, { ws, strict: true });
    if (prev) return prev;
    db.exec('BEGIN IMMEDIATE;');
    try {
      const parentRow = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(ws.workspaceKey, parentTaskId);
      const pChk = verifyBoundRow(parentRow, ws, expectedRevision);
      if (!pChk.ok) { db.exec('ROLLBACK;'); return fail(pChk.code); }
      const link = readReturnLink(db, childTaskId);
      if (!link || link.parentTaskId !== parentTaskId || link.parentWorkspaceKey !== ws.workspaceKey || !isPendingReturnLink(link)) {
        db.exec('ROLLBACK;');
        return fail('TASK_NOT_FOUND', '未找到可放弃的待返回关系。');
      }
      if (hasActiveLease(pChk.cursor, nowMs())) {
        db.exec('ROLLBACK;');
        return fail('OTHER_WRITER');
      }
      const at = nowMs();
      const upd = db.prepare('UPDATE tasks SET revision = revision + 1, updated_at = ? WHERE workspace_key = ? AND task_id = ? AND revision = ?')
        .run(at, ws.workspaceKey, parentTaskId, expectedRevision);
      if (Number(upd.changes) !== 1) { db.exec('ROLLBACK;'); return fail('REVISION_CONFLICT'); }
      writeReturnLink(db, childTaskId, {
        ...link,
        state: 'abandoned',
        invalidated: true,
        reason: 'abandoned_by_user',
        abandonedAt: at,
        updatedAt: at,
      }, at);
      const res = envelope({
        ok: true,
        code: 'OK',
        data: { taskId: parentTaskId, revision: expectedRevision + 1, childTaskId, abandoned: true, state: parentRow.state, submits: 0 },
      });
      saveOperation(db, input, parentTaskId, 'abandon-return', res, opScopeKey, {
        scope: scopeBindingFromWs(ws, parentTaskId),
      });
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      return fail(err?.code || 'ABANDON_FAILED');
    }
  });
}

/**
 * 显式重新核对并重绑跨项目返回关系（仅当父任务仍 paused、子任务未 cancelled 且两端证据核对通过）。
 */
export function rebindReturnLink(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  const fail = (code, hint = '') => envelope({
    ok: false,
    code,
    data: hint ? { hint, submits: 0, resubmits: 0 } : { submits: 0, resubmits: 0 },
  });
  const wsPath = typeof input.workspace === 'string' ? input.workspace.trim() : '';
  const childPath = typeof input.childWorkspace === 'string' ? input.childWorkspace.trim() : '';
  const parentTaskId = typeof input.parentTaskId === 'string' ? input.parentTaskId.trim() : '';
  const childTaskId = typeof input.childTaskId === 'string' ? input.childTaskId.trim() : '';
  const sessionKey = typeof input.sessionKey === 'string' ? input.sessionKey.trim() : '';
  const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
  const expectedRevision = input.expectedRevision;
  const childRevision = input.childRevision;
  if (!wsPath || !path.isAbsolute(wsPath)) return fail('SCOPE_REQUIRED');
  if (!childPath || !path.isAbsolute(childPath)) return fail('SCOPE_UNVERIFIED');
  if (!parentTaskId || !childTaskId || !sessionKey || !operationId) return fail('INVALID_INPUT');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      !Number.isSafeInteger(childRevision) || childRevision < 1) return fail('INVALID_INPUT');
  let ws;
  let childWs;
  try {
    ws = resolveTrustedScope(wsPath, String(input.workspaceKey || '').trim(), { requireVerified: true });
    childWs = resolveTrustedScope(childPath, String(input.childWorkspaceKey || '').trim(), { requireVerified: true });
  } catch (err) {
    return fail(err?.code || 'SCOPE_UNVERIFIED');
  }
  if (ws.workspaceKey === childWs.workspaceKey) return fail('INVALID_INPUT');
  const sessionKeyHash = sha256Hex(sessionKey);
  const opScopeKey = ws.workspaceKey;

  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return fail('NO_STATE');
    const w = ensureWritableDb(db);
    if (!w.ok) return fail(w.code);
    const prev = readExistingOperation(db, input, 'rebind-return', opScopeKey, { ws, childWs, strict: true });
    if (prev) return prev;
    const parentRow = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(ws.workspaceKey, parentTaskId);
    const childRow = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(childWs.workspaceKey, childTaskId);
    if (!parentRow || !childRow) return fail('TASK_NOT_FOUND');
    const pChk = verifyBoundRow(parentRow, ws, expectedRevision);
    if (!pChk.ok) return fail(pChk.code);
    const cChk = verifyBoundRow(childRow, childWs, childRevision);
    if (!cChk.ok) return fail(cChk.code);
    if (parentRow.state !== 'paused' || !['active', 'done'].includes(childRow.state)) {
      return fail('REVIEW_REQUIRED', '仅允许在父任务暂停且子任务进行中/已完成时重绑，已取消子任务请使用 abandon-return。');
    }
    const link = readReturnLink(db, childTaskId);
    if (!link || link.parentTaskId !== parentTaskId || link.parentWorkspaceKey !== ws.workspaceKey ||
        link.childWorkspaceKey !== childWs.workspaceKey || !isPendingReturnLink(link)) {
      return fail('TASK_NOT_FOUND');
    }
    const pRec = reconcileTask(hydrateTask(db, parentRow), { workspaceRoot: ws.realPath });
    if (pRec.needsReview || pRec.active.length > 0 || pRec.uncertain.length > 0) return fail('RECHECK');
    const cRec = reconcileTask(hydrateTask(db, childRow), { workspaceRoot: childWs.realPath });
    if (cRec.needsReview || cRec.active.length > 0 || cRec.uncertain.length > 0) return fail('RECHECK');

    db.exec('BEGIN IMMEDIATE;');
    try {
      const at = nowMs();
      const lockedP = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(ws.workspaceKey, parentTaskId);
      const lockedC = db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(childWs.workspaceKey, childTaskId);
      if (!verifyBoundRow(lockedP, ws, expectedRevision).ok || !verifyBoundRow(lockedC, childWs, childRevision).ok) {
        db.exec('ROLLBACK;'); return fail('REVISION_CONFLICT');
      }
      if (hasActiveLease(pChk.cursor, at) || hasActiveLease(cChk.cursor, at)) {
        db.exec('ROLLBACK;'); return fail('OTHER_WRITER');
      }
      const nextState = lockedC.state === 'done' ? 'child_done' : 'open';
      writeReturnLink(db, childTaskId, {
        ...link,
        state: nextState,
        parentRootStamp: ws.rootStamp,
        parentIsGit: ws.isGit ? 1 : 0,
        parentGitBranch: ws.gitBranch,
        parentGitHead: ws.gitHead,
        parentPausedRevision: expectedRevision,
        childRootStamp: childWs.rootStamp,
        childIsGit: childWs.isGit ? 1 : 0,
        childGitBranch: childWs.gitBranch,
        childGitHead: childWs.gitHead,
        childDoneRevision: lockedC.state === 'done' ? childRevision : null,
        sessionKeyHash,
        updatedAt: at,
      }, at);
      if (input.confirmRebindFocus === true) {
        setFocus(db, sessionKey, childTaskId);
      }
      const res = envelope({
        ok: true,
        code: 'OK',
        data: { taskId: parentTaskId, childTaskId, linkState: nextState, rebound: true, submits: 0 },
      });
      saveOperation(db, input, parentTaskId, 'rebind-return', res, opScopeKey, {
        parent: scopeBindingFromWs(ws, parentTaskId),
        child: scopeBindingFromWs(childWs, childTaskId),
        sessionKeyHash,
      });
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      return fail(err?.code || 'REBIND_FAILED');
    }
  });
}

export function inspectTask(input = {}, opts = {}) {
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const trustedRes = getTrustedScopeIfProvided(input, sc, opts);
  if (!trustedRes.ok) return envelope({ ok: false, code: trustedRes.code, data: { error: trustedRes.error } });
  return withReadOnlyWorkDb(opts.dbPath, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: null });
    const tid = String(input.taskId || '');
    const row = sc.scoped
      ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND task_id = ?').get(sc.key, tid)
      : db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(tid);
    if (!row) return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: null });
    if (trustedRes.ws && input.allBranches !== true) {
      if (Boolean(row.is_git) !== trustedRes.ws.isGit || (row.git_branch || null) !== (trustedRes.ws.gitBranch || null)) {
        return envelope({ ok: false, code: 'BRANCH_CHANGED', data: null });
      }
      const cur = parseJsonSafe(row.cursor_json, null);
      if (cur && typeof cur.rootStamp === 'string' && cur.rootStamp.length > 0 && cur.rootStamp !== trustedRes.ws.rootStamp) {
        return envelope({ ok: false, code: 'ROOT_CHANGED', data: null });
      }
    }
    return envelope({ ok: true, code: 'OK', data: { task: hydrateTask(db, row) } });
  });
}

export function listTasks(input = {}, opts = {}) {
  const sc = resolveScopeKey(input, opts, { allowKeyOnly: !opts.strictScope });
  if (!sc.ok) return envelope({ ok: false, code: sc.code, data: { error: sc.error } });
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'offset/limit 越界' } });
  }
  return withReadOnlyWorkDb(opts.dbPath, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { tasks: [], total: 0, offset, limit, more: false, complete: true } });
    const filterBranch = Boolean(sc.trusted && input.allBranches !== true);
    const rawRows = sc.scoped
      ? filterBranch
        ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? AND is_git = ? AND git_branch IS ? ORDER BY updated_at DESC, task_id').all(sc.key, Number(sc.trusted.isGit), sc.trusted.gitBranch)
        : db.prepare('SELECT * FROM tasks WHERE workspace_key = ? ORDER BY updated_at DESC, task_id').all(sc.key)
      : db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC, task_id').all();
    const filtered = filterBranch
      ? rawRows.filter((r) => {
          const cur = parseJsonSafe(r.cursor_json, null);
          return !(cur && typeof cur.rootStamp === 'string' && cur.rootStamp.length > 0 && cur.rootStamp !== sc.trusted.rootStamp);
        })
      : rawRows;
    const total = filtered.length;
    const rows = filtered.slice(offset, offset + limit);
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
      const linkMetaRows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'return:v1:%'").all();
      for (const lr of linkMetaRows) {
        let parsed = {};
        try { parsed = JSON.parse(lr.value || '{}') || {}; } catch {}
        markInvalid.run(
          JSON.stringify({ ...parsed, invalidated: true, reason: 'cleared', updatedAt: clearAt }),
          clearAt,
          lr.key,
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
    case 'return': return returnToParentTask(payload, opts);
    case 'abandon-return': return abandonReturnLink(payload, opts);
    case 'rebind-return': return rebindReturnLink(payload, opts);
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
    default: return envelope({
      ok: false,
      code: 'UNKNOWN_ACTION',
      data: {
        module: 'task',
        action,
        example: 'node scripts/agy-work.mjs task --help',
      },
    });
  }
}
