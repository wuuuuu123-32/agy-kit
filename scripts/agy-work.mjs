// agy-work 统一本地入口（零外部依赖，支持 --stdin / 管道 JSON / CLI 参数）
// 始终输出统一 JSON 信封：{ ok, code, data, evidenceLevel, warnings }
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { envelope } from './work/redact.mjs';
import { handleTaskCommand } from './work/tasks.mjs';
import { handlePrefsCommand } from './work/prefs.mjs';
import { handleTraceCommand } from './work/trace.mjs';

function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--stdin') {
      flags.stdin = true;
    } else if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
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
    return JSON.parse(raw);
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
  const { positional, flags } = parseCliArgs(argv);
  const [group, action, extraArg] = positional;
  if (!group) {
    return envelope({
      ok: false,
      code: 'INVALID_INPUT',
      data: { usage: 'agy-work <task|review|verify|study|prefs|case|trace|snapshot|proposal> <action> [--stdin] [--db <path>]' },
    });
  }

  const stdinPayload = readStdinJsonSync(Boolean(flags.stdin));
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
    return buildControlCenterSnapshot(payload, opts);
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
  if (group === 'task') return handleTaskCommand(action, payload, opts);
  if (group === 'prefs') return handlePrefsCommand(action, payload, opts);
  if (group === 'trace') return handleTraceCommand(action, payload, opts);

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
