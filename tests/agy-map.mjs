import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';

const script=resolve(process.argv[2]);
const cwd=mkdtempSync(join(tmpdir(),'agy-map-'));
const options={cwd,encoding:'utf8',windowsHide:true};
const git=(...args)=>execFileSync('git',args,options);
const query=(...terms)=>execFileSync(process.execPath,[script,...terms],options);
try {
  assert.notEqual(spawnSync(process.execPath,[script],options).status,0);
  git('init','-q');
  const file=join(cwd,'中文 文件.txt');
  writeFileSync(file,'abc');
  writeFileSync(join(cwd,'.env.local'),'独有内容');
  git('add','-f','.');
  const index=readFileSync(join(cwd,'.git','index'));
  writeFileSync(file,'私人正文 -x a.b\n'+'a.b\n'.repeat(9));
  writeFileSync(join(cwd,'untracked.txt'),'a.b');
  const raw=query('a.b','-x','独有内容','a*b');
  assert.doesNotMatch(raw,/私人正文|\.env|独有内容|untracked/);
  const r=JSON.parse(raw);
  assert.equal(r.files,1);
  assert.equal(r.changed.count,1);
  assert.deepEqual(r.hits.map(x=>x.count),[10,1,0,0]);
  assert.equal(r.hits[0].items.length,6);
  assert.equal(r.hits[1].items[0],'中文 文件.txt:1');
  assert.deepEqual(JSON.parse(query()).hits,[]);
  assert.equal(JSON.parse(query('缺失')).hits[0].count,0);
  assert.notEqual(spawnSync(process.execPath,[script,'bad\nline'],options).status,0);
  assert.deepEqual(readFileSync(join(cwd,'.git','index')),index);
  console.log('PASS agy-map');
} finally { rmSync(cwd,{recursive:true,force:true}); }
