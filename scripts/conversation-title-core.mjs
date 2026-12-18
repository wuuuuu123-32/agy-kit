import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUNCT_ONLY_RE = /^[\p{P}\p{S}]+$/u;
const HAN_RE = /[\u4E00-\u9FFF]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const DEFAULT_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 30000;
const LOCK_WAIT_MS = 6000;

export class TitleError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'TitleError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export function isValidConversationId(id) {
  return typeof id === 'string' && CONV_ID_RE.test(id.trim());
}

export function normalizeConversationId(id) {
  const clean = String(id || '').trim().toLowerCase();
  if (!CONV_ID_RE.test(clean)) {
    throw new TitleError('INVALID_ARGS', `非法的对话 ID（需为完整 UUID）: ${String(id || '')}`);
  }
  return clean;
}

export function sanitizeTitle(raw, { mode = 'manual' } = {}) {
  if (typeof raw !== 'string') {
    throw new TitleError('INVALID_ARGS', '标题必须为字符串');
  }
  const normalized = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    throw new TitleError('INVALID_ARGS', '标题不能为空');
  }
  if (PUNCT_ONLY_RE.test(normalized)) {
    throw new TitleError('INVALID_ARGS', '标题不能仅包含标点或符号');
  }

  const chars = Array.from(normalized);
  const maxLen = mode === 'auto' ? 32 : 64;
  if (chars.length > maxLen) {
    throw new TitleError('INVALID_ARGS', `标题过长（当前 ${chars.length} 字，上限 ${maxLen} 字）`);
  }
  if (mode === 'auto' && !HAN_RE.test(normalized)) {
    throw new TitleError('INVALID_ARGS', '首轮自动命名标题必须包含简体中文');
  }
  return normalized;
}

