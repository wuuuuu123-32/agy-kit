// 延续 agy-audit 的 UTC+8 日期、新增输入与单调用相邻匹配口径。
'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createInterface}=require('node:readline');
const {createHash}=require('node:crypto');
const alias=x=>createHash('sha256').update(x).digest('hex').slice(0,12);
const day=t=>new Date(t+28800000).toISOString().slice(0,10);
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const fields=['input_tokens','cache_read_tokens','output_tokens'];
function group(){
  return {responses:0,complete:0,input_tokens:null,cache_read_tokens:null,output_tokens:null,
    known:[0,0,0],calls:0,matched:0,toolChars:null,estimatedToolTokens:null};
}
async function dashboard(root,from,until){
  const start=s=>Date.parse(s+'T00:00:00+08:00');
  if(!(start(from)<start(until))||day(start(from))!==from||day(start(until))!==until)throw Error('日期无效');
  const total=group(),dims={date:new Map(),model:new Map(),session:new Map(),task:new Map()};
  const heavyTools=[];
  const cacheDrops={count:0,model_switch_count:0,samples:[]};
  const cacheRetention={
    same_model_eligible:0,
    same_model_drops:0,
    switched_model_eligible:0,
    switched_model_drops:0,
    switch_causes:{after_delegation:0,new_user_turn:0,mid_turn_auto_or_routing:0},
  };
  const qc={logs:0,unreadable:0,malformed:0,duplicates:0,missingTime:0};
  const safeToolName=v=>{
    const raw=typeof v==='string'?v.trim():'';
    if(!raw)return '未知';
    return /^[a-z][a-z0-9_.:-]{0,48}$/i.test(raw)?raw:'tool-'+alias(raw);
  };
  const safeModelName=v=>typeof v!=='string'?'未知':/^(gemini|claude|gpt|o[1-9])[-.a-z0-9]{0,60}$/i.test(v)?v:'模型-'+alias(v);
  const delegationToolRe=/^(invoke_subagent|run_workflow|gemlatch_)/i;
  for(const entry of fs.readdirSync(root,{withFileTypes:true})){
    if(!entry.isDirectory())continue;
    const file=path.join(root,entry.name,'.system_generated','logs','transcript_full.jsonl');
    if(!fs.existsSync(file))continue;
    const session=alias(entry.name),seen=new Set();
    let task='未知',previous=null,prevPlanner=null;
    let sawUserInputSincePrev=false,sawDelegationSincePrev=false;
    try{
      const lines=createInterface({input:fs.createReadStream(file,{encoding:'utf8'}),crlfDelay:Infinity});
      for await(const line of lines){
        if(!line.trim())continue;
        let r;
        try{r=JSON.parse(line.replace(/^\uFEFF/,''));if(!r||typeof r.type!=='string')throw Error();}
        catch{qc.malformed++;previous=null;continue;}
        const t=Date.parse(r.created_at);
        if(!Number.isFinite(t)){qc.missingTime++;previous=null;continue;}
        const key=JSON.stringify([r.type,r.step_index,r.created_at]);
        if(valid(r.step_index)&&seen.has(key)){qc.duplicates++;continue;}
        seen.add(key);
        if(r.type==='USER_INPUT'){
          task=alias(entry.name+key);
          sawUserInputSincePrev=true;
          previous=null;
          continue;
        }
        if(r.type==='GENERIC'){
          if(
            previous &&
            valid(r.step_index) &&
            r.step_index===previous.step+1+previous.nextOffset &&
            previous.nextOffset<previous.tools.length &&
            typeof r.content==='string'
          ){
            const tool=previous.tools[previous.nextOffset];
            const len=Array.from(r.content).length;
            for(const g of previous.groups){
              g.matched++;g.toolChars=(g.toolChars??0)+len;
              g.estimatedToolTokens=(g.estimatedToolTokens??0)+Math.ceil(len/4);
            }
            heavyTools.push({
              date:previous.date,
              session,
              model:previous.model,
              tool,
              chars:len,
              estimatedToolTokens:Math.ceil(len/4),
            });
            previous.nextOffset++;
            if(previous.nextOffset>=previous.tools.length)previous=null;
          } else {
            previous=null;
          }
          continue;
        }
        previous=null;
        if(r.type!=='PLANNER_RESPONSE'||t<start(from)||t>=start(until))continue;
        const model=safeModelName(r.model);
        if(prevPlanner && t>=prevPlanner.t && (t-prevPlanner.t)<120000 && prevPlanner.context>=80000 && valid(r.cache_read_tokens)){
          const switched=prevPlanner.model!==model;
          const dropped=r.cache_read_tokens===0;
          if(switched){
            cacheRetention.switched_model_eligible++;
            if(dropped)cacheRetention.switched_model_drops++;
            if(sawDelegationSincePrev)cacheRetention.switch_causes.after_delegation++;
            else if(sawUserInputSincePrev)cacheRetention.switch_causes.new_user_turn++;
            else cacheRetention.switch_causes.mid_turn_auto_or_routing++;
          } else {
            cacheRetention.same_model_eligible++;
            if(dropped)cacheRetention.same_model_drops++;
          }
          if(dropped){
            cacheDrops.count++;
            if(switched)cacheDrops.model_switch_count++;
            if(cacheDrops.samples.length<10){
              cacheDrops.samples.push({
                date:day(t),
                session,
                prev_model:prevPlanner.model,
                model,
                prev_context:prevPlanner.context,
                gap_sec:Math.round((t-prevPlanner.t)/1000),
                switched,
              });
            }
          }
        }
        sawUserInputSincePrev=false;
        sawDelegationSincePrev=false;
        if(valid(r.input_tokens)&&valid(r.cache_read_tokens)){
          prevPlanner={t,model,context:r.input_tokens+r.cache_read_tokens};
        } else {
          prevPlanner=null;
        }
        const groups=[total];
        for(const [dim,value] of Object.entries({date:day(t),session,task,model})){
          if(!dims[dim].has(value))dims[dim].set(value,group());
          groups.push(dims[dim].get(value));
        }
        const calls=Array.isArray(r.tool_calls)?r.tool_calls.length:0;
        const tools=calls>0?r.tool_calls.map(tc=>safeToolName(tc?.name||tc?.function?.name)):[];
        if(tools.some(name=>delegationToolRe.test(name)))sawDelegationSincePrev=true;
        for(const g of groups){
          g.responses++;g.calls+=calls;
          if(fields.every(k=>valid(r[k])))g.complete++;
          fields.forEach((k,i)=>{if(valid(r[k])){g[k]=(g[k]??0)+r[k];g.known[i]++;}});
        }
        if(calls>=1&&valid(r.step_index)){
          previous={step:r.step_index,nextOffset:0,tools,groups,date:day(t),model};
        }
      }
      qc.logs++;
    }catch{qc.unreadable++;}
  }
  heavyTools.sort((a,b)=>b.estimatedToolTokens-a.estimatedToolTokens);
  const ratio=(num,den)=>den>0?Number((num/den).toFixed(4)):null;
  const diagnostics={
    heavy_tools:heavyTools.slice(0,10),
    cache_drops:cacheDrops,
    cache_retention:{
      same_model_eligible:cacheRetention.same_model_eligible,
      same_model_drops:cacheRetention.same_model_drops,
      same_model_drop_rate:ratio(cacheRetention.same_model_drops,cacheRetention.same_model_eligible),
      switched_model_eligible:cacheRetention.switched_model_eligible,
      switched_model_drops:cacheRetention.switched_model_drops,
      switched_model_drop_rate:ratio(cacheRetention.switched_model_drops,cacheRetention.switched_model_eligible),
      switch_causes:cacheRetention.switch_causes,
    },
    tool_matching:{
      calls:total.calls,
      matched:total.matched,
      coverage_ratio:ratio(total.matched,total.calls),
    },
  };
  return {from,until,quota:null,qc,total,...Object.fromEntries(Object.entries(dims).map(([k,v])=>[k,Object.fromEntries([...v].sort(([a],[b])=>a.localeCompare(b)))])),diagnostics};
}
function diagHtml(diag){
  if(!diag)return '';
  const heavy=(diag.heavy_tools||[]).length
    ?'<div><table><thead><tr><th>日期</th><th>会话</th><th>模型</th><th>工具</th><th>返回字符</th><th>估算 Token</th></tr></thead><tbody>'+
      diag.heavy_tools.map(x=>'<tr>'+[x.date,x.session,x.model,x.tool,x.chars.toLocaleString('en-US'),x.estimatedToolTokens.toLocaleString('en-US')].map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>'
    :'<p>暂无高耗单工具记录。</p>';
  const cd=diag.cache_drops||{count:0,model_switch_count:0,samples:[]};
  const cr=diag.cache_retention;
  const tm=diag.tool_matching;
  const pct=v=>v===null||v===undefined?'无样本':(v*100).toFixed(2)+'%';
  const summaryLine=(cr||tm)
    ?'<p>标准化指标：同模型失效率 '+(cr?pct(cr.same_model_drop_rate)+' ('+cr.same_model_drops+'/'+cr.same_model_eligible+')':'未知')+
      ' · 切模型失效率 '+(cr?pct(cr.switched_model_drop_rate)+' ('+cr.switched_model_drops+'/'+cr.switched_model_eligible+')':'未知')+
      (cr?' · 切模归因：委派后 '+cr.switch_causes.after_delegation+' / 新轮次 '+cr.switch_causes.new_user_turn+' / 轮内路由 '+cr.switch_causes.mid_turn_auto_or_routing:'')+
      (tm?' · 工具返回匹配覆盖率 '+pct(tm.coverage_ratio)+' ('+tm.matched+'/'+tm.calls+')':'')+'</p>'
    :'';
  const drops=(cd.samples||[]).length
    ?'<div><table><thead><tr><th>日期</th><th>会话</th><th>前模型</th><th>当前模型</th><th>前上下文</th><th>间隔(秒)</th><th>切模型</th></tr></thead><tbody>'+
      cd.samples.map(x=>'<tr>'+[x.date,x.session,x.prev_model,x.model,x.prev_context.toLocaleString('en-US'),x.gap_sec,x.switched?'是':'否'].map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>'
    :'<p>未检测到 ≥80K 上下文且 &lt;120s 的缓存归零事件。</p>';
  return '<details open><summary>诊断洞察 · 高耗工具 Top-10 与缓存断崖 ('+cd.count+' 次 / 切模型 '+cd.model_switch_count+' 次)</summary>'+summaryLine+heavy+drops+'</details>';
}
function html(data){
  function table(items){
    return '<div><table><thead><tr>'+['分组','完整轮次','新增输入','缓存读取','输出','匹配工具','返回字符','估算返回 Token'].map(s=>'<th>'+s+'</th>').join('')+
      '</tr></thead><tbody>'+Object.entries(items).map(([name,g])=>'<tr>'+[name,g.complete+'/'+g.responses,
        ...fields.map((k,i)=>g[k]===null?'未知':g[k].toLocaleString('en-US')+' ('+g.known[i]+'/'+g.responses+')'),
        g.matched+'/'+g.calls,g.toolChars??'未知',g.estimatedToolTokens??'未知'].map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  }
  return '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AGY · Token 用量</title>'+
    '<style>body{font:15px/1.6 system-ui;color:#173149;background:#f3f6f7;max-width:1200px;margin:4% auto;padding:0 16px}div{overflow:auto;background:white;border-radius:12px;margin:12px 0}table{border-collapse:collapse;width:100%;white-space:nowrap}td,th{padding:10px;text-align:right;border-bottom:1px solid #e2eaee}td:first-child,th:first-child{text-align:left}th{color:#106660}summary{cursor:pointer;font-weight:bold;padding:10px 0}</style>'+
    '<h1>AGY · Token 用量</h1>'+data.from+' 至 '+data.until+' 前（东八区） · 官方剩余额度未知'+table({'已知合计':data.total})+
    '<p>括号为有记录轮次 / 总轮次。工具按调用时间归属，仅匹配相邻单次返回，每 4 字符粗估 1 Token，不叠加到输入。任务按最近一次用户输入划分。</p>'+
    diagHtml(data.diagnostics)+
    Object.entries({date:'日期',model:'模型',session:'会话',task:'任务'}).map(([k,v])=>'<details '+(['date','model'].includes(k)?'open':'')+'><summary>'+v+' · '+Object.keys(data[k]).length+'</summary>'+table(data[k])+'</details>').join('')+
    '<p>全日志检查 · 读取 '+data.qc.logs+' · 无法读完 '+data.qc.unreadable+' · 损坏行 '+data.qc.malformed+' · 重复 '+data.qc.duplicates+' · 缺时间 '+data.qc.missingTime+'</p></html>';
}
module.exports={dashboard,html};
if(require.main===module){
  const args=process.argv.slice(2).filter(s=>s!=='--html');
  dashboard(path.join(os.homedir(),'.gemini','antigravity','brain'),args[0]||day(Date.now()-6*86400000),args[1]||day(Date.now()+86400000))
    .then(data=>console.log(process.argv.includes('--html')?html(data):JSON.stringify(data)))
    .catch(()=>{console.error('检查日期和本地日志目录');process.exitCode=1;});
}
