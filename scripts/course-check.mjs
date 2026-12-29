// 课程资料只读清点与增量依赖检查（零外部依赖）。只读扫描，绝不自动覆盖基线或用户 PDF，也不执行材料中的命令。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_DEPTH = 10;
const SHORT_BYTE_TARGET = 1024;
const WIN_REAL = fs.realpathSync.native ? (p) => fs.realpathSync.native(p) : (p) => fs.realpathSync(p);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const normKey = (p) => String(p || '').replaceAll('\\', '/').replace(/^\.\/+/, '').toLowerCase();
const normPath = (p) => String(p || '').replaceAll('\\', '/').replace(/^\.\/+/, '');
const isSafeRel = (p) =>
  typeof p === 'string' &&
  p.length > 0 &&
  p.length <= 512 &&
  !path.isAbsolute(p) &&
  !/[:<>|"?*\x00-\x1f]/.test(p) &&
  p.split(/[\\/]/).every((seg) => seg && seg !== '.' && seg !== '..' && !/[. ]$/.test(seg));

function isInside(realRoot, target) {
  const rel = path.relative(realRoot, target);
  return !path.isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}

function readStableFile(absPath) {
  const before = fs.lstatSync(absPath);
  if (before.isSymbolicLink()) return { status: 'symlink_escape' };
  if (!before.isFile()) return { status: 'not_file' };
  if (before.size > MAX_FILE_BYTES) return { status: 'too_large', size: before.size };
  const buf = fs.readFileSync(absPath);
  const after = fs.lstatSync(absPath);
  if (!after.isFile() || before.ino !== after.ino || before.dev !== after.dev || before.size !== buf.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    return { status: 'unstable', size: after.size };
  }
  return { status: 'ok', size: buf.length, digest: sha256(buf) };
}

function hashMapSubset(filesByKey, relPaths) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return sha256('[]');
  const rows = [];
  for (const raw of relPaths) {
    const key = normKey(raw);
    const entry = filesByKey.get(key);
    rows.push([key, entry ? entry.status : 'missing', entry?.digest || null]);
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  return sha256(JSON.stringify(rows));
}

export function scanCourseWorkspace(rootDir, { includeDirs = [], extraRelFiles = [] } = {}) {
  const rootReal = WIN_REAL(path.resolve(rootDir));
  const files = new Map(); // normKey -> { path, kind, status, size, digest }
  const issues = [];
  const uncovered = [];
  const byBaseName = new Map(); // basename lower -> [normPath...]
  let fileCount = 0;

  function recordFile(rel, kind, absPath) {
    const key = normKey(rel);
    if (files.has(key)) return;
    if (fileCount >= MAX_FILES) {
      issues.push({ severity: 1, code: 'file_limit_exceeded', path: normPath(rel) });
      return;
    }
    fileCount++;
    try {
      const real = WIN_REAL(absPath);
      if (!isInside(rootReal, real)) {
        files.set(key, { path: normPath(rel), kind, status: 'symlink_escape', size: null, digest: null });
        issues.push({ severity: 1, code: 'symlink_escape', path: normPath(rel) });
        return;
      }
      const res = readStableFile(absPath);
      files.set(key, {
        path: normPath(rel),
        kind,
        status: res.status,
        size: res.size ?? null,
        digest: res.digest ?? null,
      });
      if (res.status !== 'ok') {
        issues.push({ severity: 1, code: res.status, path: normPath(rel) });
      }
      const base = path.basename(rel).toLowerCase();
      if (!byBaseName.has(base)) byBaseName.set(base, []);
      byBaseName.get(base).push(normPath(rel));
    } catch (err) {
      const code = err?.code === 'EACCES' || err?.code === 'EPERM' ? 'access_denied' : 'read_error';
      files.set(key, { path: normPath(rel), kind, status: code, size: null, digest: null });
      issues.push({ severity: 1, code, path: normPath(rel) });
    }
  }

  function walk(absDir, relPrefix, kind, depth) {
    if (depth > MAX_DEPTH) {
      issues.push({ severity: 2, code: 'max_depth_exceeded', path: normPath(relPrefix) });
      return;
    }
    let dirStat;
    try {
      dirStat = fs.lstatSync(absDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      issues.push({ severity: 1, code: 'dir_unreadable', path: normPath(relPrefix) });
      return;
    }
    if (dirStat.isSymbolicLink()) {
      issues.push({ severity: 1, code: 'symlink_escape', path: normPath(relPrefix) });
      return;
    }
    if (!dirStat.isDirectory()) return;
    let realDir;
    try {
      realDir = WIN_REAL(absDir);
    } catch {
      issues.push({ severity: 1, code: 'dir_unreadable', path: normPath(relPrefix) });
      return;
    }
    if (!isInside(rootReal, realDir)) {
      issues.push({ severity: 1, code: 'symlink_escape', path: normPath(relPrefix) });
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      issues.push({ severity: 1, code: 'dir_unreadable', path: normPath(relPrefix) });
      return;
    }
    for (const it of entries) {
      const rel = relPrefix ? `${relPrefix}/${it.name}` : it.name;
      const abs = path.join(absDir, it.name);
      if (it.isSymbolicLink()) {
        issues.push({ severity: 1, code: 'symlink_escape', path: normPath(rel) });
        continue;
      }
      if (it.isDirectory()) {
        walk(abs, rel, kind, depth + 1);
      } else if (it.isFile()) {
        if (kind === 'md' && !/\.md$/i.test(it.name)) continue;
        if (kind === 'pdf' && !/\.pdf$/i.test(it.name)) continue;
        recordFile(rel, kind, abs);
      }
    }
  }

  const includedSet = new Set(['_src', '_ref']);
  for (const d of includeDirs) {
    if (isSafeRel(d)) includedSet.add(normKey(d));
  }

  // 顶层扫描：_src/*.md、_ref/*、根 *.pdf、D<n>* 目录与显式 --include-dir；其余目录/文件登记为 uncovered。
  let topEntries = [];
  try {
    topEntries = fs.readdirSync(rootReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    issues.push({ severity: 1, code: 'root_unreadable', path: '.' });
  }
  for (const it of topEntries) {
    const abs = path.join(rootReal, it.name);
    const low = it.name.toLowerCase();
    if (it.isSymbolicLink()) {
      issues.push({ severity: 1, code: 'symlink_escape', path: it.name });
      continue;
    }
    if (it.isDirectory()) {
      if (low === '_src') {
        walk(abs, it.name, 'md', 0);
      } else if (low === '_ref') {
        walk(abs, it.name, 'ref', 0);
      } else if (/^d\d+(?:-|$)/i.test(it.name) || includedSet.has(low)) {
        walk(abs, it.name, 'pdf', 0);
      } else {
        uncovered.push(it.name + '/');
      }
    } else if (it.isFile()) {
      if (/\.pdf$/i.test(it.name)) {
        recordFile(it.name, 'pdf', abs);
      } else {
        uncovered.push(it.name);
      }
    }
  }

  // 显式读取 manifest 中引用但不在默认扫描范围的文件（模板、配置、额外源/产物）
  for (const rel of extraRelFiles) {
    if (!isSafeRel(rel)) {
      issues.push({ severity: 1, code: 'unsafe_manifest_path', path: String(rel || '') });
      continue;
    }
    const key = normKey(rel);
    if (files.has(key)) continue;
    const parts = rel.split(/[\\/]/);
    let cur = rootReal;
    let escaped = false;
    let missing = false;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          missing = true;
          break;
        }
        escaped = true;
        issues.push({ severity: 1, code: 'read_error', path: normPath(rel) });
        break;
      }
      if (st.isSymbolicLink()) {
        escaped = true;
        issues.push({ severity: 1, code: 'symlink_escape', path: normPath(rel) });
        files.set(key, { path: normPath(rel), kind: 'dep', status: 'symlink_escape', size: null, digest: null });
        break;
      }
      const realCur = WIN_REAL(cur);
      if (!isInside(rootReal, realCur)) {
        escaped = true;
        issues.push({ severity: 1, code: 'symlink_escape', path: normPath(rel) });
        files.set(key, { path: normPath(rel), kind: 'dep', status: 'symlink_escape', size: null, digest: null });
        break;
      }
      cur = realCur;
    }
    if (!escaped && !missing) {
      recordFile(rel, 'dep', cur);
    }
  }

  const sameNameGroups = [...byBaseName.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([name, paths]) => ({ name, paths }));

  return {
    rootId: sha256(rootReal.toLowerCase()),
    files,
    issues,
    uncovered,
    sameNameGroups,
  };
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.units)) {
    throw new Error('invalid_manifest');
  }
  const seenIds = new Set();
  const seenSrc = new Set();
  const seenOut = new Set();
  const problems = [];
  const sharedTemplates = Array.isArray(manifest.templates) ? manifest.templates : [];
  const sharedConfig = Array.isArray(manifest.config) ? manifest.config : [];
  for (const u of manifest.units) {
    if (!u || typeof u.id !== 'string' || !u.id.trim()) {
      problems.push({ severity: 1, code: 'invalid_unit_id', id: '' });
      continue;
    }
    const idKey = u.id.trim().toLowerCase();
    if (seenIds.has(idKey)) problems.push({ severity: 1, code: 'duplicate_unit_id', id: u.id });
    seenIds.add(idKey);
    if (!isSafeRel(u.src)) problems.push({ severity: 1, code: 'invalid_unit_src', id: u.id });
    else {
      const sk = normKey(u.src);
      if (seenSrc.has(sk)) problems.push({ severity: 1, code: 'duplicate_unit_src', id: u.id });
      seenSrc.add(sk);
    }
    if (!isSafeRel(u.out)) problems.push({ severity: 1, code: 'invalid_unit_out', id: u.id });
    else {
      const ok = normKey(u.out);
      if (seenOut.has(ok)) problems.push({ severity: 1, code: 'duplicate_unit_out', id: u.id });
      seenOut.add(ok);
    }
  }
  return {
    rubric_version: manifest.rubric_version ?? null,
    builder_version: manifest.builder_version ?? null,
    templates: sharedTemplates,
    config: sharedConfig,
    units: manifest.units,
    problems,
  };
}

