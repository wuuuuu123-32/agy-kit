// 统一 CLI 封装：衔接 zero-pollution handoff 台账、doctor 体检与 run-gemlatch / run-swarm 派单。
import { createBatchLedger, formatBatchStatusSummary, loadBatchLedger, saveBatchLedger } from './batch-ledger.mjs';
import { packText } from './background-text.mjs';
import { modelPlan,calibration } from './model-policy.mjs';
import { relayControl, isolatedControl, inspectDesktop, waitDesktop, resolveRelayRoute, route, prepareDesktop, sendDesktop } from './desktop.mjs';
import { main as relayWatchMain } from './relay-watch.mjs';
import { compile as compileBrief } from './relay-brief.mjs';
import { loadAndCompileRawSpec, RawSpecError } from './relay-raw.mjs';
import { resolveTrustedAccountHash } from './relay-account.mjs';
import { submitAndWait as oneshotSubmitAndWait } from './relay-oneshot.mjs';
import { createLocalGeminiUiAdapter, probeLiveGeminiWindow } from './relay-win-ui.mjs';
import { executeRestrictedContinue, readTrustedPreferences } from './relay-ui.mjs';
import { journal as openRelayJournal } from './relay-journal.mjs';
import { locations as relayLocations } from './relay-scan.mjs';
import {
  scope as hostScope,
  status as hostStatus,
  attach as hostAttach,
  plan as hostPlan,
  control as hostControl,
  waitResult as hostWaitResult,
  withInlineMonitor,
  collect as hostCollect,
  rebind as hostRebind,
  prune as hostPrune,
  hostEvents as hostGetEvents,
  outbox as hostOutbox,
  ackOutbox as hostAckOutbox,
  checkContinue as hostCheckContinue,
} from './relay-host.mjs';
import {
  buildJobQaManifest,
  collectDesktopRelayJob,
  inspectDesktopRelayJob,
  observeDesktopRelayJob,
  peekDesktopRelayJob,
  prepareDesktopRelayJob,
  readDesktopRelayUnit,
  recordDesktopRelayRevision,
  runDesktopRelayDoctor,
} from './desktop-relay.mjs';
import { classifyErrorCode, loadJobMeta, makeJobId, validateSafeRelativeFiles } from './handoff.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, lstatSync, writeFileSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createHandoffJob,
  inspectJobStatus,
  listJobs,
  readJobResult,
  resolveConfigPath,
  resolveDefaultJobsDir,
  runDoctor,
  updateJobMeta,
} from './handoff.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function redactText(input, maxLen = 240) {
  let s = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '<email>');
  s = s.replace(/https?:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|io|dev)\S*/gi, '<ngrok-url>');
  s = s.replace(/(?:ghp_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{10,})/g, '<secret>');
  s = s.replace(/[A-Za-z]:\\(?:Users|Windows|Program Files|AppData)[^\s"',;)]*/gi, '<path>');
  s = s.replace(/\/(?:Users|home)\/[^\s"',;)]*/g, '<path>');
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

export function sanitizeDetail(raw) {
  if (raw == null) return { error_reason: '', detail: '', hint: '' };
  const rawStr = typeof raw === 'string' ? raw.trim() : JSON.stringify(raw);
  if (!rawStr) return { error_reason: '', detail: '', hint: '' };
  let errorReason = '';
  let hint = '';
  let parsed = null;
  try {
    parsed = typeof raw === 'object' ? raw : JSON.parse(rawStr);
  } catch {
    const start = rawStr.indexOf('{');
    const end = rawStr.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(rawStr.slice(start, end + 1)); } catch {}
    }
  }
  if (parsed && typeof parsed === 'object') {
    const cand = String(parsed.reason || parsed.error_reason || parsed.error || '').trim();
    if (/^[a-z0-9_.:-]{2,64}$/i.test(cand)) errorReason = cand;
    if (typeof parsed.hint === 'string' && parsed.hint.trim()) {
      hint = redactText(parsed.hint, 160);
    }
  }
  const detail = redactText(rawStr, 240);
  if (!errorReason && /^(quiet_proxy_unavailable|quiet_profile_busy|not_logged_in|model_option_missing|model_button_not_found|prepare_timeout)\b/i.test(detail)) {
    errorReason = detail.split(/[\s:]/)[0];
  }
  return { error_reason: errorReason, detail, hint };
}

function checkTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((done) => {
    const sock = net.createConnection({ host, port: Number(port) });
    let finished = false;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      try { sock.destroy(); } catch {}
      done(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

async function openAuthWindow(opts) {
  if (opts.focusMode) {
    return {
      ok: false,
      status: 'pending_auth',
      auth_state: 'auth_required',
      hint: '当前为专注/无人值守模式，已记录待登录状态，未弹出窗口',
    };
  }
  if (!opts.confirmUi) {
    return {
      ok: false,
      status: 'confirmation_required',
      pending_auth: true,
      auth_state: 'auth_required',
      hint: '该命令会弹出可见 Chrome 登录窗口，仅限人工在终端执行：加 --confirm-ui 确认',
    };
  }
  const cfgPath = resolveConfigPath(opts.configPath || '');
  if (!cfgPath || !existsSync(cfgPath)) {
    return { ok: false, status: 'config_missing', hint: '未找到 gemlatch-web config.json' };
  }
  const cfg = JSON.parse(stripBom(readFileSync(cfgPath, 'utf8')));
  const chromeExe = cfg.chromeExe || '';
  const profileDir = cfg.chromeProfileDir || '';
  const proxyHost = cfg.proxyHost || '127.0.0.1';
  const proxyPort = Number(cfg.proxyPort || 0);
  if (!chromeExe || !existsSync(chromeExe)) {
    return { ok: false, status: 'chrome_missing', hint: 'config.json 中的 chromeExe 不存在' };
  }
  if (!profileDir || !existsSync(profileDir)) {
    return { ok: false, status: 'profile_missing', hint: 'config.json 中的 chromeProfileDir 不存在' };
  }
  if (proxyPort > 0) {
    const proxyOk = await checkTcpPort(proxyHost, proxyPort);
    if (!proxyOk) {
      return { ok: false, status: 'proxy_unavailable', hint: '本地代理端口不可达，请先启动代理' };
    }
  }
  const canon = resolve(profileDir).replace(/\\+$/, '');
  const escaped = canon.replace(/'/g, "''");
  const psCheck = `$p='${escaped}'; $re=[regex]::Escape($p); @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/','\\').Replace('"','') -match "(?:^|\\s)--user-data-dir=$re\\\\?(?:\\s|$)" }).Count`;
  const busyRes = spawnSync(resolveShellExe(), ['-NoProfile', '-Command', psCheck], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  const busyCount = Number(String(busyRes.stdout || '').trim());
  if (Number.isFinite(busyCount) && busyCount > 0) {
    return { ok: false, status: 'profile_busy', hint: '专用 Chrome 配置正在运行中，请先关闭后重试' };
  }
  const launchArgs = [
    `--user-data-dir=${canon}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (proxyPort > 0) {
    launchArgs.push(`--proxy-server=http://${proxyHost}:${proxyPort}`);
    launchArgs.push('--proxy-bypass-list=localhost;127.0.0.1;<local>');
  }
  launchArgs.push('https://gemini.google.com/app?hl=en');
  const child = spawn(chromeExe, launchArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { ok: true, status: 'auth_window_opened', profile_ready: true };
}

function psSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function psStringArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return '@()';
  return `@(${arr.map((v) => psSingleQuote(v)).join(',')})`;
}

function resolveShellExe() {
  return process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
}

function buildPsCommand(meta, opts = {}) {
  const isSwarm = meta.mode === 'swarm';
  const scriptPath = join(__dirname, isSwarm ? 'run-swarm.ps1' : 'run-gemlatch.ps1');
  const params = [];

  if (opts.configPath) params.push(`-ConfigPath ${psSingleQuote(resolve(opts.configPath))}`);
  params.push(`-Root ${psSingleQuote(meta.workdir)}`);

  if(meta.backend==='background') params.push('-BackgroundText');
  if (isSwarm) {
    params.push(`-BatchFile ${psSingleQuote(meta.manifest_file)}`);
    if (meta.max_parallel) params.push(`-MaxParallel ${Number(meta.max_parallel)}`);
    if (opts.webModel) params.push(`-WebModel ${psSingleQuote(opts.webModel)}`);
    if (opts.noStopOnError) params.push('-NoStopOnError');
  } else {
    params.push(`-PromptFile ${psSingleQuote(meta.task_file)}`);
    params.push(`-OutFile ${psSingleQuote(meta.out_file)}`);
    if (meta.backend!=='background' && Array.isArray(opts.contextFiles) && opts.contextFiles.length > 0) {
      params.push(`-ContextFile ${psStringArray(opts.contextFiles)}`);
    }
    if (opts.minChars) params.push(`-MinChars ${Number(opts.minChars)}`);
    if (Array.isArray(opts.requiredSection) && opts.requiredSection.length > 0) {
      params.push(`-RequiredSection ${psStringArray(opts.requiredSection)}`);
    }
    if (opts.webModel) params.push(`-WebModel ${psSingleQuote(opts.webModel)}`);
    if (opts.keepChat) params.push('-KeepChat');
    if (opts.allowTextSentinel) params.push('-AllowTextSentinel');
    if (opts.noProgressMs) params.push(`-NoProgressMs ${Math.max(3000, Number(opts.noProgressMs) || 90000)}`);
    if (opts.firstTextMs) params.push(`-FirstTextTimeoutMs ${Math.max(3000, Number(opts.firstTextMs) || 150000)}`);
    if (opts.stallMs) params.push(`-StallTimeoutMs ${Math.max(3000, Number(opts.stallMs) || 90000)}`);
    if (opts.browserMode) params.push(`-BrowserMode ${psSingleQuote(opts.browserMode)}`);
  }

  const command = `& ${psSingleQuote(scriptPath)} ${params.join(' ')}`;
  const preview = `${isSwarm ? 'run-swarm.ps1' : 'run-gemlatch.ps1'} ${params.join(' ')}`;
  return { command, preview };
}

function parseLastJsonLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try {
        return JSON.parse(lines[i]);
      } catch {}
    }
  }
  return null;
}

export function formatShortReceipt(res) {
  if (!res || typeof res !== 'object') return res;
  const maxBytes = res.ok === false ? 4095 : 1023; // CLI 末尾另有换行
  const job = res.job_id || res.job?.job_id || res.jobId || (typeof res.job === 'string' ? res.job : null);
  const status = res.status || res.state || res.job?.status || null;
  const reason = res.error || res.reason || res.error_reason || res.error_code || res.job?.error_reason;
  const recovery = classifyErrorCode(status, typeof reason === 'string' ? reason : reason?.code);
  const action = res.next_action || res.job?.next_action || recovery?.action;
  const blocked = Boolean(res.neverRedispatch || res.never_redispatch || res.forbid_redispatch ||
    res.job?.forbid_redispatch || res.exit_code === 22 || res.job?.exit_code === 22 ||
    action === 'forbid_redispatch' || recovery?.code === 'send_unknown');
  const rawError = typeof reason === 'string' ? reason : reason?.code || reason?.message;
  const error = rawError ? redactText(rawError, 240) : null;
  const base = {
    ok: Boolean(res.ok),
    job: typeof job === 'string' ? job : null,
    status: typeof status === 'string' ? status : null,
    backend: res.backend || res.job?.backend || null,
    mode: res.mode || res.job?.mode || null,
    monitor: res.monitor || null,
    watch_state: res.watch_state || null,
    total: res.total_units ?? res.totalUnits ?? res.unit_count ?? res.total ?? null,
    received: res.received_units ?? res.receivedUnits ?? null,
    format_ok: res.format_ok_units ?? res.formatOkUnits ?? res.formatOk ?? null,
    promoted: res.promoted_units ?? res.promotedUnits ?? null,
    retrieved: res.retrieved_units ?? res.retrievedUnits ?? null,
    failed: res.failed_units ?? res.failedUnits ?? res.failed ?? null,
    content_verified: false,
    reused: Boolean(res.reused || res.reusedJob),
    relay_cleaned: res.relay_cleaned ?? res.relayCleaned ?? null,
    error,
    never_redispatch: blocked,
    truncated: Boolean(rawError && String(rawError).length > 240),
  };
  if (typeof action === 'string' && /^[a-z_]{1,64}$/.test(action)) base.next_action = action;
  if (res.can_recover === true || res.job?.can_recover === true) base.can_recover = true;
  if (res.trigger_text && !res.reused && !res.reusedJob) base.trigger = res.trigger_text;
  if (res.resume_trigger_text) base.resume_trigger = res.resume_trigger_text;
  let encoded = JSON.stringify(base);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return base;
  base.truncated = true;
  if (base.error) base.error = String(base.error).slice(0, 120);
  if (base.trigger) delete base.trigger;
  if (base.resume_trigger) delete base.resume_trigger;
  encoded = JSON.stringify(base);
  if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return base;
  return {
    ok: Boolean(res.ok),
    job: base.job && /^[a-z0-9_-]{1,128}$/i.test(base.job) ? base.job : null,
    status: base.status && /^[a-z0-9_-]{1,64}$/i.test(base.status) ? base.status : null,
    error: base.error ? base.error.slice(0, 60) : null,
    next_action: base.next_action,
    can_recover: base.can_recover,
    never_redispatch: blocked,
    content_verified: false,
    truncated: true,
  };
}

export function prepareFromOptions(opts = {}) {
  const backend = opts.watch ? route({ ...opts, preferDesktopV2: true }) : route(opts);
  let prompt = opts.prompt || '';
  if (!prompt && opts.promptFile) {
    prompt = stripBom(readFileSync(resolve(opts.promptFile), 'utf8'));
  }
  let tasks = opts.tasks || null;
  if (!tasks && opts.tasksFile) {
    tasks = JSON.parse(stripBom(readFileSync(resolve(opts.tasksFile), 'utf8')));
  }
  const mode = opts.mode || (tasks ? 'swarm' : 'single');
  const jobsDir = opts.jobsDir
    ? resolve(opts.jobsDir)
    : resolveDefaultJobsDir(opts.configPath || '', opts.workdir || '.');
  const selection = modelPlan({ ...opts, prompt, tasks, model: opts.model || opts.webModel }, backend === 'background' ? 'web' : backend);

  if (backend === 'desktop') {
    const useV2 = Boolean(opts.watch || opts.v2 || opts.outFile || opts.minChars || (opts.requiredSection && opts.requiredSection.length > 0));
    if (useV2) {
      const resV2 = prepareDesktopRelayJob({
        workdir: opts.workdir || process.cwd(),
        jobsDir,
        prompt,
        outputType: opts.outputType || 'md',
        outFile: opts.outFile || '',
        contextFiles: validateSafeRelativeFiles(opts.contextFiles),
        minChars: Number(opts.minChars) || 0,
        requiredSection: opts.requiredSection || [],
        accountHash: opts.accountHash || '',
        keepRelay: Boolean(opts.keepRelay || opts.watch),
        dryRun: Boolean(opts.dryRun),
        forceNew: Boolean(opts.forceNew),
      });
      return { meta: resV2.job, jobsDir, v2Result: resV2 };
    }
    const meta = prepareDesktop({ ...opts, prompt, selection }, makeJobId(), jobsDir, validateSafeRelativeFiles(opts.contextFiles));
    return { meta, jobsDir };
  }
  if (backend === 'background') {
    prompt = packText(prompt, opts.workdir || '.', validateSafeRelativeFiles(opts.contextFiles));
  }
  const meta = createHandoffJob({
    backend,
    selection,
    workdir: opts.workdir || process.cwd(),
    prompt,
    contextFiles: opts.contextFiles || [],
    outFile: opts.outFile || '',
    mode,
    template: opts.template || 'review',
    tasks,
    maxParallel: opts.maxParallel || 1,
    jobsDir,
    configPath: opts.configPath || '',
  });
  return { meta, jobsDir };
}

export async function startWatchForV2(v2Result, jobsDir) {
  const root = String(v2Result?.job?.desktop_root || process.env.AGY_DESKTOP_ROOT || '').trim();
  try {
    const status = await relayWatchMain(['start', v2Result.job_id, resolve(jobsDir), resolve(root)]);
    const ready = status?.monitor === 'live' || status?.state === 'format_ready';
    if (!ready) {
      return {
        ok: false,
        job_id: v2Result.job_id,
        job: v2Result.job,
        backend: 'desktop',
        mode: v2Result.mode,
        status: 'check_monitor',
        state: 'check_monitor',
        monitor: status?.monitor || 'offline',
        neverRedispatch: true,
        reused: Boolean(v2Result.reused),
      };
    }
    return {
      ok: true,
      dry_run: false,
      submitted: false,
      status: status.state || v2Result.status,
      watch_state: status.state,
      monitor: status.monitor,
      revision: status.revision,
      backend: 'desktop',
      mode: v2Result.mode,
      unit_count: v2Result.unit_count,
      relay_dir: v2Result.relay_dir,
      trigger_text: (!v2Result.reused && status.state === 'await_trigger') ? v2Result.trigger_text : '',
      warnings: v2Result.warnings || [],
      reused: Boolean(v2Result.reused),
      watch_reused: Boolean(status.reused),
      content_verified: false,
      promoted_by_monitor: false,
      job: v2Result.job,
    };
  } catch (err) {
    return {
      ok: false,
      job_id: v2Result.job_id,
      job: v2Result.job,
      backend: 'desktop',
      mode: v2Result.mode,
      status: 'check_monitor',
      state: 'check_monitor',
      reason: err?.message || 'watch_start_failed',
      neverRedispatch: true,
      reused: Boolean(v2Result.reused),
    };
  }
}

export function runDelegate(opts = {}) {
  const { meta, jobsDir, v2Result } = prepareFromOptions(opts);
  if (v2Result) {
    return {
      ok: true,
      dry_run: Boolean(opts.dryRun),
      submitted: false,
      status: v2Result.status,
      backend: 'desktop',
      mode: v2Result.mode,
      unit_count: v2Result.unit_count,
      relay_dir: v2Result.relay_dir,
      trigger_text: v2Result.reused ? '' : v2Result.trigger_text,
      warnings: v2Result.warnings || [],
      reused: Boolean(v2Result.reused),
      job: v2Result.job,
    };
  }
  if(meta.backend==='desktop') {
    if(opts.dryRun) return {ok:true,dry_run:true,job:meta};
    updateJobMeta(meta.job_id,{status:'dispatching'},jobsDir);
    const start=performance.now();
    const status=sendDesktop(meta);
    const job=updateJobMeta(meta.job_id,{status,duration_ms:Math.round(performance.now()-start)},jobsDir);
    return {ok:['restart_pending','queued','submitted','awaiting_user'].includes(status),submitted:status==='submitted',status,job};
  }
  const { command, preview } = buildPsCommand(meta, {
    configPath: opts.configPath ? resolveConfigPath(opts.configPath) : '',
    contextFiles: opts.contextFiles || [],
    minChars: opts.minChars || (meta.backend==='background'?1:undefined),
    requiredSection: opts.requiredSection || [],
    webModel: meta.model_sticky ? 'KeepLight' : meta.model,
    keepChat: Boolean(opts.keepChat),
    allowTextSentinel: Boolean(opts.allowTextSentinel),
    noStopOnError: Boolean(opts.noStopOnError),
  });

  if (opts.dryRun) {
    const updated = updateJobMeta(meta.job_id, { status: 'dry_run', exit_code: 0 }, jobsDir);
    return {
      ok: true,
      dry_run: true,
      job: updated,
      command_preview: preview,
    };
  }

  updateJobMeta(meta.job_id, { status: 'running' }, jobsDir);
  const psScript = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const shellExe = resolveShellExe();
  const proc = spawnSync(
    shellExe,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      windowsHide: true,
      cwd: meta.workdir,
      timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 600000,
    }
  );

  const parsed = parseLastJsonLine(proc.stdout);
  const exitCode = parsed && typeof parsed.exit_code === 'number' ? parsed.exit_code : proc.status ?? 99;
  const ok = Boolean(parsed ? parsed.ok : exitCode === 0);
  const status = parsed?.status || (ok ? 'completed' : 'delegate_failed');
  const stage = parsed?.stage || (ok ? 'verified' : (exitCode === 22 ? 'needs_review' : 'prepared'));
  const reportPath = parsed?.summary_path || parsed?.report_path || null;
  const metaPath = parsed?.meta_path || null;
  const diagSource = !ok ? (parsed?.detail || parsed?.error || parsed?.extract_reason || parsed?.reason || proc.stderr || '') : '';
  const diag = diagSource ? sanitizeDetail(diagSource) : { error_reason: '', detail: '', hint: '' };

  const metaPatch = {
    status,
    stage,
    clicked: parsed?.clicked !== undefined ? Boolean(parsed.clicked) : (exitCode === 22 ? true : meta.clicked),
    exit_code: exitCode,
    report_path: reportPath,
    meta_path: metaPath,
    batch_id: parsed?.batch_id || meta.batch_id,
    duration_ms: parsed?.duration_ms,
    elapsed_ms: parsed?.elapsed_ms ?? parsed?.duration_ms ?? null,
    extract_exit: parsed?.extract_exit ?? null,
    extract_reason: parsed?.extract_reason || '',
    detail_reason: parsed?.detail_reason || '',
    last_confirmed_stage: parsed?.last_confirmed_stage || '',
    first_text_ms: parsed?.first_text_ms ?? null,
    last_text_ms: parsed?.last_text_ms ?? null,
    last_progress_ms: parsed?.last_progress_ms ?? null,
    can_recover: Boolean(parsed?.can_recover),
    forbid_redispatch: parsed?.forbid_redispatch !== undefined ? Boolean(parsed.forbid_redispatch) : (exitCode === 22),
    next_action: parsed?.next_action || '',
    cleanup_skipped_reason: parsed?.cleanup_skipped_reason || '',
    succeeded: parsed?.succeeded,
    failed: parsed?.failed,
  };
  if (diag.error_reason) metaPatch.error_reason = diag.error_reason;
  if (diag.detail) metaPatch.detail = diag.detail;
  const updated = updateJobMeta(meta.job_id, metaPatch, jobsDir);

  const result = {
    ok,
    dry_run: false,
    exit_code: exitCode,
    status,
    stage,
    job: updated,
    report_path: reportPath,
    meta_path: metaPath,
    extract_exit: parsed?.extract_exit ?? null,
    extract_reason: parsed?.extract_reason || '',
    detail_reason: parsed?.detail_reason || '',
    last_confirmed_stage: parsed?.last_confirmed_stage || '',
    first_text_ms: parsed?.first_text_ms ?? null,
    last_text_ms: parsed?.last_text_ms ?? null,
    effective_budgets: parsed?.effective_budgets || null,
    last_progress_ms: parsed?.last_progress_ms ?? null,
    can_recover: Boolean(parsed?.can_recover),
    forbid_redispatch: parsed?.forbid_redispatch !== undefined ? Boolean(parsed.forbid_redispatch) : (exitCode === 22),
    next_action: parsed?.next_action || '',
  };
  if (diag.error_reason) result.error_reason = diag.error_reason;
  if (diag.detail) result.detail = diag.detail;
  if (diag.hint) result.hint = diag.hint;
  return result;
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args.shift() || '';
  const opts = {
    contextFiles: [],
    requiredSection: [],
  };
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    const nextVal = () => {
      if (eq >= 0) return token.slice(eq + 1);
      if (i + 1 >= args.length) throw new Error(`参数 --${key} 缺少值`);
      i += 1;
      return args[i];
    };

    switch (key) {
      case 'wait-ms': opts.waitMs=Number(nextVal()); break;
      case 'backend': opts.backend=nextVal(); break;
      case 'foreground-policy': opts.foregroundPolicy=nextVal(); break;
      case 'output-type': opts.outputType=nextVal(); break;
      case 'model': opts.model=nextVal(); break;
      case 'local-only': opts.localOnly=true; break;
      case 'v2': opts.v2 = true; break;
      case 'watch': opts.watch = true; break;
      case 'hosted': opts.hosted = true; break;
      case 'binding': opts.binding = nextVal(); break;
      case 'timeout-ms': opts.timeoutMs = Number(nextVal()); break;
      case 'dedupe-key': opts.dedupeKey = nextVal(); break;
      case 'max-age-ms': opts.maxAgeMs = Number(nextVal()); break;
      case 'start': opts.start = true; break;
      case 'inline-host': opts.inlineHost = true; break;
      case 'live-ui': opts.liveUi = true; break;
      case 'live-probe': opts.liveProbe = true; break;
      case 'note': opts.note = nextVal(); break;
      case 'short': opts.short = true; break;
      case 'confirm-read': opts.confirmRead = true; break;
      case 'policy': opts.policy = nextVal(); break;
      case 'account-hash': opts.accountHash = nextVal(); break;
      case 'keep-relay': opts.keepRelay = true; break;
      case 'force-new': opts.forceNew = true; break;
      case 'job': opts.jobId = nextVal(); break;
      case 'unit': opts.unitId = nextVal(); break;
      case 'config':
        opts.configPath = nextVal();
        break;
      case 'workdir':
        opts.workdir = nextVal();
        break;
      case 'prompt':
        opts.prompt = nextVal();
        break;
      case 'prompt-file':
        opts.promptFile = nextVal();
        break;
      case 'tasks-file':
        opts.tasksFile = nextVal();
        break;
      case 'mode':
        opts.mode = nextVal();
        break;
      case 'context-file':
        opts.contextFiles.push(nextVal());
        break;
      case 'out':
        opts.outFile = nextVal();
        break;
      case 'max-parallel':
        opts.maxParallel = Number(nextVal());
        break;
      case 'template':
        opts.template = nextVal();
        break;
      case 'jobs-dir':
        opts.jobsDir = nextVal();
        break;
      case 'limit':
        opts.limit = Number(nextVal());
        break;
      case 'max-chars':
        opts.maxChars = Number(nextVal());
        break;
      case 'min-chars':
        opts.minChars = Number(nextVal());
        break;
      case 'required-section':
        opts.requiredSection.push(nextVal());
        break;
      case 'web-model':
        opts.webModel = nextVal();
        break;
      case 'dry-run':
        opts.dryRun = true;
        break;
      case 'keep-chat':
        opts.keepChat = true;
        break;
      case 'allow-text-sentinel':
        opts.allowTextSentinel = true;
        break;
      case 'no-stop-on-error':
        opts.noStopOnError = true;
        break;
      case 'confirm-ui':
        opts.confirmUi = true;
        break;
      case 'focus-mode':
        opts.focusMode = true;
        break;
      case 'spec':
        opts.specFile = nextVal();
        break;
      case 'raw-spec':
        opts.rawSpecFile = nextVal();
        break;
      case 'ledger':
        opts.ledgerFile = nextVal();
        break;
      case 'concurrency':
        opts.concurrency = Number(nextVal());
        break;
      case 'timeout-sec':
        opts.timeoutSec = Number(nextVal());
        break;
      case 'no-progress-ms':
        opts.noProgressMs = Number(nextVal());
        break;
      case 'first-text-ms':
        opts.firstTextMs = Number(nextVal());
        break;
      case 'stall-ms':
        opts.stallMs = Number(nextVal());
        break;
      case 'browser-mode': {
        const bm = String(nextVal() || '').trim().toLowerCase();
        if (bm !== 'headless' && bm !== 'minimized') throw new Error(`无效 --browser-mode: ${bm}（仅支持 headless 或 minimized）`);
        opts.browserMode = bm;
        break;
      }
      case 'reason':
        opts.reason = nextVal();
        break;
      default:
        throw new Error(`未知参数: --${key}`);
    }
  }
  return { command, positional, opts };
}

// 按可信台账路由只读恢复：desktop 走桌面只读恢复，web/background 走 -RecoverFromReport -KeepChat。
async function recoverWebJob(meta, dir, opts = {}) {
  const recPath = meta.meta_path || meta.report_path || '';
  if (!recPath || !existsSync(recPath)) {
    return {
      ok: false,
      job_id: meta.job_id,
      stage: 'needs_review',
      status: 'needs_review',
      reason: 'recover_file_not_found',
      can_recover: false,
      next_action: 'manual_review',
    };
  }
  const scriptPath = join(__dirname, 'run-gemlatch.ps1');
  const params = [`-RecoverFromReport ${psSingleQuote(recPath)}`, '-KeepChat'];
  if (opts.configPath) params.push(`-ConfigPath ${psSingleQuote(resolveConfigPath(opts.configPath))}`);
  if (meta.workdir) params.push(`-Root ${psSingleQuote(meta.workdir)}`);
  const command = `& ${psSingleQuote(scriptPath)} ${params.join(' ')}`;
  const psScript = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const proc = spawnSync(resolveShellExe(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    cwd: meta.workdir || process.cwd(),
    timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 240000,
  });
  const parsed = parseLastJsonLine(proc.stdout);
  const exitCode = parsed && typeof parsed.exit_code === 'number' ? parsed.exit_code : proc.status ?? 22;
  const ok = Boolean(parsed ? parsed.ok : exitCode === 0);
  const stage = parsed?.stage || (ok ? 'verified' : 'needs_review');
  const status = parsed?.status || (ok ? 'completed' : 'needs_review');
  const reason = parsed?.extract_reason || parsed?.reason || status;
  updateJobMeta(meta.job_id, {
    status,
    stage,
    exit_code: exitCode,
    extract_exit: parsed?.extract_exit ?? null,
    extract_reason: parsed?.extract_reason || '',
    elapsed_ms: parsed?.elapsed_ms ?? parsed?.duration_ms ?? null,
    last_progress_ms: parsed?.last_progress_ms ?? null,
    can_recover: Boolean(parsed?.can_recover),
    next_action: parsed?.next_action || (ok ? 'none' : 'manual_review'),
    cleanup_skipped_reason: parsed?.cleanup_skipped_reason || 'recover_preserve_chat',
  }, dir);
  return {
    ok,
    job_id: meta.job_id,
    backend: meta.backend || 'web',
    exit_code: exitCode,
    stage,
    status,
    reason,
    extract_exit: parsed?.extract_exit ?? null,
    last_progress_ms: parsed?.last_progress_ms ?? null,
    can_recover: Boolean(parsed?.can_recover),
    next_action: parsed?.next_action || (ok ? 'none' : 'manual_review'),
    out_file: parsed?.out_file || meta.out_file || '',
    cleanup_skipped_reason: parsed?.cleanup_skipped_reason || 'recover_preserve_chat',
  };
}

// 只复读已知任务。桌面与网页严格分流，每次提取前后保持只读。
async function recover(id,dir,ms,maxChars,opts={}){
  const review={ok:false,status:'needs_review'};
  const initial=loadJobMeta(id,dir);
  if(initial && initial.job_id===id && (!initial.backend || initial.backend==='web' || initial.backend==='background')){
    return await recoverWebJob(initial,dir,opts);
  }
  const root=process.env.AGY_DESKTOP_ROOT;
  if(!root||!Number.isSafeInteger(ms)||ms<0||ms>60000)return review;
  const end=Date.now()+ms;
  let identity;
  function current(){
    const m=loadJobMeta(id,dir);
    if(!m||m.job_id!==id||m.backend!=='desktop'||!['submitted','queued'].includes(m.status)||
       m.handoff_dir!==resolve(root,id)||!['md','docx','xlsx'].some(ext=>m.out_file===resolve(root,id,'output','result.'+ext))||
       ['STOP','EXIT.json','RESTART.json'].some(n=>existsSync(join(root,n))))return false;
    const key=JSON.stringify([m.receipt_hash,m.created_at,m.out_file,m.status]);
    identity??=key;
    if(key!==identity||!Number.isFinite(Date.parse(m.created_at)))return false;
    return m;
  }
  try{
    for(;;){
      const m=current();
      if(!m)return review;
      const receipt=join(m.handoff_dir,'DONE.json');
      if(existsSync(receipt)&&existsSync(m.out_file)){
        if([receipt,m.out_file].some(p=>lstatSync(p).mtimeMs+1000<Date.parse(m.created_at)))return review;
        const result=inspectDesktop(m,true,maxChars);
        if(!current())return review;
        if(result.ready&&result.status==='artifact_verified'){
          const {bytes,sha256,content,truncated}=result;
          return {ok:true,job_id:id,status:result.status,bytes,sha256,content,truncated};
        }
        return review;
      }
      const left=end-Date.now();
      if(left<=0)return review;
      await new Promise(done=>setTimeout(done,Math.min(500,left)));
    }
  }catch{return review;}
}

function runBatchWrapper(opts) {
  const ledgerPath = resolve(opts.ledgerFile);
  const workdir = resolve(opts.workdir || process.cwd());
  const scriptPath = join(__dirname, 'run-background-batch.ps1');
  const params = [`-LedgerFile ${psSingleQuote(ledgerPath)}`, `-Root ${psSingleQuote(workdir)}`];
  if (opts.configPath) params.push(`-ConfigPath ${psSingleQuote(resolveConfigPath(opts.configPath))}`);
  if (opts.concurrency) params.push(`-Concurrency ${Math.min(4, Math.max(1, Number(opts.concurrency) || 1))}`);
  if (opts.timeoutSec) params.push(`-TimeoutSec ${Math.max(10, Number(opts.timeoutSec) || 1800)}`);
  if (opts.noProgressMs) params.push(`-NoProgressMs ${Math.max(3000, Number(opts.noProgressMs) || 90000)}`);
  if (opts.firstTextMs) params.push(`-FirstTextTimeoutMs ${Math.max(3000, Number(opts.firstTextMs) || 150000)}`);
  if (opts.stallMs) params.push(`-StallTimeoutMs ${Math.max(3000, Number(opts.stallMs) || 90000)}`);
  if (opts.browserMode) params.push(`-BrowserMode ${psSingleQuote(opts.browserMode)}`);
  if (opts.webModel) params.push(`-WebModel ${psSingleQuote(opts.webModel)}`);
  if (opts.keepChat) params.push('-KeepChat');
  if (opts.dryRun) params.push('-DryRun');

  const command = `& ${psSingleQuote(scriptPath)} ${params.join(' ')}`;
  const psScript = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const timeoutMs = (Math.max(60, Number(opts.timeoutSec) || 1800) + 60) * 1000;
  const proc = spawnSync(resolveShellExe(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    cwd: workdir,
    timeout: timeoutMs,
  });
  const parsed = parseLastJsonLine(proc.stdout);
  if (parsed) return parsed;
  return {
    ok: false,
    exit_code: proc.status ?? 99,
    status: 'batch_wrapper_error',
    reason: sanitizeDetail(proc.stderr || proc.stdout || 'empty_output').detail || 'batch_wrapper_error',
  };
}

export function resolveHostedContext(opts, jobsDir, specAccountHash = '') {
  const root = String(process.env.AGY_DESKTOP_ROOT || '').trim();
  if (!root) {
    const err = Error('desktop_root_missing');
    err.code = 'desktop_root_missing';
    throw err;
  }
  const { accountHash, source } = resolveTrustedAccountHash({
    explicit: opts.accountHash || '',
    specAccount: specAccountHash || '',
  });
  const work = resolve(opts.workdir || process.cwd());
  const jobsAbs = resolve(jobsDir);
  const rootAbs = resolve(root);
  const sc = hostScope(jobsAbs, rootAbs, work, accountHash);
  return { sc, accountSource: source, jobsDir: jobsAbs, root: rootAbs, workdir: work };
}

function resolveHostedScope(opts, jobsDir, specAccountHash = '') {
  return resolveHostedContext(opts, jobsDir, specAccountHash).sc;
}

function guardHostedPlan(opts, spec = null) {
  if (opts.hosted && opts.watch) {
    return { ok: false, status: 'param_conflict', reason: 'param_conflict', error: 'hosted 与 watch 不能同时启用', neverRedispatch: true };
  }
  if (opts.localOnly || spec?.localOnly || spec?.local_only) {
    return { ok: false, status: 'local_only_blocked', reason: 'local_only_blocked', error: 'local_only 禁止写入接力目录或云端派单', neverRedispatch: true };
  }
  const routeCheck = resolveRelayRoute({ ...opts, backend: opts.backend || 'desktop', hosted: true });
  if (!routeCheck.ok) {
    return { ok: false, status: routeCheck.code, reason: routeCheck.code, error: routeCheck.reason, neverRedispatch: true };
  }
  return {
    ok: true,
    planOpts: {
      dryRun: Boolean(opts.dryRun || spec?.dryRun || spec?.dry_run),
      localOnly: false,
    },
  };
}

function buildDaemonCommand(jobsAbs, rootAbs, workAbs) {
  const hostScript = join(__dirname, 'relay-host.mjs');
  return `node "${hostScript}" serve "${jobsAbs}" "${rootAbs}" "${workAbs}" --auto-continue`;
}

function clampHostReceipt(res) {
  const line = JSON.stringify(res);
  if (Buffer.byteLength(line, 'utf8') <= 1024) return res;
  return formatShortReceipt(res);
}

async function handleHostCommand(action, positional, opts, jobsDir) {
  if (!action) throw new Error('用法: gemlatch-cli.mjs host <info|ensure|health|plan|oneshot|continue|attach|status|sent|ended|follow|await|collect|stop|rebind|prune|outbox|outbox-ack|check-continue|events> [选项]');
  if (opts.watch) {
    return { ok: false, status: 'param_conflict', reason: 'param_conflict', error: 'hosted 与 watch 不能同时启用', neverRedispatch: true };
  }
  let ctx;
  if (opts.inlineHost && (!['oneshot','await'].includes(action) || opts.start ||
      (action==='await'&&(opts.liveUi||opts.localOnly||opts.dryRun)))) {
    return {ok:false,reason:'param_conflict',neverRedispatch:true};
  }
  let preSpec = null;
  if (opts.specFile && opts.rawSpecFile) {
    return { ok: false, status: 'param_conflict', reason: 'param_conflict', error: '--spec 与 --raw-spec 不能同时指定', neverRedispatch: true };
  }
  if ((action === 'plan' || action === 'oneshot') && (opts.specFile || opts.rawSpecFile)) {
    try {
      preSpec = opts.rawSpecFile
        ? loadAndCompileRawSpec(resolve(opts.rawSpecFile), { workdir: opts.workdir || '' }).spec
        : JSON.parse(stripBom(readFileSync(resolve(opts.specFile), 'utf8')));
    } catch (err) {
      if (err instanceof RawSpecError) return { ...err.toSafeJSON(), neverRedispatch: true };
      return { ok: false, status: 'invalid_spec', reason: 'invalid_spec', neverRedispatch: true };
    }
    const g = guardHostedPlan({ ...opts, hosted: true }, preSpec);
    if (!g.ok) return g;
  }
  try {
    ctx = resolveHostedContext(opts, jobsDir, preSpec?.account_hash || '');
  } catch (err) {
    const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'scope_invalid';
    return { ok: false, status: code, reason: code, neverRedispatch: true };
  }
  const { sc, accountSource, jobsDir: jobsAbs, root: rootAbs, workdir: workAbs } = ctx;
  const id = opts.jobId || positional[1] || '';
  const daemonCommand = buildDaemonCommand(jobsAbs, rootAbs, workAbs);
  const supervisorScript = join(__dirname, 'serve-host.ps1');
  try {
    switch (action) {
      case 'info': {
        let h = { ok: false, host: 'offline', pid: null, lastBeat: null };
        try { h = hostStatus(sc); } catch {}
        return clampHostReceipt({
          ok: true,
          host: h.host,
          pid: h.pid ?? null,
          lastBeat: h.lastBeat ?? null,
          accountSource,
          jobsDir: jobsAbs,
          root: rootAbs,
          workdir: workAbs,
          supervisorScript,
          daemonCommand,
        });
      }
      case 'ensure': {
        let h = { ok: false, host: 'offline', pid: null, lastBeat: null };
        try { h = hostStatus(sc); } catch {}
        if (h.host === 'busy') return {...h,neverRedispatch:true};
        if (h.host === 'live') {
          return clampHostReceipt({
            ok: true,
            host: 'live',
            reused: true,
            pid: h.pid ?? null,
            lastBeat: h.lastBeat ?? null,
            accountSource,
          });
        }
        if (!opts.start) {
          return clampHostReceipt({
            ok: false,
            host: 'offline',
            action: 'start_daemon_required',
            accountSource,
            daemonCommand,
            supervisorScript,
            neverRedispatch: true,
          });
        }
        const hostScript = join(__dirname, 'relay-host.mjs');
        const child = spawn(process.execPath, [hostScript, 'serve', jobsAbs, rootAbs, workAbs, '--auto-continue'], {
          cwd: workAbs,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
          env: { ...process.env, AGY_ACCOUNT_HASH: sc.account },
        });
        let spawnFailed = false;
        child.once('error', () => { spawnFailed = true; });
        child.unref();
        await new Promise((r) => setTimeout(r, 400));
        if (spawnFailed) {
          return { ok: false, host: 'offline', reason: 'spawn_failed', neverRedispatch: true };
        }
        let firstBeat = null;
        let lastPid = null;
        const deadline = Date.now() + 14000;
        while (Date.now() < deadline) {
          try {
            const cur = hostStatus(sc);
            if (cur.host === 'live') {
              lastPid = cur.pid;
              if (firstBeat === null) firstBeat = cur.lastBeat;
              else if (cur.lastBeat > firstBeat) {
                return clampHostReceipt({
                  ok: true,
                  host: 'live',
                  reused: false,
                  pid: lastPid,
                  lastBeat: cur.lastBeat,
                  accountSource,
                });
              }
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 700));
        }
        return { ok: false, host: 'offline', reason: 'host_died_after_spawn', neverRedispatch: true };
      }
      case 'health':
        return clampHostReceipt(hostStatus(sc));
      case 'events':
        return clampHostReceipt(hostGetEvents(sc, opts.limit ?? 5));
      case 'prune':
        return clampHostReceipt(hostPrune(sc, opts.maxAgeMs !== undefined ? { maxAgeMs: Number(opts.maxAgeMs) } : {}));
      case 'plan': {
        if (!opts.specFile && !opts.rawSpecFile) throw new Error('用法: host plan --spec <json>|--raw-spec <txt> --workdir <dir>');
        const spec = preSpec;
        const g = guardHostedPlan({ ...opts, hosted: true }, spec);
        if (!g.ok) return g;
        return clampHostReceipt(await hostPlan(sc, spec, g.planOpts));
      }
      case 'probe': {
        const prefs = readTrustedPreferences({ workDbPath: process.env.AGY_WORK_DB || '' });
        const { raw, evidence } = await probeLiveGeminiWindow({ accountHash: sc.account, prefs });
        return clampHostReceipt({
          ok: Boolean(raw?.ok),
          reason: raw?.reason || (raw?.ok ? 'ok' : 'probe_failed'),
          windowCount: raw?.windowCount ?? 0,
          windowId: raw?.windowId || null,
          minimized: raw?.minimized ?? null,
          unlocked: Boolean(raw?.unlocked),
          idleMs: raw?.idleMs ?? null,
          editFound: Boolean(raw?.editFound),
          hasValuePattern: Boolean(raw?.hasValuePattern),
          draftEmpty: Boolean(raw?.draftEmpty),
          isGenerating: raw?.isGenerating ?? null,
          hasSendButton: Boolean(raw?.hasSendButton),
          hasNewChatButton: Boolean(raw?.hasNewChatButton),
          hasTaskButton: Boolean(raw?.hasTaskButton),
          hasFolderButton: Boolean(raw?.hasFolderButton),
          hasPendingPermission: Boolean(raw?.hasPendingPermission),
          mountedFolders: raw?.mountedFolders || [],
          explicitDisconnect: Boolean(evidence?.explicitDisconnect),
          uiTouched: false,
        });
      }
      case 'oneshot': {
        if (!opts.specFile && !opts.rawSpecFile) throw new Error('用法: host oneshot --spec <json>|--raw-spec <txt> --workdir <dir> [--dry-run] [--live-ui]');
        const spec = preSpec;
        const g = guardHostedPlan({ ...opts, hosted: true }, spec);
        if (!g.ok) return g;
        if (g.planOpts.dryRun) {
          return clampHostReceipt(await hostPlan(sc, spec, g.planOpts));
        }
        const liveUi = Boolean(opts.liveUi);
        const ms = opts.waitMs ?? opts.timeoutMs ?? 1800000;
        if (!Number.isSafeInteger(ms) || ms < 100 || ms > 14400000) throw new Error('invalid_timeout');
        const submit = (sc) => oneshotSubmitAndWait({
          host: { plan: hostPlan, status: hostStatus, control: hostControl, waitResult: hostWaitResult },
          sc,
          spec,
          timeout: ms,
          liveUiAllowed: liveUi,
          ui: liveUi ? createLocalGeminiUiAdapter({ allowRestore: true }) : null,
          policy: liveUi ? (() => {
            const prefs = readTrustedPreferences({ workDbPath: process.env.AGY_WORK_DB || '', overrides: { autoAllowed: true } });
            return {
              automatic: prefs.autoAllowed === true && !prefs.quietOn && !prefs.noFocus && !prefs.noPopup,
              quiet: prefs.quietOn === true,
              noFocus: prefs.noFocus === true,
              noPopup: prefs.noPopup === true,
              stop: false,
            };
          }) : null,
        });
        const res = opts.inlineHost
          ? await withInlineMonitor(sc,{autoContinue:liveUi},submit)
          : await submit(sc);
        return clampHostReceipt(res);
      }
      case 'continue': {
        if (!id) throw new Error('missing_job_id');
        const loc = relayLocations(id, sc.jobs, sc.root);
        if (!existsSync(loc.db)) throw new Error('unknown_monitor');
        const jr = openRelayJournal(loc.db, id, { readOnly: true });
        try {
          const snap = jr.read();
          const prefs = readTrustedPreferences({ workDbPath: process.env.AGY_WORK_DB || '' });
          const res = await executeRestrictedContinue({
            journal: jr,
            owner: snap?.owner || '',
            trustedHost: { prefs, binding: snap?.binding || null },
            liveUiAllowed: false,
          });
          return clampHostReceipt({ ok: true, job: id, ...res });
        } finally {
          jr.close();
        }
      }
      case 'attach':
        if (!id) throw new Error('missing_job_id');
        return clampHostReceipt(await hostAttach(sc, id));
      case 'rebind':
        if (!id) throw new Error('missing_job_id');
        return clampHostReceipt(await hostRebind(sc, id));
      case 'status':
        if (!id) throw new Error('missing_job_id');
        return clampHostReceipt(hostStatus(sc, id));
      case 'outbox':
        if (!id) throw new Error('missing_job_id');
        return clampHostReceipt(hostOutbox(sc, id, { limit: opts.limit ?? 5 }));
      case 'outbox-ack':
        if (!id || !opts.dedupeKey) throw new Error('用法: host outbox-ack --job <id> --dedupe-key <hex>');
        return clampHostReceipt(hostAckOutbox(sc, id, opts.dedupeKey));
      case 'check-continue': {
        if (!id) throw new Error('missing_job_id');
        if (opts.liveProbe) {
          const prefs = readTrustedPreferences({ workDbPath: process.env.AGY_WORK_DB || '', overrides: { autoAllowed: true } });
          const res = await hostCheckContinue(sc, id, {
            allowAuto: true,
            practical: true,
            probe: async ({ job, round, binding, sessionMeta }) => (await probeLiveGeminiWindow({
              job, round, binding, sessionMeta, prefs, observerHealthy: true, remainingConfirmed: true,
              practical: true,
            })).evidence,
          });
          return clampHostReceipt({ ...res, probeMode: 'live_readonly_shadow' });
        }
        return clampHostReceipt(await hostCheckContinue(sc, id));
      }
      case 'sent':
      case 'ended':
      case 'stop':
        if (!id) throw new Error('missing_job_id');
        return clampHostReceipt(hostControl(sc, id, action, opts.binding || positional[2]));
      case 'collect':
        if (!id) throw new Error('missing_job_id');
        return clampHostReceipt(await hostCollect(sc, id));
      case 'await': {
        if (!id) throw new Error('missing_job_id');
        const ms = opts.waitMs ?? opts.timeoutMs ?? 1800000;
        if (!Number.isSafeInteger(ms) || ms < 100 || ms > 14400000) throw new Error('invalid_timeout');
        if (!opts.inlineHost && process.env.AGY_GUARD_AWAIT !== '0') {
          const {guardedAwait}=await import('./relay-await-guard.mjs');
          return clampHostReceipt(await guardedAwait(sc,id,opts.waitMs ?? opts.timeoutMs));
        }
        const wait = local => hostWaitResult(local,id,ms);
        return clampHostReceipt(opts.inlineHost
          ? await withInlineMonitor(sc,{job:id},wait)
          : await wait(sc));
      }
      case 'follow': {
        if (!id) throw new Error('missing_job_id');
        const ms = opts.waitMs ?? opts.timeoutMs ?? 1800000;
        if (!Number.isSafeInteger(ms) || ms < 100 || ms > 14400000) throw new Error('invalid_timeout');
        const b = opts.binding || positional[2];
        hostControl(sc, id, 'sent', b === '-' ? undefined : b);
        return clampHostReceipt(await hostWaitResult(sc, id, ms));
      }
      default:
        throw new Error(`未知 host 动作: ${action}`);
    }
  } catch (err) {
    const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
    return { ok: false, status: code, reason: code, neverRedispatch: true };
  }
}

async function handleBatchCommand(action, opts, jobsDir) {
  if (!action) throw new Error('用法: gemlatch-cli.mjs batch <plan|run|status|collect|observe|pause|resume> [选项]');
  if (opts.hosted && opts.watch) {
    return { ok: false, status: 'param_conflict', reason: 'param_conflict', error: 'hosted 与 watch 不能同时启用', neverRedispatch: true };
  }
  const isDesktopJobId = Boolean(opts.jobId && String(opts.jobId).startsWith('dr_'));
  const hasWebLedger = Boolean(opts.ledgerFile);
  const wantDesktop = Boolean(opts.hosted) || isDesktopJobId || opts.backend === 'desktop' || Boolean(opts.watch) || (
    !hasWebLedger && (!opts.backend || opts.backend === 'auto') && Boolean(process.env.AGY_DESKTOP_ROOT)
  );

  if (wantDesktop) {
    if (opts.localOnly) {
      return { ok: false, status: 'local_only_blocked', error: 'local_only 禁止云端派单' };
    }
    if (opts.hosted) {
      const routeCheck = resolveRelayRoute({ ...opts, backend: opts.backend || 'desktop', hosted: true });
      if (!routeCheck.ok) {
        return { ok: false, status: routeCheck.code, reason: routeCheck.code, error: routeCheck.reason, neverRedispatch: true };
      }
      if (action === 'plan') {
        if (!opts.specFile) throw new Error('用法: batch plan --hosted --spec <json> [--workdir <dir>] [--jobs-dir <dir>]');
        const spec = JSON.parse(stripBom(readFileSync(resolve(opts.specFile), 'utf8')));
        const g = guardHostedPlan(opts, spec);
        if (!g.ok) return g;
        try {
          const sc = resolveHostedScope(opts, jobsDir, spec.account_hash || '');
          return clampHostReceipt(await hostPlan(sc, spec, g.planOpts));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      if (action === 'status') {
        if (!opts.jobId) throw new Error('用法: batch status --hosted --job <job_id>');
        try {
          const sc = resolveHostedScope(opts, jobsDir);
          return clampHostReceipt(hostStatus(sc, opts.jobId));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      if (action === 'collect') {
        if (!opts.jobId) throw new Error('用法: batch collect --hosted --job <job_id>');
        try {
          const sc = resolveHostedScope(opts, jobsDir);
          return clampHostReceipt(await hostCollect(sc, opts.jobId));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      throw new Error(`hosted batch 不支持动作: ${action}`);
    }
    if (action === 'plan') {
      if (!opts.specFile) throw new Error('用法: batch plan --spec <json> [--workdir <dir>] [--jobs-dir <dir>] [--watch]');
      const routeCheck = resolveRelayRoute({ ...opts, backend: opts.backend || 'desktop' });
      if (!routeCheck.ok) {
        return { ok: false, status: routeCheck.code, error: routeCheck.reason };
      }
      const spec = JSON.parse(stripBom(readFileSync(resolve(opts.specFile), 'utf8')));
      const units = spec.groups ? compileBrief(spec).units : (Array.isArray(spec.units) ? spec.units : []);
      const resV2 = prepareDesktopRelayJob({
        workdir: opts.workdir || process.cwd(),
        jobsDir,
        units,
        accountHash: opts.accountHash || spec.account_hash || '',
        keepRelay: Boolean(opts.keepRelay || spec.keep_relay || opts.watch),
        dryRun: Boolean(opts.dryRun),
        forceNew: Boolean(opts.forceNew),
      });
      if (opts.watch && !opts.dryRun) {
        return await startWatchForV2(resV2, jobsDir);
      }
      if (resV2.reused) return { ...resV2, trigger_text: '' };
      return resV2;
    }
    if (action === 'status') {
      if (!opts.jobId) throw new Error('用法: batch status --job <job_id>');
      // 严格纯只读：绝不调用 inspectDesktopRelayJob / verifyAndPromoteUnit / 清理
      return peekDesktopRelayJob(opts.jobId, jobsDir);
    }
    if (action === 'collect') {
      if (!opts.jobId) throw new Error('用法: batch collect --job <job_id>');
      return collectDesktopRelayJob(opts.jobId, jobsDir, {
        autoPrepareResume: Boolean(opts.forceNew),
        confirmReadUnits: Boolean(opts.confirmRead),
      });
    }
    if (action === 'run' || action === 'observe') {
      if (!opts.jobId) throw new Error('用法: batch run --backend desktop --job <job_id> [--wait-ms <ms>]');
      return observeDesktopRelayJob(opts.jobId, jobsDir, { waitMs: opts.waitMs ?? 600000 });
    }
    if (action === 'resume') {
      if (!opts.jobId) throw new Error('用法: batch resume --backend desktop --job <job_id>');
      return collectDesktopRelayJob(opts.jobId, jobsDir, { autoPrepareResume: true });
    }
    throw new Error(`desktop batch 不支持动作: ${action}`);
  }

  switch (action) {
    case 'plan': {
      if (!opts.specFile || !opts.ledgerFile) throw new Error('用法: batch plan --spec <json> --ledger <path> [--workdir <dir>] [--concurrency 1..4]');
      const spec = JSON.parse(stripBom(readFileSync(resolve(opts.specFile), 'utf8')));
      const units = Array.isArray(spec.units) ? spec.units : [];
      if (units.length === 0) throw new Error('spec.units 不能为空');
      const seenOut = new Set();
      for (const u of units) {
        if (u.out_file) {
          const norm = resolve(opts.workdir || process.cwd(), u.out_file).toLowerCase();
          if (seenOut.has(norm)) throw new Error(`存在重复 out_file: ${u.out_file}`);
          seenOut.add(norm);
        }
      }
      const concurrency = Math.min(4, Math.max(1, Number(opts.concurrency || spec.concurrency || 1)));
      const ledger = createBatchLedger({
        batchGroupId: String(spec.batch_group_id || `batch_${Date.now()}`),
        units,
        explicitChannel: String(spec.explicit_channel || ''),
        totalEstimatedChars: Number(spec.total_estimated_chars) || 0,
        maxParallel: concurrency,
      });
      const ledgerPath = resolve(opts.ledgerFile);
      saveBatchLedger(ledgerPath, ledger);
      return {
        ok: true,
        action: 'plan',
        ledger_path: ledgerPath,
        dispatched: false,
        summary: formatBatchStatusSummary(ledger, { runnerActive: false }),
      };
    }
    case 'status': {
      if (!opts.ledgerFile) throw new Error('用法: batch status --ledger <path>');
      const ledgerPath = resolve(opts.ledgerFile);
      const ledger = loadBatchLedger(ledgerPath);
      const stopActive = existsSync(`${ledgerPath}.STOP`);
      const summary = formatBatchStatusSummary(ledger, { runnerActive: false });
      return {
        ok: true,
        action: 'status',
        ledger_path: ledgerPath,
        stop_file_exists: stopActive,
        ...summary,
        units: ledger.units.map((u) => ({
          unit_id: u.unit_id,
          day_id: u.day_id,
          batch_id: u.batch_id,
          stage: u.stage,
          status: u.status,
          isolated: Boolean(u.isolated),
          last_reason: u.last_reason || '',
          cleanup_reason: u.cleanup_reason || '',
          ready_to_verified_ms: u.ready_to_verified_ms ?? null,
          attempt_no: Number(u.attempt_no) || 0,
        })),
      };
    }
    case 'pause': {
      if (!opts.ledgerFile) throw new Error('用法: batch pause --ledger <path> [--reason <str>]');
      const ledgerPath = resolve(opts.ledgerFile);
      const ledger = loadBatchLedger(ledgerPath);
      const reason = String(opts.reason || 'user_pause');
      ledger.stop_requested = true;
      ledger.paused = true;
      ledger.pause_reason = reason;
      saveBatchLedger(ledgerPath, ledger);
      writeFileSync(`${ledgerPath}.STOP`, JSON.stringify({ at: new Date().toISOString(), reason }) + '\n', 'utf8');
      return {
        ok: true,
        action: 'pause',
        ledger_path: ledgerPath,
        stop_file: `${ledgerPath}.STOP`,
        summary: formatBatchStatusSummary(ledger, { runnerActive: false }),
      };
    }
    case 'resume': {
      if (!opts.ledgerFile) throw new Error('用法: batch resume --ledger <path> [选项]');
      const ledgerPath = resolve(opts.ledgerFile);
      const ledger = loadBatchLedger(ledgerPath);
      const stopFile = `${ledgerPath}.STOP`;
      if (existsSync(stopFile)) {
        try { unlinkSync(stopFile); } catch {}
      }
      ledger.stop_requested = false;
      ledger.paused = false;
      ledger.pause_reason = '';
      saveBatchLedger(ledgerPath, ledger);
      return runBatchWrapper(opts);
    }
    case 'run': {
      if (!opts.ledgerFile) throw new Error('用法: batch run --ledger <path> [选项]');
      return runBatchWrapper(opts);
    }
    default:
      throw new Error(`未知 batch 动作: ${action}`);
  }
}

export async function runCli(argv) {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    return {
      ok: true, readOnly: true,
      usage: 'gemlatch-cli.mjs <命令> [选项]',
      readOnlyCommands: [
        'jobs [--limit 20]  列出本地记录',
        'status <job_id> [--short]  查单，不重派',
        'relay status  查接力队列状态',
      ],
      hint: '使用 --jobs-dir <目录> 指定记录位置。超时先核对原任务与产物，避免重复派发。完成、取回与内容验收是不同状态。',
    };
  }
  const { command, positional, opts } = parseCliArgs(argv);
  if(opts.inlineHost&&command!=='host')return {ok:false,reason:'param_conflict',neverRedispatch:true};
  const jobsDir = opts.jobsDir
    ? resolve(opts.jobsDir)
    : resolveDefaultJobsDir(opts.configPath || '', opts.workdir || '.');
  const maybeShort = (res) => (opts.short ? formatShortReceipt(res) : res);

  switch (command) {
    case 'host': return await handleHostCommand(positional[0], positional, opts, jobsDir);
    case 'batch': return maybeShort(await handleBatchCommand(positional[0], opts, jobsDir));
    case 'relay': {
      const sub = positional[0];
      if (sub === 'doctor') {
        return runDesktopRelayDoctor({ jobsDir });
      }
      if (sub === 'recover-watchers') {
        const root = String(process.env.AGY_DESKTOP_ROOT || positional[1] || '').trim();
        if (!root) return { ok: false, status: 'desktop_root_missing', error: '缺少 AGY_DESKTOP_ROOT' };
        return await relayWatchMain(['recover-watchers', jobsDir, resolve(root)]);
      }
      if (sub === 'collect') {
        const jid = opts.jobId || positional[1];
        if (!jid) throw new Error('用法: relay collect --job <job_id>');
        return maybeShort(collectDesktopRelayJob(jid, jobsDir, {
          autoPrepareResume: Boolean(opts.forceNew),
          confirmReadUnits: Boolean(opts.confirmRead),
        }));
      }
      if (sub === 'observe') {
        const jid = opts.jobId || positional[1];
        if (!jid) throw new Error('用法: relay observe --job <job_id> [--wait-ms <ms>]');
        return maybeShort(await observeDesktopRelayJob(jid, jobsDir, { waitMs: opts.waitMs ?? 600000 }));
      }
      if (sub === 'revise') {
        const jid = opts.jobId || positional[1];
        if (!jid || !opts.unitId) throw new Error('用法: relay revise --job <job_id> --unit <unit_id> [--note <str>]');
        return maybeShort(recordDesktopRelayRevision(jid, jobsDir, { unitId: opts.unitId, note: opts.note || '' }));
      }
      if (sub === 'manifest') {
        const jid = opts.jobId || positional[1];
        if (!jid || !opts.outFile) throw new Error('用法: relay manifest --job <job_id> --out <path>');
        const manifest = buildJobQaManifest(jid, jobsDir);
        writeFileSync(resolve(opts.outFile), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        return { ok: true, job_id: jid, out_file: resolve(opts.outFile), items: manifest.items.length };
      }
      if (sub === 'copy') {
        const jid = opts.jobId || positional[1];
        if (!jid) throw new Error('用法: relay copy --job <job_id>');
        const meta = loadJobMeta(jid, jobsDir);
        const text = String(meta?.resume_trigger_text || meta?.trigger_text || '').trim();
        if (!text) return { ok: false, status: 'trigger_text_missing', job_id: jid };
        const encoded = Buffer.from(`Set-Clipboard -Value ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}')))`, 'utf16le').toString('base64');
        const cp = spawnSync(resolveShellExe(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 8000 });
        return { ok: cp.status === 0, job_id: jid, copied: cp.status === 0, trigger_text: text };
      }
      return relayControl(sub);
    }
    case 'isolated': return isolatedControl(positional[0]);
    case 'calibrate': {
      const pairs=JSON.parse(stripBom(readFileSync(positional[0],'utf8')));
      return {ok:true,net_ms:calibration(pairs),pairs:pairs.length};
    }
    case 'auth-open':
      return await openAuthWindow(opts);
    case 'doctor':
      return await runDoctor({ configPath: opts.configPath || '' });
    case 'prepare': {
      if (opts.hosted) {
        let prompt = opts.prompt || '';
        if (!prompt && opts.promptFile) prompt = stripBom(readFileSync(resolve(opts.promptFile), 'utf8'));
        const spec = opts.specFile ? JSON.parse(stripBom(readFileSync(resolve(opts.specFile), 'utf8'))) : {
          units: [{ unit_id: 'u1', prompt, format: opts.outputType || 'md', out_file: opts.outFile || 'output.md', min_chars: Number(opts.minChars) || 0, required_sections: opts.requiredSection || [], context_files: validateSafeRelativeFiles(opts.contextFiles) }],
        };
        const g = guardHostedPlan(opts, spec);
        if (!g.ok) return g;
        try {
          const sc = resolveHostedScope(opts, jobsDir, spec.account_hash || '');
          return clampHostReceipt(await hostPlan(sc, spec, g.planOpts));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      const { meta, v2Result } = prepareFromOptions(opts);
      return maybeShort(v2Result ? v2Result : { ok: true, job: meta });
    }
    case 'delegate': {
      if (opts.hosted) {
        let prompt = opts.prompt || '';
        if (!prompt && opts.promptFile) prompt = stripBom(readFileSync(resolve(opts.promptFile), 'utf8'));
        const spec = opts.specFile ? JSON.parse(stripBom(readFileSync(resolve(opts.specFile), 'utf8'))) : {
          units: [{ unit_id: 'u1', prompt, format: opts.outputType || 'md', out_file: opts.outFile || 'output.md', min_chars: Number(opts.minChars) || 0, required_sections: opts.requiredSection || [], context_files: validateSafeRelativeFiles(opts.contextFiles) }],
        };
        const g = guardHostedPlan(opts, spec);
        if (!g.ok) return g;
        try {
          const sc = resolveHostedScope(opts, jobsDir, spec.account_hash || '');
          return clampHostReceipt(await hostPlan(sc, spec, g.planOpts));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      if (opts.watch && !opts.dryRun) {
        const prep = prepareFromOptions(opts);
        if (prep.v2Result) {
          return maybeShort(await startWatchForV2(prep.v2Result, prep.jobsDir));
        }
      }
      return maybeShort(runDelegate(opts));
    }
    case 'jobs':
      return { ok: true, jobs: listJobs(jobsDir, opts.limit || 20) };
    case 'recover': return recover(positional[0],jobsDir,opts.waitMs??3000,opts.maxChars??16000,opts);
    case 'wait': {
      const m = loadJobMeta(positional[0], jobsDir);
      if (m?.schema === 'agy.desktop.job.v2') {
        return maybeShort(await observeDesktopRelayJob(positional[0], jobsDir, { waitMs: opts.waitMs ?? 600000 }));
      }
      return waitDesktop(m, opts.waitMs ?? 600000);
    }
    case 'collect': {
      const jobId = positional[0] || opts.jobId;
      if (!jobId) throw new Error('用法: collect <job_id>');
      if (opts.hosted) {
        try {
          const sc = resolveHostedScope(opts, jobsDir);
          return clampHostReceipt(await hostCollect(sc, jobId));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      const m = loadJobMeta(jobId, jobsDir);
      if (m?.schema !== 'agy.desktop.job.v2') throw new Error('collect 仅支持 desktop v2 作业');
      return maybeShort(collectDesktopRelayJob(jobId, jobsDir, {
        autoPrepareResume: Boolean(opts.forceNew),
        confirmReadUnits: Boolean(opts.confirmRead),
      }));
    }
    case 'status': {
      const jobId = positional[0];
      if (!jobId) throw new Error('用法: status <job_id>');
      if (opts.hosted) {
        try {
          const sc = resolveHostedScope(opts, jobsDir);
          return clampHostReceipt(hostStatus(sc, jobId));
        } catch (err) {
          const code = /^[a-z_]{3,40}$/.test(err?.message || '') ? err.message : 'host_command_failed';
          return { ok: false, status: code, reason: code, neverRedispatch: true };
        }
      }
      const m = loadJobMeta(jobId, jobsDir);
      if (m?.schema === 'agy.desktop.job.v2') {
        // 严格纯只读：绝不触发回写或清理
        return maybeShort(peekDesktopRelayJob(jobId, jobsDir));
      }
      return maybeShort(inspectJobStatus(jobId, jobsDir));
    }
    case 'read': {
      const jobId = positional[0];
      if (!jobId) throw new Error('用法: read <job_id>');
      const m = loadJobMeta(jobId, jobsDir);
      if (m?.schema === 'agy.desktop.job.v2') {
        return readDesktopRelayUnit(jobId, jobsDir, {
          unitId: opts.unitId || '',
          maxChars: opts.maxChars || 16000,
          confirmRead: Boolean(opts.confirmRead),
        });
      }
      return readJobResult(jobId, jobsDir, { maxChars: opts.maxChars || 16000 });
    }
    default:
      throw new Error('用法: gemlatch-cli.mjs <relay|doctor|auth-open|calibrate|prepare|delegate|batch|jobs|status|collect|wait|recover|read> [选项]');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2))
    .then((res) => {
      process.stdout.write(JSON.stringify(res) + '\n');
      process.exit(res && res.ok === false ? 1 : 0);
    })
    .catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
      process.exit(1);
    });
}
