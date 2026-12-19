// 只在当前进程分类。不要读文件、调用模型或按任务启动进程。
const easy=/提取|摘录|抽取|翻译|转写|改写|润色|格式化|转成|转为|去重|排序|分类|清单|列出|摘要|概括|纠错|校对|归类|translate|extract|summari[sz]e|format\b/i;
const hard=/分析|综合|推理|推导|证明|计算|公式|审计|审查|评估|比较|对比|设计|方案|风险|排查|代码|编程|多步|复杂|诊断|医学|法律|财务|合同|研究|安全|脚本|架构|漏洞|核验|review|audit|compare|analy[sz]|reason|debug|code\b|design|proof|research/i;
export function decide({prompt='',model,contextFiles=[],minChars=0,outputType='md',tasks}={}) {
  const manual=String(model||'auto').trim().toLowerCase();
  const fixed={helium:'Helium','氦':'Helium',neon:'Neon',carbon:'Carbon'};
  if(manual!=='auto'){
    if(!Object.hasOwn(fixed,manual)) throw Error('模型仅支持 auto、Helium、氦、Neon、Carbon');
    return {model:fixed[manual],reason:'manual',sticky:false};
  }
  const heavy=()=>({model:'Neon',reason:'complex_or_unknown',sticky:false});
  if(tasks || typeof prompt!=='string' || prompt.length>1800 || contextFiles.length>1 ||
     outputType!=='md' || minChars>=2000 || hard.test(prompt) || !easy.test(prompt)) return heavy();
  // 极短指令不值得为它来回切换；稍长的机械任务可以按同类端到端数据校准。
  return {model:'Helium',reason:'routine',sticky:prompt.length<120 && contextFiles.length===0};
}

export function choose(plan,current,netMs) {
  // netMs 已包含切换/复核/重试；至少多出 500ms 才允许主动换档。
  if(plan.reason!=='routine' || current==='Helium') return plan.model;
  if(plan.sticky || (netMs!==undefined && (!Number.isFinite(netMs) || netMs<=500))) return 'Neon';
  return 'Helium';
}

export function calibration(pairs) {
  if(!Array.isArray(pairs) || pairs.length<10) throw Error('至少需要十对同类端到端对照');
  const gains=pairs.map(p=>{
    if(![p.neon,p.helium].every(n=>Number.isFinite(n)&&n>0)) throw Error('需要正数毫秒');
    return p.neon-p.helium;
  }).sort((a,b)=>a-b);
  // 质量下降直接停用，收益取较保守的下四分位。
  return pairs.every(p=>p.quality_ok===true)?Math.floor(gains[Math.floor(gains.length/4)]):0;
}

export function modelPlan(input,backend) {
  const plan=decide(input);
  if(plan.reason!=='manual' && Array.isArray(input.tasks) && input.tasks.length>0 && input.tasks.length<=8 &&
     input.tasks.every(t=>t && !t.depends_on?.length && decide({prompt:t.prompt,contextFiles:t.context_files}).reason==='routine')){
    // 同一批统一模型，避免工作线程在共享账户里反复切换。
    Object.assign(plan,{model:'Helium',reason:'routine',sticky:false});
  }
  const saved=process.env['AGY_'+backend.toUpperCase()+'_HELIUM_NET_MS'];
  const net=saved===undefined?undefined:Number(saved);
  const model=choose(plan,'Neon',net);
  return {...plan,model,sticky:plan.reason==='routine' && model==='Neon' && (saved===undefined || (Number.isFinite(net) && net>500))};
}
