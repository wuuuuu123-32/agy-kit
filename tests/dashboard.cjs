const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {dashboard,html}=require(path.resolve(process.argv[2]||'scripts/bench/agy-dashboard.cjs'));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-'));
async function test(){
  const dir=path.join(tmp,'private-path','.system_generated','logs');
  fs.mkdirSync(dir,{recursive:true});
  const a={type:'PLANNER_RESPONSE',created_at:'2026-12-19T15:59:59Z',step_index:1,input_tokens:7,cache_read_tokens:0,
    output_tokens:3,model:'gemini-test',tool_calls:[{}],content:'private-text'};
  const b={...a,created_at:'2026-12-19T16:00:00Z',step_index:3,input_tokens:4,cache_read_tokens:5,output_tokens:null,model:'<private-path>'};
  const lines=[{...a,type:'USER_INPUT',step_index:0},a,a,{...b,type:'GENERIC',step_index:2,content:'三个字'},b];
  fs.writeFileSync(path.join(dir,'transcript_full.jsonl'),lines.map(r=>JSON.stringify(r)).join('\n')+'\n{');
  const d=await dashboard(tmp,'2026-12-19','2026-12-21');
  assert.deepEqual(d.total,{responses:2,complete:1,input_tokens:11,cache_read_tokens:5,output_tokens:3,known:[2,2,1],calls:2,matched:1,toolChars:3,estimatedToolTokens:1});
  assert.equal(d.date['2026-12-20'].output_tokens,null);
  assert.equal(d.model['gemini-test'].cache_read_tokens,0);
  assert.equal(Object.keys(d.task).length,1);
  assert.equal(d.qc.duplicates,1);assert.equal(d.qc.malformed,1);
  assert.equal(d.quota,null);
  assert.doesNotMatch(html(d)+JSON.stringify(d),/private/);
  await assert.rejects(dashboard(tmp,'2026-02-30','2026-03-10'));
}
test().finally(()=>fs.rmSync(tmp,{recursive:true,force:true}));
