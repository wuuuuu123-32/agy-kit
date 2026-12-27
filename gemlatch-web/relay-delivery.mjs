// 只索引计数和事件关系。日志、提示词和命令参数不能进入持久化数据。
import fs from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {count,tally,plainUnder,linkedChildren} from './relay-cost.mjs';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const check=x=>{if(!x)throw Error('invalid_delivery');};
const number=n=>Number.isSafeInteger(n)&&n>=0;
const digest=b=>createHash('sha256').update(b).digest('hex');
const root=path.join(homedir(),'.gemini','antigravity');
export function logPath(id){
  check(uuid.test(id));
  return plainUnder(root,['brain',id,'.system_generated','logs','transcript_full.jsonl']);
}
function project(x,id){
  const step=x.step_index;
  check(number(step));
  if(x.type==='USER_INPUT')return {step,k:'user'};
  if(x.type==='SYSTEM_MESSAGE'){
    const body=String(x.content||'').slice(0,600);
    if(!body.includes('[Message]'))return;
    const match=body.match(/\[Message\].*?sender=([0-9a-f-]+)\/task-(\d+)\s/);
    if(!match||match[1]!==id||body.split('[Message]').length!==2)return {step,k:'mixed'};
    const task=Number(match[2]);
    const k=/background command.*still running/is.test(body)?'running':
      /Task [^\n]*?finished/i.test(body)?'finished':'mixed';
    return {step,k,task};
  }
  if(x.type==='GENERIC'){
    const child=String(x.content||'').slice(0,1500).match(/created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([a-f0-9-]{36})"/i)?.[1];
    if(uuid.test(child))return {step,k:'child',child};
  }
  if(!['PLANNER_RESPONSE','CHECKPOINT'].includes(x.type))return;
  const calls=x.tool_calls||[],r={step,k:x.type==='CHECKPOINT'?'compact':'main'};
  for(const f of ['input_tokens','cache_read_tokens','output_tokens'])if(number(x[f]))r[f]=x[f];
  if(!calls.length&&x.content&&r.k==='main')r.final=true;
  if(calls.length&&calls.every(a=>a.name==='exit_plan_mode'))r.plan=true;
  if(x.model)r.model=digest(String(x.model)).slice(0,16);
  const status=[];
  for(const [i,a] of calls.entries()){
    const args=a.args||{};
    if(a.name==='invoke_subagent')(r.children??=[]).push(step+i+1);
    if(a.name==='run_command'){
      if(args.IsDaemon)(r.daemons??=[]).push(step+i+1);
      else (r.started??=[]).push(step+i+1);
    }
    if(['update_focus','update_steps'].includes(a.name))continue;
    const m=String(args.TaskId||'').match(/^([0-9a-f-]+)\/task-(\d+)$/);
    status.push(a.name==='manage_task'&&/^(view|status|read|get_status|view_output)$/i.test(args.Action)&&m?.[1]===id?Number(m[2]):-1);
  }
  if(status.length&&status[0]>=0&&status.every(i=>i===status[0]))r.query=status[0];
  return r;
}

export function save(file,data){
  const temp=file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(data),{flag:'wx',mode:0o600});
  try{fs.renameSync(temp,file);}finally{fs.rmSync(temp,{force:true});}
}
function fingerprint(fd,end){
  const buf=Buffer.alloc(Math.min(end,4096));
  const part=at=>{
    check(fs.readSync(fd,buf,0,buf.length,at)===buf.length);
    return digest(buf);
  };
  return part(0)+part(end-buf.length);
}
// 按完整换行提交偏移。替换、回退、头尾不符或原地等长修改时重建。
export function indexLog(dir,id){
  const file=logPath(id),cache=path.join(dir,id+'.index');
  const fd=fs.openSync(file,'r');
  try{
    const st=fs.fstatSync(fd,{bigint:true});
    const identity=[st.dev,st.ino,st.birthtimeNs].join('-'),mtime=String(st.mtimeNs);
    const size=Number(st.size);
    let old;
    try{
      const s=fs.lstatSync(cache);
      if(s.isFile()&&s.nlink===1&&s.size<64*1024*1024)old=JSON.parse(fs.readFileSync(cache,'utf8'));
    }catch{}
    const reuse=old?.version===3&&identity===old.identity&&number(old.offset)&&old.size<=size&&
      (size>old.size||old.mtime===mtime)&&old.offset<=size&&old.signature===fingerprint(fd,old.offset);
    let offset=reuse?old.offset:0,prior=reuse?old.prior:-1,pos=offset,carry=Buffer.alloc(0);
    const rows=reuse?old.rows:[];
    let epoch=reuse?old.epoch:0;
    if(reuse&&offset===size)return old;
    while(pos<size){
      const b=Buffer.allocUnsafe(Math.min(262144,size-pos));
      check(fs.readSync(fd,b,0,b.length,pos)===b.length);
      pos+=b.length;
      const data=carry.length?Buffer.concat([carry,b]):b;
      let start=0,nl;
      while((nl=data.indexOf(10,start))!==-1){
        const line=data.toString('utf8',start,nl).trim();
        start=nl+1;
        if(!line)continue;
        const x=JSON.parse(line);
        // 部分客户端会从重复的用户步号另起一段。只在用户边界分段，禁止合并两条路径。
        if(x.step_index<=prior){
          check(x.type==='USER_INPUT');
          epoch++;
        }
        prior=x.step_index;
        const row=project(x,id);
        if(row)rows.push({...row,epoch});
      }
      carry=data.subarray(start);
      check(carry.length<=32*1024*1024);
      offset=pos-carry.length;
    }
    const end=fs.fstatSync(fd,{bigint:true});
    check(end.size>=st.size&&(end.size>st.size||end.mtimeNs===st.mtimeNs));
    const index={version:3,epoch,identity,mtime,size,offset,prior,rows,signature:fingerprint(fd,offset)};
    save(cache,index);
    return index;
  }finally{fs.closeSync(fd);}
}

