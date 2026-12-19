import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const script=path.resolve(process.argv[2]||'scripts/agy-resume.mjs');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'resume-'));
const env={...process.env,AGY_RESUME_HOME:path.join(tmp,'state'),AGY_JOBS_DIR:tmp};
const run=(cmd,args,input)=>execFileSync(cmd,args,{input:JSON.stringify(input),env,windowsHide:true,encoding:'utf8',stdio:'pipe'});
const git=(...args)=>run('git',args);
const cli=(action,input,id='one',key='build')=>JSON.parse(run(process.execPath,[script,action,id,key],input));
const cwd=process.cwd();
try{
  for(const name of ['b','a']){
    process.chdir(fs.mkdirSync(path.join(tmp,name),{recursive:true}));
    git('init','-b','main');
    for(const f of ['a','b','c'])fs.writeFileSync(f,'通过\n'.repeat(500));
    git('add','.');
    git('-c','user.name=fixture','-c','user.email=fixture.invalid','-c','commit.gpgsign=false','commit','-m','fixture');
  }
  const job='gl_20261220_040000_abcdef';
  fs.writeFileSync(path.join(tmp,job+'.json'),JSON.stringify({job_id:job,status:'queued'}));
  const x={goal:'验收',constraints:'只读',verified:['a','b','c'].map(source=>({source,result:'通过'})),pending:'复查',next:'核对',jobs:[job]};
  cli('save',x);
  cli('remember',x.verified[0]);
  cli('remember',{source:'a',result:'修正'});
  assert.equal(cli('facts')[0].result,'修正');
  assert.throws(()=>cli('save',{...x,verified:[{source:'../b/a',result:'越界'}]}));
  assert.throws(()=>cli('resume',null,'two'));
  git('worktree','add','--detach','../wt');
  for(const dir of ['wt','b']){
    process.chdir(path.join(tmp,dir));
    assert.deepEqual(cli('list'),[]);
  }
  process.chdir(path.join(tmp,'a'));
  git('switch','-c','other');
  assert.deepEqual(cli('list'),[]);
  git('switch','main');
  const data=cli('resume');
  assert.equal(data.jobs[0].recorded,'queued');
  assert.deepEqual(data.verified.map(x=>x.state),['valid','valid','valid']);
  if(process.argv.includes('--bench'))console.log(JSON.stringify([['a','b','c'].map(f=>fs.readFileSync(f,'utf8')).join(''),JSON.stringify(data)]));
  fs.writeFileSync('a','新');
  fs.unlinkSync('b');
  assert.deepEqual(cli('resume').verified.map(x=>x.state),['changed','missing','valid']);
  assert.equal(cli('facts')[0].state,'changed');
  cli('forget');cli('clear');
  assert.deepEqual(cli('facts'),[]);
  assert.deepEqual(cli('list'),[]);
}finally{process.chdir(cwd);fs.rmSync(tmp,{recursive:true,force:true});}
