// 仅处理获准读取的本地日志。无命令执行、网络请求或隐式持久化。
import { readFileSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const failure = /(?:^\s*(?:✖|×|❌|not ok\b)|\b(?:fail(?:ed|ure|ures)?|fatal|panic|exception|traceback|assertionerror|error\w*|[a-z]+(?:error|exception))\b|失败|异常|错误|报错|未通过)/i;
const totals = /^\s*(?:ℹ|#|✓|✔)?\s*(?:tests?|suites?|pass(?:ed)?|fail(?:ed)?|skipped|cancelled|todo|duration_ms|total|合计|总计|通过|失败)\s*[:：= ]\s*\d|\b\d+ (?:passed|failed|skipped)\b/i;
const location = /(?:\.[\w-]{1,12}[:(]\d+|line \d+|第\s*\d+\s*行|^\s*(?:expected|actual|cause|原因|预期|实际)[:：])/i;

// 只合并连续完整的 Node spec/TAP 尾部。未知格式仍走原始诊断，不以文本判成功。
const nodeKeys=['tests','suites','pass','fail','cancelled','skipped','todo'];
const passLine=/^✔ .+ \(\d+(?:\.\d+)?ms\)$/;
const failedTotal=/^(?:ℹ |# )?(?:fail|cancelled|失败)\s*[:：= ]\s*[1-9]\d*\b|\b[1-9]\d* failed\b/i;
function nodeBlocks(rows) {
  const totals={tests:0,pass:0,fail:0,cancelled:0,skipped:0,todo:0};
  const summaryLines=new Set();
  let count=0;
  for(let i=0;i+7<rows.length;i++){
    const start=/^(ℹ|#) tests \d+$/.exec(rows[i]);
    if(!start)continue;
    const v=[];
    for(const field of nodeKeys){
      const part=rows[i+v.length].split(' ');
      if(part.length!==3||part[0]!==start[1]||part[1]!==field||!/^\d{1,9}$/.test(part[2]))break;
      v.push(Number(part[2]));
    }
    if(v.length!==7||v[0]!==v.slice(2).reduce((a,b)=>a+b,0))continue;
    const end=rows[i+7];
    if(!end.startsWith(start[1]+' duration_ms ')||!/^(ℹ|#) duration_ms \d+(?:\.\d+)?$/.test(end))continue;
    count++;
    for(const k of Object.keys(totals))totals[k]+=v[nodeKeys.indexOf(k)];
    for(let j=i;j<=i+7;j++)summaryLines.add(j);
    i+=7;
  }
  const {tests,pass,fail,cancelled,skipped,todo}=totals;
  const note=count?'；Node 已识别 '+count+' 组，tests '+tests+'，pass '+pass+'，fail '+fail+
    '，cancelled '+cancelled+'，skipped '+skipped+'，todo '+todo:'';
  return {note,summaryLines};
}

function clip(s,n) {
  if (s.length<=n) return s;
  const end=Math.floor(n/3);
  return s.slice(0,n-end-1).replace(/[\uD800-\uDBFF]$/,'')+'…'+s.slice(-end).replace(/^[\uDC00-\uDFFF]/,'');
}

// 只折叠完整且逐组计数相符的原生 Node spec 通过日志。混入任何非测试行即退回原流程。
function allPassed(rows){
  let seen=0,groups=0,total=0;
  for(let i=0;i<rows.length;i++){
    const line=rows[i];
    if(!line.trim())continue;
    if(passLine.test(line)){seen++;continue;}
    if(!seen||line!=='ℹ tests '+seen||rows[i+1]!=='ℹ suites 0'||rows[i+2]!=='ℹ pass '+seen||
      !nodeKeys.slice(3).every((key,j)=>rows[i+3+j]==='ℹ '+key+' 0')||
      !/^ℹ duration_ms \d+(?:\.\d+)?$/.test(rows[i+7]))return null;
    groups++;total+=seen;seen=0;i+=7;
  }
  return groups&&!seen?'[Node '+groups+' 组 tests '+total+' pass '+total+' fail 0 cancelled 0 skipped 0 todo 0]':null;
}

export function brief(text,{budget=1800,range,compactPass=false}={}) {
  if(!Number.isInteger(budget)||budget<600||budget>16000||text.includes('\0')) throw Error('需文本及 600–16000 字符预算');
  const clean=stripVTControlCharacters(text).replace(/\r\n?/g,'\n');
  if(clean.length>16*1024*1024 || clean.split('\n',300001).length>300000) throw Error('请先按段截取日志');
  if(!range && !compactPass && clean.length<=budget) return clean;
  const rows=clean.split('\n');
  if(rows.at(-1)==='') rows.pop();
  if(compactPass&&!range){
    const line=allPassed(rows);
    if(line&&line.length<clean.length)return line;
    if(clean.length<=budget)return clean;
  }
  if(range){
    const m=/^([1-9]\d{0,8}):([1-9]\d{0,8})$/.exec(range);
    if(!m||+m[1]>+m[2]||+m[1]>rows.length) throw Error('行范围无效');
    const part=rows.slice(+m[1]-1,+m[2]).join('\n');
    if(part.length>budget) throw Error('补读超过预算，请缩小范围或提高预算');
    return part;
  }
  const {note,summaryLines}=nodeBlocks(rows);
  const errors=[],stats=[],places=[],heads=[],tails=[];
  let signals=0;
  const distinct=new Set();
  for(let i=0;i<rows.length;i++){
    const s=rows[i].trim();
    if(!s||summaryLines.has(i)||passLine.test(s)||(note&&/^ok \d+ - /.test(s))) continue;
    if(heads.length<3) heads.push(i);
    tails.push(i);
    if(tails.length>8) tails.shift();
    if(totals.test(s)&&!failedTotal.test(s)) { stats.push(i); if(stats.length>16) stats.shift(); }
    else if(failure.test(s)||failedTotal.test(s)){
      signals++;
      if(errors.length<128 && !distinct.has(s)){errors.push(i);distinct.add(s);}
      else if(errors.length>=128) errors[127]=i;
    } else if(places.length<24 && location.test(s)) places.push(i);
  }
  // 先保留首末诊断、最近统计和附近位置。输出恢复原始顺序。
  const priority=[errors[0],errors.at(-1),stats.at(-1),tails.at(-1),places[0],errors[0]+1,
    ...errors.slice(1,5),...stats.reverse(),...errors.slice(5),...places,
    ...errors.flatMap(i=>[i+1,i-1]),...heads,...tails.reverse()];
  const idxNote=(budget>=1000 && errors.length>1)?'；错行:'+errors.slice(0,8).map(i=>i+1).join(',')+(errors.length>8?'…':''):'';
  const singleNote=rows.length===1?'（单行超长，补读请加大 --budget 或按字符截取）':'';
  const header='[已精简 '+rows.length+' 行，诊断候选 '+signals+' 行'+idxNote+note+singleNote+'；有省略，按原行号 --lines 起:止 补读，成功与否看退出码]';
  const selected=new Map();
  let left=budget-header.length;
  for(const i of priority){
    if(!rows[i]?.trim()||selected.has(i)) continue;
    const item=(i+1)+'│'+clip(rows[i].trim(),Math.min(220,Math.floor(budget/6)));
    if(item.length+1>left) continue;
    selected.set(i,item);
    left-=item.length+1;
  }
  return [header,...[...selected.keys()].sort((a,b)=>a-b).map(i=>selected.get(i))].join('\n');
}

function detectBinaryKind(buf,file){
  if(buf.length>=8&&buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47) return 'png';
  if(buf.length>=4&&buf[0]===0x25&&buf[1]===0x50&&buf[2]===0x44&&buf[3]===0x46) return 'pdf';
  if(buf.length>=4&&buf[0]===0x50&&buf[1]===0x4b&&buf[2]===0x03&&buf[3]===0x04) return 'zip/office';
  if(buf.length>=16&&buf.subarray(0,16).toString('latin1').startsWith('SQLite format 3')) return 'sqlite';
  if(buf.length>=2&&buf[0]===0x4d&&buf[1]===0x5a) return 'pe/exe';
  if(buf.length>=4&&buf[0]===0x7f&&buf[1]===0x45&&buf[2]===0x4c&&buf[3]===0x46) return 'elf';
  const m=/\.([a-z0-9]{1,8})$/i.exec(file);
  return m?'binary/'+m[1].toLowerCase():'binary/nul';
}

function main([file,...args]){
  if (file === '--help' && !args.length) {
    console.log(JSON.stringify({usage:'agy-brief.mjs <日志> [--budget 字符数] [--lines 起:止] [--exit 退出码] [--compact-pass yes]\n' +
      '保留原文件和原命令退出码，按行补读。不会自动脱敏。'}));
    return;
  }
  if(!file||args.length%2) throw Error('用法 agy-brief.mjs <文件> [--budget 字符数] [--lines 起:止] [--exit 退出码]；示例：node scripts/agy-brief.mjs build.log --budget 1800');
  const opts={};
  let code=0;
  for(let i=0;i<args.length;i+=2){
    const [key,v]=args.slice(i,i+2);
    if(key==='--compact-pass' && v==='yes') opts.compactPass=true;
    else if(key==='--budget') opts.budget=Number(v);
    else if(key==='--lines' && v) opts.range=v;
    else if(key==='--exit' && /^-?\d+$/.test(v) && +v>=-2147483648 && +v<=2147483647) code=Number(v);
    else throw Error('参数无效');
  }
  const stat=lstatSync(file);
  if(!stat.isFile()||stat.size>16*1024*1024) throw Error('仅支持不超过 16 MiB 的普通文件');
  const buf=readFileSync(file);
  const enc=buf[0]===255 && buf[1]===254?'utf-16le':buf[0]===254 && buf[1]===255?'utf-16be':'utf-8';
  if(enc==='utf-8'&&buf.includes(0)){
    const kind=detectBinaryKind(buf,file);
    if(code) process.stdout.write('[原命令退出码 '+code+']\n');
    process.stdout.write('[二进制/含空字符，未按文本展开 | size='+stat.size+'B | type='+kind+' | read=专用工具或按字节偏移读取]');
    process.exitCode=code;
    return;
  }
  const text=new TextDecoder(enc,{fatal:true}).decode(buf);
  const result=brief(text,{...opts,compactPass:opts.compactPass&&code===0});
  if(code) process.stdout.write('[原命令退出码 '+code+']\n');
  process.stdout.write(result);
  process.exitCode=code;
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try {main(process.argv.slice(2));}
  catch(e){console.error(e.code?'读取失败，请检查文件和文本编码':e.message);process.exitCode=2;}
}
