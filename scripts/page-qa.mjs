// Incremental rendered-page QA tracker (zero external deps).
// Usage:
//   node page-qa.mjs <dir> reset [--clear-cache]
//   node page-qa.mjs <dir> scan [--expected N] [--rubric V]
//   node page-qa.mjs <dir> approve --scan ID (<page_num|filename|digest>... | --all-pending)
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const dir = argv[0];
const cmd = argv[1];
const rest = argv.slice(2);

if (!dir || !['reset', 'scan', 'approve'].includes(cmd)) {
  console.error('Usage: node page-qa.mjs <dir> <reset|scan|approve> [options]');
  process.exit(1);
}

const absDir = path.resolve(dir);
const cacheFile = path.resolve(absDir, '../.' + path.basename(absDir) + '.qa.json');
const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const MIN_NONBLANK_BYTES = 4096;

function readCacheSafe(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (obj && typeof obj === 'object') {
      return {
        valid: obj.valid === true,
        scan_id: typeof obj.scan_id === 'string' ? obj.scan_id : '',
        rubric: typeof obj.rubric === 'string' ? obj.rubric : 'v1',
        pages: obj.pages && typeof obj.pages === 'object' ? obj.pages : {},
        page_map: obj.page_map && typeof obj.page_map === 'object' ? obj.page_map : {},
        passed: obj.passed && typeof obj.passed === 'object' ? obj.passed : {},
      };
    }
  } catch {}
  return { scan_id: '', rubric: 'v1', pages: {}, page_map: {}, passed: {} };
}

function writeCacheAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch {}
    throw err;
  }
}

function listImages(targetDir) {
  if (!fs.existsSync(targetDir)) return [];
  return fs
    .readdirSync(targetDir)
    .filter((n) => IMAGE_RE.test(n))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

function hashImage(rubric, name, data) {
  return createHash('sha256')
    .update(String(rubric || 'v1'))
    .update('\0')
    .update(name)
    .update('\0')
    .update(data)
    .digest('hex');
}

if (cmd === 'reset') {
  const clearCache = rest.includes('--clear-cache');
  // 保留增量摘要，但旧批次不能用于重置后的新一轮审批。
  if (!clearCache && fs.existsSync(cacheFile)) {
    writeCacheAtomic(cacheFile, { ...readCacheSafe(cacheFile), valid: false, scan_id: '' });
  }
  const files = listImages(absDir);
  for (const f of files) {
    fs.unlinkSync(path.join(absDir, f));
  }
  if (clearCache && fs.existsSync(cacheFile)) {
    fs.unlinkSync(cacheFile);
  }
  console.log(JSON.stringify({ ok: true, dir: absDir, cleared: files.length, cache_cleared: clearCache }));
  process.exit(0);
}

let expectedCount = null;
let rubric = null;
let scanIdArg = '';
let manifestPath = '';
let allPending = false;
const targets = [];

for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '--expected') {
    expectedCount = Number(rest[++i]);
  } else if (a === '--rubric' && rest[i + 1]) {
    rubric = String(rest[++i]);
  } else if (a === '--scan' && rest[i + 1]) {
    scanIdArg = String(rest[++i]);
  } else if (a === '--manifest' && rest[i + 1]) {
    manifestPath = String(rest[++i]);
  } else if (a === '--all-pending') {
    allPending = true;
  } else {
    targets.push(a);
  }
}

function loadManifest(file) {
  if (!file) return null;
  const obj = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/, ''));
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.items)) {
    throw new Error('invalid_manifest');
  }
  const expectedFiles = [];
  const docStatus = [];
  for (const item of obj.items) {
    const pagesList = Array.isArray(item.pages) ? item.pages.map(String) : [];
    for (const p of pagesList) expectedFiles.push(p);
    docStatus.push({
      id: String(item.id || ''),
      expected_pages: pagesList.length,
      format_ok: item.format_ok === true,
      content_verified: item.content_verified === true,
      retrieved: item.retrieved === true,
    });
  }
  return { expectedFiles, docStatus, totalDocs: obj.items.length };
}

if (expectedCount !== null && (!Number.isSafeInteger(expectedCount) || expectedCount < 1)) {
  console.log(JSON.stringify({ ok: false, reason: 'invalid_expected' }));
  process.exit(2);
}
const previous = readCacheSafe(cacheFile);
const activeRubric = rubric || previous.rubric || 'v1';
const names = listImages(absDir);
if (!names.length) {
  console.log(JSON.stringify({ ok: false, reason: 'no_rendered_pages', dir: absDir }));
  process.exit(1);
}

const pages = {};
const pageMap = {};
const passed = {};
const suspectBlank = [];

