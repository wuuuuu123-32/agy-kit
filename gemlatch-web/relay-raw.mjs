// 原样派单规格编译器（零外部依赖）。仅做本地校验、编译与安全独占落盘；不执行脚本、不发单、不回显正文。
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BYTES = 1048576; // 1 MiB
const MAX_UNITS = 12;
const MAX_PATH_LEN = 512;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const BATCH_RE = /^@@batch(?: ([a-zA-Z0-9_-]{1,128}))?$/;
const FORMATS = new Set(['md', 'docx', 'xlsx']);
const RESERVED_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const BAD_PATH_CHAR_RE = /[:<>|"?*\x00-\x1f]/;
const BAD_CTRL_RE = /[\x00-\x08\x0b-\x1f]/;
const WIN_REAL = fs.realpathSync.native ? (p) => fs.realpathSync.native(p) : (p) => fs.realpathSync(p);

export class RawSpecError extends Error {
  constructor(code, { unitIndex = null, line = null, field = null, hint = '' } = {}) {
    super(code);
    this.name = 'RawSpecError';
    this.code = code;
    this.unitIndex = unitIndex;
    this.line = line;
    this.field = field;
    this.hint = hint;
  }

  toSafeJSON() {
    return {
      ok: false,
      code: this.code,
      unitIndex: this.unitIndex,
      line: this.line,
      field: this.field,
      hint: this.hint,
      sent: false,
    };
  }
}

function fail(code, info) {
  throw new RawSpecError(code, info);
}

function normalizeRelPath(value, ctx) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LEN || BAD_PATH_CHAR_RE.test(value)) {
    fail('invalid_path', { ...ctx, hint: '路径须为 1–512 字符的相对路径且不含非法字符' });
  }
  if (value.startsWith('/') || value.startsWith('\\')) {
    fail('absolute_path', { ...ctx, hint: '禁止使用绝对路径' });
  }
  const parts = value.split(/[\\/]/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[. ]$/.test(part) || RESERVED_RE.test(part)) {
      fail('invalid_path_segment', { ...ctx, hint: '路径段不得为空、.、..、末尾点/空格或系统保留名' });
    }
  }
  return value.replaceAll('\\', '/').toLowerCase();
}

export function specDigest(spec) {
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex');
}

