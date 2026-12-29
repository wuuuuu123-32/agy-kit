// agy-work 统一本地入口（v2.0.2，零外部依赖，支持 --stdin / 管道 JSON / CLI 参数）
// 始终输出统一 JSON 信封：{ ok, code, data, evidenceLevel, warnings }
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { envelope, redactText } from './work/redact.mjs';
import { parseStrictCliArgs, readStdinJsonSync, mergeNoConflict } from './cli/args.mjs';
import { getWorkHelp, getExampleForError } from './cli/help.mjs';

const usage = 'agy-work.mjs <task|snapshot|review|verify|prefs|trace|proposal> <操作> [--stdin] [--db <路径>]';

const BOOL_FLAGS = new Set([
  'short', 'observeJobs', 'activate', 'stdin', 'verify',
  'apply', 'confirm-user-authorized', 'confirm-clear-all', 'backup-confirmed',
  'adopt', 'unblockConfirmed', 'allBranches', 'confirmAbandon', 'confirmRebindFocus',
]);
const VALUE_FLAGS = new Set([
  'db', 'config', 'workspace', 'taskId', 'workspaceKey',
  'offset', 'limit', 'date', 'title', 'expectedRevision', 'childRevision',
  'section', 'planId', 'at', 'finishedTaskDays', 'owner', 'operationId',
  'state', 'next', 'goal', 'step', 'parentTaskId', 'childTaskId', 'childWorkspace',
  'childWorkspaceKey', 'sessionKey', 'episodeId', 'reviewedHead', 'reviewedRevision',
  'parentState', 'childTitle', 'childGoal', 'childNext', 'conclusion', 'impact',
  'accountHash', 'bridgeDbPath', 'relayJobsDir', 'conversationId',
]);

const STRICT_ACTIONS = new Map([
  ['snapshot', new Set(['inbox', 'select', 'show', 'control-center'])],
  ['task', new Set([
    'start', 'branch', 'pause-branch', 'update', 'pause', 'finish', 'return',
    'abandon-return', 'rebind-return',
    'resume', 'preview', 'reconcile', 'checkpoint', 'pickup', 'expand',
    'claim', 'release', 'bookmark', 'purge', 'clear', 'list', 'inspect',
    'export', 'handoff',
  ])],
]);

