import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const tmp = t => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-update-'));
  t.after(() => fs.rmSync(d, {recursive:true, force:true, maxRetries:5}));
  return d;
};
const run = (args,input,env={}) => spawnSync(process.execPath,args,{
  input, encoding:'utf8',timeout:8000,env:{...process.env,...env}
});
test('截图审批绑定原扫描，拦截删页、空白、缺页、换批', t => {
  const d=path.join(tmp(t),'pages');
  fs.mkdirSync(d);
  const qa=(...args)=>JSON.parse(run(['scripts/page-qa.mjs',d,...args]).stdout);
  const img=(i,n=5000)=>fs.writeFileSync(path.join(d,i+'.png'),Buffer.alloc(n,i));
  img(1); img(2); img(3);
  const id=qa('scan').scan_id;
  fs.unlinkSync(path.join(d,'1.png'));
  assert.equal(qa('approve','--scan',id,'2').reason,'stale_scan');
  img(1); img(4);
  assert.equal(qa('approve','--scan',id,'2').reason,'stale_scan');
  img(4,32);
  const bad=qa('scan','--expected','5').scan_id;
  assert.equal(qa('approve','--scan',bad,'1').ok,false);
  const fresh=qa('scan').scan_id;
  for(const args of [['2'],['--scan',id,'2'],['--scan',fresh,'4'],['--scan',fresh,'--all-pending']])
    assert.equal(qa('approve',...args).ok,false);
  assert.deepEqual(qa('approve','--scan',fresh,'2').approved,['2.png']);
});
test('重置后同图必须重新扫描，拒绝缺值和审批页数冲突', t => {
  const d=path.join(tmp(t),'pages');
  fs.mkdirSync(d);
  const qa=(...args)=>JSON.parse(run(['scripts/page-qa.mjs',d,...args]).stdout);
  const render=()=>fs.writeFileSync(path.join(d,'1.png'),Buffer.alloc(5000,1));
  render();
  assert.equal(qa('scan','--expected').reason,'invalid_expected');
  const id=qa('scan').scan_id;
  assert.equal(qa('approve','--scan',id,'--expected','2','1').ok,false);
  qa('reset');
  render();
  assert.equal(qa('approve','--scan',id,'1').ok,false);
  assert.equal(qa('approve','--scan',qa('scan').scan_id,'1').ok,true);
  qa('reset');
  render();
  assert.deepEqual(qa('scan').pending,[]);
});
const plugins=['cover-pipeline','personal-memory','desktop-control','open-artifacts','tandem-codex'];
for(const name of plugins) test(name+' 中文连续帧及逐行 JSON',()=>{
  const msg=id=>JSON.stringify({jsonrpc:'2.0',id,method:'initialize',params:{}});
  const frame=s=>'Content-Length: '+Buffer.byteLength(s)+'\r\n\r\n'+s;
  const r=run(['plugins/'+name+'/scripts/mcp-server.mjs'],frame(msg('中文🌱'))+frame(msg(2))+msg(3)+'\n');
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n').filter(Boolean).map(x=>JSON.parse(x).id),['中文🌱',2,3]);
});
test('同名记忆不覆盖，中文短词与外部修改可见',async t=>{
  const d=tmp(t),root=path.join(d,'plugins/personal-memory');
  fs.cpSync('plugins/personal-memory/scripts',path.join(root,'scripts'),{recursive:true});
  fs.copyFileSync('plugins/mcp-frames.mjs',path.join(d,'plugins/mcp-frames.mjs'));
  const active=path.join(d,'.mnemon/documents/active');
  fs.mkdirSync(active,{recursive:true});
  const file=path.join(active,'a.md');
  fs.writeFileSync(file,'概率');
  const sample='测试文本'.repeat(540);
  for(let i=0;i<799;i++)fs.writeFileSync(path.join(active,i+'.md'),sample);

  const child=spawn(process.execPath,[path.join(root,'scripts/mcp-server.mjs')],{env:{...process.env,USERPROFILE:d,HOME:d}});
  t.after(()=>child.kill());
  const rl=createInterface({input:child.stdout});
  async function call(name,args){
    const line=once(rl,'line',{signal:AbortSignal.timeout(4000)});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n');
    const r=JSON.parse((await line)[0]).result;
    assert.ok(!r.isError);
    return r.content[0].text;
  }
  const query=query=>call('memory_recall',{query});
  const start=performance.now();
  assert.match(await query('概率'),/概率/);
  const cold=performance.now()-start,warm=[];
  for(let i=0;i<15;i++){
    const now=performance.now();
    assert.match(await query('概率'),/概率/);
    warm.push(performance.now()-now);
  }
  t.diagnostic('800 篇合成记忆，毫秒 首查含启动 '+cold.toFixed(1)+'，复用中位数 '+warm.sort((a,b)=>a-b)[7].toFixed(2));

  for(const content of ['甲','乙'])await call('memory_save',{title:'缓存',content});
  assert.equal(fs.readdirSync(path.join(root,'notes')).length,2);
  assert.match(await query('甲'),/甲/);
  fs.writeFileSync(file,'翻唱');
  for(let i=0;i<25 && !(await query('翻唱')).includes('翻唱');i++)await sleep(40);
  assert.match(await query('翻唱'),/翻唱/);
  fs.unlinkSync(file);
  for(let i=0;i<25 && (await query('翻唱')).includes('翻唱');i++)await sleep(40);
  assert.doesNotMatch(await query('翻唱'),/翻唱/);
  child.stdin.end();
  await once(child,'exit');
});