export function compile(source) {
  if (typeof source !== 'string') {
    fail('invalid_source', { line: 1, field: 'source', hint: '输入必须是 UTF-8 文本' });
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_BYTES) {
    fail('max_bytes_exceeded', { line: 1, field: 'source', hint: '单份规格不得超过 1 MiB' });
  }
  const normalized = (source.charCodeAt(0) === 0xfeff ? source.slice(1) : source).replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  const head = lines[0];
  const headMatch = BATCH_RE.exec(head);
  if (!headMatch) {
    fail('invalid_header', { line: 1, field: 'batch', hint: '首行必须为 @@batch 或 @@batch <合法批次号>' });
  }
  const result = {};
  if (headMatch[1]) {
    result.batch_group_id = headMatch[1];
  }

  const sections = [];
  let current = null;
  for (let i = 1; i < lines.length; i++) {
    const lineNo = i + 1;
    const text = lines[i];
    if (text.startsWith('@@unit ')) {
      if (current) sections.push(current);
      if (sections.length >= MAX_UNITS) {
        fail('too_many_units', { unitIndex: sections.length + 1, line: lineNo, field: 'units', hint: '单批最多 12 个单元' });
      }
      current = { headerLine: lineNo, headerJson: text.slice(7), bodyLines: [] };
      continue;
    }
    if (/^@@(?:unit|batch)\b/.test(text)) {
      fail('ambiguous_marker', {
        unitIndex: current ? sections.length + 1 : null,
        line: lineNo,
        field: current ? 'prompt' : 'batch',
        hint: '行首出现歧义标记 @@unit/@@batch，请检查格式或改用原 JSON',
      });
    }
    if (!current) {
      fail('unexpected_preamble', { line: lineNo, field: 'batch', hint: '@@batch 与首个 @@unit 之间不能有正文行' });
    }
    current.bodyLines.push({ lineNo, text });
  }
  if (current) sections.push(current);
  if (sections.length < 1 || sections.length > MAX_UNITS) {
    fail('invalid_unit_count', { line: 1, field: 'units', hint: '每份规格须包含 1–12 个单元' });
  }

  const seenIds = new Set();
  const seenOuts = new Set();
  result.units = sections.map((sec, idx) => {
    const unitIndex = idx + 1;
    let row;
    try {
      row = JSON.parse(sec.headerJson);
    } catch {
      fail('invalid_unit_json', { unitIndex, line: sec.headerLine, field: 'unit_header', hint: '@@unit 后必须是合法五元 JSON 数组' });
    }
    if (!Array.isArray(row) || row.length !== 5) {
      fail('invalid_unit_tuple', { unitIndex, line: sec.headerLine, field: 'unit_header', hint: '单元头必须包含 [id, out_file, min_chars, context_files, required_sections]' });
    }
    const [unit_id, out_file, min_chars, context_files, required_sections] = row;
    if (typeof unit_id !== 'string' || !ID_RE.test(unit_id)) {
      fail('invalid_unit_id', { unitIndex, line: sec.headerLine, field: 'unit_id', hint: 'unit_id 仅允许字母、数字、_、- 且长度 1–128' });
    }
    const idKey = unit_id.toLowerCase();
    if (seenIds.has(idKey)) {
      fail('duplicate_unit_id', { unitIndex, line: sec.headerLine, field: 'unit_id', hint: 'unit_id 不可大小写重复' });
    }
    seenIds.add(idKey);

    const outKey = normalizeRelPath(out_file, { unitIndex, line: sec.headerLine, field: 'out_file' });
    const extIdx = outKey.lastIndexOf('.');
    const format = extIdx >= 0 ? outKey.slice(extIdx + 1) : '';
    if (!FORMATS.has(format)) {
      fail('unsupported_format', { unitIndex, line: sec.headerLine, field: 'out_file', hint: '输出格式仅支持 md、docx、xlsx' });
    }
    if (seenOuts.has(outKey)) {
      fail('duplicate_out_file', { unitIndex, line: sec.headerLine, field: 'out_file', hint: 'out_file 不可重复' });
    }
    seenOuts.add(outKey);

    if (!Number.isSafeInteger(min_chars) || min_chars < 0) {
      fail('invalid_min_chars', { unitIndex, line: sec.headerLine, field: 'min_chars', hint: 'min_chars 必须为非负整数' });
    }
    if (!Array.isArray(context_files)) {
      fail('invalid_context_files', { unitIndex, line: sec.headerLine, field: 'context_files', hint: 'context_files 必须为相对路径数组' });
    }
    for (const cf of context_files) {
      normalizeRelPath(cf, { unitIndex, line: sec.headerLine, field: 'context_files' });
    }
    if (!Array.isArray(required_sections) || !required_sections.every((s) => typeof s === 'string' && s.trim().length > 0 && !/[\x00-\x1f]/.test(s))) {
      fail('invalid_required_sections', { unitIndex, line: sec.headerLine, field: 'required_sections', hint: 'required_sections 须为不含控制字符的非空字符串数组' });
    }

    if (sec.bodyLines.length === 0) {
      fail('empty_prompt', { unitIndex, line: sec.headerLine, field: 'prompt', hint: '单元正文不能为空' });
    }
    for (const bl of sec.bodyLines) {
      if (BAD_CTRL_RE.test(bl.text)) {
        fail('control_char_in_prompt', { unitIndex, line: bl.lineNo, field: 'prompt', hint: '正文不得包含非法控制字符或孤立回车' });
      }
    }
    const prompt = sec.bodyLines.map((bl) => bl.text).join('\n');
    if (!prompt.trim()) {
      fail('empty_prompt', { unitIndex, line: sec.headerLine, field: 'prompt', hint: '单元正文不能仅包含空白' });
    }

    return { unit_id, format, out_file, context_files, min_chars, required_sections, prompt };
  });

  return result;
}

function isInsideRoot(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return !path.isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
}

function inspectPathInsideRoot(realRoot, relPath, { mustExist = false } = {}) {
  const parts = relPath.split(/[\\/]/);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (mustExist) return { ok: false, code: 'context_missing' };
        return { ok: true, exists: false, resolved: cur };
      }
      return { ok: false, code: 'path_unreadable' };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, code: 'symlink_rejected' };
    }
    let realCur;
    try {
      realCur = WIN_REAL(cur);
    } catch {
      return { ok: false, code: 'path_unresolvable' };
    }
    if (!isInsideRoot(realRoot, realCur)) {
      return { ok: false, code: 'path_escape' };
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return { ok: false, code: 'parent_not_directory' };
    }
    if (i === parts.length - 1 && mustExist && !st.isFile()) {
      return { ok: false, code: 'context_not_file' };
    }
    cur = realCur;
  }
  return { ok: true, exists: true, resolved: cur };
}

