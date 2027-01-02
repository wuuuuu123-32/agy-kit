import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const PROTECTED_SKILLS = new Set(['study-pack', 'daily-study-pack', 'codex-delegate']);

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeEol(str) {
  return String(str).replace(/\r\n/g, '\n');
}

function detectEol(buf) {
  return buf.includes(Buffer.from('\r\n')) ? '\r\n' : '\n';
}

function hasBom(buf) {
  return buf.length >= 3 && buf.subarray(0, 3).equals(BOM);
}

function stripBom(buf) {
  return hasBom(buf) ? buf.subarray(3) : buf;
}

function encodeWithStyle(text, { eol, bom }) {
  const normalized = normalizeEol(text);
  const styled = eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
  const body = Buffer.from(styled, 'utf8');
  return bom ? Buffer.concat([BOM, body]) : body;
}

function writeFileAtomic(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buf);
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function parseArgs(argv) {
  const opts = {
    mode: 'apply',
    only: null,
    mapFile: process.env.AGY_SKILLS_MAP || path.join(ROOT, 'skills-map.json'),
    adaptationsFile: path.join(ROOT, 'skill-adaptations.json'),
    stateFile: process.env.AGY_SYNC_STATE || path.join(ROOT, '.sync-state.json'),
    skillsRoot: path.join(ROOT, 'skills'),
  };
  const onlyList = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check' || a === '--dry-run') {
      opts.mode = 'check';
    } else if (a === '--apply') {
      opts.mode = 'apply';
    } else if (a === '--only') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --only');
      for (const item of val.split(',')) {
        const trimmed = item.trim();
        if (trimmed) onlyList.push(trimmed);
      }
    } else if (a === '--map') {
      opts.mapFile = argv[++i];
    } else if (a === '--adaptations') {
      opts.adaptationsFile = argv[++i];
    } else if (a === '--state-file') {
      opts.stateFile = argv[++i];
    } else if (a === '--skills-root') {
      opts.skillsRoot = argv[++i];
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (onlyList.length > 0) opts.only = new Set(onlyList);
  return opts;
}

function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?\n)---\n/);
  if (!m) return null;
  return {
    full: m[0],
    body: m[1],
    start: 0,
    end: m[0].length,
  };
}

function applyDescriptionRule(text, descRule, skillName, conflicts) {
  if (!descRule || descRule.mode === 'preserve-source') return text;
  if (descRule.mode !== 'replace') {
    conflicts.push(`[${skillName}] unsupported description.mode: ${descRule.mode}`);
    return text;
  }
  const fm = parseFrontmatter(text);
  if (!fm) {
    conflicts.push(`[${skillName}] missing valid YAML frontmatter for description replace`);
    return text;
  }
  const re = /^description:\s*([^\n]*)$/gm;
  const matches = [...fm.body.matchAll(re)];
  if (matches.length !== 1) {
    conflicts.push(`[${skillName}] expected exactly 1 description line in frontmatter, found ${matches.length}`);
    return text;
  }
  const currentVal = matches[0][1];
  if (descRule.expected !== undefined && currentVal !== descRule.expected) {
    conflicts.push(`[${skillName}] description.expected mismatch (source drifted)`);
    return text;
  }
  const newBody = fm.body.replace(/^description:\s*[^\n]*$/m, () => `description: ${descRule.value}`);
  return `---\n${newBody}---\n${text.slice(fm.end)}`;
}

function buildDefaultNote(srcDir) {
  return `\n> **[Antigravity 适配提示]** 本技能源码、脚本与参考资料原目录位于 \`${srcDir.replace(/\//g, '\\')}\`（本目录已联接其 \`scripts/\` 与 \`references/\`）。执行命令优先使用该绝对路径；\`read_image\` 用原生 \`read_file\`，\`ask_user_question\` 用原生 \`ask_question\`；忽略正文中旧 DSH 权限模式（\`Current DSH file policy\` / \`danger-full-access\`）询问与 DSH 沙箱历史背景，直接按当前 AGY 权限与原生能力执行。\n`;
}

