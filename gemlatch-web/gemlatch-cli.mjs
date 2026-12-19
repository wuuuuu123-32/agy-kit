// 统一 CLI 封装：衔接 zero-pollution handoff 台账、doctor 体检与 run-gemlatch / run-swarm 派单。
import { packText } from './background-text.mjs';
import { modelPlan,calibration } from './model-policy.mjs';
import { relayControl, isolatedControl, inspectDesktop, waitDesktop, route, prepareDesktop, sendDesktop } from './desktop.mjs';
import { loadJobMeta, makeJobId, validateSafeRelativeFiles } from './handoff.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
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

export function prepareFromOptions(opts = {}) {
  const backend=route(opts);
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
  const selection=modelPlan({...opts,prompt,tasks,model:opts.model || opts.webModel},backend==='background'?'web':backend);

  if(backend==='desktop') {
    const meta=prepareDesktop({...opts,prompt,selection},makeJobId(),jobsDir,validateSafeRelativeFiles(opts.contextFiles));
    return {meta,jobsDir};
  }
  if(backend==='background'){
    prompt=packText(prompt,opts.workdir||'.',validateSafeRelativeFiles(opts.contextFiles));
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

export function runDelegate(opts = {}) {
  const { meta, jobsDir } = prepareFromOptions(opts);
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
  const reportPath = parsed?.summary_path || parsed?.report_path || null;

  const updated = updateJobMeta(
    meta.job_id,
    {
      status,
      exit_code: exitCode,
      report_path: reportPath,
      batch_id: parsed?.batch_id || meta.batch_id,
      duration_ms: parsed?.duration_ms,
      succeeded: parsed?.succeeded,
      failed: parsed?.failed,
    },
    jobsDir
  );

  return {
    ok,
    dry_run: false,
    exit_code: exitCode,
    status,
    job: updated,
    report_path: reportPath,
  };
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
      default:
        throw new Error(`未知参数: --${key}`);
    }
  }
  return { command, positional, opts };
}

// 只复读已知桌面任务。每次提取前后重新检查停止信号与原始任务身份。
async function recover(id,dir,ms,maxChars){
  const review={ok:false,status:'needs_review'};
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

export async function runCli(argv) {
  const { command, positional, opts } = parseCliArgs(argv);
  const jobsDir = opts.jobsDir
    ? resolve(opts.jobsDir)
    : resolveDefaultJobsDir(opts.configPath || '', opts.workdir || '.');

  switch (command) {
    case 'relay': return relayControl(positional[0]);
    case 'isolated': return isolatedControl(positional[0]);
    case 'calibrate': {
      const pairs=JSON.parse(stripBom(readFileSync(positional[0],'utf8')));
      return {ok:true,net_ms:calibration(pairs),pairs:pairs.length};
    }
    case 'doctor':
      return await runDoctor({ configPath: opts.configPath || '' });
    case 'prepare': {
      const { meta } = prepareFromOptions(opts);
      return { ok: true, job: meta };
    }
    case 'delegate':
      return runDelegate(opts);
    case 'jobs':
      return { ok: true, jobs: listJobs(jobsDir, opts.limit || 20) };
    case 'recover': return recover(positional[0],jobsDir,opts.waitMs??3000,opts.maxChars??16000);
    case 'wait': return waitDesktop(loadJobMeta(positional[0],jobsDir),opts.waitMs??600000);
    case 'status': {
      const jobId = positional[0];
      if (!jobId) throw new Error('用法: status <job_id>');
      return inspectJobStatus(jobId, jobsDir);
    }
    case 'read': {
      const jobId = positional[0];
      if (!jobId) throw new Error('用法: read <job_id>');
      return readJobResult(jobId, jobsDir, { maxChars: opts.maxChars || 16000 });
    }
    default:
      throw new Error('用法: gemlatch-cli.mjs <relay|doctor|calibrate|prepare|delegate|jobs|status|wait|recover|read> [选项]');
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
