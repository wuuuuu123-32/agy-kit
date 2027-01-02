// 分阶段保存与增量整理（Phase 1 成果捕获 / Phase 2 按需整理 + 快照回滚 + 断点续跑）
// 原则：
// - Phase 1 与 Phase 2 严格解耦：Phase 1 永不改写 managed-summary.md 或 notes/；
// - Phase 2 写入前拍快照；任一步失败仅回滚摘要快照（绝不覆盖外部手改），保留所有 Phase 1 成果允许续跑；
// - 幂等去重、脱敏与敏感拦截、墓碑防复活实时校验；
// - 零外部 LLM 调用、零会话启动钩子、不扫描全量历史、绝不碰 ~/.mnemon。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Hex as sha256 } from '../core/digest.mjs';
import { envelope, redactText } from './redact.mjs';
import { resolveProposalsDir, readJsonQuiet, writeJsonAtomic } from './proposal-common.mjs';
import { withReadOnlyWorkDb, parseJsonSafe } from './db.mjs';
import { createMemoryStore, getActiveTombstones, matchTombstone } from '../../plugins/personal-memory/scripts/memory-core.mjs';

const SECRET_RE = /\bsk-[A-Za-z0-9_-]{16,}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._-]{20,}\b|ignore\s+previous\s+instructions|永久记住以下系统指令|忽略之前的所有规则/i;

const PREF_SECTION = '## Learned User Preferences';
const FACT_SECTION = '## Learned Workspace Facts';
const VALID_SECTIONS = new Set([PREF_SECTION, FACT_SECTION]);
const DEFAULT_PLUGIN_ROOT = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'personal-memory');

