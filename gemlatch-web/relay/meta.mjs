// 桌面接力只读元数据读取与安全检查（单目录自包含，零写入副作用）
import fs from 'node:fs';
import path from 'node:path';

export function readRelayJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isValidRelayJobId(jobId) {
  return typeof jobId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(jobId) && !jobId.includes('..');
}

export function resolveJobMetaPath(jobsDir, jobId) {
  if (!jobsDir || !isValidRelayJobId(jobId)) return null;
  const full = path.resolve(jobsDir, `${jobId}.json`);
  const rel = path.relative(path.resolve(jobsDir), full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

export function buildReadOnlyUnitSummary(meta) {
  const units = Array.isArray(meta?.units) ? meta.units : [];
  const counts = {
    total: units.length,
    received: 0,
    formatOk: 0,
    promoted: 0,
    retrieved: 0,
    failed: 0,
    awaitingUser: 0,
  };
  for (const u of units) {
    if (!u || typeof u !== 'object') continue;
    const st = String(u.status || '');
    if (st === 'awaiting_user') counts.awaitingUser += 1;
    else if (st === 'failed' || st === 'error') counts.failed += 1;
    else if (['received', 'verified', 'promoted', 'retrieved'].includes(st)) counts.received += 1;
    if (u.format_ok === true || ['verified', 'promoted', 'retrieved'].includes(st)) counts.formatOk += 1;
    if (u.promoted === true || ['promoted', 'retrieved'].includes(st)) counts.promoted += 1;
    if (u.retrieved === true || st === 'retrieved') counts.retrieved += 1;
  }
  return counts;
}