const ALLOWED_PAYLOAD_KEYS = new Map([
  ['snapshot inbox', new Set(['workspace', 'workspaceKey', 'offset', 'limit', 'short'])],
  ['snapshot select', new Set(['workspace', 'workspaceKey', 'previous', 'ordinal', 'short', 'observeJobs'])],
  ['snapshot show', new Set(['workspace', 'workspaceKey', 'taskId', 'short', 'verify', 'allBranches', 'accountHash', 'bridgeDbPath', 'relayJobsDir'])],
  ['snapshot control-center', new Set(['workspace', 'workspaceKey', 'short', 'accountHash', 'bridgeDbPath', 'relayJobsDir'])],
  ['task start', new Set(['workspace', 'workspaceKey', 'taskId', 'parentTaskId', 'title', 'goal', 'episodeId', 'state', 'cursor', 'constraints', 'unresolved', 'next', 'prefRefs', 'consultations', 'evidence', 'jobRefs', 'sessionKey', 'operationId'])],
  ['task branch', new Set(['workspace', 'workspaceKey', 'parentTaskId', 'taskId', 'expectedRevision', 'owner', 'parentState', 'title', 'goal', 'episodeId', 'cursor', 'next', 'evidence', 'jobRefs', 'sessionKey', 'operationId', 'reviewedHead'])],
  ['task pause-branch', new Set(['workspace', 'workspaceKey', 'parentTaskId', 'childTaskId', 'taskId', 'expectedRevision', 'owner', 'parentState', 'parentCursor', 'parentNext', 'parentUnresolved', 'parentConstraints', 'parentEvidence', 'parentJobRefs', 'childWorkspace', 'childWorkspaceKey', 'childTitle', 'childGoal', 'childNext', 'childCursor', 'childEvidence', 'childJobRefs', 'title', 'goal', 'episodeId', 'sessionKey', 'operationId', 'reviewedHead'])],
  ['task update', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'owner', 'state', 'unblockConfirmed', 'constraints', 'cursor', 'next', 'goal', 'episodeId', 'unresolved', 'consultations', 'evidence', 'jobRefs', 'operationId', 'reviewedHead', 'short'])],
  ['task pause', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'owner', 'state', 'unblockConfirmed', 'constraints', 'cursor', 'next', 'goal', 'episodeId', 'unresolved', 'consultations', 'evidence', 'jobRefs', 'operationId', 'reviewedHead', 'short'])],
  ['task finish', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'owner', 'state', 'conclusion', 'changes', 'impact', 'openQuestions', 'currentDigests', 'receipts', 'sessionKey', 'operationId', 'reviewedHead', 'short'])],
  ['task return', new Set(['workspace', 'workspaceKey', 'childWorkspace', 'childWorkspaceKey', 'parentTaskId', 'childTaskId', 'expectedRevision', 'childRevision', 'sessionKey', 'operationId', 'owner', 'short'])],
  ['task abandon-return', new Set(['workspace', 'workspaceKey', 'parentTaskId', 'childTaskId', 'expectedRevision', 'operationId', 'confirmAbandon', 'short'])],
  ['task rebind-return', new Set(['workspace', 'workspaceKey', 'childWorkspace', 'childWorkspaceKey', 'parentTaskId', 'childTaskId', 'expectedRevision', 'childRevision', 'sessionKey', 'operationId', 'confirmRebindFocus', 'short'])],
  ['task resume', new Set(['workspace', 'workspaceKey', 'taskId', 'sessionKey', 'expectedRevision', 'owner', 'reviewedHead', 'currentDigests', 'receipts', 'activate', 'short'])],
  ['task preview', new Set(['workspace', 'workspaceKey', 'taskId', 'sessionKey', 'expectedRevision', 'owner', 'reviewedHead', 'currentDigests', 'receipts', 'activate', 'short'])],
  ['task reconcile', new Set(['workspace', 'workspaceKey', 'taskId', 'sessionKey', 'expectedRevision', 'owner', 'reviewedHead', 'currentDigests', 'receipts', 'activate', 'short'])],
  ['task inspect', new Set(['workspace', 'workspaceKey', 'taskId', 'allBranches', 'short'])],
  ['task list', new Set(['workspace', 'workspaceKey', 'offset', 'limit', 'allBranches', 'short'])],
  ['task handoff', new Set(['workspace', 'workspaceKey', 'taskId', 'allBranches', 'short'])],
  ['task export', new Set(['workspace', 'workspaceKey', 'offset', 'limit', 'allBranches', 'short'])],
  ['task purge', new Set(['workspace', 'finishedTaskDays', 'apply', 'planId', 'at', 'confirmUserAuthorized'])],
  ['task clear', new Set(['confirmClearAll', 'backupConfirmed'])],
  ['task checkpoint', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'operationId', 'owner', 'title', 'goal', 'step', 'decisions', 'constraints', 'unresolved', 'next', 'files', 'jobs', 'plan', 'adopt', 'reviewedHead', 'reviewedRevision', 'short'])],
  ['task pickup', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'offset', 'limit', 'date', 'title', 'plan', 'observeJobs', 'short'])],
  ['task expand', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'section', 'offset', 'plan', 'observeJobs', 'short'])],
  ['task claim', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'operationId', 'owner', 'reviewedRevision', 'plan', 'observeJobs', 'short'])],
  ['task release', new Set(['workspace', 'workspaceKey', 'taskId', 'expectedRevision', 'operationId', 'owner', 'short'])],
  ['task bookmark', new Set(['workspace', 'workspaceKey', 'conversationId', 'step', 'short'])],
]);

const BOOLEAN_PAYLOAD_KEYS = new Set([
  'short', 'observeJobs', 'activate', 'verify', 'apply',
  'confirmUserAuthorized', 'confirmClearAll', 'backupConfirmed',
  'adopt', 'unblockConfirmed', 'allBranches', 'confirmAbandon', 'confirmRebindFocus',
]);

async function attachJobSourceIfRequested(opts, workspace, enabled) {
  if (!enabled || !workspace) return;
  try {
    const fs = await import('node:fs');
    const base = fs.existsSync(new URL('../gemlatch-web/relay-account.mjs', import.meta.url))
      ? '../gemlatch-web/' : '../skills/gemlatch-web/scripts/';
    const { resolveTrustedAccountHash } = await import(base + 'relay-account.mjs');
    const { resolveDefaultJobsDir } = await import(base + 'handoff.mjs');
    opts.jobSource = { jobsDir: resolveDefaultJobsDir('', workspace), accountHash: resolveTrustedAccountHash().accountHash };
  } catch { /* 无法确认账号或路径时保留 unknown */ }
}

