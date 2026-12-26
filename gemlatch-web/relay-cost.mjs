// Local-only counters. Never serialize raw transcript text, tool arguments or paths.
import fs from 'node:fs';
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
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
if(resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
  try{
    const [file,from,to,units,split]=process.argv.slice(2);
    const stages=split?JSON.parse(split):[];
    check(Array.isArray(stages)&&stages.length<=12);
    const result=from==='--latest-request'?await latestRequest(file,Number(to)):
      await analyze(file,Number(from),Number(to),Number(units),stages);
    console.log(JSON.stringify(result));
  }catch{console.log(JSON.stringify({ok:false,reason:'check_transcript_or_range'}));process.exitCode=2;}
}
