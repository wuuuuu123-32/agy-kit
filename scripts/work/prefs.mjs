// ⑤ 有范围、期限和撤销能力的偏好管理（白名单强类型 + 不可信来源拒绝 + 并发修订冲突）
import { randomUUID } from 'node:crypto';
import { ensureWritableDb, parseJsonSafe, withWorkDb } from './db.mjs';
import { envelope, isModuleEnabled } from './redact.mjs';

const SCOPE_ORDER = [
  'explicit',
  'turn',
  'task',
  'session',
  'project_task_type',
  'project',
  'task_type',
  'user',
  'default',
];

const UNTRUSTED_SOURCES = new Set(['web_snippet', 'log', 'model_output', 'untrusted', 'document', 'email']);

export const PREF_SCHEMA = Object.freeze({
  'project.layout': { type: 'string_or_object', default: 'default' },
  'ui.noFocus': { type: 'boolean', default: false },
  'ui.noPopup': { type: 'boolean', default: false },
  'routing.priority': { type: 'enum', values: ['speed', 'balanced', 'cost'], default: 'balanced' },
  'report.detail': { type: 'enum', values: ['brief', 'normal', 'full'], default: 'brief' },
  'codex.model': { type: 'string', default: 'gpt-6.3-astra' },
  'codex.effort': {
    type: 'enum',
    values: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    default: 'high',
  },
  'codex.autoArchiveSelfTest': { type: 'boolean', default: false },
});

function validateTypedValue(key, value) {
  const def = PREF_SCHEMA[key];
  if (!def) {
    // 允许私有 Skill 使用 custom.<namespace>.<name> 扩展，严禁在公共仓硬编码个人业务字段
    if (/^custom\.[a-z][a-z0-9_-]*\.[a-z][a-z0-9_.-]*$/i.test(key)) {
      if (typeof value === 'boolean' || typeof value === 'number') return { ok: true, value };
      if (typeof value === 'string' && value.length <= 120 && !/[<>]|javascript:|powershell|cmd\.exe/i.test(value)) {
        return { ok: true, value: value.trim() };
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) return { ok: true, value };
      return { ok: false, reason: 'invalid_custom_value' };
    }
    return { ok: false, reason: 'unknown_key' };
  }
  if (def.type === 'boolean') {
    return typeof value === 'boolean' ? { ok: true, value } : { ok: false, reason: 'expected_boolean' };
  }
  if (def.type === 'enum') {
    const v = typeof value === 'string' ? value.toLowerCase() : value;
    return def.values.includes(v) ? { ok: true, value: v } : { ok: false, reason: `expected_one_of:${def.values.join('|')}` };
  }
  if (def.type === 'string') {
    if (typeof value !== 'string' || !value.trim() || value.length > 120) {
      return { ok: false, reason: 'expected_short_string' };
    }
    if (/[<>]|javascript:|powershell|cmd\.exe/i.test(value)) {
      return { ok: false, reason: 'script_like_value_rejected' };
    }
    return { ok: true, value: value.trim() };
  }
  if (def.type === 'string_or_object') {
    if (typeof value === 'string' && value.trim() && value.length <= 120 && !/[<>]|javascript:/i.test(value)) {
      return { ok: true, value: value.trim() };
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return { ok: true, value };
    }
    return { ok: false, reason: 'expected_string_or_object' };
  }
  return { ok: false, reason: 'unsupported_type' };
}

export function resolveExpiry(raw, nowMs = Date.now()) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  if (s === '今晚' || s.toLowerCase() === 'tonight') {
    const d = new Date(nowMs);
    d.setHours(23, 59, 59, 999);
    return d.getTime();
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function isRowExpired(db, row, ctx = {}, nowMs = Date.now()) {
  if (!row || !row.enabled) return true;
  if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= nowMs) {
    return true;
  }
  if (row.end_event === 'task_finish' && row.scope === 'task') {
    const t = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(row.scope_ref);
    if (t && (t.state === 'done' || t.state === 'cancelled')) {
      return true;
    }
  }
  if (row.scope === 'turn' && ctx.requestId && row.scope_ref !== String(ctx.requestId)) {
    return true;
  }
  if (row.scope === 'turn' && !ctx.requestId) {
    return true;
  }
  return false;
}

