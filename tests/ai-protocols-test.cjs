// Local HTTP fixtures only. Verify wire formats on both public prompt and isolated assistant workers.
const assert = require("node:assert/strict");
const http = require("node:http");
const {once} = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const {createFixture} = require("./browser-fixture.cjs");
const host = createFixture();
const secret = "fake-local-protocol-key";
let upstream, base, next, status=200;
const seen=[];
const service = http.createServer(async (req,res)=>{
  let raw="";
  for await (const chunk of req) raw+=chunk;
  seen.push({path:req.url,headers:req.headers,data:JSON.parse(raw)});
  res.writeHead(status,{"Content-Type":"application/json",...(status===307?{Location:upstream+"/leak"}:{})});
  res.end(JSON.stringify(next));
});
const query = async (url,body,headers={})=>{
  const response=await fetch(base+url,{
    method:body?"POST":"GET",headers:{Origin:base,"Content-Type":"application/json",...headers},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)
  });
  const text=await response.text();
  assert.ok(!text.includes(secret)&&!text.includes("internal-thought")&&!text.includes("raw-error"),"private provider data escaped");
  return {status:response.status,data:JSON.parse(text)};
};
const settings=async()=> (await query("/api/ai-settings")).data;
const save=body=>query("/api/ai-settings",body,{"X-H3UI-Config":"1"});
const prompt=id=>query("/api/ai-prompt",{modelId:id,templateId:"t",question:"山里的白鹭"});
const image="data:image/jpeg;base64,/9j/2Q==";
const history=[{role:"user",content:"我喜欢鹭鸟"},{role:"assistant",content:"记住了"}];
async function chat(images=[image]) {
  const profile=(await query("/api/ai-config")).data.assistant;
  return query("/api/assistant/chat",{modelId:profile.modelId,connectionId:profile.connectionId,
    images,history,question:"它在干嘛"},{"X-H3UI-Assistant":"1"});
}
function wrapped(protocol,text) {
  const thought="internal-thought";
  switch(protocol) {
    case "anthropic": return {content:[{type:"thinking",thinking:thought},{type:"text",text}]};
    case "gemini": return {candidates:[{content:{role:"model",parts:[{thought:true,text:thought},{text}]}}]};
    case "ollama": return {message:{content:text,thinking:thought},done:true};
    case "openai-responses":return {status:"completed",output:[{type:"reasoning",summary:[{text:thought}]},
      {type:"message",role:"assistant",content:[{type:"output_text",text}]}]};
    default:return {choices:[{message:{reasoning_content:thought,content:text}}]};
  }
}
const cases=[
  ["openai-chat","/v1","/v1/chat/completions","high"],
  ["openai-responses","/v1","/v1/responses","xhigh"],
  ["deepseek","","/chat/completions","max"],
  ["anthropic","","/v1/messages","high"],
  ["gemini","/v1beta","/v1beta/models/gemini-test:generateContent","medium"],
  ["ollama","/api","/api/chat","enabled"]
];
async function main(){
  service.listen(0,"127.0.0.1"); await once(service,"listening");
  upstream="http://127.0.0.1:"+service.address().port;
  const file=path.join(host.dir,"config.json");
  fs.writeFileSync(file,JSON.stringify({"模型":[],"提示词模板":[{id:"t",name:"T",system_prompt:"一幅画"}]}));
  base=await host.start();
  const view=await settings();
  assert.deepEqual(view.protocols.map(p=>p.id),cases.map(row=>row[0]));
  view.models=cases.map(([protocol,url,,reasoningEffort])=>({id:protocol+"-test",protocol,url:upstream+url+"?region=cn",
    reasoningEffort,supportsImages:true,maxTokens:4096,retryCount:0,textFallback:false,temperature:0.7,
    ...(protocol==="ollama"?{}:{apiKey:secret})}));
  assert.equal((await save(view)).status,200);
  const mcpHeaders={"X-H3UI-Config":"1"};
  const mcpUrl="/api/ai-settings/mcp";
  assert.equal((await query(mcpUrl)).status,403);
  assert.equal((await query(mcpUrl,null,{...mcpHeaders,Origin:"https://example.com"})).status,403);
  const result=await query(mcpUrl,null,mcpHeaders);
  assert.equal(result.status,200,result.data.error);
  const mcp=result.data.mcpServers.minimax_h3;
  assert.ok(mcp.command&&fs.existsSync(mcp.args[4])&&mcp.args.includes(new URL(base).port)&&!mcp.args.includes("--enable-submit"));
  console.log("PASS local-only MCP stdio example with current port, no submit permission");
  for (const [protocol,,route,effort] of cases) {
    const id=protocol+"-test";
    const current=await settings();
    current.assistant.modelId=id;
    const m=current.models.find(x=>x.id===id);
    assert.equal(m.protocol,protocol);assert.equal(m.reasoningEffort,effort);
    m.url=upstream+route+"?region=cn";
    const full=await save(current);
    assert.equal(full.status,200,JSON.stringify(full.data.error));
    next=wrapped(protocol,"白鹭掠过青山。");
    const edit=await prompt(id);
    assert.equal(edit.status,200,JSON.stringify(edit.data));
    assert.equal(edit.data.prompt,"白鹭掠过青山。");
    assert.match(JSON.stringify(seen.at(-1).data),/一幅画/);
    next=wrapped(protocol,JSON.stringify({reply:"它在飞。",plan:null}));
    if (protocol==="gemini") next.usageMetadata={thoughtsTokenCount:126};
    else if (protocol==="openai-responses") next.usage={output_tokens_details:{reasoning_tokens:126}};
    else if (protocol==="deepseek" || protocol==="openai-chat") next.usage={completion_tokens_details:{reasoning_tokens:protocol==="deepseek"?126:0}};
    else next.usage={output_tokens:501};
    const reply=await chat();
    assert.equal(reply.status,200,JSON.stringify(reply.data));
    assert.equal(reply.data.reply,"它在飞。");
    assert.equal(reply.data.reasoningTokens,["gemini","deepseek","openai-responses"].includes(protocol)?126:protocol==="openai-chat"?0:undefined);
    const {data,headers,path:requestPath}=seen.at(-1);
    assert.equal(requestPath,route+"?region=cn");
    assert.ok(!requestPath.includes(secret)&&!JSON.stringify(data).includes(secret));
    for(const key of ["authorization","x-api-key","x-goog-api-key"]){
      const expected=protocol==="ollama"?"":protocol==="anthropic"?"x-api-key":protocol==="gemini"?"x-goog-api-key":"authorization";
      assert.equal(headers[key],expected===key?(key==="authorization"?"Bearer ":"")+secret:undefined);
    }
    assert.match(JSON.stringify(data),/记住了/);
    assert.match(JSON.stringify(data),/它在干嘛/);
    assert.ok(JSON.stringify(data).includes("/9j/2Q=="));
    const user=data.messages?.at(-1);
    if(protocol==="openai-chat"){
      assert.equal(data.reasoning_effort,"high");
      assert.equal(data.max_completion_tokens,4096);
      assert.equal(data.temperature,undefined);
      assert.equal(user.content[1].image_url.url,image);
    } else if(protocol==="deepseek"){
      assert.deepEqual(data.thinking,{type:"enabled"});assert.equal(data.reasoning_effort,"max");
      assert.equal(data.max_tokens,4096);assert.equal(data.temperature,undefined);
    } else if(protocol==="openai-responses"){
      assert.equal(data.reasoning.effort,"xhigh");assert.equal(data.store,false);
      assert.equal(data.max_output_tokens,4096);assert.ok(data.instructions);
      assert.equal(data.input.at(-1).content[1].image_url,image);assert.deepEqual(data.input.slice(0,-1),history);
    } else if(protocol==="anthropic"){
      assert.ok(headers["anthropic-version"]&&data.system);
      assert.equal(data.output_config.effort,"high");assert.equal(data.thinking.type,"adaptive");
      assert.equal(data.max_tokens,4096);assert.equal(user.content[0].source.data,"/9j/2Q==");
      assert.equal(user.content[0].source.media_type,"image/jpeg");
    } else if(protocol==="gemini"){
      assert.equal(data.generationConfig.thinkingConfig.thinkingLevel,"MEDIUM");
      assert.equal(data.generationConfig.maxOutputTokens,4096);
      assert.equal(data.contents[1].role,"model");assert.ok(data.systemInstruction);
      assert.equal(data.contents.at(-1).parts[1].inlineData.data,"/9j/2Q==");
    } else {
      assert.equal(data.think,true);assert.equal(data.options.num_predict,4096);assert.deepEqual(user.images,["/9j/2Q=="]);
    }
    console.log("PASS",protocol,"prompt, chat, history, image, authentication, reasoning and full endpoint");
  }
  const update=await settings();
  for(const item of update.models){delete item.reasoningEffort;delete item.protocol}
  assert.equal((await save(update)).status,200);
  assert.deepEqual((await settings()).models.map(m=>m.reasoningEffort),cases.map(c=>c[3]));
  for (const change of [{protocol:"other"},{reasoningEffort:"secret"},{url:upstream+"/v1/responses"},
      {url:upstream+"/v1?x-goog-api-key=oops"},{protocol:"openai-responses",url:upstream+"/v1"}]){
    const invalid=await settings();
    Object.assign(invalid.models[0],change);
    assert.equal((await save(invalid)).status,400,JSON.stringify(change));
  }
  const alt=await settings();
  alt.models[2].reasoningEffort="none";
  alt.models[5].reasoningEffort="none";
  alt.models.push({...alt.models[4],originalId:"",id:"gemini-2.5-flash",url:upstream,reasoningEffort:"high",apiKey:secret});
  assert.equal((await save(alt)).status,200);
  next=wrapped("deepseek","test");await prompt("deepseek-test");
  assert.equal(seen.at(-1).data.thinking.type,"disabled");assert.equal(seen.at(-1).data.reasoning_effort,undefined);
  next=wrapped("ollama","test");await prompt("ollama-test");assert.equal(seen.at(-1).data.think,false);
  next=wrapped("gemini","test");await prompt("gemini-2.5-flash");
  assert.deepEqual(seen.at(-1).data.generationConfig.thinkingConfig,{thinkingBudget:8192});
  const initial=seen.length;
  status=307;next={error:"raw-error "+secret};
  assert.equal((await prompt("anthropic-test")).status,502);
  assert.equal(seen.length,initial+1);
  status=200;next={status:"incomplete",output_text:"partial"};
  assert.match((await prompt("openai-responses-test")).data.error,/截断/);
  next={content:[{type:"thinking",text:"internal-thought"}]};
  assert.match((await prompt("anthropic-test")).data.error,/正文/);
  console.log("PASS older editors, effort off, Gemini 2.5, invalid values, destination checks, blocked redirect and incomplete output");
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{service.close();service.closeAllConnections();await host.close()});