test('插件和独立网页端的分帧行为一致，跨块保留中文、表情和后续消息',async()=>{
  const {PassThrough}=await import('node:stream');
  const body=JSON.stringify({id:'概率🌱'});
  const frame='Content-Length: '+Buffer.byteLength(body)+'\r\nContent-Type: application/json\r\n\r\n'+body;
  const mixed=Buffer.from('\uFEFF'+body+'\r\n'+frame+frame+'\n'+body+'\n');
  for(const mod of ['../plugins/mcp-frames.mjs','../gemlatch-web/mcp-server.mjs']){
    const {readMessages}=await import(mod);
    for(const size of [1,2,3,7,27,mixed.length]){
      const stream=new PassThrough(),got=[];
      readMessages(stream,x=>got.push(x));
      for(let i=0;i<mixed.length;i+=size)stream.write(mixed.subarray(i,i+size));
      assert.deepEqual(got,[body,body,body,body]);
      stream.end();
    }
  }
});

test('通知只结算本轮，多次模型调用不重置，缺失或截断日志降级',async t=>{
  const {beginTurn,countRequests}=await import('../plugins/mailbox-notify/scripts/turn.mjs');
  const d=tmp(t),file=path.join(d,'log.jsonl'),state=path.join(d,'conv-test.json');
  const root='plugins/mailbox-notify';
  assert.equal(JSON.parse(fs.readFileSync(root+'/hooks.json'))['mailbox-notify'].PostToolUse[0].matcher,'ask_question');
  for(const f of ['hook.mjs','turn.mjs'])fs.copyFileSync(root+'/scripts/'+f,path.join(d,f));
  fs.writeFileSync(path.join(d,'worker.mjs'),'');
  const cfg=path.join(d,'config.json');
  fs.writeFileSync(cfg,JSON.stringify({minToolCalls:2,longTaskMs:600000,debounceMs:0,questionTimeoutMs:1000}));
  const hook=(hookEventName,extra={})=>{
    const r=run([path.join(d,'hook.mjs')],JSON.stringify({hookEventName,conversationId:'test',lastUserInput:'测试',transcriptPath:file,...extra}),
      {PLUGIN_DATA:d,AGY_MAILBOX_NOTIFY_CONFIG:cfg,AGY_MAILBOX_NOTIFY_DIR:d});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const append=id=>fs.appendFileSync(file,JSON.stringify({type:'PLANNER_RESPONSE',tool_calls:[{name:'测试',id}]})+'\n');
  append('old');append('old2');
  hook('PreInvocation');append('a');hook('PreInvocation');append('b');append('b');
  const mark=JSON.parse(fs.readFileSync(state)).mark;
  assert.equal(countRequests(mark),2);
  assert.equal(hook('PreToolUse',{toolCall:{name:'ask_question',id:'q'}}).decision,'allow');
  assert.ok(JSON.parse(fs.readFileSync(state)).pending.q);
  hook('PostToolUse',{toolCall:{id:'q'}});
  assert.deepEqual(JSON.parse(fs.readFileSync(state)).pending,{});
  const jobs=()=>fs.readdirSync(d).filter(x=>x.startsWith('job-')).map(x=>JSON.parse(fs.readFileSync(path.join(d,x))));
  hook('Stop');
  assert.equal(jobs().length,1);
  assert.match(jobs()[0].text,/工具请求: 2/);
  hook('PreInvocation');append('c');hook('Stop');
  assert.equal(jobs().length,1);
  const before=beginTurn(file);
  assert.equal(countRequests(before),0);
  fs.writeFileSync(file,'');
  assert.equal(countRequests(before),null);
  fs.unlinkSync(file);
  assert.equal(beginTurn(file),null);
  hook('PreInvocation');hook('Stop',{terminationReason:'ERROR'});
  assert.ok(jobs().some(x=>x.kind==='error'));
});

test('桌面助手复用、错误隔离和空闲回收',async t=>{
  const {createHelper}=await import('../plugins/desktop-control/scripts/helper-client.mjs');
  const h=createHelper(undefined,400);
  t.after(h.close);
  const start=performance.now();
  await h.invoke('metrics');
  const cold=performance.now()-start, pid=h.pid(), warm=[];
  for(let i=0;i<9;i++){
    const now=performance.now();
    await h.invoke('metrics');
    warm.push(performance.now()-now);
    assert.equal(h.pid(),pid);
  }
  t.diagnostic('metrics 毫秒 冷启动 '+cold.toFixed(1)+'，复用中位数 '+warm.sort((a,b)=>a-b)[4].toFixed(2));
  await assert.rejects(h.invoke('unknown'),/unknown op/);
  await h.invoke('metrics');
  assert.equal(h.pid(),pid);
  await sleep(600);
  assert.equal(h.pid(),undefined);
});
test('桌面助手超时不重放，后续请求重建并串行执行',async t=>{
  const {createHelper}=await import('../plugins/desktop-control/scripts/helper-client.mjs');
  let starts=0;
  const h=createHelper(()=>spawn(process.execPath,['-e',++starts===1?'setInterval(()=>{},5000)':
    "require('readline').createInterface({input:process.stdin}).on('line',s=>console.log(JSON.stringify({ok:true,result:JSON.parse(s).op})))"]));
  t.after(h.close);
  await assert.rejects(h.invoke('slow',{},100),/超时/);
  assert.equal(starts,1);
  assert.deepEqual(await Promise.all([h.invoke('甲'),h.invoke('乙')]),['甲','乙']);
  assert.equal(starts,2);
});

test('桌面控制映射短元素 ID 并归一化窗口 target',async()=>{
  const {saveObservation,mapElementId,normalizeTarget,normalizeWindowId}=await import('../plugins/desktop-control/scripts/mcp-server.mjs');
  const {rec,shortElements}=saveObservation({window:{windowId:920072,processId:1234,title:'Chrome'}},[
    {elementId:'42.3413158.4.49',controlType:'Button',name:'Allow'},
    {runtimeId:'42.999.1',controlType:'Edit',name:'Search'},
  ]);
  assert.equal(shortElements[0].id,'e1');
  assert.equal(shortElements[0].elementId,'e1');
  assert.equal(mapElementId(rec,'e1'),'42.3413158.4.49');
  assert.equal(mapElementId(rec,'e2'),'42.999.1');
  assert.equal(mapElementId(rec,'42.3413158.4.49'),'42.3413158.4.49');
  assert.equal(normalizeWindowId('920072'),920072);
  assert.equal(normalizeWindowId('0xE0A48'),920136);
  assert.equal(normalizeWindowId('invalid'),undefined);
  assert.deepEqual(normalizeTarget({windowId:'920072',pid:33176,title:'Gemini',processName:'chrome'}),{
    windowId:920072,
    windowTitle:'Gemini',
    processId:33176,
    processName:'chrome',
  });
});

test('win32-helper 识别字符串 windowId 且不误退回前台窗口',async t=>{
  const {createHelper}=await import('../plugins/desktop-control/scripts/helper-client.mjs');
  const h=createHelper(undefined,5000);
  t.after(h.close);
  await assert.rejects(h.invoke('snapshot',{target:{windowId:'999999999'}}),/WINDOW_NOT_FOUND|not found/);
});
