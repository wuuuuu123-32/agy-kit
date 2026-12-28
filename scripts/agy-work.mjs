// agy-work 统一本地入口（零外部依赖，支持 --stdin / 管道 JSON / CLI 参数）
// 始终输出统一 JSON 信封：{ ok, code, data, evidenceLevel, warnings }
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { envelope } from './work/redact.mjs';

const usage = 'agy-work.mjs <task|snapshot|review|verify|prefs|trace|proposal> <操作> [--stdin] [--db <路径>]';
const help = {
  usage,
  readOnly: [
    'snapshot show [任务编号] [--short]  查看当前项目或指定任务，简版最多列五项',
    'task pickup [任务编号] --workspace <绝对路径> [--short]  核对续作条件，不激活任务',
    'task preview [任务编号] --workspace <路径>  预览任务并核对证据',
    'snapshot control-center [--short]  按处理优先级查看项目状态',
  ],
  hint: '用 --stdin 显式传入 JSON 对象。查询到多个候选时先选择任务编号。写入操作请先核对工作区和任务。',
};

function parseCliArgs(argv) {
  const positional = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--stdin') {
      flags.stdin = true;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const k = a.slice(2);
      const next = argv[i + 1];
      if (k === 'short' && next !== 'true' && next !== 'false') {
        flags.short = true;
      } else if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function readStdinJsonSync(explicitStdin) {
  if (!explicitStdin) return {};
  try {
    const raw = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return {};
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch (err) {
    throw new Error('无效的标准输入 JSON');
  }
}

async function loadOptionalModule(relUrl) {
  try {
    return await import(relUrl);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw err;
  }
}

async function dispatch(argv) {
  // 先处理帮助，避免诸如 task clear --help 进入写入分支。
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return envelope({ data: help });
  const { positional, flags } = parseCliArgs(argv);
  const [group, action, extraArg] = positional;
  if (group === 'task' && action === 'clear' &&
      (extraArg !== undefined || Object.keys(flags).some(k => !['db', 'config'].includes(k)))) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: {
      error: 'task clear 清空整个工作库的任务索引，不支持按项目或编号清除。请核对 --db 路径。',
    } });
  }
  if (!group) {
    return envelope({
      ok: false,
      code: 'INVALID_INPUT',
      data: { usage, hint: '使用 --help 查看只读示例。' },
    });
  }

  for (const key of ['db', 'config', 'workspace', 'taskId', 'workspaceKey']) {
    if (Object.hasOwn(flags, key) && (typeof flags[key] !== 'string' || !flags[key].trim())) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: `--${key} 缺少值` } });
    }
  }
  for (const key of ['short', 'observeJobs', 'activate', 'stdin']) {
    if (!Object.hasOwn(flags, key)) continue;
    if (![true, 'true', 'false'].includes(flags[key])) {
      return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: `--${key} 仅接受 true 或 false` } });
    }
    flags[key] = flags[key] !== 'false';
  }
  let stdinPayload;
  try { stdinPayload = readStdinJsonSync(Boolean(flags.stdin)); }
  catch { return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: '--stdin 需要有效的 JSON 对象' } }); }
  const payload = { ...stdinPayload };
  if (extraArg !== undefined && !payload.taskId && !payload.key && !payload.caseId && !payload.designRef) {
    if (group === 'prefs') payload.key = extraArg;
    else if (group === 'case') payload.caseId = extraArg;
    else if (group === 'review') payload.designRef = extraArg;
    else payload.taskId = extraArg;
  }
  for (const [k, v] of Object.entries(flags)) {
    if (['stdin', 'db', 'config'].includes(k)) continue;
    payload[k] = v;
  }

  const opts = {
    dbPath: flags.db || process.env.AGY_WORK_DB || '',
    configPath: flags.config || process.env.AGY_WORK_CONFIG || '',
    env: process.env,
  };

  if (group === 'snapshot' && action === 'show') {
    const { showSnapshot } = await import('./work/snapshot.mjs');
    return showSnapshot(payload, opts);
  }
  if (group === 'snapshot' && action === 'control-center') {
    const { buildControlCenterSnapshot } = await import('./work/control-center.mjs');
    const result = buildControlCenterSnapshot(payload, opts);
    if (payload.short === true && result.ok) {
      const { groups, tasks, capabilitiesGuide, ...summary } = result.data;
      summary.counts = Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, rows.length]));
      result.data = summary;
    }
    return result;
  }
  if (group === 'proposal') {
    const { handleProposalCommand } = await import('./work/proposals.mjs');
    return handleProposalCommand(action, payload, opts);
  }
  if (group === 'task' && ['checkpoint','pickup','expand','claim','release'].includes(action)) {
    const { continuity } = await import('./work/continuity.mjs');
    if(payload.observeJobs&&['pickup','expand','claim'].includes(action)){
      try{
        const base=fs.existsSync(new URL('../gemlatch-web/relay-account.mjs',import.meta.url))
          ? '../gemlatch-web/' : '../skills/gemlatch-web/scripts/';
        const {resolveTrustedAccountHash}=await import(base+'relay-account.mjs');
        const {resolveDefaultJobsDir}=await import(base+'handoff.mjs');
        opts.jobSource={jobsDir:resolveDefaultJobsDir('',payload.workspace),accountHash:resolveTrustedAccountHash().accountHash};
      }catch{ /* 无法确认账号或路径时保留 unknown */ }
    }
    return continuity(action, payload, opts);
  }
  if (group === 'task') return (await import('./work/tasks.mjs')).handleTaskCommand(action, payload, opts);
  if (group === 'prefs') return (await import('./work/prefs.mjs')).handlePrefsCommand(action, payload, opts);
  if (group === 'trace') return (await import('./work/trace.mjs')).handleTraceCommand(action, payload, opts);

  if (group === 'review') {
    const mod = await loadOptionalModule('./work/review.mjs');
    if (!mod) return envelope({ ok: false, code: 'MODULE_UNAVAILABLE', data: { module: 'review' } });
    return mod.handleReviewCommand(action, payload, opts);
  }
  if (group === 'verify') {
    const mod = await loadOptionalModule('./work/verify.mjs');
    if (!mod) return envelope({ ok: false, code: 'MODULE_UNAVAILABLE', data: { module: 'verify' } });
    return mod.handleVerifyCommand(action, payload, opts);
  }
  if (group === 'study') {
    return envelope({
      ok: false,
      code: 'MOVED_TO_PRIVATE_SKILL',
      data: {
        module: 'study',
        hint: '学习资料验收已移至私有 Skill：~/.gemini/config/skills/zero-base-motivation-explainer/scripts/study-check.mjs',
      },
    });
  }
  if (group === 'case') {
    return envelope({
      ok: false,
      code: 'MOVED_TO_PRIVATE_SKILL',
      data: {
        module: 'case',
        hint: '个人电脑维护档案已移至私有 Skill：~/.gemini/config/skills/pc-maintenance/scripts/case.mjs',
      },
    });
  }

  return envelope({ ok: false, code: 'UNKNOWN_GROUP', data: { group } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  dispatch(process.argv.slice(2))
    .then((res) => {
      process.stdout.write(JSON.stringify(res) + '\n');
      if (!res.ok) process.exitCode = 1;
    })
    .catch((err) => {
      process.stdout.write(JSON.stringify(envelope({
        ok: false,
        code: 'INTERNAL_ERROR',
        data: { error: err?.message || String(err) },
      })) + '\n');
      process.exitCode = 1;
    });
}
