// Git 工作区只读定位。只返回路径和行号，不回显检索词或源码。
import { existsSync as fsExists } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename as pathBasename, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { probeGitContext } from './work/scope.mjs';
const run = promisify(execFile);
const terms = process.argv.slice(2);
const allowed = p => p.length <= 160 && !/[\x00-\x1f@]/.test(p) &&
  !/(^|\/)(?:notes|\.env[^/]*|\.gemini-handoff|config\.json|skills-map\.json|secret\.key|[^/]*\.(?:pem|pfx|key))($|\/)/i.test(p);

async function git(args) {
  try {
    const { stdout, stderr } = await run('git', ['--no-optional-locks','-c','core.fsmonitor=false',...args],
      { windowsHide:true, timeout:8000, maxBuffer:4*1024*1024 });
    if (stderr) throw Error();
    return stdout;
  } catch (e) {
    if (args[0]==='grep' && e.code===1 && !e.stderr && !e.stdout) return '';
    throw Error();
  }
}

function preview(items, n) {
  return {count:items.length,items:items.slice(0,n)};
}

// 按文件返回声明名与行号。正则只用于导航，不尝试解析整个语言或读取未跟踪路径。
const sourcePath = /\.(?:[cm]?[jt]sx?|py|ps1|psm1)$/i;
function declaration(line, name) {
  if (line.length > 5000) return;
  if (/\.ps(?:1|m1)$/i.test(name))
    return /^\s*(?:function|filter|class)\s+([a-z_][\w-]{0,79})(?=[\s({]|$)/i.exec(line)?.[1];
  if (/\.py$/i.test(name))
    return /^\s*(?:async\s+)?(?:def|class)\s+([_\p{L}][\p{L}\p{N}_]{0,79})(?=[\s(:])/u.exec(line)?.[1];
  const direct=/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s+|class\s+|interface\s+|type\s+|enum\s+)([a-zA-Z_$][\w$]{0,79})(?=[\s(<={]|$)/.exec(line);
  if(direct) return direct[1];
  return /^\s*(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][\w$]{0,79})\s*=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>)/.exec(line)?.[1];
}

async function outline(args) {
  let from=1;
  if(args[0]==='--from'){
    if(args.length!==3 || !/^[1-9]\d{0,6}$/.test(args[1]))throw Error();
    from=Number(args[1]);args=args.slice(2);
  }
  if(!args.length||args.length>4)throw Error();
  const list=args.map(x=>x.replaceAll('\\','/'));
  if(new Set(list).size!==list.length || list.some(p=>!allowed(p)||!sourcePath.test(p)||
    /[:*?[\]]/.test(p)||p.split('/').some(part=>!part||part==='.'||part==='..'||/[. ]$/.test(part)||part.toLowerCase()==='.git')))throw Error();
  const records=(await git(['--literal-pathspecs','ls-files','--stage','-z','--',...list])).split('\0').filter(Boolean);
  const paths=new Set(records.map(r=>/^100(?:644|755) [a-f0-9]+ 0\t(.+)$/.exec(r)?.[1]));
  if(records.length!==list.length||list.some(p=>!paths.has(p)))throw Error();
  const result={scope:'按参数顺序列声明候选 [行,名]，非完整语法树。next 可用 --from 单文件续查',files:[]};
  for(const p of list){
    let full=process.cwd();
    for(const part of p.split('/')){
      full=join(full,part);
      if((await lstat(full)).isSymbolicLink())throw Error();
    }
    const st=await lstat(full);
    if(!st.isFile()||st.nlink!==1||st.size>4*1024*1024)throw Error();
    const src=new TextDecoder('utf-8',{fatal:true}).decode(await readFile(full));
    if(src.includes('\0'))throw Error();
    const lines=src.split(/\r\n?|\n/);
    if(lines.at(-1)==='')lines.pop();
    if(from>lines.length&&from!==1)throw Error();
    const item={lines:lines.length,defs:[],next:null};
    for(let i=from-1;i<lines.length;i++){
      const symbol=declaration(lines[i],p);
      if(!symbol)continue;
      item.defs.push([i+1,symbol]);
      if(Buffer.byteLength(JSON.stringify(item))>Math.floor(3800/list.length)){
        item.defs.pop();item.next=i+1;break;
      }
    }
    result.files.push(item);
  }
  console.log(JSON.stringify(result));
}

// 解析 --brief [--query <符号>]... 模式（一次汇总 Git 项目、暂存/未暂存/未跟踪、符号命中和建议验证）
function isAgyKitRepo(rootDir) {
  try {
    return fsExists(join(rootDir, 'scripts', 'agy-regress.mjs')) &&
      fsExists(join(rootDir, 'install.ps1')) &&
      fsExists(join(rootDir, 'plugins', 'token-guard', 'plugin.json'));
  } catch {
    return false;
  }
}

async function brief(args) {
  const queries = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--query') {
      const q = args[i + 1];
      if (!q || !q.trim() || q.length > 100 || /[\r\n]/.test(q)) throw Error();
      queries.push(q);
      i += 1;
    } else if (args[i].startsWith('--query=')) {
      const q = args[i].slice(8);
      if (!q.trim() || q.length > 100 || /[\r\n]/.test(q)) throw Error();
      queries.push(q);
    } else if (args[i].startsWith('--')) {
      throw Error();
    } else {
      if (!args[i].trim() || args[i].length > 100 || /[\r\n]/.test(args[i])) throw Error();
      queries.push(args[i]);
    }
  }
  if (queries.length > 6) throw Error();

  const cwd = process.cwd();
  const probed = probeGitContext(cwd);
  if (probed.status !== 'git_ok') {
    const noteMap = {
      non_git_confirmed: '当前目录非 Git 仓库，已跳过 Git 状态与符号搜索。',
      no_commits: '当前目录是 Git 仓库但尚无首个提交，已跳过基于 HEAD 的状态与符号搜索。',
      git_unavailable: 'Git 命令不可用或探测超时，已降级跳过 Git 状态与符号搜索。',
      permission_denied: '无权访问 .git 目录，已降级跳过 Git 状态与符号搜索。',
    };
    console.log(JSON.stringify({
      mode: 'brief',
      isGit: probed.status === 'no_commits',
      probeStatus: probed.status,
      probeReason: probed.reason || '',
      project: pathBasename(cwd),
      changes: { staged: [], unstaged: [], untracked: [], counts: { staged: 0, unstaged: 0, untracked: 0 } },
      hits: [],
      suggestedValidation: null,
      truncated: false,
      note: noteMap[probed.status] || '无法确认 Git 状态，已降级跳过 Git 状态与符号搜索。',
    }));
    return;
  }
  const gitRoot = probed.root;
  const branch = probed.branch;
  const head = probed.head.slice(0, 12);

  const [statusRaw, matchesRaw] = await Promise.all([
    git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignore-submodules=all', '--', '.']),
    queries.length
      ? git([
          'grep', '-z', '-n', '-I', '-F', '--no-textconv',
          ...queries.flatMap((q) => ['-e', q]),
          '--', '.',
          ...['notes', '**/notes/**', '**/.env*', '**/config.json', '**/skills-map.json', '**/secret.key', '**/.gemini-handoff/**', '*.pem', '*.key', '*.pfx'].map((p) => ':(exclude)' + p),
        ])
      : '',
  ]);

  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const entry of statusRaw.split('\0').filter(Boolean)) {
    const x = entry[0];
    const y = entry[1];
    const p = entry.slice(3);
    if (!allowed(p)) continue;
    if (x === '?' && y === '?') untracked.push(p);
    else {
      if (x && x !== ' ') staged.push(p);
      if (y && y !== ' ') unstaged.push(p);
    }
  }

  const hits = queries.map(() => ({ count: 0, items: [] }));
  for (const [, p, line, body] of matchesRaw.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)) {
    if (!allowed(p)) continue;
    queries.forEach((q, i) => {
      if (!body.includes(q)) return;
      hits[i].count += 1;
      if (hits[i].items.length < 6) hits[i].items.push(`${p}:${line}`);
    });
  }

  const isKit = isAgyKitRepo(gitRoot);
  const suggestedValidation = isKit
    ? 'node scripts/agy-regress.mjs'
    : null;
  const truncated = staged.length > 10 || unstaged.length > 10 || untracked.length > 10 || hits.some((h) => h.count > 6);

  console.log(JSON.stringify({
    mode: 'brief',
    isGit: true,
    probeStatus: 'git_ok',
    project: pathBasename(gitRoot),
    branch,
    head,
    changes: {
      staged: staged.slice(0, 10),
      unstaged: unstaged.slice(0, 10),
      untracked: untracked.slice(0, 10),
      counts: { staged: staged.length, unstaged: unstaged.length, untracked: untracked.length },
    },
    hits,
    truncated,
    ...(truncated ? { nextHint: '部分结果已截断；查看完整变更用 git status，精确定位用 agy-read.mjs --mode symbol 或 agy-map.mjs --outline。' } : {}),
    suggestedValidation,
    note: isKit ? '建议按变更运行 agy-regress.mjs（本工具不自动执行任何建议命令）。' : '普通项目不默认运行 agy-kit 测试（本工具只读不执行）。',
  }));
}

