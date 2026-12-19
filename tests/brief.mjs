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
}finally{rmSync(dir,{recursive:true,force:true});}
console.log('PASS agy-brief');
