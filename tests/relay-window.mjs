import {spawnSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {latestRequest} from '../gemlatch-web/relay-cost.mjs';
import {readFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {checkMarkdownIntegrity} from '../gemlatch-web/extract-core.mjs';
import {waitOnHold,holdReason} from '../gemlatch-web/relay-host.mjs';
import {decide} from '../gemlatch-web/relay-policy.mjs';
import {journal} from '../gemlatch-web/relay-journal.mjs';
import {submitAndWait,createDryRunAdapter} from '../gemlatch-web/relay-oneshot.mjs';
import {readTrustedPreferences} from '../gemlatch-web/relay-ui.mjs';

test('只允许首次准备展示窗口，观察和续跑不能调用显示或激活',()=>{
  const read=name=>readFileSync(new URL('../gemlatch-web/'+name,import.meta.url),'utf8');
  const ps=read('relay-win-uia.ps1');
  const calls=ps.split(/if \(\$Action -eq '/);
  for(const name of ['probe','deliver_continue','deliver_trigger']){
    const part=calls.find(x=>x.startsWith(name+"'"));
    assert.ok(part);
    assert.doesNotMatch(part,/ShowWindow|SetForegroundWindow|AllowRestore/);
  }
  assert.equal((ps.match(/::ShowWindow\(/g)||[]).length,2);
  assert.match(ps,/inputTick -ne \$InputTick/);
  assert.match(ps,/ExpectedInstance -ne \$win.appInstance/);
  assert.doesNotMatch(read('relay-window-watch.ps1'),/ShowWindow|SetForegroundWindow|GetWindowText/);
  assert.doesNotMatch(read('relay-host.mjs'),/allowRestore/);
  assert.doesNotMatch(read('relay-win-ui.mjs'),/spawnSync/);
});

test('中文数字间距宽容仅限桌面，不能拼接数字、英文单词或跨行',()=>{
  const pass=(text,key,relaxCjkSpacing=true)=>checkMarkdownIntegrity(text,{requiredSections:[key],relaxCjkSpacing}).ok;
  assert.ok(pass('## 五、考前 1 小时与进考场清单','考前1小时'));
  assert.ok(!pass('考前 1 小时','考前1小时',false));
  for(const [text,key] of [['考前1 2小时','考前12小时'],['考前\n1小时','考前1小时'],['1 kg','1kg'],['a b','ab'],['考前 1 分钟','考前1小时']])
    assert.ok(!pass(text,key));
  const s={valid:true,total:2,ok:0,failed:1,sentAt:1,marks:[{kind:'failed',reason:'missing_sections'},{kind:'missing'}]};
  assert.equal(decide(s,123),'watch');
  assert.equal(decide(s,340000),'check_stall');
  s.marks[1].kind='ok';
  assert.equal(decide(s,123),'needs_review');
  s.marks=[{kind:'lost'},{kind:'missing'}];
  assert.equal(decide(s,123),'needs_review');
});

test('生成中与最小化等待有上限，权限、漂移、未知状态及时返回',()=>{
  const s={state:'check_stall',managed:true,autoContinueStatus:'held',autoContinueAt:350000,lastActivity:1};
  for(const reason of ['generating','minimized']){
    assert.ok(waitOnHold({...s,holdReason:reason},355000));
    assert.ok(!waitOnHold({...s,holdReason:reason,autoContinueAt:615000},615000));
  }
  const ok={unlocked:true,sameAccount:true,sameWindow:true,sameConversation:true,draftEmpty:true,generating:true};
  assert.equal(holdReason({minimized:true}),'minimized');
  for(const x of [null,{...ok,pendingPermission:true},{...ok,sameConversation:false},{...ok,draftEmpty:false}]){
    assert.ok(!waitOnHold({...s,holdReason:holdReason(x)},355000));
  }
});

test('前台闪现、审计缺口和未观测可区分，不跨轮复用',()=>{
  const j=journal(':memory:','j1');
  try{
    assert.equal(j.windowSummary('other'),null);
    j.recordWindow('r','start',{minimized:true,foreground:false});
    j.recordWindow('r','prepare',{restoreRequested:true,minimizedAfter:false});
    j.recordWindow('r','foreground_event');
    j.recordWindow('r','return',{minimizedAfter:true});
    j.recordWindow('r','end',{foreground:false});
    assert.deepEqual(j.windowSummary('r'),{coverage:'ended',expandedFromMinimized:true,foreground:'observed',minimizedAfterReturn:true,initialForeground:false,restoreRequested:true});
    for(const kind of ['start','sample_gap','end'])j.recordWindow('x',kind);
    assert.equal(j.windowSummary('x').foreground,'unknown');
  }finally{j.close();}
});

test('一次直发成功与失败均先还原再结束审计，免打扰不启动',async t=>{
  const jobs=mkdtempSync(join(tmpdir(),'relay-window-'));
  t.after(()=>rmSync(jobs,{recursive:true,force:true}));
  for(const mode of ['ok','fail','quiet','unknown']){
    const calls=[];
    const host={plan:()=>({job:mode,ok:true,managed:true,trigger:'fixed'}),
      status:()=>({managed:true,state:'await_trigger'}),control:()=>calls.push('sent'),
      waitResult:()=>{calls.push('wait');return {ok:true};}};
    const ui={...createDryRunAdapter({pre:{draftEmpty:mode!=='fail'}}),
      startAudit:()=>{calls.push('start');return {target:true,stop:async()=>calls.push('end')};},
      returnWindow:async()=>calls.push('return'),
      deliverBoundTriggerOnce:async({job,binding})=>({confirmedJob:job,binding,newTurn:mode!=='unknown'})};
    await submitAndWait({ui,host,sc:{jobs,root:'test',key:'test',account:'a'},spec:{},liveUiAllowed:true,
      policy:()=>({automatic:true,quiet:mode==='quiet',noFocus:false,noPopup:false,stop:false})});
    assert.deepEqual(calls,mode==='quiet'?[]:mode==='ok'?['start','sent','return','wait','end']:['start','return','end']);
  }
});

test('未配路径时也读取本地免打扰偏好',t=>{
  const home=mkdtempSync(join(tmpdir(),'relay-pref-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const db=new DatabaseSync(join(home,'state.sqlite'));
  db.exec("CREATE TABLE preferences(pref_key,typed_value_json,expires_at,enabled);INSERT INTO preferences VALUES('ui.noPopup','true',NULL,1)");
  db.close();
  const prefs=readTrustedPreferences({env:{AGY_WORK_HOME:home},overrides:{autoAllowed:true}});
  assert.ok(prefs.noPopup&&!prefs.autoAllowed);
});

test('最近请求成本包含准备和收尾，排除上一次会话内容',async t=>{
  const home=mkdtempSync(join(tmpdir(),'relay-cost-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'sample.jsonl');
  writeFileSync(file,['PLANNER_RESPONSE','USER_INPUT','PLANNER_RESPONSE','GENERIC','PLANNER_RESPONSE']
    .map((type,i)=>JSON.stringify({type,step_index:i,input_tokens:i+1,cache_read_tokens:0,output_tokens:2})).join('\n'));
  const result=await latestRequest(file,1);
  assert.equal(result.from,1);
  assert.equal(result.to,4);
  assert.equal(result.total.input,8);
  assert.equal(result.total.rounds,2);
  assert.equal(result.desktopUsage,null);
});

test('模拟 Win32 检查实际 PowerShell 分支，仅原窗口且无人接管才收回',{skip:process.platform!=='win32'},t=>{
  const home=mkdtempSync(join(tmpdir(),'relay-win-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const text=readFileSync(new URL('../gemlatch-web/relay-win-uia.ps1',import.meta.url),'utf8');
  const section=(start,end)=>{
    const a=text.indexOf(start),b=text.indexOf(end,a+1);
    assert.ok(a>=0&&b>a);
    return text.slice(a,b);
  };
  // Extract the real branches with no Win32 import, process lookup or UI automation.
  const body=section('param(', 'Add-Type')+`
class RelayUiaNative {
  static [bool]$mini
  static [int]$mode
  static [IntPtr]GetForegroundWindow(){return [IntPtr]1234}
  static [bool]IsIconic([IntPtr]$h){return [RelayUiaNative]::mini}
  static [void]ShowWindow([IntPtr]$h,[int]$m){[RelayUiaNative]::mode=$m;[RelayUiaNative]::mini=($m -eq 7)}
}
[RelayUiaNative]::mini=$Action -ne 'return_minimized'
function Get-SystemFacts {return @{unlocked=$true;inputTick='400';foregroundHwnd=1234}}
function Get-GeminiWindows {return @{minimized=[RelayUiaNative]::mini;pid=900;windowId=88;handle=[IntPtr]88;appInstance='900:10'}}
function Get-WindowSnapshot {return @{minimized=[RelayUiaNative]::mini}}
`+section('function Emit-Json','function Get-Sha256Hex').replace('$json = $obj','$obj.mode=[RelayUiaNative]::mode\n    $json = $obj')+
    section('$sys = Get-SystemFacts\n$wins','    $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($win.handle)')+
    '    Emit-Json @{ok=$true}\n}\n';
  assert.doesNotMatch(body,/DllImport|Get-Process|Add-Type|AutomationElement/);
  const file=join(home,'mock.ps1');
  writeFileSync(file,'\ufeff'+body);
  const run=(action,tick='400',instance='900:10',fg='1234')=>{
    const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',file,
      '-Action',action,'-RootPath',home,'-WindowId','88','-ExpectedPid','900','-ExpectedInstance',instance,
      '-OriginalForeground',fg,'-InputTick',tick,'-AllowRestore'],{windowsHide:true,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run('probe').mode,0);
  const opened=run('prepare_empty');
  assert.equal(opened.mode,4);
  assert.equal(opened.restoreGuard.inputTick,'400');
  assert.equal(opened.audit.minimizedBefore,true);
  assert.equal(opened.audit.minimizedAfter,false);
  assert.equal(run('return_minimized').mode,7);
  assert.equal(run('return_minimized','401').mode,0);
  assert.equal(run('return_minimized','400','900:11').mode,0);
  assert.equal(run('return_minimized','400','900:10','5678').mode,0);
});
