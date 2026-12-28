// 仅限本仓库。路径只参与匹配，执行命令来自固定清单。
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
// 每组将允许触发的文件与固定命令放在一起，调换顺序不会改变映射。
const contracts=['tests/p1-acceptance.mjs','tests/p1-contracts.mjs'];
const groups=[
  {
    files:['scripts/course-check.mjs','scripts/diagnose.ps1','tests/course-check.mjs'],
    args:['--test','tests/course-check.mjs',...contracts],
  },
  { files:['scripts/agy-map.mjs','tests/agy-map.mjs'], args:['tests/agy-map.mjs','scripts/agy-map.mjs'], contracts:true },
  { files:['scripts/agy-brief.mjs','tests/brief.mjs'], args:['tests/brief.mjs','scripts/agy-brief.mjs'], contracts:true },
  {
    files:['skills/autonomous-verify-loop/scripts/auto-verify.mjs','skills/autonomous-verify-loop/scripts/receipts.mjs',
      'plugins/quality-gate/scripts/hook.mjs','tests/autonomous-verify.mjs','tests/quality-gate.mjs'],
    args:['--test','tests/autonomous-verify.mjs','tests/quality-gate.mjs'],
  },
  { files:['scripts/agy-read.mjs','tests/v190-step4.mjs'], args:['--test','tests/v190-step4.mjs'] },
  {
    files:['scripts/work/control-center.mjs','tests/evolution-and-control-center.mjs'],
    args:['--test','tests/evolution-and-control-center.mjs','tests/daily-cli.mjs'],
  },
];
const routes=new Map(groups.flatMap(group=>group.files.map(file=>[file,group])));
const full=['powershell.exe','pwsh.exe'].map(shell=>[shell,'-NoProfile','-ExecutionPolicy','Bypass','-File','tests/check.ps1']);
export function plan(files,release=false){
  const selected=new Set(files.map(f=>routes.get(f)));
  if(release||!files.length||selected.has(undefined))
    return {mode:'full',reason:release?'release':!files.length?'no_delta':'shared_or_unknown',commands:full};
  const active=groups.filter(g=>selected.has(g));
  const commands=active.map(g=>['node',...g.args]);
  if(active.some(g=>g.contracts)&&!active.some(g=>g.args.includes(contracts[0]))) {
    commands.push(['node','--test',...contracts]);
  }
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
  const usage='agy-regress.mjs [--release] [--run]  默认仅输出计划，--run 执行，--release 强制双 Shell 全量回归。';
  if(args.includes('--help'))console.log(JSON.stringify({usage}));
  else if(args.some(a=>!['--run','--release'].includes(a))){
    console.error(usage);
    process.exitCode=2;
  }
  else{
    const selected=plan(changes(),args.includes('--release'));
    console.log(JSON.stringify(selected));
    if(args.includes('--run'))process.exitCode=execute(selected);
  }
}
