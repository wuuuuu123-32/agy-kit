import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULTS, resolveBridgePaths } from './constants.mjs';
import { cleanupExpiredResults, randomToken } from './crypto.mjs';

let singletonDb = null;
let singletonDbPath = null;

function initSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS preferences (
      scope TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope, scope_key)
    );

    CREATE TABLE IF NOT EXISTS topics (
      topic_id TEXT PRIMARY KEY,
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      session_key TEXT,
      label TEXT,
      topic_key TEXT,
      topic_kind TEXT NOT NULL DEFAULT 'formal',
      thread_name TEXT,
      thread_named INTEGER NOT NULL DEFAULT 0,
      bridge_thread_id TEXT,
      owner TEXT NOT NULL DEFAULT 'bridge',
      last_completed_turn_id TEXT,
      source_thread_id TEXT,
      source_anchor_turn_id TEXT,
      head_commit TEXT,
      turn_count INTEGER NOT NULL DEFAULT 0,
      discuss_turns INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_topics_lookup
      ON topics (account_hash, workspace_key, session_key);

    CREATE TABLE IF NOT EXISTS project_bindings (
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      topic_key TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      anchor_turn_id TEXT NOT NULL,
      title_sanitized TEXT,
      cwd_short TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_hash, workspace_key, topic_key)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      job_id TEXT PRIMARY KEY,
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      topic_id TEXT,
      topic_title TEXT,
      thread_name TEXT,
      session_key TEXT,
      intent TEXT NOT NULL,
      route TEXT NOT NULL,
      route_reason TEXT,
      reply_to_job_id TEXT,
      source_thread_id TEXT,
      source_anchor_turn_id TEXT,
      bridge_thread_id TEXT,
      turn_id TEXT,
      client_user_message_id TEXT,
      state TEXT NOT NULL,
      phase TEXT,
      code TEXT,
      error_message TEXT,
      requested_model TEXT,
      requested_effort TEXT,
      server_model TEXT,
      server_effort TEXT,
      server_provider TEXT,
      evidence_source TEXT,
      rerouted_to TEXT,
      model_verified INTEGER NOT NULL DEFAULT 0,
      result_stored INTEGER NOT NULL DEFAULT 0,
      result_sha256 TEXT,
      result_total_chars INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      worker_pid INTEGER,
      worker_lease_until INTEGER,
      worker_gen INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (account_hash, workspace_key, request_id)
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_topic ON jobs (topic_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs (state);
    CREATE INDEX IF NOT EXISTS idx_jobs_thread ON jobs (bridge_thread_id, state);

    CREATE TABLE IF NOT EXISTS thread_locks (
      lock_key TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      worker_pid INTEGER,
      lease_until INTEGER NOT NULL,
      gen INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS candidates (
      ref TEXT PRIMARY KEY,
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      anchor_turn_id TEXT,
      title_sanitized TEXT,
      cwd_short TEXT,
      date_str TEXT,
      source_kind TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  // 幂等平滑迁移旧库：按需补齐自动命名、议题复用、角色指针、讨论周期与自测归档字段
  ensureColumn(db, 'topics', 'topic_key', 'TEXT');
  ensureColumn(db, 'topics', 'topic_kind', "TEXT NOT NULL DEFAULT 'formal'");
  ensureColumn(db, 'topics', 'thread_name', 'TEXT');
  ensureColumn(db, 'topics', 'thread_named', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'topics', 'purpose', "TEXT NOT NULL DEFAULT 'production'");
  ensureColumn(db, 'topics', 'test_run_id', 'TEXT');
  ensureColumn(db, 'topics', 'user_renamed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'topics', 'parent_topic_id', 'TEXT');
  ensureColumn(db, 'topics', 'derived_from_thread_id', 'TEXT');
  ensureColumn(db, 'topics', 'archived_at', 'INTEGER');
  ensureColumn(db, 'topics', 'role', 'TEXT');
  ensureColumn(db, 'jobs', 'topic_title', 'TEXT');
  ensureColumn(db, 'jobs', 'thread_name', 'TEXT');
  ensureColumn(db, 'jobs', 'purpose', "TEXT NOT NULL DEFAULT 'production'");
  ensureColumn(db, 'jobs', 'test_run_id', 'TEXT');
  ensureColumn(db, 'jobs', 'review_mode', 'TEXT');
  ensureColumn(db, 'jobs', 'design_ref', 'TEXT');
  ensureColumn(db, 'jobs', 'review_cycle_id', 'TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_topics_key
      ON topics (account_hash, workspace_key, topic_key, topic_kind);

    CREATE TABLE IF NOT EXISTS session_pointers (
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      session_key TEXT NOT NULL,
      main_topic_id TEXT,
      last_consult_job_id TEXT,
      designer_job_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (account_hash, workspace_key, session_key)
    );

    CREATE TABLE IF NOT EXISTS review_cycles (
      cycle_id TEXT PRIMARY KEY,
      account_hash TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      topic_id TEXT,
      turns_used INTEGER NOT NULL DEFAULT 0,
      max_turns INTEGER NOT NULL DEFAULT 2,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

function ensureColumn(db, tableName, colName, colDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c && c.name === colName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
  }
}

export function openStore() {
  const { home, dbPath } = resolveBridgePaths();
  if (singletonDb && singletonDbPath === dbPath) {
    return singletonDb;
  }
  closeStore();
  fs.mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(dbPath);
  initSchema(db);
  // 启动时顺便清理过期候选和结果缓存
  try {
    db.prepare('DELETE FROM candidates WHERE expires_at < ?').run(Date.now());
    cleanupExpiredResults(DEFAULTS.resultRetentionDays);
  } catch {}
  singletonDb = db;
  singletonDbPath = dbPath;
  return db;
}

export function closeStore() {
  if (singletonDb) {
    try { singletonDb.close(); } catch {}
    singletonDb = null;
    singletonDbPath = null;
  }
}

export function getPreferenceRow(db, scope, scopeKey) {
  return db.prepare(
    'SELECT scope, scope_key, model, effort, updated_at FROM preferences WHERE scope = ? AND scope_key = ?'
  ).get(scope, scopeKey) || null;
}

export function setPreferenceRow(db, scope, scopeKey, { model = null, effort = null }) {
  const now = Date.now();
  const existing = getPreferenceRow(db, scope, scopeKey);
  const nextModel = model !== undefined && model !== null ? model : existing?.model ?? null;
  const nextEffort = effort !== undefined && effort !== null ? effort : existing?.effort ?? null;
  db.prepare(`
    INSERT INTO preferences (scope, scope_key, model, effort, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(scope, scope_key) DO UPDATE SET
      model = excluded.model,
      effort = excluded.effort,
      updated_at = excluded.updated_at
  `).run(scope, scopeKey, nextModel, nextEffort, now);
  return getPreferenceRow(db, scope, scopeKey);
}

export function deletePreferenceRow(db, scope, scopeKey) {
  db.prepare('DELETE FROM preferences WHERE scope = ? AND scope_key = ?').run(scope, scopeKey);
}

/**
 * 优先级：本轮明确覆盖 > 本议题显式固定 > 项目偏好 > 用户桥接偏好 > 内置默认值
 */
export function resolveEffectivePreferences(db, {
  accountHash = 'local',
  workspaceKey = null,
  topicId = null,
  overrideModel = null,
  overrideEffort = null,
} = {}) {
  const userRow = getPreferenceRow(db, 'user', accountHash);
  const projectRow = workspaceKey ? getPreferenceRow(db, 'project', `${accountHash}:${workspaceKey}`) : null;
  const topicRow = topicId ? getPreferenceRow(db, 'topic', `${accountHash}:${topicId}`) : null;

  let model = DEFAULTS.model;
  let modelSource = 'builtin';
  if (userRow?.model) { model = userRow.model; modelSource = 'user'; }
  if (projectRow?.model) { model = projectRow.model; modelSource = 'project'; }
  if (topicRow?.model) { model = topicRow.model; modelSource = 'topic'; }
  if (overrideModel) { model = overrideModel; modelSource = 'request'; }

  let effort = DEFAULTS.effort;
  let effortSource = 'builtin';
  if (userRow?.effort) { effort = userRow.effort; effortSource = 'user'; }
  if (projectRow?.effort) { effort = projectRow.effort; effortSource = 'project'; }
  if (topicRow?.effort) { effort = topicRow.effort; effortSource = 'topic'; }
  if (overrideEffort) { effort = overrideEffort; effortSource = 'request'; }

  return {
    model,
    effort,
    sources: {
      model: modelSource,
      effort: effortSource,
    },
  };
}

export function createTopic(db, {
  topicId = randomToken('top', 8),
  accountHash,
  workspaceKey,
  sessionKey = null,
  label = null,
  topicKey = null,
  topicKind = 'formal',
  threadName = null,
  threadNamed = 0,
  purpose = 'production',
  testRunId = null,
  userRenamed = 0,
  parentTopicId = null,
  derivedFromThreadId = null,
  role = null,
  bridgeThreadId = null,
  owner = 'bridge',
  lastCompletedTurnId = null,
  sourceThreadId = null,
  sourceAnchorTurnId = null,
  headCommit = null,
}) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO topics (
      topic_id, account_hash, workspace_key, session_key, label,
      topic_key, topic_kind, thread_name, thread_named,
      purpose, test_run_id, user_renamed, parent_topic_id, derived_from_thread_id, role,
      bridge_thread_id, owner, last_completed_turn_id,
      source_thread_id, source_anchor_turn_id, head_commit,
      turn_count, discuss_turns, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
  `).run(
    topicId, accountHash, workspaceKey, sessionKey, label,
    topicKey, topicKind, threadName, threadNamed ? 1 : 0,
    purpose || 'production', testRunId || null, userRenamed ? 1 : 0,
    parentTopicId || null, derivedFromThreadId || null, role || null,
    bridgeThreadId, owner, lastCompletedTurnId,
    sourceThreadId, sourceAnchorTurnId, headCommit,
    now, now
  );
  return getTopic(db, topicId);
}

export function getTopic(db, topicId) {
  if (!topicId) return null;
  return db.prepare('SELECT * FROM topics WHERE topic_id = ?').get(topicId) || null;
}

export function findTopicByKeyOrId(db, accountHash, workspaceKey, { topicId = null, topicKey = null, formalOnly = false } = {}) {
  const kindClause = formalOnly ? " AND topic_kind = 'formal'" : '';
  if (topicId) {
    const byId = db.prepare(
      `SELECT * FROM topics WHERE topic_id = ? AND account_hash = ? AND workspace_key = ?${kindClause} LIMIT 1`
    ).get(topicId, accountHash, workspaceKey);
    if (byId) return byId;
  }
  if (topicKey) {
    return db.prepare(
      `SELECT * FROM topics WHERE account_hash = ? AND workspace_key = ? AND topic_key = ? AND bridge_thread_id IS NOT NULL${kindClause} ORDER BY updated_at DESC LIMIT 1`
    ).get(accountHash, workspaceKey, topicKey) || null;
  }
  return null;
}

export function findFormalTopicBySession(db, accountHash, workspaceKey, sessionKey) {
  if (!sessionKey) return null;
  return db.prepare(`
    SELECT * FROM topics
    WHERE account_hash = ? AND workspace_key = ? AND session_key = ?
      AND topic_kind = 'formal' AND bridge_thread_id IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1
  `).get(accountHash, workspaceKey, sessionKey) || null;
}

export function listTopicsForWorkspace(db, workspaceKey, { accountHash = null, query = '', limit = 20 } = {}) {
  const params = [workspaceKey];
  let acctClause = '';
  if (accountHash) {
    acctClause = ' AND account_hash = ?';
    params.push(accountHash);
  }
  params.push(Math.max(1, Math.min(50, Number(limit) || 20)));
  const rows = db.prepare(
    `SELECT * FROM topics WHERE workspace_key = ?${acctClause} ORDER BY updated_at DESC LIMIT ?`
  ).all(...params);
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return rows;
  return rows.filter((r) => {
    const hay = [r.topic_id, r.topic_key, r.label, r.thread_name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function updateTopic(db, topicId, patch) {
  const fields = [];
  const values = [];
  const allowed = [
    'bridge_thread_id', 'last_completed_turn_id', 'source_thread_id',
    'source_anchor_turn_id', 'head_commit', 'turn_count', 'discuss_turns',
    'label', 'topic_key', 'topic_kind', 'thread_name', 'thread_named',
    'purpose', 'test_run_id', 'user_renamed', 'parent_topic_id',
    'derived_from_thread_id', 'archived_at', 'role',
  ];
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      fields.push(`${k} = ?`);
      values.push(k === 'thread_named' || k === 'user_renamed' ? (patch[k] ? 1 : 0) : patch[k]);
    }
  }
  if (!fields.length) return getTopic(db, topicId);
  fields.push('updated_at = ?');
  values.push(Date.now(), topicId);
  db.prepare(`UPDATE topics SET ${fields.join(', ')} WHERE topic_id = ?`).run(...values);
  return getTopic(db, topicId);
}

export function getJob(db, jobId) {
  if (!jobId) return null;
  return db.prepare('SELECT * FROM jobs WHERE job_id = ?').get(jobId) || null;
}

export function getJobByRequestId(db, accountHash, workspaceKey, requestId) {
  return db.prepare(
    'SELECT * FROM jobs WHERE account_hash = ? AND workspace_key = ? AND request_id = ?'
  ).get(accountHash, workspaceKey, requestId) || null;
}

export function updateJob(db, jobId, patch) {
  const fields = [];
  const values = [];
  const allowed = [
    'topic_id', 'topic_title', 'thread_name', 'bridge_thread_id', 'turn_id', 'client_user_message_id',
    'source_thread_id', 'source_anchor_turn_id', 'state', 'phase', 'code',
    'error_message', 'server_model', 'server_effort', 'server_provider',
    'evidence_source', 'rerouted_to', 'model_verified', 'result_stored',
    'result_sha256', 'result_total_chars', 'cancel_requested',
    'worker_pid', 'worker_lease_until', 'worker_gen', 'started_at', 'completed_at',
  ];
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      fields.push(`${k} = ?`);
      values.push(patch[k]);
    }
  }
  if (!fields.length) return getJob(db, jobId);
  fields.push('updated_at = ?');
  values.push(Date.now(), jobId);
  db.prepare(`UPDATE jobs SET ${fields.join(', ')} WHERE job_id = ?`).run(...values);
  return getJob(db, jobId);
}

export function acquireLock(db, lockKey, jobId, workerPid, leaseMs = DEFAULTS.workerLeaseMs) {
  const now = Date.now();
  const leaseUntil = now + leaseMs;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT * FROM thread_locks WHERE lock_key = ?').get(lockKey);
    if (existing && existing.job_id !== jobId && existing.lease_until > now) {
      db.exec('COMMIT');
      return { acquired: false, holderJobId: existing.job_id, gen: existing.gen };
    }
    const nextGen = existing ? existing.gen + 1 : 1;
    db.prepare(`
      INSERT INTO thread_locks (lock_key, job_id, worker_pid, lease_until, gen, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(lock_key) DO UPDATE SET
        job_id = excluded.job_id,
        worker_pid = excluded.worker_pid,
        lease_until = excluded.lease_until,
        gen = excluded.gen,
        updated_at = excluded.updated_at
    `).run(lockKey, jobId, workerPid, leaseUntil, nextGen, now);
    db.exec('COMMIT');
    return { acquired: true, gen: nextGen };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function renewLock(db, lockKey, jobId, gen, leaseMs = DEFAULTS.workerLeaseMs) {
  const now = Date.now();
  db.prepare(
    'UPDATE thread_locks SET lease_until = ?, updated_at = ? WHERE lock_key = ? AND job_id = ? AND gen = ?'
  ).run(now + leaseMs, now, lockKey, jobId, gen);
}

export function releaseLock(db, lockKey, jobId) {
  db.prepare('DELETE FROM thread_locks WHERE lock_key = ? AND job_id = ?').run(lockKey, jobId);
}

export function getBinding(db, accountHash, workspaceKey, topicKey = 'default') {
  return db.prepare(
    'SELECT * FROM project_bindings WHERE account_hash = ? AND workspace_key = ? AND topic_key = ?'
  ).get(accountHash, workspaceKey, topicKey) || null;
}

export function setBinding(db, {
  accountHash, workspaceKey, topicKey = 'default',
  sourceThreadId, anchorTurnId, titleSanitized = '', cwdShort = '',
}) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO project_bindings (
      account_hash, workspace_key, topic_key, source_thread_id, anchor_turn_id,
      title_sanitized, cwd_short, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_hash, workspace_key, topic_key) DO UPDATE SET
      source_thread_id = excluded.source_thread_id,
      anchor_turn_id = excluded.anchor_turn_id,
      title_sanitized = excluded.title_sanitized,
      cwd_short = excluded.cwd_short,
      updated_at = excluded.updated_at
  `).run(accountHash, workspaceKey, topicKey, sourceThreadId, anchorTurnId, titleSanitized, cwdShort, now);
  return getBinding(db, accountHash, workspaceKey, topicKey);
}

export function deleteBinding(db, accountHash, workspaceKey, topicKey = 'default') {
  db.prepare(
    'DELETE FROM project_bindings WHERE account_hash = ? AND workspace_key = ? AND topic_key = ?'
  ).run(accountHash, workspaceKey, topicKey);
}

export function saveCandidates(db, { accountHash, workspaceKey, candidates }) {
  const now = Date.now();
  const expiresAt = now + DEFAULTS.candidateTtlMs;
  const stmt = db.prepare(`
    INSERT INTO candidates (
      ref, account_hash, workspace_key, thread_id, anchor_turn_id,
      title_sanitized, cwd_short, date_str, source_kind, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of candidates) {
    stmt.run(
      c.ref, accountHash, workspaceKey, c.threadId, c.anchorTurnId || null,
      c.titleSanitized || '', c.cwdShort || '', c.dateStr || '', c.sourceKind || '',
      expiresAt, now
    );
  }
}

export function getCandidate(db, ref, accountHash, workspaceKey) {
  if (!ref) return null;
  const row = db.prepare('SELECT * FROM candidates WHERE ref = ?').get(ref);
  if (!row) return null;
  if (row.account_hash !== accountHash || row.workspace_key !== workspaceKey) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM candidates WHERE ref = ?').run(ref);
    return null;
  }
  return row;
}

export function getSessionPointers(db, accountHash, workspaceKey, sessionKey) {
  if (!sessionKey) return null;
  return db.prepare(`
    SELECT * FROM session_pointers
    WHERE account_hash = ? AND workspace_key = ? AND session_key = ?
  `).get(accountHash, workspaceKey, sessionKey) || null;
}

export function upsertSessionPointers(db, {
  accountHash,
  workspaceKey,
  sessionKey,
  mainTopicId = undefined,
  lastConsultJobId = undefined,
  designerJobId = undefined,
}) {
  if (!sessionKey) return null;
  const existing = getSessionPointers(db, accountHash, workspaceKey, sessionKey);
  const now = Date.now();
  const nextMain = mainTopicId !== undefined ? mainTopicId : (existing?.main_topic_id || null);
  const nextLast = lastConsultJobId !== undefined ? lastConsultJobId : (existing?.last_consult_job_id || null);
  const nextDesigner = designerJobId !== undefined ? designerJobId : (existing?.designer_job_id || null);
  db.prepare(`
    INSERT INTO session_pointers (
      account_hash, workspace_key, session_key, main_topic_id, last_consult_job_id, designer_job_id, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_hash, workspace_key, session_key) DO UPDATE SET
      main_topic_id = excluded.main_topic_id,
      last_consult_job_id = excluded.last_consult_job_id,
      designer_job_id = excluded.designer_job_id,
      updated_at = excluded.updated_at
  `).run(accountHash, workspaceKey, sessionKey, nextMain, nextLast, nextDesigner, now);
  return getSessionPointers(db, accountHash, workspaceKey, sessionKey);
}

export function getReviewCycle(db, cycleId) {
  if (!cycleId) return null;
  return db.prepare('SELECT * FROM review_cycles WHERE cycle_id = ?').get(String(cycleId)) || null;
}

export function ensureReviewCycle(db, {
  cycleId,
  accountHash,
  workspaceKey,
  topicId = null,
  maxTurns = DEFAULTS.maxDiscussTurns,
}) {
  const existing = getReviewCycle(db, cycleId);
  if (existing) return existing;
  const now = Date.now();
  db.prepare(`
    INSERT INTO review_cycles (cycle_id, account_hash, workspace_key, topic_id, turns_used, max_turns, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?, ?)
  `).run(String(cycleId), accountHash, workspaceKey, topicId, maxTurns, now, now);
  return getReviewCycle(db, cycleId);
}

export function incrementReviewCycleTurns(db, cycleId) {
  const existing = getReviewCycle(db, cycleId);
  if (!existing) return null;
  db.prepare('UPDATE review_cycles SET turns_used = turns_used + 1, updated_at = ? WHERE cycle_id = ?')
    .run(Date.now(), String(cycleId));
  return getReviewCycle(db, cycleId);
}

export function listDerivedTopics(db, accountHash, workspaceKey, topicOrThreadId) {
  return db.prepare(`
    SELECT * FROM topics
    WHERE account_hash = ? AND workspace_key = ?
      AND (parent_topic_id = ? OR source_thread_id = ? OR derived_from_thread_id = ?)
  `).all(accountHash, workspaceKey, topicOrThreadId, topicOrThreadId, topicOrThreadId);
}

export function invalidateAccountEphemeralState(db, activeAccountHash) {
  if (!activeAccountHash) return;
  try {
    db.prepare('DELETE FROM candidates WHERE account_hash != ?').run(activeAccountHash);
  } catch {}
}