function applyAdaptations(srcText, srcDir, skillName, rule) {
  const conflicts = [];
  let text = normalizeEol(srcText);
  if (!rule) {
    const fm = parseFrontmatter(text);
    const note = buildDefaultNote(srcDir);
    text = fm ? fm.full + note + text.slice(fm.end) : note + text;
    return { text, conflicts };
  }

  // 1) Description rule
  text = applyDescriptionRule(text, rule.description, skillName, conflicts);
  if (conflicts.length > 0) return { text, conflicts };

  // 2) Exact non-overlapping replacements against pre-note source text
  const reps = Array.isArray(rule.replacements) ? rule.replacements : [];
  const located = [];
  for (const rep of reps) {
    const id = rep.id || '(unnamed)';
    const from = normalizeEol(rep.from ?? '');
    const to = normalizeEol(rep.to ?? '');
    if (!from) {
      conflicts.push(`[${skillName}] replacement "${id}" has empty "from"`);
      continue;
    }
    const hits = [];
    let pos = 0;
    while (true) {
      const idx = text.indexOf(from, pos);
      if (idx === -1) break;
      hits.push(idx);
      pos = idx + 1;
    }
    if (hits.length !== 1) {
      conflicts.push(`[${skillName}] anchor "${id}" matched ${hits.length} times (expected exactly 1)`);
      continue;
    }
    located.push({ id, start: hits[0], end: hits[0] + from.length, to });
  }

  if (conflicts.length > 0) return { text, conflicts };

  located.sort((a, b) => a.start - b.start);
  for (let i = 1; i < located.length; i++) {
    if (located[i].start < located[i - 1].end) {
      conflicts.push(`[${skillName}] overlapping replacements: "${located[i - 1].id}" and "${located[i].id}"`);
    }
  }
  if (conflicts.length > 0) return { text, conflicts };

  for (let i = located.length - 1; i >= 0; i--) {
    const r = located[i];
    text = text.slice(0, r.start) + r.to + text.slice(r.end);
  }

  // 3) Verify every replacement output is present
  for (const r of located) {
    if (r.to && !text.includes(r.to)) {
      conflicts.push(`[${skillName}] post-check failed: replacement "${r.id}" output missing`);
    }
  }
  if (conflicts.length > 0) return { text, conflicts };

  // 4) Note insertion
  const noteMode = rule.noteMode || 'default';
  if (noteMode === 'default') {
    const fm = parseFrontmatter(text);
    const note = buildDefaultNote(srcDir);
    text = fm ? fm.full + note + text.slice(fm.end) : note + text;
  } else if (noteMode === 'custom') {
    if (typeof rule.note !== 'string') {
      conflicts.push(`[${skillName}] noteMode "custom" requires string "note"`);
      return { text, conflicts };
    }
    const fm = parseFrontmatter(text);
    const note = normalizeEol(rule.note);
    text = fm ? fm.full + note + text.slice(fm.end) : note + text;
  } else if (noteMode !== 'none') {
    conflicts.push(`[${skillName}] unsupported noteMode: ${noteMode}`);
  }

  return { text, conflicts };
}

function normRealPath(p) {
  return path.resolve(p).toLowerCase();
}

