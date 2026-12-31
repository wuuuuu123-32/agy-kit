// 仅处理批量只读请求的输入、预算和去重。文件定位及读取统一交给 agy-read。
import path from 'node:path';

export const DEFAULT_BUDGET = 6000;
export const MIN_BUDGET = 500;
export const MAX_BUDGET = 24000;
const MAX_INPUT = 64 * 1024;
const modes = new Map([
  ['outline', []], ['range', ['range']], ['symbol', ['symbol']], ['search', ['pattern', 'context']],
]);

// 短命令只组装请求，路径、数量、预算及去重仍全部经过 runBatch。
export function parseBriefArgs(argv) {
  const items = [];
  let i = 0, workspace, budget;
  const take = () => {
    const value = argv[i++];
    requireValid(typeof value === 'string' && value.trim() && !value.startsWith('--'));
    return value;
  };
  while (i < argv.length) {
    const flag = argv[i++];
    if (flag === '--budget' && budget === undefined) {
      const raw = take();
      requireValid(/^[1-9]\d*$/.test(raw));
      budget = Number(raw);
    } else if (flag === '--workspace' && workspace === undefined) {
      workspace = take();
    } else {
      const mode = flag.slice(2);
      requireValid(flag.startsWith('--') && modes.has(mode) && items.length < 6);
      const item = {id:'v' + (items.length + 1), file:take(), mode};
      const selector = modes.get(mode)[0];
      if (selector) item[selector] = take();
      items.push(item);
    }
  }
  return {workspace, request:{items, budget:budget ?? 3000}};
}

function requireValid(condition) {
  if (!condition) throw new Error('invalid_batch');
}

function fields(value, allowed) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
}

export async function readBatchInput(stream) {
  requireValid(!stream.isTTY);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_INPUT) throw new Error('batch_input_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
}

const budgetOk = n => Number.isSafeInteger(n) && n >= MIN_BUDGET && n <= MAX_BUDGET;
const label = s => typeof s === 'string' && s.trim() && s.length <= 256 && !/[\x00-\x1f]/.test(s);

function planBatch(request) {
  fields(request, ['items', 'budget']);
  const {items, budget = DEFAULT_BUDGET} = request;
  requireValid(budgetOk(budget) && Array.isArray(items) && items.length >= 1 && items.length <= 6);
  const ids = new Set();
  let remaining = budget, unspecified = 0;
  for (const item of items) {
    requireValid(modes.has(item?.mode));
    fields(item, ['id','file','mode','budget',...modes.get(item.mode)]);
    requireValid(typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(item.id) && !ids.has(item.id));
    ids.add(item.id);
    requireValid(typeof item.file === 'string' && item.file.trim() && item.file.length <= 1024 && !/[\x00-\x1f]/.test(item.file));
    if (item.mode === 'symbol') requireValid(label(item.symbol));
    if (item.mode === 'search') {
      requireValid(label(item.pattern));
      if (item.context !== undefined) requireValid(Number.isInteger(item.context) && item.context >= 0 && item.context <= 8);
    }
    if (item.mode === 'range') {
      const match = typeof item.range === 'string' && /^(\d+)(?::(\d*))?$/.exec(item.range);
      requireValid(match && Number.isSafeInteger(+match[1]) && +match[1] >= 1 &&
        (!match[2] || (Number.isSafeInteger(+match[2]) && +match[2] >= +match[1])));
    }
    if (item.budget === undefined) unspecified++;
    else {
      requireValid(budgetOk(item.budget));
      remaining -= item.budget;
    }
  }
  requireValid(remaining >= unspecified * MIN_BUDGET);
  return items.map(item => ({...item, budget: item.budget ?? Math.floor(remaining / unspecified)}));
}

const privateNames = new Set([
  '.git','.gemini','.gemini-handoff','.codex','.ssh','.aws','.runtime','.state','.data',
  'notes','transcript','transcripts','session','sessions','.npmrc','.netrc','.pypirc','skills-map.json','gemini.md',
]);

// 同时检查请求路径与解析链接后的相对路径，拒绝绝对路径、ADS 和 Windows 路径别名。
export function batchPathError(file) {
  if (path.isAbsolute(file) || path.win32.isAbsolute(file) || /:/.test(file)) return 'path_outside_workspace';
  for (const part of file.split(/[\\/]/)) {
    if (part === '..') return 'path_outside_workspace';
    if (part === '.') continue;
    if (privateNames.has(part.toLowerCase()) || /[. ]$|~\d/.test(part) ||
        /^(?:\.env(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519))|secret|credential/i.test(part) ||
        /(?:^|[-_.])(?:config\.json|tokens?\.(?:json|txt)|passwords?\..*)$|\.(?:key|pem|pfx|p12|jsonl|sqlite|db)$/i.test(part)) {
      return 'sensitive_file_blocked';
    }
  }
}

// 顺序处理至多六项。重复视图仅返回引用，不重复发送正文或重试失败项。
export async function runBatch(request, read) {
  const plan = planBatch(request);
  const seen = new Map(), items = [];
  const summary = {requested:plan.length, read:0, reused:0, failed:0, truncated:0, textChars:0};
  for (const item of plan) {
    const {id,file,mode,budget,symbol,pattern,range,context=2} = item;
    const key = JSON.stringify([file,mode,budget,symbol,pattern,range,context]);
    const prior = seen.get(key);
    if (prior) {
      summary.reused++;
      if (!prior.ok) summary.failed++;
      items.push({id,ok:prior.ok,reusedFrom:prior.id,...(!prior.ok && {error:prior.error})});
      continue;
    }
    let view;
    const error = batchPathError(file);
    if (error) view = {ok:false,error};
    else {
      try { view = await read(item); }
      catch { view = {ok:false,error:'read_failed'}; }
    }
    let result;
    if (!view.ok) {
      summary.failed++;
      result = {id,ok:false,error:view.error};
    } else {
      const text = view.text.slice(0,budget).toWellFormed();
      const truncated = !!view.truncated || view.text.length > budget;
      summary.read++;
      summary.textChars += text.length;
      if (truncated) summary.truncated++;
      result = {id,ok:true,mode,text,truncated};
      for (const k of ['next','degraded','ambiguous','found','total_matches','candidates']) {
        if (view[k] !== undefined) result[k] = view[k];
      }
    }
    seen.set(key,result);
    items.push(result);
  }
  return {ok:summary.failed===0,mode:'batch',summary,items};
}
