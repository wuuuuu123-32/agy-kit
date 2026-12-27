// Local-only counters. Never serialize raw transcript text, tool arguments or paths.
import fs from 'node:fs';
import {createInterface} from 'node:readline';
import {resolve,join,basename} from 'node:path';
import {homedir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
const check=b=>{if(!b)throw Error('invalid_cost_data');};
const empty=()=>({rounds:0,compactions:0,input:0,cache:0,output:0,missing:0,
  schedules:0,desktopCalls:0,screenshots:0,toolArgBytes:0});
function add(t,x){
  if(x.type==='CHECKPOINT')t.compactions++;
  else t.rounds++;
  let missing=false;
  for(const [k,v] of [['input',x.input_tokens],['cache',x.cache_read_tokens],['output',x.output_tokens]]){
    if(Number.isSafeInteger(v)&&v>=0)t[k]+=v;
    else missing=true;
  }
  if(missing)t.missing++;
  for(const call of x.tool_calls||[]){
    const a=call.args||{};
    if(call.name==='schedule')t.schedules++;
    if(call.name==='call_mcp_tool'&&String(a.ServerName||'').includes('desktop-control')){
      t.desktopCalls++;
      if(a.ToolName==='screen_shot')t.screenshots++;
    }
    t.toolArgBytes+=Buffer.byteLength(JSON.stringify(a));
  }
}
export async function analyze(file,from,to,units,stages=[]){
  check([from,to,units].every(Number.isSafeInteger)&&from>=0&&to>=from&&units>0);
  let prev=from-1;
  const phase=stages.map(([start,end])=>{
    check(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start===prev+1&&end>=start&&end<=to);
    prev=end;
    return {start,end,...empty()};
  });
  check(!phase.length||prev===to);
  const seen=new Set(),total=empty(),top=[];
  const stream=fs.createReadStream(file,{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  try{
    for await(const line of lines){
      if(!line.trim())continue;
      const x=JSON.parse(line.replace(/^\uFEFF/,''));
      if(!['PLANNER_RESPONSE','CHECKPOINT'].includes(x.type))continue;
      const i=x.step_index;
      check(Number.isSafeInteger(i));
      if(i<from||i>to)continue;
      check(!seen.has(i));seen.add(i);
      add(total,x);
      if(phase.length)add(phase.find(p=>p.start<=i&&i<=p.end),x);
      if(Number.isSafeInteger(x.input_tokens)&&x.input_tokens>=0){
        top.push({step:i,input:x.input_tokens});
        top.sort((a,b)=>b.input-a.input);top.length=Math.min(3,top.length);
      }
    }
  }finally{lines.close();stream.destroy();}
  check(seen.size>0);
  const perUnit={};
  for(const k of ['input','output','cache','rounds'])perUnit[k]=total.missing?null:Math.round(total[k]/units*10)/10;
  return {from,to,units,total,top,perUnit,phase,complete:total.missing===0,quotaSavings:null};
}
// Resolve the most recent request from the log, including pre-dispatch work.
// Stop at the last observed step; the eventual final answer is not yet known.
export async function latestRequest(file,units) {
  const stream=fs.createReadStream(file,{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  let from,to;
  try{
    for await(const line of lines){
      if(!line.trim())continue;
      const x=JSON.parse(line.replace(/^\uFEFF/,''));
      if(!Number.isSafeInteger(x.step_index))continue;
      if(x.type==='USER_INPUT')from=x.step_index;
      to=x.step_index;
    }
  }finally{lines.close();stream.destroy();}
  const cost=await analyze(file,from,to,units);
  return {...cost,scope:'latest_user_input_through_observed_step',subagentsIncluded:false,desktopUsage:null};
}
// 对已交付任务按步骤边界复核。交付后只跟踪至下一条用户消息。
// 各类事件计数只表示相邻关系。主账、子会话、压缩和交付后四栏互不重复。
export const tally=()=>({n:0,input:0,cache:0,output:0,missing:0});
export function count(out,x) {
  out.n++;
  let missing=false;
  for(const [key,field] of [['input','input_tokens'],['cache','cache_read_tokens'],['output','output_tokens']]){
    if(Number.isSafeInteger(x[field])&&x[field]>=0)out[key]+=x[field];
    else missing=true;
  }
  if(missing)out.missing++;
}
async function* logRows(file) {
  const stream=fs.createReadStream(file,{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  let prior=-1;
  try{
    for await(const line of lines){
      if(!line.trim())continue;
      const x=JSON.parse(line.replace(/^\uFEFF/,''));
      check(Number.isSafeInteger(x.step_index)&&x.step_index>prior);
      prior=x.step_index;
      yield x;
    }
  }finally{lines.close();stream.destroy();}
}
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function plainUnder(root,relative){
  let p=root;
  for(const part of relative){
    p=join(p,part);
    const st=fs.lstatSync(p);
    check(!st.isSymbolicLink() && (st.isDirectory()||(st.isFile()&&st.nlink===1)));
  }
  return p;
}
export function linkedChildren(file,ids) {
  // 只允许本机标准日志目录、按父子索引核对过的 UUID。拒绝按正文提供的路径打开文件。
  const root=join(homedir(),'.gemini','antigravity');
  const pathFor=id=>plainUnder(root,['brain',id,'.system_generated','logs','transcript_full.jsonl']);
  const parent=basename(resolve(file,'../../..'));
  check(uuid.test(parent)&&resolve(file)===pathFor(parent));
  const db=new DatabaseSync(plainUnder(root,['conversation_summaries.db']),{readOnly:true,timeout:500});
  try{
    const linked=db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id=? AND parent_conversation_id=?');
    return [...ids].filter(id=>linked.get(id,parent)).map(id=>pathFor(id));
  }finally{db.close();}
}
export async function auditDelivery(file,units,first,last,{children=false}={}) {
  check([first,last,units].every(Number.isSafeInteger)&&first>=0&&last>=first&&units>0);
  const main=tally(),child=tally(),compact=tally(),tail=tally();
  const routing={changes:0,planHandoffs:0,inputAfterHandoff:0,zeroCacheAfterHandoff:0,withoutModel:0};
  const notices={count:0,input:0,afterDelivery:0,tailInput:0};
  let seenFirst=false,seenLast=false,prev=null,role='',notice=false,childrenExpected=0;
  let until=last,endedByUser=false;
  const childIds=new Set(), expectedSteps=new Set();
  for await(const x of logRows(file)){
    const i=x.step_index;
    if(i<first)continue;
    if(i===first)seenFirst=true;
    if(i===last)seenLast=true;
    if(i>last&&x.type==='USER_INPUT'){endedByUser=true;break;}
    until=i;
    if(x.type==='USER_INPUT'||x.type==='CHECKPOINT'){
      notice=false;role='';
      if(x.type==='CHECKPOINT')count(i<=last?compact:tail,x);
      continue;
    }
    if(x.type==='GENERIC' && expectedSteps.has(i)){
      const id=String(x.content||'').slice(0,1500).match(/created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([a-f0-9-]{36})"/i)?.[1];
      if(id&&uuid.test(id))childIds.add(id);
    }
    if(x.type==='SYSTEM_MESSAGE'){
      const header=String(x.content||'').slice(0,500);
      if(header.includes('this turn runs on the execution model'))role='exit_plan_mode';
      if(header.includes('this turn runs on the planning model'))role='enter_plan_mode';
      if(/\[Message\].*?sender=[\da-f-]+\/task-\d+\s/i.test(header))notice=true;
      continue;
    }
    if(x.type!=='PLANNER_RESPONSE')continue;
    const calls=x.tool_calls||[];
    if(i>last)count(tail,x);
    else{
      count(main,x);
      if(!x.model)routing.withoutModel++;
      if(prev?.model&&x.model&&prev.model!==x.model){
        routing.changes++;
        if(role&&prev.tools.includes(role)){
          routing.planHandoffs++;
          if(Number.isSafeInteger(x.input_tokens)&&x.input_tokens>=0)routing.inputAfterHandoff+=x.input_tokens;
          if(x.cache_read_tokens===0)routing.zeroCacheAfterHandoff++;
        }
      }
      calls.forEach((a,idx)=>{
        if(a.name==='invoke_subagent'){childrenExpected++;expectedSteps.add(i+idx+1);}
      });
    }
    if(notice){
      notices[i<=last?'count':'afterDelivery']++;
      if(Number.isSafeInteger(x.input_tokens)&&x.input_tokens>=0)notices[i<=last?'input':'tailInput']+=x.input_tokens;
    }
    prev={model:x.model,tools:calls.map(a=>a.name)};
    role='';notice=false;
  }
  check(seenFirst&&seenLast&&main.n>0);
  let included=0,nested=0;
  if(children&&childIds.size){
    let paths=[];
    try{paths=linkedChildren(file,childIds);}catch{}
    for(const path of paths){
      const part=tally();
      let more=0;
      try{
        for await(const x of logRows(path)){
          if(!['CHECKPOINT','PLANNER_RESPONSE'].includes(x.type))continue;
          count(part,x);
          more+=(x.tool_calls||[]).filter(c=>c.name==='invoke_subagent').length;
        }
      }catch{continue;}
      if(!part.n)continue;
      for(const key of Object.keys(part))child[key]+=part[key];
      included++;nested+=more;
    }
  }
  const coverage={expected:childrenExpected,included,nested,observedThrough:until,endedByUser};
  const incomplete=childrenExpected!==included||nested>0||[main,child,compact,tail].some(x=>x.missing);
  const observedInput=main.input+compact.input+child.input+tail.input;
  return {first,last,units,main,compact,child,tail,coverage,routing,notices,incomplete,
    observedInput,observedPerUnit:incomplete?null:Math.round(observedInput/units),desktopUsage:null,quotaSaved:null};
}

if(resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
  try{
    const [file,from,to,units,split]=process.argv.slice(2);
    if(from==='--delivery'){
      check(process.argv.length===7||(process.argv.length===8&&process.argv[7]==='--children'));
      console.log(JSON.stringify(await auditDelivery(file,Number(to),Number(units),Number(split),{children:process.argv[7]==='--children'})));
    }else{
      const stages=split?JSON.parse(split):[];
      check(Array.isArray(stages)&&stages.length<=12);
      const result=from==='--latest-request'?await latestRequest(file,Number(to)):
        await analyze(file,Number(from),Number(to),Number(units),stages);
      console.log(JSON.stringify(result));
    }
  }catch{console.log(JSON.stringify({ok:false,reason:'check_transcript_or_range'}));process.exitCode=2;}
}
