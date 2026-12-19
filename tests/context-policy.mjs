import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,mkdtempSync,rmSync,readdirSync,statSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const dir=mkdtempSync(join(tmpdir(),'agy-context-'));
const transcriptPath=join(dir,'fixture');
const input=JSON.stringify({hookEventName:'PreInvocation',invocationNum:0,transcriptPath,artifactDirectoryPath:dir});
function add(total,cache,age=0) {
  appendFileSync(transcriptPath,JSON.stringify({type:'PLANNER_RESPONSE',created_at:new Date(Date.now()-age).toISOString(),
    input_tokens:total-(cache||0),cache_read_tokens:cache,content:'私有正文'})+'\n');
}
function check(){
  const out=JSON.parse(execFileSync(process.execPath,[process.argv[2]],{input,windowsHide:true}));
  return out.injectSteps?.[0].systemMessage.metadata.user_markdown || '';
}
try {
  add(115000,110000);
  add(125000,120000);
  assert.match(check(),/保留上下文/);
  const scratch=join(dir,'scratch');
  const state=join(scratch,readdirSync(scratch)[0]);
  const before=statSync(state).mtimeMs;
  assert.equal(check(),'');
  assert.equal(statSync(state).mtimeMs,before);
  add(170000,160000);
  assert.match(check(),/增长较快/);
  add(50000,0);
  add(123000,undefined);
  assert.match(check(),/样本不足/);
  add(225000,220000,900000);
  assert.match(check(),/静默较久/);
  assert.equal(check(),'');
  for(let i=0;i<8;i++)add(226000,220000);
  assert.match(check(),/交接/);
  const raw=readFileSync(state,'utf8');
  assert.equal(JSON.parse(raw).recent.length,4);
  assert.doesNotMatch(raw,/私有正文/);
  console.log('PASS context policy');
} finally {rmSync(dir,{recursive:true,force:true});}
