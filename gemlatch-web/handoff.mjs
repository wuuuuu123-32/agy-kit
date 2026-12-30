// 参考 gemini-app-delegate 的零污染交接、本地脱敏台账与环境只读诊断模块。
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { inspectDesktop } from './desktop.mjs';
import { peekDesktopRelayJob, readDesktopRelayUnit } from './desktop-relay.mjs';
import net from 'node:net';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan as planSwarm } from './plan-swarm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const JOB_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(stripBom(readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

export function resolveConfigPath(explicit = '') {
  if (explicit) return resolve(explicit);
  if (process.env.AGY_GEMLATCH_CONFIG) return resolve(process.env.AGY_GEMLATCH_CONFIG);
  return join(__dirname, 'config.json');
}

export function validateSafeRelativeFiles(files, maxCount = 16) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files) || files.length > maxCount) {
    throw new Error(`context_files 必须为不超过 ${maxCount} 项的数组`);
  }
  const seen = new Set();
  return files.map((cf) => {
    if (typeof cf !== 'string' || !cf.trim() || /[\x00-\x1f]/.test(cf)) {
      throw new Error('context_files 存在非法路径');
    }
    if (
      cf.startsWith('/') ||
      cf.startsWith('\\') ||
      /^[a-zA-Z]:/.test(cf) ||
      /(^|[\\/])\.\.([\\/]|$)/.test(cf)
    ) {
      throw new Error('context_files 仅支持工作区内安全相对路径');
    }
    if (seen.has(cf)) {
      throw new Error('context_files 不能重复');
    }
    seen.add(cf);
    return cf;
  });
}

function findGitExcludePath(startDir) {
  let cur = resolve(startDir);
  // 手动查找也要遵守 Git 搜索上界，防止嵌套项目或测试夹具改写外层仓库。
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES || '').split(delimiter).filter(isAbsolute);
  while (true) {
    const dotGit = join(cur, '.git');
    if (existsSync(dotGit)) {
      const st = statSync(dotGit);
      if (st.isDirectory()) {
        return join(dotGit, 'info', 'exclude');
      }
      if (st.isFile()) {
        const raw = stripBom(readFileSync(dotGit, 'utf8'));
        const m = /^gitdir:\s*(.+)$/im.exec(raw);
        if (!m) return null;
        const rawGitDir = m[1].trim();
        const gitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(cur, rawGitDir);
        const commonFile = join(gitDir, 'commondir');
        if (existsSync(commonFile)) {
          const commonRel = stripBom(readFileSync(commonFile, 'utf8')).trim();
          const commonDir = isAbsolute(commonRel) ? resolve(commonRel) : resolve(gitDir, commonRel);
          return join(commonDir, 'info', 'exclude');
        }
        return join(gitDir, 'info', 'exclude');
      }
    }
    const parent = dirname(cur);
    if (parent === cur || ceilings.some(dir => relative(dir, parent) === '')) return null;
    cur = parent;
  }
}

export function ensureGitLocalExclude(workdir, pattern = '.gemini-handoff/') {
  if (!workdir || typeof workdir !== 'string') {
    return { applied: false, reason: 'invalid_workdir' };
  }
  const excludePath = findGitExcludePath(workdir);
  if (!excludePath) {
    return { applied: false, reason: 'not_git_repo' };
  }
  mkdirSync(dirname(excludePath), { recursive: true });
  let existing = '';
  if (existsSync(excludePath)) {
    existing = stripBom(readFileSync(excludePath, 'utf8'));
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (lines.includes(pattern.trim())) {
      return { applied: true, already_present: true, exclude_path: excludePath };
    }
  }
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  writeFileSync(excludePath, `${existing}${prefix}${pattern}\n`, 'utf8');
  return { applied: true, already_present: false, exclude_path: excludePath };
}

