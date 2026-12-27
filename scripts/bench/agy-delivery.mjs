// Stop 只标记会话。由已有宿主在独立进程结算，亦可在查询时结算。
import fs from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
const self=fileURLToPath(import.meta.url);
const base=path.resolve(path.dirname(self),'../..');
const idRE=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash=s=>createHash('sha256').update(s).digest('hex');
const workKey=p=>hash(fs.realpathSync.native(p).replaceAll('\\','/').toLowerCase());
const folder=path.join(process.env.AGY_WORK_HOME||path.join(process.env.LOCALAPPDATA||path.join(homedir(),'AppData','Local'),'agy-kit','work'),'delivery');
const enabled=()=>process.env.AGY_DELIVERY_AUTO!=='0';
function ensure(){
  fs.mkdirSync(folder,{recursive:true});
  if(path.relative(path.resolve(folder),fs.realpathSync.native(folder))!=='')throw Error('unsafe_index');
}
export function mark(input){
  const {conversationId:id,rootConversationId:parent,workspacePaths:roots,transcriptPath}=input;
  if(!enabled()||!idRE.test(id)||parent&&parent!==id||input.continuationActive||!transcriptPath)return;
  const log=path.join(homedir(),'.gemini','antigravity','brain',id,'.system_generated','logs','transcript_full.jsonl');
  if(![log,path.join(path.dirname(log),'transcript.jsonl')].some(p=>path.relative(p,path.resolve(transcriptPath))===''))return;
  const key=roots?.length===1?workKey(roots[0]):'other';
  ensure();
  const dest=path.join(folder,key+'.'+id+'.mark');
  const tmp=dest+'.'+randomUUID();
  fs.writeFileSync(tmp,randomUUID(),{flag:'wx',mode:0o600});
  try{fs.renameSync(tmp,dest);}finally{fs.rmSync(tmp,{force:true});}
}
function queue(work){
  const key=work?workKey(work):null;
  return fs.readdirSync(folder).flatMap(name=>{
    const [scope,id,ext,...rest]=name.split('.');
    if(rest.length||ext!=='mark'||!idRE.test(id)||!/^([a-f0-9]{64}|other)$/.test(scope)||key&&scope!==key)return [];
    const file=path.join(folder,name),s=fs.lstatSync(file);
    if(!s.isFile()||s.nlink!==1||s.size!==36)return [];
    return [{file,id,time:s.mtimeMs,stamp:fs.readFileSync(file,'utf8')}];
  }).sort((a,b)=>b.time-a.time);
}
async function engine(){
  const source=path.join(base,'gemlatch-web/relay-delivery.mjs');
  const installed=path.join(base,'skills/gemlatch-web/scripts/relay-delivery.mjs');
  return import(pathToFileURL(fs.existsSync(source)?source:installed));
}
function validStamp(file){
  try{
    const s=fs.lstatSync(file);
    return s.isFile()&&s.nlink===1&&s.size<65536?JSON.parse(fs.readFileSync(file,'utf8')).stamp:null;
  }catch{return null;}
}
async function settle(){
  const {report,save}=await engine();
  let settled=0,deferred=0;
  for(const entry of queue()){
    const file=entry.file+'.report';
    if(validStamp(file)===entry.stamp)continue;
    try{
      const r=report(folder,[{id:entry.id}]);
      if(r.coverage.partial)throw Error('not_ready');
      save(file,{stamp:entry.stamp,asOf:Date.now(),report:r});
      settled++;
    }catch{deferred++;}
    if(settled>=8)break;
  }
  return {settled,deferred};
}

// 只有已安装的独立宿主调用。无标记变化时不派生进程，不产生模型消息。
export function consumeOnChange(signal){
  if(!enabled())return;
  let busy=false,watcher,timer;
  const start=()=>{
    if(signal.aborted||busy)return;
    busy=true;
    execFile(process.execPath,[self,'--settle'],{windowsHide:true,timeout:45000},(err,out)=>{
      busy=false;
      if(signal.aborted)return;
      let next=false;
      try{const {settled,deferred}=JSON.parse(out);next=!err&&settled>=8;}catch{}
      if(next||dirty)schedule();
    });
    dirty=false;
  };
  let dirty=false;
  function schedule(){
    dirty=true;
    clearTimeout(timer);
    timer=setTimeout(start,2000);
    timer.unref();
  }
  ensure();
  watcher=fs.watch(folder,{persistent:false},(_,name)=>{if(name?.endsWith('.mark'))schedule();});
  watcher.on('error',()=>watcher.close());
  signal.addEventListener('abort',()=>{watcher.close();clearTimeout(timer);},{once:true});
  if(queue().length)schedule();
}

export async function main(args){
  ensure();
  if(args.length===1&&args[0]==='--settle')return settle();
  const {report,acceptedUnits,save}=await engine();
  const short=args.includes('--short');
  args=args.filter(k=>k!=='--short');
  const options=new Map();
  for(let i=0;i<args.length;i+=2){
    const k=args[i],v=args[i+1];
    if(!['--workspace','--session','--epoch','--from','--to','--manifest','--segments'].includes(k)||!v||options.has(k))throw Error('invalid_options');
    options.set(k,v);
  }
  const get=k=>options.get('--'+k);
  const json=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if(get('segments')&&(get('session')||get('epoch')||get('from')||get('to')))throw Error('invalid_range');
  const automatic=!get('segments')&&!get('session');
  const entry=automatic?queue(get('workspace'))[0]:null;
  if(automatic&&!entry)return {ok:false,reason:'no_delivery_marker'};
  const segments=get('segments')?json(get('segments')):[{id:get('session')||entry.id,
    epoch:get('epoch')===undefined?undefined:Number(get('epoch')),first:get('from')===undefined?undefined:Number(get('from')),last:get('to')===undefined?undefined:Number(get('to'))}];
  const units=get('manifest')?acceptedUnits(json(get('manifest')),get('workspace')):null;
  const result=report(folder,segments,units);
  if(entry&&!get('epoch')&&!get('from')&&!get('to')&&!get('manifest')&&!result.coverage.partial)
    save(entry.file+'.report',{stamp:entry.stamp,asOf:Date.now(),report:result});
  if(short)return {ok:true,asOf:Date.now(),ranges:result.ranges.slice(0,2),segments:result.ranges.length,
    input:{main:result.main.input,compact:result.compact.input,child:result.child.input,tail:result.tail.input},
    total:result.total,coverage:result.coverage,plans:result.plans,candidate:result.notices.candidate,daemonExit:result.notices.daemonExit,
    units:result.units,observedPerUnit:result.observedPerUnit,incomplete:result.incomplete,quotaSaved:null};
  return {ok:true,sessionKey:segments.length===1?hash(segments[0].id).slice(0,12):null,asOf:Date.now(),...result};
}
if(path.resolve(process.argv[1]||'')===self){
  try{
    const r=await main(process.argv.slice(2));
    console.log(JSON.stringify(r));
    if(r.ok===false)process.exitCode=1;
  }catch{console.log(JSON.stringify({ok:false,reason:'check_delivery_range_or_log'}));process.exitCode=2;}
}
