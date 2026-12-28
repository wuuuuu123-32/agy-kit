// 只读取授权根下的普通文件。缺少当次观测时绝不拿上次摘要自证。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function workspaceKeyFor(root) {
  let real = path.resolve(root);
  try { real = fs.realpathSync(real); } catch {}
  return createHash('sha256').update('ws:' + real.toLowerCase()).digest('hex').slice(0, 16);
}

export function scopedKey(input) {
  if (input.workspace) {
    const key = workspaceKeyFor(input.workspace);
    if (input.workspaceKey && input.workspaceKey !== key) return null;
    return key;
  }
  return input.workspaceKey || workspaceKeyFor(process.cwd());
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export function observeFile(root, ref, { json = false } = {}) {
  const unknown = { status: 'unknown' };
  if (!root || typeof ref !== 'string' || !ref || path.isAbsolute(ref) || ref.includes(':')) return unknown;
  let fd;
  try {
    const base = fs.realpathSync(root);
    const file = path.resolve(base, ref);
    if (!inside(base, file)) return unknown;
    let real;
    try { real = fs.realpathSync(file); }
    catch (err) { return err.code === 'ENOENT' ? { status: 'missing' } : unknown; }
    if (!inside(base, real) || !fs.statSync(real).isFile()) return unknown;
    fd = fs.openSync(real, 'r');
    const before = fs.fstatSync(fd);
    if (!before.isFile() || (json && before.size > 65536)) return unknown;
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    while (total < before.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, before.size - total), null);
      if (!n) return unknown;
      hash.update(buf.subarray(0, n));
      total += n;
    }
    const after = fs.statSync(real);
    if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(k => before[k] !== after[k])) return unknown;
    const result = { status: 'observed', digest: hash.digest('hex') };
    if (json) {
      const bytes = Buffer.alloc(total);
      if (fs.readSync(fd, bytes, 0, total, 0) !== total ||
          createHash('sha256').update(bytes).digest('hex') !== result.digest) return unknown;
      result.record = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    }
    return result;
  } catch { return unknown; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function compareEvidence(items, root, digests, observer = null) {
  const result = { reuse: [], missing: [], recheck: [], unknown: [] };
  const readFn = typeof observer === 'function' ? observer : (r, ref) => observeFile(r, ref);
  for (const { ref, digest } of items) {
    const value = digests && Object.hasOwn(digests, ref) ? digests[ref] : undefined;
    const observed = value === undefined ? readFn(root, ref)
      : value === null ? { status: 'missing' }
      : typeof value === 'string' && value ? { status: 'observed', digest: value }
      : { status: 'unknown' };
    const key = observed.status === 'observed'
      ? (digest === observed.digest ? 'reuse' : 'recheck') : observed.status;
    result[key].push(ref);
  }
  return result;
}

export function createRequestObserver(root) {
  const cache = new Map();
  const stats = { requests: 0, reads: 0, hits: 0, missing: 0, unknown: 0 };
  let base = null;
  try { base = root ? fs.realpathSync(root) : null; } catch { base = null; }
  const fn = (_unusedRoot, ref) => {
    stats.requests += 1;
    if (!base || typeof ref !== 'string' || !ref || path.isAbsolute(ref) || ref.includes(':')) {
      stats.unknown += 1;
      return { status: 'unknown' };
    }
    try {
      const file = path.resolve(base, ref);
      if (!inside(base, file)) { stats.unknown += 1; return { status: 'unknown' }; }
      let real;
      try { real = fs.realpathSync(file); }
      catch (err) {
        if (err.code === 'ENOENT') { stats.missing += 1; return { status: 'missing' }; }
        stats.unknown += 1;
        return { status: 'unknown' };
      }
      if (!inside(base, real)) { stats.unknown += 1; return { status: 'unknown' }; }
      const st = fs.statSync(real);
      if (!st.isFile()) { stats.unknown += 1; return { status: 'unknown' }; }
      const identity = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      const prior = cache.get(real);
      if (prior && prior.identity === identity) {
        stats.hits += 1;
        return prior.result;
      }
      cache.delete(real);
      stats.reads += 1;
      const observed = observeFile(base, ref);
      if (observed?.status === 'observed') {
        cache.set(real, { identity, result: observed });
      } else if (observed?.status === 'missing') {
        stats.missing += 1;
      } else {
        stats.unknown += 1;
      }
      return observed;
    } catch {
      stats.unknown += 1;
      return { status: 'unknown' };
    }
  };
  fn.stats = stats;
  return fn;
}

// 核对本地测试回执与本次目标文件。只核对关联和内容，不执行回执中的任何命令。
export function checkReceipt(e, criterion, design, input) {
  if (!e || e.verified === false || !design || !input.workspace ||
      !['test_receipt', 'ledger'].includes(e.kind) || !input.reviewCycleId) return false;
  if (criterion.workspaceKey && workspaceKeyFor(input.workspace) !== criterion.workspaceKey) return false;
  const { record, digest } = observeFile(input.workspace, e.ref, { json: true });
  if (!record || digest !== e.digest || record.schema !== 'agy.check.v1' ||
      record.kind !== e.kind || record.id !== e.id || record.criterionId !== criterion.id ||
      record.designRef !== design.designRef || record.reviewCycleId !== input.reviewCycleId ||
      record.criteriaVersion !== design.criteriaVersion || record.outcome !== 'pass' ||
      (record.kind === 'test_receipt' && record.exitCode !== 0)) return false;
  const time = Date.parse(record.observedAt);
  if (!Number.isFinite(time) || time < design.createdAt || time > Date.now()) return false;
  const target = criterion.targetRef;
  if (!target || record.targetRef !== target || !record.targetDigest) return false;
  const live = observeFile(input.workspace, target);
  return live.status === 'observed' && live.digest === record.targetDigest;
}

// 供本地测试程序显式调用。仅接受进程内函数，不接受 CLI 提供的命令或脚本。
// 回执由调用端选择安全的相对位置保存，避免将正文、日志和绝对路径写入账本。
export async function runRecordedCheck({ workspace, targetRef, designRef, criterionId,
  criteriaVersion = 'v1', reviewCycleId, id }, run) {
  if (typeof run !== 'function' || ![workspace, targetRef, designRef, criterionId, criteriaVersion, reviewCycleId, id]
      .every(v => typeof v === 'string' && v.trim())) throw new TypeError('缺少测试入口或回执关联字段');
  const before = observeFile(workspace, targetRef);
  if (before.status !== 'observed') throw new Error('无法核实待测文件');
  const exitCode = await run();
  if (!Number.isInteger(exitCode)) throw new TypeError('检查程序必须返回整数退出码');
  if (observeFile(workspace, targetRef).digest !== before.digest) throw new Error('测试期间目标文件已变化');
  const record = { schema: 'agy.check.v1', kind: 'test_receipt', id, designRef, criterionId,
    criteriaVersion, reviewCycleId, targetRef, targetDigest: before.digest,
    outcome: exitCode === 0 ? 'pass' : 'fail', exitCode, observedAt: new Date().toISOString() };
  const text = JSON.stringify(record);
  return { text, outcome: record.outcome, evidence: {
    kind: record.kind, id, digest: createHash('sha256').update(text).digest('hex'),
  } };
}
