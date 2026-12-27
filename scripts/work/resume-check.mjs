// 只读核对。短标签只用来发现差异，永远不代表外部授权。
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const digest=s=>createHash('sha256').update(s).digest('hex');
const fields=['format','acceptance','permission'];
export function planStamp(input){
  if(!input||typeof input!=='object'||Object.keys(input).length!==fields.length||
    fields.some(k=>typeof input[k]!=='string'||!/^[\w.-]{1,64}$/.test(input[k])))
    throw Object.assign(Error(),{reason:'INVALID_PLAN'});
  return Object.fromEntries(fields.map(k=>[k,digest(input[k])]));
}
export function comparePlan(was,current){
  if(!was&&current===undefined)return [];
  const now=current===undefined?null:planStamp(current);
  if(!now||!was)return ['unconfirmed'];
  return fields.filter(k=>now[k]!==was[k]);
}

// 固定来源的桌面台账。没有账号或工作区证据时不猜测，不读取正文文件。
export function observeJob(job,root,source){
  if(!source||job.backend!=='gemlatch'||!/^dr_\d{8}_\d{6}_[a-f0-9]+$/i.test(job.jobId))return 'unknown';
  try{
    const {jobsDir,accountHash}=source;
    if(!/^[a-f0-9]{64}$/.test(accountHash))return 'unknown';
    const file=path.join(jobsDir,job.jobId+'.json');
    const info=fs.lstatSync(file);
    if(!info.isFile()||info.size>2097152)return 'unknown';
    const m=JSON.parse(fs.readFileSync(file,'utf8'));
    const after=fs.lstatSync(file);
    if(info.ino!==after.ino||info.mtimeMs!==after.mtimeMs||info.size!==after.size)return 'unknown';
    if(m.schema!=='agy.desktop.job.v2'||m.backend!=='desktop'||m.job_id!==job.jobId||
       m.account_hash!==accountHash||m.workdir_hash!==digest(path.resolve(root).replaceAll('\\','/').toLowerCase())||
       ((job.accountHash||job.payload?.accountHash||accountHash)!==accountHash))return 'unknown';
    if(m.status==='verified')return Array.isArray(m.units)&&m.units.length&&m.units.every(u=>u.status==='verified')?'verified':'unknown';
    return ['observing','awaiting_user','partial','needs_review','failed','running','queued','submitted'].includes(m.status)?m.status:'unknown';
  }catch{return 'unknown';}
}
