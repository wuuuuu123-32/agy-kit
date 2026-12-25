// 进程加载时冻结的不可变构建号（绝不临时重读磁盘冒充当前运行进程）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_VERSION } from './constants.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

function collectManagedFiles(dir, base, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'notes' || ent.name === '.state' || ent.name === '.data' || ent.name === '.runtime') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectManagedFiles(full, base, out);
    } else if (ent.isFile() && /\.(?:mjs|js|json|md)$/i.test(ent.name) && ent.name !== 'mcp_config.json' && ent.name !== 'config.json') {
      const rel = path.relative(base, full).replace(/\\/g, '/');
      out.push({ rel, full });
    }
  }
  return out;
}

function computeInitialBuildId() {
  const hash = crypto.createHash('sha256');
  hash.update(`bridge:${BRIDGE_VERSION}\n`);
  const files = collectManagedFiles(PLUGIN_ROOT, PLUGIN_ROOT).sort((a, b) => a.rel.localeCompare(b.rel));
  for (const f of files) {
    try {
      const fileHash = crypto.createHash('sha256').update(fs.readFileSync(f.full)).digest('hex');
      hash.update(`${f.rel}:${fileHash}\n`);
    } catch {}
  }
  return `bridge-${BRIDGE_VERSION}-${hash.digest('hex').slice(0, 12)}`;
}

const FROZEN_BUILD_ID = computeInitialBuildId();
const FROZEN_LOADED_AT = new Date().toISOString();
const lazyModules = new Set();

export function markLazyModuleLoaded(moduleName) {
  if (moduleName && typeof moduleName === 'string') {
    lazyModules.add(moduleName.trim());
  }
}

export function getProcessBuildInfo() {
  return Object.freeze({
    buildId: process.env.AGY_BRIDGE_BUILD_ID_OVERRIDE || FROZEN_BUILD_ID,
    capabilityVersion: BRIDGE_VERSION,
    loadedAt: FROZEN_LOADED_AT,
    lazyModulesLoaded: [...lazyModules].sort(),
  });
}