function writeRevision(db, {
  prefKey, scope, scopeRef, revision, previousRevision, action,
  typedValueJson, sourceKind, expiresAt, endEvent, enabled,
}) {
  db.prepare(`
    INSERT INTO preference_revisions (
      pref_key, scope, scope_ref, revision, previous_revision, action,
      typed_value_json, source_kind, expires_at, end_event, enabled, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    prefKey, scope, scopeRef, revision, previousRevision ?? null, action,
    typedValueJson ?? null, sourceKind || 'user', expiresAt ?? null, endEvent || null,
    enabled ? 1 : 0, Date.now()
  );
}

export function setPreference(input = {}, opts = {}) {
  if (!isModuleEnabled('prefs', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'prefs' } });
  }
  const sourceKind = String(input.sourceKind || 'user').trim().toLowerCase();
  if (UNTRUSTED_SOURCES.has(sourceKind) || input.untrusted === true) {
    return envelope({
      ok: false,
      code: 'UNTRUSTED_SOURCE',
      data: { newRules: 0, externalWrites: 0, reason: 'material_injection_rejected' },
    });
  }
  const key = String(input.key || '').trim();
  const checked = validateTypedValue(key, input.value);
  if (!checked.ok) {
    return envelope({ ok: false, code: 'INVALID_PREFERENCE', data: { key, reason: checked.reason, newRules: 0 } });
  }
  const scope = String(input.scope || 'user').trim();
  if (!SCOPE_ORDER.includes(scope) || scope === 'default' || scope === 'explicit') {
    return envelope({ ok: false, code: 'INVALID_SCOPE', data: { scope, newRules: 0 } });
  }
  const scopeRef = input.scopeRef !== undefined && input.scopeRef !== null ? String(input.scopeRef) : '';
  const now = typeof input.nowMs === 'number' ? input.nowMs : Date.now();
  const expiresAt = resolveExpiry(input.expiresAt, now);
  const endEvent = input.endEvent ? String(input.endEvent) : (scope === 'task' ? 'task_finish' : null);

  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = db.prepare(`
        SELECT * FROM preferences WHERE pref_key = ? AND scope = ? AND scope_ref = ?
      `).get(key, scope, scopeRef);

      if (existing && input.expectedRevision !== undefined && existing.revision !== Number(input.expectedRevision)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'REVISION_CONFLICT',
          data: {
            key,
            scope,
            scopeRef,
            revision: existing.revision,
            source: existing.source_kind,
            lostUpdates: 0,
          },
        });
      }

      const prevRev = existing ? existing.revision : null;
      const newRev = existing ? existing.revision + 1 : 1;
      const valJson = JSON.stringify(checked.value);

      if (existing) {
        db.prepare(`
          UPDATE preferences
          SET typed_value_json = ?, source_kind = ?, expires_at = ?, end_event = ?,
              revision = ?, previous_revision = ?, enabled = 1, created_at = ?
          WHERE pref_id = ?
        `).run(valJson, input.writerId || sourceKind, expiresAt, endEvent, newRev, prevRev, now, existing.pref_id);
      } else {
        db.prepare(`
          INSERT INTO preferences (
            pref_id, pref_key, typed_value_json, scope, scope_ref, source_kind,
            created_at, expires_at, end_event, revision, previous_revision, enabled
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(`pref-${randomUUID().slice(0, 8)}`, key, valJson, scope, scopeRef, input.writerId || sourceKind, now, expiresAt, endEvent, newRev, prevRev);
      }

      writeRevision(db, {
        prefKey: key,
        scope,
        scopeRef,
        revision: newRev,
        previousRevision: prevRev,
        action: 'set',
        typedValueJson: valJson,
        sourceKind: input.writerId || sourceKind,
        expiresAt,
        endEvent,
        enabled: true,
      });

      db.exec('COMMIT;');
      return envelope({
        ok: true,
        code: 'OK',
        data: {
          key,
          value: checked.value,
          scope,
          scopeRef,
          revision: newRev,
          previousRevision: prevRev,
          expiresAt,
          endEvent,
          source: input.writerId || sourceKind,
          globalUnchanged: scope !== 'user',
        },
      });
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function resetPreference(input = {}, opts = {}) {
  if (!isModuleEnabled('prefs', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'prefs' } });
  }
  const key = String(input.key || '').trim();
  const scope = String(input.scope || 'project').trim();
  const scopeRef = input.scopeRef !== undefined && input.scopeRef !== null ? String(input.scopeRef) : '';
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = db.prepare(`
        SELECT * FROM preferences WHERE pref_key = ? AND scope = ? AND scope_ref = ?
      `).get(key, scope, scopeRef);
      if (!existing) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'PREF_NOT_FOUND', data: { key, scope, scopeRef } });
      }
      if (input.expectedRevision !== undefined && existing.revision !== Number(input.expectedRevision)) {
        db.exec('ROLLBACK;');
        return envelope({
          ok: false,
          code: 'REVISION_CONFLICT',
          data: { key, scope, scopeRef, revision: existing.revision, source: existing.source_kind },
        });
      }
      const prevRev = existing.revision;
      const newRev = existing.revision + 1;
      db.prepare(`
        UPDATE preferences SET enabled = 0, previous_revision = ?, revision = ? WHERE pref_id = ?
      `).run(prevRev, newRev, existing.pref_id);
      writeRevision(db, {
        prefKey: key,
        scope,
        scopeRef,
        revision: newRev,
        previousRevision: prevRev,
        action: 'reset',
        typedValueJson: null,
        sourceKind: input.writerId || 'user',
        expiresAt: null,
        endEvent: null,
        enabled: false,
      });
      db.exec('COMMIT;');
      const explained = explainPreference({ ...input, key }, opts);
      return envelope({
        ok: true,
        code: 'OK',
        data: { key, scope, scopeRef, reset: true, revision: newRev, effective: explained.data },
      });
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function undoPreference(input = {}, opts = {}) {
  if (!isModuleEnabled('prefs', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'prefs' } });
  }
  const key = String(input.key || '').trim();
  const scope = String(input.scope || 'project').trim();
  const scopeRef = input.scopeRef !== undefined && input.scopeRef !== null ? String(input.scopeRef) : '';
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    db.exec('BEGIN IMMEDIATE;');
    try {
      const revs = db.prepare(`
        SELECT * FROM preference_revisions
        WHERE pref_key = ? AND scope = ? AND scope_ref = ?
        ORDER BY rev_id DESC LIMIT 2
      `).all(key, scope, scopeRef);
      if (revs.length < 2) {
        db.exec('ROLLBACK;');
        return envelope({ ok: false, code: 'NOTHING_TO_UNDO', data: { key, scope, scopeRef } });
      }
      const latest = revs[0];
      const restoreTarget = revs[1];
      const newRev = latest.revision + 1;
      db.prepare(`
        UPDATE preferences
        SET typed_value_json = ?, source_kind = ?, expires_at = ?, end_event = ?,
            enabled = ?, previous_revision = ?, revision = ?
        WHERE pref_key = ? AND scope = ? AND scope_ref = ?
      `).run(
        restoreTarget.typed_value_json,
        restoreTarget.source_kind || 'user',
        restoreTarget.expires_at ?? null,
        restoreTarget.end_event ?? null,
        restoreTarget.enabled ? 1 : 0,
        latest.revision,
        newRev,
        key,
        scope,
        scopeRef
      );
      writeRevision(db, {
        prefKey: key,
        scope,
        scopeRef,
        revision: newRev,
        previousRevision: latest.revision,
        action: 'undo',
        typedValueJson: restoreTarget.typed_value_json,
        sourceKind: restoreTarget.source_kind || 'user',
        expiresAt: restoreTarget.expires_at ?? null,
        endEvent: restoreTarget.end_event ?? null,
        enabled: Boolean(restoreTarget.enabled),
      });
      db.exec('COMMIT;');
      const explained = explainPreference({ ...input, key }, opts);
      return envelope({
        ok: true,
        code: 'OK',
        data: { key, scope, scopeRef, undone: true, revision: newRev, effective: explained.data },
      });
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  });
}