async function loadOptionalModule(relUrl) {
  try {
    return await import(relUrl);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function normalizeFlagKey(k) {
  if (k === 'confirm-user-authorized') return 'confirmUserAuthorized';
  if (k === 'confirm-clear-all') return 'confirmClearAll';
  if (k === 'backup-confirmed') return 'backupConfirmed';
  return k;
}

function parseIntStrict(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return { ok: false, error: `${field} 须为 ${min}–${max} 的整数` };
  }
  return { ok: true, value: n };
}

async function handleInbox(payload, opts) {
  if (!payload.workspace || typeof payload.workspace !== 'string' || !path.isAbsolute(payload.workspace)) {
    return failInput('snapshot inbox 需要绝对路径 --workspace。', 'snapshot', 'inbox', 'SCOPE_REQUIRED');
  }
  const offsetRes = payload.offset === undefined ? { ok: true, value: 0 } : parseIntStrict(payload.offset, 'offset', { min: 0 });
  if (!offsetRes.ok) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: offsetRes.error } });
  const limitRes = payload.limit === undefined ? { ok: true, value: 5 } : parseIntStrict(payload.limit, 'limit', { min: 1, max: 20 });
  if (!limitRes.ok) return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: limitRes.error } });

  const { resolveTrustedScope } = await import('./work/scope.mjs');
  const { withReadOnlyWorkDb } = await import('./work/db.mjs');
  const { overview, OVERVIEW_LABELS } = await import('./work/index-query.mjs');

  let scope;
  try {
    scope = resolveTrustedScope(payload.workspace, payload.workspaceKey || '', { requireVerified: true });
  } catch (err) {
    return envelope({ ok: false, code: err?.code || 'SCOPE_UNVERIFIED', data: { error: err?.message || '工作区无法核实' } });
  }

  const maxBytes = payload.short === true ? 2048 : 0;
  try {
    return withReadOnlyWorkDb(opts.dbPath, (db) => {
      if (!db) {
        return envelope({
          ok: true,
          code: 'OK',
          evidenceLevel: 'local',
          data: {
            basis: 'recorded_only',
            filesChecked: false,
            externalChecked: false,
            total: 0,
            offset: offsetRes.value,
            limit: limitRes.value,
            more: false,
            viewId: null,
            counts: Object.fromEntries(OVERVIEW_LABELS.map((k) => [k, 0])),
            items: [],
            hint: '当前工作库暂无任务记录。',
          },
        });
      }
      const data = overview(db, scope, {
        offset: offsetRes.value,
        limit: limitRes.value,
        redact: redactText,
        maxBytes,
      });
      return envelope({ ok: true, code: 'OK', evidenceLevel: 'local', data });
    });
  } catch (err) {
    return envelope({
      ok: false,
      code: err?.code === 'SCHEMA_UNSUPPORTED' ? err.code : 'SNAPSHOT_UNAVAILABLE',
      data: { error: err?.message || '当前工作库无法核实' },
    });
  }
}

async function handleSelect(payload, opts) {
  const allowed = new Set(['workspace', 'workspaceKey', 'previous', 'ordinal', 'short', 'observeJobs']);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      Object.keys(payload).some((k) => !allowed.has(k))) {
    return envelope({ ok: false, code: 'INVALID_INPUT', data: { error: 'snapshot select 仅接受 workspace、previous、ordinal。' } });
  }
  if (!payload.workspace || typeof payload.workspace !== 'string' || !path.isAbsolute(payload.workspace)) {
    return failInput('snapshot select 需要绝对路径 workspace。', 'snapshot', 'select', 'SCOPE_REQUIRED');
  }
  const { resolveTrustedScope } = await import('./work/scope.mjs');
  const { withReadOnlyWorkDb } = await import('./work/db.mjs');
  const { selectOrdinal } = await import('./work/index-query.mjs');
  const { continuity } = await import('./work/continuity.mjs');

  let scope;
  try {
    scope = resolveTrustedScope(payload.workspace, payload.workspaceKey || '', { requireVerified: true });
  } catch (err) {
    return envelope({ ok: false, code: err?.code || 'SCOPE_UNVERIFIED', data: { error: err?.message } });
  }

  let picked;
  try {
    picked = withReadOnlyWorkDb(opts.dbPath, (db) => {
      if (!db) {
        const err = new Error('NO_HISTORY');
        err.code = 'NO_HISTORY';
        throw err;
      }
      return selectOrdinal(db, scope, payload.previous, payload.ordinal, redactText);
    });
  } catch (err) {
    const code = err?.code || 'INVALID_SELECTION';
    return envelope({
      ok: false,
      code,
      data: err?.fresh ? { fresh: err.fresh, hint: '视图已变化，请按新页重新选择。' } : { error: err?.message || code },
    });
  }

  await attachJobSourceIfRequested(opts, payload.workspace, payload.observeJobs === true);
  const card = continuity('pickup', {
    workspace: payload.workspace,
    workspaceKey: payload.workspaceKey,
    taskId: picked.taskId,
    expectedRevision: picked.expectedRevision,
    short: payload.short !== false,
    observeJobs: payload.observeJobs === true,
  }, opts);
  return {
    ...card,
    data: card.ok
      ? { selected: { taskId: picked.taskId, expectedRevision: picked.expectedRevision, action: 'pickup' }, card: card.data }
      : card.data,
  };
}

