// 本地阶段交接。只检查显式指定的证据，不执行记录中的命令。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {gitContext} from './work/git-context.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const git=(...args)=>execFileSync('git',['--no-optional-locks',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}).trimEnd();
const check=b=>{if(!b) throw Error('无效交接数据或路径');};
const read=p=>JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const line=(x,n=300)=>{check(typeof x==='string' && x.trim() && x.length<=n && !/[\x00-\x1f]/.test(x));return x;};
function save(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=file+'.'+randomUUID();
  fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600});
  try{fs.renameSync(tmp,file);}finally{fs.rmSync(tmp,{force:true});}
}
async function main(){
  const [action,id,key]=process.argv.slice(2);
  if(process.argv.slice(2).includes('--help') || action==='help') return {
    usage:'agy-resume.mjs list | resume <会话> | facts',
    hint:'在已有提交的 Git 项目中只读查询。save、remember 读入 JSON，clear、forget 删除指定记录。'
  };
  const context=gitContext(process.cwd());
  const root=fs.realpathSync(context.root);
  process.chdir(root);
  const repo=fs.realpathSync(context.repo);
  const head=context.head;
  const branch=context.branch||'@'+head;
  const base=path.join(process.env.AGY_RESUME_HOME||path.join(os.homedir(),'.gemini','agy-resume'),hash(JSON.stringify([repo,root,branch])));
  const names=dir=>fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>/^[a-f0-9]{64}\.json$/.test(f)):[];
  const facts=path.join(base,'facts');
  if(action==='list')return names(base).map(f=>{
    const {session,goal,at}=read(path.join(base,f));return {session,goal:goal.slice(0,80),at};
  }).sort((a,b)=>b.at.localeCompare(a.at)).slice(0,10);
  const session=line(id,100);
  const file=path.join(base,hash(session)+'.json');
  const fact=()=>path.join(facts,hash(line(key,80))+'.json');
  function evidence(name){
    line(name);
    check(!path.isAbsolute(name)&&!name.includes(':')&&!name.split(/[\\/]/).some(s=>['..','.git'].includes(s)));
    const p=path.resolve(name);
    try{
      const rel=path.relative(root,fs.realpathSync(p));
      check(!path.isAbsolute(rel)&&!rel.startsWith('..')&&rel.split(path.sep)[0]!=='.git');
      const st=fs.statSync(p);
      check(st.isFile()&&st.size<=32*1024*1024);
      return hash(fs.readFileSync(p));
    }catch(e){if(e.code==='ENOENT')return null;throw e;}
  }
  function review(x){
    try{const current=evidence(x.source);return {...x,state:!current?'missing':current===x.digest?'valid':'changed',digest:undefined};}
    catch{return {...x,state:'unavailable',digest:undefined};}
  }
  const record=x=>{const digest=evidence(x.source);check(digest);return {source:x.source,digest,result:line(x.result)};};
  const input=()=>read(0);
  const changes=()=>hash(git('status','--porcelain=v1','-z','--untracked-files=normal'));
  if(action==='save'){
    const x=input(),jobs=x.jobs??[],jobRefs=x.jobRefs??[];
    check(Array.isArray(jobs)&&jobs.length<=30&&jobs.every(j=>/^gl_\d{8}_\d{6}_[0-9a-f]{6}$/.test(j)));
    check(Array.isArray(jobRefs)&&jobRefs.length<=30&&jobRefs.every(r=>{
      if(!r||typeof r!=='object') return false;
      const b=r.backend,id=r.jobId;
      if(typeof id!=='string') return false;
      if(b==='gemlatch') return /^gl_\d{8}_\d{6}_[0-9a-f]{6}$/.test(id);
      if(b==='codex') return /^[a-zA-Z0-9_-]{4,64}$/.test(id);
      if(b==='local') return /^[a-zA-Z0-9_.:-]{2,64}$/.test(id);
      return false;
    }));
    check(Array.isArray(x.verified)&&x.verified.length<=50);
    const saved={session,at:new Date().toISOString(),head,changes:changes(),goal:line(x.goal),constraints:line(x.constraints),
      verified:x.verified.map(record),pending:line(x.pending),next:line(x.next),jobs:[...new Set(jobs)]};
    if(jobRefs.length) saved.jobRefs=jobRefs.map(r=>({backend:r.backend,jobId:r.jobId,lastSeen:typeof r.lastSeen==='string'?line(r.lastSeen,32):'unknown'}));
    save(file,saved);
    return {saved:true};
  }
  if(action==='remember'){save(fact(),{key,...record(input())});return {saved:true};}
  if(action==='forget'||action==='clear'){fs.unlinkSync(action==='forget'?fact():file);return {removed:true};}
  if(action==='facts')return names(facts).map(f=>review(read(path.join(facts,f))));
  if(action==='resume'){
    const x=read(file);
    check(x.session===session);
    const glIdsFromRefs=Array.isArray(x.jobRefs)?x.jobRefs.filter(r=>r.backend==='gemlatch').map(r=>r.jobId):[];
    let dir=process.env.AGY_JOBS_DIR;
    if((x.jobs.length||glIdsFromRefs.length)&&!dir){
      const installed=new URL('../skills/gemlatch-web/scripts/handoff.mjs',import.meta.url);
      try{dir=(await import(fs.existsSync(installed)?installed:new URL('../gemlatch-web/handoff.mjs',import.meta.url))).resolveDefaultJobsDir('',root);}
      catch{}
    }
    const readGl=job=>{
      try{
        const m=read(path.join(dir,job+'.json'));
        if(m.job_id===job&&/^[a-z_]{1,32}$/.test(m.status))return {job,recorded:m.status};
      }catch{}
      return {job,recorded:'unknown'};
    };
    const jobs=x.jobs.map(readGl);
    const jobRefs=Array.isArray(x.jobRefs)?x.jobRefs.map(r=>{
      if(r.backend==='gemlatch') return {backend:'gemlatch',jobId:r.jobId,recorded:readGl(r.jobId).recorded,lastSeen:r.lastSeen||'unknown'};
      return {backend:r.backend,jobId:r.jobId,recorded:'unknown',lastSeen:r.lastSeen||'unknown'};
    }):undefined;
    const out={...x,headChanged:x.head!==head,statusChanged:x.changes!==changes(),changes:undefined,
      verified:x.verified.map(review),jobs,factKeys:names(facts).map(f=>read(path.join(facts,f)).key)};
    if(jobRefs!==undefined) out.jobRefs=jobRefs;
    return out;
  }
  throw Error('未知命令');
}
main().then(x=>console.log(JSON.stringify(x))).catch(()=>{console.error('交接失败，请检查分支、会话、输入和文件，退回人工交接。');process.exitCode=1;});
