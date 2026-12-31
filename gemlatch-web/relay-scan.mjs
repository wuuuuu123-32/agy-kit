import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {verifyAndPromoteUnit} from './desktop-relay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MAX_BATCH_BYTES = 256 * 1024 * 1024;
const hash=data=>createHash('sha256').update(data).digest('hex');
function requireTrue(b){if(!b)throw Error('relay_invalid');}
function plain(file,dir=false,optional=false) {
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st&&optional)return null;
  requireTrue(st&&!st.isSymbolicLink()&&(dir?st.isDirectory():st.isFile()&&st.nlink===1));
  requireTrue(path.relative(path.resolve(file),fs.realpathSync.native(file))==='');
  return st;
}
export function locations(id,jobs,root){
  requireTrue(/^dr_\d{8}_\d{6}_[0-9a-f]{6}$/.test(id)&&path.isAbsolute(jobs)&&path.isAbsolute(root));
  plain(jobs,true);plain(root,true);
  requireTrue(/^agy-desktop-[a-z0-9_-]{4,}$/i.test(path.basename(root)));
  for(const rel of [path.relative(jobs,root),path.relative(root,jobs)])
    requireTrue(path.isAbsolute(rel)||rel.startsWith('..'+path.sep)||rel==='..');
  const db=path.join(jobs,id+'.watch.sqlite');
  for(const suffix of ['','-journal','-wal','-shm'])plain(db+suffix,false,true);
  return {db,id,root:path.resolve(root),meta:path.join(jobs,id+'.json'),dir:path.join(root,'relay-'+id)};
}
export function load(loc) {
  requireTrue(plain(loc.meta).size<=1024*1024);
  const m=JSON.parse(fs.readFileSync(loc.meta,'utf8').replace(/^\uFEFF/,''));
  requireTrue(m.schema==='agy.desktop.job.v2'&&m.backend==='desktop'&&m.job_id===loc.id&&
    path.resolve(m.relay_dir)===path.resolve(loc.dir)&&path.resolve(m.desktop_root)===loc.root&&
    Array.isArray(m.units)&&m.units.length>0&&m.units.length<=12);
  const seen=new Set();
  for(const u of m.units){
    requireTrue(typeof u.unit_id==='string'&&/^[A-Za-z0-9_-]+$/.test(u.unit_id)&&
      !seen.has(u.unit_id.toLowerCase())&&['md','xlsx','docx'].includes(u.format)&&
      u.artifact==='result.'+u.format&&Number.isSafeInteger(u.attempt)&&u.attempt>0&&
      /^[a-f0-9]{64}$/.test(u.token_hash));
    seen.add(u.unit_id.toLowerCase());
  }
  const round=hash(JSON.stringify([m.fingerprint,m.units.map(u=>[u.unit_id,u.attempt,u.token_hash,u.artifact])]));
  return {m,round};
}
function digestInfo(file,limit,prevHash=null,prevSize=null,prevMtime=null,forceHash=false) {
  const st=plain(file,false,true);
  if(!st)return {hash:null,size:null,mtime:null,hashed:false};
  requireTrue(st.size<=limit);
  // 增量哈希：仅在 size/mtimeMs 变化或显式 forceHash 时重新读取全文哈希
  if(!forceHash && prevHash && prevSize===st.size && prevMtime===st.mtimeMs) {
    return {hash:prevHash,size:st.size,mtime:st.mtimeMs,hashed:false};
  }
  return {hash:hash(fs.readFileSync(file)),size:st.size,mtime:st.mtimeMs,hashed:true};
}
function digest(file,limit) {
  return digestInfo(file,limit,null,null,null,true).hash;
}

// 校验过程中发生改写时，本轮不采信新版本。保留前一组摘要以识别丢失，
// 丢弃缓存时间，下一轮对新版本重新首采，异步校验耗时不计入新版本稳定窗口。
function samePairAfterCheck(data,done,mark,result,now) {
  if(mark.a===digest(data,64*1024*1024)&&mark.b===digest(done,16*1024))return true;
  Object.assign(mark,{kind:'writing',since:now,aMtime:null,bMtime:null});
  result.changed=true;
  result.writing=true;
  return false;
}

export function verifyOfficeAsync(filePath, {requiredSections=[], requiredSheets=[], timeoutMs=20000}={}) {
  return new Promise((resolveDone) => {
    const script = path.join(__dirname, 'verify-office.ps1');
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', filePath, '-Json'];
    if (requiredSections.length > 0) args.push('-RequiredSection', ...requiredSections);
    if (requiredSheets.length > 0) args.push('-RequiredSheet', ...requiredSheets);
    let stdout = '';
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone(res);
    };
    const child = spawn(shell, args, {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ok: false, error: 'office_verify_timeout'});
    }, Math.max(100, Number(timeoutMs) || 20000));
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.on('error', () => finish({ok: false, error: 'office_verify_spawn_error'}));
    child.on('close', () => {
      try {
        const parsed = JSON.parse(stdout.trim());
        finish(parsed && typeof parsed === 'object' ? parsed : {ok: false, error: 'office_verify_invalid_json'});
      } catch {
        finish({ok: false, error: 'office_verify_invalid_json'});
      }
    });
  });
}

