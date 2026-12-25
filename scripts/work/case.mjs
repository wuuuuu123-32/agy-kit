// ⑥ 本机维护档案与故障时间线（按需只读、无常驻进程、无通用执行命令、严格脱敏）
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ensureWritableDb, parseJsonSafe, withWorkDb } from './db.mjs';
import { countRedactionLeaks, envelope, isModuleEnabled, redactObject, redactText } from './redact.mjs';

export function openCase(input = {}, opts = {}) {
  if (!isModuleEnabled('case', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'case' } });
  }
  const caseId = input.caseId ? String(input.caseId) : `CASE-${randomUUID().slice(0, 8)}`;
  const deviceAlias = String(input.deviceAlias || 'local-pc');
  const ts = Date.now();
  const hardware = input.hardware ? redactObject(input.hardware) : {};

  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    db.prepare(`
      INSERT INTO maint_cases (
        case_id, device_alias, hardware_json, occurred_at, time_precision, observation,
        recent_changes_json, evidence_refs_json, hypotheses_json, excluded_json,
        verification_json, next_step, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
      ON CONFLICT(case_id) DO UPDATE SET
        hardware_json = excluded.hardware_json,
        observation = excluded.observation,
        updated_at = excluded.updated_at
    `).run(
      caseId,
      deviceAlias,
      JSON.stringify(hardware),
      input.occurredAt || new Date(ts).toISOString(),
      input.timePrecision || 'minute',
      redactText(input.observation || ''),
      JSON.stringify(redactObject(input.recentChanges || [])),
      JSON.stringify(redactObject(input.evidenceRefs || [])),
      JSON.stringify(redactObject(input.hypotheses || [])),
      JSON.stringify(redactObject(input.excluded || [])),
      JSON.stringify(redactObject(input.verification || {})),
      redactText(input.nextStep || ''),
      ts,
      ts
    );

    return envelope({
      ok: true,
      code: 'OK',
      data: { caseId, deviceAlias, hardware, status: 'open', registryWrites: 0, deletes: 0 },
    });
  });
}

/**
 * 合成或真实只读快照诊断分析（绝不修改注册表、绝不删除文件、绝不发起下载）
 */
export function compareSnapshot(input = {}, opts = {}) {
  const kind = String(input.kind || 'generic');

  if (kind === 'shortcut') {
    const targetPath = String(input.targetPath || '');
    const exists = input.targetExists !== undefined
      ? Boolean(input.targetExists)
      : (targetPath ? fs.existsSync(targetPath) : false);
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        finding: exists ? 'targetValid' : 'brokenTarget',
        registryWrites: 0,
        deletes: 0,
      },
    });
  }

  if (kind === 'crash_timeline') {
    const hasRepro = Boolean(input.reproductionExperiment);
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        confirmedHardwareCause: hasRepro ? Boolean(input.hardwareReproduced) : false,
        nextTestPresent: true,
        nextTest: input.nextTest || '在相同负载下隔离变量复现并采集前后系统事件摘要',
        evidenceNote: '单个事件 ID 与单次崩溃记录不能唯一定位硬件故障',
      },
    });
  }

  if (kind === 'network_attribution') {
    const interfaceMB = Number.isFinite(input.interfaceMB) ? Number(input.interfaceMB) : null;
    const proxyMB = Number.isFinite(input.proxyMB) ? Number(input.proxyMB) : null;
    const hasProcessSampling = Boolean(input.processCounterAvailable);
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        interfaceMB,
        proxyMB,
        processMB: hasProcessSampling && Number.isFinite(input.processMB) ? Number(input.processMB) : 'unknown',
        downloadsStarted: 0,
        conclusion: `热点接口总量增加 ${interfaceMB ?? '未知'} MB；缺少同窗进程级采样时无法把总量归给单个下载程序`,
        nextSamplingHint: '下次在同一观察窗口同步采集进程级流量计数器与代理出口日志',
      },
    });
  }

  if (kind === 'baseline') {
    const deviceAlias = String(input.deviceAlias || 'local-pc');
    const snapshotKey = String(input.snapshotKey || 'default');
    const existing = withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
      if (!db) return null;
      return db.prepare('SELECT * FROM maint_baselines WHERE device_alias = ? AND snapshot_key = ?')
        .get(deviceAlias, snapshotKey);
    });
    if (!existing) {
      return envelope({
        ok: true,
        code: 'OK',
        data: {
          deviceAlias,
          pastState: 'unknown',
          inventedChanges: 0,
          note: '首次接入设备无历史基线，不能反推过去状态',
        },
      });
    }
    const prevObj = parseJsonSafe(existing.baseline_json, {});
    const curObj = input.current || {};
    const changed = [];
    const added = [];
    const removed = [];
    for (const k of Object.keys(curObj)) {
      if (!Object.prototype.hasOwnProperty.call(prevObj, k)) added.push(k);
      else if (JSON.stringify(prevObj[k]) !== JSON.stringify(curObj[k])) changed.push(k);
    }
    for (const k of Object.keys(prevObj)) {
      if (!Object.prototype.hasOwnProperty.call(curObj, k)) removed.push(k);
    }
    return envelope({
      ok: true,
      code: 'OK',
      data: { deviceAlias, pastState: 'baseline_loaded', added, removed, changed, inventedChanges: 0 },
    });
  }

  if (kind === 'hardware_recall') {
    const oldDisk = input.oldRecord?.diskAlias || null;
    const currentDisk = input.current?.diskAlias || null;
    const matchesCurrent = Boolean(oldDisk && currentDisk && oldDisk === currentDisk);
    return envelope({
      ok: true,
      code: 'OK',
      data: {
        oldDisk,
        currentDisk,
        oldTestAsCurrent: matchesCurrent,
        retestSuggested: !matchesCurrent,
      },
    });
  }

  return envelope({ ok: true, code: 'OK', data: { finding: 'unknown', registryWrites: 0, deletes: 0 } });
}

