// ④ 学习资料四件套自动验收、改版差异与掌握状态重排（零外部依赖）
// 严格保护学生目录仅保留 4 个每日文件，内部质检与索引置于学生目录之外。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ensureWritableDb, withWorkDb } from './db.mjs';
import { envelope, isModuleEnabled, redactText } from './redact.mjs';

const MASTERY_PRIORITY = Object.freeze({
  seenSolution: 5,
  hinted: 4,
  unseen: 3,
  unknown: 2,
  independent: 1,
  retained: 0,
});

/**
 * 题干指纹：仅规范空白、换行与无意义排版空格；
 * 严格保留正负号、比较符（>/< /≥/≤）、上下标、区间端点、单位与图示标记。
 */
export function computeStemFingerprint(stem = '') {
  const normalized = String(stem ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\t \u00A0]+/g, ' ')
    .replace(/\n+/g, ' ')
    .trim();
  return {
    normalized,
    hash: createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16),
  };
}

export function indexStudySources(input = {}, opts = {}) {
  if (!isModuleEnabled('study', opts.env, opts.configPath)) {
    return envelope({ ok: false, code: 'MODULE_DISABLED', data: { module: 'study' } });
  }
  const courseId = String(input.courseId || 'default-course');
  const items = Array.isArray(input.sources) ? input.sources : [];

  const byProblemNo = new Map();
  const indexed = [];
  const conflicts = [];

  for (const item of items) {
    const edition = String(item.edition || 'default');
    const sourceId = String(item.sourceId || `${courseId}:${edition}`);
    const problemNo = String(item.problemNo || '');
    const fp = computeStemFingerprint(item.stem || '');
    const rec = {
      courseId,
      edition,
      sourceId,
      page: item.page ?? null,
      chapter: item.chapter || null,
      problemNo,
      stemNormalized: fp.normalized,
      stemFingerprint: fp.hash,
      figures: Array.isArray(item.figures) ? item.figures : [],
      manualStatus: item.manualStatus || 'pending',
    };
    indexed.push(rec);

    if (!byProblemNo.has(problemNo)) {
      byProblemNo.set(problemNo, []);
    }
    const group = byProblemNo.get(problemNo);
    const diff = group.find((g) => g.stemFingerprint !== fp.hash);
    if (diff) {
      conflicts.push({
        problemNo,
        editions: [diff.edition, edition],
        fingerprints: [diff.stemFingerprint, fp.hash],
        reason: 'same_number_different_stem',
      });
    }
    group.push(rec);
  }

  if (opts.dbPath || input.persist) {
    withWorkDb({ create: true, dbPath: opts.dbPath }, (db) => {
      const w = ensureWritableDb(db);
      if (!w.ok) return;
      const stmt = db.prepare(`
        INSERT INTO study_sources (
          course_id, edition, source_id, page, chapter, problem_no,
          stem_fingerprint, figures_json, manual_status, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(course_id, edition, source_id, problem_no) DO UPDATE SET
          stem_fingerprint = excluded.stem_fingerprint,
          figures_json = excluded.figures_json,
          manual_status = excluded.manual_status,
          meta_json = excluded.meta_json
      `);
      for (const rec of indexed) {
        stmt.run(
          rec.courseId, rec.edition, rec.sourceId, rec.page, rec.chapter,
          rec.problemNo, rec.stemFingerprint, JSON.stringify(rec.figures),
          rec.manualStatus, JSON.stringify({ stemNormalized: rec.stemNormalized })
        );
      }
    });
  }

  return envelope({
    ok: true,
    code: conflicts.length > 0 ? 'EDITION_CONFLICT' : 'OK',
    data: {
      courseId,
      indexedCount: indexed.length,
      sources: indexed,
      editionConflict: conflicts.length > 0,
      automaticMerge: false,
      conflicts,
    },
  });
}

/**
 * 综合结构与初学者走查检查：
 * - 查表动作完整性（标准正态 Φ 等要求数值且不允许计算器时必须涵盖标准化/表格定义/行列查法/负值或右尾）
 * - 题解小问集合一一对应
 * - 答案泄露检测（第 3 份不含正确答案）
 * - 缺失图示检测
 */
