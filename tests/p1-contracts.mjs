import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {prepareDesktopRelayJob} from '../gemlatch-web/desktop-relay.mjs';
import {continuity} from '../scripts/work/continuity.mjs';
import {execute,plan} from '../scripts/agy-regress.mjs';
import {evaluateCourseCheck,formatReceipt} from '../scripts/course-check.mjs';

function setup(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-contract-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const [workspace,jobsDir,desktopRoot]=['work','jobs','agy-desktop-temp'].map(s=>path.join(dir,s));
  for(const d of [workspace,jobsDir,desktopRoot])fs.mkdirSync(d);
  const file=path.join(workspace,'a.md');
  fs.writeFileSync(file,'one');
  const jobSource={jobsDir,accountHash:'c'.repeat(64)};
  const opts={jobSource,dbPath:path.join(dir,'db.sqlite'),env:{},configPath:path.join(dir,'none')};
  const run=(a,x={})=>continuity(a,{workspace,...x},opts);
  const seed={operationId:'seed',title:'test',goal:'next',step:'one',files:['a.md']};
  return {workspace,jobsDir,desktopRoot,run,seed,jobSource,file,opts,dir};
}

test('C02 三类差异均触发复核，旧权限不自动继承',t=>{
  const {run,seed}=setup(t);
  const original={format:'pdf',acceptance:'v1',permission:'local'};
  const {taskId}=run('checkpoint',{...seed,plan:original}).data;
  const params={taskId,expectedRevision:1,owner:'s',operationId:'edit'};
  assert.equal(run('pickup').data.state,'RECHECK');
  for(const field of Object.keys(original)){
    const plan={...original,[field]:'new'};
    const card=run('pickup',{plan,short:true}).data;
    assert.equal(card.state,'RECHECK');
    assert.deepEqual(card.changed,[field]);
    assert.equal(card.externalApproval,false);
    assert.equal(run('claim',{...params,plan}).code,'REVIEW_REQUIRED');
    assert.equal(run('checkpoint',{...params,plan}).code,'PLAN_REVIEW_REQUIRED');
  }
  assert.equal(run('pickup',{plan:{}}).code,'INVALID_PLAN');
  assert.equal(run('pickup',{plan:original}).data.state,'UNCHANGED');
  assert.equal(run('checkpoint',{...params,plan:{...original,format:'docx'},reviewedRevision:1}).ok,true);
  assert.equal(run('pickup',{plan:original}).data.state,'RECHECK');
});

test('C04 桌面原单仍在观察，卡片已完成，核对只读且账号隔离',t=>{
  const {workspace,jobsDir,desktopRoot,run,seed,jobSource,opts,dir}=setup(t);
  const old=prepareDesktopRelayJob({workdir:workspace,jobsDir,desktopRoot,accountHash:jobSource.accountHash,
    units:[{unit_id:'old',out_file:'old.md',prompt:'offline'}]});
  const jobId=old.job_id;
  const file=path.join(jobsDir,jobId+'.json');
  const meta=JSON.parse(fs.readFileSync(file));
  meta.status='observing';
  const raw=JSON.stringify(meta);
  fs.writeFileSync(file,raw);
  const {taskId}=run('checkpoint',{...seed,jobs:[{backend:'gemlatch',jobId,state:'completed'}]}).data;
  const before=fs.readdirSync(jobsDir);
  const input={taskId,observeJobs:true,short:true};
  const config=path.join(dir,'test-settings.json');
  fs.writeFileSync(config,JSON.stringify({keyFile:path.join(dir,'unused')}));
  const cli=spawnSync(process.execPath,['scripts/agy-work.mjs','task','pickup','--db',opts.dbPath,'--workspace',workspace,'--observeJobs','--short'],
    {encoding:'utf8',windowsHide:true,env:{...process.env,AGY_ACCOUNT_HASH:jobSource.accountHash,AGY_GEMLATCH_CONFIG:config}});
  assert.equal(cli.status,0);
  assert.equal(JSON.parse(cli.stdout).data.jobCheck.conflicts,1);
  assert.doesNotMatch(cli.stdout,/offline|trigger_text/);
  const result=run('pickup',input).data;
  assert.equal(result.state,'CHECK_JOB');
  assert.equal(result.jobRefs[0].live,'observing');
  assert.equal(result.jobCheck.conflicts,1);
  assert.equal(run('claim',{...input,owner:'new',operationId:'start',expectedRevision:1}).code,'REVIEW_REQUIRED');
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  assert.deepEqual(fs.readdirSync(jobsDir),before);
  for(const patch of [{account_hash:'d'.repeat(64)},{workdir_hash:'wrong'},{job_id:'wrong'},{status:'verified'}]){
    fs.writeFileSync(file,JSON.stringify({...meta,...patch}));
    assert.equal(run('pickup',input).data.jobRefs[0].live,'unknown');
  }
  fs.writeFileSync(file,'{');
  assert.equal(run('pickup',input).data.state,'CHECK_JOB');
});