export function resolveDefaultJobsDir(configPath = '', workdir = '') {
  const cfgPath = resolveConfigPath(configPath);
  if (existsSync(cfgPath)) {
    const cfg = readJsonSafe(cfgPath);
    if (cfg && typeof cfg.keyFile === 'string' && cfg.keyFile.trim()) {
      return join(dirname(cfg.keyFile), 'jobs');
    }
  }
  return join(resolve(workdir || '.'), '.gemini-handoff', '_jobs');
}

export function makeJobId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `gl_${stamp}_${randomBytes(3).toString('hex')}`;
}

function assertValidJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    throw new Error('无效的 job_id');
  }
}

function getJobFilePath(jobId, jobsDir) {
  assertValidJobId(jobId);
  return join(resolve(jobsDir), `${jobId}.json`);
}

export const JOB_STAGES = [
  'prepared',
  'submitting',
  'chat_bound',
  'accepted',
  'generating',
  'extracted',
  'verified',
  'send_unknown',
  'needs_review',
  'content_approved',
];

export const FORBID_REDISPATCH_STAGES = new Set([
  'submitting',
  'chat_bound',
  'accepted',
  'generating',
  'extracted',
  'verified',
  'send_unknown',
  'needs_review',
  'content_approved',
]);

export const EXTRACT_REASON_CODES = [
  'browser_disconnected',
  'no_gemini_tab',
  'duplicate_gemini_tab',
  'chat_url_mismatch',
  'still_generating',
  'no_progress_timeout',
  'response_not_found',
  'copy_button_missing',
  'copy_unverified',
  'task_marker_mismatch',
  'empty_body',
  'watchdog_timeout',
  'extractor_protocol_error',
];

export function writeJsonAtomic(filePath, obj, mode = 0o600) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode });
    renameSync(tmp, abs);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

