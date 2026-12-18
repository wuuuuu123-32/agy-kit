// 显式运行的本机验收。不读取安装配置，不连接 Chrome 或外网。
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.argv[2]) throw Error('请指定 GemLatch 0.7.2 可执行文件');
const exe = resolve(process.argv[2]);
const opts = { windowsHide:true, encoding:'utf8', timeout:6000, stdio:['ignore','pipe','pipe'] };
assert.equal(execFileSync(exe,['--version'],opts).trim(), 'gemlatch 0.7.2');
const host = '127.0.0.1';
const probe = createServer().listen(0, host);
await once(probe, 'listening');
const port = String(probe.address().port);
await new Promise(done => probe.close(done));
const parent = resolve(process.argv[3] || tmpdir());
const dir = mkdtempSync(join(parent,'agy-gl-check-'));
const key = join(dir,'test.key'), root = join(dir,'测试 work'), policy = join(dir,'allowlist.toml');
let proc;
try {
  mkdirSync(root);
  writeFileSync(join(root,'example.md'),'合成资料 123');
  writeFileSync(policy,'[presets.version]\nprogram="node"\nfixed_args=["--version"]\nallow_extra_args=false\nread_only=true\n');
  proc = spawn(exe,['--host',host,'--port',port,'--root',root,'--key-file',key,'--allowlist',policy,'--enable-delegate'],
    {cwd:dir, windowsHide:true, stdio:'ignore'});
  const endpoint = 'http://' + host + ':' + port;
  let health;
  for(let n=0; n<60 && proc.exitCode===null; n++) {
    try {
      health=await (await fetch(endpoint+'/health',{redirect:'error',signal:AbortSignal.timeout(500)})).json();
      break;
    } catch { await delay(100); }
  }
  assert.ok(health?.delegate && health.tools===14 && health.status==='ok','启动或工具数量异常');
  assert.equal(resolve(health.root),root);
  const url=endpoint+'/mcp/'+readFileSync(key,'utf8').trim();
  let seq=0;
  async function rpc(method,params,expectReadOnly=false) {
    const response=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})});
    const msg=JSON.parse((await response.text()).replace(/^.*?data: /s,''));
    if (expectReadOnly) {
      assert.equal(msg.result?.isError,true);
      assert.match(msg.result.structuredContent.error,/final response format.*read-only/);
      return;
    }
    assert.ok(msg.result && !msg.result.isError,method+' '+(params.name||'')+' 失败');
    return msg.result;
  }
  const info=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'agy-check',version:'1'}});
  assert.equal(info.serverInfo.version,'0.7.2');
  const names=(await rpc('tools/list',{})).tools.map(t=>t.name);
  assert.deepEqual(names.sort(), 'workspace_snapshot code_outline code_search batch_read git_diff safe_patch scoped_exec rollback_last get_pending_task report_task_done batch_submit batch_status batch_wait batch_cancel'.split(' ').sort());
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});
  assert.match(JSON.stringify(await call('batch_read',{items:[{path:'example.md'}]})),/合成资料 123/);
  const task=(...args)=>JSON.parse(execFileSync(exe,['task',...args,'--port',port],{...opts,cwd:dir}));
  for(const expected of ['cancelled','completed']) {
    const {task_id}=task('submit','--prompt','合成资料核对',...(expected==='cancelled'?['--template','review']:[]));
    assert.ok(task_id);
    assert.equal(task('status',task_id).task.status,'pending');
    if(expected==='cancelled') {
      await call('get_pending_task',{task_id});
      await rpc('tools/call',{name:'report_task_done',arguments:{task_id,status:'completed',summary:'检查只读限制'}},true);
      task('cancel',task_id);
    }
    else {
      await call('get_pending_task',{task_id});
      assert.equal(task('status',task_id).task.status,'claimed');
      await call('report_task_done',{task_id,status:'completed',summary:'合成核对完成'});
    }
    const result=task('status',task_id).task;
    assert.equal(result.status,expected);
  }
  console.log('PASS GemLatch 0.7.2 / 14 tools / batch_read / cancel / claim / complete');
} finally {
  if(proc?.pid && proc.exitCode===null) {
    const closed=once(proc,'close');
    proc.kill();
    await closed;
  }
  if(dirname(dir)===parent && /^agy-gl-check-[a-zA-Z0-9]{6}$/.test(basename(dir)))
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