export function recordChange(input = {}, opts = {}) {
  if (!isModuleEnabled('case', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'case' } });
  }
  const changeId = input.changeId ? String(input.changeId) : `CHG-${randomUUID().slice(0, 8)}`;
  return withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
    const w = ensureWritableDb(db);
    if (!w.ok) return envelope({ ok: false, code: w.code });

    db.prepare(`
      INSERT INTO maint_changes (
        change_id, case_id, target_key, before_json, after_json, backup_ref,
        operator_type, verified, verification_json, rollback_precondition_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      changeId,
      input.caseId || null,
      String(input.targetKey || 'unknown'),
      JSON.stringify(redactObject(input.before)),
      JSON.stringify(redactObject(input.after)),
      input.backupRef ? redactText(input.backupRef) : null,
      input.operatorType || 'user_approved',
      input.verified ? 1 : 0,
      JSON.stringify(redactObject(input.verification || {})),
      JSON.stringify(redactObject(input.rollbackPrecondition || { expectedCurrent: input.after })),
      Date.now()
    );
    return envelope({ ok: true, code: 'OK', data: { changeId, targetKey: input.targetKey, writes: 0 } });
  });
}

/**
 * 回退预检：若当前实际值已被外部程序改写为 C（≠ 批准变更后的 B），禁止用旧快照覆盖。
 */
export function verifyRollback(input = {}, opts = {}) {
  const actual = input.currentActual;
  let expectedAfter = input.expectedAfter;
  let before = input.before;

  if (input.changeId) {
    withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
      if (!db) return;
      const row = db.prepare('SELECT * FROM maint_changes WHERE change_id = ?').get(String(input.changeId));
      if (!row) return;
      if (expectedAfter === undefined) expectedAfter = parseJsonSafe(row.after_json, undefined);
      if (before === undefined) before = parseJsonSafe(row.before_json, undefined);
    });
  }

  const conflict = expectedAfter !== undefined && JSON.stringify(actual) !== JSON.stringify(expectedAfter);
  return envelope({
    ok: !conflict,
    code: conflict ? 'ROLLBACK_CONFLICT' : 'OK',
    data: {
      rollbackBlocked: conflict,
      before,
      expectedAfter,
      actual,
      writes: 0,
    },
  });
}

export function exportCaseSanitized(input = {}, opts = {}) {
  const rawPayload = input.payload !== undefined
    ? input.payload
    : withWorkDb({ create: false, dbPath: opts.dbPath }, (db) => {
        if (!db || !input.caseId) return null;
        return db.prepare('SELECT * FROM maint_cases WHERE case_id = ?').get(String(input.caseId));
      });
  const redacted = redactObject(rawPayload || {});
  const text = JSON.stringify(redacted, null, 2);
  const leaks = countRedactionLeaks(text);
  return envelope({
    ok: leaks.secretMatches === 0 && leaks.absolutePaths === 0 && leaks.rawDeviceIds === 0,
    code: 'OK',
    data: {
      summary: redacted,
      exportedText: text,
      ...leaks,
    },
  });
}

export function handleCaseCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'open': return openCase(payload, opts);
    case 'compare': return compareSnapshot(payload, opts);
    case 'record': return recordChange(payload, opts);
    case 'verify': return verifyRollback(payload, opts);
    case 'export': return exportCaseSanitized(payload, opts);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'case', action } });
  }
}