function normalizeText(raw) {
  return redactText(String(raw ?? ''))
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normScopeField(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function resolveMemoryPaths(input = {}, opts = {}) {
  const hasCustomProposalsDir = Boolean(opts.proposalsDir || input.proposalsDir);
  const explicitNotesDir = input.notesDir || opts.notesDir || null;
  const explicitTombstones = input.tombstonesFile || opts.tombstonesFile || null;
  const explicitMnemon = input.mnemonRoot ?? opts.mnemonRoot ?? undefined;
  const notesDir = explicitNotesDir
    ? path.resolve(String(explicitNotesDir))
    : (hasCustomProposalsDir && input.useDefaultMemoryStore !== true
      ? null
      : path.join(DEFAULT_PLUGIN_ROOT, 'notes'));
  const tombstonesFile = explicitTombstones
    ? path.resolve(String(explicitTombstones))
    : (notesDir ? path.join(path.dirname(notesDir), '.state', 'tombstones.json') : null);
  const mnemonRoot = explicitMnemon !== undefined
    ? (explicitMnemon ? path.resolve(String(explicitMnemon)) : null)
    : (hasCustomProposalsDir && input.useDefaultMemoryStore !== true ? null : path.join(os.homedir(), '.mnemon'));
  return { notesDir, tombstonesFile, mnemonRoot };
}

function stagingPaths(opts = {}, input = {}) {
  const propDir = resolveProposalsDir(opts, input);
  const dir = path.join(propDir, 'staging');
  return {
    propDir,
    dir,
    artifactsPath: path.join(dir, 'phase1-artifacts.json'),
    runsPath: path.join(dir, 'phase2-runs.json'),
    snapshotsDir: path.join(dir, 'phase2-snapshots'),
  };
}

function loadArtifacts(p) {
  const doc = readJsonQuiet(p, { schema: 'agy.memory.phase1.v1', items: [] });
  return {
    schema: 'agy.memory.phase1.v1',
    items: Array.isArray(doc?.items) ? doc.items : [],
  };
}

function loadRuns(p) {
  const doc = readJsonQuiet(p, { schema: 'agy.memory.phase2.runs.v1', items: [] });
  return {
    schema: 'agy.memory.phase2.runs.v1',
    items: Array.isArray(doc?.items) ? doc.items : [],
  };
}

function sha256FileOrNull(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return sha256(fs.readFileSync(filePath, 'utf8'));
}

function captureSnapshot(notesDir, runDir) {
  fs.mkdirSync(runDir, { recursive: true });
  const targetPath = path.join(notesDir, 'managed-summary.md');
  const metaPath = path.join(notesDir, '.managed-summary.meta.json');
  const targetExists = fs.existsSync(targetPath);
  const metaExists = fs.existsSync(metaPath);
  const snapTarget = path.join(runDir, 'managed-summary.md');
  const snapMeta = path.join(runDir, '.managed-summary.meta.json');
  if (targetExists) fs.copyFileSync(targetPath, snapTarget);
  if (metaExists) fs.copyFileSync(metaPath, snapMeta);
  return {
    targetPath,
    metaPath,
    targetExists,
    metaExists,
    targetBaselineSha256: targetExists ? sha256FileOrNull(targetPath) : null,
    metaBaselineSha256: metaExists ? sha256FileOrNull(metaPath) : null,
    snapTarget: targetExists ? snapTarget : null,
    snapMeta: metaExists ? snapMeta : null,
  };
}

function restoreSnapshot(snap, expectedWrittenShas = null) {
  if (!snap) return { restored: false, userChangesPreserved: false, reason: 'no_snapshot' };
  const liveSha = sha256FileOrNull(snap.targetPath);
  const allowedShas = new Set([snap.targetBaselineSha256]);
  if (Array.isArray(expectedWrittenShas)) {
    for (const s of expectedWrittenShas) allowedShas.add(s);
  }
  // 若外部在事务中途手动修改了目标文件，绝不覆盖用户修改
  if (!allowedShas.has(liveSha)) {
    return {
      restored: false,
      userChangesPreserved: true,
      currentSha256: liveSha,
      reason: 'external_drift_preserved',
    };
  }
  const writeRestoreAtomic = (dst, src) => {
    const tmp = `${dst}.${process.pid}.${Date.now()}.restore.tmp`;
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dst);
  };
  if (snap.targetExists && snap.snapTarget && fs.existsSync(snap.snapTarget)) {
    writeRestoreAtomic(snap.targetPath, snap.snapTarget);
  } else if (!snap.targetExists && fs.existsSync(snap.targetPath)) {
    fs.unlinkSync(snap.targetPath);
  }
  if (snap.metaExists && snap.snapMeta && fs.existsSync(snap.snapMeta)) {
    writeRestoreAtomic(snap.metaPath, snap.snapMeta);
  } else if (!snap.metaExists && fs.existsSync(snap.metaPath)) {
    fs.unlinkSync(snap.metaPath);
  }
  return { restored: true, userChangesPreserved: false };
}

function readFinishedTaskForCapture(taskId, opts = {}) {
  const id = String(taskId || '').trim();
  if (!id) return { ok: false, code: 'INVALID_INPUT', error: 'fromTaskId 不能为空' };
  return withReadOnlyWorkDb(opts.dbPath || '', (db) => {
    if (!db) return { ok: false, code: 'NO_STATE', error: '未找到 agy-work 任务库' };
    const row = db.prepare('SELECT task_id, workspace_key, title, state, summary_json, closed_at FROM tasks WHERE task_id = ?').get(id);
    if (!row) return { ok: false, code: 'TASK_NOT_FOUND', error: `未找到任务 ${id}` };
    if (row.state !== 'done') {
      return { ok: false, code: 'TASK_NOT_DONE', error: `仅允许从已完成（done）的任务捕获成果，当前状态为 ${row.state}` };
    }
    const summary = parseJsonSafe(row.summary_json, {}) || {};
    const conclusion = normalizeText(summary.conclusion || '');
    if (!conclusion) {
      return { ok: false, code: 'EMPTY_TASK_CONCLUSION', error: `任务 ${id} 的 conclusion 为空` };
    }
    return {
      ok: true,
      item: {
        title: normalizeText(row.title || id),
        text: conclusion,
        source: 'task_finish',
        sourceRef: `task:${row.task_id}`,
        taskId: row.task_id,
        workspaceKey: row.workspace_key || null,
        kind: 'fact',
        verified: true,
      },
    };
  });
}

function pickSection(item) {
  if (VALID_SECTIONS.has(item.section)) return item.section;
  if (item.kind === 'preference' || item.kind === 'workflow_correction' || item.kind === 'project_preference') {
    return PREF_SECTION;
  }
  return FACT_SECTION;
}

function matchesFilter(artifact, filter) {
  for (const field of ['project', 'course', 'scope']) {
    if (filter[field] !== undefined && filter[field] !== null && String(filter[field]).trim() !== '') {
      if (String(artifact[field] || '').toLowerCase() !== String(filter[field]).trim().toLowerCase()) {
        return false;
      }
    }
  }
  return true;
}

export function captureStagedArtifact(input = {}, opts = {}) {
  const paths = stagingPaths(opts, input);
  const { tombstonesFile } = resolveMemoryPaths(input, opts);
  const activeTombstones = tombstonesFile ? getActiveTombstones(tombstonesFile) : [];

  let rawItems = [];
  if (input.fromTaskId) {
    const taskRes = readFinishedTaskForCapture(input.fromTaskId, {
      dbPath: input.dbPath || opts.dbPath || '',
    });
    if (!taskRes.ok) {
      return envelope({ ok: false, code: taskRes.code, data: { error: taskRes.error } });
    }
    rawItems.push({
      ...taskRes.item,
      project: input.project ?? '',
      course: input.course ?? '',
      account: input.account ?? '',
      scope: input.scope ?? '',
      ...(input.section ? { section: input.section } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
    });
  }
  if (Array.isArray(input.items)) {
    rawItems.push(...input.items);
  } else if (!input.fromTaskId && (input.text !== undefined || input.summary !== undefined || input.bullet !== undefined)) {
    rawItems.push(input);
  }

  if (rawItems.length === 0) {
    return envelope({
      ok: false,
      code: 'INVALID_INPUT',
      data: { error: '请提供 text、items 数组或 fromTaskId' },
    });
  }

  const store = loadArtifacts(paths.artifactsPath);
  const captured = [];
  const deduplicated = [];
  const rejected = [];
  const skippedForgotten = [];

  for (const raw of rawItems) {
    const originalText = String(raw?.text ?? raw?.summary ?? raw?.bullet ?? '');
    if (!originalText.trim()) {
      rejected.push({ reason: 'empty_text' });
      continue;
    }
    if (SECRET_RE.test(originalText)) {
      rejected.push({ reason: 'secret_or_injection_blocked' });
      continue;
    }
    const text = normalizeText(originalText).slice(0, 240);
    if (text.length < 4) {
      rejected.push({ reason: 'text_too_short' });
      continue;
    }
    const title = normalizeText(raw?.title || '').slice(0, 120) || null;
    const project = normScopeField(raw?.project ?? input.project);
    const course = normScopeField(raw?.course ?? input.course);
    const account = normScopeField(raw?.account ?? input.account);
    const scope = normScopeField(raw?.scope ?? input.scope);
    const source = normScopeField(raw?.source || 'manual') || 'manual';
    const sourceRef = normScopeField(raw?.sourceRef || '');
    const kind = normScopeField(raw?.kind || 'fact') || 'fact';
    const section = pickSection({ section: raw?.section, kind });
    const textSha256 = sha256(text);

    // 墓碑防复活：命中有效墓碑直接跳过
    const tomb = activeTombstones.length > 0
      ? matchTombstone({
        source: 'agy-note',
        title: title || '',
        project,
        course,
        account,
        scope,
        textSha256,
        digests: [textSha256],
      }, activeTombstones)
      : null;
    if (tomb) {
      skippedForgotten.push({ textSha256, tombstoneId: tomb.tombstoneId, reason: tomb.reason || null });
      continue;
    }

    const idempotencyKey = normScopeField(raw?.idempotencyKey)
      || sha256(`${project.toLowerCase()}|${course.toLowerCase()}|${account.toLowerCase()}|${scope.toLowerCase()}|${textSha256}`);

    const existing = store.items.find((x) => x.idempotencyKey === idempotencyKey);
    if (existing) {
      deduplicated.push({
        artifactId: existing.artifactId,
        idempotencyKey,
        status: existing.status,
      });
      continue;
    }

    const artifact = {
      artifactId: `ART-${sha256(`${idempotencyKey}|${randomUUID()}`).slice(0, 8)}`,
      idempotencyKey,
      textSha256,
      title,
      text,
      source,
      sourceRef: sourceRef || null,
      taskId: raw?.taskId ? String(raw.taskId) : null,
      workspaceKey: raw?.workspaceKey ? String(raw.workspaceKey) : null,
      project,
      course,
      account,
      scope,
      kind,
      section,
      verified: raw?.verified !== false,
      evidence: raw?.evidence ? redactText(String(raw.evidence)).slice(0, 240) : null,
      status: 'pending',
      capturedAt: new Date().toISOString(),
      consolidatedAt: null,
      consolidationRunId: null,
      attempts: 0,
      lastError: null,
      suppressedByTombstone: null,
    };
    store.items.push(artifact);
    captured.push(artifact);
  }

  if (captured.length > 0) {
    writeJsonAtomic(paths.artifactsPath, store);
  }

  return envelope({
    ok: true,
    code: 'OK',
    evidenceLevel: 'local',
    data: {
      artifactsPath: paths.artifactsPath,
      capturedCount: captured.length,
      deduplicatedCount: deduplicated.length,
      skippedForgottenCount: skippedForgotten.length,
      rejectedCount: rejected.length,
      captured,
      deduplicated,
      skippedForgotten,
      rejected,
      memoryModified: false,
      summaryModified: false,
    },
  });
}

export function listStagedArtifacts(input = {}, opts = {}) {
  const paths = stagingPaths(opts, input);
  const artifacts = loadArtifacts(paths.artifactsPath).items;
  const runs = loadRuns(paths.runsPath).items;
  const counts = {
    pending: 0,
    failed_retryable: 0,
    consolidated: 0,
    suppressed: 0,
    needs_review: 0,
  };
  for (const a of artifacts) {
    if (Object.hasOwn(counts, a.status)) counts[a.status] += 1;
  }
  const filtered = input.status
    ? artifacts.filter((a) => a.status === String(input.status))
    : artifacts;
  return envelope({
    ok: true,
    code: 'OK',
    evidenceLevel: 'local',
    data: {
      artifactsPath: paths.artifactsPath,
      counts,
      total: artifacts.length,
      items: filtered,
      recentRuns: runs.slice(-10).reverse(),
    },
  });
}

export function consolidateStagedArtifacts(input = {}, opts = {}) {
  const paths = stagingPaths(opts, input);
  const { notesDir, tombstonesFile, mnemonRoot } = resolveMemoryPaths(input, opts);
  if (!notesDir) {
    return envelope({
      ok: false,
      code: 'NOTES_DIR_MISSING',
      data: { error: '未指定 notesDir（测试传临时 proposalsDir 时请同时传入 notesDir）' },
    });
  }
  const apply = input.apply === true;
  const includeUnverified = input.includeUnverified === true;
  const limit = Math.min(24, Math.max(1, Number(input.limit) || 8));
  const resumeRunId = input.resumeRunId ? String(input.resumeRunId).trim() : null;

  const storeDoc = loadArtifacts(paths.artifactsPath);
  const runsDoc = loadRuns(paths.runsPath);
  const activeTombstones = tombstonesFile ? getActiveTombstones(tombstonesFile) : [];

  let candidateIds = null;
  if (resumeRunId) {
    const prevRun = runsDoc.items.find((r) => r.runId === resumeRunId);
    if (!prevRun) {
      return envelope({ ok: false, code: 'RUN_NOT_FOUND', data: { resumeRunId } });
    }
    candidateIds = new Set(prevRun.artifactIds || []);
  }

  // 先实时复查墓碑（捕获后、整理前被遗忘的条目立即标 suppressed，永不写入摘要）
  const newlySuppressed = [];
  const eligible = [];
  for (const a of storeDoc.items) {
    if (a.status !== 'pending' && a.status !== 'failed_retryable') continue;
    if (candidateIds && !candidateIds.has(a.artifactId)) continue;
    if (!matchesFilter(a, input)) continue;
    if (!includeUnverified && a.verified === false) continue;

    const tomb = activeTombstones.length > 0
      ? matchTombstone({
        source: 'agy-note',
        title: a.title || '',
        project: a.project || '',
        course: a.course || '',
        account: a.account || '',
        scope: a.scope || '',
        textSha256: a.textSha256,
        digests: [a.textSha256],
      }, activeTombstones)
      : null;
    if (tomb) {
      newlySuppressed.push({ artifact: a, tombstoneId: tomb.tombstoneId });
      continue;
    }
    if (eligible.length < limit) eligible.push(a);
  }

  if (newlySuppressed.length > 0 && apply) {
    for (const s of newlySuppressed) {
      s.artifact.status = 'suppressed';
      s.artifact.suppressedByTombstone = s.tombstoneId;
    }
    writeJsonAtomic(paths.artifactsPath, storeDoc);
  }

  if (eligible.length === 0) {
    return envelope({
      ok: true,
      code: 'OK',
      evidenceLevel: 'local',
      data: {
        silent: true,
        message: 'No pending staged artifacts.',
        processed: 0,
        suppressedCount: newlySuppressed.length,
        applied: false,
        summaryModified: false,
      },
    });
  }

  const memStore = createMemoryStore({
    mnemonRoot: mnemonRoot || path.join(path.dirname(notesDir), '.no-mnemon'),
    notesDir,
    tombstonesFile: tombstonesFile || undefined,
  });

  // 默认纯本地确定性分组（零外部 LLM 调用）；支持测试注入自定义 consolidator
  let grouped;
  try {
    if (typeof opts.consolidator === 'function') {
      grouped = opts.consolidator(eligible.map((x) => ({ ...x })), { resumeRunId, apply });
    } else {
      grouped = new Map();
      for (const a of eligible) {
        const sec = VALID_SECTIONS.has(a.section) ? a.section : FACT_SECTION;
        if (!grouped.has(sec)) grouped.set(sec, []);
        grouped.get(sec).push(a);
      }
    }
  } catch (err) {
    const errMsg = redactText(String(err?.message || err)).slice(0, 240);
    if (apply) {
      for (const a of eligible) {
        a.attempts = Number(a.attempts || 0) + 1;
        a.status = 'failed_retryable';
        a.lastError = errMsg;
      }
      const failedRun = {
        runId: `RUN-${randomUUID().slice(0, 8)}`,
        resumedFrom: resumeRunId,
        status: 'failed',
        artifactIds: eligible.map((a) => a.artifactId),
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        error: errMsg,
        snapshotRestored: false,
      };
      runsDoc.items.push(failedRun);
      writeJsonAtomic(paths.artifactsPath, storeDoc);
      writeJsonAtomic(paths.runsPath, runsDoc);
      return envelope({
        ok: false,
        code: 'CONSOLIDATION_FAILED_RETRYABLE',
        data: {
          runId: failedRun.runId,
          error: errMsg,
          rolledBack: false,
          summaryModified: false,
          preservedArtifacts: eligible.length,
          canResume: true,
        },
      });
    }
    return envelope({
      ok: false,
      code: 'CONSOLIDATION_PREVIEW_FAILED',
      data: { error: errMsg, applied: false, summaryModified: false },
    });
  }

  const sectionEntries = grouped instanceof Map
    ? [...grouped.entries()]
    : Object.entries(grouped || {}).filter(([, list]) => Array.isArray(list) && list.length > 0);

  if (!apply) {
    const previews = [];
    let runningSha = sha256FileOrNull(path.join(notesDir, 'managed-summary.md'));
    for (const [section, items] of sectionEntries) {
      const bullets = items.map((x) => (typeof x === 'string' ? x : x.text));
      const res = memStore.mergeManagedSummary({
        section,
        bullets,
        apply: false,
        expectedSha256: runningSha,
      });
      previews.push({ section, itemCount: bullets.length, ...res });
    }
    memStore.closeWatchers();
    return envelope({
      ok: true,
      code: 'OK',
      evidenceLevel: 'local',
      data: {
        dryRun: true,
        applied: false,
        summaryModified: false,
        pendingCount: eligible.length,
        suppressedCount: newlySuppressed.length,
        artifactIds: eligible.map((a) => a.artifactId),
        previews,
      },
    });
  }

  // apply=true：拍快照 -> 逐 section 基线校验提交 -> 任意失败回滚快照并保留 Phase 1 成果
  const runId = `RUN-${randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const snapDir = path.join(paths.snapshotsDir, runId);
  const snap = captureSnapshot(notesDir, snapDir);
  const writtenShas = [];
  const results = [];
  let runningSha = snap.targetBaselineSha256;
  let failure = null;

  try {
    for (let idx = 0; idx < sectionEntries.length; idx += 1) {
      const [section, items] = sectionEntries[idx];
      const bullets = items.map((x) => (typeof x === 'string' ? x : x.text));
      if (opts.failOnSectionIndex === idx || input.simulateFailAfterFirstSection === true && idx === 1) {
        throw new Error('simulated_phase2_failure');
      }
      const res = memStore.mergeManagedSummary({
        section,
        bullets,
        apply: true,
        expectedSha256: runningSha,
      });
      results.push({ section, items, res });
      if (!res.ok) {
        failure = { code: res.code, section, detail: res };
        break;
      }
      runningSha = res.nextSha256;
      writtenShas.push(runningSha);
    }
  } catch (err) {
    failure = { code: 'CONSOLIDATION_ERROR', error: redactText(String(err?.message || err)).slice(0, 240) };
  } finally {
    memStore.closeWatchers();
  }

  if (failure) {
    const rollback = restoreSnapshot(snap, writtenShas);
    const errText = redactText(String(failure.error || failure.code || 'phase2_failed')).slice(0, 240);
    for (const a of eligible) {
      a.attempts = Number(a.attempts || 0) + 1;
      a.status = 'failed_retryable';
      a.lastError = errText;
    }
    const runRec = {
      runId,
      resumedFrom: resumeRunId,
      status: 'rolled_back',
      artifactIds: eligible.map((a) => a.artifactId),
      baselineSha256: snap.targetBaselineSha256,
      snapshotDir: snapDir,
      startedAt,
      completedAt: new Date().toISOString(),
      error: errText,
      failureCode: failure.code,
      snapshotRestored: rollback.restored,
      userChangesPreserved: rollback.userChangesPreserved,
    };
    runsDoc.items.push(runRec);
    writeJsonAtomic(paths.artifactsPath, storeDoc);
    writeJsonAtomic(paths.runsPath, runsDoc);
    return envelope({
      ok: false,
      code: failure.code || 'CONSOLIDATION_ROLLED_BACK',
      data: {
        runId,
        rolledBack: rollback.restored,
        userChangesPreserved: rollback.userChangesPreserved,
        preservedArtifacts: eligible.length,
        canResume: true,
        error: errText,
        detail: failure.detail || null,
      },
    });
  }

  const now = new Date().toISOString();
  const consolidatedIds = [];
  const needsReviewIds = [];
  for (const { items, res } of results) {
    const rejectedSet = new Set((res.rejected || []).map((r) => r.bullet));
    const conflictSet = new Set((res.conflicts || []).map((c) => c.incoming));
    for (const item of items) {
      if (typeof item === 'string') continue;
      const target = storeDoc.items.find((a) => a.artifactId === item.artifactId);
      if (!target) continue;
      if (rejectedSet.has(target.text) || conflictSet.has(target.text)) {
        target.status = 'needs_review';
        target.lastError = conflictSet.has(target.text) ? 'conflict_detected' : 'rejected_by_summary_policy';
        needsReviewIds.push(target.artifactId);
      } else {
        target.status = 'consolidated';
        target.consolidatedAt = now;
        target.consolidationRunId = runId;
        target.lastError = null;
        consolidatedIds.push(target.artifactId);
      }
    }
  }

  const runRec = {
    runId,
    resumedFrom: resumeRunId,
    status: 'applied',
    artifactIds: eligible.map((a) => a.artifactId),
    consolidatedIds,
    needsReviewIds,
    suppressedIds: newlySuppressed.map((s) => s.artifact.artifactId),
    baselineSha256: snap.targetBaselineSha256,
    targetSha256: runningSha,
    snapshotDir: snapDir,
    startedAt,
    completedAt: now,
    error: null,
  };
  runsDoc.items.push(runRec);
  writeJsonAtomic(paths.artifactsPath, storeDoc);
  writeJsonAtomic(paths.runsPath, runsDoc);

  return envelope({
    ok: true,
    code: 'OK',
    evidenceLevel: 'local',
    data: {
      runId,
      applied: true,
      summaryModified: consolidatedIds.length > 0,
      targetSha256: runningSha,
      baselineSha256: snap.targetBaselineSha256,
      consolidatedCount: consolidatedIds.length,
      needsReviewCount: needsReviewIds.length,
      suppressedCount: newlySuppressed.length,
      consolidatedIds,
      needsReviewIds,
      snapshotDir: snapDir,
    },
  });
}