export function validateAgainstWorkspace(spec, workdir, { allowExistingOutput = false } = {}) {
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.units) || spec.units.length < 1 || spec.units.length > MAX_UNITS) {
    return { ok: false, code: 'invalid_spec', units: 0, specDigest: null, issues: [{ code: 'invalid_spec', unitIndex: null, field: 'units' }] };
  }
  if (!workdir || typeof workdir !== 'string') {
    return { ok: false, code: 'missing_workdir', units: spec.units.length, specDigest: specDigest(spec), issues: [{ code: 'missing_workdir', unitIndex: null, field: 'workdir' }] };
  }
  let realRoot;
  try {
    const lst = fs.lstatSync(workdir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'invalid_workdir', units: spec.units.length, specDigest: specDigest(spec), issues: [{ code: 'invalid_workdir', unitIndex: null, field: 'workdir' }] };
    }
    realRoot = WIN_REAL(workdir);
  } catch {
    return { ok: false, code: 'workdir_unavailable', units: spec.units.length, specDigest: specDigest(spec), issues: [{ code: 'workdir_unavailable', unitIndex: null, field: 'workdir' }] };
  }

  const issues = [];
  spec.units.forEach((u, idx) => {
    const unitIndex = idx + 1;
    const ctxKeys = new Set();
    const ctxReal = new Set();
    const outKey = String(u.out_file || '').replaceAll('\\', '/').toLowerCase();
    if (!FORMATS.has(u.format) || !outKey.endsWith('.' + u.format)) {
      issues.push({ code: 'format_mismatch', unitIndex, field: 'format' });
    }
    for (const cf of Array.isArray(u.context_files) ? u.context_files : []) {
      const ck = String(cf).replaceAll('\\', '/').toLowerCase();
      ctxKeys.add(ck);
      const checked = inspectPathInsideRoot(realRoot, cf, { mustExist: true });
      if (!checked.ok) {
        issues.push({ code: checked.code, unitIndex, field: 'context_files' });
      } else {
        ctxReal.add(checked.resolved.replaceAll('\\', '/').toLowerCase());
      }
    }
    const outCheck = inspectPathInsideRoot(realRoot, u.out_file, { mustExist: false });
    if (!outCheck.ok) {
      issues.push({ code: outCheck.code, unitIndex, field: 'out_file' });
    } else {
      const outRealKey = outCheck.resolved.replaceAll('\\', '/').toLowerCase();
      if (ctxKeys.has(outKey) || ctxReal.has(outRealKey)) {
        issues.push({ code: 'output_overlaps_context', unitIndex, field: 'out_file' });
      }
      if (outCheck.exists && !allowExistingOutput) {
        issues.push({ code: 'target_exists', unitIndex, field: 'out_file' });
      }
    }
  });

  return {
    ok: issues.length === 0,
    units: spec.units.length,
    specDigest: specDigest(spec),
    issues,
  };
}

function canonicalForCompare(filePath) {
  const abs = path.resolve(filePath);
  if (fs.existsSync(abs)) {
    return WIN_REAL(abs).replaceAll('\\', '/').toLowerCase();
  }
  const parent = path.dirname(abs);
  if (fs.existsSync(parent)) {
    return path.join(WIN_REAL(parent), path.basename(abs)).replaceAll('\\', '/').toLowerCase();
  }
  return abs.replaceAll('\\', '/').toLowerCase();
}

export function loadAndCompileRawSpec(srcPath, { workdir = '', allowExistingOutput = false } = {}) {
  if (!srcPath || typeof srcPath !== 'string') {
    fail('missing_source', { field: 'src', hint: '缺少原样规格文件路径' });
  }
  let st;
  try {
    st = fs.lstatSync(srcPath);
  } catch {
    fail('source_unavailable', { field: 'src', hint: '无法读取输入文件' });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    fail('invalid_source_file', { field: 'src', hint: '输入必须是普通文件，不接受符号链接' });
  }
  if (st.size > MAX_BYTES) {
    fail('max_bytes_exceeded', { field: 'src', hint: '单份规格不得超过 1 MiB' });
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(srcPath));
  } catch {
    fail('invalid_encoding', { field: 'src', hint: '输入文件必须是合法 UTF-8 编码' });
  }
  const spec = compile(text);
  const digest = specDigest(spec);
  if (workdir) {
    const ws = validateAgainstWorkspace(spec, workdir, { allowExistingOutput });
    if (!ws.ok) {
      const first = ws.issues[0] || {};
      fail(first.code || 'workspace_validation_failed', {
        unitIndex: first.unitIndex ?? null,
        field: first.field ?? 'workdir',
        hint: '工作区路径或目标校验未通过',
      });
    }
  }
  return { spec, specDigest: digest };
}

