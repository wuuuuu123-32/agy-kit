// 严格 CLI 参数解析与校验（无副作用、零外部依赖）
import fs from 'node:fs';

export function parseStrictCliArgs(argv, { boolFlags = new Set(), valueFlags = new Set(), allowUnknown = false } = {}) {
  const positional = [];
  const flags = Object.create(null);
  const seenFlags = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      for (let j = i + 1; j < argv.length; j += 1) positional.push(argv[j]);
      break;
    }
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (!key) {
      return { ok: false, error: '存在空的 -- 参数名' };
    }
    if (!allowUnknown && !boolFlags.has(key) && !valueFlags.has(key)) {
      return { ok: false, error: `不支持的参数: --${key}` };
    }
    let val;
    if (eq >= 0) {
      val = a.slice(eq + 1);
    } else if (boolFlags.has(key)) {
      const next = argv[i + 1];
      if (key === 'short' || key === 'stdin') {
        if (next === 'true' || next === 'false') {
          val = next;
          i += 1;
        } else {
          val = true;
        }
      } else if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i += 1;
      } else {
        val = true;
      }
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i += 1;
      } else {
        val = '';
      }
    }

    if (seenFlags.has(key)) {
      return { ok: false, error: `重复或冲突的参数: --${key}` };
    }
    seenFlags.add(key);

    if (boolFlags.has(key)) {
      if (![true, 'true', 'false'].includes(val)) {
        return { ok: false, error: `--${key} 仅接受 true 或 false` };
      }
      flags[key] = val !== 'false';
    } else if (valueFlags.has(key)) {
      if (typeof val !== 'string' || !val.trim()) {
        return { ok: false, error: `--${key} 缺少值` };
      }
      flags[key] = val;
    } else {
      flags[key] = val;
    }
  }
  return { ok: true, positional, flags };
}

export function readStdinJsonSync(explicitStdin) {
  if (!explicitStdin) return {};
  const raw = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('无效的标准输入 JSON');
  }
  return value;
}

export function mergeNoConflict(stdinPayload, cliFlags, ignoreKeys = new Set(['stdin', 'db', 'config'])) {
  const out = { ...stdinPayload };
  for (const [k, v] of Object.entries(cliFlags)) {
    if (ignoreKeys.has(k)) continue;
    if (Object.hasOwn(stdinPayload, k) && JSON.stringify(stdinPayload[k]) !== JSON.stringify(v)) {
      return { ok: false, error: `命令行参数 --${k} 与 --stdin JSON 字段冲突` };
    }
    out[k] = v;
  }
  return { ok: true, payload: out };
}
