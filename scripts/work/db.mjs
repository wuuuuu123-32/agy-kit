// agy-work 本地轻量 SQLite 索引（按需建库、前向迁移、降级只读保护）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 1;

export function resolveWorkDbPath(explicitPath = '') {
  if (explicitPath && String(explicitPath).trim()) {
    return path.resolve(String(explicitPath).trim());
  }
  if (process.env.AGY_WORK_DB && process.env.AGY_WORK_DB.trim()) {
    return path.resolve(process.env.AGY_WORK_DB.trim());
  }
  const home = process.env.AGY_WORK_HOME && process.env.AGY_WORK_HOME.trim()
    ? path.resolve(process.env.AGY_WORK_HOME.trim())
    : path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy-kit', 'work');
  return path.join(home, 'state.sqlite');
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    parent_task_id TEXT,
    workspace_key TEXT NOT NULL,
    workspace_ref TEXT,
    git_branch TEXT,
    git_head TEXT,
    is_git INTEGER NOT NULL DEFAULT 0,
    title TEXT,
    goal TEXT,
    episode_id TEXT,
    state TEXT NOT NULL,
    cursor_json TEXT,
    constraints_json TEXT,
    unresolved_json TEXT,
    next_action TEXT,
    pref_ref_json TEXT,
    consultations_json TEXT,
    summary_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks (parent_task_id);
  CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks (state);
  CREATE INDEX IF NOT EXISTS idx_tasks_ws ON tasks (workspace_key, updated_at);

  CREATE TABLE IF NOT EXISTS session_focus (
    session_key TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_operations (
    operation_id TEXT PRIMARY KEY,
    task_id TEXT,
    action TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_evidence (
    task_id TEXT NOT NULL,
    ref TEXT NOT NULL,
    digest TEXT NOT NULL,
    meta_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, ref)
  );

  CREATE TABLE IF NOT EXISTS task_job_refs (
    task_id TEXT NOT NULL,
    backend TEXT NOT NULL,
    job_id TEXT NOT NULL,
    request_id TEXT,
    state TEXT NOT NULL,
    last_seen TEXT,
    payload_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, backend, job_id)
  );

  CREATE TABLE IF NOT EXISTS preferences (
    pref_id TEXT PRIMARY KEY,
    pref_key TEXT NOT NULL,
    typed_value_json TEXT,
    scope TEXT NOT NULL,
    scope_ref TEXT NOT NULL DEFAULT '',
    source_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    end_event TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    previous_revision INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pref_scope_key ON preferences (pref_key, scope, scope_ref);

  CREATE TABLE IF NOT EXISTS preference_revisions (
    rev_id INTEGER PRIMARY KEY AUTOINCREMENT,
    pref_key TEXT NOT NULL,
    scope TEXT NOT NULL,
    scope_ref TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL,
    previous_revision INTEGER,
    action TEXT NOT NULL,
    typed_value_json TEXT,
    source_kind TEXT,
    expires_at INTEGER,
    end_event TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pref_rev_lookup ON preference_revisions (pref_key, scope, scope_ref, rev_id);

  CREATE TABLE IF NOT EXISTS trace_events (
    event_id TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    trace_id TEXT,
    task_id TEXT,
    episode_id TEXT,
    attempt_id TEXT,
    backend TEXT,
    backend_ref TEXT,
    event_type TEXT NOT NULL,
    at_utc TEXT NOT NULL,
    elapsed_ms INTEGER,
    reason_code TEXT,
    requested_model TEXT,
    reported_model TEXT,
    effort_evidence TEXT,
    build_id TEXT,
    quality_flag TEXT,
    purpose TEXT NOT NULL DEFAULT 'production',
    dedup_key TEXT,
    meta_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_trace_task ON trace_events (task_id, at_utc);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_trace_dedup ON trace_events (dedup_key) WHERE dedup_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS review_designs (
    design_ref TEXT PRIMARY KEY,
    task_id TEXT,
    design_job_id TEXT,
    topic_id TEXT,
    thread_id TEXT,
    turn_id TEXT,
    answer_digest TEXT,
    baseline TEXT,
    criteria_version TEXT,
    criteria_json TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS study_sources (
    course_id TEXT NOT NULL,
    edition TEXT NOT NULL,
    source_id TEXT NOT NULL,
    page INTEGER,
    chapter TEXT,
    problem_no TEXT NOT NULL,
    stem_fingerprint TEXT NOT NULL,
    figures_json TEXT,
    manual_status TEXT NOT NULL DEFAULT 'pending',
    meta_json TEXT,
    PRIMARY KEY (course_id, edition, source_id, problem_no)
  );

  CREATE TABLE IF NOT EXISTS study_concepts (
    course_id TEXT NOT NULL,
    concept_id TEXT NOT NULL,
    prereqs_json TEXT,
    sources_json TEXT,
    exam_evidence_json TEXT,
    lecture_anchor TEXT,
    examples_json TEXT,
    exercises_json TEXT,
    solutions_json TEXT,
    mastery_state TEXT NOT NULL DEFAULT 'unknown',
    retained_core INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (course_id, concept_id)
  );

  CREATE TABLE IF NOT EXISTS study_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL,
    chapter TEXT,
    version_tag TEXT,
    coverage_json TEXT NOT NULL,
    links_json TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS maint_cases (
    case_id TEXT PRIMARY KEY,
    device_alias TEXT NOT NULL,
    hardware_json TEXT,
    occurred_at TEXT,
    time_precision TEXT,
    observation TEXT,
    recent_changes_json TEXT,
    evidence_refs_json TEXT,
    hypotheses_json TEXT,
    excluded_json TEXT,
    verification_json TEXT,
    next_step TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS maint_changes (
    change_id TEXT PRIMARY KEY,
    case_id TEXT,
    target_key TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    backup_ref TEXT,
    operator_type TEXT NOT NULL DEFAULT 'user_approved',
    verified INTEGER NOT NULL DEFAULT 0,
    verification_json TEXT,
    rollback_precondition_json TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS maint_baselines (
    device_alias TEXT NOT NULL,
    snapshot_key TEXT NOT NULL,
    baseline_json TEXT NOT NULL,
    captured_at INTEGER NOT NULL,
    PRIMARY KEY (device_alias, snapshot_key)
  );
`;

function backupDbFile(dbPath) {
  if (!fs.existsSync(dbPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${dbPath}.bak.${stamp}`;
  fs.copyFileSync(dbPath, bak);
  return bak;
}

export function openWorkDb({ create = false, dbPath = '' } = {}) {
  const target = resolveWorkDbPath(dbPath);
  const exists = fs.existsSync(target);
  if (!exists && !create) {
    return null;
  }
  if (!exists) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const db = new DatabaseSync(target);
  db.exec('PRAGMA busy_timeout = 5000;');

  // 检查现有 schemaVersion，防止旧代码破坏新库
  let existingVersion = 0;
  let hasMeta = false;
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
    if (row) {
      hasMeta = true;
      const v = db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get();
      if (v && v.value) existingVersion = Number(v.value) || 0;
    }
  } catch {}

  if (existingVersion > CURRENT_SCHEMA_VERSION) {
    // 降级保护：绝不清空重建，只读返回并标记 readOnlyNewerSchema
    return Object.assign(db, {
      workDbPath: target,
      schemaVersion: existingVersion,
      readOnlyNewerSchema: true,
    });
  }

  if (!create && !hasMeta) {
    db.close();
    return null;
  }

  if (create && (existingVersion < CURRENT_SCHEMA_VERSION || !hasMeta)) {
    if (exists && existingVersion > 0) {
      try { backupDbFile(target); } catch {}
    }
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(SCHEMA_SQL);
      const now = Date.now();
      db.prepare(`
        INSERT INTO meta (key, value, updated_at) VALUES ('schemaVersion', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(String(CURRENT_SCHEMA_VERSION), now);
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      db.close();
      throw err;
    }
  }

  return Object.assign(db, {
    workDbPath: target,
    schemaVersion: existingVersion || CURRENT_SCHEMA_VERSION,
    readOnlyNewerSchema: false,
  });
}

export function withWorkDb({ create = false, dbPath = '' }, fn) {
  const db = openWorkDb({ create, dbPath });
  if (!db) return fn(null);
  try {
    return fn(db);
  } finally {
    try { db.close(); } catch {}
  }
}

export function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function ensureWritableDb(db) {
  if (!db) return { ok: false, code: 'DB_UNAVAILABLE' };
  if (db.readOnlyNewerSchema) return { ok: false, code: 'SCHEMA_NEWER_READONLY' };
  return { ok: true };
}
