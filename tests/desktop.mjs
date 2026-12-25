import {packText} from '../gemlatch-web/background-text.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, mkdirSync,mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runDelegate,runCli } from '../gemlatch-web/gemlatch-cli.mjs';
import { inspectJobStatus,readJobResult } from '../gemlatch-web/handoff.mjs';
import { sendDesktop, route, resumeRelay, restartReason } from '../gemlatch-web/desktop.mjs';
import { handleRequest } from '../gemlatch-web/mcp-server.mjs';

const tmp=mkdtempSync(join(tmpdir(),'agy-quiet-'));
const workdir=join(tmp,'工作 区'), jobsDir=join(tmp,'jobs'),root=join(tmp,'agy-desktop-test');
process.env.AGY_DESKTOP_ROOT=root;
delete process.env.AGY_DESKTOP_UI;
delete process.env.AGY_RELAY_RESTART;
delete process.env.AGY_RELAY_ARM;
for(const p of [workdir,root]) mkdirSync(p);
test.after(()=>rmSync(tmp,{recursive:true,force:true,maxRetries:3}));
const opts={backend:'desktop',workdir,jobsDir,prompt:'仅测试材料甲'};
test('默认保留网页，隐私禁止优先于两种后端',()=>{
  assert.equal(route({}),'web');
  // v1.9.4 方案 1：已配置 AGY_DESKTOP_ROOT 时，auto 默认路由至 desktop 主通道；未配置时回退 background/web。
  assert.equal(route({backend:'auto',prompt:'sample'}),'desktop');
  const savedRoot = process.env.AGY_DESKTOP_ROOT;
  try {
    delete process.env.AGY_DESKTOP_ROOT;
    assert.equal(route({backend:'auto',prompt:'sample'}),'background');
    assert.equal(route({backend:'auto',contextFiles:['a.md']}),'web');
    assert.equal(route({backend:'auto',contextFiles:['a.md','b.md']}),'web');
  } finally {
    process.env.AGY_DESKTOP_ROOT = savedRoot;
  }
  for(const extra of [{template:'recon'},{mode:'swarm'},{allowTextSentinel:true}])
    assert.equal(route({backend:'auto',...extra}),'web');
  assert.equal(route({backend:'auto',outputType:'xlsx'}),'desktop');
  assert.equal(route({backend:'auto',contextFiles:['a.md','b.md']}),'desktop');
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
test('原生接力仅发布文件，首单回执后才创建第二单，不自动唤起 UI',async()=>{
  const round=join(root,'agy-desktop-round1');
  mkdirSync(round);
  const original={...process.env};
  try {
    process.env.AGY_DESKTOP_ROOT=round;
    process.env.AGY_DESKTOP_UI='relay';
    delete process.env.AGY_RELAY_ARM;
    process.env.AGY_RELAY_LIMIT='2';
    const relay=cmd=>runCli(['relay',cmd]);
    assert.equal((await relay('init')).limit,2);
    await assert.rejects(relay('init'));
    assert.equal(route({}),'desktop');
    assert.equal(route({backend:'auto'}),'desktop');
    assert.throws(()=>route({backend:'web',foregroundPolicy:'relay'}));
    assert.throws(()=>runDelegate({...opts,localOnly:true}));
    const a=runDelegate({...opts,backend:'auto',model:'Neon',contextFiles:['材料.txt']});
    assert.equal(a.status,'queued');
    assert.equal(a.submitted,false);
    assert.equal(a.job.backend,'desktop');
    assert.deepEqual(JSON.parse(readFileSync(join(round,'READY-'+a.job.job_id+'.json'))),{job_id:a.job.job_id});
    assert.throws(()=>sendDesktop(a.job));
    await assert.rejects(relay('arm'));
    assert.ok(!existsSync(join(round,'ARMED')));
    const finish=job=>{
      const receipt=JSON.parse(readFileSync(job.task_file,'utf8').trim().split('\n').at(-1));
      writeFileSync(job.out_file,'合成结果');
      writeFileSync(join(job.handoff_dir,'DONE.json'),JSON.stringify(receipt));
      assert.equal(readJobResult(job.job_id,jobsDir).content,'合成结果');
    };
    finish(a.job);
    assert.throws(()=>runDelegate({...opts,model:'Helium'}));
    const b=runDelegate({...opts,prompt:'提取内容'});
    assert.equal(b.job.model_reason,'relay_inherited');
    assert.equal(b.job.model,'Neon');
    assert.equal(inspectJobStatus(b.job.job_id,jobsDir).status,'queued');
    assert.throws(()=>runDelegate(opts));
    finish(b.job);
    assert.equal((await relay('stop')).status,'stop_requested');
    assert.ok(!existsSync(join(round,'ARMED')));
    assert.throws(()=>runDelegate(opts));
  } finally {
    for(const k of ['AGY_DESKTOP_ROOT','AGY_DESKTOP_UI','AGY_RELAY_ARM','AGY_RELAY_LIMIT']){
      if(original[k]===undefined)delete process.env[k];else process.env[k]=original[k];
    }
  }
});
test('持续接力跨过旧时限与单数上限，状态仅反映文件活动，不拉起 App', async()=>{
  const round=join(root,'agy-desktop-long');
  mkdirSync(round);
  const original={...process.env};
  try{
    process.env.AGY_DESKTOP_ROOT=round;
    process.env.AGY_DESKTOP_UI='relay';
    delete process.env.AGY_RELAY_LIMIT;
    delete process.env.AGY_RELAY_ARM;
    const relay=action=>runCli(['relay',action]);
    assert.equal((await relay('init')).limit,0);
    const first=runDelegate(opts).job;
    assert.equal((await relay('status')).status,'not_started');
    const armed=join(round,'ARMED');
    writeFileSync(armed,first.job_id);
    const yesterday=new Date(Date.now()-86400000);
    utimesSync(armed,yesterday,yesterday);
    assert.equal((await relay('status')).status,'unconfirmed');
    const done=join(first.handoff_dir,'DONE.json');
    writeFileSync(done,'{}');
    utimesSync(done,yesterday,yesterday);
    assert.equal((await relay('status')).status,'stale');
    assert.equal(inspectJobStatus(first.job_id,jobsDir).ready,false);
    const ids=new Set([first.job_id]);
    for(let i=0;i<24;i++){
      const r=runDelegate({...opts,backend:'auto'});
      assert.equal(r.status,'queued');
      assert.equal(r.submitted,false);
      ids.add(r.job.job_id);
    }
    assert.equal(ids.size,25);
    const pulse=join(round,'PULSE.json');
    writeFileSync(pulse,'1');
    const info=await relay('status');
    assert.equal(info.total,25);
    assert.equal(info.status,'recent_activity');
    process.env.AGY_RELAY_ARM='once';
    await assert.rejects(relay('arm'));
    assert.equal(readFileSync(armed,'utf8'),first.job_id);
    const waiting=runCli(['wait',[...ids].at(-1),'--jobs-dir',jobsDir,'--wait-ms','3000']);
    writeFileSync(join(round,'EXIT.json'),'{}');
    assert.equal((await waiting).relay_stopped,true);
    assert.equal((await relay('status')).status,'ended');
    assert.throws(()=>runDelegate(opts));
  }finally{
    for(const key of ['AGY_DESKTOP_ROOT','AGY_DESKTOP_UI','AGY_RELAY_LIMIT','AGY_RELAY_ARM']){
      if(original[key]===undefined) delete process.env[key];else process.env[key]=original[key];
    }
  }
});

test('意外退出后新单只重启一次，主动停止优先，缺失心跳不构成退出证据',async()=>{
  const original={...process.env};
  try{
    for(const mode of ['success','unknown','stop']){
      const round=join(root,'agy-desktop-recovery-'+mode);
      mkdirSync(round);
      process.env.AGY_DESKTOP_ROOT=round;
      process.env.AGY_DESKTOP_UI='relay';
      delete process.env.AGY_RELAY_LIMIT;
      delete process.env.AGY_RELAY_RESTART;
      await runCli(['relay','init']);
      const a=runDelegate(opts).job,b=runDelegate(opts).job;
      const state={limit:0,jobs:[a,b].map(j=>'READY-'+j.job_id+'.json')};
      const armed=join(round,'ARMED');
      writeFileSync(armed,a.job_id);
      const past=new Date(Date.now()-86400000);
      utimesSync(armed,past,past);
      process.env.AGY_RELAY_RESTART='idle';
      const line='['+new Date(Date.now()-300000).toISOString()+'] [connector_ipc] Published desired session set to connector; count: ';
      assert.equal(restartReason(round,state,()=>''),null);
      assert.equal(restartReason(round,state,()=>line+'0'),'connector_idle');
      assert.equal(restartReason(round,state,()=>line+'0\n'+line+'1'),null);
      writeFileSync(join(round,'PULSE.json'),'1');
      assert.equal(restartReason(round,state,()=>line+'0'),null);
      const exit=join(round,'EXIT.json');
      writeFileSync(exit,'{}');
      assert.equal(restartReason(round,state),'exit');
      writeFileSync(join(round,'RESTART.json'),JSON.stringify({id:b.job_id,slot:2}));
      assert.throws(()=>runDelegate(opts));
      if(mode==='stop'){
        await runCli(['relay','stop']);
        assert.equal(restartReason(round,state),null);
        await assert.rejects(resumeRelay(b.job_id,()=>assert.fail()));
        continue;
      }
      let calls=0;
      const fake=(script,args)=>{
        calls++;
        assert.equal(args[0],b.job_id);
        assert.equal(args[6],'2');
        rmSync(exit);
        return mode==='success'?{status:0,stdout:'SENT'}:{status:19,stdout:''};
      };
      assert.equal(await resumeRelay(b.job_id,fake),mode==='success'?'restarted':'needs_review');
      await assert.rejects(resumeRelay(b.job_id,fake));
      assert.equal(calls,1);
      assert.equal(existsSync(join(round,'STOP')),mode==='unknown');
      assert.equal(existsSync(join(a.handoff_dir,'DONE.json')),false);
    }
  }finally{
    for(const k of ['AGY_DESKTOP_ROOT','AGY_DESKTOP_UI','AGY_RELAY_RESTART','AGY_RELAY_LIMIT']){
      if(original[k]===undefined)delete process.env[k];else process.env[k]=original[k];
    }
  }
});
