// 接受本地 P0 --short 回执与人工验收标签，不扫描会话，不推算订阅额度。
import fs from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const number=n=>Number.isSafeInteger(n)&&n>=0;
const tag=s=>typeof s==='string'&&/^[a-zA-Z0-9._-]{1,64}$/.test(s);
const metrics=['input','cache','output','n'];
const pct=n=>Math.round(n*1000)/10;
function inspect(x){
  const r=x?.report,c=r?.coverage,t=r?.total;
  if(!r?.ok||r.incomplete!==false||!c||c.partial!==false||c.openTail!==false||c.priorBranch||
    !number(c.expected)||c.expected!==c.included||c.nested!==0||t?.missing!==0||!t.n||
    !metrics.every(k=>number(t[k]))||!number(r.units))return 'incomplete';
  if(!r.units)return 'zeroDelivery';
  if(!number(x.rework)||!number(x.violations))return 'unknownQuality';
  return null;
}
export function compare(data){
  if(!Array.isArray(data)||!data.length||data.length>500)throw Error('invalid_pairs');
  const skipped={},seen=new Set(),rows=[],cost={input:0,cache:0,output:0,n:0};
  let reworkUp=0,violations=0,fewerUnits=0,zeroDelivery=0;
  for(const {id,a,b} of data){
    if(!tag(id)||seen.has(id))throw Error('invalid_pairs');
    seen.add(id);
    for(const arm of [a,b]){
      if(number(arm?.violations))violations+=arm.violations;
      if(arm?.report?.units===0){
        zeroDelivery++;
        for(const k of metrics){
          const value=arm.report.total?.[k];
          cost[k]=number(cost[k])&&number(value)?cost[k]+value:null;
        }
      }
    }
    const reason=inspect(a)||inspect(b)||(['snapshot','model','level','rubric','project'].some(k=>!tag(a[k])||a[k]!==b[k])?'mismatch':null);
    if(reason){skipped[reason]=(skipped[reason]||0)+1;continue;}
    const x=a.report,y=b.report;
    if(b.rework>a.rework)reworkUp++;
    if(y.units<x.units)fewerUnits++;
    rows.push(Object.fromEntries(metrics.map(k=>[k,x.total[k]===0?null:1-(y.total[k]/y.units)/(x.total[k]/x.units)])));
  }
  const summary={};
  for(const key of metrics){
    const vals=rows.map(r=>r[key]).filter(x=>x!==null).sort((a,b)=>a-b);
    const n=vals.length;
    const median=n?(vals[Math.floor(n/2)]+vals[Math.floor((n-1)/2)])/2:null;
    const down=vals.filter(x=>x>0).length;
    summary[key]={n,down,medianPct:n?pct(median):null,worstPct:n?pct(vals[0]):null};
  }
  const status=violations||zeroDelivery||reworkUp||fewerUnits?'review':
    rows.length<3||rows.length!==data.length?'insufficient':'compare';
  return {status,pairs:data.length,matched:rows.length,skipped,zeroDelivery,zeroDeliveryCost:cost,
    reworkUp,fewerUnits,violations,perAcceptedUnit:summary,quotaSaved:null};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const file=process.argv[2],stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>4194304)throw Error();
    const result=compare(JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
    console.log(JSON.stringify(result));
    if(result.status!=='compare')process.exitCode=2;
  }catch{console.log(JSON.stringify({error:'invalid_pairs'}));process.exitCode=1;}
}