function failInput(error, group, action, code = 'INVALID_INPUT') {
  return envelope({
    ok: false,
    code,
    data: {
      error,
      example: getExampleForError(group, action),
    },
  });
}

function extractHelpTarget(argv) {
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') break;
    if (a === '--help' || a === '-h') continue;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      const next = argv[i + 1];
      if (eq < 0 && next && !next.startsWith('-') &&
          (VALUE_FLAGS.has(key) || (BOOL_FLAGS.has(key) && ['true', 'false'].includes(next)))) i += 1;
      continue;
    }
    pos.push(a);
    if (pos.length >= 2) break;
  }
  return pos;
}

async function dispatch(argv) {
  // 先处理分层帮助，避免诸如 task clear --help 读 stdin、开数据库或进入写入分支。
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    const cleaned = argv[0] === 'help' ? argv.slice(1) : argv;
    const [hg, ha] = extractHelpTarget(cleaned);
    return envelope({ data: getWorkHelp(hg, ha) });
  }

  // 第一遍先分离旗标与位置参数，避免前置 --short / --db 等旗标掩盖真实 group/action。
  const probe = parseStrictCliArgs(argv, {
    boolFlags: BOOL_FLAGS,
    valueFlags: VALUE_FLAGS,
    allowUnknown: true,
  });
  if (!probe.ok) {
    const [pg, pa] = extractHelpTarget(argv);
    return failInput(probe.error, pg, pa);
  }
  const [prelimGroup, prelimAction] = probe.positional;
  const strictKnown = Boolean(STRICT_ACTIONS.get(prelimGroup)?.has(prelimAction));
  const unknownGroupWithFlags = prelimGroup && !['task', 'snapshot', 'review', 'verify', 'prefs', 'trace', 'proposal', 'study', 'case'].includes(prelimGroup);

  const parsed = (strictKnown || unknownGroupWithFlags)
    ? parseStrictCliArgs(argv, { boolFlags: BOOL_FLAGS, valueFlags: VALUE_FLAGS, allowUnknown: false })
    : probe;
  if (!parsed.ok) {
    return failInput(parsed.error, prelimGroup, prelimAction);
  }
  const { positional, flags: rawFlags } = parsed;
  const flags = Object.create(null);
  for (const [k, v] of Object.entries(rawFlags)) {
    flags[normalizeFlagKey(k)] = v;
  }

  const [group, action, extraArg, extraOverflow] = positional;
  if (!group) {
    return envelope({
      ok: false,
      code: 'INVALID_INPUT',
      data: { usage, example: 'node scripts/agy-work.mjs --help', hint: '使用 --help 查看分层操作组与只读示例。' },
    });
  }
  if (extraOverflow !== undefined) {
    return failInput(`不支持的额外位置参数: ${extraOverflow}`, group, action);
  }

  if (group === 'task' && action === 'clear') {
    if (extraArg !== undefined || Object.keys(flags).some((k) => !['db', 'config', 'confirmClearAll', 'backupConfirmed'].includes(k))) {
      return failInput('task clear 清空整个工作库的任务索引，不支持按项目或编号清除。请核对 --db 路径。', group, action);
    }
  }
  if (group === 'task' && action === 'purge' && extraArg !== undefined) {
    return failInput('task purge 不支持位置参数或按编号清理。请仅传 --workspace 与可选 --finishedTaskDays。', group, action);
  }
  if (group === 'snapshot' && ['inbox', 'select', 'control-center'].includes(action) && extraArg !== undefined) {
    return failInput(`snapshot ${action} 不支持额外位置参数`, group, action);
  }

  let stdinPayload;
  try { stdinPayload = readStdinJsonSync(Boolean(flags.stdin)); }
  catch { return failInput('--stdin 需要有效的 JSON 对象', group, action); }

  const merged = mergeNoConflict(stdinPayload, flags);
  if (!merged.ok) {
    return failInput(merged.error, group, action);
  }
  const payload = merged.payload;
  if (extraArg !== undefined) {
    const posKey = group === 'prefs' ? 'key' : group === 'case' ? 'caseId' : group === 'review' ? 'designRef' : 'taskId';
    if (Object.hasOwn(payload, posKey) && payload[posKey] !== undefined && String(payload[posKey]) !== String(extraArg)) {
      return failInput(`位置参数与 --stdin/旗标字段 ${posKey} 冲突`, group, action);
    }
    if (!payload[posKey]) payload[posKey] = extraArg;
  }

  const keySpec = `${group} ${action}`;
  const allowedKeys = ALLOWED_PAYLOAD_KEYS.get(keySpec);
  if (allowedKeys) {
    const badKey = Object.keys(payload).find((k) => !allowedKeys.has(k));
    if (badKey !== undefined) {
      return failInput(`${keySpec} 不支持的字段: ${badKey}`, group, action);
    }
    for (const bk of BOOLEAN_PAYLOAD_KEYS) {
      if (Object.hasOwn(payload, bk) && payload[bk] !== undefined && typeof payload[bk] !== 'boolean') {
        return failInput(`${bk} 须为布尔值`, group, action);
      }
    }
    for (const rk of ['expectedRevision', 'childRevision', 'reviewedRevision']) {
      if (!Object.hasOwn(payload, rk) || payload[rk] === undefined) continue;
      if (typeof payload[rk] === 'string' && Object.hasOwn(flags, rk)) {
        const parsedRev = parseIntStrict(payload[rk], rk, { min: 1 });
        if (!parsedRev.ok) return failInput(parsedRev.error, group, action);
        payload[rk] = parsedRev.value;
      } else if (typeof payload[rk] !== 'number' || !Number.isSafeInteger(payload[rk]) || payload[rk] < 1) {
        return failInput(`${rk} 须为正整数`, group, action);
      }
    }
    if (Object.hasOwn(payload, 'offset') && payload.offset !== undefined && typeof payload.offset === 'string' && Object.hasOwn(flags, 'offset')) {
      const o = parseIntStrict(payload.offset, 'offset', { min: 0 });
      if (!o.ok) return failInput(o.error, group, action);
      payload.offset = o.value;
    }
    if (Object.hasOwn(payload, 'limit') && payload.limit !== undefined && typeof payload.limit === 'string' && Object.hasOwn(flags, 'limit')) {
      const l = parseIntStrict(payload.limit, 'limit', { min: 1, max: 500 });
      if (!l.ok) return failInput(l.error, group, action);
      payload.limit = l.value;
    }
  }

  // 严格转换数值型 CLI 参数
  if (group === 'task' && action === 'purge') {
    if (Object.hasOwn(payload, 'finishedTaskDays') && typeof payload.finishedTaskDays === 'string') {
      const d = parseIntStrict(payload.finishedTaskDays, 'finishedTaskDays', { min: 1, max: 3650 });
      if (!d.ok) return failInput(d.error, group, action);
      payload.finishedTaskDays = d.value;
    }
    if (Object.hasOwn(payload, 'at') && typeof payload.at === 'string') {
      const a = parseIntStrict(payload.at, 'at', { min: 1 });
      if (!a.ok) return failInput(a.error, group, action);
      payload.at = a.value;
    }
  }

  const opts = {
    dbPath: flags.db || process.env.AGY_WORK_DB || '',
    explicitDb: Boolean(flags.db),
    configPath: flags.config || process.env.AGY_WORK_CONFIG || '',
    env: process.env,
    strictScope: group === 'task' && action !== 'clear',
    strictV2: group === 'task' && ['purge', 'clear'].includes(action),
  };

  if (group === 'snapshot' && action === 'inbox') {
    return handleInbox(payload, opts);
  }
  if (group === 'snapshot' && action === 'select') {
    return handleSelect(payload, opts);
  }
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
  if (group === 'task' && ['checkpoint', 'pickup', 'expand', 'claim', 'release'].includes(action)) {
    const { continuity } = await import('./work/continuity.mjs');
    await attachJobSourceIfRequested(opts, payload.workspace, payload.observeJobs === true && ['pickup', 'expand', 'claim'].includes(action));
    return continuity(action, payload, opts);
  }
  if (group === 'task') return (await import('./work/tasks.mjs')).handleTaskCommand(action, payload, opts);
  if (group === 'prefs') return (await import('./work/prefs.mjs')).handlePrefsCommand(action, payload, opts);
  if (group === 'trace') return (await import('./work/trace.mjs')).handleTraceCommand(action, payload, { ...opts, fromCli: true });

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
      // 保留各模块原有错误码；未知命令仅引导至已登记的只读帮助。
      if (['UNKNOWN_ACTION', 'UNKNOWN_GROUP'].includes(res.code) && !res.data?.example) {
        const group = res.data?.module ?? res.data?.group;
        res.data = { ...res.data, example: getExampleForError(group) };
      }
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