export function computeLogicalTaskId({ batchId = 'single', taskKey = 'default', inputVersion = 'v1', outputSpecHash = 'default' } = {}) {
  const payload = JSON.stringify([
    String(batchId || 'single'),
    String(taskKey || 'default'),
    String(inputVersion || 'v1'),
    String(outputSpecHash || 'default'),
  ]);
  return 'lt_' + createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function canRedispatch(meta) {
  if (!meta || typeof meta !== 'object') {
    return { allowed: false, reason: 'missing_meta' };
  }
  if (meta.clicked === true) {
    return { allowed: false, reason: 'already_clicked' };
  }
  if (meta.chat_url) {
    return { allowed: false, reason: 'chat_already_bound' };
  }
  const stage = String(meta.stage || '').trim().toLowerCase();
  if (stage && FORBID_REDISPATCH_STAGES.has(stage)) {
    return { allowed: false, reason: `stage_forbids_redispatch:${stage}` };
  }
  const status = String(meta.status || '').trim().toLowerCase();
  if (['sent', 'submitting', 'chat_bound', 'accepted', 'generating', 'extracted', 'verified', 'send_unknown', 'background_send_unknown', 'needs_review', 'content_approved', 'completed'].includes(status)) {
    return { allowed: false, reason: `status_forbids_redispatch:${status}` };
  }
  return { allowed: true, reason: 'not_dispatched' };
}

function redactReportSummary(rep) {
  if (!rep || typeof rep !== 'object') return null;
  const out = {};
  for (const key of [
    'ok',
    'exit_code',
    'delegate_exit',
    'status',
    'stage',
    'reason',
    'extract_exit',
    'extract_reason',
    'elapsed_ms',
    'last_progress_ms',
    'can_recover',
    'next_action',
    'batch_id',
    'total',
    'succeeded',
    'failed',
    'skipped',
    'max_parallel',
    'wall_total_ms',
    'task_total_ms',
    'duration_ms',
    'summary_path',
    'report_path',
    'checkpoint_path',
    'cleanup_status',
    'cleanup_skipped_reason',
    'before_chat_ids_verified',
    'is_new_chat',
    'chat_cleaned',
    'signals',
  ]) {
    if (rep[key] !== undefined) out[key] = rep[key];
  }
  if (Array.isArray(rep.items)) {
    out.items = rep.items.map((it) => ({
      id: it?.id ?? '',
      task_id: it?.task_id ?? '',
      status: it?.status ?? '',
      stage: it?.stage ?? '',
      exit_code: it?.exit_code ?? null,
      exit_reason: it?.exit_reason ?? '',
      duration_ms: it?.duration_ms ?? 0,
      mcp_tool_calls: it?.mcp_tool_calls ?? it?.metrics?.mcp_tool_calls ?? 0,
      summary_chars:
        typeof it?.summary_chars === 'number'
          ? it.summary_chars
          : typeof it?.summary === 'string'
            ? it.summary.length
            : 0,
    }));
  }
  return out;
}

export function createHandoffJob(opts = {}) {
  const {
    workdir,
    prompt = '',
    contextFiles = [],
    outFile = '',
    mode = 'single',
    template = 'review',
    tasks = null,
    maxParallel = 1,
    jobsDir = '',
    configPath = '',
  } = opts;

  if (!workdir || typeof workdir !== 'string') {
    throw new Error('缺少 workdir 参数');
  }
  if (mode !== 'single' && mode !== 'swarm') {
    throw new Error('mode 仅支持 single 或 swarm');
  }

  const workRoot = resolve(workdir);
  const jobId = makeJobId();
  const handoffDir = join(workRoot, '.gemini-handoff', jobId);
  mkdirSync(handoffDir, { recursive: true });

  const gitEx = ensureGitLocalExclude(workRoot);
  const resolvedJobsDir = jobsDir ? resolve(jobsDir) : resolveDefaultJobsDir(configPath, workRoot);
  mkdirSync(resolvedJobsDir, { recursive: true });

  let taskFile = null;
  let manifestFile = null;
  let resolvedOutFile = null;
  let batchId = null;
  let taskCount = 1;
  let effectiveParallel = 1;
  let promptChars = 0;
  let contextFilesCount = 0;

  if (mode === 'single') {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('single 模式需要非空 prompt');
    }
    const cleanContext = validateSafeRelativeFiles(contextFiles, 16);
    promptChars = prompt.length;
    contextFilesCount = cleanContext.length;

    taskFile = join(handoffDir, 'task.md');
    resolvedOutFile = outFile ? resolve(workRoot, outFile) : join(handoffDir, 'result.md');
    const contextSection = cleanContext.length
      ? cleanContext.map((f) => `- \`${f}\``).join('\n')
      : '- （无附加文件）';
    const taskContent = [
      `# GemLatch Task Handoff (${jobId})`,
      '',
      `- 模式: single (${template || 'review'})`,
      `- 工作区: ${workRoot}`,
      `- 期望交付文件: ${resolvedOutFile}`,
      '',
      '## 上下文文件',
      contextSection,
      '',
      '## 任务说明',
      prompt.trim(),
      '',
    ].join('\n');
    writeFileSync(taskFile, opts.backend==='background'?prompt:taskContent, 'utf8');
  } else {
    if (!Array.isArray(tasks) || !tasks.length) {
      throw new Error('swarm 模式需要非空 tasks 数组');
    }
    const manifest = planSwarm(tasks, Number(maxParallel || 1));
    manifestFile = join(handoffDir, 'manifest.json');
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    batchId = manifest.batch_id;
    taskCount = manifest.tasks.length;
    effectiveParallel = manifest.max_parallel;
    promptChars = manifest.tasks.reduce((sum, t) => sum + t.prompt.length, 0);
    contextFilesCount = manifest.tasks.reduce(
      (sum, t) => sum + (Array.isArray(t.context_files) ? t.context_files.length : 0),
      0
    );
  }

  const modelIdentity = buildModelIdentity({
    requestedModel: opts.requestedModel || opts.selection?.requested_model || opts.selection?.model || null,
    selectedModel: opts.selection?.model || null,
    responseModel: null,
  });
  const outputSpecHash = createHash('sha256')
    .update(JSON.stringify({ mode, template: mode === 'single' ? template || 'review' : null, outFile: resolvedOutFile || '' }))
    .digest('hex')
    .slice(0, 12);
  const inputVersion = String(opts.inputVersion || 'v1');
  const logicalTaskId = opts.logicalTaskId || computeLogicalTaskId({
    batchId: batchId || opts.batchId || 'single',
    taskKey: opts.taskKey || opts.outFile || mode,
    inputVersion,
    outputSpecHash,
  });
  const nowIso = new Date().toISOString();
  const meta = {
    job_id: jobId,
    logical_task_id: logicalTaskId,
    attempt_no: Number(opts.attemptNo || 1),
    input_version: inputVersion,
    output_spec_hash: outputSpecHash,
    stage: 'prepared',
    clicked: false,
    ...(opts.backend?{backend:opts.backend}:{}),
    ...(opts.selection?{model:opts.selection.model,model_reason:opts.selection.reason,model_sticky:opts.selection.sticky,
      thinking:mode==='swarm'?'client_managed':'High'}:{}),
    model_identity: modelIdentity,
    channel_plan: opts.channelPlan || opts.backend || 'web',
    channel_actual: opts.backend || 'web',
    channel_deviation_reason: opts.channelDeviationReason || '',
    native_subagent_calls: opts.nativeSubagentCalls ?? null,
    mode,
    workdir: workRoot,
    handoff_dir: handoffDir,
    task_file: taskFile,
    manifest_file: manifestFile,
    batch_id: batchId,
    task_count: taskCount,
    max_parallel: effectiveParallel,
    template: mode === 'single' ? template || 'review' : null,
    out_file: resolvedOutFile,
    report_path: null,
    meta_path: null,
    status: 'prepared',
    exit_code: null,
    extract_exit: null,
    extract_reason: '',
    elapsed_ms: null,
    last_progress_ms: null,
    can_recover: false,
    next_action: '',
    cleanup_status: '',
    cleanup_skipped_reason: '',
    created_at: nowIso,
    updated_at: nowIso,
    prompt_chars: promptChars,
    context_files_count: contextFilesCount,
    git_excluded: Boolean(gitEx.applied),
  };

  writeJsonAtomic(getJobFilePath(jobId, resolvedJobsDir), meta);
  return meta;
}

