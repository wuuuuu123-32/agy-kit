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
