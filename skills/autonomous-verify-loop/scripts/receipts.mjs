/**
 * receipts.mjs (v2.1.0) — Structured, full-digest & policy-bound verification receipt store
 *
 * - Receipt key includes policyDigest (checker | canonicalTarget | policyDigest) so weak checks NEVER overwrite strict failures.
 * - Supports explicit `registerRequiredCheck` / `clearTask` so registered tasks with 0 receipts are caught as unverified.
 * - Full streaming chunked SHA-256 (64 KiB chunks, no middle-blind sampling) with explicit file-count / byte / time budgets;
 *   if budget is exceeded, returns `status: 'budget_exceeded'` (NEVER silently pretends unchanged).
 * - Hashes external dependency files (manifest, baseline, exemptions, transcript) into `dependencyDigest`.
 * - Persists `nudgedRunIds` so each failed/stale runId triggers at most 1 Stop nudge and never bleeds onto unrelated tasks.
 * - Compares `startedAtMs` on write; refuses out-of-order stale processes from overwriting newer runs.
 * - Surfaces corrupt JSON / unknown schemaVersion receipts explicitly instead of silently ignoring them.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RECEIPT_SCHEMA_VERSION = 2;
export const DEFAULT_RECEIPT_DIR = path.join(os.homedir(), '.gemini', 'config', '.state', 'verify-receipts');

const DEFAULT_IGNORE_DIRS = new Set(['node_modules', '.git', '_build', '_preview', '_scripts', '.tmp']);

export function getReceiptDir(overrideDir) {
  return path.resolve(overrideDir || process.env.AGY_VERIFY_RECEIPT_DIR || DEFAULT_RECEIPT_DIR);
}

export function canonicalPath(p) {
  if (!p) return '';
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function normalizeKeyPath(p) {
  const c = canonicalPath(p);
  return process.platform === 'win32' ? c.toLowerCase() : c;
}

export function computeReceiptKey(checker, target, policyDigest = 'default') {
  const raw = `${String(checker || '').toLowerCase()}|${normalizeKeyPath(target)}|${String(policyDigest || 'default')}`;
  return createHash('sha256').update(raw).digest('hex').slice(0, 20);
}

function hashFileStreaming(filePath, maxSingleFileBytes) {
  const st = fs.statSync(filePath);
  if (st.size > maxSingleFileBytes) {
    return { ok: false, reason: 'file_size_budget_exceeded', size: st.size };
  }
  const h = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(65536, st.size - offset), offset);
      if (n <= 0) break;
      h.update(n === buf.length ? buf : buf.subarray(0, n));
      offset += n;
    }
    return { ok: true, hex: h.digest('hex'), size: st.size };
  } finally {
    fs.closeSync(fd);
  }
}

export function computeTargetDigest(target, opts = {}) {
  const ignoreDirs = opts.ignoreDirs || DEFAULT_IGNORE_DIRS;
  const maxFiles = opts.maxFiles || 2000;
  const maxSingleFileBytes = opts.maxSingleFileBytes || 128 * 1024 * 1024;
  const timeBudgetMs = opts.timeBudgetMs || 0;
  const startMs = Date.now();

  const canon = canonicalPath(target);
  if (!canon || !fs.existsSync(canon)) {
    return { status: 'missing', exists: false, fileCount: 0, digest: 'missing' };
  }
  const receiptRoot = normalizeKeyPath(getReceiptDir(opts.receiptDir));
  if (normalizeKeyPath(canon) === receiptRoot || normalizeKeyPath(canon).startsWith(receiptRoot + path.sep)) {
    return { status: 'excluded_receipt_dir', exists: true, fileCount: 0, digest: null };
  }

  const st = fs.statSync(canon);
  const hash = createHash('sha256');
  if (st.isFile()) {
    const fh = hashFileStreaming(canon, maxSingleFileBytes);
    if (!fh.ok) return { status: 'budget_exceeded', reason: fh.reason, exists: true, fileCount: 1, digest: null };
    hash.update(`F|${path.basename(canon)}|${fh.hex}`);
    return { status: 'ok', exists: true, fileCount: 1, digest: `sha256:${hash.digest('hex')}` };
  }

  const files = [];
  const visitedDirs = new Set();
  let budgetExceeded = null;

  const walk = (dir) => {
    if (budgetExceeded) return;
    if (timeBudgetMs > 0 && Date.now() - startMs > timeBudgetMs) {
      budgetExceeded = 'time_budget_exceeded';
      return;
    }
    const realDir = normalizeKeyPath(dir);
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= maxFiles) { budgetExceeded = 'file_count_budget_exceeded'; return; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (ignoreDirs.has(e.name)) continue;
        walk(full);
      } else if (e.isFile()) {
        files.push(full);
      }
    }
  };
  walk(canon);

  if (budgetExceeded) {
    return { status: 'budget_exceeded', reason: budgetExceeded, exists: true, fileCount: files.length, digest: null };
  }

  for (const f of files) {
    if (timeBudgetMs > 0 && Date.now() - startMs > timeBudgetMs) {
      return { status: 'budget_exceeded', reason: 'time_budget_exceeded', exists: true, fileCount: files.length, digest: null };
    }
    const rel = path.relative(canon, f).replace(/\\/g, '/');
    try {
      const fh = hashFileStreaming(f, maxSingleFileBytes);
      if (!fh.ok) return { status: 'budget_exceeded', reason: fh.reason, exists: true, fileCount: files.length, digest: null };
      hash.update(`${rel}\0${fh.hex}\n`);
    } catch {
      return { status: 'unreadable', reason: `unreadable:${rel}`, exists: true, fileCount: files.length, digest: null };
    }
  }
  return { status: 'ok', exists: true, fileCount: files.length, digest: `sha256:${hash.digest('hex')}` };
}

export function computeDependenciesDigest(depPaths = [], opts = {}) {
  const clean = [...new Set(depPaths.filter(Boolean).map(p => canonicalPath(p)))].sort();
  if (!clean.length) return { status: 'ok', files: [], digest: 'sha256:none' };
  const h = createHash('sha256');
  for (const p of clean) {
    const d = computeTargetDigest(p, opts);
    if (d.status !== 'ok') return { status: d.status, reason: d.reason || d.status, files: clean, digest: null };
    h.update(`${normalizeKeyPath(p)}|${d.digest}\n`);
  }
  return { status: 'ok', files: clean, digest: `sha256:${h.digest('hex')}` };
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function convBucketName(conversationId) {
  if (!conversationId) return '_global';
  const safe = String(conversationId).replace(/[^a-zA-Z0-9._-]/g, '_');
  return safe.slice(0, 80) || '_global';
}

export function saveReceipt(receipt, opts = {}) {
  const dir = getReceiptDir(opts.receiptDir);
  const bucketDir = path.join(dir, convBucketName(receipt.conversationId));
  const receiptKey = receipt.receiptKey || computeReceiptKey(receipt.checker, receipt.target, receipt.policyDigest);
  const filePath = path.join(bucketDir, `rcpt_${receiptKey}.json`);

  if (fs.existsSync(filePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const existStart = Number(existing?.startedAtMs || 0);
      const nextStart = Number(receipt?.startedAtMs || Date.now());
      if (existStart > 0 && nextStart < existStart) {
        return { filePath, receipt: existing, skippedStaleRace: true };
      }
    } catch {}
  }

  const fullReceipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    runId: receipt.runId || `run_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    startedAtMs: Number(receipt.startedAtMs || Date.now()),
    ...receipt,
    receiptKey,
    savedAt: new Date().toISOString(),
  };
  writeJsonAtomic(filePath, fullReceipt);
  return { filePath, receipt: fullReceipt, skippedStaleRace: false };
}

function validateRegistry(reg, conversationId) {
  if (reg?.schemaVersion !== RECEIPT_SCHEMA_VERSION || reg.conversationId !== conversationId ||
      !Array.isArray(reg.requiredChecks) || !Array.isArray(reg.nudgedRunIds) ||
      reg.requiredChecks.some(r => !r?.checker || !r?.target)) {
    throw Error('invalid_registry');
  }
  return reg;
}

function readRegistry(file, conversationId) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return validateRegistry(JSON.parse(raw), conversationId);
  } catch (err) {
    if (err.code !== 'ENOENT') throw Error('invalid_registry');
    return { schemaVersion: RECEIPT_SCHEMA_VERSION, conversationId, requiredChecks: [], nudgedRunIds: [] };
  }
}

export function registerRequiredCheck(conversationId, entry, opts = {}) {
  if (!conversationId) throw new Error('conversationId required');
  const dir = getReceiptDir(opts.receiptDir);
  const regPath = path.join(dir, convBucketName(conversationId), '_registry.json');
  const reg = readRegistry(regPath, conversationId);
  const norm = {
    taskId: entry.taskId || 'default',
    checker: String(entry.checker || '').toLowerCase(),
    target: canonicalPath(entry.target),
    policyDigest: entry.policyDigest || null,
    registeredAt: new Date().toISOString(),
  };
  reg.requiredChecks = (reg.requiredChecks || []).filter(
    r => !(r.taskId === norm.taskId && r.checker === norm.checker && normalizeKeyPath(r.target) === normalizeKeyPath(norm.target))
  );
  reg.requiredChecks.push(norm);
  writeJsonAtomic(regPath, reg);
  return regPath;
}

export function clearTask(conversationId, taskId, opts = {}) {
  if (!conversationId) return;
  const dir = getReceiptDir(opts.receiptDir);
  const bucketDir = path.join(dir, convBucketName(conversationId));
  const regPath = path.join(bucketDir, '_registry.json');
  if (fs.existsSync(regPath)) {
    const reg = readRegistry(regPath, conversationId);
    reg.requiredChecks = reg.requiredChecks.filter(r => r.taskId !== taskId);
    writeJsonAtomic(regPath, reg);
  }
}

export function markRunNudged(conversationId, runId, opts = {}) {
  if (!conversationId || !runId) return;
  markRunsNudged(conversationId, [runId], opts);
}

export function markRunsNudged(conversationId, runIds, opts = {}) {
  if (!conversationId || !runIds.length) return;
  const dir = getReceiptDir(opts.receiptDir);
  let regPath = path.join(dir, convBucketName(conversationId), '_registry.json');
  let reg;
  try { reg = readRegistry(regPath, conversationId); }
  catch {
    // 登记表损坏时只在旁文件去重，不用空登记表覆盖原任务。
    regPath += '.nudges';
    reg = readRegistry(regPath, conversationId);
  }
  const set = new Set(reg.nudgedRunIds);
  for (const runId of runIds) set.add(runId);
  reg.nudgedRunIds = [...set].slice(-200);
  writeJsonAtomic(regPath, reg);
}

export function loadConversationState(conversationId, opts = {}) {
  if (!conversationId) return { receipts: [], requiredChecks: [], nudgedRunIds: new Set(), corruptFiles: [] };
  const dir = getReceiptDir(opts.receiptDir);
  const bucketDir = path.join(dir, convBucketName(conversationId));
  if (!fs.existsSync(bucketDir)) return { receipts: [], requiredChecks: [], nudgedRunIds: new Set(), corruptFiles: [] };

  const receipts = [];
  const corruptFiles = [];
  let requiredChecks = [];
  let nudgedRunIds = new Set();

  for (const name of fs.readdirSync(bucketDir)) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(bucketDir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || parsed.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
        corruptFiles.push(`${name}: unknown_schema_version`);
        continue;
      }
      if (name === '_registry.json') {
        validateRegistry(parsed, conversationId);
        requiredChecks = parsed.requiredChecks;
        nudgedRunIds = new Set(parsed.nudgedRunIds);
        continue;
      }
      if (parsed.conversationId !== conversationId) {
        corruptFiles.push(`${name}: conversationId_mismatch`);
        continue;
      }
      if ((parsed.status === 'passed' && parsed.exitCode !== 0) || (parsed.status === 'failed' && parsed.exitCode === 0)) {
        corruptFiles.push(`${name}: status_exitCode_conflict`);
        continue;
      }
      receipts.push(parsed);
    } catch {
      corruptFiles.push(`${name}: ${name === '_registry.json' ? 'invalid_registry' : 'json_parse_error'}`);
    }
  }
  if (corruptFiles.some(s => s.startsWith('_registry.json:'))) {
    try {
      const fallback = readRegistry(path.join(bucketDir, '_registry.json.nudges'), conversationId);
      nudgedRunIds = new Set(fallback.nudgedRunIds);
    } catch {}
  }
  receipts.sort((a, b) => Number(a.startedAtMs || 0) - Number(b.startedAtMs || 0));
  return { receipts, requiredChecks, nudgedRunIds, corruptFiles };
}