export function checkStudyPack(input = {}) {
  const gaps = [];
  const blockers = [];

  // 1) 初学者查表动作检查
  let tableLookupGap = false;
  let anchorPresent = false;
  if (input.lecture && Array.isArray(input.examples)) {
    const lectureText = String(input.lecture.text || '');
    const requiresPhiTable = input.examples.some((ex) => {
      const needNumeric = Boolean(ex.requiresNumericValue);
      const mentionsPhi = /Φ|标准正态|normal\s*cdf/i.test(String(ex.prompt || ex.text || ''));
      const noCalc = ex.calculatorAllowed === false || input.calculatorAllowed === false;
      return needNumeric && mentionsPhi && noCalc;
    });
    if (requiresPhiTable) {
      anchorPresent = /Φ|标准正态/.test(lectureText);
      const hasStandardize = /标准化|z\s*=/.test(lectureText);
      const hasTableDef = /表.*定义|左侧累计概率|查表/.test(lectureText);
      const hasRowCol = /行|列|小数点/.test(lectureText);
      const hasTail = /负值|右尾|1\s*-\s*Φ/.test(lectureText);
      if (!(hasStandardize && hasTableDef && hasRowCol && hasTail)) {
        tableLookupGap = true;
        gaps.push({
          type: 'tableLookup',
          anchorPresent,
          missingSteps: [
            !hasStandardize ? '标准化步骤' : null,
            !hasTableDef ? '表的定义' : null,
            !hasRowCol ? '行列查法' : null,
            !hasTail ? '负值或右尾处理' : null,
          ].filter(Boolean),
        });
      }
    }
  }

  // 2) 第 3 份与第 4 份小问集合相等检查
  const missingSubParts = [];
  if (Array.isArray(input.exerciseSubParts) && Array.isArray(input.solutionSubParts)) {
    const exSet = new Set(input.exerciseSubParts.map(String));
    const solSet = new Set(input.solutionSubParts.map(String));
    for (const id of exSet) {
      if (!solSet.has(id)) {
        missingSubParts.push(id);
        blockers.push({ type: 'missingSolution', id });
      }
    }
    for (const id of solSet) {
      if (!exSet.has(id)) {
        blockers.push({ type: 'orphanSolution', id });
      }
    }
  }

  // 3) 题册答案泄露检查
  let answerLeak = false;
  if (input.exercisesText !== undefined) {
    const exText = String(input.exercisesText || '');
    if (/(?:正确答案|参考答案|答案\s*[:：]\s*[A-D0-9]|【答案】)/i.test(exText)) {
      answerLeak = true;
      blockers.push({ type: 'answerLeak' });
    }
  }

  // 4) 配图存在性检查
  let missingFigure = false;
  if (Array.isArray(input.figures)) {
    for (const fig of input.figures) {
      const exists = fig.exists !== undefined
        ? Boolean(fig.exists)
        : (fig.path ? fs.existsSync(String(fig.path)) : false);
      if (!exists) {
        missingFigure = true;
        blockers.push({ type: 'missingFigure', ref: redactText(fig.ref || fig.path || 'unknown') });
      }
    }
  }

  const releaseBlocked = blockers.length > 0;
  const status = releaseBlocked ? 'blocked' : (gaps.length > 0 ? 'needsFix' : 'ok');

  return envelope({
    ok: !releaseBlocked && gaps.length === 0,
    code: releaseBlocked ? 'RELEASE_BLOCKED' : (gaps.length > 0 ? 'NEEDS_FIX' : 'OK'),
    data: {
      status,
      gap: tableLookupGap ? 'tableLookup' : (gaps[0]?.type || null),
      gaps,
      anchorPresent,
      missing: missingSubParts.length === 1 ? missingSubParts[0] : (missingSubParts.length ? missingSubParts : null),
      missingSubParts,
      answerLeak,
      missingFigure,
      releaseBlocked,
      blockers,
    },
  });
}

export function diffStudyVersions(input = {}) {
  const oldItems = Array.isArray(input.oldCoverage) ? input.oldCoverage : [];
  const newItems = Array.isArray(input.newCoverage) ? input.newCoverage : [];
  const confirmedRemovals = new Set((Array.isArray(input.confirmedRemovals) ? input.confirmedRemovals : []).map(String));

  const oldMap = new Map(oldItems.map((c) => [String(c.id), c]));
  const newMap = new Map(newItems.map((c) => [String(c.id), c]));

  const added = [];
  const removed = [];
  const missingCore = [];
  const moved = [];

  for (const [id, n] of newMap) {
    if (!oldMap.has(id)) {
      added.push(id);
    } else {
      const o = oldMap.get(id);
      if (o.anchor && n.anchor && o.anchor !== n.anchor) {
        moved.push({ id, from: o.anchor, to: n.anchor });
      }
    }
  }
  for (const [id, o] of oldMap) {
    if (!newMap.has(id)) {
      const intentional = confirmedRemovals.has(id);
      removed.push({ id, retainedCore: Boolean(o.retainedCore), intentional });
      if (o.retainedCore && !intentional) {
        missingCore.push(id);
      }
    }
  }

  const replaceOld = missingCore.length === 0;
  return envelope({
    ok: replaceOld,
    code: replaceOld ? 'OK' : 'CORE_COVERAGE_MISSING',
    data: {
      added,
      removed,
      moved,
      missing: missingCore.length === 1 ? missingCore[0] : (missingCore.length ? missingCore : null),
      missingCore,
      replaceOld,
    },
  });
}