export function buildBaseline(scan, manifestInfo = null) {
  const filesObj = Object.create(null);
  for (const [k, v] of scan.files.entries()) {
    if (v.status === 'ok') {
      filesObj[k] = { path: v.path, kind: v.kind, size: v.size, digest: v.digest };
    }
  }
  const unitsObj = Object.create(null);
  if (manifestInfo) {
    for (const u of manifestInfo.units) {
      if (!u || !u.id || !isSafeRel(u.src) || !isSafeRel(u.out)) continue;
      const srcEntry = scan.files.get(normKey(u.src));
      const outEntry = scan.files.get(normKey(u.out));
      const refs = Array.isArray(u.refs) ? u.refs : [];
      const templates = [...manifestInfo.templates, ...(Array.isArray(u.templates) ? u.templates : [])];
      const configs = [...manifestInfo.config, ...(Array.isArray(u.config) ? u.config : [])];
      unitsObj[u.id] = {
        srcDigest: srcEntry?.status === 'ok' ? srcEntry.digest : null,
        outDigest: outEntry?.status === 'ok' ? outEntry.digest : null,
        builtOutDigest: outEntry?.status === 'ok' ? outEntry.digest : null,
        refsDigest: hashMapSubset(scan.files, refs),
        templatesDigest: hashMapSubset(scan.files, templates),
        configDigest: hashMapSubset(scan.files, configs),
        builderVersion: u.builder_version ?? manifestInfo.builder_version ?? null,
        rubricVersion: u.rubric_version ?? manifestInfo.rubric_version ?? null,
        contentVerified: false,
      };
    }
  }
  return {
    version: 1,
    rootId: scan.rootId,
    capturedAt: new Date().toISOString(),
    files: filesObj,
    units: unitsObj,
  };
}

