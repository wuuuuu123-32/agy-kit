// Generic batch compiler and offline transcript counter. CLI never prints prompt text.
import fs from 'node:fs';
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const check=b=>{if(!b)throw Error('invalid_input');};
const text=(s)=>{check(typeof s==='string'&&s.trim().length>0);return s.trim();};
function pathInWorkspace(p) {
  check(typeof p==='string'&&p.length>0&&!/[:\x00-\x1f]/.test(p)&&
    p.split(/[\\/]/).every(c=>c&&c!=='.'&&c!=='..'));
  return p;
}
export function compile(plan){
  const {groups,templates,common=''}=plan;
  check(Array.isArray(groups)&&groups.length>0&&typeof common==='string');
  const ids=new Set(),targets=new Set(),units=[];
  for(const g of groups){
    check(/^[a-zA-Z0-9_-]+$/.test(text(g.id))&&Array.isArray(g.items)&&g.items.length>0);
    for(const item of g.items){
      check(/^[a-zA-Z0-9_-]+$/.test(text(item.type))&&Object.hasOwn(templates,item.type));
      const template=templates[item.type], id=g.id+'_'+item.type;
      const target=pathInWorkspace(item.out);
      const key=target.replaceAll('\\','/').toLowerCase();
      check(!ids.has(id.toLowerCase())&&!targets.has(key));
      ids.add(id.toLowerCase()); targets.add(key);
      const min=item.min??template.min??0;
      check(Number.isSafeInteger(min)&&min>=0);
      const sections=item.sections??template.sections??[];
      check(Array.isArray(sections)&&sections.every(v=>typeof v==='string'&&v.trim()));
      const format=template.format??'md';
      check(['md','docx','xlsx'].includes(format)&&key.endsWith('.'+format));
      const contexts=[g.inputs??[],item.inputs??[]];
      check(contexts.every(Array.isArray));
      units.push({unit_id:id,format,out_file:target,min_chars:min,required_sections:sections,
        context_files:[...new Set(contexts.flat().map(pathInWorkspace))],
        prompt:[common,text(g.goal),text(template.instruction),item.extra?text(item.extra):''].filter(Boolean).join('\n')});
      check(units.length<=12);
    }
  }
  return {units};
}
export async function usage(file,from=0,to=Number.MAX_SAFE_INTEGER){
  check(Number.isSafeInteger(from)&&Number.isSafeInteger(to)&&from>=0&&to>=from);
  const r={rounds:0,checkpoints:0,input:0,cache:0,output:0,largeInput:0,missing:0,quotaSavingsPercent:null};
  const comp={checkpoints:0,input:0,cache:0,output:0,missing:0};
  const seen=new Set();
  const stream=fs.createReadStream(file,{encoding:'utf8'});
  const rl=createInterface({input:stream,crlfDelay:Infinity});
  try{
    for await(const line of rl){
      if(!line.trim())continue;
      const x=JSON.parse(line.replace(/^\uFEFF/,''));
      if(!['PLANNER_RESPONSE','CHECKPOINT'].includes(x.type))continue;
      check(Number.isSafeInteger(x.step_index));
      if(x.step_index<from||x.step_index>to)continue;
      check(!seen.has(x.step_index));seen.add(x.step_index);
      const isCp=x.type==='CHECKPOINT';
      if(isCp){r.checkpoints++;comp.checkpoints++;}else r.rounds++;
      const n=[x.input_tokens,x.cache_read_tokens,x.output_tokens];
      const hasMissing=n.some(v=>!Number.isSafeInteger(v)||v<0);
      if(hasMissing){r.missing++;if(isCp)comp.missing++;}
      for(const [i,k] of ['input','cache','output'].entries()){
        if(Number.isSafeInteger(n[i])&&n[i]>=0){
          r[k]+=n[i];
          if(isCp)comp[k]+=n[i];
        }
      }
      if(Number.isSafeInteger(n[0])&&n[0]>30000)r.largeInput+=n[0];
    }
    check(seen.size>0);
    return {...r,compaction:comp,complete:r.missing===0};
  }finally{rl.close();stream.destroy();}
}