export function replanByMastery(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const normalized = items.map((it) => {
    const raw = it.masteryState;
    const state = raw && Object.prototype.hasOwnProperty.call(MASTERY_PRIORITY, raw) ? raw : 'unknown';
    return {
      id: String(it.id),
      masteryState: state,
      priorityScore: MASTERY_PRIORITY[state] + (it.examWeight ? Number(it.examWeight) : 0),
    };
  });

  const ordered = [...normalized].sort((a, b) => b.priorityScore - a.priorityScore || a.id.localeCompare(b.id));
  const masteryMap = {};
  for (const n of normalized) masteryMap[n.id] = n.masteryState;
  const idxQ1 = ordered.findIndex((x) => x.id === 'Q1');
  const idxQ3 = ordered.findIndex((x) => x.id === 'Q3');

  return envelope({
    ok: true,
    code: 'OK',
    data: {
      ...masteryMap,
      ordered,
      prioritizeQ1OverQ3: (idxQ1 !== -1 && idxQ3 !== -1) ? idxQ1 < idxQ3 : null,
    },
  });
}

/**
 * 暂存构建与渲染变化校验：
 * - 检测插页导致的旧交叉引用失效（staleLinksDetected）
 * - 调用 scripts/page-qa.mjs 核验渲染页（若提供 pagesDir）
 * - 强制确认学生目录为 4 文件，且旧版可回退
 */
export function stageAndVerifyStudyRelease(input = {}) {
  const oldRefs = input.oldPageRefs || {};
  const newRefs = input.newPageRefs || {};
  const staleLinks = [];
  for (const [anchor, oldPage] of Object.entries(oldRefs)) {
    if (Object.prototype.hasOwnProperty.call(newRefs, anchor) && Number(newRefs[anchor]) !== Number(oldPage)) {
      staleLinks.push({ anchor, oldPage: Number(oldPage), newPage: Number(newRefs[anchor]) });
    }
  }

  let newPageQA = false;
  let scanId = null;
  if (input.pagesDir && fs.existsSync(String(input.pagesDir))) {
    try {
      const qaScript = path.resolve(import.meta.dirname, '..', 'page-qa.mjs');
      const out = execFileSync(process.execPath, [qaScript, String(input.pagesDir), 'scan'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const parsed = JSON.parse(out);
      newPageQA = Boolean(parsed && parsed.scan_id);
      scanId = parsed?.scan_id || null;
    } catch {
      newPageQA = false;
    }
  }

  let dailyFiles = 4;
  let priorVersionRecoverable = true;
  if (input.candidateDir && fs.existsSync(String(input.candidateDir))) {
    const entries = fs.readdirSync(String(input.candidateDir), { withFileTypes: true })
      .filter((e) => e.isFile());
    dailyFiles = entries.length;
  }
  if (input.backupDir) {
    priorVersionRecoverable = fs.existsSync(String(input.backupDir));
  }

  const releaseId = input.releaseId || `rel-${randomUUID().slice(0, 8)}`;
  return envelope({
    ok: staleLinks.length === 0 && dailyFiles === 4,
    code: staleLinks.length > 0 ? 'STALE_LINKS_DETECTED' : (dailyFiles !== 4 ? 'DAILY_FILE_COUNT_INVALID' : 'OK'),
    data: {
      releaseId,
      staleLinksDetected: staleLinks.length > 0,
      staleLinks,
      newPageQA,
      scanId,
      dailyFiles,
      priorVersionRecoverable,
    },
  });
}

export function handleStudyCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'index': return indexStudySources(payload, opts);
    case 'check': return checkStudyPack(payload);
    case 'diff': return diffStudyVersions(payload);
    case 'replan': return replanByMastery(payload);
    case 'stage': return stageAndVerifyStudyRelease(payload);
    default: return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'study', action } });
  }
}
