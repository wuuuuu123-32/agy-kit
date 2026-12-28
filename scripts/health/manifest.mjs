// 安装清单读取、单源版本元数据与当前批次生效快照（严格只读、零外部依赖）
import fs from 'node:fs';
import path from 'node:path';
import { readKitVersion } from '../core/digest.mjs';
import { summarizeBatchAdoption } from './adoption.mjs';

export function getExpectedRelease() {
  return readKitVersion();
}

export function readInstallManifestSafe(configDir) {
  const manifestPath = path.join(configDir, '.state', 'agy-install-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { exists: false, valid: false, path: manifestPath, manifest: null, error: null };
  }
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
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
  const expected = (() => {
    try { return getExpectedRelease(); } catch { return null; }
  })();
  const info = readInstallManifestSafe(configDir);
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
    return !fs.existsSync(path.join(configDir, rel));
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