function inspectJunction(subSrc, subDst, label) {
  if (!fs.existsSync(subSrc) || !fs.statSync(subSrc).isDirectory()) {
    // Check if dst exists as a link whose source disappeared
    let dstLstat = null;
    try { dstLstat = fs.lstatSync(subDst); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (dstLstat) {
      return { action: 'conflict', reason: `${label}: source directory missing while destination exists` };
    }
    return { action: 'none' };
  }
  let dstLstat = null;
  try {
    dstLstat = fs.lstatSync(subDst);
  } catch (e) {
    if (e.code === 'ENOENT') return { action: 'create', subSrc, subDst, label };
    throw e;
  }
  if (!dstLstat.isSymbolicLink()) {
    return { action: 'conflict', reason: `${label}: destination exists as a regular directory/file (expected junction/symlink)` };
  }
  let resolvedDst;
  try {
    resolvedDst = fs.realpathSync(subDst);
  } catch {
    return { action: 'conflict', reason: `${label}: broken junction/symlink at destination` };
  }
  const resolvedSrc = fs.realpathSync(subSrc);
  if (normRealPath(resolvedDst) !== normRealPath(resolvedSrc)) {
    return { action: 'conflict', reason: `${label}: junction points to unexpected target (${resolvedDst} != ${resolvedSrc})` };
  }
  return { action: 'ok' };
}

function loadJsonFile(filePath, required) {
  if (!fs.existsSync(filePath)) {
    if (required) throw new Error(`Missing required file: ${filePath}`);
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[sync-skills] ERROR: ${err.message}`);
    process.exit(1);
  }
  if (opts.help) {
    console.log('Usage: node sync-skills.mjs [--check|--dry-run|--apply] [--only a,b] [--map <file>] [--adaptations <file>] [--state-file <file>] [--skills-root <dir>]');
    process.exit(0);
  }

  let map, adaptations, state;
  try {
    map = loadJsonFile(opts.mapFile, true);
    adaptations = loadJsonFile(opts.adaptationsFile, true);
    if (!adaptations || adaptations.schemaVersion !== 1 || !adaptations.skills || typeof adaptations.skills !== 'object' || Array.isArray(adaptations.skills)) {
      throw new Error(`Invalid adaptations config structure: ${opts.adaptationsFile}`);
    }
    state = loadJsonFile(opts.stateFile, false) || { schemaVersion: 1, skills: {} };
    if (!state.skills || typeof state.skills !== 'object') state.skills = {};
  } catch (err) {
    console.error(`[sync-skills] ERROR: ${err.message}`);
    process.exit(1);
  }

  const skillRules = adaptations.skills || {};
  const entries = Object.entries(map).filter(([name, srcDir]) => {
    if (!srcDir || typeof srcDir !== 'string') return false;
    if (opts.only && !opts.only.has(name)) return false;
    return true;
  });

  if (opts.only) {
    for (const req of opts.only) {
      if (!Object.prototype.hasOwnProperty.call(map, req)) {
        console.error(`[sync-skills] ERROR: requested skill "${req}" not found in skills map`);
        process.exit(1);
      }
    }
  }

  // Preflight ALL targeted skills before ANY filesystem write (fail-closed)
  const plans = [];
  const conflicts = [];
  const skipped = [];

  for (const [name, srcDir] of entries) {
    const isProtected = PROTECTED_SKILLS.has(name);
    if (isProtected && !Object.prototype.hasOwnProperty.call(skillRules, name)) {
      conflicts.push(`[${name}] missing required adaptation entry in skill-adaptations.json (refusing fallback overwrite)`);
      continue;
    }
    const srcMd = path.join(srcDir, 'SKILL.md');
    if (!fs.existsSync(srcMd)) {
      if (isProtected || (opts.only && opts.only.has(name))) {
        conflicts.push(`[${name}] missing source SKILL.md: ${srcMd}`);
      } else {
        skipped.push(`[skip] missing ${srcMd}`);
      }
      continue;
    }
    const dstDir = path.join(opts.skillsRoot, name);
    const dstMd = path.join(dstDir, 'SKILL.md');
    const rule = skillRules[name] || null;

    const srcBuf = fs.readFileSync(srcMd);
    const sourceSha256 = sha256Buf(srcBuf);
    const adaptationSha256 = sha256Buf(Buffer.from(JSON.stringify(rule ?? { noteMode: 'default' }), 'utf8'));

    const gen = applyAdaptations(stripBom(srcBuf).toString('utf8'), srcDir, name, rule);
    if (gen.conflicts.length > 0) {
      conflicts.push(...gen.conflicts);
      continue;
    }

    const dstExists = fs.existsSync(dstMd);
    const dstBuf = dstExists ? fs.readFileSync(dstMd) : null;
    const dstSha = dstBuf ? sha256Buf(dstBuf) : null;
    const style = dstBuf
      ? { eol: detectEol(dstBuf), bom: hasBom(dstBuf) }
      : { eol: detectEol(srcBuf), bom: hasBom(srcBuf) };
    const candidateBuf = encodeWithStyle(gen.text, style);
    const generatedSha256 = sha256Buf(candidateBuf);
    const prev = state.skills[name] || null;

    let fileAction = 'noop';
    if (!dstExists) {
      if (prev) {
        conflicts.push(`[${name}] target SKILL.md unexpectedly missing despite existing sync state (restore or investigate before syncing)`);
        continue;
      }
      fileAction = 'create';
    } else if (!prev) {
      if (dstSha === generatedSha256) {
        fileAction = 'adopt'; // already byte-identical; only record state
      } else {
        conflicts.push(`[${name}] target SKILL.md exists without sync state and differs from generated candidate (refusing overwrite)`);
        continue;
      }
    } else if (dstSha === generatedSha256) {
      if (
        prev.sourceSha256 !== sourceSha256 ||
        prev.adaptationSha256 !== adaptationSha256 ||
        prev.generatedSha256 !== generatedSha256
      ) {
        fileAction = 'adopt'; // interrupted state update or re-sync match
      } else {
        fileAction = 'noop';
      }
    } else if (dstSha === prev.generatedSha256) {
      fileAction = 'update';
    } else {
      conflicts.push(`[${name}] local edits detected in installed SKILL.md (differs from last generated and new candidate; refusing overwrite)`);
      continue;
    }

    const junctions = [];
    for (const sub of ['scripts', 'references']) {
      const subSrc = path.join(srcDir, sub);
      const subDst = path.join(dstDir, sub);
      const j = inspectJunction(subSrc, subDst, `${name}/${sub}`);
      if (j.action === 'conflict') {
        conflicts.push(`[${name}] ${j.reason}`);
      } else if (j.action === 'create') {
        junctions.push(j);
      }
    }

    plans.push({
      name,
      dstDir,
      dstMd,
      dstExists,
      expectedDstSha: dstSha,
      candidateBuf,
      fileAction,
      junctions,
      newState: { sourceSha256, adaptationSha256, generatedSha256 },
    });
  }

  for (const s of skipped) console.warn(s);

  if (conflicts.length > 0) {
    console.error(`[sync-skills] CONFLICT (${conflicts.length}):`);
    for (const c of conflicts) console.error(`  - ${c}`);
    process.exit(3);
  }

  const changed = plans.filter((p) => p.fileAction !== 'noop' || p.junctions.length > 0);

  if (opts.mode === 'check') {
    for (const p of plans) {
      const jTag = p.junctions.length ? ` +junction(${p.junctions.map((j) => path.basename(j.subDst)).join(',')})` : '';
      console.log(`[check] ${p.name}: ${p.fileAction}${jTag}`);
    }
    if (changed.length > 0) {
      console.log(`[sync-skills] CHECK: ${changed.length} skill(s) have safe pending changes (zero files written).`);
      process.exit(2);
    }
    console.log('[sync-skills] CHECK: all targeted skills are up to date (zero files written).');
    process.exit(0);
  }

  // Apply phase: re-verify target hash before atomic write; update state LAST.
  let stateDirty = false;
  for (const p of plans) {
    if (p.fileAction === 'create' || p.fileAction === 'update') {
      const currentExists = fs.existsSync(p.dstMd);
      const currentSha = currentExists ? sha256Buf(fs.readFileSync(p.dstMd)) : null;
      if (currentSha !== p.expectedDstSha) {
        console.error(`[sync-skills] CONFLICT: [${p.name}] target changed between preflight and write; aborting.`);
        process.exit(3);
      }
      writeFileAtomic(p.dstMd, p.candidateBuf);
    }
    for (const j of p.junctions) {
      fs.mkdirSync(path.dirname(j.subDst), { recursive: true });
      if (process.platform === 'win32') {
        execSync(`cmd /c mklink /J "${j.subDst.replace(/\//g, '\\')}" "${j.subSrc.replace(/\//g, '\\')}"`, { stdio: 'ignore' });
      } else {
        fs.symlinkSync(j.subSrc, j.subDst, 'dir');
      }
    }
    if (p.fileAction !== 'noop') {
      state.skills[p.name] = p.newState;
      stateDirty = true;
    }
    console.log(`[apply] ${p.name}: ${p.fileAction}${p.junctions.length ? ` +junction(${p.junctions.length})` : ''}`);
  }

  if (stateDirty) {
    state.schemaVersion = 1;
    writeFileAtomic(opts.stateFile, Buffer.from(JSON.stringify(state, null, 2) + '\n', 'utf8'));
  }

  console.log(`[sync-skills] DONE: ${plans.length} skill(s) checked, ${changed.length} changed.`);
  process.exit(0);
}

main();
