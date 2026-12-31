#!/usr/bin/env node
// 智能大文件流式读取工具（零外部依赖）：outline / symbol / search / range / diff + --if-unchanged。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { DEFAULT_BUDGET, MIN_BUDGET, MAX_BUDGET, batchPathError, parseBriefArgs, readBatchInput, runBatch } from './core/read-batch.mjs';
const MAX_SYMBOL_LINES = 200;

const SENSITIVE_NAME_RE = /^(\.env(\..+)?|id_rsa.*|.*\.pem|.*\.key|.*secret.*|.*credential.*)$/i;
const SENSITIVE_REL_RE = /(^|[\\/])(gemlatch-web|mailbox-notify)[\\/]config\.json$/i;

function clampBudget(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BUDGET;
  return Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, Math.floor(n)));
}

function isInsideWorkspace(realWs, realTarget) {
  const rel = path.relative(realWs, realTarget);
  if (!rel) return { inside: true, rel: '.' };
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { inside: false, rel };
  return { inside: true, rel };
}

function isSensitive(relPath, baseName) {
  return SENSITIVE_NAME_RE.test(baseName) || SENSITIVE_REL_RE.test(relPath);
}

function isBinaryFile(realPath) {
  let fd;
  try {
    fd = fs.openSync(realPath, 'r');
    const buf = Buffer.allocUnsafe(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

async function computeFileDigest(realPath) {
  const hash = createHash('sha256');
  let lines = 0;
  let lastByte = -1;
  await new Promise((resolve, reject) => {
    const s = fs.createReadStream(realPath);
    s.on('data', (chunk) => {
      hash.update(chunk);
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 10) lines++;
      }
      if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
    });
    s.on('end', resolve);
    s.on('error', reject);
  });
  if (lastByte !== -1 && lastByte !== 10) lines++;
  return { sha256: hash.digest('hex'), lines };
}

function stateFileFor(stateDir, realPath, mode, selector) {
  const key = createHash('sha256').update(`${realPath}|${mode}|${selector}`).digest('hex').slice(0, 16);
  return path.join(stateDir, `${key}.json`);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectLang(ext) {
  const e = ext.toLowerCase();
  if (['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'].includes(e)) return 'js';
  if (['.ps1', '.psm1', '.psd1'].includes(e)) return 'ps1';
  if (e === '.py') return 'py';
  if (['.md', '.markdown'].includes(e)) return 'md';
  if (e === '.json') return 'json';
  return 'text';
}

function matchOutlineLine(line, lang) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (lang === 'js') {
    if (/^(export\s+(default\s+)?)?(async\s+)?function\s*\*?\s+[A-Za-z_$][\w$]*/.test(line) ||
        /^(export\s+(default\s+)?)?(abstract\s+)?class\s+[A-Za-z_$][\w$]*/.test(line) ||
        /^(export\s+)?(const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(async\s+)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(line) ||
        /^(export\s+)?(interface|type)\s+[A-Za-z_$][\w$]*/.test(line)) {
      return trimmed.slice(0, 140);
    }
    return null;
  }
  if (lang === 'ps1') {
    if (/^\s*(function|filter|workflow|class)\s+[A-Za-z_][\w-]*/i.test(line) || /^\s*param\s*\(/i.test(line)) {
      return trimmed.slice(0, 140);
    }
    return null;
  }
  if (lang === 'py') {
    if (/^\s*(async\s+)?def\s+[A-Za-z_]\w*\s*\(/.test(line) || /^\s*class\s+[A-Za-z_]\w*/.test(line)) {
      return trimmed.slice(0, 140);
    }
    return null;
  }
  if (lang === 'md') {
    if (/^#{1,4}\s+\S/.test(line)) return trimmed.slice(0, 140);
    return null;
  }
  if (lang === 'json') {
    if (/^  "[^"]+"\s*:/.test(line)) return trimmed.slice(0, 100);
    return null;
  }
  return null;
}

function matchSymbolDef(line, lang, symbolName) {
  const esc = escapeRegExp(symbolName);
  if (lang === 'js') {
    return new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function\\s*\\*?\\s+${esc}\\b|class\\s+${esc}\\b|(?:const|let|var)\\s+${esc}\\s*=|(?:interface|type)\\s+${esc}\\b)`).test(line)
      || new RegExp(`^\\s*(?:async\\s+)?${esc}\\s*\\([^)]*\\)\\s*\\{`).test(line);
  }
  if (lang === 'ps1') {
    return new RegExp(`^\\s*(?:function|filter|class)\\s+${esc}\\b`, 'i').test(line);
  }
  if (lang === 'py') {
    return new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${esc}\\b`).test(line);
  }
  if (lang === 'md') {
    return new RegExp(`^#{1,6}\\s+.*${esc}`).test(line);
  }
  return new RegExp(`\\b${esc}\\b`).test(line);
}

function updateBraceDelta(line) {
  let delta = 0;
  let inStr = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') delta++;
    else if (ch === '}') delta--;
  }
  return delta;
}

function rangeHint(start, end) {
  return `可用 --mode range --range ${start}:${end} 续读`;
}

async function readOutline(realPath, lang, budget, batch) {
  const items = [];
  let totalLines = 0;
  let usedChars = 0;
  let truncated = false;
  let nextLine = null;
  const rl = createInterface({ input: fs.createReadStream(realPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    totalLines++;
    const hit = matchOutlineLine(line, lang);
    if (!hit) continue;
    const entry = `${totalLines}: ${hit}`;
    if (!truncated && usedChars + entry.length + 1 <= budget) {
      items.push(entry);
      usedChars += entry.length + 1;
    } else if (!truncated) {
      truncated = true;
      nextLine = totalLines;
    }
  }
  if (!items.length) {
    const preview = await readRange(realPath, 1, 60, budget, batch);
    return {
      mode: 'outline',
      lang,
      total_lines: totalLines,
      items: 0,
      truncated: preview.truncated || (batch && totalLines>60),
      ...(batch ? {text:preview.text, next:preview.next ?? (totalLines>60 ? {mode:'range',range:`61:${totalLines}`} : undefined), degraded:true}
        : {text: `[outline 未匹配结构声明，返回前 ${preview.end_line} 行 / 共 ${totalLines} 行]\n${preview.text}`}),
    };
  }
  let text = items.join('\n');
  if (batch && truncated) return {mode:'outline',text,truncated,next:{mode:'range',range:`${nextLine}:${totalLines}`}};
  if (truncated) {
    text += `\n... [已按预算 ${budget} 截断，${rangeHint(nextLine, totalLines)}]`;
  }
  return { mode: 'outline', lang, total_lines: totalLines, items: items.length, truncated, text };
}

async function readRange(realPath, startLine, endLine, budget, batch) {
  const start = Math.max(1, Number(startLine) || 1);
  const reqEnd = endLine ? Math.max(start, Number(endLine)) : Infinity;
  const out = [];
  let lineNo = 0;
  let used = 0;
  let truncated = false;
  let lastShown = start - 1;
  let partialLine = false;
  const stream = fs.createReadStream(realPath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    lineNo++;
    if (lineNo < start) continue;
    if (lineNo > reqEnd) {
      rl.close();
      stream.destroy();
      break;
    }
    const formatted = `${lineNo}: ${line}`;
    if (out.length > 0 && used + formatted.length + 1 > budget) {
      truncated = true;
      rl.close();
      stream.destroy();
      break;
    }
    const chunk = formatted.length > budget ? formatted.slice(0, budget) : formatted;
    out.push(chunk);
    used += chunk.length + 1;
    lastShown = lineNo;
    if (chunk.length < formatted.length) {
      truncated = true;
      partialLine = true;
      rl.close();
      stream.destroy();
      break;
    }
  }
  let text = out.join('\n');
  if (truncated) {
    const endHint = Number.isFinite(reqEnd) ? reqEnd : '';
    if (batch) return {mode:'range',text,truncated,next:partialLine ? {increaseBudget:true,line:lastShown}
      : {mode:'range',range:`${lastShown + 1}:${endHint}`}};
    const hint = partialLine ? `第 ${lastShown} 行过长，请增大 --budget 或按列查看`
      : rangeHint(lastShown + 1, endHint);
    text += `\n... [已按预算 ${budget} 截断，${hint}]`;
  }
  return {
    mode: 'range',
    start_line: start,
    end_line: lastShown,
    truncated,
    text,
  };
}

async function readSymbol(realPath, lang, symbolName, budget, batch) {
  if (!symbolName) return { ok: false, error: 'missing_symbol' };
  const matches = [];
  let lineNo = 0;
  const rl = createInterface({ input: fs.createReadStream(realPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    lineNo++;
    if (matchSymbolDef(line, lang, symbolName)) {
      matches.push({ line: lineNo, text: line.trim().slice(0, 140) });
    }
  }
  if (matches.length === 0) {
    return { mode: 'symbol', symbol: symbolName, found: false, matches: [], text: `未找到符号定义: ${symbolName}` };
  }
  if (matches.length > 1) {
    const list = matches.slice(0, 30).map((m) => `  ${m.line}: ${m.text}`).join('\n');
    return {
      mode: 'symbol',
      symbol: symbolName,
      found: true,
      ambiguous: true,
      candidates: matches.length,
      ...(batch && matches.length>30 ? {truncated:true} : {}),
      matches: matches.slice(0, 30),
      text: `符号 ${symbolName} 存在 ${matches.length} 个候选定义，请用 --mode range --range <起:止> 精确读取:\n${list}`,
    };
  }

  const start = matches[0].line;
  const lines = [];
  let cur = 0;
  let depth = 0;
  let sawBrace = false;
  let closed = false;
  let degraded = false;
  let partialLine = false;
  let baseIndent = 0;
  let mdLevel = 0;
  let used = 0;
  let truncated = false;

  const stream = fs.createReadStream(realPath, { encoding: 'utf8' });
  const rl2 = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl2) {
    cur++;
    if (cur < start) continue;
    const formatted = `${cur}: ${line}`;
    if (lines.length === 0) {
      baseIndent = (line.match(/^\s*/) || [''])[0].length;
      if (lang === 'md') mdLevel = (line.match(/^#+/) || ['#'])[0].length;
    } else if (lang === 'md') {
      const hm = line.match(/^(#+)\s+/);
      if (hm && hm[1].length <= mdLevel) { closed = true; break; }
    } else if (lang === 'py') {
      if (line.trim() && !line.trim().startsWith('#')) {
        const ind = (line.match(/^\s*/) || [''])[0].length;
        if (ind <= baseIndent) { closed = true; break; }
      }
    }

    if (lines.length >= MAX_SYMBOL_LINES || (lines.length > 0 && used + formatted.length + 1 > budget)) {
      degraded = true;
      truncated = true;
      rl2.close();
      stream.destroy();
      break;
    }
    const piece = formatted.length > budget ? formatted.slice(0, budget) : formatted;
    lines.push(piece);
    used += piece.length + 1;
    if (piece.length < formatted.length) {
      partialLine = true;
      degraded = true;
      truncated = true;
      rl2.close();
      stream.destroy();
      break;
    }

    if (lang === 'js' || lang === 'ps1') {
      const d = updateBraceDelta(line);
      if (d > 0 || (lines.length === 1 && line.includes('{'))) sawBrace = true;
      depth += d;
      if (sawBrace && depth <= 0) {
        closed = true;
        rl2.close();
        stream.destroy();
        break;
      }
    }
  }

  if ((lang === 'js' || lang === 'ps1') && !closed) {
    degraded = true;
  }
  const end = start + Math.max(0, lines.length - 1);
  let text = lines.join('\n');
  if (degraded) {
    if (batch) return {mode:'symbol',text,truncated,degraded,found:true,next:partialLine ? {increaseBudget:true,line:end}
      : {mode:'range',range:`${end + 1}:${end + 120}`}};
    const hint = partialLine ? `第 ${end} 行过长，请增大 --budget` : rangeHint(end + 1, end + 120);
    text += `\n... [边界未完全闭合或超限(degraded)，${hint}]`;
  }
  return {
    mode: 'symbol',
    symbol: symbolName,
    found: true,
    ambiguous: false,
    degraded,
    truncated,
    start_line: start,
    end_line: end,
    text,
  };
}

async function readSearch(realPath, pattern, contextLines, budget, batch) {
  if (!pattern) return { ok: false, error: 'missing_pattern' };
  const ctx = Number.isFinite(Number(contextLines)) ? Math.max(0, Math.min(8, Math.floor(Number(contextLines)))) : 2;
  let matcher;
  try {
    const re = new RegExp(batch ? escapeRegExp(pattern) : pattern, 'i');
    matcher = (line) => re.test(line);
  } catch {
    const lower = pattern.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(lower);
  }

  const ring = [];
  let totalMatches = 0, totalRanges = 0, shownRanges = 0;
  let lineNo = 0, through = 0, lastShown = 0, nextLine = null;
  let text = '';
  function show(no, line) {
    if (no <= lastShown || nextLine !== null) return;
    const separate = !lastShown || no > lastShown + 1;
    const sep = !lastShown ? '' : separate ? '\n---\n' : '\n';
    const entry = no + ': ' + line;
    if (text && text.length + sep.length + entry.length > budget) {
      nextLine = no;
      return;
    }
    if (separate) shownRanges++;
    text += sep + entry.slice(0, budget);
    lastShown = no;
    if (entry.length > budget) nextLine = no;
  }

  // 预算用完后继续统计命中，不保留全文或无限增长的区间表。
  const rl = createInterface({ input: fs.createReadStream(realPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    lineNo++;
    if (matcher(line)) {
      totalMatches++;
      if (!through || lineNo - ctx > through + 1) totalRanges++;
      through = lineNo + ctx;
      for (const item of ring) show(item.no, item.line);
    }
    if (lineNo <= through) show(lineNo, line);
    if (ctx && nextLine === null) {
      ring.push({ no: lineNo, line: line.slice(0, budget + 1) });
      if (ring.length > ctx) ring.shift();
    }
  }
  if (!totalMatches) return { mode: 'search', pattern, total_matches: 0, shown_matches: 0, text: `未命中: ${pattern}` };
  const truncated = nextLine !== null;
  if (batch && truncated) return {mode:'search',text,truncated,total_matches:totalMatches,
    next:nextLine === lastShown ? {increaseBudget:true,line:nextLine} : {mode:'range',range:`${nextLine}:${lineNo}`}};
  if (truncated) {
    const hint = nextLine === lastShown ? '单行超长，请增大 --budget' : rangeHint(nextLine, lineNo);
    text += `\n... [已按预算 ${budget} 截断，总命中 ${totalMatches} 处，${hint}]`;
  }
  return { mode: 'search', pattern, total_matches: totalMatches, shown_ranges: shownRanges, total_ranges: totalRanges, truncated, text };
}

function readDiff(realWs, realPath, relPath, stateDir, budget, digest) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
    cwd: realWs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    timeout: 8000, maxBuffer: 4 * 1024 * 1024,
  });
  let inGit = false;
  try {
    inGit = git('rev-parse', '--is-inside-work-tree').trim() === 'true';
  } catch (err) {
    if (err.code !== 'ENOENT' && !/not a git repository/i.test(String(err.stderr))) {
      return { ok: false, error: 'git_status_unavailable' };
    }
  }

  if (inGit) {
    try {
      const args = ['--no-ext-diff', '--no-textconv', '--no-color', '-U3', '--', relPath];
      const unstaged = git('diff', ...args);
      const staged = git('diff', '--cached', ...args);
      const sections = [];
      if (staged.trim()) sections.push('[已暂存]\n' + staged.trimEnd());
      if (unstaged.trim()) sections.push('[未暂存]\n' + unstaged.trimEnd());
      if (!sections.length) {
        if (!git('ls-files', '-z', '--', relPath)) {
          return { mode: 'diff', source: 'git', changed: null, reason: 'untracked',
            text: `[UNTRACKED] ${relPath} 未跟踪，无法确定相对基线的变化` };
        }
        return { mode: 'diff', source: 'git', changed: false, truncated: false, text: `[NO_DIFF] ${relPath} 当前无未提交差异` };
      }
      const diffText = sections.join('\n');
      const truncated = diffText.length > budget;
      return {
        mode: 'diff', source: 'git', changed: true, staged: Boolean(staged.trim()), unstaged: Boolean(unstaged.trim()),
        truncated, text: truncated ? `${diffText.slice(0, budget)}\n... [diff 已按预算 ${budget} 截断]` : diffText,
      };
    } catch {
      return { ok: false, error: 'git_diff_unavailable' };
    }
  }

  // 非 Git 文件只保留有限预览，用完整摘要判断尾部是否有变动。
  const baseFile = stateFileFor(stateDir, realPath, 'baseline', 'snapshot-v2');
  const previous = readJsonSafe(baseFile);
  const fd = fs.openSync(realPath, 'r');
  const buf = Buffer.alloc(128 * 1024);
  let current;
  try { current = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)); }
  finally { fs.closeSync(fd); }
  if (previous?.sha256 !== digest.sha256 || typeof previous?.preview !== 'string') {
    writeJsonAtomic(baseFile, { sha256: digest.sha256, preview: current });
  }
  if (!previous || typeof previous.preview !== 'string' || !previous.sha256) {
    return { mode: 'diff', source: 'baseline', changed: false, reason: 'no_diff_baseline', text: `[NO_DIFF_BASELINE] 已记录 ${relPath} 基线快照` };
  }
  if (previous.sha256 === digest.sha256) {
    return { mode: 'diff', source: 'baseline', changed: false, truncated: false, text: `[NO_DIFF] ${relPath} 与本地基线一致` };
  }
  const prev = previous.preview;
  if (prev === current) {
    return { mode: 'diff', source: 'baseline', changed: true, truncated: true,
      text: '[CHANGED] 文件摘要已变化，前 128 KiB 预览相同。请指定范围复核后续内容。' };
  }
  const prevLines = prev.split(/\r?\n/);
  const curLines = current.split(/\r?\n/);
  const changes = [];
  const maxLen = Math.max(prevLines.length, curLines.length);
  for (let i = 0; i < maxLen; i++) {
    if (prevLines[i] !== curLines[i]) {
      if (i < prevLines.length) changes.push(`-${i + 1}: ${prevLines[i]}`);
      if (i < curLines.length) changes.push(`+${i + 1}: ${curLines[i]}`);
    }
  }
  const joined = changes.join('\n') || '[CHANGED] 文件摘要已变化，请核对换行或编码。';
  const partial = fs.statSync(realPath).size > buf.length || Buffer.byteLength(prev) >= buf.length;
  const truncated = joined.length > budget || partial;
  return {
    mode: 'diff',
    source: 'baseline',
    changed: true,
    truncated,
    text: joined.slice(0, budget) + (joined.length > budget ? `\n... [diff 已按预算 ${budget} 截断]` : '') +
      (partial ? '\n[仅比较前 128 KiB 的内容，后续仍可能有其他差异]' : ''),
  };
}

export async function readSmartFile(options = {}) {
  return readView(options, false);
}

export async function readSmartBatch(request, workspace = process.cwd()) {
  return runBatch(request, item => readView({...item, workspace}, true));
}

async function readView(options, batch) {
  const workspace = options.workspace ? path.resolve(options.workspace) : process.cwd();
  const targetInput = String(options.file || '');
  if (!targetInput) return { ok: false, error: 'missing_file' };

  const budget = clampBudget(options.budget);
  const stateDir = options.stateDir || path.join(os.tmpdir(), 'agy-read-state');
  const mode = options.mode || (options.range ? 'range' : options.symbol ? 'symbol' : options.pattern ? 'search' : 'outline');

  let realWs;
  let realPath;
  try {
    realWs = fs.realpathSync(workspace);
    const resolvedTarget = path.isAbsolute(targetInput) ? targetInput : path.resolve(realWs, targetInput);
    realPath = fs.realpathSync(resolvedTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const candidate = path.isAbsolute(targetInput) ? targetInput : path.resolve(workspace, targetInput);
      const checkRel = path.relative(path.resolve(workspace), candidate);
      if (checkRel.startsWith('..') || path.isAbsolute(checkRel)) {
        return { ok: false, error: 'path_outside_workspace' };
      }
      return { ok: false, error: 'file_not_found' };
    }
    return { ok: false, error: 'path_error', detail: String(err?.message || err) };
  }

  const wsCheck = isInsideWorkspace(realWs, realPath);
  if (!wsCheck.inside) return { ok: false, error: 'path_outside_workspace' };
  const relPath = wsCheck.rel;
  if (batch) {
    const error = batchPathError(relPath);
    if (error) return {ok:false,error};
  }

  if (isSensitive(relPath, path.basename(realPath))) {
    return { ok: false, error: 'sensitive_file_blocked', file: relPath };
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) return { ok: false, error: 'not_a_file', file: relPath };
  if (isBinaryFile(realPath)) return { ok: false, error: 'binary_file_blocked', file: relPath };

  const selector = mode === 'symbol' ? String(options.symbol || '')
    : mode === 'search' ? String(options.pattern || '')
    : mode === 'range' ? String(options.range || '')
    : '';
  const view = JSON.stringify([selector, budget, mode === 'search' ? options.context ?? 2 : null]);
  const stFile = stateFileFor(stateDir, realPath, mode, view);
  // 批量视图不查写历史状态，无须为局部读取额外扫描整份文件。
  const digest = batch ? null : await computeFileDigest(realPath);

  if (!batch && options.ifUnchanged && mode !== 'diff') {
    const prev = readJsonSafe(stFile);
    if (prev && prev.size === stat.size && prev.sha256 === digest.sha256) {
      return {
        ok: true,
        unchanged: true,
        file: relPath,
        mode,
        lines: prev.lines ?? digest.lines,
        bytes: stat.size,
        sha256: digest.sha256.slice(0, 12),
        text: `[UNCHANGED] ${relPath} (${prev.lines ?? digest.lines} 行, ${stat.size} B, sha256=${digest.sha256.slice(0, 12)}) 距上次读取未变化，跳过重复读取`,
      };
    }
  }

  const lang = detectLang(path.extname(realPath));
  let res;
  if (mode === 'outline') {
    res = await readOutline(realPath, lang, budget, batch);
  } else if (mode === 'symbol') {
    res = await readSymbol(realPath, lang, options.symbol, budget, batch);
  } else if (mode === 'search') {
    res = await readSearch(realPath, options.pattern, options.context, budget, batch);
  } else if (mode === 'range') {
    const m = String(options.range || '1:120').match(/^(\d+)(?::(\d*))?$/);
    if (!m || !Number.isSafeInteger(Number(m[1])) || Number(m[1]) < 1 ||
        (m[2] && (!Number.isSafeInteger(Number(m[2])) || Number(m[2]) < Number(m[1])))) {
      return { ok: false, error: 'invalid_range' };
    }
    const s = Number(m[1]);
    const e = m && m[2] ? Number(m[2]) : null;
    res = await readRange(realPath, s, e, budget, batch);
  } else if (mode === 'diff') {
    res = readDiff(realWs, realPath, relPath, stateDir, budget, digest);
  } else {
    return { ok: false, error: 'unknown_mode', mode };
  }

  if (res.ok === false) return res;
  if (batch) return {ok:true,...res};

  try {
    writeJsonAtomic(stFile, { size: stat.size, mtimeMs: stat.mtimeMs, sha256: digest.sha256, lines: digest.lines, updatedAt: new Date().toISOString() });
  } catch {}

  return {
    ok: true,
    unchanged: false,
    file: relPath,
    bytes: stat.size,
    lines: digest.lines,
    sha256: digest.sha256.slice(0, 12),
    ...res,
  };
}

function parseCliArgs(argv) {
  const opts = { file: '', mode: '', symbol: '', pattern: '', range: '', context: 2, budget: DEFAULT_BUDGET, ifUnchanged: false, workspace: '', stateDir: '', json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--mode', '--symbol', '--pattern', '--range', '--context', '--budget', '--workspace', '--state-dir'].includes(a)
        && !argv[i + 1]) throw Error('选项缺少参数，请使用 --help 核对用法');
    if (a === '--mode') opts.mode = argv[++i] || '';
    else if (a === '--symbol') opts.symbol = argv[++i] || '';
    else if (a === '--pattern') opts.pattern = argv[++i] || '';
    else if (a === '--range') opts.range = argv[++i] || '';
    else if (a === '--context') opts.context = Number(argv[++i]);
    else if (a === '--budget') opts.budget = Number(argv[++i]);
    else if (a === '--workspace') opts.workspace = argv[++i] || '';
    else if (a === '--state-dir') opts.stateDir = argv[++i] || '';
    else if (a === '--if-unchanged') opts.ifUnchanged = true;
    else if (a === '--json') opts.json = true;
    else if (!a.startsWith('--') && !opts.file) opts.file = a;
    else if (opts.mode === 'range' && !opts.range && /^\d+(:\d*)?$/.test(a)) opts.range = a;
    else throw Error('未知参数，请使用 --help 核对用法');
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  if (argv[0] === '--brief') {
    try {
      const {request, workspace} = parseBriefArgs(argv.slice(1));
      const result = await readSmartBatch(request, workspace);
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    } catch {
      console.log(JSON.stringify({ok:false,error:'invalid_brief',
        example:'node scripts/agy-read.mjs --brief --outline scripts/agy-map.mjs --range scripts/agy-work.mjs 1:15'}));
      process.exitCode = 2;
    }
  } else if (argv.includes('--help') || argv.includes('-h')) {
    console.log(JSON.stringify({usage:'agy-read.mjs <文件> [--mode outline|symbol|search|range|diff] [--budget 500..24000] [--json]\n' +
      '定位用 --symbol <名称> 或 --pattern <表达式> [--context 0..8]。按行读取用 --range 10:50。\n' +
      '--if-unchanged 按视图跳过重复内容。diff 每次重查，非 Git 文件会保存本地基线预览。\n' +
      'agy-read.mjs --brief [--workspace 根] [--budget 3000] 可组合 1–6 项 --outline 文件、--range 文件 1:30、--symbol 文件 名称、--search 文件 字面词。输出 JSON，无缓存。\n' +
      'agy-read.mjs --batch --stdin --json [--workspace 根] 读取 1–6 个相对路径，无缓存。支持 outline/symbol/search（字面词）/range，UTF-8 输入 ≤64 KiB。总正文默认 6000，每项至少 500 字符。',
      batchExample:{budget:6000,items:[{id:'entry',file:'scripts/agy-read.mjs',mode:'range',range:'1:12'}]}}));
  } else if (argv.includes('--batch')) {
    try {
      const flags = new Set(['--batch','--stdin','--json']);
      let workspace;
      for (let i=0; i<argv.length; i++) {
        if (flags.delete(argv[i])) continue;
        if (argv[i] === '--workspace' && workspace === undefined && argv[i+1]?.trim() && !argv[i+1].startsWith('--')) {
          workspace = argv[++i];
        } else throw Error('invalid_argument');
      }
      if (flags.size) throw Error('invalid_argument');
      const result = await readSmartBatch(await readBatchInput(process.stdin),workspace);
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    } catch (err) {
      const error = ['batch_input_too_large','invalid_argument'].includes(err.message) ? err.message : 'invalid_batch';
      console.log(JSON.stringify({ok:false,error,example:'node scripts/agy-read.mjs --batch --stdin --json',hint:'--help 查看 batchExample'}));
      process.exitCode = 2;
    }
  } else {
    let opts;
    try { opts = parseCliArgs(argv); }
    catch (err) {
      if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: 'invalid_argument' }));
      else console.error('[agy-read] ' + err.message);
      process.exit(2);
    }
    readSmartFile(opts)
      .then((res) => {
        if (opts.json) {
          console.log(JSON.stringify(res));
        } else if (res.ok) {
          console.log(res.text);
        } else {
          console.error(`[agy-read] ${res.error}${res.file ? `: ${res.file}` : ''}`);
        }
        if (!res.ok) {
          process.exitCode = ['path_outside_workspace', 'sensitive_file_blocked', 'binary_file_blocked'].includes(res.error) ? 2 : 1;
        }
      })
      .catch((err) => {
        console.error(`[agy-read] error: ${err?.message || err}`);
        process.exitCode = 1;
      });
  }
}
