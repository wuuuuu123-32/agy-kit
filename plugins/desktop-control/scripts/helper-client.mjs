import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const helper = fileURLToPath(new URL('./win32-helper.ps1', import.meta.url));
function launch() {
  return spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper],
    {windowsHide:true,stdio:['pipe','pipe','pipe']});
}

// 串行执行。超时后只结束本插件启动的助手，不能重放点击、输入或启动任务。
export function createHelper(start = launch, idleMs = 90000) {
  let worker, idle, pending;
  let tail = Promise.resolve();
  function close(child = worker, err = Error('助手已关闭')) {
    if (!child || child !== worker) return;
    clearTimeout(idle);
    worker = undefined;
    child.kill();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      pending = undefined;
    }
  }
  function open() {
    const child = worker = start();
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', s => { errors = (errors + s).slice(-400); });
    const fail = err => close(child, err);
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', code => fail(Error('助手退出 '+code+' '+errors)));
    const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
    lines.on('error',fail);
    lines.on('line', line => {
      if (child !== worker || !pending) return;
      let response;
      try { response = JSON.parse(line.replace(/^\uFEFF/,'')); }
      catch { return fail(Error('助手返回无效 JSON')); }
      const job = pending;
      pending = undefined;
      clearTimeout(job.timer);
      if (response?.ok === true) job.resolve(response.result);
      else job.reject(Error('['+(response?.error?.code || 'HELPER_ERROR')+'] '+response?.error?.message));
      idle = setTimeout(() => close(child), idleMs);
    });
  }
  function invoke(op, args = {}, timeoutMs = 30000) {
    const run = () => new Promise((resolve,reject) => {
      const line = JSON.stringify({protocol:1,requestId:randomUUID(),op,args})+'\n';
      clearTimeout(idle);
      if (!worker) open();
      const child = worker;
      const timer = setTimeout(() => close(child,Error(op+' 超时')),timeoutMs);
      pending = {resolve,reject,timer};
      child.stdin.write(line);
    });
    const result = tail.then(run);
    tail = result.catch(()=>{});
    return result;
  }
  return {invoke, close:()=>close(), drain:()=>tail.then(()=>close()), pid:()=>worker?.pid};
}