export function explainPreference(input = {}, opts = {}) {
  const key = String(input.key || '').trim();
  const isCustom = /^custom\.[a-z][a-z0-9_-]*\.[a-z][a-z0-9_.-]*$/i.test(key);
  const def = PREF_SCHEMA[key] || (isCustom ? { default: null } : null);
  if (!def) {
    return envelope({ ok: false, code: 'INVALID_PREFERENCE', data: { key, reason: 'unknown_key' } });
  }
  const now = typeof input.nowMs === 'number' ? input.nowMs : Date.now();
  const ctx = {
    requestId: input.requestId || null,
    taskId: input.taskId || null,
    sessionKey: input.sessionKey || null,
    project: input.project || null,
    taskType: input.taskType || null,
  };

  if (input.explicit !== undefined) {
    const chk = validateTypedValue(key, input.explicit);
    if (chk.ok) {
      return envelope({
        ok: true,
        code: 'OK',
        data: {
          key,
          value: chk.value,
          source: 'explicit',
          scope: 'explicit',
          scopeRef: '',
          temporaryOverride: true,
          expiresAt: null,
          overridden: [],
          foregroundActions: 0,
          newSubmits: 0,
        },
      });
    }
  }

  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) {
      return envelope({
        ok: true,
        code: 'OK',
        data: {
          key,
          value: def.default,
          source: 'default',
          scope: 'default',
          scopeRef: '',
          temporaryOverride: false,
          expiresAt: null,
          overridden: [],
          foregroundActions: 0,
          newSubmits: 0,
        },
      });
    }

    const candidates = [
      ctx.requestId ? { scope: 'turn', ref: String(ctx.requestId) } : null,
      ctx.taskId ? { scope: 'task', ref: String(ctx.taskId) } : null,
      ctx.sessionKey ? { scope: 'session', ref: String(ctx.sessionKey) } : null,
      ctx.project && ctx.taskType ? { scope: 'project_task_type', ref: `${ctx.project}::${ctx.taskType}` } : null,
      ctx.project ? { scope: 'project', ref: String(ctx.project) } : null,
      ctx.taskType ? { scope: 'task_type', ref: String(ctx.taskType) } : null,
      { scope: 'user', ref: '' },
    ].filter(Boolean);

    const matched = [];
    for (const c of candidates) {
      const row = db.prepare(`
        SELECT * FROM preferences WHERE pref_key = ? AND scope = ? AND scope_ref = ?
      `).get(key, c.scope, c.ref);
      if (!row) continue;
      if (isRowExpired(db, row, ctx, now)) continue;
      matched.push({
        scope: row.scope,
        scopeRef: row.scope_ref,
        value: parseJsonSafe(row.typed_value_json, def.default),
        source: row.source_kind || row.scope,
        revision: row.revision,
        expiresAt: row.expires_at ?? null,
        endEvent: row.end_event || null,
      });
    }

    const winner = matched[0] || {
      scope: 'default',
      scopeRef: '',
      value: def.default,
      source: 'default',
      revision: 0,
      expiresAt: null,
      endEvent: null,
    };
    const isTemporary = ['turn', 'task', 'session'].includes(winner.scope) || winner.expiresAt !== null;

    return envelope({
      ok: true,
      code: 'OK',
      data: {
        key,
        value: winner.value,
        source: winner.scope === 'default' ? 'default' : winner.scope,
        sourceKind: winner.source,
        scope: winner.scope,
        scopeRef: winner.scopeRef,
        revision: winner.revision,
        temporaryOverride: Boolean(isTemporary),
        expiresAt: winner.expiresAt,
        endEvent: winner.endEvent,
        delegatedTo: (key === 'codex.model' || key === 'codex.effort') ? 'codex_preferences' : null,
        overridden: matched.slice(1),
        foregroundActions: 0,
        newSubmits: 0,
      },
    });
  });
}

export function listPreferences(opts = {}) {
  return withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
    if (!db) return envelope({ ok: true, code: 'OK', data: { preferences: [] } });
    const rows = db.prepare('SELECT * FROM preferences ORDER BY pref_key, scope, scope_ref').all();
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        preferences: rows.map((r) => ({
          key: r.pref_key,
          value: parseJsonSafe(r.typed_value_json, null),
          scope: r.scope,
          scopeRef: r.scope_ref,
          sourceKind: r.source_kind,
          enabled: Boolean(r.enabled),
          revision: r.revision,
          expiresAt: r.expires_at ?? null,
          endEvent: r.end_event || null,
        })),
      },
    });
  });
}

export function handlePrefsCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'set': return setPreference(payload, opts);
    case 'reset': return resetPreference(payload, opts);
    case 'undo': return undoPreference(payload, opts);
    case 'explain': return explainPreference(payload, opts);
    case 'list': return listPreferences(opts);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'prefs', action } });
  }
}