export function compileFile(srcPath, dstPath, { workdir = '', allowExistingOutput = false, beforePublish = null } = {}) {
  if (!dstPath || typeof dstPath !== 'string' || !dstPath.toLowerCase().endsWith('.json')) {
    fail('invalid_destination', { field: 'dst', hint: '输出路径必须以 .json 结尾' });
  }
  if (canonicalForCompare(srcPath) === canonicalForCompare(dstPath)) {
    fail('input_output_overlap', { field: 'dst', hint: '输入与输出路径不可重合' });
  }
  const dstAbs = path.resolve(dstPath);
  if (fs.lstatSync(dstAbs, { throwIfNoEntry: false })) {
    fail('target_exists', { field: 'dst', hint: '目标 JSON 已存在，拒绝覆盖' });
  }
  const { spec, specDigest: digest } = loadAndCompileRawSpec(srcPath, { workdir, allowExistingOutput });
  const dstDir = path.dirname(dstAbs);
  if (fs.lstatSync(dstDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fail('symlink_rejected', { field: 'dst', hint: '目标目录不得为符号链接或目录联接' });
  }
  fs.mkdirSync(dstDir, { recursive: true });
  const tmpPath = path.join(dstDir, `.raw-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  let createdTmp = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    createdTmp = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(spec, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (typeof beforePublish === 'function') {
      beforePublish(dstAbs);
    }
    // 原子独占发布：若目标在编译期间被并发创建，linkSync 直接以 EEXIST 失败，绝不覆盖。
    try {
      fs.linkSync(tmpPath, dstAbs);
    } catch (err) {
      if (err?.code === 'EEXIST') {
        fail('target_exists', { field: 'dst', hint: '目标文件在落盘前已出现，已放弃覆盖' });
      }
      fail('publish_failed', { field: 'dst', hint: '无法独占发布目标文件' });
    }
    return {
      ok: true,
      compiled: spec.units.length,
      specDigest: digest,
      sent: false,
      verified: false,
    };
  } finally {
    if (createdTmp) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
}

function parseCliArgs(args) {
  let op = args[0];
  let idx = 1;
  if (op !== 'compile' && op !== 'check') {
    // 兼容原型双参数形式：relay-raw.mjs <src> <dst>
    op = 'compile';
    idx = 0;
  }
  const pos = [];
  let workdir = '';
  let allowExistingOutput = false;
  for (let i = idx; i < args.length; i++) {
    const a = args[i];
    if (a === '--workdir' && args[i + 1]) {
      workdir = args[++i];
    } else if (a === '--allow-existing-output') {
      allowExistingOutput = true;
    } else if (a.startsWith('--')) {
      fail('unknown_option', { field: 'cli', hint: '未知命令行参数' });
    } else {
      pos.push(a);
    }
  }
  return { op, pos, workdir, allowExistingOutput };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { op, pos, workdir, allowExistingOutput } = parseCliArgs(process.argv.slice(2));
    if (op === 'check') {
      if (pos.length !== 1) fail('invalid_args', { field: 'cli', hint: '用法: relay-raw.mjs check <src> [--workdir <dir>]' });
      const { spec, specDigest: digest } = loadAndCompileRawSpec(pos[0], { workdir, allowExistingOutput });
      console.log(JSON.stringify({ ok: true, units: spec.units.length, specDigest: digest, sent: false, verified: false }));
    } else {
      if (pos.length !== 2) fail('invalid_args', { field: 'cli', hint: '用法: relay-raw.mjs compile <src> <dst.json> [--workdir <dir>]' });
      console.log(JSON.stringify(compileFile(pos[0], pos[1], { workdir, allowExistingOutput })));
    }
  } catch (err) {
    const out = err instanceof RawSpecError
      ? err.toSafeJSON()
      : { ok: false, code: 'compile_failed', unitIndex: null, line: null, field: null, hint: '检查输入格式、编码、路径和目标是否已存在；未执行派单', sent: false };
    console.error(JSON.stringify(out));
    process.exitCode = 1;
  }
}