export function loadJobMeta(jobId, jobsDir) {
  const filePath = getJobFilePath(jobId, jobsDir);
  if (!existsSync(filePath)) return null;
  return readJsonSafe(filePath);
}

export function updateJobMeta(jobId, patch = {}, jobsDir) {
  const filePath = getJobFilePath(jobId, jobsDir);
  const current = loadJobMeta(jobId, jobsDir);
  if (!current) {
    throw new Error(`未找到任务台账: ${jobId}`);
  }
  const safePatch = {};
  for (const key of [
    'logical_task_id',
    'attempt_no',
    'input_version',
    'output_spec_hash',
    'stage',
    'clicked',
    'target_id',
    'status',
    'exit_code',
    'report_path',
    'meta_path',
    'batch_id',
    'out_file',
    'duration_ms',
    'succeeded',
    'failed',
    'error',
    'error_code',
    'error_reason',
    'detail',
    'extract_exit',
    'extract_reason',
    'elapsed_ms',
    'last_progress_ms',
    'can_recover',
    'next_action',
    'cleanup_status',
    'cleanup_skipped_reason',
    'model_identity',
    'channel_plan',
    'channel_actual',
    'channel_deviation_reason',
    'native_subagent_calls',
  ]) {
    if (patch[key] !== undefined) safePatch[key] = patch[key];
  }
  const next = {
    ...current,
    ...safePatch,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(filePath, next);
  return next;
}

export function listJobs(jobsDir, limit = 20) {
  const dir = resolve(jobsDir);
  if (!existsSync(dir)) return [];
  const rows = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const item = readJsonSafe(join(dir, entry.name));
    if (item && item.job_id) rows.push(item);
  }
  rows.sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
  return rows.slice(0, Math.max(1, Number(limit) || 20));
}

