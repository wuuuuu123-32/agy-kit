// 安装清单读取、单源版本元数据与当前批次生效快照（严格只读、零外部依赖）
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex, readKitVersion } from '../core/digest.mjs';
import { summarizeBatchAdoption } from './adoption.mjs';

export function getExpectedRelease() {
  return readKitVersion();
}

export function readInstallManifestSafe(configDir) {
  const manifestPath = join(configDir, '.state', 'agy-install-manifest.json');
  if (!existsSync(manifestPath)) {
    return { exists: false, valid: false, path: manifestPath, manifest: null, error: null };
  }
  try {
    const raw = readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, valid: false, path: manifestPath, manifest: null, error: 'manifest_not_object' };
    }
    return {
      exists: true,
      valid: true,
      path: manifestPath,
      manifest: {
        schemaVersion: Number(parsed.schema_version) || 1,
        releaseVersion: parsed.release_version || null,
        installId: typeof parsed.install_id === 'string' && parsed.install_id.trim() ? parsed.install_id.trim() : null,
        buildIds: parsed.build_ids && typeof parsed.build_ids === 'object' ? parsed.build_ids : {},
        installReady: parsed.install_ready === true,
        // 旧清单可能没有 install_ready。漂移扫描只把显式 false 视为阻断。
        installBlocked: parsed.install_ready === false,
        selectedPlugins: parsed.selected_plugins,
        gemlatchManaged: parsed.gemlatch_managed,
        driftedSkipped: Array.isArray(parsed.drifted_skipped) ? parsed.drifted_skipped : [],
        updatedAt: parsed.updated_at || null,
        lastBackup: parsed.last_backup || '',
        files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
      },
      error: null,
    };
  } catch (err) {
    return { exists: true, valid: false, path: manifestPath, manifest: null, error: err?.message || 'invalid_json' };
  }
}

export function buildInstallEvidenceSnapshot(configDir, historicalModules = [], options = {}) {
  const expected = options.expected !== undefined ? options.expected : (() => {
    try { return getExpectedRelease(); } catch { return null; }
  })();
  const info = options.manifestInfo ?? readInstallManifestSafe(configDir);
  if (!info.exists) {
    return {
      currentInstall: {
        status: 'no_manifest',
        installId: null,
        release: null,
        expectedRelease: expected?.version || null,
        evidenceComplete: false,
        succeeded: 0,
        loaded: 0,
        invoked: 0,
        total: historicalModules.length,
      },
      historical: { total: historicalModules.length, used: historicalModules.filter((m) => m.levels?.l5_used).length },
    };
  }
  if (!info.valid) {
    return {
      currentInstall: {
        status: 'invalid_manifest',
        installId: null,
        release: null,
        expectedRelease: expected?.version || null,
        evidenceComplete: false,
        succeeded: 0,
        loaded: 0,
        invoked: 0,
        total: historicalModules.length,
      },
      historical: { total: historicalModules.length, used: historicalModules.filter((m) => m.levels?.l5_used).length },
    };
  }
  const m = info.manifest;
  const updatedMs = m.updatedAt ? Date.parse(m.updatedAt) : NaN;
  const hasBatchId = Boolean(m.installId);
  const fileMissing = options.missingCount > 0 || Object.keys(m.files || {}).some((rel) => {
    if (options.bundleReady !== undefined) return false;
    return !existsSync(join(configDir, rel));
  });
  const effectiveReady = m.installReady && options.bundleReady !== false && !fileMissing;
  const moduleIds = Array.isArray(options.moduleIds) && options.moduleIds.length
    ? options.moduleIds
    : historicalModules.map((mod) => mod.id).filter(Boolean);
  const batchEvents = Array.isArray(options.events) ? options.events : [];
  const batchSummary = summarizeBatchAdoption(
    {
      ready: effectiveReady,
      installId: m.installId,
      buildIds: m.buildIds,
      updatedAt: Number.isFinite(updatedMs) ? Math.trunc(updatedMs) : NaN,
      now: options.now ?? Date.now(),
    },
    moduleIds,
    batchEvents,
  );
  const releaseMatches = expected ? m.releaseVersion === expected.version : null;
  const applicable = Math.max(0, moduleIds.length - (batchSummary.counts.unavailable || 0));
  const excluded = batchSummary.counts.unavailable || 0;
  const coverageTruncated = options.coverageTruncated === true;
  const status = !effectiveReady
    ? (fileMissing ? 'missing_files' : 'not_ready')
    : hasBatchId
      ? (batchSummary.counts.succeeded > 0 ? 'verified_batch' : 'installed_unobserved')
      : 'legacy_unverified';
  const evidenceComplete = Boolean(
    hasBatchId &&
    effectiveReady &&
    releaseMatches !== false &&
    !coverageTruncated &&
    applicable > 0 &&
    batchSummary.counts.succeeded === applicable &&
    batchSummary.counts.unverified === 0,
  );
  const recentAfterInstall = historicalModules.filter((mod) => {
    const t = mod.last_used_at ? Date.parse(mod.last_used_at) : NaN;
    return Number.isFinite(updatedMs) && Number.isFinite(t) && t >= updatedMs && mod.levels?.l5_used;
  }).length;
  return {
    currentInstall: {
      status,
      installId: m.installId,
      release: m.releaseVersion,
      expectedRelease: expected?.version || null,
      releaseMatches,
      updatedAt: m.updatedAt,
      bundleReady: effectiveReady,
      evidenceComplete,
      coverageTruncated,
      applicable,
      excluded,
      succeeded: batchSummary.counts.succeeded,
      invoked: batchSummary.counts.invoked,
      loaded: batchSummary.counts.loaded,
      installed: batchSummary.counts.installed,
      unverified: batchSummary.counts.unverified,
      unavailable: excluded,
      observedAfterInstall: recentAfterInstall,
      total: historicalModules.length,
    },
    historical: {
      total: historicalModules.length,
      used: historicalModules.filter((mod) => mod.levels?.l5_used).length,
    },
  };
}