export function parseLoopbackAddress(rawAddr) {
  const raw = String(rawAddr || '').trim();
  if (!raw || /[/?#@\\\s]/.test(raw)) {
    throw new TitleError('INVALID_ARGS', '非法的本地服务地址格式');
  }
  let host = '';
  let portStr = '';
  if (raw.startsWith('[')) {
    const m = /^(\[::1\]):(\d{1,5})$/.exec(raw);
    if (!m) throw new TitleError('INVALID_ARGS', '仅允许连接本机回环地址（localhost / 127.0.0.1 / [::1]）');
    host = m[1];
    portStr = m[2];
  } else {
    const idx = raw.lastIndexOf(':');
    if (idx <= 0) throw new TitleError('INVALID_ARGS', '本地服务地址缺少端口');
    host = raw.slice(0, idx).toLowerCase();
    portStr = raw.slice(idx + 1);
    if (!LOOPBACK_HOSTS.has(host) || !/^\d{1,5}$/.test(portStr)) {
      throw new TitleError('INVALID_ARGS', '仅允许连接本机回环地址（localhost / 127.0.0.1 / [::1]）');
    }
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TitleError('INVALID_ARGS', '本地服务地址端口无效');
  }
  return { host, port, origin: `http://${host}:${port}` };
}

export function resolveDbPath(overridePath) {
  const envPath = String(overridePath || process.env.AGY_CONV_TITLES_DB || '').trim();
  return envPath ? path.resolve(envPath) : path.join(__dirname, 'conversation-titles.db');
}

export function resolveLegacyJsonPath(dbPath, overrideLegacyPath) {
  const envLegacy = String(overrideLegacyPath || process.env.AGY_CONV_TITLES_LEGACY_JSON || '').trim();
  return envLegacy ? path.resolve(envLegacy) : path.join(path.dirname(dbPath), '.conv-titles.json');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  return code === 'ERR_SQLITE_ERROR' && (msg.includes('locked') || msg.includes('busy'));
}

function withSqliteBusyRetry(fn, attempts = 10) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return fn();
    } catch (err) {
      if (isSqliteBusyError(err) && i < attempts - 1) {
        lastErr = err;
        sleepSync(20 + Math.min(80, i * 12));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function readAndValidateLegacyJson(legacyPath) {
  let raw;
  try {
    raw = fs.readFileSync(legacyPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new TitleError('LOCK_READ_FAILED', `读取旧锁表失败: ${err?.message || err}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new TitleError('LOCK_READ_FAILED', `旧锁表 JSON 格式损坏，已停止写入以保护数据: ${err?.message || err}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TitleError('LOCK_READ_FAILED', '旧锁表顶层结构异常（非对象），已停止写入以保护数据');
  }

  const entries = [];
  for (const [key, val] of Object.entries(parsed)) {
    if (!isValidConversationId(key)) {
      throw new TitleError('LOCK_READ_FAILED', `旧锁表包含非法对话 ID (${key})，已停止写入以保护数据`);
    }
    if (!val || typeof val !== 'object' || Array.isArray(val) || typeof val.title !== 'string' || !val.title.trim()) {
      throw new TitleError('LOCK_READ_FAILED', `旧锁表条目 ${key} 结构异常，已停止写入以保护数据`);
    }
    const cleanTitle = val.title.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
    if (!cleanTitle) {
      throw new TitleError('LOCK_READ_FAILED', `旧锁表条目 ${key} 标题无效，已停止写入以保护数据`);
    }
    const updatedAt = typeof val.updatedAt === 'string' && val.updatedAt.trim()
      ? val.updatedAt.trim()
      : new Date().toISOString();
    entries.push({
      conversationId: key.trim().toLowerCase(),
      title: cleanTitle,
      updatedAt,
    });
  }
  return entries;
}

function ensureMigrated(db, dbPath, legacyJsonPath) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'migrated_legacy_json'").get();
  if (row?.value === '1') return;

  const legacyPath = resolveLegacyJsonPath(dbPath, legacyJsonPath);
  const legacyEntries = readAndValidateLegacyJson(legacyPath);
  if (legacyEntries === null) return;

  withSqliteBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const again = db.prepare("SELECT value FROM meta WHERE key = 'migrated_legacy_json'").get();
      if (again?.value !== '1') {
        const stmt = db.prepare(`
          INSERT OR IGNORE INTO conversation_titles (conversation_id, title, updated_at, revision)
          VALUES (?, ?, ?, 1)
        `);
        for (const item of legacyEntries) {
          stmt.run(item.conversationId, item.title, item.updatedAt);
        }
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_legacy_json', '1')").run();
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

function openLockDb({ dbPath, legacyJsonPath, readOnly = false } = {}) {
  const resolved = resolveDbPath(dbPath);
  if (readOnly && !fs.existsSync(resolved)) {
    const legacyPath = resolveLegacyJsonPath(resolved, legacyJsonPath);
    if (!fs.existsSync(legacyPath)) return null;
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  try {
    withSqliteBusyRetry(() => {
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_titles (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    });
    ensureMigrated(db, resolved, legacyJsonPath);
    return db;
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
}

async function withConversationLock(convId, dbPath, fn) {
  const resolved = resolveDbPath(dbPath);
  const lockDir = path.join(path.dirname(resolved), '.title-locks');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, `${convId}.lock`);
  const token = crypto.randomUUID();
  const payload = JSON.stringify({ token, pid: process.pid, createdAt: Date.now() });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw new TitleError('LOCK_WRITE_FAILED', `创建会话互斥锁失败: ${err?.message || err}`);
      }
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {}
      await sleepAsync(25 + Math.floor(Math.random() * 45));
    }
  }

  if (!acquired) {
    throw new TitleError('LOCK_WRITE_FAILED', `等待对话 ${convId.slice(0, 8)} 并发锁超时`);
  }

  try {
    return await fn();
  } finally {
    try {
      const current = fs.readFileSync(lockFile, 'utf8');
      if (current.includes(token)) {
        fs.unlinkSync(lockFile);
      }
    } catch {}
  }
}

export function getServiceCapabilities(env = process.env) {
  const rawAddr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const convId = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  let validAddr = false;
  if (rawAddr) {
    try {
      parseLoopbackAddress(rawAddr);
      validAddr = true;
    } catch {}
  }
  return {
    hasLsAddress: Boolean(rawAddr),
    hasValidLsAddress: validAddr,
    hasCsrfToken: Boolean(token),
    hasConversationId: isValidConversationId(convId),
    canUpdateRemote: Boolean(validAddr && token),
  };
}

export async function callConversationService(method, body, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const rawAddr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !token) {
    throw new TitleError('SERVICE_UNAVAILABLE', '缺少本地对话服务环境变量（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN）');
  }
  const { origin } = parseLoopbackAddress(rawAddr);
  const url = `${origin}/product.v1.ConversationService/${method}`;

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new TitleError('TIMEOUT', `${method} 请求超时（>${timeoutMs}ms），结果待确认`);
    }
    throw new TitleError('SERVICE_UNAVAILABLE', `无法连接本地对话服务: ${err?.message || err}`);
  }

  let text = '';
  try {
    text = await resp.text();
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new TitleError('TIMEOUT', `${method} 读取响应超时，结果待确认`);
    }
    throw new TitleError('SERVICE_UNAVAILABLE', `读取对话服务响应失败: ${err?.message || err}`);
  }

  if (!resp.ok) {
    const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (resp.status === 401 || resp.status === 403) {
      throw new TitleError('AUTH_FAILED', `当前服务授权已失效 (HTTP ${resp.status})`);
    }
    if (resp.status === 404) {
      throw new TitleError('NOT_FOUND', `对话不存在或不可访问 (HTTP 404)`);
    }
    throw new TitleError('SERVICE_UNAVAILABLE', `${method} HTTP ${resp.status}${snippet ? `: ${snippet}` : ''}`);
  }

  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new TitleError('INVALID_RESPONSE', `${method} 返回了非 JSON 响应`);
  }
}