export function evaluateCourseCheck(rootDir, { manifest = null, baseline = null, includeDirs = [] } = {}) {
  let manifestInfo = null;
  const extraFiles = [];
  if (manifest !== null) {
    manifestInfo = validateManifest(manifest);
    for (const t of manifestInfo.templates) extraFiles.push(t);
    for (const c of manifestInfo.config) extraFiles.push(c);
    for (const u of manifestInfo.units) {
      if (u?.src) extraFiles.push(u.src);
      if (u?.out) extraFiles.push(u.out);
      if (Array.isArray(u?.refs)) extraFiles.push(...u.refs);
      if (Array.isArray(u?.templates)) extraFiles.push(...u.templates);
      if (Array.isArray(u?.config)) extraFiles.push(...u.config);
    }
  }
  const scan = scanCourseWorkspace(rootDir, { includeDirs, extraRelFiles: extraFiles });
  const issues = [...scan.issues];
  if (manifestInfo) issues.push(...manifestInfo.problems);

  const srcEntries = [...scan.files.values()].filter((f) => f.kind === 'md' || f.path.toLowerCase().startsWith('_src/'));
  const pdfEntries = [...scan.files.values()].filter((f) => f.kind === 'pdf');
  const refEntries = [...scan.files.values()].filter((f) => f.kind === 'ref' || f.path.toLowerCase().startsWith('_ref/'));

  let baselineValid = false;
  const diff = { added: [], removed: [], modified: [] };
  if (baseline) {
    if (baseline.version !== 1 || baseline.rootId !== scan.rootId || !baseline.files || typeof baseline.files !== 'object') {
      issues.push({ severity: 1, code: 'baseline_mismatch', path: 'baseline' });
    } else {
      baselineValid = true;
      const keys = new Set([...scan.files.keys(), ...Object.keys(baseline.files)]);
      for (const k of keys) {
        const cur = scan.files.get(k);
        const prev = baseline.files[k];
        if (!prev) {
          diff.added.push(cur.path);
        } else if (!cur) {
          diff.removed.push(prev.path || k);
        } else if (cur.status === 'ok' && cur.digest !== prev.digest) {
          diff.modified.push(cur.path);
        }
      }
    }
  }

  let missingCount = 0;
  let orphanCount = 0;
  let refChangedCount = 0;
  let needsRebuildCount = 0;
  let needsReviewCount = 0;
  let manualEditCount = 0;
  const unitStatuses = [];

  if (manifestInfo) {
    const claimedOuts = new Set();
    for (const u of manifestInfo.units) {
      if (!u || !u.id || !isSafeRel(u.src) || !isSafeRel(u.out)) continue;
      const srcEntry = scan.files.get(normKey(u.src));
      const outEntry = scan.files.get(normKey(u.out));
      claimedOuts.add(normKey(u.out));
      const refs = Array.isArray(u.refs) ? u.refs : [];
      const templates = [...manifestInfo.templates, ...(Array.isArray(u.templates) ? u.templates : [])];
      const configs = [...manifestInfo.config, ...(Array.isArray(u.config) ? u.config : [])];
      const reasons = [];

      if (!srcEntry) {
        reasons.push('missing_src');
        missingCount++;
      } else if (srcEntry.status !== 'ok') {
        reasons.push(`src_${srcEntry.status}`);
      }
      if (!outEntry) {
        reasons.push('missing_out');
        missingCount++;
      } else if (outEntry.status !== 'ok') {
        reasons.push(`out_${outEntry.status}`);
      }
      for (const r of refs) {
        const re = scan.files.get(normKey(r));
        if (!re) reasons.push('missing_ref');
        else if (re.status !== 'ok') reasons.push(`ref_${re.status}`);
      }

      const refsDigest = hashMapSubset(scan.files, refs);
      const templatesDigest = hashMapSubset(scan.files, templates);
      const configDigest = hashMapSubset(scan.files, configs);
      const builderVersion = u.builder_version ?? manifestInfo.builder_version ?? null;
      const rubricVersion = u.rubric_version ?? manifestInfo.rubric_version ?? null;

      let action = 'unchanged';
      let manualEdit = false;
      const prevUnit = baselineValid && baseline.units ? baseline.units[u.id] : null;
      if (reasons.length > 0) {
        action = 'needs_review';
      } else if (!prevUnit) {
        reasons.push('unknown_dep');
        action = 'needs_review';
      } else {
        const srcChanged = srcEntry.digest !== prevUnit.srcDigest;
        const refChanged = refsDigest !== prevUnit.refsDigest;
        const tplChanged = templatesDigest !== prevUnit.templatesDigest;
        const cfgChanged = configDigest !== prevUnit.configDigest;
        const builderChanged = builderVersion !== prevUnit.builderVersion;
        const rubricChanged = rubricVersion !== prevUnit.rubricVersion;
        const outChanged = outEntry.digest !== (prevUnit.builtOutDigest ?? prevUnit.outDigest);

        if (refChanged) {
          refChangedCount++;
          reasons.push('ref_changed');
        }
        if (srcChanged) reasons.push('src_changed');
        if (tplChanged) reasons.push('template_changed');
        if (cfgChanged) reasons.push('config_changed');
        if (builderChanged) reasons.push('builder_changed');
        if (rubricChanged) reasons.push('rubric_changed');
        if (outChanged && !srcChanged && !tplChanged && !cfgChanged && !builderChanged) {
          manualEdit = true;
          manualEditCount++;
          reasons.push('manual_edit_protected');
        }
        if (srcChanged || tplChanged || cfgChanged || builderChanged) {
          action = 'needs_rebuild';
        } else if (refChanged || rubricChanged || manualEdit) {
          action = 'needs_review';
        }
      }

      if (action === 'needs_rebuild') {
        needsRebuildCount++;
        needsReviewCount++;
        issues.push({ severity: 2, code: reasons[0] || 'needs_rebuild', id: u.id, action });
      } else if (action === 'needs_review') {
        needsReviewCount++;
        issues.push({ severity: manualEdit ? 1 : 2, code: reasons[0] || 'needs_review', id: u.id, action, ...(manualEdit ? { protect: true } : {}) });
      }

      unitStatuses.push({ id: u.id, action, manualEdit, reasons });
    }
    for (const f of pdfEntries) {
      if (!claimedOuts.has(normKey(f.path))) {
        orphanCount++;
        issues.push({ severity: 3, code: 'orphan_out', path: f.path });
      }
    }
  } else {
    // 无清单模式下仅列出现有集合与基线差异，绝不声明全部完成
    for (const p of diff.removed) issues.push({ severity: 2, code: 'removed', path: p });
    for (const p of diff.modified) issues.push({ severity: 3, code: 'modified', path: p });
    for (const p of diff.added) issues.push({ severity: 4, code: 'added', path: p });
  }

  issues.sort((a, b) => (a.severity ?? 9) - (b.severity ?? 9) || String(a.id || a.path || '').localeCompare(String(b.id || b.path || '')));

  const counts = {
    planned: manifestInfo ? manifestInfo.units.length : null,
    src: srcEntries.length,
    pdf: pdfEntries.length,
    refs: refEntries.length,
    missing: missingCount,
    orphan: orphanCount,
    refChanged: refChangedCount,
    needsRebuild: needsRebuildCount,
    needsReview: needsReviewCount,
    manualEdit: manualEditCount,
    unstable: [...scan.files.values()].filter((f) => f.status === 'unstable').length,
    errors: [...scan.files.values()].filter((f) => ['access_denied', 'read_error', 'symlink_escape', 'too_large'].includes(f.status)).length + scan.issues.filter((i) => i.code === 'symlink_escape').length,
    uncovered: scan.uncovered.length,
    sameNameGroups: scan.sameNameGroups.length,
    added: diff.added.length,
    removed: diff.removed.length,
    modified: diff.modified.length,
  };

  const hasDefect = Boolean(
    counts.errors > 0 ||
    counts.unstable > 0 ||
    (manifestInfo && (
      counts.missing > 0 ||
      counts.orphan > 0 ||
      counts.needsRebuild > 0 ||
      counts.needsReview > 0 ||
      counts.manualEdit > 0 ||
      manifestInfo.problems.length > 0
    )) ||
    issues.some((i) => i.severity <= 2)
  );

  const summary = manifestInfo
    ? `计划 ${counts.planned}，源稿 ${counts.src}，PDF ${counts.pdf}，缺 ${counts.missing}，参考变化 ${counts.refChanged}，需复核 ${counts.needsReview}，手改保护 ${counts.manualEdit}，未验内容`
    : `无清单清点：源稿 ${counts.src}，PDF ${counts.pdf}，参考 ${counts.refs}，未覆盖 ${counts.uncovered}，未判完成`;

  return {
    ok: !hasDefect,
    mode: manifestInfo ? 'manifest' : 'inventory',
    complete: manifestInfo ? (!hasDefect && counts.planned > 0 && counts.missing === 0 && counts.needsReview === 0) : null,
    review: 'unknown',
    baselineUpdated: false,
    summary,
    counts,
    diff,
    uncovered: scan.uncovered,
    sameNameGroups: scan.sameNameGroups,
    units: unitStatuses,
    issues,
    _baselineSnapshot: buildBaseline(scan, manifestInfo),
  };
}

