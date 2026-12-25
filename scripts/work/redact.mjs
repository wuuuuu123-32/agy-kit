// 统一脱敏、模块开关与响应信封工具（零外部依赖）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_PATH = () => {
  if (process.env.AGY_WORK_CONFIG && process.env.AGY_WORK_CONFIG.trim()) {
    return path.resolve(process.env.AGY_WORK_CONFIG.trim());
  }
  const base = process.env.AGY_WORK_HOME
    || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy-kit', 'work');
  return path.join(base, 'config.json');
};

export function envelope({
  ok = true,
  code = ok ? 'OK' : 'ERROR',
  data = null,
  evidenceLevel = 'local',
  warnings = [],
} = {}) {
  return {
    ok: Boolean(ok),
    code: String(code || (ok ? 'OK' : 'ERROR')),
    data: data ?? null,
    evidenceLevel: String(evidenceLevel || 'unknown'),
    warnings: Array.isArray(warnings) ? warnings : [],
  };
}

export function isModuleEnabled(moduleName, env = process.env, configPath = '') {
  const name = String(moduleName || '').trim().toLowerCase();
  if (!name) return true;
  const rawEnv = String(env?.AGY_WORK_DISABLE || '').trim();
  if (rawEnv) {
    const list = rawEnv.split(/[,\s;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.includes('all') || list.includes(name)) return false;
  }
  const cfgPath = configPath || DEFAULT_CONFIG_PATH();
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      const disabled = Array.isArray(parsed?.disabled_modules)
        ? parsed.disabled_modules.map((s) => String(s).trim().toLowerCase())
        : [];
      if (disabled.includes('all') || disabled.includes(name)) return false;
    }
  } catch {}
  return true;
}

const SECRET_PATTERNS = [
  /TEST_SECRET_[A-Za-z0-9_-]+/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /([?&](?:token|key|secret|password|apikey|api_key|sig|signature)=)[^&\s"'`]+/gi,
  /(\b(?:token|secret|password|api_key|apikey|authorization|ngrokUrl)\s*[:=]\s*["']?)[^\s"',;}\]]+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

// Windows 盘符路径、UNC 路径与常见 POSIX 绝对路径（排除纯 URL scheme://）
const WIN_ABS_PATH_RE = /\b[A-Za-z]:\\(?:[^\s"'<>|:*?]+\\)*[^\s"'<>|:*?]*/g;
const WIN_FWD_PATH_RE = /\b[A-Za-z]:\/(?:[^\s"'<>|:*?]+\/)*[^\s"'<>|:*?]*/g;
const UNC_PATH_RE = /\\\\[^\s\\"'<>|]+\\[^\s"'<>|]+/g;
const POSIX_HOME_PATH_RE = /\/(?:Users|home|root|var|tmp|opt|mnt)\/[^\s"'<>|]+/g;

// 原始设备号、序列号、UUID、MAC 地址占位符
const RAW_DEVICE_ID_PATTERNS = [
  /\b(?:DEV|SN|SERIAL|DEVICE|DISK)[_-]?(?:ID)?[_:-]?[A-Z0-9]{4,}\b/gi,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g,
  /\bACPI\\[A-Za-z0-9_\\&-]+/g,
  /\bPCI\\VEN_[0-9A-Fa-f]{4}&DEV_[0-9A-Fa-f]{4}[^\s"'<>|]*/g,
  /\bUSB\\VID_[0-9A-Fa-f]{4}&PID_[0-9A-Fa-f]{4}[^\s"'<>|]*/g,
];

export function redactText(input) {
  if (input === null || input === undefined) return input;
  let s = String(input);
  s = s.replace(SECRET_PATTERNS[0], '[REDACTED_SECRET]');
  s = s.replace(SECRET_PATTERNS[1], '[REDACTED_KEY]');
  s = s.replace(SECRET_PATTERNS[2], 'Bearer [REDACTED_TOKEN]');
  s = s.replace(SECRET_PATTERNS[3], '$1[REDACTED]');
  s = s.replace(SECRET_PATTERNS[4], '$1[REDACTED]');
  s = s.replace(SECRET_PATTERNS[5], '[REDACTED_EMAIL]');
  s = s.replace(UNC_PATH_RE, '[REDACTED_PATH]');
  s = s.replace(WIN_ABS_PATH_RE, '[REDACTED_PATH]');
  s = s.replace(WIN_FWD_PATH_RE, '[REDACTED_PATH]');
  s = s.replace(POSIX_HOME_PATH_RE, '[REDACTED_PATH]');
  for (const re of RAW_DEVICE_ID_PATTERNS) {
    s = s.replace(re, '[REDACTED_DEVICE_ID]');
  }
  return s;
}

export function redactObject(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactObject(item, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^(?:secret|token|password|api_?key|rawDeviceId|deviceSerial)$/i.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactObject(v, seen);
    }
  }
  return out;
}

export function countRedactionLeaks(text) {
  const s = String(text ?? '');
  const secretMatches = (s.match(/TEST_SECRET_[A-Za-z0-9_-]+|\bsk-[A-Za-z0-9_-]{12,}\b|\bBearer\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/gi) || []).length;
  const absolutePaths = (s.match(/\b[A-Za-z]:[\\/][^\s"'<>|]+|\/(?:Users|home|root)\/[^\s"'<>|]+/g) || []).length;
  const rawDeviceIds = (s.match(/\b(?:SN|SERIAL|DEV|DEVICE)[_-]?(?:ID)?[_:-][A-Z0-9]{4,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/gi) || []).length;
  return { secretMatches, absolutePaths, rawDeviceIds };
}