export function classify(rows){
  const tasks=new Set(),daemons=new Set(),labels=new Map();
  let pending=[],user=false,prev;
  for(const r of rows){
    if(r.k==='user'){
      if(prev&&prev.epoch!==r.epoch){tasks.clear();daemons.clear();pending=[];prev=null;}
      user=true;continue;
    }
    if(['mixed','running','finished'].includes(r.k)){pending.push(r);continue;}
    if(!['compact','main'].includes(r.k))continue;
    if(pending.length){
      const m=pending[0];
      let label='mixed';
      if(!user&&r.k==='main'&&pending.length===1&&m.k==='finished'&&daemons.has(m.task)){
        label='daemonExit';
      }else if(!user&&prev&&r.k==='main'&&prev.k==='main'&&r.model&&r.model===prev.model&&pending.length===1&&tasks.has(m.task)){
        if(m.k==='finished')label='finished';
        if(m.k==='running')label=r.query===m.task?'candidate':'otherRunning';
      }
      labels.set(r.step,label);
    }
    for(const i of r.started||[])tasks.add(i);
    for(const i of r.daemons||[])daemons.add(i);
    user=false;pending=[];prev=r;
  }
  return labels;
}

export function report(dir,segments,units=null){
  check(Array.isArray(segments)&&segments.length>0&&segments.length<=64);
  check(units===null||number(units));
  const results={main:tally(),compact:tally(),child:tally(),tail:tally()};
  const notices={candidate:tally(),otherRunning:tally(),finished:tally(),daemonExit:tally(),mixed:tally()};
  const coverage={expected:0,included:0,nested:0,partial:false,openTail:false};
  const seen=new Set(),children=new Set(),ranges=[];
  let plans=0;
  for(const seg of segments){
    const {id}=seg;
    const index=indexLog(dir,id);
    const epochs=new Set(index.rows.filter(r=>r.k==='user'&&r.step===seg.first).map(r=>r.epoch));
    if(seg.epoch===undefined&&epochs.size>1)throw Error('ambiguous_range');
    const epoch=seg.epoch??[...epochs][0]??index.rows.findLast(r=>r.final)?.epoch;
    check(number(epoch));
    const rows=index.rows.filter(r=>r.epoch===epoch);
    // 同会话查询时，刚输入的“查用量”不能覆盖上一段已结束的请求。
    const anchor=seg.last??rows.findLast(r=>r.final)?.step;
    const first=seg.first??rows.findLast(r=>r.k==='user'&&r.step<anchor)?.step;
    check(number(first)&&rows.some(r=>r.step===first&&r.k==='user'));
    const boundary=rows.find(r=>r.step>first&&r.k==='user')?.step??Infinity;
    // 进度播报也可没有工具调用。选末条候选回复，单独排除守护退出回调。
    const labels=classify(rows),expected=new Set();
    const last=seg.last??rows.findLast(r=>r.step>first&&r.step<boundary&&r.final&&labels.get(r.step)!=='daemonExit')?.step;
    check(number(last)&&last>=first&&rows.some(r=>r.step===last&&r.k==='main'));
    const next=rows.find(r=>r.step>last&&r.k==='user')?.step;
    const observedThrough=next===undefined?(epoch===index.epoch?index.prior:rows.at(-1).step):next-1;
    coverage.openTail||=next===undefined&&epoch===index.epoch;
    if(epoch!==index.epoch)coverage.priorBranch=true;
    coverage.partial||=next===undefined&&epoch===index.epoch&&index.offset!==index.size;
    ranges.push({epoch,first,last,observedThrough,provisional:seg.last===undefined||seg.first===undefined});
    for(const r of rows){
      if(r.step<first||r.step>observedThrough)continue;
      if(r.k==='child'&&expected.has(r.step)&&!children.has(r.child)){
        children.add(r.child);
        try{
          if(!linkedChildren(logPath(id),[r.child]).length)continue;
          const sub=indexLog(dir,r.child);
          coverage.partial||=sub.offset!==sub.size||sub.epoch!==0;
          const calls=sub.rows.filter(x=>x.k==='main'||x.k==='compact');
          if(!calls.length)continue;
          const subLabels=classify(sub.rows);
          for(const x of calls){
            count(results.child,x);
            coverage.nested+=x.children?.length||0;
            if(subLabels.has(x.step))count(notices[subLabels.get(x.step)],x);
            if(x.plan)plans++;
          }
          coverage.included++;
        }catch{coverage.partial=true;}
      }
      if(!['main','compact'].includes(r.k))continue;
      const key=[id,epoch,r.step].join(':');
      check(!seen.has(key));seen.add(key);
      count(results[r.step>last?'tail':r.k],r);
      if(labels.has(r.step))count(notices[labels.get(r.step)],r);
      if(r.plan)plans++;
      for(const step of r.children||[]){expected.add(step);coverage.expected++;}
    }
  }
  check(!segments.some(s=>children.has(s.id)));
  const total=tally();
  for(const row of Object.values(results))for(const k of Object.keys(total))total[k]+=row[k];
  const incomplete=!!(total.missing||coverage.nested||coverage.included!==coverage.expected||
    coverage.priorBranch||coverage.partial||ranges.some(r=>r.provisional)||coverage.openTail);
  return {ranges,...results,total,coverage,plans,notices,incomplete,units,
    observedPerUnit:units&&!incomplete?Math.round(total.input/units):null,quotaSaved:null,desktopUsage:null};
}

// 清单只作验收证据。仅统计明确通过且当前版本一致的唯一内容件。
export function acceptedUnits(manifest,workdir){
  const work=fs.realpathSync.native(workdir);
  check(manifest.schema==='agy.qa.manifest.v1'&&Array.isArray(manifest.items));
  const ids=new Set(),paths=new Set();
  let n=0;
  for(const item of manifest.items){
    check(typeof item.id==='string'&&item.id&&!ids.has(item.id.toLowerCase()));
    ids.add(item.id.toLowerCase());
    if(item.content_verified!==true||item.format_ok!==true||item.retrieved!==true)continue;
    const file=path.resolve(work,item.doc_path),rel=path.relative(work,file);
    check(rel&&!path.isAbsolute(rel)&&!rel.startsWith('..'+path.sep)&&rel!=='..');
    const st=fs.lstatSync(file);
    check(st.isFile()&&st.nlink===1&&st.size<=33554432&&path.relative(file,fs.realpathSync.native(file))===''&&!paths.has(file.toLowerCase()));
    paths.add(file.toLowerCase());
    if(digest(fs.readFileSync(file))===(item.final_digest||item.raw_digest))n++;
  }
  return n;
}