names.forEach((name, idx) => {
  const pageNum = idx + 1;
  const data = fs.readFileSync(path.join(absDir, name));
  if (!data.length) {
    console.log(JSON.stringify({ ok: false, reason: 'empty_image', file: name }));
    process.exit(1);
  }
  const digest = hashImage(activeRubric, name, data);
  pages[name] = digest;
  pageMap[String(pageNum)] = name;
  if (data.length < MIN_NONBLANK_BYTES) {
    suspectBlank.push({ page: pageNum, file: name, bytes: data.length });
  } else if (previous.passed[name] === digest) {
    passed[name] = digest;
  }
});

if (cmd === 'scan') {
  let manifestInfo = null;
  try {
    manifestInfo = loadManifest(manifestPath);
  } catch {
    console.log(JSON.stringify({ ok: false, reason: 'invalid_manifest' }));
    process.exit(2);
  }
  const scanId = randomUUID();
  const removed = Object.keys(previous.pages).filter((n) => !pages[n]);
  const pending = names
    .map((n, idx) => ({ page: idx + 1, file: n }))
    .filter((it) => !passed[it.file]);
  const missingPages = manifestInfo
    ? manifestInfo.expectedFiles.filter((f) => !Object.hasOwn(pages, f))
    : [];
  const effectiveExpected = expectedCount ?? (manifestInfo ? manifestInfo.expectedFiles.length : null);
  const expectedMismatch = (effectiveExpected !== null && Number.isFinite(effectiveExpected) && names.length !== effectiveExpected) || missingPages.length > 0;
  const visualPassedCount = Object.keys(passed).length;
  const visualQaPassed = !expectedMismatch && pending.length === 0 && suspectBlank.length === 0;

  writeCacheAtomic(cacheFile, {
    valid: !expectedMismatch,
    scan_id: scanId,
    rubric: activeRubric,
    pages,
    page_map: pageMap,
    passed,
  });

  const out = {
    ok: !expectedMismatch,
    scan_id: scanId,
    rubric: activeRubric,
    cache: cacheFile,
    count: names.length,
    expected: effectiveExpected,
    expected_mismatch: expectedMismatch,
    missing_pages: missingPages,
    removed,
    suspect_blank: suspectBlank,
    pending,
    format_ok: manifestInfo ? manifestInfo.docStatus.every((d) => d.format_ok) : null,
    visual_qa_passed: visualQaPassed,
    visual_passed_count: visualPassedCount,
    content_verified: manifestInfo ? manifestInfo.docStatus.every((d) => d.content_verified) : false,
    retrieved: manifestInfo ? manifestInfo.docStatus.every((d) => d.retrieved) : false,
    ...(manifestInfo ? { docs: manifestInfo.docStatus } : {}),
  };
  console.log(JSON.stringify(out));
  process.exit(expectedMismatch ? 2 : 0);
}

// cmd === 'approve'
if (!previous.scan_id) {
  console.log(JSON.stringify({ ok: false, reason: 'scan_required_before_approve' }));
  process.exit(1);
}
if ((expectedCount !== null && expectedCount !== names.length) || !previous.valid || !scanIdArg || scanIdArg !== previous.scan_id ||
    Object.keys(previous.pages).length !== names.length) {
  console.log(JSON.stringify({ ok: false, reason: 'stale_scan', expected_scan_id: previous.scan_id, got: scanIdArg }));
  process.exit(1);
}

for (const name of names) {
  if (previous.pages[name] !== pages[name]) {
    console.log(JSON.stringify({ ok: false, reason: 'stale_scan', changed_file: name }));
    process.exit(1);
  }
}

const approveNames = [];
if (allPending) {
  for (const n of names) {
    if (!passed[n]) approveNames.push(n);
  }
} else {
  if (!targets.length) {
    console.log(JSON.stringify({ ok: false, reason: 'missing_approve_targets' }));
    process.exit(1);
  }
  for (const tok of targets) {
    let matched = '';
    if (/^\d+$/.test(tok)) {
      matched = previous.page_map[tok] || '';
    } else if (Object.hasOwn(pages, tok)) {
      matched = tok;
    } else {
      matched = names.find((n) => pages[n] === tok) || '';
    }
    if (!matched || previous.pages[matched] !== pages[matched]) {
      console.log(JSON.stringify({ ok: false, reason: 'stale_or_unknown_target', target: tok }));
      process.exit(1);
    }
    approveNames.push(matched);
  }
}

const blocked = suspectBlank.filter(it => approveNames.includes(it.file));
if (blocked.length) {
  console.log(JSON.stringify({ ok: false, reason: 'suspect_blank', suspect_blank: blocked }));
  process.exit(1);
}
for (const n of approveNames) {
  passed[n] = pages[n];
}

const remainingPending = names
  .map((n, idx) => ({ page: idx + 1, file: n }))
  .filter((it) => !passed[it.file]);

writeCacheAtomic(cacheFile, {
  valid: true,
  scan_id: previous.scan_id,
  rubric: activeRubric,
  pages,
  page_map: previous.page_map,
  passed,
});

console.log(JSON.stringify({
  ok: true,
  scan_id: previous.scan_id,
  approved: approveNames,
  count: names.length,
  suspect_blank: suspectBlank,
  pending: remainingPending,
}));