function scanCore(loc, state, now, opts={}) {
  const {m,round}=load(loc);
  requireTrue(round===state.round);
  plain(loc.dir,true);
  const units=path.join(loc.dir,'units');
  plain(units,true);
  const forceHash = Boolean(opts.forceHash);
  const maxBatchBytes = Number.isFinite(opts.maxBatchBytes) ? opts.maxBatchBytes : DEFAULT_MAX_BATCH_BYTES;
  const result={valid:true,ok:0,files:0,receipts:0,failed:0,changed:false,writing:false,onlyLast:false,marks:[],totalBytes:0};
  const pendingOfficeChecks = [];
  let markdownChecks=0, markdownBytes=0, officeChecks=0;
  for(const [i,u] of m.units.entries()){
    const sub=path.join(units,u.unit_id),out=path.join(sub,'output');
    plain(sub,true);plain(out,true);
    const data=path.join(out,u.artifact),done=path.join(out,'DONE.json');
    const prev=state.marks?.[i];
    const ai=digestInfo(data,64*1024*1024,prev?.a,prev?.aSize,prev?.aMtime,forceHash);
    const bi=digestInfo(done,16*1024,prev?.b,prev?.bSize,prev?.bMtime,forceHash);
    const a=ai.hash, b=bi.hash;
    const mark={a,b,aSize:ai.size,aMtime:ai.mtime,bSize:bi.size,bMtime:bi.mtime,since:now,kind:'missing'};
    if(a){result.files++;result.totalBytes+=(ai.size||0);}
    if(b)result.receipts++;
    if(prev && prev.a===a && prev.b===b)Object.assign(mark,{kind:prev.kind,since:prev.since,reason:prev.reason});
    else if(a||b||prev?.a||prev?.b)result.changed=true;
    if(result.totalBytes>maxBatchBytes && a){
      mark.kind='failed';
      mark.reason='batch_size_exceeded';
    } else if(!a&&!b && (prev?.a||prev?.b||prev?.kind==='lost')) {
      mark.kind='lost';
    } else if(a||b){
      const age=now-mark.since;
      if(!a||!b)mark.kind=age>=240000?'incomplete':'writing';
      else if(mark.kind!=='ok'&&mark.kind!=='failed'){
        mark.kind='writing';
        // 每轮最多四份小文本，超大单件也能独立推进。Office 单独限一份。
        const md=u.format==='md';
        const allowed=md ? markdownChecks<4 && (!markdownChecks || markdownBytes+ai.size<=4*1024*1024)
          : officeChecks===0;
        if(age>=(md?3000:5000) && allowed){
          if(md){markdownChecks++;markdownBytes+=ai.size;}else officeChecks++;
          const safeUnit={...u,out_file:'',promoted_path:'',status:'observing'};
          if(opts.asyncMode && u.format!=='md' && !opts.verifyOfficeRunner) {
            pendingOfficeChecks.push({i, u, m, data, done, a, b, mark, safeUnit});
          } else {
            // 进入稳定验收窗口时强制复核真实内容哈希
            const freshA=digest(data,64*1024*1024);
            const freshB=digest(done,16*1024);
            if(freshA!==a||freshB!==b){
              Object.assign(mark,{a:freshA,b:freshB,since:now});
              result.changed=true;
              result.writing=true;
              result.marks.push(mark);
              continue;
            }
            const v=verifyAndPromoteUnit({...m,units:[safeUnit]},safeUnit,{
              stableWindowMs:15,
              verifyOfficeRunner:opts.verifyOfficeRunner||null,
            });
            if(samePairAfterCheck(data,done,mark,result,now)){
              if(v.status==='verified'&&v.sha256===freshA)mark.kind='ok';
              else if(v.status==='needs_review'){mark.kind='failed';mark.reason=v.reason||'verify_failed';}
            }
          }
        }
      }
    }
    if(mark.kind==='ok')result.ok++;
    if(['lost','failed','incomplete'].includes(mark.kind))result.failed++;
    if(mark.kind==='writing')result.writing=true;
    result.marks.push(mark);
  }
  result.onlyLast=result.ok===m.units.length-1 && result.marks.at(-1).kind==='missing';
  return {result, pendingOfficeChecks};
}

// Shadow verification only. Never hand the original out_file to the promoting function.
export function scan(loc,state,now=Date.now(),opts={}){
  return scanCore(loc,state,now,{...opts,asyncMode:false}).result;
}

export async function scanAsync(loc,state,now=Date.now(),opts={}){
  const {result, pendingOfficeChecks}=scanCore(loc,state,now,{...opts,asyncMode:true});
  for(const item of pendingOfficeChecks){
    const {m, data, done, mark, safeUnit}=item;
    const freshA=digest(data,64*1024*1024);
    const freshB=digest(done,16*1024);
    if(freshA!==mark.a||freshB!==mark.b){
      Object.assign(mark,{a:freshA,b:freshB,since:now});
      result.changed=true;
      continue;
    }
    const oRes=await (opts.officeRunner
      ? opts.officeRunner(data, {requiredSections:safeUnit.required_sections||[], requiredSheets:safeUnit.required_sheets||[], timeoutMs:opts.officeTimeoutMs||20000})
      : verifyOfficeAsync(data, {requiredSections:safeUnit.required_sections||[], requiredSheets:safeUnit.required_sheets||[], timeoutMs:opts.officeTimeoutMs||20000}));
    const v=verifyAndPromoteUnit({...m,units:[safeUnit]},safeUnit,{
      stableWindowMs:15,
      verifyOfficeRunner:()=>oRes,
    });
    if(samePairAfterCheck(data,done,mark,result,now)){
      if(mark.kind==='writing'){
        if(v.status==='verified'&&v.sha256===freshA){mark.kind='ok';result.ok++;result.writing=result.marks.some(x=>x.kind==='writing');}
        else if(v.status==='needs_review'){mark.kind='failed';mark.reason=v.reason||'office_verify_failed';result.failed++;result.writing=result.marks.some(x=>x.kind==='writing');}
      }
    }
  }
  result.onlyLast=result.ok===result.marks.length-1 && result.marks.at(-1).kind==='missing';
  return result;
}
