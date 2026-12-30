// 接受本地 P0 --short 回执与人工验收标签，不扫描会话，不推算订阅额度。
// 可选支持 --criteria <判据JSON> 输出三态裁决（VERIFIED / NOT VERIFIED / INCONCLUSIVE），完全兼容旧版 compare()。
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const number = (n) => Number.isSafeInteger(n) && n >= 0;
const finiteNum = (n) => typeof n === 'number' && Number.isFinite(n);
const tag = (s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(s);
const metrics = ['input', 'cache', 'output', 'n'];
const criteriaMetrics = [...metrics, 'durationMs', 'unitDurationMs'];
const pct = (n) => Math.round(n * 1000) / 10;

function inspect(x) {
  const r = x?.report, c = r?.coverage, t = r?.total;
  if (!r?.ok || r.incomplete !== false || !c || c.partial !== false || c.openTail !== false || c.priorBranch ||
    !number(c.expected) || c.expected !== c.included || c.nested !== 0 || t?.missing !== 0 || !t.n ||
    !metrics.every((k) => number(t[k])) || !number(r.units)) return 'incomplete';
  if (!r.units) return 'zeroDelivery';
  if (!number(x.rework) || !number(x.violations)) return 'unknownQuality';
  return null;
}

function calcMedian(vals) {
  const sorted = [...vals].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0, down: 0, rawMedian: null, medianPct: null, worstPct: null };
  const rawMedian = (sorted[Math.floor(n / 2)] + sorted[Math.floor((n - 1) / 2)]) / 2;
  return {
    n,
    down: sorted.filter((x) => x > 0).length,
    rawMedian,
    medianPct: pct(rawMedian),
    worstPct: pct(sorted[0]),
  };
}

function normalizeCriteria(criteria) {
  if (!criteria || typeof criteria !== 'object' || Array.isArray(criteria)) {
    throw Error('invalid_criteria');
  }
  const claim = typeof criteria.claim === 'string' && criteria.claim.trim() ? criteria.claim.trim() : '';
  if (!claim) throw Error('invalid_criteria');
  const minPairs = criteria.minPairs === undefined ? 3 : criteria.minPairs;
  if (!Number.isSafeInteger(minPairs) || minPairs < 1 || minPairs > 500) throw Error('invalid_criteria');
  if (criteria.expiresAt !== undefined) {
    const expMs = Date.parse(String(criteria.expiresAt));
    if (!Number.isFinite(expMs)) throw Error('invalid_criteria');
    if (expMs < Date.now()) throw Error('expired_criteria');
  }
  const thresholds = criteria.thresholds;
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds) || !Object.keys(thresholds).length) {
    throw Error('invalid_criteria');
  }
  const parsedThresholds = {};
  for (const [k, spec] of Object.entries(thresholds)) {
    if (k === 'modelTurns') {
      // H2 是每对都要满足的绝对轮数差。拒绝误用百分比和缺少 QC 的宽松判据。
      if (!number(spec?.minSavedEach) || spec.minSavedEach < 1 || Object.keys(spec).length !== 1 ||
          minPairs < 3 || criteria.requireQcZero === false) throw Error('invalid_criteria');
      parsedThresholds[k] = { minSavedEach: spec.minSavedEach };
      continue;
    }
    if (!criteriaMetrics.includes(k)) throw Error('invalid_criteria');
    if (typeof spec === 'number' && Number.isFinite(spec)) {
      parsedThresholds[k] = { minMedianPct: spec };
    } else if (spec && typeof spec === 'object' && finiteNum(spec.minMedianPct)) {
      parsedThresholds[k] = { minMedianPct: spec.minMedianPct };
    } else {
      throw Error('invalid_criteria');
    }
  }
  return {
    claim,
    minPairs,
    requireQcZero: criteria.requireQcZero !== false,
    thresholds: parsedThresholds,
  };
}

