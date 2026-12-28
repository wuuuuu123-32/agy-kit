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
  const file = fileURLToPath(new URL('./version.json', import.meta.url));
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    const e = new Error(`无法读取版本单源 scripts/core/version.json: ${err?.message || err}`);
    e.code = 'VERSION_SOURCE_INVALID';
    throw e;
  }
  const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
  const semver = typeof parsed?.semver === 'string' ? parsed.semver.trim() : '';
  const schemaVersion = Number(parsed?.schemaVersion);
  const manifestSchemaVersion = Number(parsed?.manifestSchemaVersion);
  if (!/^v\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version) || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(semver) ||
      !Number.isSafeInteger(schemaVersion) || schemaVersion < 1 ||
      !Number.isSafeInteger(manifestSchemaVersion) || manifestSchemaVersion < 1) {
    const e = new Error('scripts/core/version.json 字段缺失或格式无效');
    e.code = 'VERSION_SOURCE_INVALID';
    throw e;
  }
  cachedVersion = { version, semver, schemaVersion, manifestSchemaVersion };
  return cachedVersion;
}
