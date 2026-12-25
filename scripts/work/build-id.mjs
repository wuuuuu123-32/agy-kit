// 受管组件确定性 buildId 计算与模板感知安装漂移对比（不含任何个人路径或隐私）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toLowerCase();
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').toLowerCase();
}

function collectFiles(dir, base, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['notes', '.state', '.data', '.runtime', 'node_modules'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectFiles(full, base, out);
    } else if (ent.isFile() && /\.(?:mjs|cjs|js|ps1|json|md)$/i.test(ent.name)) {
      if (['config.json', 'skills-map.json'].includes(ent.name) || ent.name.includes('.bak')) continue;
      out.push({ rel: path.relative(base, full).replace(/\\/g, '/'), full });
    }
  }
  return out;
}

export function computeComponentBuildId(componentDir, { label = 'component', version = '1.0.0' } = {}) {
  if (!componentDir || !fs.existsSync(componentDir)) return null;
  const files = collectFiles(componentDir, componentDir)
    .filter((f) => path.basename(f.rel) !== 'mcp_config.json')
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const h = crypto.createHash('sha256');
  h.update(`${label}:${version}\n`);
  for (const f of files) {
    try {
      h.update(`${f.rel}:${sha256File(f.full)}\n`);
    } catch {}
  }
  return `${label}-${version}-${h.digest('hex').slice(0, 12)}`;
}

/**
 * 内存计算 __PLUGIN_ROOT__ 模板替换后的预期内容并对比，区分：
 * - templateMatch（合法模板替换，不记漂移）
 * - customPreserved（用户自定义配置文件，保留且不记漂移）
 * - managedDrift（受管代码文件与预期不一致）
 */
export function compareManagedWithTemplate({
  repoRoot = '',
  targetRoot = '',
  manifest = null,
  templateFiles = [],
  customConfigFiles = [],
} = {}) {
  const matched = [];
  const templateMatched = [];
  const customPreserved = [];
  const managedDrift = [];

  for (const item of templateFiles) {
    const srcText = item.srcText !== undefined
      ? String(item.srcText)
      : (repoRoot && item.srcRel ? fs.readFileSync(path.join(repoRoot, item.srcRel), 'utf8') : '');
    const pluginRootNorm = String(item.pluginRoot || '').replace(/\\/g, '/');
    const expectedText = srcText.replace(/__PLUGIN_ROOT__/g, pluginRootNorm);
    const dstText = item.dstText !== undefined
      ? String(item.dstText)
      : (targetRoot && item.dstRel && fs.existsSync(path.join(targetRoot, item.dstRel))
          ? fs.readFileSync(path.join(targetRoot, item.dstRel), 'utf8')
          : null);
    if (dstText === null) {
      managedDrift.push({ file: item.dstRel || item.srcRel, reason: 'missing' });
    } else if (sha256Text(dstText) === sha256Text(expectedText)) {
      templateMatched.push(item.dstRel || item.srcRel);
    } else {
      // mcp_config.json 等保留配置被用户改过 -> 标记为用户定制而非受管漂移
      if (item.userCustomizable !== false) {
        customPreserved.push(item.dstRel || item.srcRel);
      } else {
        managedDrift.push({ file: item.dstRel || item.srcRel, reason: 'template_mismatch' });
      }
    }
  }

  for (const c of customConfigFiles) {
    if (typeof c === 'string') {
      if (!targetRoot || fs.existsSync(path.join(targetRoot, c))) customPreserved.push(c);
    } else if (c && c.rel) {
      customPreserved.push(c.rel);
    }
  }

  if (manifest && manifest.files && typeof manifest.files === 'object' && targetRoot) {
    for (const [relKey, deployedHash] of Object.entries(manifest.files)) {
      if (/mcp_config\.json$|config\.json$|skills-map\.json$/i.test(relKey)) {
        customPreserved.push(relKey);
        continue;
      }
      const dst = path.join(targetRoot, relKey);
      if (!fs.existsSync(dst)) {
        managedDrift.push({ file: relKey, reason: 'missing' });
        continue;
      }
      const curHash = sha256File(dst);
      if (deployedHash && curHash !== String(deployedHash).toLowerCase()) {
        managedDrift.push({ file: relKey, reason: 'modified_since_install' });
      } else {
        matched.push(relKey);
      }
    }
  }

  return {
    matchedCount: matched.length,
    templateMatch: templateMatched.length,
    templateMatched,
    customPreserved: [...new Set(customPreserved)],
    managedDrift,
    managedDriftCount: managedDrift.length,
    writes: 0,
  };
}
