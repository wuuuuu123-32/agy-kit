// Git 工作区只读定位。只返回路径和行号，不回显检索词或源码。
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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

async function main() {
  if (terms.length === 1 && terms[0] === '--help') {
    console.log(JSON.stringify({usage:'agy-map.mjs [词1 ... 词6]  在 Git 项目根目录定位已跟踪文件，按输入顺序返回命中数和前六处位置。\n' +
      'agy-map.mjs --outline [--from 行号] 文件...  提取声明候选，限 1–4 个源码文件。\n' +
      '如需搜索字面量 --help，请使用 -- --help。'}));
    return;
  }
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
  if(terms[0]==='--outline') console.error('声明定位失败。使用 --outline [--from 行号] 已跟踪的相对路径，限 JS/TS、Python 或 PowerShell 普通 UTF-8 源码。');
  else console.error('定位失败。请在 Git 项目根目录使用 0–6 个短字面词，检查 Git 或缩小检索范围（每项上限 4 MiB、8 秒）。');
  process.exitCode=1;
});