export function formatReceipt(report, { full = false, detail = null, limit = 20, brief=false, since=null } = {}) {
  if(brief||since!==null){
    if(full||detail!==null||(since!==null&&!/^[a-f0-9]{24}$/.test(since)))throw new Error('invalid_receipt');
    const snapshot={...report._baselineSnapshot,capturedAt:null};
    const stamp=sha256(JSON.stringify({...report,_baselineSnapshot:snapshot})).slice(0,24);
    const base={ok:report.ok,mode:report.mode,complete:report.complete,review:report.review,stamp};
    const total=report.issues.length;
    if(since===stamp&&!report.counts.unstable&&!report.counts.errors&&!report.issues.some(i=>i.severity===1))return {...base,unchanged:true,issues:total};
    const counts=Object.fromEntries(Object.entries(report.counts).filter(([k,v])=>v||['src','pdf','planned'].includes(k)));
    const top=formatReceipt(report).top.slice(0,3);
    return {...base,counts,top,overflow:total-top.length};
  }
  if (full) {
    const { _baselineSnapshot, ...pub } = report;
    return pub;
  }
  if (detail !== null) {
    const start = Math.max(0, detail);
    const size = Math.max(1, Math.min(100, limit));
    const slice = report.issues.slice(start, start + size);
    return {
      ok: report.ok,
      mode: report.mode,
      total: report.issues.length,
      offset: start,
      items: slice,
      more: start + slice.length < report.issues.length,
    };
  }
  const top = [];
  const base = {
    ok: report.ok,
    mode: report.mode,
    complete: report.complete,
    review: report.review,
    baselineUpdated: false,
    summary: report.summary,
    counts: report.counts,
    top,
    overflow: report.issues.length,
  };
  for (const item of report.issues.slice(0, 8)) {
    const compact = item.id ? { code: item.code, id: item.id } : { code: item.code, path: item.path };
    top.push(compact);
    base.overflow = Math.max(0, report.issues.length - top.length);
    if (Buffer.byteLength(JSON.stringify(base), 'utf8') > SHORT_BYTE_TARGET) {
      top.pop();
      base.overflow = report.issues.length - top.length;
      break;
    }
  }
  return base;
}