async function getRemoteTitle(convId, env, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const data = await callConversationService('GetConversation', { conversationId: convId }, { env, timeoutMs });
  return {
    title: String(data?.annotations?.title || '').trim(),
    conversation: data,
  };
}

async function updateRemoteWithVerification(convId, title, env) {
  try {
    const updated = await callConversationService(
      'UpdateConversation',
      { conversationId: convId, annotations: { title } },
      { env, timeoutMs: DEFAULT_TIMEOUT_MS }
    );
    const actual = String(updated?.annotations?.title || '').trim();
    if (actual !== title) {
      throw new TitleError('INVALID_RESPONSE', `服务端返回标题 (${actual}) 与目标 (${title}) 不一致`);
    }
    return { ok: true, uncertain: false, recoveredFromTimeout: false, conversation: updated };
  } catch (err) {
    if (err instanceof TitleError && err.code === 'TIMEOUT') {
      try {
        const probe = await getRemoteTitle(convId, env, 2000);
        if (probe.title === title) {
          return { ok: true, uncertain: false, recoveredFromTimeout: true, conversation: probe.conversation };
        }
      } catch {}
      return { ok: false, uncertain: true, error: err };
    }
    throw err;
  }
}

function getLockRecord(db, convId) {
  const row = db.prepare(
    'SELECT conversation_id, title, updated_at, revision FROM conversation_titles WHERE conversation_id = ?'
  ).get(convId);
  if (!row) return null;
  return {
    conversationId: row.conversation_id,
    title: row.title,
    updatedAt: row.updated_at,
    revision: Number(row.revision) || 1,
  };
}

