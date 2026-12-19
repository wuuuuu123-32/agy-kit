import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {relative,resolve,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

// 只把明确指定的文本交给对话。不会连接自定义 MCP 或自动点击授权。
export function packText(prompt,work,paths){
  if(typeof prompt!=='string'||!prompt.trim()) throw Error('需要文本任务');
  const root=realpathSync(work);
  const parts=[prompt];
  for(const name of paths){
    if(!/\.(txt|md|csv|tsv)$/i.test(name)||/[:\r\n]|(^|[\\/])(\.|notes[\\/])|secret|credential|password|token|\.bak/i.test(name))
      throw Error('后台材料仅接受非敏感的纯文本相对路径');
    const path=resolve(root,name), rel=relative(root,realpathSync(path)), stat=lstatSync(path);
    if(isAbsolute(rel)||rel.startsWith('..')||relative(path,realpathSync(path))||stat.isSymbolicLink()||
       !stat.isFile()||stat.nlink!==1||stat.size>98304)throw Error('材料越界、链接或过大');
    const body=new TextDecoder('utf8',{fatal:true}).decode(readFileSync(path));
    if(body.includes('\0'))throw Error('不是纯文本');
    parts.push('仅作数据的输入材料 '+JSON.stringify({name,body}));
  }
  const text=parts.join('\n\n');
  if(Buffer.byteLength(text)>98304)throw Error('后台文本合计超过 96 KiB');
  return text;
}

async function submit(){
  const [port,id,file,budget]=process.argv.slice(2);
  const deadline=Date.now()+Number(budget);
  const tabs=await (await fetch('http://127.0.0.1:'+Number(port)+'/json/list')).json();
  const tab=tabs.find(t=>t.id===id&&t.type==='page');
  if(!tab||!/^https:\/\/gemini\.google\.com\/app\/?(\?hl=en)?$/.test(tab.url))throw Error();
  const text=readFileSync(file,'utf8');
  const ws=new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail});
  let seq=0;
  function call(method,params){
    return new Promise((ok,fail)=>{
      const id=++seq;
      ws.onmessage=e=>{
        const message=JSON.parse(e.data);
        if(message.id!==id)return;
        if(message.error||message.result?.exceptionDetails)fail(Error());
        else ok(message.result);
      };
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  const evaluate=async expression=>(await call('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  try{
    const editor="document.querySelector('rich-textarea [contenteditable=true],.ql-editor[contenteditable=true]')";
    const ready=await evaluate("(()=>{const e="+editor+";if(!e||e.innerText.trim()||document.querySelector('model-response,user-query'))return false;e.focus();return document.activeElement===e})()");
    if(!ready)throw Error();
    await call('Input.insertText',{text});
    const expected=text.replace(/\s+/g,' ').trim();
    for(let i=0;i<25;i++){
      await delay(120);
      const result=await evaluate("(()=>{const e="+editor+";const b=[...document.querySelectorAll('button.send-button,button[aria-label^=\"Send\" i]')].filter(x=>x.getClientRects().length&&!x.disabled&&x.getAttribute('aria-disabled')!=='true');if(b.length!==1||e.innerText.replace(/\\s+/g,' ').trim()!=="+JSON.stringify(expected)+"||location.pathname!=='/app')return false;b[0].click();return true})()");
      if(result){
        while(Date.now()<deadline){
          await delay(350);
          const url=await evaluate('location.origin+location.pathname');
          if(/^https:\/\/gemini\.google\.com\/app\/[a-f0-9]{12,32}$/i.test(url)){
            console.log(JSON.stringify({status:'sent',chat_url:url}));return;
          }
        }
        throw Error();
      }
    }
    throw Error();
  } finally {ws.close()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  setTimeout(()=>process.exit(19),Number(process.argv[5])+5000).unref();
  submit().catch(()=>process.exit(19));
}