function normalizeSessionKey(filePath) {
  const norm = resolve(filePath).replaceAll('\\', '/').toLowerCase();
  // 防止同一会话目录同时传入 transcript.jsonl 和 transcript_full.jsonl 被重复相加
  return norm.replace(/\/transcript(?:_full)?\.jsonl$/, '/<transcript>');
}

function numOrNull(v) {
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export async function usageReport(spec = {}) {
  const seenKeys = new Set();
  const register = (filePath) => {
    const k = normalizeSessionKey(filePath);
    if (seenKeys.has(k)) throw Error('duplicate_session_transcript');
    seenKeys.add(k);
  };

  let main = null;
  let compaction = { checkpoints: 0, input: 0, cache: 0, output: 0, missing: 0 };
  if (spec.main?.file) {
    register(spec.main.file);
    const u = await usage(spec.main.file, spec.main.from ?? 0, spec.main.to ?? Number.MAX_SAFE_INTEGER);
    compaction = u.compaction;
    main = {
      rounds: u.rounds,
      input: u.input - compaction.input,
      cache: u.cache - compaction.cache,
      output: u.output - compaction.output,
      largeInput: u.largeInput,
      missing: u.missing - compaction.missing,
      complete: u.complete,
    };
  }

  const subagents = [];
  for (const s of (Array.isArray(spec.subagents) ? spec.subagents : [])) {
    if (!s?.file) continue;
    register(s.file);
    const u = await usage(s.file, s.from ?? 0, s.to ?? Number.MAX_SAFE_INTEGER);
    subagents.push({
      label: String(s.label || 'subagent'),
      rounds: u.rounds,
      checkpoints: u.checkpoints,
      input: u.input,
      cache: u.cache,
      output: u.output,
      missing: u.missing,
      complete: u.complete,
    });
  }

  const extra = [];
  let extraUnknown = false;
  for (const e of (Array.isArray(spec.extra) ? spec.extra : [])) {
    if (!e || typeof e !== 'object') continue;
    const inp = numOrNull(e.input);
    const cache = numOrNull(e.cache);
    const out = numOrNull(e.output);
    if (inp === null || out === null) extraUnknown = true;
    extra.push({
      source: String(e.source || 'external'),
      calls: numOrNull(e.calls),
      input: inp,
      cache,
      output: out,
      quota: e.quota ?? null,
    });
  }

  const sumField = (k) => {
    let total = 0;
    if (main) total += main[k] + (k === 'rounds' ? 0 : compaction[k]);
    for (const s of subagents) total += s[k];
    for (const e of extra) {
      if (Number.isSafeInteger(e[k])) total += e[k];
    }
    return total;
  };

  return {
    schema: 'relay.usage.report.v1',
    main,
    compaction,
    subagents,
    extra,
    total: {
      input: sumField('input'),
      cache: sumField('cache'),
      output: sumField('output'),
      incomplete: Boolean((main && !main.complete) || subagents.some((s) => !s.complete) || extraUnknown),
    },
    geminiAppQuota: null,
    quotaSavingsPercent: null,
  };
}

if(resolve(process.argv[1]||'')===fileURLToPath(import.meta.url)){
  const [op,file,arg,end]=process.argv.slice(2);
  try{
    if(op==='usage')console.log(JSON.stringify(await usage(file,arg===undefined?0:Number(arg),end===undefined?undefined:Number(end))));
    else if(op==='report'){
      check(file);
      const spec=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
      console.log(JSON.stringify(await usageReport(spec)));
    }
    else{
      check(op==='compile'&&arg);
      const out=compile(JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
      fs.writeFileSync(arg,JSON.stringify(out),{flag:'wx'});
      console.log(JSON.stringify({ok:true,units:out.units.length}));
    }
  }catch{console.log(JSON.stringify({ok:false,reason:'check_input_or_destination'}));process.exitCode=2;}
}
