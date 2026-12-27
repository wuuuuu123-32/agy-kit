import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const script=process.argv[2];
const {brief}=await import(pathToFileURL(script));
assert.equal(brief(''),'');
assert.equal(brief('\x1b[31m中文\x1b[0m\r\n'),'中文\n');
assert.throws(()=>brief('二\0进制'));
assert.throws(()=>brief('a',{range:'2:3'}));
assert.throws(()=>brief('a',{budget:1}));
const long='x'.repeat(50000)+'结尾';
assert.match(brief(long),/结尾/);
assert.throws(()=>brief(long,{range:'1:1'}));
const log='routine output\n'.repeat(1000)+'ERROR first\nmain.ts:128\n'+'失败 同一项\n'.repeat(300)+'not ok last\n'+
  'more routine data\n'.repeat(200)+'# fail 2\n';
for(const budget of [600,1800]){
  const s=brief(log,{budget});
  assert.ok(s.length<=budget);
  for(const term of ['已精简','1001│ERROR first','main.ts:128','not ok last','# fail 2'])assert.ok(s.includes(term),term);
}
const summary=(prefix,n=0)=>['tests 4','suites 0','pass '+(3-n),'fail '+n,'cancelled 0','skipped 1','todo 0','duration_ms 12.453'].map(x=>prefix+' '+x+'\n').join('');
const okRun='✔ 测试多个失败和错误状态 (1.3ms)\nok 2 - does not fail\n'.repeat(90);
const cleanRun=brief(okRun+summary('ℹ')+summary('#'),{budget:600});
assert.match(cleanRun,/诊断候选 0 行/);
assert.match(cleanRun,/Node 已识别 2 组，tests 8，pass 6，fail 0，cancelled 0，skipped 2/);
assert.ok(cleanRun.length<=600);
const failed=brief(okRun+'✖ first error\n'+summary('ℹ',1)+okRun+'not ok 5 - last issue\n'+summary('#',1));
assert.match(failed,/fail 2/);
assert.match(failed,/✖ first error/);
assert.match(failed,/not ok 5 - last issue/);
const incomplete=brief(okRun+summary('#').replace('pass 3','pass 14')+'# fail 3\n');
assert.doesNotMatch(incomplete,/Node 已识别/);
assert.match(incomplete,/# fail 3/);
assert.match(brief(okRun+'# cancelled 2\n'+summary('ℹ')),/# cancelled 2/);
assert.match(brief(okRun+'✔ unexpected error\n'),/unexpected error/);
const sample='✔ example (0.33ms)\n'.repeat(4)+summary('ℹ').replace('pass 3','pass 4').replace('skipped 1','skipped 0');
assert.match(brief(sample+sample,{compactPass:true}),/2 组 tests 8 pass 8 fail 0/);
for(const mixed of [sample+'warning\n',sample.replace('pass 4','pass 3'),sample.slice(2),sample+'✔ extra (1ms)\n',sample.replace('skipped 0','skipped 1')]){
  assert.equal(brief(mixed,{compactPass:true}),mixed);
}
assert.equal(brief(sample,{compactPass:true,range:'1:1'}),'✔ example (0.33ms)');
const dir=mkdtempSync(join(tmpdir(),'agy-brief-'));
try{
  const file=join(dir,'中文 测试.log');
  const run=(...args)=>spawnSync(process.execPath,[script,file,...args],{encoding:'utf8',windowsHide:true});
  const raw=Buffer.from('\uFEFF'+log,'utf16le');
  writeFileSync(file,raw);
  assert.equal(run('--exit','17').status,17);
  assert.equal(run('--lines','1001:1002').stdout,'ERROR first\nmain.ts:128');
  assert.equal(run('--lines','4:2').status,2);
  assert.deepEqual(readFileSync(file),raw);
  writeFileSync(file,Buffer.from([0xff,0x80]));
  assert.equal(run().status,2);
  // Binary / NUL file CLI summary: size, type, read method (API brief() still rejects NUL above)
  const binFile=join(dir,'样本.png');
  writeFileSync(binFile,Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x01,0x02,0x03]));
  const binRes=spawnSync(process.execPath,[script,binFile],{encoding:'utf8',windowsHide:true});
  assert.equal(binRes.status,0);
  assert.match(binRes.stdout,/size=12B/);
  assert.match(binRes.stdout,/type=png/);
  // Three independent failures + failure line index + ultra-long single line hint
  const multi='ok\n'.repeat(200)+'ERROR alpha\n'+'ok\n'.repeat(200)+'ERROR beta\n'+'ok\n'.repeat(200)+'ERROR gamma\n'+'ok\n'.repeat(200);
  const mOut=brief(multi,{budget:1800});
  for(const t of ['201│ERROR alpha','402│ERROR beta','603│ERROR gamma','错行:201,402,603']) assert.ok(mOut.includes(t),t);
  assert.match(brief(long),/单行超长/);
}finally{rmSync(dir,{recursive:true,force:true});}
console.log('PASS agy-brief');
