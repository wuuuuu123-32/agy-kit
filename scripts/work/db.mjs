// agy-work 本地轻量 SQLite 索引（按需建库、前向迁移、降级只读保护）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 1;

export function resolveWorkDbPath(explicitPath = '', env = process.env) {
  if (explicitPath && String(explicitPath).trim()) {
    return path.resolve(String(explicitPath).trim());
  }
  if (env.AGY_WORK_DB && env.AGY_WORK_DB.trim()) {
    return path.resolve(env.AGY_WORK_DB.trim());
  }
  const home = env.AGY_WORK_HOME && env.AGY_WORK_HOME.trim()
    ? path.resolve(env.AGY_WORK_HOME.trim())
    : path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy-kit', 'work');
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
  CREATE INDEX IF NOT EXISTS idx_tasks_ws_branch_state ON tasks (workspace_key, is_git, git_branch, state, updated_at);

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
  CREATE INDEX IF NOT EXISTS idx_task_ops_task ON task_operations (task_id);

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
  CREATE INDEX IF NOT EXISTS idx_task_job_refs_job ON task_job_refs (backend, job_id);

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
`;

const INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_tasks_ws_branch_state ON tasks (workspace_key, is_git, git_branch, state, updated_at);
  CREATE INDEX IF NOT EXISTS idx_task_ops_task ON task_operations (task_id);
  CREATE INDEX IF NOT EXISTS idx_task_job_refs_job ON task_job_refs (backend, job_id);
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
  } else if (create && existingVersion === CURRENT_SCHEMA_VERSION) {
    // 幂等补齐新增二级索引，不升级 schemaVersion，保持只读兼容性。
    try { db.exec(INDEX_SQL); } catch {}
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

// 通用只读 SQLite 保护打开器：静止 WAL 使用 ?immutable=1 零旁文件；活跃 WAL 使用正常只读事务读取未 checkpoint 行。
export function withReadOnlySqliteSafe(dbPath, fn, { requireSchemaVersion = null } = {}) {
  const file = resolveWorkDbPath(dbPath);
  try { fs.statSync(file); } catch (err) {
    if (err.code === 'ENOENT') return fn(null);
    throw err;
  }
  const wal = file + '-wal', shm = file + '-shm', journal = file + '-journal';
  const stat = () => {
    const info = fs.statSync(file, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  };
  const before = stat();
  const idle = !fs.existsSync(wal) && !fs.existsSync(shm);
  if (fs.existsSync(journal) || (!idle && !(fs.existsSync(wal) && fs.existsSync(shm)))) {
    throw new Error('工作库处于切换状态');
  }
  const source = idle ? pathToFileURL(file).href + '?immutable=1' : file;
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;');
    if (requireSchemaVersion !== null) {
      const version = db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get();
      if (Number(version?.value) !== requireSchemaVersion) {
        throw Object.assign(new Error('不兼容的工作库版本'), { code: 'SCHEMA_UNSUPPORTED' });
      }
    }
    const result = fn(db);
    if (idle && (before !== stat() || [wal, shm, journal].some(name => fs.existsSync(name)))) {
      throw new Error('读取期间工作库已变化');
    }
    return result;
  } finally { db.close(); }
}

// 快照与复核查询专用。不要在这里初始化、升级、改变日志模式或清理数据。
export function withReadOnlyWorkDb(dbPath, fn) {
  return withReadOnlySqliteSafe(dbPath, fn, { requireSchemaVersion: CURRENT_SCHEMA_VERSION });
}