test('E05 公共依赖、未知路径、发布及空差异均跑双端，保留首个失败',()=>{
  for(const files of [[],['plugins/mcp-frames.mjs'],['scripts/agy-map.mjs','install.ps1'],['other']]){
    const selected=plan(files);
    assert.equal(selected.mode,'full');
    const seen=[];
    assert.equal(execute(selected,(cmd,args)=>{seen.push(cmd);assert.equal(args.at(-1),'tests/check.ps1');return {status:seen.length===1?7:0};}),7);
    assert.deepEqual(seen,['powershell.exe','pwsh.exe']);
  }
  assert.equal(plan(['scripts/agy-map.mjs'],true).mode,'full');
  assert.equal(plan(['scripts/agy-map.mjs']).mode,'focused');
  assert.equal(plan(['scripts/work/git-context.mjs']).mode,'full');
  assert.deepEqual(plan(['scripts/agy-read.mjs','tests/v190-step4.mjs']).commands,
    [['node','--test','tests/v190-step4.mjs']]);
  assert.deepEqual(plan(['scripts/core/read-batch.mjs']).commands,plan(['scripts/agy-read.mjs']).commands);
  assert.deepEqual(plan(['scripts/work/control-center.mjs']).commands,
    [['node','--test','tests/evolution-and-control-center.mjs','tests/daily-cli.mjs']]);
  const mixed = plan(['scripts/agy-brief.mjs','scripts/agy-map.mjs','scripts/course-check.mjs']);
  assert.equal(mixed.commands.flat().filter(x=>x==='tests/p1-contracts.mjs').length,1);
});

for(const shell of ['powershell.exe','pwsh.exe'])test('E06 '+shell+' 模拟拒绝访问，私人路径与日志正文不回显',t=>{
  const {file}=setup(t);
  fs.writeFileSync(file,'ERROR 0x80070005 D:\\private folder\\user\\report.txt confidential\nfailed //host/private confidential');
  const code="function Get-WinEvent {throw [System.UnauthorizedAccessException]::new('confidential')}; & ./scripts/diagnose.ps1 -Redact -LogFile $env:TEST_LOG";
  const r=spawnSync(shell,['-NoProfile','-ExecutionPolicy','Bypass','-Command',code],
    {encoding:'utf8',windowsHide:true,env:{...process.env,TEST_LOG:file}});
  assert.equal(r.status,0);
  const data=JSON.parse(r.stdout.replace(/^\uFEFF/,''));
  assert.equal(data.eventStatus,'unknown');
  assert.equal(data.eventReason,'access_denied');
  assert.match(data.log[0],/0x80070005 <path>/);
  assert.doesNotMatch(r.stdout,/confidential|private|report.txt/);
});

test('重复清点按内容失效，保留异常状态和退出码',t=>{
  const {workspace}=setup(t);
  const dir=path.join(workspace,'_src');
  fs.mkdirSync(dir);
  const file=path.join(dir,'a.md');
  fs.writeFileSync(file,'one');
  const read=()=>evaluateCourseCheck(workspace);
  const a=read(),first=formatReceipt(a,{brief:true});
  const repeat=formatReceipt(read(),{since:first.stamp});
  assert.equal(repeat.unchanged,true);
  assert.equal(repeat.complete,null);
  assert.ok(JSON.stringify(repeat).length<JSON.stringify(formatReceipt(a)).length);
  fs.writeFileSync(file,'two');
  assert.notEqual(formatReceipt(read(),{since:first.stamp}).stamp,first.stamp);
  const baseline=path.join(workspace,'baseline.json');
  fs.writeFileSync(baseline,JSON.stringify(a._baselineSnapshot));
  fs.unlinkSync(file);
  const cli=(...args)=>spawnSync(process.execPath,['scripts/course-check.mjs','--root',workspace,'--baseline',baseline,...args],{encoding:'utf8',windowsHide:true});
  const b=cli('--brief');
  assert.equal(b.status,2);
  const c=cli('--since',JSON.parse(b.stdout).stamp);
  assert.equal(c.status,2);
  assert.equal(JSON.parse(c.stdout).unchanged,true);
  assert.ok(JSON.parse(c.stdout).issues>0);
  assert.equal(cli('--since','bad').status,1);
});