export function inspectJobStatus(jobId, jobsDir) {
  const meta = loadJobMeta(jobId, jobsDir);
  if (!meta) {
    return { ok: false, job_id: jobId, error: 'job_not_found' };
  }
  if (meta.schema === 'agy.desktop.job.v2') return peekDesktopRelayJob(jobId, jobsDir);
  if (meta.backend === 'desktop') return inspectDesktop(meta);
  let outInfo = { exists: false, bytes: 0, mtime: null };
  if (meta.out_file && existsSync(meta.out_file)) {
    const st = statSync(meta.out_file);
    outInfo = {
      exists: true,
      bytes: st.size,
      mtime: st.mtime.toISOString(),
    };
  }
  let reportSummary = null;
  if (meta.report_path && existsSync(meta.report_path)) {
    reportSummary = redactReportSummary(readJsonSafe(meta.report_path));
  }
  return {
    ok: true,
    ...meta,
    out_file_info: outInfo,
    report_summary: reportSummary,
  };
}

export function readJobResult(jobId, jobsDir, { maxChars = 16000, unitId = '', confirmRead = false } = {}) {
  const meta = loadJobMeta(jobId, jobsDir);
  if (!meta) {
    return { ok: false, job_id: jobId, error: 'job_not_found' };
  }
  if (meta.schema === 'agy.desktop.job.v2') return readDesktopRelayUnit(jobId, jobsDir, { unitId, maxChars, confirmRead });
  if (meta.backend === 'desktop') return inspectDesktop(meta, true, maxChars);
  const limit = Math.max(100, Number(maxChars) || 16000);
  if (meta.out_file && existsSync(meta.out_file)) {
    const raw = stripBom(readFileSync(meta.out_file, 'utf8'));
    const truncated = raw.length > limit;
    return {
      ok: true,
      job_id: jobId,
      source: 'out_file',
      out_file: meta.out_file,
      total_chars: raw.length,
      truncated,
      content: truncated ? raw.slice(0, limit) : raw,
    };
  }
  if (meta.report_path && existsSync(meta.report_path)) {
    const summary = redactReportSummary(readJsonSafe(meta.report_path));
    return {
      ok: true,
      job_id: jobId,
      source: 'report_path',
      report_path: meta.report_path,
      summary,
    };
  }
  return {
    ok: false,
    job_id: jobId,
    error: 'result_not_ready',
    status: meta.status,
  };
}

function testSemverAtLeast(actual, required) {
  if (!actual || typeof actual !== 'string') return false;
  const am = /(\d+)\.(\d+)\.(\d+)/.exec(actual);
  const rm = /(\d+)\.(\d+)\.(\d+)/.exec(required);
  if (!am || !rm) return false;
  const a = [Number(am[1]), Number(am[2]), Number(am[3])];
  const r = [Number(rm[1]), Number(rm[2]), Number(rm[3])];
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== r[i]) return a[i] > r[i];
  }
  return true;
}

