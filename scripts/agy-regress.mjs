// 仅限本仓库。路径只参与匹配，执行命令来自固定清单。
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
const groups=[
  ['course-check',['--test','tests/course-check.mjs','tests/p1-acceptance.mjs','tests/p1-contracts.mjs']],
  ['agy-map',['tests/agy-map.mjs','scripts/agy-map.mjs']],
  ['agy-brief',['tests/brief.mjs','scripts/agy-brief.mjs']],
  ['autonomous-verify',['--test','tests/autonomous-verify.mjs','tests/quality-gate.mjs']],
];
const routes=new Map([
  ['scripts/course-check.mjs',0],['scripts/diagnose.ps1',0],['tests/course-check.mjs',0],
  ['scripts/agy-map.mjs',1],['tests/agy-map.mjs',1],
  ['scripts/agy-brief.mjs',2],['tests/brief.mjs',2],
  ['skills/autonomous-verify-loop/scripts/auto-verify.mjs',3],
  ['skills/autonomous-verify-loop/scripts/receipts.mjs',3],
  ['plugins/quality-gate/scripts/hook.mjs',3],
  ['tests/autonomous-verify.mjs',3],
  ['tests/quality-gate.mjs',3],
]);
const full=['powershell.exe','pwsh.exe'].map(shell=>[shell,'-NoProfile','-ExecutionPolicy','Bypass','-File','tests/check.ps1']);
export function plan(files,release=false){
  const indexes=new Set(files.map(f=>routes.get(f)));
  if(release||!files.length||indexes.has(undefined))
    return {mode:'full',reason:release?'release':!files.length?'no_delta':'shared_or_unknown',commands:full};
  const commands=[...indexes].sort().map(i=>['node',...groups[i][1]]);
  if(!indexes.has(0)&&(indexes.has(1)||indexes.has(2)))commands.push(['node','--test','tests/p1-acceptance.mjs','tests/p1-contracts.mjs']);
  return {mode:'focused',commands};
}
function changes(){
  const files=new Set();
  for(const args of [['diff','--no-renames','--name-only','-z','HEAD','--'],['ls-files','--others','--exclude-standard','-z']]){
    const result=spawnSync('git',args,{cwd:root,windowsHide:true,encoding:'utf8'});
    if(result.status!==0)return [];
    for(const f of result.stdout.split('\0'))if(f)files.add(f);
  }
  return [...files];
}
export function execute(selected,run=spawnSync){
  let exit=0;
  for(const [command,...args] of selected.commands){
    const r=run(command==='node'?process.execPath:command,args,{cwd:root,windowsHide:true,stdio:'inherit'});
    if(r.status!==0&&!exit)exit=r.status??1;
  }
  return exit;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const args=process.argv.slice(2);
  if(args.some(a=>!['--run','--release'].includes(a)))process.exitCode=2;
  else{
    const selected=plan(changes(),args.includes('--release'));
    console.log(JSON.stringify(selected));
    if(args.includes('--run'))process.exitCode=execute(selected);
  }
}
