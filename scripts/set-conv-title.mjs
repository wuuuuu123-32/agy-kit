import {
  TitleError,
  getTitleState,
  normalizeConversationId,
  restoreTitle,
  setOrLockTitle,
  unlockTitle,
} from './conversation-title-core.mjs';

function printUsage(asJson = false) {
  const lines = [
    '用法:',
    '  node set-conv-title.mjs "<标题>" [--id <UUID>] [--if-empty] [--auto] [--json]',
    '  node set-conv-title.mjs "<标题>" --force [--id <UUID>] [--json]',
    '  node set-conv-title.mjs --restore [--id <UUID>] [--json]',
    '  node set-conv-title.mjs --status [--id <UUID>] [--json]',
    '  node set-conv-title.mjs --unlock [--id <UUID>] [--json]',
  ];
  if (!asJson) console.error(lines.join('\n'));
}

function parseCliArgs(argv) {
  let rawId = '';
  let seenId = false;
  let force = false;
  let restore = false;
  let status = false;
  let unlock = false;
  let ifEmpty = false;
  let autoMode = false;
  let json = false;
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--restore') {
      restore = true;
    } else if (arg === '--status') {
      status = true;
    } else if (arg === '--unlock') {
      unlock = true;
    } else if (arg === '--if-empty') {
      ifEmpty = true;
    } else if (arg === '--auto') {
      autoMode = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, json };
    } else if (arg === '--id') {
      if (seenId) throw new TitleError('INVALID_ARGS', '参数 --id 不允许重复指定');
      if (i + 1 >= argv.length) throw new TitleError('INVALID_ARGS', '参数 --id 缺少对话 UUID');
      const next = String(argv[++i] || '');
      if (next.startsWith('-')) throw new TitleError('INVALID_ARGS', `参数 --id 的值非法: ${next}`);
      rawId = next;
      seenId = true;
    } else if (arg.startsWith('--id=')) {
      if (seenId) throw new TitleError('INVALID_ARGS', '参数 --id 不允许重复指定');
      rawId = arg.slice('--id='.length);
      seenId = true;
    } else if (arg.startsWith('-')) {
      throw new TitleError('INVALID_ARGS', `未知参数: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const exclusiveCount = Number(force) + Number(restore) + Number(status) + Number(unlock);
  if (exclusiveCount > 1) {
    throw new TitleError('INVALID_ARGS', '--force、--restore、--status、--unlock 互斥，不可同时使用');
  }
  if ((restore || status || unlock) && positional.length > 0) {
    throw new TitleError('INVALID_ARGS', '--restore / --status / --unlock 模式下不应传入标题参数');
  }
  if (ifEmpty && (force || restore || status || unlock)) {
    throw new TitleError('INVALID_ARGS', '--if-empty 仅用于首次安全命名，不可与 --force / --restore / --status / --unlock 同用');
  }
  if (positional.length > 1) {
    throw new TitleError('INVALID_ARGS', '请将对话标题用双引号括起作为单个参数传入');
  }
  if (!restore && !status && !unlock && positional.length === 0) {
    throw new TitleError('INVALID_ARGS', '缺少对话标题（或使用 --restore / --status / --unlock）');
  }

  const envId = String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const targetId = seenId ? rawId : envId;
  if (!targetId) {
    throw new TitleError('INVALID_ARGS', '缺少对话 ID（未提供 --id 且环境变量 ANTIGRAVITY_CONVERSATION_ID 为空）');
  }
  const convId = normalizeConversationId(targetId);

  return {
    help: false,
    convId,
    force,
    restore,
    status,
    unlock,
    ifEmpty,
    autoMode,
    json,
    title: positional[0] ?? '',
  };
}

function formatTextResult(mode, res) {
  const shortId = res.convId ? res.convId.slice(0, 8) : res.conversationId?.slice(0, 8);
  if (mode === 'status') {
    const stateLabel = {
      locked: '已锁定且一致',
      missing: '标题已丢失（待恢复）',
      conflict: '与锁定标题不一致',
      unlocked: '未锁定',
    }[res.state] || res.state;
    return [
      `对话 (${shortId}): ${stateLabel}`,
      `  展示标题: ${res.displayTitle}`,
      res.lockedTitle ? `  锁定标题: ${res.lockedTitle} (rev=${res.revision})` : '  锁定标题: (无)',
      `  远端标题: ${res.remoteTitle || '(空)'}`,
      `  服务状态: ${res.serviceStatus}${res.serviceError ? ` (${res.serviceError})` : ''}`,
    ].join('\n');
  }

  switch (res.status) {
    case 'updated':
      return `已设置并锁定对话标题: ${res.title} (${shortId})`;
    case 'unchanged':
      return res.locked === false
        ? `当前对话未锁定，无需解锁 (${shortId})`
        : `已锁定，无需改名: ${res.title}`;
    case 'restored':
      return `已恢复锁定标题: ${res.title} (${shortId})`;
    case 'unlocked':
      return `已解除本地锁定: ${res.previousTitle} (${shortId})`;
    case 'preserved_remote':
      return `远端已有显式标题「${res.remoteTitle}」，已跳过覆盖（如需改名请加 --force）`;
    case 'conflict':
      return `标题冲突：远端为「${res.remoteTitle}」，本地锁定为「${res.lockedTitle}」（如需强制覆盖请加 --force）`;
    case 'partial':
      return `警告: ${res.message}`;
    case 'uncertain':
      return `警告: ${res.message}`;
    default:
      return JSON.stringify(res);
  }
}

async function main() {
  const preJson = process.argv.includes('--json');
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    if (preJson) {
      console.log(JSON.stringify({ ok: false, errorCode: err.code || 'INVALID_ARGS', message: err.message }));
    } else {
      console.error(`错误 [${err.code || 'INVALID_ARGS'}]: ${err.message}`);
      printUsage(false);
    }
    process.exit(1);
  }

  if (opts.help) {
    printUsage(false);
    return;
  }

  try {
    let mode = 'set';
    let res;
    if (opts.status) {
      mode = 'status';
      res = await getTitleState({ convId: opts.convId, probeRemote: true });
    } else if (opts.restore) {
      mode = 'restore';
      res = await restoreTitle({ convId: opts.convId });
    } else if (opts.unlock) {
      mode = 'unlock';
      res = await unlockTitle({ convId: opts.convId });
    } else {
      res = await setOrLockTitle({
        convId: opts.convId,
        title: opts.title,
        force: opts.force,
        ifEmpty: opts.ifEmpty,
        autoMode: opts.autoMode,
      });
    }

    const isWarn = res.status === 'partial' || res.status === 'uncertain';
    if (opts.json) {
      console.log(JSON.stringify({ ok: !isWarn, ...res }));
    } else {
      console.log(formatTextResult(mode, res));
    }
    if (isWarn) process.exitCode = 2;
  } catch (err) {
    const code = err instanceof TitleError ? err.code : 'UNKNOWN_ERROR';
    const msg = err?.message || String(err);
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, errorCode: code, message: msg }));
    } else {
      console.error(`错误 [${code}]: ${msg}`);
    }
    process.exit(1);
  }
}

main();
