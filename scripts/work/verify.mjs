// ③ 更新、安装、加载与实际使用的五层验证引擎（严格只读，零生成、零杀进程）
import fs from 'node:fs';
import path from 'node:path';
import { withReadOnlyWorkDb } from './db.mjs';
import { compareManagedWithTemplate, computeComponentBuildId } from './build-id.mjs';
import { envelope } from './redact.mjs';
import { ROUTE_REASON_LABELS } from './trace.mjs';

function readJsonQuiet(p) {
  try {
    if (!p || !fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function explainTaskEffective({
  taskId = '',
  repoRoot = '',
  targetRoot = '',
  dbPath = '',
  codeBuildId = null,
  installedBuildId = null,
  hostProbes = null,
  templateCheck = null,
  taskEvidence = null,
  manifest = null,
} = {}) {
  // 第 1 层：代码
  const resolvedCodeBuild = codeBuildId
    || (repoRoot ? computeComponentBuildId(path.join(repoRoot, 'plugins', 'tandem-codex'), { label: 'bridge', version: '2.0.0' }) : null);
  const codeLayer = {
    layer: 'code',
    proven: Boolean(resolvedCodeBuild),
    buildId: resolvedCodeBuild || 'unknown',
  };

  // 第 2 层：安装（支持模板替换对比，不误报用户自定义配置）
  const resolvedManifest = manifest || (targetRoot ? readJsonQuiet(path.join(targetRoot, '.state', 'agy-install-manifest.json')) : null);
  const resolvedInstalledBuild = installedBuildId
    || (targetRoot ? computeComponentBuildId(path.join(targetRoot, 'plugins', 'tandem-codex'), { label: 'bridge', version: '2.0.0' }) : null);
  const driftInfo = templateCheck
    ? compareManagedWithTemplate(templateCheck)
    : (resolvedManifest && targetRoot ? compareManagedWithTemplate({ repoRoot, targetRoot, manifest: resolvedManifest }) : null);

  let installedMatch = null;
  if (resolvedCodeBuild && resolvedInstalledBuild) {
    installedMatch = resolvedCodeBuild === resolvedInstalledBuild;
  } else if (driftInfo?.managedDriftCount) {
    installedMatch = false;
  } else if (templateCheck && (driftInfo?.matchedCount || driftInfo?.templateMatch)) {
    installedMatch = true;
  }
  const installedLayer = {
    layer: 'installed',
    proven: installedMatch !== null,
    installedMatch,
    buildId: resolvedInstalledBuild || 'unknown',
    managedDrift: driftInfo ? driftInfo.managedDriftCount : 0,
    customPreserved: driftInfo ? driftInfo.customPreserved.length > 0 : null,
    driftDetails: driftInfo ? driftInfo.managedDrift : [],
    writes: 0,
  };

  // 第 3 层：加载（必须来自原连接冻结的 buildId，绝不新起进程替旧窗口作证）
  let loadedStatus = 'unknown';
  let loadedBuild = 'unknown';
  const sessionStates = {};
  if (Array.isArray(hostProbes) && hostProbes.length > 0) {
    const targetRef = resolvedInstalledBuild || resolvedCodeBuild;
    let allCurrent = Boolean(targetRef);
    let anyStale = false;
    for (const p of hostProbes) {
      const sid = String(p.sessionId || p.hostId || 'default');
      const b = p.buildId || null;
      if (!b) {
        sessionStates[sid] = 'unknown';
        allCurrent = false;
      } else if (targetRef && b === targetRef) {
        sessionStates[sid] = 'current';
      } else if (targetRef && b !== targetRef) {
        sessionStates[sid] = 'stale';
        anyStale = true;
        allCurrent = false;
      } else {
        sessionStates[sid] = 'observed';
      }
    }
    loadedBuild = hostProbes.length === 1 ? (hostProbes[0].buildId || 'unknown') : 'multi';
    loadedStatus = anyStale ? 'stale' : (allCurrent ? 'current' : 'unknown');
  } else if (hostProbes && typeof hostProbes === 'object' && hostProbes.buildId) {
    const targetRef = resolvedInstalledBuild || resolvedCodeBuild;
    loadedBuild = hostProbes.buildId;
    loadedStatus = targetRef ? (loadedBuild === targetRef ? 'current' : 'stale') : 'observed';
  }
  const loadedLayer = {
    layer: 'loaded',
    proven: loadedStatus === 'current',
    status: loadedStatus,
    loaded: loadedBuild,
    sessions: sessionStates,
    processKills: 0,
    testGenerations: 0,
  };

  // 第 4 层：调用 & 第 5 层：结果
  let inv = taskEvidence?.invocation || null;
  let res = taskEvidence?.result || null;
  let evidenceWarning = null;
  if ((!inv || !res) && taskId) {
    const readEvidence = db => {
      if (!db) return;
      const evRows = db.prepare('SELECT event_type, reason_code FROM trace_events WHERE task_id = ? ORDER BY at_utc ASC')
        .all(String(taskId));
      const jobRows = db.prepare('SELECT state, backend, job_id FROM task_job_refs WHERE task_id = ?')
        .all(String(taskId));
      if (!inv) {
        const skipped = evRows.find((e) => e.event_type === 'route_skipped');
        const accepted = evRows.find((e) => e.event_type === 'accepted');
        const intent = evRows.find((e) => e.event_type === 'submit_intent');
        const unknownJob = jobRows.find((j) => j.state === 'submit_intent' || j.state === 'uncertain');
        if (skipped) {
          inv = { status: 'skipped', reason: skipped.reason_code || 'SHORT_LOCAL', reportedFailure: false, submits: 0 };
        } else if (accepted) {
          inv = { status: 'accepted', reason: accepted.reason_code || null, reportedFailure: false, submits: 1 };
        } else if (intent || unknownJob) {
          inv = { status: 'unknown', reason: 'UNCONFIRMED_SUBMIT', reportedFailure: false, resubmits: 0 };
        } else {
          inv = { status: 'unknown', reason: null, reportedFailure: false, submits: 0 };
        }
      }
      if (!res) {
        const completed = evRows.some((e) => e.event_type === 'completed');
        const retrieved = evRows.some((e) => e.event_type === 'retrieved');
        const validated = evRows.some((e) => e.event_type === 'validated');
        const adopted = evRows.some((e) => e.event_type === 'adopted');
        const discarded = evRows.some((e) => e.event_type === 'discarded');
        res = {
          completed,
          retrieved,
          validated,
          adopted: adopted ? true : (discarded ? false : 'unknown'),
          status: completed ? (adopted ? 'adopted' : 'completed_adoption_unknown') : 'unknown',
        };
      }
    };
    try { withReadOnlyWorkDb(dbPath, readEvidence); }
    catch {
      // 活跃库切换或读取失败时不沿用未完成的事务结果。
      inv = taskEvidence?.invocation || null;
      res = taskEvidence?.result || null;
      evidenceWarning = '工作库暂时无法核实，调用和交付状态需复查。';
    }
  }
  inv = inv || { status: 'unknown', reason: null, reportedFailure: false, submits: 0, resubmits: 0 };
  res = res || { completed: false, retrieved: false, validated: false, adopted: 'unknown', status: 'unknown' };

  const invocationLayer = {
    ...inv,
    layer: 'invocation',
    proven: inv.status === 'accepted' || inv.status === 'skipped',
    reasonLabel: inv.reason ? (ROUTE_REASON_LABELS[inv.reason] || inv.reason) : null,
  };
  const resultLayer = {
    ...res,
    layer: 'result',
    proven: inv.status === 'accepted' && res.completed === true && res.retrieved === true && res.adopted === true,
  };

  // 总状态上限规则：不得高于五层连续证实的最高层级
  let highestProvenLayer = 'L0_none';
  if (codeLayer.proven) highestProvenLayer = 'L1_code';
  if (codeLayer.proven && installedLayer.installedMatch === true) highestProvenLayer = 'L2_installed';
  if (highestProvenLayer === 'L2_installed' && loadedLayer.status === 'current') highestProvenLayer = 'L3_loaded';
  if (highestProvenLayer === 'L3_loaded' && invocationLayer.proven) highestProvenLayer = 'L4_invocation';
  if (highestProvenLayer === 'L4_invocation' && resultLayer.proven) highestProvenLayer = 'L5_result';

  let oneLine = '';
  if (installedLayer.installedMatch === null) {
    oneLine = '缺少可比对的安装版本，无法确认当前窗口是否使用了更新。';
  } else if (installedLayer.installedMatch === false) {
    oneLine = `磁盘版本（${installedLayer.buildId}）与源码（${codeLayer.buildId}）不一致，当前窗口运行 ${loadedLayer.loaded}。`;
  } else if (loadedLayer.status === 'stale') {
    oneLine = '新版已安装，但原窗口仍是旧进程；等待在途任务结束后在新会话验证。';
  } else if (loadedLayer.status === 'unknown') {
    oneLine = '安装文件已核验，无法取得原连接版本证据（加载待证实，零测试生成）。';
  } else if (inv.status === 'skipped') {
    oneLine = `当前版本已加载；本次未派单，原因是${inv.reasonLabel || inv.reason}（属正常路由）。`;
  } else if (inv.reason === 'UNCONFIRMED_SUBMIT') {
    oneLine = '存在提交意图但无后端确认回执，禁止重发，仅允许只读对账。';
  } else if (inv.status === 'unknown') {
    oneLine = '缺少本次调用记录，无法确认是否派单。';
  } else if (res.completed && res.retrieved && res.adopted === 'unknown') {
    oneLine = '答案已取回但交付物尚未引用，采纳状态标为 unknown。';
  } else {
    oneLine = `已证实最高层级：${highestProvenLayer}。`;
  }

  if (evidenceWarning) oneLine += evidenceWarning;
  return envelope({
    ok: true,
    warnings: evidenceWarning ? [evidenceWarning] : [],
    code: 'OK',
    evidenceLevel: highestProvenLayer,
    data: {
      taskId: taskId || null,
      highestProvenLayer,
      oneLine,
      installedMatch: installedLayer.installedMatch,
      managedDrift: installedLayer.managedDrift,
      customPreserved: installedLayer.customPreserved,
      loaded: loadedLayer.loaded,
      loadedStatus: loadedLayer.status,
      sessions: sessionStates,
      invocation: invocationLayer,
      result: resultLayer,
      layers: [codeLayer, installedLayer, loadedLayer, invocationLayer, resultLayer],
      starts: 0,
      writes: 0,
      processKills: 0,
      testGenerations: 0,
      resubmits: 0,
    },
  });
}

export function handleVerifyCommand(action, payload = {}, opts = {}) {
  switch (action) {
    case 'explain':
      return explainTaskEffective({ ...payload, dbPath: payload.dbPath || opts.dbPath });
    default:
      return envelope({ ok: false, code: 'UNKNOWN_ACTION', data: { module: 'verify', action } });
  }
}