function parseArgs(argv) {
  const opts = { root: '', manifest: '', baseline: '', saveBaseline: '', includeDirs: [], full: false, detail: null, limit: 20 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (a === '--manifest' && argv[i + 1]) opts.manifest = argv[++i];
    else if (a === '--baseline' && argv[i + 1]) opts.baseline = argv[++i];
    else if (a === '--save-baseline' && argv[i + 1]) opts.saveBaseline = argv[++i];
    else if (a === '--include-dir' && argv[i + 1]) opts.includeDirs.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--brief') opts.brief=true;
    else if (a === '--since' && argv[i + 1]) opts.since=argv[++i];
    else if (a === '--full') opts.full = true;
    else if (a === '--detail' && argv[i + 1]) opts.detail = Number(argv[++i]);
    else if (a === '--limit' && argv[i + 1]) opts.limit = Number(argv[++i]);
    else throw new Error('invalid_args');
  }
  if (!opts.root) throw new Error('missing_root');
  if (opts.detail !== null && (!Number.isSafeInteger(opts.detail) || opts.detail < 0)) throw new Error('invalid_detail');
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
    console.log(JSON.stringify({
      ok: true,
      usage: 'node scripts/course-check.mjs --root <目录> [--manifest <清单.json>] [--baseline <旧基线.json>] [--brief] [--since <stamp>] [--full] [--detail <offset>] [--limit <n>] [--save-baseline <新基线.json>]',
      examples: [
        'node scripts/course-check.mjs --root . --brief',
        'node scripts/course-check.mjs --root ./course --manifest ./manifest.json --brief',
      ],
      note: '纯只读清点；无清单不判全部完成，仅显式传 --save-baseline 时新建基线文件。',
    }));
  } else try {
    const opts = parseArgs(cliArgs);
    const manifest = opts.manifest ? JSON.parse(fs.readFileSync(path.resolve(opts.manifest), 'utf8').replace(/^\uFEFF/, '')) : null;
    const baseline = opts.baseline ? JSON.parse(fs.readFileSync(path.resolve(opts.baseline), 'utf8').replace(/^\uFEFF/, '')) : null;
    const report = evaluateCourseCheck(opts.root, { manifest, baseline, includeDirs: opts.includeDirs });
    const receipt = formatReceipt(report, opts);
    if (opts.saveBaseline) {
      const dst = path.resolve(opts.saveBaseline);
      if (!dst.toLowerCase().endsWith('.json')) throw new Error('invalid_baseline_path');
      fs.writeFileSync(dst, JSON.stringify(report._baselineSnapshot, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    console.log(JSON.stringify(receipt));
    if (!report.ok) process.exitCode = 2;
  } catch (err) {
    const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'course_check_failed';
    console.error(JSON.stringify({
      ok: false,
      code,
      baselineUpdated: false,
      example: 'node scripts/course-check.mjs --root <目录> --brief',
    }));
    process.exitCode = 1;
  }
}
