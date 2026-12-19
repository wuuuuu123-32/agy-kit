import {packText} from '../gemlatch-web/background-text.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runDelegate,runCli } from '../gemlatch-web/gemlatch-cli.mjs';
import { inspectJobStatus,readJobResult } from '../gemlatch-web/handoff.mjs';
import { sendDesktop, route } from '../gemlatch-web/desktop.mjs';
import { handleRequest } from '../gemlatch-web/mcp-server.mjs';

const tmp=mkdtempSync(join(tmpdir(),'agy-quiet-'));
const workdir=join(tmp,'工作 区'), jobsDir=join(tmp,'jobs'),root=join(tmp,'agy-desktop-test');
process.env.AGY_DESKTOP_ROOT=root;
for(const p of [workdir,root]) mkdirSync(p);
test.after(()=>rmSync(tmp,{recursive:true,force:true,maxRetries:3}));
const opts={backend:'desktop',workdir,jobsDir,prompt:'仅测试材料甲'};
test('默认保留网页，隐私禁止优先于两种后端',()=>{
  assert.equal(route({}),'web');
  assert.equal(route({backend:'auto',prompt:'sample'}),'background');
  for(const extra of [{template:'recon'},{mode:'swarm'},{allowTextSentinel:true},{contextFiles:['a.md']}])
    assert.equal(route({backend:'auto',...extra}),'web');
  assert.equal(route({backend:'auto',outputType:'xlsx'}),'desktop');
  assert.equal(route({backend:'auto',contextFiles:['a.md','b.md']}),'web');
  assert.equal(route({backend:'desktop',contextFiles:['a.md','b.md']}),'desktop');
  for(const backend of ['auto','web','desktop','background']) assert.throws(()=>runDelegate({...opts,backend,localOnly:true}));
  for(const p of ['../x.md','config.json','.env','notes/x.txt','x.txt:stream.txt']) {
    assert.throws(()=>runDelegate({...opts,contextFiles:[p]}));
  }
  symlinkSync(root,join(workdir,'linked'),'junction');
  writeFileSync(join(root,'fake.md'),'example');
  assert.throws(()=>runDelegate({...opts,contextFiles:['linked/fake.md']}));
});
test('干跑无挂载写入，六个 MCP 工具复用桌面入口',async()=>{
  const r=await runCli(['delegate','--backend','desktop','--workdir',workdir,'--jobs-dir',jobsDir,'--prompt','test','--dry-run']);
  assert.ok(r.dry_run && !existsSync(r.job.handoff_dir));
  assert.equal((await handleRequest({id:1,method:'tools/list'})).result.tools.length,6);
  const req={id:2,method:'tools/call',params:{name:'gemlatch_delegate',arguments:{
    workdir,jobs_dir:jobsDir,prompt:opts.prompt,backend:'desktop',dry_run:true}}};
  const reply=await handleRequest(req);
  assert.ok(JSON.parse(reply.result.content[0].text).dry_run);
  req.params.arguments.local_only=true;
  assert.equal((await handleRequest(req)).result.isError,true);
});
function fixture(outputType) {
  writeFileSync(join(workdir,'材料.txt'),'123');
  const res=runDelegate({...opts,contextFiles:['材料.txt'],outputType});
  assert.equal(res.submitted,false);
  assert.equal(res.status,'awaiting_user');
  const job=res.job;
  assert.ok(!JSON.stringify(job).includes(opts.prompt));
  const receipt=JSON.parse(readFileSync(job.task_file,'utf8').trim().split('\n').at(-1));
  const done=join(job.handoff_dir,'DONE.json');
  return {job,receipt,done,status:()=>inspectJobStatus(job.job_id,jobsDir),read:()=>readJobResult(job.job_id,jobsDir)};
}
test('无窗口直发仅打包明确选择的 UTF-8 纯文本',()=>{
  writeFileSync(join(workdir,'test.txt'),'示例');
  assert.equal(route({backend:'background'}),'background');
  assert.ok(packText('核对',workdir,['test.txt']).includes('示例'));
  for(const path of ['../a.txt','secret.txt','linked/fake.md','config.json'])assert.throws(()=>packText('test',workdir,[path]));
  assert.throws(()=>packText('x'.repeat(100000),workdir,[]));
  const r=runDelegate({...opts,backend:'background',dryRun:true,contextFiles:['test.txt']});
  assert.match(r.command_preview,/-BackgroundText/);
  assert.doesNotMatch(r.command_preview,/-ContextFile/);
  assert.ok(!readFileSync(r.job.task_file,'utf8').includes(workdir));
});
test('静默交接、混单拒绝、重复读取重新验收',()=>{
  const a=fixture('md'), b=fixture('md');
  assert.equal(a.status().ready,false);
  writeFileSync(a.job.out_file,'交付');
  writeFileSync(a.done,JSON.stringify(b.receipt));
  assert.equal(a.read().ok,false);
  writeFileSync(a.done,JSON.stringify(a.receipt));
  assert.equal(a.read().content,'交付');
  writeFileSync(a.job.out_file,'');
  assert.equal(a.status().ready,false);
});
test('本机静默保护与无窗口文件监听',async()=>{
  delete process.env.AGY_DESKTOP_UI;
  const a=fixture('md');
  assert.equal(sendDesktop({...a.job,foreground_policy:'allow'}),'awaiting_user');
  const wait=()=>runCli(['wait',a.job.job_id,'--jobs-dir',jobsDir,'--wait-ms','2500']);
  const pending=wait();
  setTimeout(()=>{
    writeFileSync(a.job.out_file,'已完成');
    writeFileSync(a.done,JSON.stringify(a.receipt));
  },50);
  assert.equal((await pending).ready,true);
  assert.equal((await wait()).ready,true);
});
test('伪 Office 不能作为文本返回',()=>{
  const a=fixture('xlsx');
  writeFileSync(a.job.out_file,'PK invalid');
  writeFileSync(a.done,JSON.stringify(a.receipt));
  assert.equal(a.read().ok,false);
});