export function scanInstallDrift(configDir, resolvedRepo, info = readInstallManifestSafe(configDir)) {
  const manifest = info.manifest;
  const drifted = [];
  const requiredModules = [
    'skills/gemlatch-web/scripts/extract-core.mjs',
    'skills/gemlatch-web/scripts/progress-state.mjs',
    'skills/gemlatch-web/scripts/batch-runner.mjs',
    'skills/gemlatch-web/scripts/run-background-batch.ps1',
    'skills/gemlatch-web/scripts/web-auth.mjs',
    'skills/gemlatch-web/scripts/web-circuit.mjs',
    'skills/gemlatch-web/scripts/recover-chat.mjs',
    'skills/gemlatch-web/scripts/batch-ledger.mjs',
    'skills/gemlatch-web/scripts/desktop-relay.mjs',
    'skills/gemlatch-web/scripts/diagnose-ttft.mjs',
  ];
  // 从单源 scripts/core/required-files.json 读取必装清单，防清单缺项/漏装误报 ready
  let specRequiredCore = [];
  let specRequiredGemlatch = [];
  let specRequiredPlugins = {};
  const reqCandidates = [
    resolvedRepo ? join(resolvedRepo, 'scripts', 'core', 'required-files.json') : null,
    join(configDir, 'scripts', 'core', 'required-files.json'),
    fileURLToPath(new URL('../core/required-files.json', import.meta.url)),
  ].filter(Boolean);
  for (const rc of reqCandidates) {
    let parsedReq;
    try { parsedReq = JSON.parse(readFileSync(rc, 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
    if (parsedReq && Array.isArray(parsedReq.core)) {
      specRequiredCore = parsedReq.core.filter((x) => typeof x === 'string' && x);
      specRequiredGemlatch = Array.isArray(parsedReq.gemlatch) ? parsedReq.gemlatch.filter((x) => typeof x === 'string' && x) : [];
      specRequiredPlugins = (parsedReq.plugins && typeof parsedReq.plugins === 'object' && !Array.isArray(parsedReq.plugins))
        ? parsedReq.plugins : {};
      break;
    }
  }
  const selectedPlugins = new Set();
  if (Array.isArray(manifest?.selectedPlugins)) {
    for (const p of manifest.selectedPlugins) {
      if (typeof p === 'string' && p.trim()) selectedPlugins.add(p.trim());
    }
  } else if (manifest?.files && typeof manifest.files === 'object') {
    // 兼容旧清单：从已安装文件路径推断已选插件，确保删文件同时删清单条目仍可检出依赖缺口
    for (const relKey of Object.keys(manifest.files)) {
      const m = /^plugins\/([^/]+)\//.exec(relKey);
      if (m && Object.hasOwn(specRequiredPlugins, m[1])) selectedPlugins.add(m[1]);
    }
  }
  const pluginRequired = [];
  for (const pName of selectedPlugins) {
    const list = specRequiredPlugins[pName];
    if (Array.isArray(list)) {
      for (const rel of list) {
        if (typeof rel === 'string' && rel) pluginRequired.push(rel);
      }
    }
  }
  const baseRequired = specRequiredCore.length
    ? [...new Set([...specRequiredCore, ...(manifest?.gemlatchManaged === false ? [] : [...requiredModules, ...specRequiredGemlatch]), ...pluginRequired])]
    : (manifest?.gemlatchManaged === false ? [] : [...requiredModules, ...pluginRequired]);
  const missingRequired = baseRequired.filter((rel) => !existsSync(join(configDir, rel)));
  if (!manifest?.files || typeof manifest.files !== 'object' ||
      Array.isArray(manifest.files) || !Object.keys(manifest.files).length) {
    const present = info.exists;
    return {
      manifest_exists: present,
      release_version: null,
      install_ready: false,
      bundle_ready: false,
      status_bucket: present ? 'invalid_manifest' : missingRequired.length > 0 ? 'mixed_not_ready' : 'unknown',
      drifted_skipped: [],
      missing_required: missingRequired,
      checked: 0,
      drifted: present ? [{ file: '安装清单', reason: 'invalid_manifest' }] : drifted,
    };
  }
  const driftedSkipped = Array.isArray(manifest.driftedSkipped) ? manifest.driftedSkipped : [];
  let checked = 0;
  for (const [relKey, deployedHash] of Object.entries(manifest.files)) {
    if (!/^(scripts|skills|plugins)\//.test(relKey) ||
        /[\\:\x00-\x1f]/.test(relKey) || relKey.split('/').some(p => !p || p === '.' || p === '..')) {
      drifted.push({ file: '[无效清单项]', reason: 'invalid_path' });
      continue;
    }
    const absDst = join(configDir, relKey);
    if (!existsSync(absDst)) {
      if (!missingRequired.includes(relKey)) missingRequired.push(relKey);
      continue;
    }
    try {
      if (!statSync(absDst).isFile()) throw new Error('not_file');
      const curHash = sha256Hex(readFileSync(absDst));
      checked += 1;
      if (!/^[a-f0-9]{64}$/i.test(deployedHash || '')) {
        drifted.push({ file: relKey, reason: 'invalid_hash' });
      } else if (curHash !== String(deployedHash).toLowerCase()) {
        drifted.push({ file: relKey, reason: 'local_modified_since_install' });
      } else if (resolvedRepo) {
        const repoMap = relKey.startsWith('skills/gemlatch-web/scripts/')
          ? join(resolvedRepo, 'gemlatch-web', relKey.slice('skills/gemlatch-web/scripts/'.length))
          : (relKey === 'skills/gemlatch-web/SKILL.md' ? join(resolvedRepo, 'gemlatch-web', 'skill', 'SKILL.md') : join(resolvedRepo, relKey));
        if (existsSync(repoMap)) {
          const repoHash = sha256Hex(readFileSync(repoMap));
          if (repoHash !== curHash) {
            drifted.push({ file: relKey, reason: 'repo_newer_or_differs' });
          }
        }
      }
    } catch {
      drifted.push({ file: relKey, reason: 'comparison_failed' });
    }
  }
  const installReady = !manifest.installBlocked && driftedSkipped.length === 0;
  const bundleReady = installReady && missingRequired.length === 0 && drifted.length === 0;
  const statusBucket = !bundleReady && (driftedSkipped.length > 0 || missingRequired.length > 0 || manifest.installBlocked)
    ? 'mixed_not_ready'
    : (bundleReady ? 'ready' : 'drifted');
  return {
    manifest_exists: true,
    release_version: manifest.releaseVersion || null,
    install_ready: installReady,
    bundle_ready: bundleReady,
    status_bucket: statusBucket,
    drifted_skipped: driftedSkipped,
    missing_required: missingRequired,
    checked,
    drifted,
  };
}