function probeTcp(host, port, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (!host || !port || port <= 0) {
      resolvePromise(false);
      return;
    }
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function probeJson(url, timeoutMs) {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function inspectRunnerLockState(keyFilePath) {
  if (!keyFilePath || typeof keyFilePath !== 'string') return 'unknown';
  const lockPath = join(dirname(keyFilePath), 'runner.lock');
  if (!existsSync(lockPath)) return 'idle';
  try {
    const fd = openSync(lockPath, 'r+');
    closeSync(fd);
    return 'idle';
  } catch (err) {
    if (err && ['EBUSY', 'EPERM', 'EACCES', 'EAGAIN'].includes(err.code)) {
      return 'locked';
    }
    if (err && err.code === 'ENOENT') return 'idle';
    return 'unknown';
  }
}

export const CORE_GEMLATCH_TOOLS = [
  'workspace_snapshot',
  'code_outline',
  'code_search',
  'code_context',
  'batch_read',
  'safe_patch',
  'git_diff',
  'scoped_exec',
  'rollback_last',
];

export const DELEGATE_GEMLATCH_TOOLS = ['get_pending_task', 'report_task_done'];

export const STANDARD_ERROR_CODES = {
  context_length_exceeded: { code: 'context_length_exceeded', action: 'evaluate_compact', allow_retry: false },
  model_mismatch: { code: 'model_mismatch', action: 'manual_review', allow_retry: false },
  auth_required: { code: 'auth_required', action: 'wait_manual_login', allow_retry: false },
  guest_session_blocked: { code: 'guest_session_blocked', action: 'wait_manual_login', allow_retry: false },
  send_unknown: { code: 'send_unknown', action: 'forbid_redispatch', allow_retry: false },
  result_incomplete: { code: 'result_incomplete', action: 'read_only_recover', allow_retry: false },
  cleanup_skipped: { code: 'cleanup_skipped', action: 'preserve_chat', allow_retry: false },
  capability_missing: { code: 'capability_missing', action: 'upgrade_or_refresh_mcp', allow_retry: false },
};

export function classifyErrorCode(status, detail = '') {
  const s = String(status || '').trim().toLowerCase();
  const d = String(detail || '').trim().toLowerCase();
  const combined = `${s} ${d}`;
  if (/guest_session_blocked/.test(combined)) return STANDARD_ERROR_CODES.guest_session_blocked;
  if (/not_logged_in|auth_required|servicelogin/.test(combined)) return STANDARD_ERROR_CODES.auth_required;
  if (/context_length_exceeded|max_token_budget|context window/.test(combined)) return STANDARD_ERROR_CODES.context_length_exceeded;
  if (/send_unknown|background_send_unknown/.test(combined)) return STANDARD_ERROR_CODES.send_unknown;
  if (/model_mismatch|model_unverified|model_not_confirmed|high_not_confirmed/.test(combined)) return STANDARD_ERROR_CODES.model_mismatch;
  if (/capability_missing|gateway_version_mismatch|missing required tools/.test(combined)) return STANDARD_ERROR_CODES.capability_missing;
  if (/unverified_chat_ownership|cleanup_skipped|existing_chat_preserved|chat_active_generating/.test(combined)) return STANDARD_ERROR_CODES.cleanup_skipped;
  if (/incomplete_document|extract_failed|missing_receipt|extract_budget_exhausted/.test(combined)) return STANDARD_ERROR_CODES.result_incomplete;
  return null;
}

export function buildModelIdentity({ requestedModel = null, selectedModel = null, responseModel = null } = {}) {
  const req = requestedModel ? String(requestedModel).trim() : null;
  const sel = selectedModel ? String(selectedModel).trim() : null;
  const res = responseModel ? String(responseModel).trim() : null;
  const verificationLevel = res ? 'response_verified' : (sel ? 'selection_only' : 'unverified');
  const modelMismatch = res && sel ? res.toLowerCase() !== sel.toLowerCase() : null;
  return {
    requested_model: req,
    selected_model: sel,
    response_model: res,
    verification_level: verificationLevel,
    model_mismatch: modelMismatch,
  };
}

export function evaluateGatewayHealth(
  healthJson,
  { requireDelegate = true, minTools = 14, minVersion = '0.7.2', forbidWebLead = false } = {}
) {
  if (!healthJson || typeof healthJson !== 'object') {
    return {
      ok: false,
      reason: 'not_running',
      delegate: false,
      version: '',
      tools: 0,
      root: '',
      version_ok: false,
      capability_mode: 'unknown',
      has_code_context: false,
      missing_tools: [],
      web_lead_enabled: false,
      web_lead_warning: false,
    };
  }
  const statusOk = healthJson.status === 'ok';
  const delegate = Boolean(healthJson.delegate);
  const version = healthJson.version ? String(healthJson.version) : '';
  const tools =
    healthJson.tools !== undefined && healthJson.tools !== null ? Number(healthJson.tools) : 0;
  const root = healthJson.root ? String(healthJson.root) : '';
  const webLeadEnabled = Boolean(healthJson.web_lead);

  if (Array.isArray(healthJson.tool_names)) {
    const toolSet = new Set(healthJson.tool_names.map((n) => String(n || '').trim()).filter(Boolean));
    const required = [...CORE_GEMLATCH_TOOLS, ...(requireDelegate ? DELEGATE_GEMLATCH_TOOLS : [])];
    const missingTools = required.filter((name) => !toolSet.has(name));
    const hasCodeContext = toolSet.has('code_context');
    const semverOk = testSemverAtLeast(version, minVersion);
    const webLeadBlocked = forbidWebLead && webLeadEnabled;
    const baseOk = statusOk && (!requireDelegate || delegate);
    const versionOk = baseOk && missingTools.length === 0 && semverOk && !webLeadBlocked;
    let reason = 'ok';
    if (!baseOk) reason = 'gateway_mismatch';
    else if (missingTools.length > 0) reason = 'capability_missing';
    else if (webLeadBlocked) reason = 'web_lead_unexpected';
    else if (!semverOk) reason = 'gateway_mismatch';
    return {
      ok: baseOk,
      reason,
      delegate,
      version,
      tools: tools || toolSet.size,
      root,
      version_ok: versionOk,
      capability_mode: 'tool_names',
      has_code_context: hasCodeContext,
      missing_tools: missingTools,
      web_lead_enabled: webLeadEnabled,
      web_lead_warning: webLeadEnabled,
    };
  }

  const versionOk =
    statusOk &&
    (!requireDelegate || delegate) &&
    tools >= minTools &&
    testSemverAtLeast(version, minVersion);
  const ok = statusOk && (!requireDelegate || delegate);
  return {
    ok,
    reason: ok ? 'ok' : 'gateway_mismatch',
    delegate,
    version,
    tools,
    root,
    version_ok: versionOk,
    capability_mode: 'legacy_count_only',
    has_code_context: false,
    missing_tools: [],
    web_lead_enabled: webLeadEnabled,
    web_lead_warning: webLeadEnabled,
  };
}

export function evaluateNgrokTunnels(tunnelsJson, { expectedUrl = '', targetPort = 3006 } = {}) {
  if (!tunnelsJson || !Array.isArray(tunnelsJson.tunnels)) {
    return { ok: false, reason: 'not_running', matched_public_url: '', matched_addr: '' };
  }
  if (tunnelsJson.tunnels.length === 0) {
    return { ok: false, reason: 'no_tunnels', matched_public_url: '', matched_addr: '' };
  }
  const port = Number(targetPort);
  const addrRe = new RegExp(`^(https?:\\/\\/)?(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}$`, 'i');
  const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
  const exp = normUrl(expectedUrl);

  let urlMatched = false;
  for (const t of tunnelsJson.tunnels) {
    const pub = normUrl(t?.public_url);
    const addr = String(t?.config?.addr || '').trim().replace(/\/+$/, '');
    const isUrlOk = !exp || pub === exp;
    if (isUrlOk) {
      urlMatched = true;
      if (addrRe.test(addr)) {
        return {
          ok: true,
          reason: 'ok',
          matched_public_url: String(t?.public_url || '').trim().replace(/\/+$/, ''),
          matched_addr: addr,
        };
      }
    }
  }
  return {
    ok: false,
    reason: exp && !urlMatched ? 'url_mismatch' : 'port_mismatch',
    matched_public_url: '',
    matched_addr: '',
  };
}

export async function runDoctor({
  configPath = '',
  timeoutMs = 1500,
  healthUrl = '',
  tunnelsUrl = '',
  cdpUrl = '',
  proxyHost = '',
  proxyPort = 0,
} = {}) {
  const cfgPath = resolveConfigPath(configPath);
  const configExists = existsSync(cfgPath);
  const cfg = configExists ? readJsonSafe(cfgPath) : null;

  let hasSecretKey = false;
  if (cfg && typeof cfg.keyFile === 'string' && cfg.keyFile.trim() && existsSync(cfg.keyFile)) {
    try {
      hasSecretKey = stripBom(readFileSync(cfg.keyFile, 'utf8')).trim().length > 0;
    } catch {
      hasSecretKey = false;
    }
  }
  const hasNgrokUrl = Boolean(cfg && typeof cfg.ngrokUrl === 'string' && cfg.ngrokUrl.trim());

  const gwPort = Number(cfg?.gatewayPort) || 3006;
  const cdpPort = Number(cfg?.cdpPort) || 9222;
  const pHost = proxyHost || (cfg?.proxyHost ? String(cfg.proxyHost) : '127.0.0.1');
  const pPort = Number(proxyPort) || Number(cfg?.proxyPort) || 7897;

  const effHealthUrl = healthUrl || `http://127.0.0.1:${gwPort}/health`;
  const effTunnelsUrl = tunnelsUrl || 'http://127.0.0.1:4040/api/tunnels';
  const effCdpUrl = cdpUrl || `http://127.0.0.1:${cdpPort}/json/version`;

  const [proxyOk, healthJson, tunnelsJson, cdpJson] = await Promise.all([
    probeTcp(pHost, pPort, timeoutMs),
    probeJson(effHealthUrl, timeoutMs),
    probeJson(effTunnelsUrl, timeoutMs),
    probeJson(effCdpUrl, timeoutMs),
  ]);

  const gwEval = evaluateGatewayHealth(healthJson, {
    requireDelegate: true,
    minTools: 14,
    minVersion: '0.7.2',
  });
  const gatewayOk = Boolean(healthJson && healthJson.status === 'ok');
  const gatewayDelegate = gwEval.delegate;
  const gatewayVersion = gwEval.version;
  const gatewayTools = gwEval.tools;
  const gatewayRoot = gwEval.root;
  const gatewayVersionOk = gwEval.version_ok;

  const ngrokEval = evaluateNgrokTunnels(tunnelsJson, {
    expectedUrl: hasNgrokUrl ? String(cfg.ngrokUrl).trim() : '',
    targetPort: gwPort,
  });
  const ngrokOk = ngrokEval.ok;

  const cdpOk = Boolean(cdpJson && cdpJson.Browser);
  const runnerLockState = inspectRunnerLockState(cfg?.keyFile || '');

  return {
    ok: configExists && hasSecretKey && hasNgrokUrl && gatewayVersionOk && ngrokOk && cdpOk,
    config_exists: configExists,
    has_secret_key: hasSecretKey,
    has_ngrok_url: hasNgrokUrl,
    proxy_ok: proxyOk,
    gateway_ok: gatewayOk,
    gateway_reason: gwEval.reason,
    gateway_version: gatewayVersion,
    gateway_tools: gatewayTools,
    gateway_delegate: gatewayDelegate,
    gateway_version_ok: gatewayVersionOk,
    gateway_capability_mode: gwEval.capability_mode,
    gateway_has_code_context: gwEval.has_code_context,
    gateway_missing_tools: gwEval.missing_tools,
    gateway_web_lead: gwEval.web_lead_enabled,
    gateway_root: gatewayRoot,
    ngrok_ok: ngrokOk,
    ngrok_reason: ngrokEval.reason,
    cdp_ok: cdpOk,
    runner_lock_state: runnerLockState,
  };
}
