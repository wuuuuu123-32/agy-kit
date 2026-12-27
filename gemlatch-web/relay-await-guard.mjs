// 外层只看护本次只读观察者。宿主、已投递作业和窗口都不归它控制。
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const self=fileURLToPath(import.meta.url);
const jobId=/^dr_\d{8}_\d{6}_[0-9a-f]{6}$/;
const validMs=ms=>Number.isSafeInteger(ms)&&ms>=100&&ms<=14400000;
const failure=(job,reason,extra={})=>({ok:false,job,reason,state:'observer_error',
  neverRedispatch:true,contentVerified:false,...extra});

// 同时看单调时间和墙钟，休眠恢复后不重新取得一整段等待预算。
export function supervise(child,job,{stopMs,cleanupMs,signal}){
  return new Promise(resolveResult=>{
    const start=performance.now(),wall=Date.now();
    let result,stopping,done=false,cleanup;
    const onAbort=()=>stop('wait_cancelled');
    function finish(value){
      if(done)return;
      done=true;
      clearInterval(tick);
      clearTimeout(cleanup);
      signal?.removeEventListener('abort',onAbort);
      resolveResult(value);
    }
    function stop(reason){
      if(done||stopping)return;
      stopping=reason;
      clearInterval(tick);
      cleanup=setTimeout(()=>{
        child.unref();
        if(child.connected)child.disconnect();
        finish(failure(job,reason,{observerExit:'unknown'}));
      },cleanupMs);
      try{child.kill('SIGKILL');}catch{}
    }
    const tick=setInterval(()=>{
      if(Math.max(performance.now()-start,Date.now()-wall)>=stopMs)stop('observer_timeout');
    },Math.min(250,stopMs));
    child.once('message',x=>{
      if(!x||x.job!==job||typeof x.ok!=='boolean'||Buffer.byteLength(JSON.stringify(x))>32768)
        return stop('observer_invalid');
      result=x;
    });
    child.on('error',()=>{
      if(!child.pid)finish(failure(job,'observer_start_failed'));
      else stop('observer_error');
    });
    child.once('close',(code,sig)=>{
      if(stopping)return finish(failure(job,stopping,{observerExit:'confirmed'}));
      if(code!==0||sig||!result)return finish(failure(job,'observer_lost',{exitCode:code}));
      finish({...result,neverRedispatch:true});
    });
    if(signal?.aborted)onAbort();
    else signal?.addEventListener('abort',onAbort,{once:true});
  });
}

export async function guardedAwait(sc,job,ms=1740000,{signal}={}){
  if(!jobId.test(job)||!validMs(ms)||sc.inline)throw Error('invalid_wait');
  if(signal?.aborted)return failure(job,'wait_cancelled');
  const ctl=new AbortController(),cancel=()=>ctl.abort();
  process.once('SIGINT',cancel);
  process.once('SIGTERM',cancel);
  signal?.addEventListener('abort',cancel,{once:true});
  try{
    const child=fork(self,[],{execArgv:[],silent:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
    const waiting=supervise(child,job,{stopMs:ms+49500,cleanupMs:9500,signal:ctl.signal});
    const {jobs,root,work,account}=sc;
    child.send({jobs,root,work,account,job,ms});
    return await waiting;
  }finally{
    process.off('SIGINT',cancel);
    process.off('SIGTERM',cancel);
    signal?.removeEventListener('abort',cancel);
  }
}

if(process.send&&resolve(process.argv[1]||'')===self){
  // 父进程被收回时退出，禁止遗留另一个长期观察者。
  process.once('disconnect',()=>process.exit(1));
  process.once('message',async({jobs,root,work,account,job,ms})=>{
    let receipt;
    try{
      if(!jobId.test(job)||!validMs(ms))throw Error('invalid_wait');
      const {scope,waitResult}=await import('./relay-host.mjs');
      receipt=await waitResult(scope(jobs,root,work,account),job,ms);
    }catch(e){
      receipt=failure(job,/^[a-z_]{3,40}$/.test(e.message)?e.message:'observer_error');
    }
    process.send(receipt,err=>process.exit(err?1:0));
  });
}
