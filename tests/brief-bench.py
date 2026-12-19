"""可选本地评测。运行前单独预热 Google 分词器；仅输出汇总数字。"""
import argparse
import json
import subprocess
from pathlib import Path
from google.genai import local_tokenizer

parser = argparse.ArgumentParser()
parser.add_argument("--history", nargs=2, metavar=("FROM", "UNTIL"))
parser.add_argument("--log", action="append", default=[])
args = parser.parse_args()
if not args.history and not args.log:
    parser.error("指定 --history 或 --log")
tok = local_tokenizer.LocalTokenizer(model_name="gemini-2.5-flash")
def count(s):
    return tok.count_tokens(s).total_tokens if s else 0

# 通过匿名管道读取配对后的字符串，不保存副本，不回放任何命令。
js = r"""
import {brief} from './scripts/agy-brief.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const {history,log}=JSON.parse(fs.readFileSync(0,'utf8'));
function send(group,original,after,extra=''){
  console.log(JSON.stringify([group,original,after,extra]));
}
function trim(group,s,prefix=''){
  const first=s.split(/\r?\n/).findIndex(x=>/\b(?:error|fail|failed|failure|fatal|exception|traceback)\b|失败|错误|异常/i.test(x));
  const rows=s.split(/\r?\n/);
  const i=first<0?Math.floor(rows.length/2):first;
  const extra=rows.slice(Math.max(0,i-5),i+6).join('\n');
  send(group,prefix+s,prefix+brief(s),extra);
}
for(const [i,file] of log.entries()){
  const buf=fs.readFileSync(file);
  trim('log'+(i+1),new TextDecoder(buf[0]===255?'utf-16le':'utf-8',{fatal:true}).decode(buf));
}
if(history){
  const [start,end]=history.map(s=>Date.parse(s+'T00:00:00+08:00'));
  if(!(start<end))throw Error('日期无效');
  const dir=path.join(os.homedir(),'.gemini','antigravity','brain');
  for(const id of fs.readdirSync(dir)){
    const file=path.join(dir,id,'.system_generated','logs','transcript_full.jsonl');
    if(!fs.existsSync(file))continue;
    const rows=fs.readFileSync(file,'utf8').split('\n').filter(l=>l.trim()).map(l=>{try{return JSON.parse(l)}catch{throw Error('记录损坏')}});
    for(const [i,x] of rows.entries()){
      const t=Date.parse(x.created_at);
      if(x.type!=='PLANNER_RESPONSE'||!(t>=start&&t<end))continue;
      for(const [j,v] of (x.tool_calls||[]).entries()){
        const y=rows[i+j+1];
        if(v.name!=='run_command'||y?.type!=='GENERIC'||y.step_index!==x.step_index+j+1||typeof y.content!=='string')continue;
        const s=y.content;
        const mark=s.match(/^Command Output:[ \t]*\r?\n/im);
        const offset=mark?mark.index+mark[0].length:0;
        if(offset && s.length-offset>=4000 && !s.includes('\0'))trim('long',s.slice(offset),s.slice(0,offset));
        else send('other',s,s);
      }
    }
  }
}
"""
data = dict(history=args.history, log=[str(Path(p).resolve()) for p in args.log])
result = subprocess.run(["node", "--input-type=module", "-e", js],
    cwd=Path(__file__).resolve().parents[1], input=json.dumps(data).encode(),
    stdout=subprocess.PIPE, stderr=subprocess.PIPE)
if result.returncode:
    raise SystemExit("本机回放失败，请核对日期、日志编码、记录完整性与 Node 版本")
stats = {}
for line in result.stdout.splitlines():
    group, raw, summary, extra = json.loads(line)
    pre = count(raw)
    post = pre if raw == summary else count(summary)
    more = count(extra)
    for key in ([group, "all_commands"] if group in ("long","other") else [group]):
        a = stats.setdefault(key, [0,0,0,0,0])
        for i,n in enumerate([1,pre,post,more,int(post>pre)]):
            a[i] += n
for group,(n,pre,post,more,increased) in stats.items():
    print(group, dict(n=n,before=pre,after=post,saved=pre-post,
        pct=round(100*(pre-post)/max(1,pre),2),extra=more,
        pct_with_extra=round(100*(pre-post-more)/max(1,pre),2),increased=increased))