test('E04 读取过程文件继续写入，不能成为可复用的未变化回执',t=>{
  const {workspace}=setup(t);
  const target=path.join(workspace,'paper.pdf');
  fs.writeFileSync(target,'abc');
  const original=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    const data=original(file,...args);
    if(file===target)fs.appendFileSync(file,'x');
    return data;
  });
  const r=evaluateCourseCheck(workspace);
  assert.equal(r.ok,false);
  assert.equal(r.counts.unstable,1);
  const b=formatReceipt(r,{brief:true});
  assert.equal(formatReceipt(r,{since:b.stamp}).unchanged,undefined);
});

import {compare} from '../scripts/bench/agy-pairs.mjs';
test('配对统计分列缓存与用量，拒绝重复编号、缺失覆盖、版本不符和零交付',()=>{
  const arm=(input,units)=>({model:'m',level:'high',snapshot:'s',rubric:'v1',project:'p',rework:0,violations:0,
    report:{ok:true,incomplete:false,units,coverage:{expected:1,included:1,nested:0,partial:false,openTail:false},
      total:{input,output:200,cache:0,n:4,missing:0}}});
  const pairs=[120,160,220].map((x,i)=>({id:'p'+i,a:arm(100,1),b:arm(x,2)}));
  const r=compare(pairs);
  assert.equal(r.status,'compare');
  assert.deepEqual(r.perAcceptedUnit.input,{n:3,down:2,medianPct:20,worstPct:-10});
  assert.equal(r.perAcceptedUnit.cache.medianPct,null);
  assert.equal(r.quotaSaved,null);
  assert.throws(()=>compare([pairs[0],pairs[0]]));
  pairs[0].b.report.coverage.openTail=true;
  pairs[1].a.rubric='new';
  assert.equal(compare(pairs).status,'insufficient');
  pairs[2].b.report.units=0;
  const bad=compare(pairs);
  assert.equal(bad.status,'review');
  assert.deepEqual(bad.skipped,{incomplete:1,mismatch:1,zeroDelivery:1});
  assert.equal(bad.zeroDeliveryCost.input,220);
  assert.equal(bad.matched,0);
});

