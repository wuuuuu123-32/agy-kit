// ① 主任务、插曲与可靠恢复（非 Git 课程 + Git 工作树通用，零外部依赖）
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { ensureWritableDb, parseJsonSafe, withWorkDb } from './db.mjs';
import { envelope, isModuleEnabled, redactObject, redactText } from './redact.mjs';

const VALID_STATES = new Set(['active', 'paused', 'waiting', 'blocked', 'done', 'cancelled']);
const TERMINAL_STATES = new Set(['done', 'cancelled']);

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function nowMs() {
  return Date.now();
}

function makeTaskId(prefix = 'T') {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function detectWorkspaceMeta(rawPath = '', explicitKey = '') {
  if (!rawPath && explicitKey) {
    return {
      workspaceKey: String(explicitKey),
      workspaceRef: path.basename(String(explicitKey)),
      realPath: null,
      isGit: false,
      gitBranch: null,
      gitHead: null,
    };
  }
  const abs = rawPath ? path.resolve(String(rawPath)) : process.cwd();
  let realPath = abs;
  try { realPath = fs.realpathSync(abs); } catch {}
  let isGit = false;
  let gitBranch = null;
  let gitHead = null;
  if (fs.existsSync(realPath)) {
    try {
      const top = execFileSync('git', ['--no-optional-locks', '-C', realPath, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim();
      if (top) {
        isGit = true;
        gitHead = execFileSync('git', ['--no-optional-locks', '-C', realPath, 'rev-parse', '--verify', 'HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        }).trim() || null;
        gitBranch = execFileSync('git', ['--no-optional-locks', '-C', realPath, 'branch', '--show-current'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        }).trim() || (gitHead ? `@${gitHead.slice(0, 8)}` : null);
      }
    } catch {
      isGit = false;
    }
  }
  const wsKey = explicitKey
    ? String(explicitKey)
    : sha256Hex(`ws:${realPath.toLowerCase()}`).slice(0, 16);
  return {
    workspaceKey: wsKey,
    workspaceRef: path.basename(realPath) || wsKey,
    realPath,
    isGit,
    gitBranch,
    gitHead,
  };
}

function hydrateTask(db, row) {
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

function readExistingOperation(db, operationId) {
  if (!operationId) return null;
  const row = db.prepare('SELECT result_json FROM task_operations WHERE operation_id = ?').get(String(operationId));
  return row ? parseJsonSafe(row.result_json, null) : null;
}

function saveOperation(db, operationId, taskId, action, result) {
  if (!operationId) return;
  db.prepare(`
    INSERT INTO task_operations (operation_id, task_id, action, result_json, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(operation_id) DO NOTHING
  `).run(String(operationId), taskId || null, action, JSON.stringify(result), nowMs());
}

function upsertEvidence(db, taskId, items = []) {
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

function upsertJobRefs(db, taskId, items = []) {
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
    stmt.run(
      taskId,
      String(item.backend),
      String(item.jobId),
      item.requestId ? String(item.requestId) : null,
      state,
      String(item.lastSeen || state),
      item.payload ? JSON.stringify(redactObject(item.payload)) : null,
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

function reconcileTaskInternal(db, task, { currentDigests = null, receipts = null, workspaceRoot = null } = {}) {
  const recheck = [];
  const reuse = [];
  const missing = [];
  for (const ev of task.evidence) {
    let cur = null;
    if (currentDigests && Object.prototype.hasOwnProperty.call(currentDigests, ev.ref)) {
      cur = currentDigests[ev.ref];
    } else if (workspaceRoot && !path.isAbsolute(ev.ref)) {
      const candidate = path.resolve(workspaceRoot, ev.ref);
      try {
        const rel = path.relative(workspaceRoot, candidate);
        if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          cur = sha256Hex(fs.readFileSync(candidate));
        }
      } catch {}
    } else {
      cur = ev.digest;
    }
    if (cur === null || cur === undefined) {
      missing.push(ev.ref);
    } else if (String(cur) !== String(ev.digest)) {
      recheck.push(ev.ref);
    } else {
      reuse.push(ev.ref);
    }
  }

  const retrieved = [];
  const uncertain = [];
  const active = [];
  const ts = nowMs();

  for (const jr of task.jobRefs) {
    const key = `${jr.backend}:${jr.jobId}`;
    const ext = receipts
      ? (receipts[jr.jobId] ?? receipts[key] ?? null)
      : null;

    let observedState = jr.state;
    if (ext && typeof ext === 'object') {
      observedState = String(ext.state || ext.status || jr.state);
    } else if (typeof ext === 'string') {
      observedState = ext;
    }

    if (observedState === 'completed') {
      if (jr.state !== 'retrieved') {
        db.prepare(`
          UPDATE task_job_refs SET state = 'retrieved', last_seen = 'completed', updated_at = ?
          WHERE task_id = ? AND backend = ? AND job_id = ?
        `).run(ts, task.taskId, jr.backend, jr.jobId);
      }
      retrieved.push(jr.jobId);
    } else if (observedState === 'retrieved') {
      retrieved.push(jr.jobId);
    } else if (observedState === 'submit_intent' || observedState === 'uncertain' || observedState === 'unknown') {
      db.prepare(`
        UPDATE task_job_refs SET state = 'uncertain', last_seen = 'uncertain', updated_at = ?
        WHERE task_id = ? AND backend = ? AND job_id = ?
      `).run(ts, task.taskId, jr.backend, jr.jobId);
      uncertain.push(jr.jobId);
    } else if (observedState === 'submitted' || observedState === 'running' || observedState === 'queued') {
      active.push(jr.jobId);
    }
  }

  return {
    recheck,
    reuse,
    missing,
    retrieved,
    uncertain,
    active,
    readOnlyReconcile: true,
    overwrites: 0,
    submits: 0,
    resubmits: 0,
  };
}

export function startTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const prev = readExistingOperation(db, input.operationId);
    if (prev) return { ...prev, data: { ...prev.data, deduplicated: true, duplicateTransitions: 0 } };

    const ws = detectWorkspaceMeta(input.workspace || '', input.workspaceKey || '');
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
        input.cursor ? JSON.stringify(input.cursor) : null,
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
      saveOperation(db, input.operationId, taskId, 'start', res);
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

    const prev = readExistingOperation(db, input.operationId);
    if (prev) return { ...prev, data: { ...prev.data, deduplicated: true, duplicateTransitions: 0 } };

    const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : null;
    if (!parentTaskId) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'parentTaskId is required' } });
    }
    const parent = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(parentTaskId);
    if (!parent) {
      return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: parentTaskId } });
    }
    if (input.expectedRevision !== undefined && parent.revision !== Number(input.expectedRevision)) {
      return envelope({
        ok: false,
        code: 'REVISION_CONFLICT',
        data: { taskId: parentTaskId, revision: parent.revision, lostUpdates: 0 },
      });
    }

    const childId = input.taskId ? String(input.taskId) : makeTaskId('T');
    if (wouldCreateCycle(db, childId, parentTaskId)) {
      return envelope({ ok: false, code: 'CYCLE_DETECTED', data: { taskId: childId, parentTaskId } });
    }
    const ws = input.workspace || input.workspaceKey
      ? detectWorkspaceMeta(input.workspace || '', input.workspaceKey || '')
      : {
          workspaceKey: parent.workspace_key,
          workspaceRef: parent.workspace_ref,
          isGit: Boolean(parent.is_git),
          gitBranch: parent.git_branch,
          gitHead: parent.git_head,
        };
    const ts = nowMs();
    const parentNextState = input.parentState && VALID_STATES.has(input.parentState)
      ? input.parentState
      : 'waiting';

    db.exec('BEGIN IMMEDIATE;');
    try {
      // 原子保存父任务版本并切换当前指针（不把父任务私有历史/偏好带给子任务）
      db.prepare(`
        UPDATE tasks SET state = ?, revision = revision + 1, updated_at = ?
        WHERE task_id = ?
      `).run(parentNextState, ts, parentTaskId);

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
        input.cursor ? JSON.stringify(input.cursor) : null,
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
      saveOperation(db, input.operationId, childId, 'branch', res);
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

    const prev = readExistingOperation(db, input.operationId);
    if (prev) return { ...prev, data: { ...prev.data, deduplicated: true, duplicateTransitions: 0 } };

    const taskId = input.taskId ? String(input.taskId) : '';
    if (!taskId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'taskId required' } });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const row = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      if (!row) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId } });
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
        sets.push('state = ?');
        params.push(input.state);
        if (TERMINAL_STATES.has(input.state)) {
          sets.push('closed_at = ?');
          params.push(nowMs());
        }
      }
      if (input.cursor !== undefined) { sets.push('cursor_json = ?'); params.push(JSON.stringify(input.cursor)); }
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
      params.push(taskId);
      db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE task_id = ?`).run(...params);
      if (Array.isArray(input.evidence)) upsertEvidence(db, taskId, input.evidence);
      if (Array.isArray(input.jobRefs)) upsertJobRefs(db, taskId, input.jobRefs);

      const updated = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
      const res = envelope({ ok: true, code: 'OK', data: { task: updated, revision: updated.revision } });
      saveOperation(db, input.operationId, taskId, 'update', res);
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

export function finishTask(input = {}, opts = {}) {
  if (!isModuleEnabled('tasks', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'tasks' } });
  }
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const prev = readExistingOperation(db, input.operationId);
    if (prev) {
      return {
        ...prev,
        data: { ...prev.data, deduplicated: true, duplicateTransitions: 0 },
      };
    }

    const taskId = input.taskId ? String(input.taskId) : '';
    if (!taskId) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'taskId required' } });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const row = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      if (!row) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId } });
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

      db.prepare(`
        UPDATE tasks SET state = ?, summary_json = ?, closed_at = ?, revision = revision + 1, updated_at = ?
        WHERE task_id = ?
      `).run(finalState, JSON.stringify(summary), ts, ts, taskId);

      // 将绑定在该任务上的 task 作用域偏好自动标记为失效（endEvent = task_finish）
      db.prepare(`
        UPDATE preferences SET enabled = 0, previous_revision = revision, revision = revision + 1
        WHERE scope = 'task' AND scope_ref = ? AND enabled = 1
      `).run(taskId);

      let nextFocus = null;
      let parentTask = null;
      let reconcile = {
        recheck: [], reuse: [], missing: [], retrieved: [], uncertain: [], active: [],
        readOnlyReconcile: true, overwrites: 0, submits: 0, resubmits: 0,
      };
      if (row.parent_task_id) {
        const parentRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(row.parent_task_id);
        if (parentRow) {
          nextFocus = parentRow.task_id;
          const parentState = TERMINAL_STATES.has(parentRow.state) ? parentRow.state : 'active';
          if (parentState !== parentRow.state) {
            db.prepare('UPDATE tasks SET state = ?, revision = revision + 1, updated_at = ? WHERE task_id = ?')
              .run(parentState, ts, parentRow.task_id);
          }
          if (input.sessionKey) setFocus(db, input.sessionKey, nextFocus);
          parentTask = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(nextFocus));
          reconcile = reconcileTaskInternal(db, parentTask, {
            currentDigests: input.currentDigests || null,
            receipts: input.receipts || null,
            workspaceRoot: input.workspace || null,
          });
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
      saveOperation(db, input.operationId, taskId, 'finish', res);
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function resumeTask(input = {}, opts = {}) {
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) {
      return envelope({ ok: false, code: 'NO_STATE', data: { focusChanges: 0, submits: 0 } });
    }
    const sessionKey = input.sessionKey ? String(input.sessionKey).trim() : '';
    const explicitTaskId = input.taskId ? String(input.taskId).trim() : '';

    let targetId = explicitTaskId;
    if (!targetId && sessionKey) {
      const f = db.prepare('SELECT task_id FROM session_focus WHERE session_key = ?').get(sessionKey);
      if (f) targetId = f.task_id;
    }
    if (!targetId) {
      // 缺少会话键和句柄时，检查是否存在唯一未完成任务；多个任务必须要求用户选择，禁止猜焦点
      const activeRows = db.prepare(`
        SELECT task_id, title, state, cursor_json, updated_at
        FROM tasks WHERE state IN ('active', 'paused', 'waiting', 'blocked')
        ORDER BY updated_at DESC
      `).all();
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

    const row = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(targetId);
    if (!row) {
      return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: { taskId: targetId, focusChanges: 0, submits: 0 } });
    }
    if (input.expectedRevision !== undefined && row.revision !== Number(input.expectedRevision)) {
      return envelope({
        ok: false,
        code: 'REVISION_CONFLICT',
        data: { taskId: targetId, revision: row.revision, lostUpdates: 0 },
      });
    }

    let task = hydrateTask(db, row);
    const reconcile = !db.readOnlyNewerSchema
      ? reconcileTaskInternal(db, task, {
          currentDigests: input.currentDigests || null,
          receipts: input.receipts || null,
          workspaceRoot: input.workspace || null,
        })
      : {
          recheck: [], reuse: [], missing: [], retrieved: [], uncertain: [], active: [],
          readOnlyReconcile: true, overwrites: 0, submits: 0, resubmits: 0,
        };

    if (!db.readOnlyNewerSchema && !TERMINAL_STATES.has(row.state)) {
      if (row.state === 'paused' && input.activate !== false) {
        db.prepare("UPDATE tasks SET state = 'active', revision = revision + 1, updated_at = ? WHERE task_id = ?")
          .run(nowMs(), targetId);
      }
      if (sessionKey && input.activate !== false) {
        setFocus(db, sessionKey, targetId);
      }
    }
    task = hydrateTask(db, db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(targetId));

    const overallJobState = reconcile.uncertain.length > 0
      ? 'uncertain'
      : (reconcile.active.length > 0 ? 'waiting' : task.state);

    return envelope({
      ok: true,
      code: 'OK',
      data: {
        focus: task.taskId,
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
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: false, code: 'NO_STATE', data: null });
    const row = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(String(input.taskId || ''));
    if (!row) return envelope({ ok: false, code: 'TASK_NOT_FOUND', data: null });
    return envelope({ ok: true, code: 'OK', data: { task: hydrateTask(db, row) } });
  });
}

export function listTasks(input = {}, opts = {}) {
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { tasks: [] } });
    const rows = input.workspaceKey
      ? db.prepare('SELECT * FROM tasks WHERE workspace_key = ? ORDER BY updated_at DESC LIMIT 50').all(String(input.workspaceKey))
      : db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 50').all();
    return envelope({
      ok: true,
      code: 'OK',
      data: { tasks: rows.map((r) => hydrateTask(db, r)) },
    });
  });
}

export function buildShortHandoff(input = {}, opts = {}) {
  const res = inspectTask(input, opts);
  if (!res.ok) return res;
  const t = res.data.task;
  const oneLine = `${t.title || t.taskId} [${t.state}] · 位置=${JSON.stringify(t.cursor || {})} · 下一步=${t.next || '待定'}`;
  return envelope({
    ok: true,
    code: 'OK',
    data: {
      taskId: t.taskId,
      oneLine: redactText(oneLine),
      cursor: t.cursor,
      next: t.next,
      unresolved: t.unresolved,
      pendingJobs: t.jobRefs.filter((j) => !['retrieved', 'completed', 'failed'].includes(j.state)),
      note: '短交接用于新会话恢复；未声称已自动清空既有对话历史',
    },
  });
}

export function purgeExpiredTasks({
  finishedTaskDays = 30,
  eventDays = 14,
  now = nowMs(),
} = {}, opts = {}) {
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { deletedTasks: 0, deletedEvents: 0 } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    const taskCutoff = now - finishedTaskDays * 86400_000;
    const eventCutoff = new Date(now - eventDays * 86400_000).toISOString();

    // 禁止清理活动任务或含未决 jobRefs 的任务
    const candidates = db.prepare(`
      SELECT task_id FROM tasks
      WHERE state IN ('done', 'cancelled') AND closed_at IS NOT NULL AND closed_at < ?
    `).all(taskCutoff);

    let deletedTasks = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const c of candidates) {
        const pendingJob = db.prepare(`
          SELECT 1 FROM task_job_refs
          WHERE task_id = ? AND state IN ('submit_intent', 'submitted', 'running', 'queued', 'uncertain')
          LIMIT 1
        `).get(c.task_id);
        if (pendingJob) continue;
        db.prepare('DELETE FROM task_evidence WHERE task_id = ?').run(c.task_id);
        db.prepare('DELETE FROM task_job_refs WHERE task_id = ?').run(c.task_id);
        db.prepare('DELETE FROM task_operations WHERE task_id = ?').run(c.task_id);
        db.prepare('DELETE FROM tasks WHERE task_id = ?').run(c.task_id);
        deletedTasks += 1;
      }
      const evDel = db.prepare('DELETE FROM trace_events WHERE at_utc < ?').run(eventCutoff);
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

export function exportTasksSanitized(opts = {}) {
  const listed = listTasks({}, opts);
  return envelope({
    ok: true,
    code: 'OK',
    data: redactObject(listed.data),
  });
}

export function clearLocalIndex(opts = {}) {
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { cleared: true } });
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });
    db.exec(`
      DELETE FROM task_operations;
      DELETE FROM task_evidence;
      DELETE FROM task_job_refs;
      DELETE FROM session_focus;
      DELETE FROM tasks;
    `);
    return envelope({ ok: true, code: 'OK', data: { cleared: true } });
  });
}

export function handleTaskCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'start': return startTask(payload, opts);
    case 'branch': return branchTask(payload, opts);
    case 'update': return updateTask(payload, opts);
    case 'pause': return pauseTask(payload, opts);
    case 'finish': return finishTask(payload, opts);
    case 'resume': return resumeTask(payload, opts);
    case 'reconcile': return resumeTask({ ...payload, activate: false }, opts);
    case 'inspect': return inspectTask(payload, opts);
    case 'list': return listTasks(payload, opts);
    case 'handoff': return buildShortHandoff(payload, opts);
    case 'export': return exportTasksSanitized(opts);
    case 'purge': return purgeExpiredTasks(payload, opts);
    case 'clear': return clearLocalIndex(opts);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'task', action } });
  }
}