function evaluateCriteria(base, rawStats, criteria) {
  const c = normalizeCriteria(criteria);
  const hasSkip = Object.keys(base.skipped).length > 0;
  const hasQcMismatch = base.qcMismatch > 0;
  const qualityFailed = base.violations > 0 || base.zeroDelivery > 0 || base.reworkUp > 0 || base.fewerUnits > 0;
  const criteriaResults = [];
  let anyThresholdMiss = false;
  let anyMetricInsufficient = false;
  let needsQcCheck = false;

  for (const [metric, rule] of Object.entries(c.thresholds)) {
    if (metric === 'modelTurns') {
      needsQcCheck = true;
      const saved = rawStats.modelTurns;
      const n = saved.length;
      const complete = n >= c.minPairs && n === base.pairs;
      const medianSaved = calcMedian(saved).rawMedian;
      const worstSaved = n ? Math.min(...saved) : null;
      const met = complete ? worstSaved >= rule.minSavedEach && medianSaved >= rule.minSavedEach : null;
      if (!complete) anyMetricInsufficient = true;
      if (met === false) anyThresholdMiss = true;
      criteriaResults.push({ metric, n, minSavedEach: rule.minSavedEach, medianSaved, worstSaved, met });
      continue;
    }
    if (metric === 'durationMs' || metric === 'unitDurationMs') needsQcCheck = true;
    const rawStat = rawStats[metric];
    if (!rawStat || rawStat.rawMedian === null || rawStat.n < c.minPairs || rawStat.n !== base.pairs) {
      anyMetricInsufficient = true;
      criteriaResults.push({
        metric,
        minMedianPct: rule.minMedianPct,
        n: rawStat?.n ?? 0,
        medianPct: rawStat?.medianPct ?? null,
        met: null,
      });
    } else {
      // 使用未舍入原始精度裁决（避免 9.96% 被四舍五入为 10% 误判 VERIFIED）
      const rawPct = rawStat.rawMedian * 100;
      const met = rawPct + 1e-12 >= rule.minMedianPct;
      if (!met) anyThresholdMiss = true;
      criteriaResults.push({
        metric,
        minMedianPct: rule.minMedianPct,
        n: rawStat.n,
        medianPct: rawStat.medianPct,
        met,
      });
    }
  }

  let verdict;
  let verdictReason;
  if (qualityFailed) {
    verdict = 'NOT VERIFIED';
    verdictReason = 'quality_or_safety_regression';
  } else if (c.requireQcZero && hasQcMismatch) {
    verdict = 'INCONCLUSIVE';
    verdictReason = 'qc_mismatch';
  } else if (hasSkip || base.matched < c.minPairs || base.matched !== base.pairs || anyMetricInsufficient) {
    verdict = 'INCONCLUSIVE';
    verdictReason = hasSkip ? 'incomplete_or_mismatched_pairs' : anyMetricInsufficient ? 'metric_missing_or_insufficient' : 'insufficient_pairs';
  } else if (c.requireQcZero && needsQcCheck && !base.qcComplete) {
    verdict = 'INCONCLUSIVE';
    verdictReason = 'qc_missing';
  } else if (anyThresholdMiss) {
    verdict = 'NOT VERIFIED';
    verdictReason = 'threshold_not_met';
  } else {
    verdict = 'VERIFIED';
    verdictReason = 'all_thresholds_met';
  }

  const primaryKey = Object.keys(c.thresholds)[0];
  const primaryMedian = rawStats[primaryKey]?.medianPct ?? null;

  return {
    claim: c.claim,
    verdict,
    verdictReason,
    medianPct: primaryMedian,
    criteriaResults,
  };
}

