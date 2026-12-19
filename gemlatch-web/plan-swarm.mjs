// 仅生成只读清单，不打开网页，不发起委派。
import { readFileSync, writeFileSync } from 'node:fs';
import { modelPlan } from './model-policy.mjs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export function plan(tasks, parallel=1) {
  if (![1,2].includes(parallel)) throw Error('首轮只支持串行或双路');
  if (!Array.isArray(tasks) || !tasks.length || tasks.length>8) throw Error('需要 1 至 8 个任务');
  const ids = new Set();
  const allowedKeys = ['id','prompt','depends_on','exclusive_group','template','context_files'];
  const rows = tasks.map(item=>{
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(k=>!allowedKeys.includes(k)))
      throw Error('存在不支持的字段');
    const {id,prompt,depends_on=[],exclusive_group,template='review',context_files}=item;
    const valid=x=>typeof x==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(x);
    if (!valid(id) || ids.has(id)) throw Error('编号无效或重复');
    if (typeof prompt!=='string' || !prompt.trim()) throw Error('任务正文不能为空');
    if (!Array.isArray(depends_on) || new Set(depends_on).size!==depends_on.length ||
        !depends_on.every(dep=>ids.has(dep))) throw Error('只能依赖已列出的任务且不能重复');
    if (exclusive_group!==undefined && !valid(exclusive_group)) throw Error('互斥组无效');
    if (!['review','recon'].includes(template)) throw Error('只读模板仅支持 review 或 recon');
    let cleanContextFiles;
    if (context_files !== undefined) {
      if (!Array.isArray(context_files) || context_files.length > 16) throw Error('context_files 必须为不超过 16 项的数组');
      const seenFiles = new Set();
      cleanContextFiles = context_files.map(cf => {
        if (typeof cf !== 'string' || !cf.trim() || /[\x00-\x1f]/.test(cf)) throw Error('context_files 存在非法路径');
        if (cf.startsWith('/') || cf.startsWith('\\') || /^[a-zA-Z]:/.test(cf) || /(^|[\\/])\.\.([\\/]|$)/.test(cf)) {
          throw Error('context_files 仅支持工作区内安全相对路径');
        }
        if (seenFiles.has(cf)) throw Error('context_files 不能重复');
        seenFiles.add(cf);
        return cf;
      });
    }
    ids.add(id);
    const row = {id,prompt,depends_on,exclusive_group,access:'read_only',template,mode:'new'};
    if (cleanContextFiles !== undefined) row.context_files = cleanContextFiles;
    return row;
  });
  const selection=modelPlan({tasks:rows.map(t=>({prompt:t.prompt,context_files:t.context_files,depends_on:t.depends_on}))},'web');
  return {defaults:{web_model:selection.model},batch_id:'agy_'+randomUUID().replaceAll('-',''),stop_on_error:true,
    max_parallel:Math.min(parallel,rows.length),tasks:rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [input,out,n,...extra]=process.argv.slice(2);
  if (!input || !out || extra.length) throw Error('用法：node plan-swarm.mjs 输入.json 清单.json [1|2]');
  const manifest=plan(JSON.parse(readFileSync(input,'utf8').replace(/^\uFEFF/,'')),Number(n??1));
  writeFileSync(out,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({batch_id:manifest.batch_id,count:manifest.tasks.length,max_parallel:manifest.max_parallel,submitted:false}));
}
