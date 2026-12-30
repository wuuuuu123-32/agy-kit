// 短进度与只读接续。复用任务库，外部工作一律只返回记录。
import {planStamp,comparePlan,observeJob} from './resume-check.mjs';
import {resolveTrustedScope,isValidCalendarDate} from './scope.mjs';
import {assessResumeIdentity} from './index-query.mjs';
import {observationCache} from './maintenance.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {withReadOnlyWorkDb,withWorkDb} from './db.mjs';
import {hydrateTask,upsertEvidence,upsertJobRefs,hasPendingReturnLinkAsParent} from './tasks.mjs';
import {observeFile} from './evidence.mjs';
import {redactText,envelope,isModuleEnabled} from './redact.mjs';

const ok=data=>envelope({data});
const fail=(code,data=null)=>envelope({ok:false,code,data});
const check=(b,code='INVALID_INPUT')=>{if(!b)throw Object.assign(Error(),{reason:code});};
const bytes=x=>Buffer.byteLength(JSON.stringify(x));
const hash=x=>createHash('sha256').update(x).digest('hex');
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(x);
const clean=(s,n=160)=>{
  check(typeof s==='string'&&s.trim()&&s.length<=n&&!/[\x00-\x1f]/.test(s));
  return redactText(s.trim());
};
const lines=a=>{check(Array.isArray(a)&&a.length<=12);return a.map(x=>clean(x,100));};
const closed=s=>['done','cancelled'].includes(s);
const stamp=root=>{const s=fs.statSync(root);check(s.isDirectory());return hash([s.dev,s.ino,s.birthtimeMs].join('|'));};
const meta=(db,k)=>db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value;
const put=(db,k,v)=>db.prepare('INSERT OR REPLACE INTO meta(key,value,updated_at) VALUES(?,?,?)').run(k,v,Date.now());
const scope=(db,ws,taskId)=>db.prepare('SELECT * FROM tasks WHERE workspace_key=? AND task_id=?').get(ws.workspaceKey,taskId);
const marker=(ws,branch)=>'last:'+ws.workspaceKey+':'+hash(branch||'');
function sameBranch(row,ws){
  return !!row.is_git===ws.isGit && (row.git_branch||null)===(ws.gitBranch||null);
}
function refOk(ref){
  return typeof ref==='string'&&ref.length<=320&&ref===redactText(ref)&&!path.isAbsolute(ref)&&
    !/[:\x00-\x1f]/.test(ref)&&ref.split(/[\\/]/).every(x=>x&&!/^(?:\.{1,2}|\.git|\.env.*|notes|secret\.key|skills-map\.json|config\.json)$/i.test(x));
}
function observe(root,ref){
  if(!refOk(ref))return {status:'unknown'};
  try{
    const file=path.resolve(root,ref);
    const real=fs.realpathSync(file);
    if(path.relative(root,real).startsWith('..')||path.isAbsolute(path.relative(root,real))||fs.statSync(real).size>33554432)return {status:'unknown'};
  }catch(e){return {status:e.code==='ENOENT'?'missing':'unknown'};}
  return observeFile(root,ref);
}
function localDateKey(ms){
  const d=new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function review(t,ws){
  const problems=[],counts={same:0,changed:0,unknown:0,missing:0};
  const cachedObserve=observationCache(ref=>{
    const item=observe(ws.realPath,ref);
    return item;
  });
  for(const [i,item] of t.evidence.entries()){
    let obs={status:'unknown'};
    if(i<256&&refOk(item.ref)){
      try{
        const file=path.resolve(ws.realPath,item.ref);
        const real=fs.realpathSync(file);
        if(!path.relative(ws.realPath,real).startsWith('..')&&!path.isAbsolute(path.relative(ws.realPath,real))){
          const st=fs.statSync(real);
          if(st.isFile()&&st.size<=33554432){
            const identity=`${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
            obs=cachedObserve(item.ref,identity);
          }
        }
      }catch(e){obs={status:e.code==='ENOENT'?'missing':'unknown'};}
    }
    const status=obs.status==='observed'?(obs.digest===item.digest?'same':'changed'):obs.status;
    counts[status]++;
    if(status!=='same')problems.push({status,ref:refOk(item.ref)?item.ref:'[不可用]'});
  }
  return {counts,problems};
}
// 按完整 UTF-8 信封计费。整项取舍，避免截掉约束中的否定或条件。
function fitPickupCard(key,card,details){
  if(bytes(ok(card))<=1536)return ok(card);
  const sections={
    goal:['goal','step','next'],constraints:['constraints'],decisions:['decisions'],
    unresolved:['unresolved'],changes:['issues'],jobs:['jobRefs'],
  };
  function pack(fields){
    const expand=Object.keys(sections).filter(section=>{
      if(section==='goal')return sections.goal.some(k=>card[k]&&!fields[k]);
      const field=sections[section][0];
      return details[section].length>(fields[field]?.length??0);
    });
    // 长卡仍需按原版本复核；展示摘要不授予写入权。
    return ok({...key,...fields,more:true,expand});
  }
  const fields={};
  for(const k of ['next','step','goal','issues','jobRefs','constraints','unresolved','decisions']){
    if(!card[k]?.length)continue;
    fields[k]=card[k];
    if(bytes(pack(fields))>1536)delete fields[k];
  }
  const result=pack(fields);
  return bytes(result)<=1536?result:fail('ITEM_TOO_LARGE');
}
function preview(db,x,ws,action,source){
  if(!db)return fail('NO_HISTORY');
  let row;
  if(x.taskId){
    row=scope(db,ws,x.taskId);
    if(!row)return fail('TASK_NOT_FOUND');
  }else{
    const offset=x.offset===undefined?0:Number(x.offset);
    const limit=x.limit===undefined?5:Number(x.limit);
    check(Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(limit)&&limit>=1&&limit<=20,'INVALID_INPUT');
    if(x.date!==undefined&&x.date!==null&&x.date!==''){
      check(isValidCalendarDate(String(x.date)),'INVALID_INPUT');
    }
    const allInBranch=db.prepare("SELECT * FROM tasks WHERE workspace_key=? AND state NOT IN ('done','cancelled') ORDER BY updated_at DESC, task_id ASC").all(ws.workspaceKey)
      .filter(r=>sameBranch(r,ws)&&(!x.title||r.title===x.title));
    let candidates=allInBranch;
    let dateFiltered=false;
    if(typeof x.date==='string'&&x.date!==''){
      dateFiltered=true;
      candidates=allInBranch.filter(r=>localDateKey(r.updated_at)===x.date);
    }
    if(!candidates.length){
      const last=meta(db,marker(ws,ws.gitBranch));
      const prior=db.prepare("SELECT task_id,git_branch,is_git FROM tasks WHERE workspace_key=? AND state='done' ORDER BY updated_at DESC, task_id ASC").all(ws.workspaceKey).find(r=>sameBranch(r,ws));
      const extra={lastDelivery:last&&JSON.parse(last).rootStamp===stamp(ws.realPath)?JSON.parse(last):undefined,finished:prior?.task_id||null};
      if(dateFiltered&&allInBranch.length){extra.expandScopeHint=`${x.date} 当天无活动任务，去掉 --date 可查看本项目共 ${allInBranch.length} 项活动任务`;}
      return fail('NO_HISTORY',extra);
    }
    if(candidates.length>1){
      const slice=candidates.slice(offset,offset+limit);
      const more=offset+slice.length<candidates.length;
      return fail('NEEDS_SELECTION',{
        count:candidates.length,
        offset,
        limit,
        more,
        nextOffset:more?offset+slice.length:null,
        candidates:slice.map(r=>({id:r.task_id,title:redactText(r.title||'').slice(0,40),state:r.state,updatedAt:r.updated_at})),
      });
    }
    row=candidates[0];
  }
  const identityCheck=assessResumeIdentity(row,ws,x.expectedRevision);
  if(!identityCheck.ok){
    if(identityCheck.code==='LEGACY_REVIEW_REQUIRED'||identityCheck.code==='INVALID_CURSOR'){
      // 保留预览能力，下文状态标记为 INCOMPLETE
    }else{
      return fail(identityCheck.code);
    }
  }
  const t=hydrateTask(db,row),c=t.cursor||{},v=t.revision;
  if(x.expectedRevision!=null&&Number(x.expectedRevision)!==v)return fail('REVISION_CONFLICT');
  if(c.rootStamp&&c.rootStamp!==stamp(ws.realPath))return fail('ROOT_CHANGED');
  const {counts,problems}=review(t,ws);
  const jobs=t.jobRefs.map(j=>({backend:redactText(j.backend),jobId:redactText(j.jobId),recorded:j.state,live:observeJob(j,ws.realPath,source)}));
  const changed=comparePlan(c.plan,x.plan);
  const mustCheck=jobs.some(j=>!['validated','adopted'].includes(j.recorded)||
    (x.observeJobs&&j.backend==='gemlatch'&&j.live!=='verified'));
  const state=closed(t.state)?'CLOSED':t.state==='blocked'?'BLOCKED':mustCheck||t.state==='waiting'?'CHECK_JOB':
    !c.rootStamp||!t.goal||!c.step||!t.evidence.length?'INCOMPLETE':
    changed.length||problems.length||ws.gitHead!==t.gitHead?'RECHECK':'UNCHANGED';
  const key={taskId:t.taskId,revision:v,branch:t.gitBranch?redactText(t.gitBranch):null,headChanged:t.gitHead!==ws.gitHead,state,recordedAt:t.updatedAt,files:counts,jobs:jobs.length};
  if(c.plan||x.plan!==undefined)Object.assign(key,{changed,externalApproval:false});
  if(x.observeJobs)key.jobCheck={readOnly:true,unknown:jobs.filter(j=>j.live==='unknown').length,
    conflicts:jobs.filter(j=>['completed','validated','adopted'].includes(j.recorded)&&!['unknown','verified'].includes(j.live)).length};
  const details={goal:[t.goal,c.step,t.next].filter(Boolean).map(z=>redactText(z)),constraints:t.constraints.map(z=>redactText(z)),
    decisions:Array.isArray(c.decisions)?c.decisions.map(z=>redactText(z)):[],unresolved:t.unresolved.map(z=>redactText(z)),
    changes:problems,jobs,files:t.evidence.map(e=>refOk(e.ref)?e.ref:'[不可用]')};
  if(action==='expand'){
    check(x.taskId&&Number(x.expectedRevision)===v&&Object.hasOwn(details,x.section));
    const offset=Number(x.offset||0);check(Number.isSafeInteger(offset)&&offset>=0);
    const list=details[x.section],items=[];
    for(const item of list.slice(offset,offset+8)){
      if(bytes([...items,item])>1150)break;
      items.push(item);
    }
    if(!items.length&&offset<list.length)return fail('ITEM_TOO_LARGE');
    return ok({...key,items,more:offset+items.length<list.length});
  }
  const card={...key,goal:redactText(t.goal||''),step:redactText(c.step||''),next:redactText(t.next),
    constraints:details.constraints,decisions:details.decisions,unresolved:details.unresolved,
    issues:problems.slice(0,2),jobRefs:jobs.slice(0,2),more:jobs.length>2||problems.length>2};
  if(x.short===true){
    for(const k of ['branch','headChanged','jobs','goal','step','next','constraints','decisions','unresolved','issues','jobRefs']){
      if(!card[k]||card[k].length===0)delete card[k];
    }
    card.files=Object.fromEntries(Object.entries(counts).filter(([,v])=>v));
  }
  return fitPickupCard(key,card,details);
}
function mutate(db,x,ws,action,source){
  const now=Date.now(),rootStamp=stamp(ws.realPath);
  if(action==='bookmark'){
    check(/^[0-9a-f-]{36}$/i.test(x.conversationId)&&Number.isSafeInteger(x.step));
    put(db,marker(ws,ws.gitBranch),JSON.stringify({conversationId:x.conversationId,step:x.step,at:now,rootStamp}));
    return ok({saved:true});
  }
  const op=x.operationId;
  check(id(op));
  const opKey='checkpoint:'+ws.workspaceKey+':'+hash(op);
  const digest=hash(JSON.stringify([action,x,rootStamp,ws.gitBranch,ws.gitHead]));
  const old=meta(db,opKey);
  if(old){
    const prior=JSON.parse(old);
    if(prior.invalidated===true)return fail('OPERATION_INVALIDATED',{taskId:prior.taskId||null,reason:prior.reason||'task_removed'});
    if(prior.rootStamp&&prior.rootStamp!==rootStamp)return fail('ROOT_CHANGED');
    if(Object.hasOwn(prior,'gitBranch')&&prior.gitBranch!==ws.gitBranch)return fail('BRANCH_CHANGED');
    if(Object.hasOwn(prior,'gitHead')&&prior.gitHead!==ws.gitHead)return fail('HEAD_CHANGED');
    if(prior.digest!==digest)return fail('OPERATION_CONFLICT');
    const savedRow=prior.result?.taskId?scope(db,ws,prior.result.taskId):null;
    if(prior.result?.taskId&&!savedRow)return fail('OPERATION_INVALIDATED',{taskId:prior.result.taskId,reason:'task_removed'});
    if(savedRow&&!sameBranch(savedRow,ws))return fail('BRANCH_CHANGED');
    return ok({...prior.result,replayed:true});
  }
  const taskId=x.taskId||'T-'+randomUUID().slice(0,12);
  const row=scope(db,ws,taskId);
  if(x.taskId&&!row)return fail('TASK_NOT_FOUND');
  if(!row&&action!=='checkpoint')return fail('TASK_NOT_FOUND');
  if(row){
    if(!sameBranch(row,ws))return fail('BRANCH_CHANGED');
    if(Number(x.expectedRevision)!==row.revision)return fail('REVISION_CONFLICT');
    if(closed(row.state)||row.state==='blocked')return fail('NOT_ACTIVE');
    if(hasPendingReturnLinkAsParent(db,row.task_id))return fail('RETURN_REVIEW_REQUIRED',{taskId:row.task_id});
  }
  let saved={};
  if(row?.cursor_json){
    try{
      const parsed=JSON.parse(row.cursor_json);
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return fail('INVALID_CURSOR');
      saved=parsed;
    }catch{return fail('INVALID_CURSOR');}
  }
  const cursor=saved.rootStamp?saved:{};
  if(row&&!saved.rootStamp&&action==='checkpoint')check(x.adopt===true&&x.step,'LEGACY_REVIEW_REQUIRED');
  if(cursor.rootStamp&&cursor.rootStamp!==rootStamp)return fail('ROOT_CHANGED');
  check(x.owner===undefined||id(x.owner));
  const owner=x.owner?hash(x.owner):null;
  if(cursor.until>now&&cursor.owner!==owner)return fail('OTHER_WRITER');
  if(action==='claim'){
    check(owner&&id(x.owner));
    const card=preview(db,x,ws,'pickup',source);
    if(card.data?.state!=='UNCHANGED'||(card.data.more&&x.reviewedRevision!==row.revision))return fail('REVIEW_REQUIRED');
    cursor.owner=owner;cursor.until=now+900000;
  }else if(action==='release'){
    check(owner&&cursor.owner===owner);delete cursor.owner;delete cursor.until;
  }else{
    if(!row){
      const title=clean(x.title,48);
      if(db.prepare("SELECT task_id FROM tasks WHERE workspace_key=? AND title=? AND git_branch IS ? AND state NOT IN ('done','cancelled')").get(ws.workspaceKey,title,ws.gitBranch))return fail('TITLE_IN_USE');
      db.prepare("INSERT INTO tasks(task_id,workspace_key,workspace_ref,git_branch,git_head,is_git,title,goal,state,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'active',0,?,?)")
        .run(taskId,ws.workspaceKey,redactText(ws.workspaceRef),ws.gitBranch,ws.gitHead,+ws.isGit,title,clean(x.goal),now,now);
    }
    check(!row||cursor.rootStamp||x.adopt===true,'LEGACY_REVIEW_REQUIRED');
    check(!row||ws.gitHead===row.git_head||x.reviewedHead===ws.gitHead,'HEAD_CHANGED');
    if(x.plan!==undefined){
      const changes=comparePlan(cursor.plan,x.plan);
      if(row&&changes.length&&x.reviewedRevision!==row.revision)return fail('PLAN_REVIEW_REQUIRED',{changed:changes});
      cursor.plan=planStamp(x.plan);
    }
    cursor.rootStamp=rootStamp;
    if(!row||x.step!==undefined)cursor.step=clean(x.step);
    if(x.decisions!==undefined)cursor.decisions=lines(x.decisions);
    const refs=x.files??[];check(Array.isArray(refs)&&refs.length<=256);
    const evidence=refs.map(ref=>{
      const seen=observe(ws.realPath,ref);check(seen.status==='observed','UNOBSERVED_FILE');
      return {ref,digest:seen.digest,meta:{kind:'observed'}};
    });
    upsertEvidence(db,taskId,evidence);
    check(db.prepare('SELECT COUNT(*) n FROM task_evidence WHERE task_id=?').get(taskId).n<=256,'EVIDENCE_LIMIT');
    if(x.jobs){
      check(Array.isArray(x.jobs)&&x.jobs.length<=16);
      upsertJobRefs(db,taskId,x.jobs.map(j=>{
        check(['local','gemlatch','codex'].includes(j.backend)&&id(j.jobId)&&
          ['submitted','running','completed','failed','uncertain'].includes(j.state));
        return {backend:j.backend,jobId:j.jobId,state:j.state};
      }));
    }
    const fields={goal:x.goal===undefined?null:clean(x.goal),constraints_json:x.constraints===undefined?null:JSON.stringify(lines(x.constraints)),
      unresolved_json:x.unresolved===undefined?null:JSON.stringify(lines(x.unresolved)),next_action:x.next===undefined?null:clean(x.next)};
    for(const [key,value] of Object.entries(fields))if(value!==null)db.prepare('UPDATE tasks SET '+key+'=? WHERE task_id=?').run(value,taskId);
  }
  const upd=row
    ? db.prepare('UPDATE tasks SET cursor_json=?,revision=revision+1,updated_at=?,git_head=? WHERE workspace_key=? AND task_id=? AND revision=?')
      .run(JSON.stringify(cursor),now,action==='checkpoint'?ws.gitHead:row.git_head,ws.workspaceKey,taskId,row.revision)
    : db.prepare('UPDATE tasks SET cursor_json=?,revision=revision+1,updated_at=?,git_head=? WHERE workspace_key=? AND task_id=?')
      .run(JSON.stringify(cursor),now,ws.gitHead,ws.workspaceKey,taskId);
  check(Number(upd.changes)===1,'REVISION_CONFLICT');
  const result={taskId,revision:(row?.revision||0)+1,saved:true};
  put(db,opKey,JSON.stringify({digest,result,rootStamp,gitBranch:ws.gitBranch,gitHead:ws.gitHead}));
  return ok(result);
}
export function continuity(action,x,opts={}){
  try{
    if(!isModuleEnabled('tasks',opts.env,opts.configPath)||!isModuleEnabled('continuity',opts.env,opts.configPath))return fail('MODULE_DISABLED');
    check(typeof x.workspace==='string'&&path.isAbsolute(x.workspace)&&(!x.taskId||id(x.taskId)));
    let ws;
    try{
      ws=resolveTrustedScope(x.workspace,x.workspaceKey||'',{requireVerified:true});
    }catch(err){
      return fail(err?.code||'SCOPE_UNVERIFIED',{reason:err?.message||''});
    }
    stamp(ws.realPath);
    if(['pickup','expand'].includes(action))return withReadOnlyWorkDb(opts.dbPath,db=>preview(db,x,ws,action,x.observeJobs?opts.jobSource:null));
    check(['checkpoint','claim','release','bookmark'].includes(action));
    return withWorkDb({dbPath:opts.dbPath,create:true},db=>{
      if(db.readOnlyNewerSchema)return fail('SCHEMA_NEWER_READONLY');
      db.exec('BEGIN IMMEDIATE');
      try{
        const result=mutate(db,x,ws,action,x.observeJobs?opts.jobSource:null);
        db.exec(result.ok?'COMMIT':'ROLLBACK');return result;
      }catch(e){db.exec('ROLLBACK');throw e;}
    });
  }catch(e){return fail(e.reason||'STATE_UNAVAILABLE');}
}