export function compare(data, criteria = null) {
  if (!Array.isArray(data) || !data.length || data.length > 500) throw Error('invalid_pairs');
  const skipped = {}, seen = new Set(), rows = [], totalDurRows = [], unitDurRows = [], cost = { input: 0, cache: 0, output: 0, n: 0 };
  let reworkUp = 0, violations = 0, fewerUnits = 0, zeroDelivery = 0, qcMismatch = 0, qcMissingPairs = 0;
  const savedTurns = [];

  for (const { id, a, b } of data) {
    if (!tag(id) || seen.has(id)) throw Error('invalid_pairs');
    seen.add(id);
    for (const arm of [a, b]) {
      if (number(arm?.violations)) violations += arm.violations;
      if (number(arm?.qcMismatch) && arm.qcMismatch > 0) qcMismatch += arm.qcMismatch;
      if (arm?.report?.units === 0) {
        zeroDelivery++;
        for (const k of metrics) {
          const value = arm.report.total?.[k];
          cost[k] = number(cost[k]) && number(value) ? cost[k] + value : null;
        }
      }
    }
    const hasPairQc = number(a?.qcMismatch) && number(b?.qcMismatch);
    if (!hasPairQc) qcMissingPairs += 1;

    const reason = inspect(a) || inspect(b) || (['snapshot', 'model', 'level', 'rubric', 'project'].some((k) => !tag(a[k]) || a[k] !== b[k]) ? 'mismatch' : null);
    if (reason) {
      skipped[reason] = (skipped[reason] || 0) + 1;
      continue;
    }
    const x = a.report, y = b.report;
    if (number(a.modelTurns) && a.modelTurns > 0 && number(b.modelTurns) && b.modelTurns > 0) {
      savedTurns.push(a.modelTurns - b.modelTurns);
    }
    if (b.rework > a.rework) reworkUp++;
    if (y.units < x.units) fewerUnits++;
    rows.push(Object.fromEntries(metrics.map((k) => [k, x.total[k] === 0 ? null : 1 - (y.total[k] / y.units) / (x.total[k] / x.units)])));
    if (number(a.durationMs) && a.durationMs > 0 && number(b.durationMs)) {
      totalDurRows.push(1 - b.durationMs / a.durationMs);
      unitDurRows.push(1 - (b.durationMs / y.units) / (a.durationMs / x.units));
    }
  }

  const summary = {};
  const rawStats = {};
  for (const key of metrics) {
    const stat = calcMedian(rows.map((r) => r[key]).filter((x) => x !== null));
    rawStats[key] = stat;
    summary[key] = { n: stat.n, down: stat.down, medianPct: stat.medianPct, worstPct: stat.worstPct };
  }
  const totalDurStat = calcMedian(totalDurRows);
  const unitDurStat = calcMedian(unitDurRows);
  rawStats.durationMs = totalDurStat;
  rawStats.unitDurationMs = unitDurStat;

  const durationPct = { n: totalDurStat.n, down: totalDurStat.down, medianPct: totalDurStat.medianPct, worstPct: totalDurStat.worstPct };
  const unitDurationPct = { n: unitDurStat.n, down: unitDurStat.down, medianPct: unitDurStat.medianPct, worstPct: unitDurStat.worstPct };
  const qcComplete = qcMissingPairs === 0;

  const status = violations || zeroDelivery || reworkUp || fewerUnits ? 'review' :
    rows.length < 3 || rows.length !== data.length ? 'insufficient' : 'compare';

  const base = {
    status,
    pairs: data.length,
    matched: rows.length,
    skipped,
    zeroDelivery,
    zeroDeliveryCost: cost,
    reworkUp,
    fewerUnits,
    violations,
    qcMismatch,
    qcMissingPairs,
    qcComplete,
    perAcceptedUnit: summary,
    durationPct,
    unitDurationPct,
    quotaSaved: null,
  };

  if (criteria !== null && criteria !== undefined) {
    rawStats.modelTurns = savedTurns;
    return { ...base, ...evaluateCriteria(base, rawStats, criteria) };
  }
  return base;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(JSON.stringify({
      ok: true,
      usage: 'node scripts/bench/agy-pairs.mjs <pairs.json> [--criteria <criteria.json>]',
      examples: [
        'node scripts/bench/agy-pairs.mjs pairs.json',
        'node scripts/bench/agy-pairs.mjs pairs.json --criteria criteria.json',
      ],
      note: '不扫描会话，不推算订阅额度（quotaSaved 始终为 null）。传 --criteria 输出 VERIFIED / NOT VERIFIED / INCONCLUSIVE。H2 在两侧提供独立 modelTurns 和 qcMismatch，thresholds.modelTurns 用 {"minSavedEach":1}。durationMs 为总耗时（H6），unitDurationMs 为单位交付耗时。',
    }));
  } else {
    try {
      let file = '';
      let criteriaFile = '';
      for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--criteria' && argv[i + 1]) {
          criteriaFile = argv[++i];
        } else if (argv[i].startsWith('--criteria=')) {
          criteriaFile = argv[i].slice(11);
        } else if (!argv[i].startsWith('--') && !file) {
          file = argv[i];
        } else {
          throw Error('invalid_pairs');
        }
      }
      if (!file) throw Error('invalid_pairs');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 4194304) throw Error('invalid_pairs');
      const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      let criteria = null;
      if (criteriaFile) {
        const cStat = fs.lstatSync(criteriaFile);
        if (!cStat.isFile() || cStat.size > 262144) throw Error('invalid_criteria');
        criteria = JSON.parse(fs.readFileSync(criteriaFile, 'utf8').replace(/^\uFEFF/, ''));
      }
      const result = compare(data, criteria);
      console.log(JSON.stringify(result));
      if (criteria !== null) {
        if (result.verdict !== 'VERIFIED') process.exitCode = 2;
      } else if (result.status !== 'compare') {
        process.exitCode = 2;
      }
    } catch (err) {
      const code = ['invalid_criteria', 'expired_criteria'].includes(err?.message) ? err.message : 'invalid_pairs';
      console.log(JSON.stringify({
        error: code,
        example: 'node scripts/bench/agy-pairs.mjs pairs.json --criteria criteria.json',
      }));
      process.exitCode = 1;
    }
  }
}