function upsertLockRecord(db, convId, title) {
  const now = new Date().toISOString();
  return withSqliteBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const cur = getLockRecord(db, convId);
      const nextRev = cur ? cur.revision + 1 : 1;
      db.prepare(`
        INSERT INTO conversation_titles (conversation_id, title, updated_at, revision)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          title = excluded.title,
          updated_at = excluded.updated_at,
          revision = excluded.revision
      `).run(convId, title, now, nextRev);
      db.exec('COMMIT;');
      return { conversationId: convId, title, updatedAt: now, revision: nextRev };
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

function deleteLockRecord(db, convId) {
  return withSqliteBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const cur = getLockRecord(db, convId);
      if (cur) {
        db.prepare('DELETE FROM conversation_titles WHERE conversation_id = ?').run(convId);
      }
      db.exec('COMMIT;');
      return cur;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function readLockMap({ dbPath, legacyJsonPath } = {}) {
  let db = null;
  try {
    db = openLockDb({ dbPath, legacyJsonPath, readOnly: true });
    if (!db) {
      return { map: {}, version: 'empty', error: null };
    }
    const dv = db.prepare('PRAGMA data_version').get()?.data_version ?? 0;
    const rows = db.prepare('SELECT conversation_id, title, updated_at, revision FROM conversation_titles').all();
    const map = {};
    for (const r of rows) {
      map[r.conversation_id] = {
        title: r.title,
        updatedAt: r.updated_at,
        revision: Number(r.revision) || 1,
      };
    }
    return { map, version: `${resolveDbPath(dbPath)}:${dv}:${rows.length}`, error: null };
  } catch (err) {
    return { map: {}, version: 'error', error: err };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function getLock(convId, { dbPath, legacyJsonPath } = {}) {
  const cid = normalizeConversationId(convId);
  const db = openLockDb({ dbPath, legacyJsonPath, readOnly: true });
  if (!db) return null;
  try {
    return getLockRecord(db, cid);
  } finally {
    try { db.close(); } catch {}
  }
}

export async function setOrLockTitle({
  convId,
  title,
  force = false,
  ifEmpty = false,
  autoMode = false,
  expectedRevision,
  env = process.env,
  dbPath,
  legacyJsonPath,
} = {}) {
  const cid = normalizeConversationId(convId);
  const cleanTitle = sanitizeTitle(title, { mode: autoMode ? 'auto' : 'manual' });
  const resolvedDb = resolveDbPath(dbPath);

  return withConversationLock(cid, resolvedDb, async () => {
    const db = openLockDb({ dbPath: resolvedDb, legacyJsonPath });
    try {
      const existing = getLockRecord(db, cid);
      if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) {
        throw new TitleError('REVISION_CONFLICT', '对话标题状态已变更，请刷新后重试', {
          currentRevision: existing?.revision ?? 0,
        });
      }

      if (!force && existing) {
        const remote = await getRemoteTitle(cid, env);
        if (remote.title === existing.title) {
          return {
            status: 'unchanged',
            convId: cid,
            title: existing.title,
            revision: existing.revision,
            locked: true,
          };
        }
        if (!remote.title) {
          const upd = await updateRemoteWithVerification(cid, existing.title, env);
          if (upd.uncertain) {
            return {
              status: 'uncertain',
              convId: cid,
              title: existing.title,
              revision: existing.revision,
              errorCode: 'TIMEOUT',
              message: '恢复请求超时，远端状态待核对',
            };
          }
          return {
            status: 'restored',
            convId: cid,
            title: existing.title,
            revision: existing.revision,
            locked: true,
            recoveredFromTimeout: upd.recoveredFromTimeout,
          };
        }
        return {
          status: 'conflict',
          convId: cid,
          title: existing.title,
          lockedTitle: existing.title,
          remoteTitle: remote.title,
          revision: existing.revision,
          locked: true,
        };
      }

      if (!force && !existing) {
        const remote = await getRemoteTitle(cid, env);
        if (remote.title) {
          return {
            status: 'preserved_remote',
            convId: cid,
            title: remote.title,
            remoteTitle: remote.title,
            requestedTitle: cleanTitle,
            revision: 0,
            locked: false,
            ifEmpty,
          };
        }
      }

      const upd = await updateRemoteWithVerification(cid, cleanTitle, env);
      if (upd.uncertain) {
        return {
          status: 'uncertain',
          convId: cid,
          title: cleanTitle,
          revision: existing?.revision ?? 0,
          errorCode: 'TIMEOUT',
          message: '改名请求超时，远端是否成功待核对',
        };
      }

      try {
        const saved = upsertLockRecord(db, cid, cleanTitle);
        return {
          status: 'updated',
          convId: cid,
          title: saved.title,
          revision: saved.revision,
          locked: true,
          recoveredFromTimeout: upd.recoveredFromTimeout,
        };
      } catch (err) {
        return {
          status: 'partial',
          convId: cid,
          title: cleanTitle,
          revision: existing?.revision ?? 0,
          errorCode: 'LOCK_WRITE_FAILED',
          message: `远端已更新为「${cleanTitle}」，但本地锁库保存失败: ${err?.message || err}`,
        };
      }
    } finally {
      try { db.close(); } catch {}
    }
  });
}

export async function restoreTitle({
  convId,
  expectedRevision,
  env = process.env,
  dbPath,
  legacyJsonPath,
} = {}) {
  const cid = normalizeConversationId(convId);
  const resolvedDb = resolveDbPath(dbPath);

  return withConversationLock(cid, resolvedDb, async () => {
    const db = openLockDb({ dbPath: resolvedDb, legacyJsonPath });
    try {
      const existing = getLockRecord(db, cid);
      if (!existing) {
        throw new TitleError('NOT_FOUND', `锁库中未找到对话 ${cid.slice(0, 8)} 的锁定标题`);
      }
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new TitleError('REVISION_CONFLICT', '对话标题状态已变更，请刷新后重试', {
          currentRevision: existing.revision,
        });
      }
      const remote = await getRemoteTitle(cid, env);
      if (remote.title === existing.title) {
        return {
          status: 'unchanged',
          convId: cid,
          title: existing.title,
          revision: existing.revision,
          locked: true,
        };
      }
      const upd = await updateRemoteWithVerification(cid, existing.title, env);
      if (upd.uncertain) {
        return {
          status: 'uncertain',
          convId: cid,
          title: existing.title,
          revision: existing.revision,
          errorCode: 'TIMEOUT',
          message: '恢复请求超时，远端状态待核对',
        };
      }
      return {
        status: 'restored',
        convId: cid,
        title: existing.title,
        revision: existing.revision,
        locked: true,
        recoveredFromTimeout: upd.recoveredFromTimeout,
      };
    } finally {
      try { db.close(); } catch {}
    }
  });
}

export async function unlockTitle({
  convId,
  expectedRevision,
  dbPath,
  legacyJsonPath,
} = {}) {
  const cid = normalizeConversationId(convId);
  const resolvedDb = resolveDbPath(dbPath);

  return withConversationLock(cid, resolvedDb, async () => {
    const db = openLockDb({ dbPath: resolvedDb, legacyJsonPath });
    try {
      const existing = getLockRecord(db, cid);
      if (!existing) {
        if (expectedRevision !== undefined && expectedRevision !== 0) {
          throw new TitleError('REVISION_CONFLICT', '对话标题状态已变更，请刷新后重试', { currentRevision: 0 });
        }
        return { status: 'unchanged', convId: cid, locked: false, revision: 0 };
      }
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new TitleError('REVISION_CONFLICT', '对话标题状态已变更，请刷新后重试', {
          currentRevision: existing.revision,
        });
      }
      deleteLockRecord(db, cid);
      return {
        status: 'unlocked',
        convId: cid,
        previousTitle: existing.title,
        locked: false,
        revision: 0,
      };
    } finally {
      try { db.close(); } catch {}
    }
  });
}

export function deriveTitleState({ dbTitle = '', lockedTitle = '', remoteTitle = null } = {}) {
  const dbT = String(dbTitle || '').trim();
  const lockT = String(lockedTitle || '').trim();
  const observedRemote = remoteTitle !== null && remoteTitle !== undefined ? String(remoteTitle).trim() : null;
  const effectiveRemote = observedRemote !== null ? observedRemote : dbT;

  if (!lockT) return 'unlocked';
  if (!effectiveRemote) return 'missing';
  if (effectiveRemote !== lockT) return 'conflict';
  return 'locked';
}

export async function getTitleState({
  convId,
  dbTitle = '',
  preview = '',
  probeRemote = false,
  env = process.env,
  dbPath,
  legacyJsonPath,
} = {}) {
  const cid = normalizeConversationId(convId);
  const caps = getServiceCapabilities(env);
  let lock = null;
  let lockError = '';
  try {
    lock = getLock(cid, { dbPath, legacyJsonPath });
  } catch (err) {
    lockError = err?.message || String(err);
  }

  let remoteTitle = null;
  let serviceStatus = caps.canUpdateRemote ? 'ready' : 'read_only';
  let serviceError = '';
  if (probeRemote && caps.canUpdateRemote) {
    try {
      const r = await getRemoteTitle(cid, env, 3500);
      remoteTitle = r.title;
    } catch (err) {
      serviceStatus = err instanceof TitleError ? err.code : 'SERVICE_UNAVAILABLE';
      serviceError = err?.message || String(err);
    }
  }

  const dbT = String(dbTitle || '').trim();
  const prevT = String(preview || '').trim();
  const lockedTitle = lock?.title || '';
  const state = deriveTitleState({ dbTitle: dbT, lockedTitle, remoteTitle });
  const displayTitle = lockedTitle || remoteTitle || dbT || prevT || `未命名对话 (${cid.slice(0, 8)})`;

  return {
    conversationId: cid,
    displayTitle,
    remoteTitle: remoteTitle !== null ? remoteTitle : dbT,
    dbTitle: dbT,
    lockedTitle,
    state,
    revision: lock?.revision ?? 0,
    canUpdate: caps.canUpdateRemote && (serviceStatus === 'ready'),
    serviceStatus,
    serviceError,
    lockError,
    capabilities: caps,
  };
}

export async function manageTitle({
  convId,
  action,
  title,
  expectedRevision,
  env = process.env,
  dbPath,
  legacyJsonPath,
} = {}) {
  const cid = normalizeConversationId(convId);
  const resolvedDb = resolveDbPath(dbPath);

  if (action === 'rename') {
    return setOrLockTitle({ convId: cid, title, force: true, expectedRevision, env, dbPath: resolvedDb, legacyJsonPath });
  }
  if (action === 'restore') {
    return restoreTitle({ convId: cid, expectedRevision, env, dbPath: resolvedDb, legacyJsonPath });
  }
  if (action === 'unlock') {
    return unlockTitle({ convId: cid, expectedRevision, dbPath: resolvedDb, legacyJsonPath });
  }
  if (action === 'lock' || action === 'adopt_remote') {
    return withConversationLock(cid, resolvedDb, async () => {
      const db = openLockDb({ dbPath: resolvedDb, legacyJsonPath });
      try {
        const existing = getLockRecord(db, cid);
        if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) {
          throw new TitleError('REVISION_CONFLICT', '对话标题状态已变更，请刷新后重试', {
            currentRevision: existing?.revision ?? 0,
          });
        }
        let targetTitle = '';
        if (action === 'adopt_remote') {
          const remote = await getRemoteTitle(cid, env);
          if (!remote.title) {
            throw new TitleError('INVALID_ARGS', '当前远端标题为空，无法采纳为锁定标题');
          }
          targetTitle = sanitizeTitle(remote.title, { mode: 'manual' });
        } else if (typeof title === 'string' && title.trim()) {
          targetTitle = sanitizeTitle(title, { mode: 'manual' });
        } else {
          const remote = await getRemoteTitle(cid, env);
          if (!remote.title) {
            throw new TitleError('INVALID_ARGS', '当前对话标题为空，请先输入新标题');
          }
          targetTitle = sanitizeTitle(remote.title, { mode: 'manual' });
        }

        if (existing && existing.title === targetTitle) {
          return { status: 'unchanged', convId: cid, title: existing.title, revision: existing.revision, locked: true };
        }
        const saved = upsertLockRecord(db, cid, targetTitle);
        return { status: 'locked', convId: cid, title: saved.title, revision: saved.revision, locked: true };
      } finally {
        try { db.close(); } catch {}
      }
    });
  }
  throw new TitleError('INVALID_ARGS', `未知操作类型: ${String(action || '')}`);
}