async function main() {
  if (terms.length === 1 && terms[0] === '--help') {
    console.log(JSON.stringify({usage:'agy-map.mjs [词1 ... 词6]  在 Git 项目根目录定位已跟踪文件，按输入顺序返回命中数和前六处位置。\n' +
      'agy-map.mjs --brief [--query 符号]...  汇总项目、暂存/未暂存/未跟踪、符号位置与建议验证。\n' +
      'agy-map.mjs --outline [--from 行号] 文件...  提取声明候选，限 1–4 个源码文件。\n' +
      '如需搜索字面量 --help，请使用 -- --help。'}));
    return;
  }
  if (terms[0] === '--brief') return brief(terms.slice(1));
  if(terms[0]==='--outline' && terms.length>1)return outline(terms.slice(1));
  if (terms[0] === '--' && terms.length > 1) terms.shift();
  if(terms.length>6 || terms.some(t=>!t.trim() || t.length>100 || /[\r\n]/.test(t)))
    throw Error();
  const [files,status,matches] = await Promise.all([
    git(['ls-files','-z','--cached','--deduplicate','--','.']),
    git(['status','--porcelain=v1','-z','--no-renames','-uno','--ignore-submodules=all','--','.']),
    terms.length ? git(['grep','-z','-n','-I','-F','--no-textconv',...terms.flatMap(t=>['-e',t]),
      '--','.',...['notes','**/notes/**','**/.env*','**/config.json','**/skills-map.json','**/secret.key','**/.gemini-handoff/**','*.pem','*.key','*.pfx'].map(p=>':(exclude)'+p)]) : ''
  ]);
  const paths=files.split('\0').filter(Boolean).filter(allowed);
  const roots=[...new Set(paths.map(p=>p.replace(/\/.*$/, '/')))].sort((a,b)=>Number(b.endsWith('/'))-Number(a.endsWith('/')));
  const changes=status.split('\0').filter(s=>s && allowed(s.slice(3)));
  // 高频词只保存前六处。总数仍来自全部匹配行。
  const hits=terms.map(()=>({ count: 0, items: [] }));
  for(const [,path,line,body] of matches.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)){
    if(!allowed(path)) continue;
    terms.forEach((t,i)=>{
      if(!body.includes(t)) return;
      hits[i].count++;
      if(hits[i].items.length < 6) hits[i].items.push(path+':'+line);
    });
  }
  console.log(JSON.stringify({scope:'仅已跟踪文件，过滤敏感路径，按参数顺序列出命中，每组仅展示前几项',
    files:paths.length,top:preview(roots,16),changed:preview(changes,10),hits}));
}
main().catch(()=>{
  if(terms[0]==='--outline') console.error('声明定位失败。使用 --outline [--from 行号] 已跟踪的相对路径，限 JS/TS、Python 或 PowerShell 普通 UTF-8 源码。示例：node scripts/agy-map.mjs --outline scripts/agy-work.mjs');
  else if(terms[0]==='--brief') console.error('项目汇总失败。请在 Git 项目根目录使用最多 6 个短字面词。示例：node scripts/agy-map.mjs --brief --query parseStrictCliArgs');
  else console.error('定位失败。请在 Git 项目根目录使用 0–6 个短字面词，检查 Git 或缩小检索范围（每项上限 4 MiB、8 秒）。示例：node scripts/agy-map.mjs parseStrictCliArgs');
  process.exitCode=1;
});
