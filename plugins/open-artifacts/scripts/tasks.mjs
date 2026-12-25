// 本机只读聚合。只有当前清单中的文件可通过任务入口定位。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const digest=x=>createHash('sha256').update(x).digest('hex');
const base=new URL('../../../skills/gemlatch-web/scripts/',import.meta.url);
const modules=fs.existsSync(base)?base:new URL('../../../gemlatch-web/',import.meta.url);
const labels=new Map(Object.entries({queued:'排队',submitted:'已发送',dispatching:'发送中',send_unknown:'发送不明，需复核',
  sent:'已取得会话地址，待核实',submitting:'提交中（禁止重派）',chat_bound:'已绑定会话，待核实',accepted:'已确认入队',
  generating:'生成中',extracted:'已提取，待验收',verified:'已验收',
  running:'运行中',prepared:'已准备',awaiting_user:'等待确认',restart_pending:'等待恢复',delegate_failed:'异常',
  failed:'异常',needs_review:'需复核',completed:'等待验收',dry_run:'仅预演'}));
const forbidRedispatchStates=new Set(['sent','submitting','chat_bound','accepted','generating','extracted','verified','send_unknown','background_send_unknown','needs_review','content_approved','completed']);

export function safeFile(root,p){
  if(!root||!p||!path.isAbsolute(root)||!path.isAbsolute(p)||/^[/\\]{2}/.test(p)||p.slice(3).includes(':'))throw Error('路径无效');
  const rel=path.relative(root,p);
  if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||path.relative(fs.realpathSync(root),path.resolve(root))!==''||
      path.relative(fs.realpathSync(p),path.resolve(p))!==''||!fs.statSync(p).isFile())throw Error('越界或缺失');
  return p;
}
function json(root,p){
  safeFile(root,p);
  if(fs.statSync(p).size>65536)throw Error('记录过长');
  return JSON.parse(fs.readFileSync(p,'utf8').replace(/^\uFEFF/,''));
}
function entries(dir){
  try{return fs.readdirSync(dir).filter(n=>/^gl_\d{8}_\d{6}_[a-f0-9]{6}\.json$/.test(n)).sort().reverse().slice(0,40);}
  catch{return [];}
}
export async function tasks(info,env=process.env){
  const rows=[],files=new Map();
  const workspace=info.cwd;
  function add(row,root,p){
    if(p)try{
      const target=safeFile(root,p), stat=fs.statSync(target);
      const key=digest(JSON.stringify([row.source,row.id,target,stat.size,stat.mtimeMs]));
      files.set(key,{root,target});
      Object.assign(row,{key,name:path.relative(root,p),bytes:stat.size,at:Math.max(row.at||0,stat.mtimeMs)});
    }catch{row.state='路径不可用';}
    rows.push(row);
  }
  for(const d of info.dirs||[]){
    if(!['workspace-sub','workspace-root','brain'].includes(d.kind))continue;
    for(const p of d.files)add({source:'AGY',id:info.conversationId,state:'有写入记录'},d.kind==='brain'?info.brainDir:workspace,p);
  }
  let jobs=env.AGY_JOBS_DIR;
  if(!jobs)try{jobs=(await import(new URL('handoff.mjs',modules))).resolveDefaultJobsDir('',workspace);}catch{}
  for(const dir of new Set([jobs,env.AGY_SCRIPT_JOBS].filter(Boolean))){
    for(const n of entries(dir)){
      const id=n.slice(0,-5), p=path.join(dir,n);
      const row={id,source:dir===jobs?'网页':'脚本',state:'未知'};
      try{
        const m=json(dir,p);
        row.at=fs.statSync(p).mtimeMs;
        if(m.job_id!==id)throw Error();
        row.state=labels.get(m.status)||'未知';
        row.stage=m.stage||m.status||'';
        row.reason=m.extract_reason||m.error_reason||m.reason||'';
        row.can_recover=Boolean(m.can_recover);
        row.forbid_redispatch=Boolean(m.clicked===true||forbidRedispatchStates.has(String(m.stage||'').toLowerCase())||forbidRedispatchStates.has(String(m.status||'').toLowerCase()));
        let root=workspace;
        if(dir===jobs&&m.backend==='desktop'){
          row.source='桌面';
          root=env.AGY_DESKTOP_ROOT;
          if(!root||!/^agy-desktop-[a-z0-9_-]{4,}$/i.test(path.basename(root))||path.resolve(root,id)!==m.handoff_dir||!/^result\.(md|xlsx|docx)$/.test(path.basename(m.out_file))||
            path.dirname(m.out_file)!==path.join(root,id,'output'))throw Error();
          const done=path.join(root,id,'DONE.json');
          if(fs.existsSync(done)){
            safeFile(root,done);
            safeFile(root,m.out_file);
            const start=Date.parse(m.created_at);
            if(!Number.isFinite(start)||fs.statSync(done).mtimeMs+1000<start||fs.statSync(m.out_file).mtimeMs+1000<start)throw Error();
            const {inspectDesktop}=await import(new URL('desktop.mjs',modules));
            const result=inspectDesktop(m);
            if(!result.ready||result.status!=='artifact_verified'||!['queued','submitted','restart_pending'].includes(m.status))throw Error();
            row.state='产物已校验';
            row.at=Math.max(row.at,fs.statSync(done).mtimeMs);
          }else{
            if(fs.existsSync(path.join(root,'STOP'))||fs.existsSync(path.join(root,'EXIT.json')))row.state='接力已停，需复核';
            rows.push(row);continue;
          }
        }else if(!workspace||!m.workdir||path.resolve(m.workdir)!==path.resolve(workspace))continue;
        if(row.source==='脚本'&&m.status==='content_approved'){
          const f=safeFile(root,m.out_file);
          if(fs.statSync(f).size>16*1024*1024||digest(fs.readFileSync(f))!==m.sha256)throw Error();
          row.state='内容通过（脚本记录）';
        }
        const ready=['completed','content_approved','succeeded','ok'].includes(m.status)||row.state==='产物已校验';
        if(row.state==='未知'&&ready)row.state='等待验收';
        add(row,root,ready?m.out_file:null);
      }catch{rows.push({...row,state:'需复核'});}
    }
  }
  let batchSummary=null;
  if(env.AGY_BATCH_LEDGER&&fs.existsSync(env.AGY_BATCH_LEDGER)){
    try{
      const {loadBatchLedger,formatBatchStatusSummary}=await import(new URL('batch-ledger.mjs',modules));
      batchSummary=formatBatchStatusSummary(loadBatchLedger(env.AGY_BATCH_LEDGER),{runnerActive:false});
    }catch{}
  }
  const out={rows:rows.sort((a,b)=>(b.at||0)-(a.at||0)),files};
  if(batchSummary)out.batch=batchSummary;
  return out;
}
export function locate(files,key){
  const item=files.get(key);
  if(!item)throw Error('请刷新任务');
  return safeFile(item.root,item.target);
}
export function compare(files,keys){
  if(keys.length!==2)throw Error('请选择两个版本');
  const [a,b]=keys.map(k=>{
    const p=locate(files,k);
    if(fs.statSync(p).size>16*1024*1024)throw Error('仅比较 16 MiB 以内文件');
    return fs.readFileSync(p);
  });
  if(a.equals(b))return '两个版本字节一致';
  let i=0;
  while(i<Math.min(a.length,b.length)&&a[i]===b[i])i++;
  return '首个差异在第 '+(i+1)+' 字节，大小 '+a.length+' → '+b.length+' 字节';
}
