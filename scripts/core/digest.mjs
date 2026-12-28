// 纯函数通用工具：身份摘要、安全转义与标识符校验（零副作用、零外部依赖）
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function canonicalJson(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v,
  );
}

export function digest(value) {
  return sha256Hex(canonicalJson(value));
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function truncateUnicode(text, maxChars = 48) {
  const chars = Array.from(String(text ?? '').replace(/[\x00-\x1f]/g, ' '));
  return chars.length <= maxChars ? chars.join('') : chars.slice(0, maxChars).join('');
}

export function isSafeTaskId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id);
}

export function requireCode(ok, code = 'INVALID_INPUT', detail = null) {
  if (!ok) {
    const err = new Error(detail ? `${code}: ${detail}` : code);
    err.code = code;
    err.reason = code;
    throw err;
  }
}

let cachedVersion = null;
export function readKitVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const file = fileURLToPath(new URL('./version.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    cachedVersion = {
      version: String(parsed.version || 'v2.0.0'),
      semver: String(parsed.semver || '2.0.0'),
      schemaVersion: Number(parsed.schemaVersion) || 1,
      manifestSchemaVersion: Number(parsed.manifestSchemaVersion) || 3,
    };
  } catch {
    cachedVersion = {
      version: 'v2.0.0',
      semver: '2.0.0',
      schemaVersion: 1,
      manifestSchemaVersion: 3,
    };
  }
  return cachedVersion;
}
