// Git 工作区只读定位。只返回路径和行号，不回显检索词或源码。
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

async function main() {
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
  const hits=terms.map(()=>[]);
  for(const [,path,line,body] of matches.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)){
    if(!allowed(path)) continue;
    terms.forEach((t,i)=>{if(body.includes(t)) hits[i].push(path+':'+line);});
  }
  console.log(JSON.stringify({scope:'仅已跟踪文件，过滤敏感路径，按参数顺序列出命中，每组仅展示前几项',
    files:paths.length,top:preview(roots,16),changed:preview(changes,10),hits:hits.map(h=>preview(h,6))}));
}
main().catch(()=>{
  console.error('定位失败。请在 Git 项目根目录使用 0–6 个短字面词，检查 Git 或缩小检索范围（每项上限 4 MiB、8 秒）。');
  process.exitCode=1;
});
