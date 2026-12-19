import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {modelPlan, calibration} from '../gemlatch-web/model-policy.mjs';
import {plan} from '../gemlatch-web/plan-swarm.mjs';
import {runDelegate} from '../gemlatch-web/gemlatch-cli.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

if(process.argv[2]){
  // 运行真实准备脚本，仅替换 CDP 传输、页面控件和等待。
  const mode=process.argv[2];
  let current=mode==='keep'?'Helium':'Neon';
  let high=mode!=='switch', clicks=0;
  const item=name=>({innerText:name,offsetParent:{},getClientRects:()=>[{}],
    getAttribute:k=>k==='aria-checked'?String(name===current || (name==='High'&&high)):null,
    click(){clicks++;if(name==='High')high=true;else if(['Neon','Helium'].includes(name))current=name;}});
  globalThis.document={body:{click(){}},dispatchEvent(){},documentElement:{lang:'en'},
    querySelectorAll(selector){
      if(selector==='button')return [item(current+(high?'High':''))];
      return ['Neon','Helium','Thinking level',...(mode==='missing'?[]:['High'])].map(item);
    }};
  globalThis.KeyboardEvent=class {};
  globalThis.location={href:'https://gemini.google.com/app?hl=en'};
  globalThis.fetch=async url=>{
    assert.ok(url.includes(':9531/'));
    return {ok:true,json:async()=>[{id:'1',type:'page',url:location.href,webSocketDebuggerUrl:'mock'}]};
  };
  globalThis.WebSocket=class extends EventTarget{
    constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('open')))}
    close(){}
    send(s){
      const {id,method,params}=JSON.parse(s);
      assert.equal(method,'Runtime.evaluate');
      const value=(0,eval)(params.expression);
      this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id,result:{result:{value}}})}));
    }
  };
  const original=setTimeout;
  globalThis.setTimeout=(f,ms,...a)=>original(f,ms<=1000?1:ms,...a);
  process.argv=['node','prepare-web.mjs','9531','--inputs','1','--min-chars','1000','--model',mode==='keep'?'KeepLight':'Helium'];
  if(mode==='missing') high=false;
  process.on('exit',()=>{if(mode==='keep') assert.equal(clicks,0)});
  await import('../gemlatch-web/prepare-web.mjs');
} else {
  delete process.env.AGY_WEB_HELIUM_NET_MS;
  for(const group of ['TEXT','FILE','BATCH']) delete process.env['AGY_WEB_HELIUM_NET_MS_'+group];
  const p=o=>modelPlan(o,'web');
  const easy={prompt:'提取姓名和日期',contextFiles:['a.txt']};
  assert.equal(p(easy).model,'Helium');
  for(const prompt of ['翻译并分析风险','代码审查','整理并推导公式','不明确','摘要'+'a'.repeat(2000)])
    assert.equal(p({prompt}).model,'Neon');
  assert.equal(p({...easy,outputType:'xlsx'}).model,'Neon');
  assert.equal(p({...easy,contextFiles:['a','b']}).model,'Neon');
  assert.equal(p({prompt:'润色'}).sticky,true);
  assert.equal(p({model:'氦'}).model,'Helium');
  assert.equal(p({tasks:[easy,easy]}).model,'Helium');
  assert.equal(p({tasks:[easy,{prompt:'安全审计'}]}).model,'Neon');
  assert.equal(plan([{id:'a',prompt:'翻译短句'},{id:'b',prompt:'提取标题'}],2).defaults.web_model,'Helium');
  assert.equal(plan([{id:'a',prompt:'翻译短句'},{id:'b',prompt:'设计方案'}],2).defaults.web_model,'Neon');
  const sample=Array.from({length:10},()=>({neon:3000,helium:2300,quality_ok:true}));
  assert.equal(calibration(sample),700);
  sample[3].quality_ok=false;
  assert.equal(calibration(sample),0);
  process.env.AGY_WEB_HELIUM_NET_MS='500';
  assert.equal(p(easy).model,'Neon');
  assert.equal(p({...easy,model:'Helium'}).model,'Helium');
  delete process.env.AGY_WEB_HELIUM_NET_MS;
  const costs={run_ms:1800,switch_ms:200,cache_ms:300,review_ms:100,retry_ms:200};
  const pairs=Array.from({length:10},()=>({neon:3000,helium:costs,quality_ok:true}));
  assert.equal(calibration(pairs),400);
  assert.throws(()=>calibration(pairs.slice(1)));
  assert.throws(()=>calibration([{neon:3000,helium:{...costs,retry_ms:-1}},...pairs]));
  process.env.AGY_WEB_HELIUM_NET_MS_FILE=String(calibration(pairs));
  assert.equal(p(easy).model,'Neon');
  assert.equal(p({prompt:'翻译'+'x'.repeat(150)}).model,'Helium');
  assert.equal(p({tasks:[easy,easy]}).model,'Helium');
  process.env.AGY_WEB_HELIUM_NET_MS_BATCH='0';
  assert.equal(p({tasks:[easy,easy]}).model,'Neon');
  process.env.AGY_WEB_HELIUM_NET_MS_FILE='999';
  process.env.AGY_WEB_HELIUM_NET_MS='0';
  assert.equal(p(easy).model,'Neon');
  assert.equal(p({...easy,model:'Helium'}).model,'Helium');
  delete process.env.AGY_WEB_HELIUM_NET_MS;
  delete process.env.AGY_WEB_HELIUM_NET_MS_BATCH;
  delete process.env.AGY_WEB_HELIUM_NET_MS_FILE;
  const workdir=mkdtempSync(join(tmpdir(),'agy-routing-'));
  try {
    const r=runDelegate({...easy,dryRun:true,workdir,jobsDir:join(workdir,'jobs')});
    assert.match(r.command_preview,/-WebModel 'Helium'/);
    assert.equal(r.job.thinking,'High');
  } finally {rmSync(workdir,{recursive:true,force:true})}
  for(const mode of ['keep','switch','missing']){
    const r=spawnSync(process.execPath,[import.meta.filename,mode],{encoding:'utf8',timeout:5000});
    assert.equal(r.status,mode==='missing'?3:0,r.stdout+r.stderr);
    const obj=JSON.parse(r.stdout);
    if(mode!=='missing')assert.ok(obj.model==='Helium'&&obj.high_confirmed);
  }
  const examples=[easy,{prompt:'提取'+'x'.repeat(1750)},{prompt:'审计'},{tasks:[easy,easy]}, {prompt:'摘要'}];
  const samples=[];
  for(let i=0;i<200;i++){
    const start=performance.now();
    for(let j=0;j<500;j++)p(examples[j%5]);
    samples.push((performance.now()-start)*1000/500);
  }
  samples.sort((a,b)=>a-b);
  console.log('PASS model policy 100000 decisions, microseconds/decision per block', {median:samples[100],p95:samples[189]});
}