test('M3 三态裁决 --criteria 与规则模板字节预算守卫', () => {
  const arm = (input, units, extra = {}) => ({
    model: 'helium', level: 'high', snapshot: 's1', rubric: 'v1', project: 'p1',
    rework: 0, violations: 0, durationMs: 1000, ...extra,
    report: {
      ok: true, incomplete: false, units,
      coverage: { expected: 1, included: 1, nested: 0, partial: false, openTail: false },
      total: { input, output: 100, cache: 50, n: 4, missing: 0 },
    },
  });
  const crit = { claim: 'H3 输入量下降>=10%', minPairs: 3, thresholds: { input: 10 } };
  const h2 = { claim:'H2 每对少一轮', thresholds:{modelTurns:{minSavedEach:1}} };
  const turns = [3,2,1].map((modelTurns,i)=>({
    id:'t'+i, a:arm(100,1,{modelTurns:4,qcMismatch:0}), b:arm(90,1,{modelTurns,qcMismatch:0}),
  }));
  const result = compare(turns,h2);
  assert.equal(result.verdict,'VERIFIED');
  assert.equal(result.medianPct,null);
  assert.equal(result.quotaSaved,null);
  assert.deepEqual(result.criteriaResults,[{metric:'modelTurns',minSavedEach:1,n:3,medianSaved:2,worstSaved:1,met:true}]);
  const altered = patch => turns.map((p,i)=>i?p:{...p,b:{...p.b,...patch}});
  assert.equal(compare(altered({modelTurns:4}),h2).verdict,'NOT VERIFIED');
  assert.equal(compare(altered({modelTurns:5}),h2).verdict,'NOT VERIFIED');
  assert.equal(compare(altered({violations:1}),h2).verdict,'NOT VERIFIED');
  for(const modelTurns of [undefined,null,0,-1,1.5,'2']){
    assert.equal(compare(altered({modelTurns,toolCalls:1,processStarts:1}),h2).verdict,'INCONCLUSIVE');
  }
  assert.equal(compare(altered({qcMismatch:undefined}),h2).verdictReason,'qc_missing');
  assert.equal(compare(altered({qcMismatch:1}),h2).verdictReason,'qc_mismatch');
  assert.equal(compare(turns.slice(1),h2).verdict,'INCONCLUSIVE');
  assert.equal(compare(turns,{...h2,thresholds:{...h2.thresholds,input:15}}).verdict,'NOT VERIFIED');
  for (const spec of [1,{minMedianPct:1},{minSavedEach:0},{minSavedEach:1.5}]) {
    assert.throws(()=>compare(turns,{...h2,thresholds:{modelTurns:spec}}),/invalid_criteria/);
  }
  assert.throws(()=>compare(turns,{...h2,requireQcZero:false}),/invalid_criteria/);
  assert.throws(()=>compare(turns,{...h2,minPairs:1}),/invalid_criteria/);

  // 1) 恰好达成 -> VERIFIED
  const exact = [1, 2, 3].map((i) => ({ id: 'e' + i, a: arm(100, 1), b: arm(90, 1) }));
  const rExact = compare(exact, crit);
  assert.equal(rExact.verdict, 'VERIFIED');
  assert.equal(rExact.medianPct, 10);
  assert.equal(rExact.quotaSaved, null);

  // 2) 未达成 -> NOT VERIFIED
  const miss = [1, 2, 3].map((i) => ({ id: 'm' + i, a: arm(100, 1), b: arm(95, 1) }));
  const rMiss = compare(miss, crit);
  assert.equal(rMiss.verdict, 'NOT VERIFIED');
  assert.equal(rMiss.verdictReason, 'threshold_not_met');

  // 3) 样本不足 -> INCONCLUSIVE
  assert.equal(compare(exact.slice(0, 2), crit).verdict, 'INCONCLUSIVE');

  // 4) 返工增加 / 违规 / 零交付 -> NOT VERIFIED
  const rw = [1, 2, 3].map((i) => ({ id: 'r' + i, a: arm(100, 1), b: arm(80, 1, { rework: i === 1 ? 1 : 0 }) }));
  assert.equal(compare(rw, crit).verdict, 'NOT VERIFIED');
  const vio = [1, 2, 3].map((i) => ({ id: 'v' + i, a: arm(100, 1), b: arm(80, 1, { violations: i === 1 ? 1 : 0 }) }));
  assert.equal(compare(vio, crit).verdict, 'NOT VERIFIED');
  const zd = [1, 2, 3].map((i) => ({ id: 'z' + i, a: arm(100, 1), b: arm(80, i === 1 ? 0 : 1) }));
  assert.equal(compare(zd, crit).verdict, 'NOT VERIFIED');

  // 5) 快照不一致 / qcMismatch -> INCONCLUSIVE
  const mm = [1, 2, 3].map((i) => ({ id: 'x' + i, a: arm(100, 1), b: arm(80, 1, { snapshot: i === 1 ? 's2' : 's1' }) }));
  assert.equal(compare(mm, crit).verdict, 'INCONCLUSIVE');
  const qcm = [1, 2, 3].map((i) => ({ id: 'q' + i, a: arm(100, 1), b: arm(80, 1, { qcMismatch: i === 1 ? 1 : 0 }) }));
  assert.equal(compare(qcm, crit).verdict, 'INCONCLUSIVE');

  // 6) 过期判据 -> throw expired_criteria
  assert.throws(() => compare(exact, { ...crit, expiresAt: '2020-01-01T00:00:00Z' }), /expired_criteria/);

  // 6b) R2 四个亲测回归场景：
  const durCrit = { claim: 'H6 总耗时下降>=10%', minPairs: 3, thresholds: { durationMs: 10 } };
  // (i) 3 对合格但仅 1 对有耗时 -> INCONCLUSIVE
  const partialDur = [
    { id: 'd1', a: arm(100, 1, { durationMs: 100, qcMismatch: 0 }), b: arm(90, 1, { durationMs: 80, qcMismatch: 0 }) },
    { id: 'd2', a: arm(100, 1, { durationMs: undefined, qcMismatch: 0 }), b: arm(90, 1, { durationMs: undefined, qcMismatch: 0 }) },
    { id: 'd3', a: arm(100, 1, { durationMs: undefined, qcMismatch: 0 }), b: arm(90, 1, { durationMs: undefined, qcMismatch: 0 }) },
  ];
  assert.equal(compare(partialDur, durCrit).verdict, 'INCONCLUSIVE');
  // (ii) 3 对耗时全部缺少 qcMismatch -> INCONCLUSIVE
  const missingQc = [1, 2, 3].map((i) => ({ id: 'mq' + i, a: arm(100, 1, { durationMs: 100 }), b: arm(90, 1, { durationMs: 80 }) }));
  assert.equal(compare(missingQc, durCrit).verdict, 'INCONCLUSIVE');
  assert.equal(compare(missingQc, durCrit).verdictReason, 'qc_missing');
  // (iii) A 耗时 100，B 耗时 120 且单位翻倍：总耗时 H6 NOT VERIFIED，单位耗时 unitDurationMs VERIFIED
  const doubleUnits = [1, 2, 3].map((i) => ({
    id: 'du' + i,
    a: arm(100, 1, { durationMs: 100, qcMismatch: 0 }),
    b: arm(100, 2, { durationMs: 120, qcMismatch: 0 }),
  }));
  assert.equal(compare(doubleUnits, durCrit).verdict, 'NOT VERIFIED');
  const unitDurCrit = { claim: '单位耗时下降>=10%', minPairs: 3, thresholds: { unitDurationMs: 10 } };
  assert.equal(compare(doubleUnits, unitDurCrit).verdict, 'VERIFIED');
  // (iv) 原始精度 9.96% 低于 10%，不得被四舍五入误判为 VERIFIED
  const roundingEdge = [1, 2, 3].map((i) => ({ id: 're' + i, a: arm(10000, 1), b: arm(9004, 1) }));
  const rEdge = compare(roundingEdge, crit);
  assert.equal(rEdge.verdict, 'NOT VERIFIED');
  assert.equal(rEdge.verdictReason, 'threshold_not_met');

  // 7) 规则模板字节预算 (< 9,000 B，远低于 15,000 B 硬上限)
  const tplBytes = fs.statSync(path.resolve('rules/GEMINI.example.md')).size;
  assert.ok(tplBytes < 9000, `GEMINI.example.md 超出 9000B 建议预算: ${tplBytes}`);

  // 8) CLI --criteria 端到端
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pairs-'));
  try {
    const pFile = path.join(tmpDir, 'pairs.json');
    const cFile = path.join(tmpDir, 'crit.json');
    fs.writeFileSync(pFile, JSON.stringify(exact));
    fs.writeFileSync(cFile, JSON.stringify(crit));
    const okRun = spawnSync(process.execPath, ['scripts/bench/agy-pairs.mjs', pFile, '--criteria', cFile], { encoding: 'utf8', windowsHide: true });
    assert.equal(okRun.status, 0);
    assert.equal(JSON.parse(okRun.stdout).verdict, 'VERIFIED');
    fs.writeFileSync(pFile, JSON.stringify(miss));
    const missRun = spawnSync(process.execPath, ['scripts/bench/agy-pairs.mjs', pFile, '--criteria', cFile], { encoding: 'utf8', windowsHide: true });
    assert.equal(missRun.status, 2);
    assert.equal(JSON.parse(missRun.stdout).verdict, 'NOT VERIFIED');
    fs.writeFileSync(cFile, JSON.stringify(h2));
    for(const [sample,expected] of [[turns,'VERIFIED'],[altered({modelTurns:4}),'NOT VERIFIED'],[exact,'INCONCLUSIVE']]){
      fs.writeFileSync(pFile, JSON.stringify(sample));
      const cli = spawnSync(process.execPath, ['scripts/bench/agy-pairs.mjs', pFile, '--criteria', cFile], { encoding:'utf8',windowsHide:true });
      assert.equal(cli.status,expected==='VERIFIED'?0:2);
      assert.equal(JSON.parse(cli.stdout).verdict,expected);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
