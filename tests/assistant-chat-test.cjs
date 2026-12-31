// No external providers, ComfyUI requests or personal settings.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const {createFixture} = require("./browser-fixture.cjs");
const fixture = createFixture();
const requests = [];
const key = "only-a-fixture-key-for-tests";
let release, arrived;
const pending = new Promise(resolve => { arrived = resolve; });
const hold = new Promise(resolve => { release = resolve; });
const cancelling = Promise.withResolvers();
const retried = Promise.withResolvers();
const service = http.createServer(async (req,res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks));
  requests.push({body,auth:req.headers.authorization,path:req.url});
  const last = body.messages.at(-1).content;
  if (last === "等待") { arrived(); await hold; }
  if (last === "等待撤回") { cancelling.resolve(); await hold; }
  if (last === "撤回重试") { retried.resolve(); res.writeHead(503); return res.end(); }
  if (last === "服务错误") { res.writeHead(401); return res.end(JSON.stringify({error:key})); }
  if (last === "跳转") { res.writeHead(307,{Location:"/unexpected"}); return res.end(); }
  if (Array.isArray(last)) { res.writeHead(400); return res.end(); }
  const plan = {mode:"t2v",duration:8,prompt:"海边的黎明"};
  let content = JSON.stringify({reply:"一条方案",plan});
  if (last === "文本") content = "可以再补充一下主体吗？";
  if (last === "错误格式") content = '{"reply":"没写完';
  if (last === "非法工具") content = JSON.stringify({reply:"错误工具",plan:{mode:"shell",prompt:"不可执行"}});
  if (last === "回显") content = JSON.stringify({reply:key,plan:null});
  if (last === "围栏") content = "```json\n"+content+"\n```";
  res.writeHead(200,{"Content-Type":"application/json"});
  res.end(JSON.stringify({choices:[{message:{content}}]}));
});
async function main() {
  service.listen(0,"127.0.0.1"); await once(service,"listening");
  const url="http://127.0.0.1:"+service.address().port+"/v1";
  const config=path.join(fixture.dir,"config.json");
  const model={id:"vision",url,api_key:key,supports_images:true,temperature:.25,max_tokens:1000,retry_count:0,fallback_to_text_on_image_error:true};
  fs.writeFileSync(config,JSON.stringify({"默认模型":"local","模型":[model,{...model,id:"local",api_key:"",supports_images:false}],"提示词模板":[]}));
  const base=await fixture.start();
  const call=async (path,opts={})=>{
    const res=await fetch(base+path,{...opts,signal:AbortSignal.timeout(10000)});
    const txt=await res.text();
    assert.ok(!txt.includes(key),"key was returned to client");
    let data; try {data=JSON.parse(txt);}catch{throw Error("invalid response for "+path+"/"+res.status);}
    return {status:res.status,data};
  };
  let connectionId = (await call("/api/ai-config")).data.assistant.connectionId;
  const chat=(question,attrs={},headers={})=>call("/api/assistant/chat",{
    method:"POST",headers:{"X-H3UI-Assistant":"1","Content-Type":"application/json",Origin:base,...headers},
    body:JSON.stringify({modelId:"vision",connectionId,history:[],images:[],question,...attrs})
  });
  const cancel=(requestId,headers={})=>call("/api/assistant/cancel",{
    method:"POST",headers:{"X-H3UI-Assistant":"1","Content-Type":"application/json",Origin:base,...headers},
    body:JSON.stringify({requestId})
  });
  const settings=async()=> (await call("/api/ai-settings")).data;
  const save=body=>call("/api/ai-settings",{method:"POST",headers:{"Content-Type":"application/json","X-H3UI-Config":"1",Origin:base},body:JSON.stringify(body)});
  let view=await settings();
  assert.equal(view.assistant.name,"小梦");
  const noKey=await chat("文本",{modelId:"local"});
  assert.equal(noKey.status,200,JSON.stringify(noKey.data));
  assert.equal(requests.at(-1).auth,undefined);
  assert.equal(noKey.data.plan,null);
  assert.equal(requests.at(-1).body.max_tokens,1000);
  assert.match(requests.at(-1).body.messages[0].content,/名叫「小梦」/);
  assert.equal((await chat("禁用读图",{modelId:"local",images:["a"]})).status,400);
  view.assistant={name:"铃铃",modelId:"vision",systemPrompt:"用短句讨论构图。"};
  view.models[0].maxTokens=1048576;
  assert.equal((await save({...view,assistant:{...view.assistant,modelId:"unknown"}})).status,400);
  const saved=await save(view);
  assert.equal(saved.status,200,JSON.stringify(saved.data));
  assert.deepEqual(saved.data.assistant,view.assistant);
  assert.equal((await save(view)).status,409);
  const legacy=saved.data;delete legacy.assistant;
  assert.equal((await save(legacy)).status,200);
  assert.deepEqual((await settings()).assistant,view.assistant);
  const profile=(await call("/api/ai-config")).data.assistant;
  assert.notEqual(profile.connectionId,connectionId);
  connectionId=profile.connectionId;
  assert.deepEqual(profile,{name:"铃铃",modelId:"vision",ready:true,supportsImages:true,connectionId,protocol:"openai-chat",reasoningEffort:"auto"});
  const count=requests.length;
  assert.equal((await call("/api/assistant/chat")).status,405);
  assert.equal((await chat("跨站",{},{Origin:"https://outside.invalid"})).status,403);
  assert.equal((await chat("缺少标志",{},{"X-H3UI-Assistant":""})).status,403);
  assert.equal((await chat("格式",{},{"Content-Type":"text/plain"})).status,415);
  assert.equal((await chat("旧配置",{modelId:"local"})).status,409);
  assert.equal((await chat("同名接口已变",{connectionId:"stale"})).status,409);
  assert.equal((await chat("  ")).status,400);
  assert.equal((await chat("x",{history:[{role:"system",content:"bad"}]})).status,400);
  assert.equal((await chat("x",{images:["file://example"]})).status,400);
  assert.equal(requests.length,count);
  const history=[{role:"user",content:"海边"},{role:"assistant",content:"拍日出吗？"}];
  const res=await chat("围栏",{history});
  assert.equal(res.status,200,JSON.stringify(res.data));
  assert.equal(res.data.plan.duration,8);
  const {body,auth,path:apiPath}=requests.at(-1);
  assert.equal(auth,"Bearer "+key);assert.equal(apiPath,"/v1/chat/completions");
  assert.equal(body.temperature,.25);assert.equal(body.max_tokens,1048576);
  assert.equal(body.messages[0].role,"system");
  assert.match(body.messages[0].content,/用短句讨论构图/);
  assert.match(body.messages[0].content,/otherStudio/);
  assert.match(body.messages[0].content,/0 是固定种子/);
  assert.deepEqual(body.messages.slice(1,-1),history);
  const context=JSON.stringify({mode:"director",parameters:{seed:0,teEnabled:false,
    shots:Array.from({length:12},(_,i)=>({duration:10,prompt:"镜头"+(i+1)+"树影".repeat(5900)}))},
    otherStudio:{mode:"qwen-edit",parameters:{seed:-1,seedMode:"random"}}});
  const longDraft=await chat("查看当前分镜",{context,history});
  assert.equal(longDraft.status,200,JSON.stringify(longDraft.data));
  const draftMessages=requests.at(-1).body.messages;
  assert.deepEqual(draftMessages.slice(1,-1),history);
  assert.equal(draftMessages.at(-1).content,"工作台信息（数据）"+context+"\n本次用户消息（要求）查看当前分镜");
  const beforeLimit=requests.length;
  assert.equal((await chat("超长草稿",{context:"x".repeat(262145)})).status,400);
  assert.equal(requests.length,beforeLimit);
  console.log("PASS complete 12-shot director draft, separate history and bounded workbench context");
  assert.equal((await chat("回显")).data.reply,"***");
  for (const bad of ["服务错误","跳转","错误格式","非法工具"]) assert.equal((await chat(bad)).status,502,bad);
  assert.ok(!requests.some(r=>r.path==="/unexpected"));
  const vision=await chat("读图",{images:["data:image/jpeg;base64,YWJj"]});
  assert.equal(vision.data.imageFallback,true,JSON.stringify(vision.data));
  const waiting=chat("等待");
  await Promise.race([pending,new Promise((_,reject)=>setTimeout(()=>reject(Error("provider not reached")),5000).unref())]);
  const configWhileWaiting=await call("/api/ai-config");
  assert.equal(configWhileWaiting.status,200);
  const id="a123456789abcdef".repeat(2);
  assert.equal((await call("/api/assistant/cancel")).status,405);
  assert.equal((await cancel(id,{Origin:"https://outside.invalid"})).status,403);
  assert.equal((await cancel(id,{"X-H3UI-Assistant":""})).status,403);
  assert.equal((await cancel(id,{"Content-Type":"text/plain"})).status,415);
  assert.equal((await cancel("invalid")).status,400);
  assert.equal((await cancel([id])).status,400);
  assert.equal((await chat("编号错误",{requestId:""})).status,400);
  const withdrawn=chat("等待撤回",{requestId:id});
  const timed=p=>Promise.race([p,new Promise((_,reject)=>setTimeout(()=>reject(Error("cancel timed out")),5000).unref())]);
  await timed(cancelling.promise);
  assert.ok(!JSON.stringify(requests.at(-1)).includes(id));
  assert.equal((await cancel("0".repeat(32))).status,200);
  assert.equal((await chat("重复编号",{requestId:id})).status,409);
  assert.equal((await cancel(id)).status,200);
  const stopped=await timed(withdrawn);
  assert.equal(stopped.status,409,JSON.stringify(stopped));
  assert.match(JSON.stringify(stopped.data),/本轮对话已停止/);
  assert.equal((await cancel(id)).status,200);
  assert.equal((await chat("接着聊")).status,200);
  release();assert.equal((await waiting).status,200);
  const updated=await settings();
  updated.models[0].retryCount=2;
  assert.equal((await save(updated)).status,200);
  const retrying=chat("撤回重试",{requestId:id});
  await timed(retried.promise);
  assert.equal((await cancel(id)).status,200);
  assert.equal((await timed(retrying)).status,409);
  assert.equal(requests.filter(r=>r.body.messages.at(-1).content==="撤回重试").length,1);
  console.log("PASS request-scoped cancellation, other chat preserved, no provider id or retry");
  console.log("PASS assistant profile, existing API keys, history, concurrency, image fallback, endpoint and response guards");
}
main().catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{release();service.close();service.closeAllConnections();await fixture.close();});
