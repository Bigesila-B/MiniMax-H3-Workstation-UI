// Isolated workstation + fake ComfyUI. No model files, real queue or personal configuration.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const { createFixture } = require("./browser-fixture.cjs");
const path = require("node:path");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright");
const assistant = process.argv.includes("--assistant") ? require("./assistant-scenarios.cjs") : null;

const workflows = path.resolve(__dirname, "..", "workflows");
const fixture = createFixture();
const temp = fixture.dir;
const prompts = [];
const model = "mock.safetensors";
const turbo = "MiniMax H3\\minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors";
const schemas = Object.fromEntries(["MiniMaxH3ImageToVideo", "MiniMaxH3ReferenceToVideo",
  "ComfyMathExpression", "ResolutionSelector", "SaveVideo", "CreateVideo", "LoraLoaderModelOnly",
  "MiniMaxH3TimelinePlanner", "MiniMaxH3FiniteSegmentSampler", "LoraLoader", "MiniMaxH3TimelineEncoder",
  "LoadVideo","GetVideoComponents","ImageFromBatch","BatchImagesNode","AudioConcat","EmptyAudio",
  "ConcatenateVideo","MiniMaxH3SafeAVSaveT8Advanced"].map(k => [k, {}]));
for (const f of fs.readdirSync(workflows).filter(file => /^minimax.*\.json$/i.test(file))) {
  const workflow = JSON.parse(fs.readFileSync(path.join(workflows,f),"utf8").replace(/^\uFEFF/, ""));
  for (const n of workflow.nodes || Object.values(workflow)) schemas[n.class_type || n.type] ??= {};
}
schemas.BasicScheduler = {input:{required:{scheduler:[["simple","beta57"],{}]}}};
schemas.KSamplerSelect = {input:{required:{sampler_name:[["res_multistep","euler","lcm"],{}]}}};
schemas.ModelAttentionBackend = {input:{required:{attention:[["comfy kitchen attention"],{}]}}};
schemas.TESpeedMiniMaxH3 = {input: {required: {model: ["MODEL"], mode: [["standard", "4-step LoRA"], {default: "standard"}]}}, output: ["MODEL"]};
schemas["Lora Loader (LoraManager)"] = {input: {required: {loras: ["LORAS", {}]}}, output: ["MODEL", "CLIP"]};
const qwen = JSON.parse(fs.readFileSync(path.join(workflows, "qwen-image-2.1.json"), "utf8").replace(/^\uFEFF/, ""));
const qLoRAs = ["Qwen2.1\\示例 A.safetensors", "Qwen2.1\\示例 B.safetensors"];
const inventory = {
  diffusion_models: [model, qwen["459:451"].inputs.unet_name, "minimax_h3_ref2va_pruned_int8_convrot.safetensors"],
  text_encoders: [model, qwen["459:453"].inputs.clip_name, "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"],
  vae: ["ae.safetensors", qwen["459:454"].inputs.vae_name, "minimax_h3_video_vae_int8_convrot.safetensors", "minimax_h3_audio_vae_fp32.safetensors",model],
  loras: [turbo, ...qLoRAs],
};
if (assistant) {
  inventory.diffusion_models.push("minimax_h3_fl2va_pruned_int8_convrot.safetensors");
  inventory.text_encoders.push("qwen3vl_32b_minimax_h3_int8_convrot.safetensors");
  inventory.loras.push("MiniMax H3\\minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors");
}
for (const {class_type} of Object.values(qwen)) schemas[class_type] ??= {};
schemas.KSampler = {input:{required:{sampler_name:[["euler","heun"],{}],scheduler:["COMBO",{options:["simple","beta"]}]}}};
if (assistant) {
  schemas.KSampler.input.required.sampler_name[0].push("dpmpp_2m_sde","dpmpp_2m_sde_gpu","dpmpp_2m_sde_heun");
  schemas.KSampler.input.required.scheduler[1].options.push("karras");
}
schemas.ResolutionSelector = {input:{required:{aspect_ratio:["COMBO",{options:["16:9 (Widescreen)","1:1 (Square)","3:4 (Portrait Standard)","9:16 (Portrait Widescreen)"]}]}}};
const uploads = [];
const h3Uploads = [];
const submissions = [];
const fixtureData = process.env.SEED_FIXTURE ? fs.readFileSync(process.env.SEED_FIXTURE) : Buffer.from("mock-webm");
const originalName = "minimax_h3/seed-fixture.webm [input]";
let seedUploads = 0;
const sourceNames = new Set();
let hasSourceAudio = true;
let imageData;
const mockQuestions=[];
let interruptHybrid = false;
const interruptedJobs = new Set();
const mock = http.createServer(async (req, res) => {
  const url = decodeURIComponent(req.url);
  let value = {};
  if (url === "/queue") value = queue;
  else if (url === "/v1/chat/completions") {
    const chunks=[];
    for await (const bytes of req) chunks.push(bytes);
    const api=JSON.parse(Buffer.concat(chunks));
    assert.equal(api.model,"mock-director");
    if (assistant && api.messages[0].content.includes("固定通信协议")) return assistant.reply(api,res);
    assert.match(api.messages[0].content,/MiniMax H3/);
    const q=JSON.parse(api.messages[1].content);
    mockQuestions.push(q);
    const drawBoard=api.messages[0].content.includes("本次由 Qwen");
    const content=q.story==="invalid-reply-fixture" ? "{}" : JSON.stringify({
      ...(drawBoard ? {characterPrompt:"蓝围巾信使与白尾狐狸"} : {}),
      shots:q.shots.map((s,i)=>({
      ...(drawBoard ? {imagePrompt:"第 "+(i+1)+" 镜独立构图"} : {}),
      transition:!i ? "start" : i%2 ? "cut" : "continue",prompt:"镜头 "+(i+1)+"。狐狸在前面，送信人从后方追上来。"
    }))});
    value={choices:[{message:{content}}]};
  }
  else if (url === "/object_info") value = schemas;
  else if (url.startsWith("/object_info/")) {
    const key = url.slice("/object_info/".length);
    if (schemas[key]) value[key] = schemas[key];
  } else if (url === "/system_stats") value = {devices:[{name:"Test"}]};
  else if (url.startsWith("/models/")) value = inventory[url.split("/").pop()] || [];
  else if (url === "/minimax_h3/token") value = {token:"only-the-proxy-reads-this"};
  else if (url === "/minimax_h3/upload") {
    assert.equal(req.headers["x-minimaxh3-token"], "only-the-proxy-reads-this");
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const name = /name="file"; filename="(h3-source-[\d-]+\.webm)"/.exec(Buffer.concat(chunks).toString("latin1"))?.[1];
    assert.ok(name && !sourceNames.has(name));
    sourceNames.add(name);
    seedUploads++;
    value = {file:originalName, duration:8, width:640, height:360, kind:"video", has_audio:hasSourceAudio};
  }
  else if (url === "/upload/image") {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts).toString("latin1");
    if (body.includes('filename="qwen-')) {
      uploads.push(body);
      value = {name:uploads.length+".png", subfolder:"edits",type:"input"};
    } else {
      const name = /filename="([^"]+)"/.exec(body)?.[1];
      const folder = /name="subfolder"\r\n\r\n([^\r\n]+)/.exec(body)?.[1] || "";
      h3Uploads.push({name, folder, overwrite: /name="overwrite"\r\n\r\n([^\r\n]+)/.exec(body)?.[1],
        containsOutput: imageData != null && body.includes(imageData.toString("latin1"))});
      value = {name,subfolder:folder,type:"input"};
    }
  } else if (url.startsWith("/view?")) {
    if (url.includes("continued.webm")) {
      res.writeHead(200, {"Content-Type":"video/webm"});
      return res.end(fixtureData);
    }
    res.writeHead(200, {"Content-Type":"image/png"});
    return res.end(imageData);
  }
  else if (url === "/prompt") {
    const parts = [];
    for await (const part of req) parts.push(part);
    submissions.push(JSON.parse(Buffer.concat(parts)));
    prompts.push(submissions.at(-1).prompt);
    value = {prompt_id:"mock-" + prompts.length, number:prompts.length};
    if (interruptHybrid && prompts.at(-1)["9"]?.class_type==="ConcatenateVideo") {
      interruptedJobs.add(value.prompt_id);
      interruptHybrid=false;
    }
    if (!assistant && prompts.length===7 && !process.env.HYBRID_ONLY) queue.queue_pending.push([7,"mock-7",prompts.at(-1),{client_id:submissions.at(-1).client_id}]);
  } else if (url.startsWith("/history/")) {
    const id = url.split("/").pop();
    const isSeam = prompts[Number(id.split("-").pop())-1]?.["772"]?.class_type === "H3ApplyEditMask";
    const status = !assistant && id === "mock-1" && !isSeam && !prompts[0]?.film_frames
      ? {completed:false, status_str:"error", messages:[["execution_error", {node_id:"168",node_type:"TESpeedMiniMaxH3",exception_message:"TE-Speed-MiniMaxH3: unsupported MiniMaxH3Model._forward version"}]]}
      : {completed:true, status_str:"success", messages:[
          ["execution_start",{timestamp:1700000005000}],["execution_success",{timestamp:1700000595000}]]};
    const num = Number(id.split("-").pop());
    const outputs = isSeam ? {"34":{images:[{filename:"continued.webm",type:"output",subfolder:"video"}]}} :
      num > 3 && num < 7 ? {"461":{images:[{filename:"picture-"+num+".png",type:"output",subfolder:"Qwen"}]}} : {};
    const hybrid=prompts[num-1];
    if (assistant && !isSeam && !hybrid?.film_frames) {
      for (const key of Object.keys(outputs)) delete outputs[key];
      if (hybrid?.["461"]) outputs["461"] = {images:[{filename:"image.png",type:"output",subfolder:"Qwen"}]};
      else outputs["92"] = {images:[{filename:"continued.webm",type:"output",subfolder:"video"}]};
    }
    if (hybrid?.film_frames || hybrid?.["9"]?.class_type==="ConcatenateVideo") {
      for (const [node,v] of Object.entries(hybrid)) {
        if(!["SaveVideo","MiniMaxH3SafeAVSaveT8Advanced"].includes(v.class_type)) continue;
        if(interruptedJobs.has(id) && !["shot01_save","shot02_save"].includes(node)) continue;
        const file=v.inputs.filename_prefix;
        outputs[node]={images:[{filename:path.posix.basename(file)+"_00001_.mp4",subfolder:path.posix.dirname(file),type:"output"}]};
      }
    }
    value[id] = {status,outputs,prompt:[num,id,assistant ? hybrid || {} : {}, {create_time:1700000000000}]};
    if(interruptedJobs.has(id)) value[id].status={completed:false,status_str:"error",messages:[["execution_interrupted",{}]]};
  }
  res.writeHead(200, {"Content-Type":"application/json"});
  res.end(JSON.stringify(value));
});

// Use the same WebSocket implementation that ships with Playwright, or standalone ws.
const WsServer = (() => {
  try { return require("ws").WebSocketServer; }
  catch { return require("playwright-core/lib/utilsBundle").wsServer; }
})();
const watchServer = new WsServer({server:mock,path:"/ws"});
const watchId = "h3ws-" + "8".repeat(32);
const observedClients = [];
let testSocket;
const graph = {"125":{class_type:"SamplerCustomAdvanced"},"122":{class_type:"VAEDecode"}};
let queue = {queue_running:[], queue_pending:[]};
watchServer.on("connection",(socket,req)=>{
  const id = new URL(req.url,"http://localhost").searchParams.get("clientId");
  observedClients.push(id);
  testSocket = socket;
  socket.send(JSON.stringify({type:"executing",data:{node:"125"}}));
});
async function testTaskBridge(base,comfy) {
  const progress = async (id="") => {
    const r = await fetch(base+"/api/progress?comfy="+encodeURIComponent(comfy)+"&promptId="+id);
    const data = await r.json();
    assert.ok(r.ok, data.error);
    return data;
  };
  const expect = async (fn) => {
    let value;
    for(let i=0;i<60;i++) {
      value = await progress("bridge-a");
      if(fn(value)) return value;
      await delay(120);
    }
    assert.fail("progress timed out "+JSON.stringify(value)+" clients="+observedClients.length);
  };
  queue = {queue_running:[[1,"bridge-a",graph,{client_id:watchId}]],
    queue_pending:[[2,"bridge-b",graph,{client_id:"h3ws-"+"1".repeat(32)}]]};
  assert.equal((await progress()).running,1);
  const waiting=await progress("bridge-b");
  assert.equal(waiting.status,"queued");assert.equal(waiting.position,1);
  assert.equal((await progress("unknown")).status,"unknown");
  await expect(p=>p.source==="websocket"&&p.nodeType==="SamplerCustomAdvanced");
  assert.deepEqual(observedClients,[watchId]);
  testSocket.send(Buffer.alloc(44000,1));
  testSocket.send(JSON.stringify({type:"progress",data:{prompt_id:"bridge-a",node:"125",value:3,max:8}}));
  testSocket.send(JSON.stringify({type:"progress",data:{prompt_id:"bridge-b",node:"125",value:7,max:10}}));
  const sample=await expect(p=>p.value===3);
  assert.equal(sample.max,8);assert.equal((await progress("bridge-b")).value,undefined);
  testSocket.close();
  await expect(p=>p.source==="queue"&&p.status==="running"&&p.value==null);
  await expect(p=>p.source==="websocket"&&observedClients.length===2);
  testSocket.send(JSON.stringify({type:"progress_state",data:{prompt_id:"bridge-a",nodes:{
    "125":{state:"running",value:4,max:8}}}}));
  await expect(p=>p.value===4);
  testSocket.send(JSON.stringify({type:"executing",data:{prompt_id:"bridge-a",node:"122"}}));
  await expect(p=>p.nodeType==="VAEDecode"&&p.value==null);
  queue = {queue_running:[[2,"foreign",graph,{client_id:"another-browser"}]],queue_pending:[]};
  await expect(p=>p.status==="unknown");
  assert.equal((await progress("foreign")).source,"queue");
  assert.deepEqual(observedClients,[watchId,watchId]);
  queue = {queue_running:[],queue_pending:[]};
  console.log("PASS job-scoped WebSocket progress, queue fallback, reconnect, decode and isolation");
}

let browser, page;
const errors = [];
async function testSeamless(base) {
  const $ = (key) => page.locator("#" + key);
  const mode = name => page.locator('[data-mode="'+name+'"]').click();
  const before = prompts.length;
  await page.setViewportSize({width:1440,height:1050});
  await mode("ref2va");
  const profile = () => page.evaluate(() => {
    const s=JSON.parse(localStorage.getItem("minimax-h3-workstation-settings-v2"));
    return [s.loras,s.steps,s.samplerName,s.megapixels,s.unet,s.aspectRatio,s.loraLoader,s.teEnabled,s.rtxUpscale];
  });
  const previous = await profile();
  await mode("seamless");
  await $("seamPanel").waitFor();
  for (const id of ["directorPanel","imageUploadArea","referenceUploadArea","teEnabled","rtxUpscale"]) {
    assert.equal(await $(id).isVisible(),false,id);
  }
  assert.equal(await $("samplerName").inputValue(),"lcm");
  assert.equal(await $("steps").inputValue(),"6");
  assert.deepEqual((await profile())[0],[]);
  await $("promptInput").fill("续接测试，保持镜头连贯");
  await $("seamCheck").click();
  await page.getByText("请先选择要续接的原片。").waitFor();
  await page.locator("#toastRegion .toast").evaluateAll(nodes=>nodes.forEach(n=>n.remove()));
  assert.equal(seedUploads,0);
  async function capture(label) {
    if (process.env.TEST_ARTIFACTS) await page.locator(".mode-panel").screenshot({path:path.join(process.env.TEST_ARTIFACTS,label+".png")});
  }
  await capture("seed-empty");
  await $("seamFile").setInputFiles({name:"input.webm",mimeType:"video/webm",buffer:fixtureData});
  if (process.env.SEED_FIXTURE) {
    await page.waitForFunction(()=>!document.querySelector("#seamUseTime").disabled);
    assert.match(await $("aspectRatio").inputValue(),/^16:9/);
    await $("seamVideo").evaluate(el => { el.currentTime=6.25; });
    await $("seamUseTime").click();
    assert.equal(await $("seamEnd").inputValue(),"6.25");
    await $("seamReset").click();
  }
  await $("durationNumber").fill("1");
  await $("durationNumber").blur();
  await $("seamCheck").click();
  assert.match(await $("seamSummary").textContent(),/采样时长不足/);
  assert.equal(seedUploads,0);
  await $("durationNumber").fill("7");
  await $("durationNumber").blur();
  await $("seamStart").fill("1.25");
  await $("seamEnd").fill("6.25");
  const preflight = page.waitForResponse(r=>r.url()===base+"/api/preflight");
  await $("seamCheck").click();
  const plan = await (await preflight).json();
  assert.equal(plan.preflightOnly,true,JSON.stringify(plan));
  assert.equal(plan.frames,175);
  assert.equal(plan.loraCount,0);
  assert.equal(plan.steps,6);
  assert.equal(plan.scheduler,"beta57");
  assert.equal(plan.seamless.sourceSeconds,5);
  assert.equal(plan.seamless.newFrames,136);
  assert.equal(plan.seamless.outputSeconds,10.667);
  assert.equal(plan.seamless.audioGuide,true);
  assert.equal(seedUploads,1);
  assert.equal(prompts.length,before);
  await page.locator("#seamResult").filter({hasText:"预检通过"}).waitFor();
  await page.locator("#toastRegion .toast").evaluateAll(nodes=>nodes.forEach(n=>n.remove()));
  for(const width of [1440,1100,768,390,360]) {
    await page.setViewportSize({width,height:1020});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,"page overflow "+width);
    assert.equal(await page.evaluate(()=>document.querySelector("#seamPanel").scrollWidth<=document.querySelector("#seamPanel").clientWidth+1),true,"panel overflow "+width);
    const tabs = await page.locator("#modeControl .segment").evaluateAll(nodes=>nodes.map(n=>n.offsetTop));
    assert.equal(tabs.length,6);
    assert.ok(new Set(tabs).size <= 2,"mode tabs wrapped to a third row at " + width);
    if (width <= 390) assert.deepEqual(tabs,[tabs[0],tabs[0],tabs[0],tabs[3],tabs[3],tabs[3]]);
    await capture("seed-"+width);
  }
  await page.setViewportSize({width:1440,height:1050});
  const submit = async () => {
    const response = page.waitForResponse(r=>r.url()===base+"/api/generate");
    await $("generateButton").click();
    assert.ok((await response).ok());
    await page.locator("#generateButton:enabled").waitFor();
    return prompts.at(-1);
  };
  const graph = await submit();
  assert.equal(seedUploads,1,"preflight upload should be reused for the same file and endpoint");
  assert.deepEqual(graph["130"].inputs.images,["368",0]);
  assert.deepEqual(graph["130"].inputs.audio,["326",0]);
  assert.equal(graph["772"].inputs.overlap_frames,39);
  assert.equal(graph["22:7"].inputs.steps,6);
  assert.equal(Object.values(graph).filter(n=>n.class_type==="SamplerCustomAdvanced").length,1);
  assert.deepEqual(JSON.parse(graph["416"].inputs.media_state)[0].trim,{start:1.25,end:6.25});
  assert.equal(JSON.parse(graph["416"].inputs.media_state)[0].file,originalName);
  await page.getByRole("button",{name:"续接此视频"}).first().waitFor();
  await $("seamRemove").click();
  await page.getByRole("button",{name:"续接此视频"}).first().click();
  await $("seamFileName").filter({hasText:"continued.webm"}).waitFor();
  assert.equal(prompts.length,before+1);
  hasSourceAudio=false;
  await $("seamOverlap").selectOption("22");
  await $("seamOutput").selectOption("new");
  await $("seamMask").selectOption("none");
  await $("seamScheduler").selectOption("simple");
  await $("steps").evaluate(el=>{el.value="9";el.dispatchEvent(new Event("change",{bubbles:true}));});
  await mode("ref2va");
  assert.deepEqual(await profile(),previous,"seamless settings leaked into the regular profile");
  await mode("seamless");
  assert.equal(await $("steps").inputValue(),"9");
  assert.equal(await $("seamOverlap").inputValue(),"22");
  const fresh = await submit();
  assert.equal(seedUploads,2,"replacing the original needs a new upload");
  assert.deepEqual(fresh["130"].inputs.images,["952",0]);
  assert.deepEqual(fresh["130"].inputs.audio,["815",0]);
  assert.equal(fresh["839"],undefined);
  assert.equal(fresh["952"].inputs.length,153);
  assert.equal(fresh["22:7"].inputs.steps,9);
  assert.equal(fresh["22:7"].inputs.scheduler,"simple");
  await $("seamOutput").selectOption("overlap");
  await $("seamAudio").selectOption("mute");
  const muted = await submit();
  assert.deepEqual(muted["130"].inputs.images,["259",0]);
  assert.equal(muted["130"].inputs.audio,undefined);
  assert.equal(muted["258"],undefined);
  page.once("dialog",d=>d.accept("续接预设"));
  await $("savePreset").click();
  const data = await page.evaluate(()=>[localStorage.getItem("minimax-h3-presets-v1"),localStorage.getItem("minimax-h3-workstation-tasks-v2")]);
  const recipe = JSON.parse(data[0]).at(-1).recipe;
  assert.equal(recipe.seamless.output,"overlap");
  assert.doesNotMatch(data.join(""),/sourceId|seed-fixture|only-the-proxy|seamStart|seamEnd/);
  await page.reload();
  await page.waitForFunction(()=>/已发现/.test(document.querySelector("#modelScanStatus").textContent));
  await $("seamPick").waitFor();
  assert.equal(await $("seamMask").inputValue(),"none");
  assert.equal(await $("steps").inputValue(),"9");
  await mode("ref2va");
  assert.deepEqual(await profile(),previous,"original profile after reload");
  await $("h3Preset").selectOption({label:"续接预设"});
  await $("applyPreset").click();
  await $("seamPanel").waitFor();
  assert.equal(await $("seamAudio").inputValue(),"mute");
  assert.equal(prompts.length,before+3);
  assert.deepEqual(errors,[]);
  console.log("PASS Seed Hunter browser: preflight-only, full/new/overlap, sound, trim, task reuse, settings, presets, responsive layout");
}

async function testHybrid(base) {
  const $ = id=>page.locator("#"+id);
  const mode=async()=>page.locator('[data-mode="director"]').click();
  await page.setViewportSize({width:1440,height:1050});
  await mode();
  await $("hybridMode").click();
  await $("hybridPanel").waitFor();
  await $("hybridAssembly").selectOption("frames");
  const before=prompts.length;
  const rows = page.locator("#hybridShots .hybrid-shot");
  assert.equal(await $("hybridTotal").inputValue(),"45");
  assert.equal(await rows.count(),5);
  assert.equal(await $("hybridNoMusic").isChecked(),true);
  await $("hybridTotal").fill("31");
  await $("hybridTotal").blur();
  assert.equal(await rows.count(),4);
  await $("hybridCount").selectOption("6");
  assert.equal(await rows.count(),6);
  await $("hybridTotal").fill("45");
  await $("hybridTotal").blur();
  await $("hybridCount").selectOption("0");
  assert.equal(await rows.count(),5);
  await rows.nth(2).locator(".hybrid-duration").selectOption("7");
  assert.equal(await rows.nth(3).locator(".hybrid-duration").inputValue(),"11");
  await $("steps").evaluate(e=>e.closest("details").open=true);
  await $("steps").fill("8");
  await $("seed").fill("178");
  await $("megapixels").fill("0.6");
  const ref = {name:"character.png",mimeType:"image/png",buffer:imageData};
  await $("referenceImagesInput").setInputFiles([ref]);
  await rows.nth(0).locator(".segment-material-option input").first().waitFor({state:"attached"});
  await $("hybridContext").fill("保持同一件白色外套和一只红狐狸");
  await $("promptInput").fill("雨夜追逐，送信人追赶一只叼走信封的狐狸。");
  await $("hybridPlan").click();
  await page.waitForFunction(()=>document.querySelector("#hybridStatus").textContent.includes("已编排"));
  assert.equal(mockQuestions.length,1);
  assert.equal(mockQuestions[0].shots.length,5);
  assert.doesNotMatch(JSON.stringify(mockQuestions),/base64|character\.png|api_key/);
  assert.match(await $("hybridLegend").textContent(),/无缝续接 2.*独立切镜 2/);
  await rows.nth(0).locator("summary").click();
  await rows.nth(0).locator("textarea").fill("手动镜头，保留这行文字");
  await rows.nth(0).locator(".hybrid-name").fill("雨夜出发");
  await $("hybridCheck").click();
  await page.waitForFunction(()=>document.querySelector("#hybridStatus").textContent.includes("预检通过"));
  assert.equal(prompts.length,before);
  assert.match(await $("hybridStatus").textContent(),/1080 帧/);
  for (const width of [1440,768,390,320]) {
    await page.setViewportSize({width,height:1050});
    await $("directorPanel").evaluate(e=>e.scrollIntoView({block:"start"}));
    if (process.env.TEST_ARTIFACTS) await $("directorPanel").screenshot({path:path.join(process.env.TEST_ARTIFACTS,"hybrid-"+width+".png")});
    const spill=await page.evaluate(()=>{
      const p=document.querySelector("#hybridPanel");
      return [p.scrollWidth-p.clientWidth,document.documentElement.scrollWidth-window.innerWidth];
    });
    assert.ok(spill.every(x=>x<=1),"layout overflow "+width+" "+spill);
  }
  await page.setViewportSize({width:1440,height:1050});
  await $("generateButton").click();
  const card=n=>page.locator('[data-task-id="mock-'+(before+n)+'"]');
  await card(1).locator('[data-status="success"]').waitFor();
  assert.equal(mockQuestions.length,1);
  const g=prompts.at(-1);
  assert.equal(g["5"].inputs.steps,8);
  assert.equal(g["18"].inputs.multiple,32);
  assert.ok(g.shot03_carry && g.shot05_carry && !g.shot02_carry && !g.shot04_carry);
  assert.deepEqual(g.shot03_tail.inputs.image,["shot02_saved",0]);
  assert.equal(g.shot03_frames.inputs.length,168);
  assert.match(g.shot01_encode.inputs.prompt,/白色外套.*[\s\S]*手动镜头[\s\S]+non_diegetic_music: N\/A/);
  assert.equal(await card(1).locator(".task-actions a[download]").count(),1);
  await card(1).locator(".hybrid-retry select").selectOption("1");
  await card(1).getByText("重做此镜",{exact:true}).click();
  await $("hybridRedoDialog").waitFor();
  assert.match(await $("hybridRedoHint").textContent(),/第 2、3 镜.*复用 3 个/);
  await $("hybridRedoPrompt").fill("不应保存这次取消的修改");
  await page.keyboard.press("Escape");
  await $("hybridRedoDialog").waitFor({state:"hidden"});
  assert.equal(prompts.length,before+1);
  await card(1).getByText("重做此镜",{exact:true}).click();
  await $("hybridRedoDialog").waitFor();
  assert.doesNotMatch(await $("hybridRedoPrompt").inputValue(),/不应保存/);
  await $("hybridRedoTransition").selectOption("continue");
  await $("hybridRedoPrompt").fill("续接第一镜，狐狸在灯笼下跃过水洼");
  await page.setViewportSize({width:320,height:650});
  if (process.env.TEST_ARTIFACTS) await page.screenshot({path:path.join(process.env.TEST_ARTIFACTS,"hybrid-redo-320.png")});
  assert.ok(await $("hybridRedoDialog").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await $("hybridRedoConfirm").click();
  await page.setViewportSize({width:1440,height:1050});
  await card(2).locator('[data-status="success"]').waitFor();
  const replay=prompts.at(-1);
  assert.ok(replay.shot01_load && replay.shot04_load && replay.shot05_load);
  assert.ok(replay.shot02_sample && replay.shot03_sample);
  assert.deepEqual(replay.shot02_tail.inputs.image,["shot01_frames",0]);
  assert.match(replay.shot02_encode.inputs.prompt,/狐狸在灯笼下跃过水洼/);
  assert.doesNotMatch(g.shot02_encode.inputs.prompt,/狐狸在灯笼下跃过水洼/);
  assert.notEqual(replay.shot02_noise.inputs.noise_seed,g.shot02_noise.inputs.noise_seed);
  await $("hybridStrategy").selectOption("cut");
  await $("generateButton").click();
  await card(3).locator('[data-status="success"]').waitFor();
  assert.ok(!Object.values(prompts.at(-1)).some(n=>n.class_type==="H3ApplyEditMask"));
  await $("hybridStrategy").selectOption("continue");
  await $("hybridOverlap").selectOption("56");
  await $("generateButton").click();
  await card(4).locator('[data-status="success"]').waitFor();
  assert.equal(prompts.at(-1).shot02_frames.inputs.batch_index,56);
  assert.equal(mockQuestions.length,1);
  await $("hybridStrategy").selectOption("auto");
  await $("promptInput").fill("invalid-reply-fixture");
  await $("generateButton").click();
  await page.waitForFunction(()=>document.querySelector("#hybridStatus").textContent.includes("未提交"));
  assert.equal(prompts.length,before+4);
  await $("promptInput").fill("第二次追逐，测试一键编排");
  await $("generateButton").click();
  await card(5).locator('[data-status="success"]').waitFor();
  assert.equal(mockQuestions.length,3);
  assert.ok(prompts.at(-1).shot03_guide);
  assert.match(prompts.at(-1).shot01_encode.inputs.prompt,/手动镜头/);
  await page.reload();
  await page.waitForFunction(()=>/已发现/.test(document.querySelector("#modelScanStatus").textContent));
  assert.equal(await rows.count(),5);
  assert.equal(await $("hybridOverlap").inputValue(),"56");
  assert.match(await $("hybridLegend").textContent(),/无缝续接 2/);
  assert.equal(prompts.length,before+5);
  await $("hybridMissing").waitFor();
  assert.match(await $("hybridMissingText").textContent(),/character\.png/);
  await $("generateButton").click();
  assert.equal(prompts.length,before+5);
  const download=page.waitForEvent("download");
  await $("hybridExport").click();
  const filename=await (await download).path();
  const exported=JSON.parse(fs.readFileSync(filename,"utf8"));
  assert.equal(exported.config.directorSegments[0].title,"雨夜出发");
  assert.deepEqual(exported.config.directorSegments[0].imageNames,["character.png"]);
  assert.ok(!exported.config.comfyUrl && !exported.config.loras && !exported.config.directorImages);
  await $("hybridForgetMissing").click();
  await $("hybridMissing").waitFor({state:"hidden"});
  page.once("dialog",d=>d.accept());
  await $("hybridFile").setInputFiles({name:"shots.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(exported))});
  await page.waitForFunction(()=>document.querySelector("#hybridStatus").textContent.includes("已导入"));
  assert.equal(prompts.length,before+5);
  assert.equal(await rows.nth(0).locator(".hybrid-name").inputValue(),"雨夜出发");
  assert.equal(await rows.nth(2).locator(".hybrid-transition").inputValue(),"continue");
  await $("hybridMissing").waitFor();
  await $("referenceImagesInput").setInputFiles([ref]);
  await $("hybridMissing").waitFor({state:"hidden"});
  await $("hybridAssembly").selectOption("auto");
  interruptHybrid=true;
  await $("generateButton").click();
  await card(6).locator('[data-status="cancelled"]').waitFor();
  assert.equal(prompts.at(-1)["9"].class_type,"ConcatenateVideo");
  assert.equal(prompts.at(-1).shot02_save.class_type,"MiniMaxH3SafeAVSaveT8Advanced");
  page.once("dialog", d=>d.accept());
  await card(6).getByText("继续未完成",{exact:true}).click();
  await card(7).locator('[data-status="success"]').waitFor();
  assert.ok(prompts.at(-1).shot01_load && prompts.at(-1).shot02_load && prompts.at(-1).shot03_sample);
  assert.deepEqual(prompts.at(-1).shot03_tail.inputs.image,["shot02_frames",0]);
  assert.equal(mockQuestions.length,3);
  assert.deepEqual(errors,[]);
  console.log("PASS hybrid director: simulated AI, mixed/manual shots, timing, preflight, one click, retry, invalid AI, reload, mobile, export/import, T8, resume");
}

async function main() {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const comfy = "http://127.0.0.1:" + mock.address().port;
  fs.writeFileSync(path.join(temp,"config.json"),JSON.stringify({
    "模型":[{id:"mock-director",url:comfy+"/v1",api_key:"local-integration-fixture",retry_count:0,supports_images:!!assistant}],
    "提示词模板":[{id:"test",name:"测试",system_prompt:"local test"}],"默认模型":"mock-director","默认模板":"test"
  }));
  const base = await fixture.start({errors});
  await testTaskBridge(base,comfy);
  browser = await chromium.launch({executablePath:process.env.TEST_CHROMIUM || undefined,args:["--disable-gpu"]});
  page = await browser.newPage({viewport:{width:1440,height:1070}});
  page.on("pageerror", e=>errors.push(e.message));
  page.on("response", async res=>{if (res.status() >= 400) console.error(res.url(),(await res.text()).slice(0,500));});
  page.setDefaultTimeout(15000);
  await page.addInitScript(url => {
    const key = "minimax-h3-workstation-settings-v2";
    if (!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify({comfyUrl:url,mode:"ref2va",teMode:"4-step LoRA"}));
  },comfy);
  await page.route("**/api/**", route => {
    const req = route.request();
    const u = new URL(req.url());
    if (assistant && u.origin===base && ["/api/assistant/chat","/api/assistant/cancel","/api/assistant/director-plan","/api/ai-settings"].includes(u.pathname)) return route.continue();
    if (u.origin===base && ["/api/ai-config","/api/director/plan"].includes(u.pathname)) return route.continue();
    const dest = u.searchParams.get("comfy") || (req.method() === "POST" && req.headers()["content-type"]?.includes("application/json") ? req.postDataJSON()?.comfyUrl : null);
    if (u.origin === base && dest === comfy && !u.pathname.startsWith("/api/lora-library")) return route.continue();
    if (u.pathname === "/api/lora-library") return route.fulfill({json:{items:inventory.loras.map((name,i)=>({id:"lora"+i,name,title:name,folder:"",tags:[]}))}});
    return route.fulfill({json:{configured:false,items:[],models:[],templates:[]}});
  });
  await page.goto(base);
  await page.waitForFunction(()=>/已发现|失败/.test(document.querySelector("#modelScanStatus").textContent));
  assert.doesNotMatch(await page.locator("#modelScanStatus").textContent(),/失败/);
  assert.equal(await page.locator("#videoVae").inputValue(),"minimax_h3_video_vae_int8_convrot.safetensors");
  assert.equal(await page.locator("#audioVae").inputValue(),"minimax_h3_audio_vae_fp32.safetensors");
  if (process.env.SEED_ONLY) return testSeamless(base);
  await page.locator("details:has(#teEnabled) > summary").click();
  assert.match(await page.locator("#teStatus").textContent(),/待验证/);
  await page.locator("#steps").fill("8");
  await page.locator("#loraLoader").selectOption("official");
  await page.locator("#promptInput").fill("workflow fixture");
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 512;
    return canvas.toDataURL().split(",")[1];
  });
  imageData = Buffer.from(png,"base64");
  if (assistant) return assistant.test({page,base,errors,prompts,uploads,h3Uploads,inventory,imageData,comfy,mockQuestions});
  if (process.env.HYBRID_ONLY) return testHybrid(base);
  await page.locator("#referenceImagesInput").setInputFiles({name:"test.png",mimeType:"image/png",buffer:Buffer.from(png,"base64")});
  await page.locator("#generateButton").click();
  await page.locator('[data-task-id="mock-2"] [data-status="success"]').waitFor();
  assert.equal(prompts.length,2);
  const [first, retry] = prompts;
  assert.equal(first["168"].inputs.mode,"4-step LoRA");
  assert.equal(first["167"].class_type,"LoraLoaderModelOnly");
  assert.equal(first["167"].inputs.lora_name,turbo);
  delete first["168"];
  first["124"].inputs.model = first["126"].inputs.model = ["167",0];
  assert.deepEqual(retry,first);
  assert.equal(retry["124"].inputs.steps,8);
  assert.match(await page.locator(".task-message").textContent(),/跳过加速/);
  assert.equal(await page.locator("#teControl").isDisabled(),true);
  await page.locator("#testConnectionButton").click();
  await page.locator("#teReset").waitFor();
  await page.locator("#teReset").click();
  await page.waitForFunction(()=>!document.querySelector("#teControl").disabled);
  await page.locator('label:has(#teEnabled) .switch-track').click();
  assert.equal(await page.locator("#teMode").isDisabled(),true);
  await page.locator("#steps").fill("12");
  await page.locator("#generateButton").click();
  await page.locator('[data-task-id="mock-3"] [data-status="success"]').waitFor();
  assert.equal(prompts.length,3);
  assert.equal(prompts[2]["168"],undefined);
  assert.equal(prompts[2]["124"].inputs.steps,12);
  assert.equal(await page.locator('[data-task-id="mock-3"] .task-elapsed').textContent(),"排队 5 秒 · 执行 9 分 50 秒");
  assert.match(await page.locator('[data-task-id="mock-3"] .task-params').textContent(),/12 步.*种子 .*TE-Speed 关/);
  assert.equal(h3Uploads.length,2);
  assert.notEqual(h3Uploads[0].name,h3Uploads[1].name);
  assert.ok(submissions.every(s=>/^h3ws-[a-f0-9]{32}$/.test(s.client_id)));
  assert.equal(new Set(submissions.map(s=>s.client_id)).size,3);
  // Debug must also work when the template's TE-Speed and LoRA nodes were removed.
  for (const [mode, keyword] of [["ref2va","全能参考"],["t2v","文生视频"],["director","长视频导演台"]]) {
    const config = {mode,workflowFile:fs.readdirSync(path.join(temp,"workflows")).find(f=>f.includes(keyword)),steps:8,
      teEnabled:false,loras:[],referenceImages:["test.png"],seed:123,aspectRatio:"16:9",duration:8,
      prompt:"fixture",samplerName:"res_multistep",directorGlobalPrompt:"fixture",
      directorSegments:[{duration:8,prompt:""}],directorImages:[],directorVideos:[],directorAudios:[]};
    const response = await fetch(base+"/api/debug-workflow", {method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({comfyUrl:comfy,config})});
    const debug = await response.json();
    assert.ok(response.ok,debug.error);
    assert.equal(debug.teEnabled,false);
    assert.equal(debug.steps,8);
    assert.deepEqual(debug.schedulerModel,debug.consumerModel);
    assert.equal(debug.loraLoader,null);
    assert.equal(prompts.length,3);
  }
  await page.reload();
  await page.waitForFunction(()=>document.querySelector("#modelScanStatus").textContent.includes("已发现"));
  assert.equal(await page.locator("#teEnabled").isChecked(),false);
  assert.equal(await page.locator("#loraLoader").inputValue(),"official");
  await page.setViewportSize({width:390,height:844});
  await page.locator("details:has(#teEnabled) > summary").click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth + 1),true);
  await page.setViewportSize({width:1440,height:1010});
  const screenshot = async (file) => {
    if (process.env.TEST_ARTIFACTS) await page.screenshot({path:path.join(process.env.TEST_ARTIFACTS,file)});
  };
  const choose = async studio => {
    await page.locator(`[data-workspace="${studio}"]`).click();
    await page.locator(`body[data-studio="${studio}"]`).waitFor();
  };
  const submitImage = async id => {
    const plan = page.waitForResponse(r=>r.url() === base + "/api/preflight");
    await page.locator("#qGenerate").click();
    const result = await (await plan).json();
    assert.equal(result.preflightOnly,true,result.error);
    await page.locator(`[data-task-id="mock-${id}"] [data-status="success"]`).waitFor();
    assert.equal(prompts.length,id);
    return prompts.at(-1);
  };
  await page.locator("#promptInput").fill("H3 草稿");
  await choose("qwen");
  assert.equal(await page.locator(".brand-mark").innerText(),"Qwen");
  assert.equal(await page.locator("#generateButton").isVisible(),false);
  assert.equal(await page.locator("#qStatus").getAttribute("data-ready"),"true");
  assert.equal(await page.locator(".task-card").count(),0);
  assert.equal(await page.locator(".lora-row").count(),0);
  assert.equal(await page.locator("#qSteps").inputValue(),"12");
  assert.equal(await page.locator("#qDimensions").textContent(),"1920 × 1088");
  await page.locator('#qRatios [data-ratio^="3:4"]').click();
  assert.equal(await page.locator("#qDimensions").textContent(),"1248 × 1664");
  await page.locator('#qRatios [data-ratio^="16:9"]').click();
  await page.locator("#qPrompt").fill("晨光下的竹林");
  await page.locator("#qSeed").fill("0");
  await page.locator("#qNegativeToggle").click();
  await page.locator("#qNegativePrompt").fill("文字");
  await page.locator("#addLoraButton").click();
  const loras = page.locator(".lora-row");
  assert.equal(await loras.first().locator("select").inputValue(),qLoRAs[0]);
  await loras.first().locator('.model-strength [type="number"]').fill("0.75");
  await loras.first().locator(".q-clip-strength input").fill("0");
  await page.locator("#openLoraLibrary").click();
  await page.locator('#llBrowser .ll-card[data-id="lora2"] .ll-add').click();
  await page.keyboard.press("Escape");
  assert.equal(await loras.count(),2);
  await loras.last().locator('input[type="checkbox"]').uncheck();
  await choose("h3");
  assert.equal(await page.locator(".brand-mark").innerText(),"H3");
  assert.equal(await page.locator("#promptInput").inputValue(),"H3 草稿");
  assert.equal(await loras.count(),1);
  assert.equal(await loras.first().locator("select").inputValue(),turbo);
  assert.equal(await page.locator(".task-card").count(),2);
  await choose("qwen");
  assert.equal(await page.locator("#qPrompt").inputValue(),"晨光下的竹林");
  const text = await submitImage(4);
  assert.equal(text["459:458"].inputs.seed,0);
  assert.equal(text["459:458"].inputs.steps,12);
  assert.equal(text["459:474"].inputs.negative_prompt,"文字");
  assert.equal(text["470"],undefined);
  const stack = text["459:479"].inputs.loras.__value__;
  assert.deepEqual(stack.map(l=>[l.name,l.strength,l.clipStrength]),[[qLoRAs[0],0.75,0]]);
  assert.deepEqual(text["459:474"].inputs.clip,["459:479",1]);
  await page.locator(".q-preview").click();
  assert.equal(await page.locator("#qCompare").isVisible(),false);
  await page.keyboard.press("Escape");

  await page.locator('[data-image-mode="qwen-edit"]').click();
  await page.locator("#qGenerate").click();
  await page.getByText("请先添加参考图，再提交图片编辑。").waitFor();
  assert.equal(prompts.length,4);
  const images = ["one.png","two.png"].map(name=>({name,mimeType:"image/png",buffer:imageData}));
  await page.locator("#qFiles").setInputFiles(images);
  await page.locator("#qDimensions").getByText("1024 × 1024").waitFor();
  await page.locator('#qThumbs [aria-label="前移图 2"]').click();
  assert.equal(await page.locator("#qThumbs img").first().getAttribute("alt"),"two.png");
  await page.locator("#qResolution").fill("0");
  assert.equal(await page.locator("#qDimensions").textContent(),"512 × 512");
  await page.locator("#qSteps").fill("8");
  await page.locator("#qCfg").fill("1.2");
  await page.locator(".q-sampling summary").click();
  await page.locator("#qSampler").selectOption("heun");
  await page.locator("#qScheduler").selectOption("beta");
  await page.locator("#qLoraLoader").selectOption("official");
  await loras.last().locator('input[type="checkbox"]').check();
  const edit = await submitImage(5);
  assert.equal(edit["459:458"].inputs.steps,8);
  assert.equal(edit["459:458"].inputs.cfg,1.2);
  assert.equal(edit["459:458"].inputs.sampler_name,"heun");
  assert.equal(edit["459:458"].inputs.scheduler,"beta");
  assert.equal(edit["459:468"].inputs.switch,false);
  assert.equal(edit["459:474"].inputs.resolution,0);
  assert.equal(edit["470"].inputs.image,"edits/1.png");
  assert.equal(edit["470_2"].inputs.image,"edits/2.png");
  assert.deepEqual(edit["459:474"].inputs["images.image_2"],["470_2",0]);
  assert.equal(edit["459:479"].class_type,"LoraLoader");
  assert.equal(edit["459:479"].inputs.strength_clip,0);
  assert.deepEqual(edit["459:479_lora_1"].inputs.clip,["459:479",1]);
  assert.deepEqual(edit["459:469"].inputs.model,["459:479_lora_1",0]);
  assert.ok(uploads.every(body=>body.includes('name="overwrite"') && body.includes("false") && body.includes('filename="qwen-')));
  await page.locator(".q-preview").first().click();
  await page.locator("#qCompare").click();
  await page.waitForFunction(()=>document.querySelector("#qFull").naturalWidth===512 && document.querySelector("#qFull").src.includes("type=input"));
  assert.equal(await page.locator("#qDownload").getAttribute("download"),"picture-5.png");
  await page.locator("#qClose").click();

  for (const size of [1440,1060,820,390,320]) {
    await page.setViewportSize({width:size,height:900});
    await page.evaluate(()=>window.scrollTo(0,0));
    await screenshot("qwen-sim-" + size + ".png");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth + 1), true, "page overflow " + size);
    if (size > 1050) assert.equal(await page.evaluate(() => {
      const last = document.querySelector(".task-list .task-card:last-child");
      return last.getBoundingClientRect().bottom < document.querySelector(".q-status").getBoundingClientRect().top;
    }),true,"gallery overlapping self-check at " + size);
    assert.equal(await page.locator(".lora-row").first().evaluate(el=>el.scrollWidth <= el.clientWidth+1),true,"LoRA overflow " + size);
  }
  await page.setViewportSize({width:1280,height:910});
  await page.reload();
  await page.locator('#qStatus[data-ready="true"]').waitFor();
  assert.equal(await page.locator("#qPrompt").inputValue(),"晨光下的竹林");
  assert.equal(await page.locator("#qSteps").inputValue(),"8");
  assert.equal(await page.locator("#qThumbs li").count(),0);
  assert.equal(await loras.count(),2);
  assert.equal(await page.locator(".q-preview").count(),2);
  await page.locator('[data-image-mode="qwen-t2i"]').click();
  await page.locator('#qRatios [data-ratio^="1:1"]').click();
  for (const row of await loras.all()) await row.locator('input[type="checkbox"]').uncheck();
  // A stale preflight response must never be sent on to ComfyUI.
  await page.route("**/api/preflight",async route=>{
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({response,json:{...body,steps:body.steps + 1}});
  },{times:1});
  await page.locator("#qGenerate").click();
  await page.getByText(/预检结果与本次图像配置不一致/).waitFor();
  assert.equal(prompts.length,5);
  const plain = await submitImage(6);
  assert.equal(plain["459:479"],undefined);
  assert.equal(plain["13"].inputs.aspect_ratio,"1:1 (Square)");
  assert.deepEqual(plain["459:474"].inputs.clip,["459:453",0]);
  await page.locator("#qPrompt").fill("new draft");
  await page.locator('[data-task-id="mock-5"]').getByRole("button",{name:"复用参数"}).click();
  assert.equal(await page.locator("#qPrompt").inputValue(),"晨光下的竹林");
  assert.equal(await page.locator("#qSeed").inputValue(),"0");
  assert.equal(await page.locator("#qSteps").inputValue(),"8");
  assert.equal(await page.locator("#qResolution").inputValue(),"0");
  assert.equal(await page.locator("#qLoraLoader").inputValue(),"official");
  assert.equal(await loras.first().locator(".q-clip-strength input").inputValue(),"0");
  assert.equal(await loras.last().locator('input[type="checkbox"]').isChecked(),true);
  const transfer = async target => {
    await page.locator('[data-task-id="mock-6"] select[aria-label="使用这张图片"]').selectOption(target);
    if (target !== "edit") await page.locator('body[data-studio="h3"]').waitFor();
  };
  await transfer("edit");
  await page.locator('#qThumbs img[alt="picture-6.png"]').waitFor();
  assert.equal(await page.locator("#qThumbs img").count(),1);
  for (const [target,mode,field] of [["i2v","i2v","#firstFramePreview"],["last","flf2v","#lastFramePreview"],
                                     ["first","flf2v","#firstFramePreview"],["ref2va","ref2va","#referenceImagesList img"]]) {
    if (target === "first") page.once("dialog", dialog=>dialog.accept());
    await transfer(target);
    assert.equal(await page.locator("#modeControl .active").getAttribute("data-mode"),mode);
    await page.waitForFunction(s=>document.querySelector(s)?.naturalWidth===512,field);
    assert.equal(await page.locator("#promptInput").inputValue(),"H3 草稿");
    await choose("qwen");
  }
  assert.equal(prompts.length,6);
  assert.equal(h3Uploads.length,2);
  console.log("PASS Qwen restore and output → edit, first, last, image and multi-reference, no auto-submit");
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#clearTasksButton").click();
  assert.equal(await page.locator(".task-card").count(),0);
  await choose("h3");
  assert.equal(await page.locator(".task-card").count(),2);
  assert.equal(await page.locator("#steps").inputValue(),"12");
  assert.equal(prompts.length,6);
  // A completed job must restore its captured parameters and prompt, leaving media and the queue alone.
  const oldJob = page.locator('[data-task-id="mock-3"]');
  await oldJob.getByRole("button",{name:"复用参数"}).click();
  assert.equal(await page.locator("#promptInput").inputValue(),"workflow fixture");
  assert.equal(await page.locator("#steps").inputValue(),"12");
  const old = await page.evaluate(()=>JSON.parse(localStorage.getItem("minimax-h3-workstation-tasks-v2"))[0]);
  assert.equal(await page.locator("#seed").inputValue(),String(old.seed));
  assert.equal("referenceImages" in old.recipe,false);
  const presetMenu = page.locator("#h3Preset");
  const presetOptions = presetMenu.locator("option");
  assert.deepEqual(await presetOptions.allTextContents(), ["暂无已保存预设"]);
  assert.equal(await presetMenu.isDisabled(),true);
  assert.equal(await page.locator("#applyPreset").isDisabled(),true);
  assert.equal(await page.locator("#deletePreset").isDisabled(),true);
  page.once("dialog",dialog=>dialog.accept("已验证方案"));
  await page.locator("#savePreset").click();
  const saved = await page.evaluate(()=>localStorage.getItem("minimax-h3-presets-v1"));
  assert.doesNotMatch(saved,/workflow fixture|test\.png|picture-6|h3-\d/);
  assert.deepEqual(await presetOptions.allTextContents(), ["选择参数预设","已验证方案"]);
  assert.equal(await presetMenu.isEnabled(),true);
  assert.equal(await presetMenu.inputValue(),"0");
  await page.locator("#promptInput").fill("保持这个提示词");
  await page.locator("details:has(#teEnabled)").evaluate(e=>e.open=true);
  await page.locator("#seed").fill("42");
  await page.locator("#steps").fill("8");
  await presetMenu.selectOption("");
  assert.equal(await page.locator("#applyPreset").isDisabled(),true);
  assert.equal(await page.locator("#deletePreset").isDisabled(),true);
  await presetMenu.selectOption("0");
  await page.locator("#applyPreset").click();
  assert.equal(await page.locator("#seed").inputValue(),String(old.seed));
  assert.equal(await page.locator("#promptInput").inputValue(),"保持这个提示词");
  assert.equal(await page.locator("#referenceImagesList img").count(),1);
  assert.equal(await page.locator("#teEnabled").isChecked(),false);
  assert.equal(await page.locator("#steps").inputValue(),"12");
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#deletePreset").click();
  assert.deepEqual(await presetOptions.allTextContents(), ["暂无已保存预设"]);
  assert.equal(await presetMenu.isDisabled(),true);
  assert.equal(await page.locator("#applyPreset").isDisabled(),true);
  assert.equal(await page.locator("#deletePreset").isDisabled(),true);
  assert.equal(prompts.length,6);
  console.log("PASS H3 task restore, parameter-only presets, seed, dimensions and steps");

  await page.locator('[data-mode="flf2v"]').click();
  await page.locator("#aspectRatio").selectOption("9:16 (Portrait Widescreen)");
  await page.locator("#durationNumber").fill("8");
  await page.locator("#megapixels").fill("0.7");
  const media = {name:"image.png",mimeType:"image/png",buffer:imageData};
  await page.locator("#firstFrameInput").setInputFiles(media);
  await page.locator("#lastFrameInput").setInputFiles(media);
  await page.locator("details:has(#teEnabled) > summary").evaluate(e=>e.parentNode.open=true);
  await page.locator("#seed").fill("0");
  await page.locator("#steps").fill("8");
  await page.route("**/api/preflight",async route=>{
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({response,json:{...body,steps:body.steps + 1}});
  },{times:1});
  await page.locator("#generateButton").click();
  await page.getByText(/预检结果与视频参数不一致/).waitFor();
  assert.equal(prompts.length,6);
  assert.equal(h3Uploads.length,4);
  const rejectedFiles = h3Uploads.splice(2,2);
  await page.locator("#generateButton").click();
  const liveCard = page.locator('[data-task-id="mock-7"]');
  await liveCard.getByText(/排第 1 位/).waitFor();
  queue.queue_running = queue.queue_pending.splice(0);
  await liveCard.locator('[data-status="running"]').waitFor();
  const client = submissions[6].client_id;
  for(let n=0;n<60 && !observedClients.includes(client);n++) await delay(100);
  assert.equal(observedClients.at(-1),client);
  const send = (type, node, rest={}) => testSocket.send(JSON.stringify({type,data:{node,prompt_id:"mock-7",...rest}}));
  send("progress","105:14",{value:3,max:8});
  send("progress","105:14",{value:6,max:8,prompt_id:"other"});
  await liveCard.getByText(/采样 · 3 \/ 8 步 · 38%/).waitFor();
  assert.equal(await liveCard.locator(".progress-track span").evaluate(e=>e.style.width),"38%");
  assert.equal(await liveCard.getByRole("button",{name:"停止任务"}).isEnabled(),true);
  await screenshot("h3-live.png");
  send("executing","105:10");
  await liveCard.getByText(/解码画面/).waitFor();
  assert.equal(await liveCard.locator(".progress-track.indeterminate").count(),1);
  queue.queue_running = [];
  await liveCard.locator('[data-status="success"]').waitFor();
  assert.equal(await liveCard.locator(".task-elapsed").textContent(),"排队 5 秒 · 执行 9 分 50 秒");
  console.log("PASS browser queue position → live sampler → VAE decode → ComfyUI execution timing");
  const flf = prompts[6];
  assert.equal(flf["114"].inputs.image,h3Uploads[2].name);
  assert.equal(flf["134"].inputs.image,h3Uploads[3].name);
  assert.notEqual(flf["114"].inputs.image,flf["134"].inputs.image);
  assert.ok(rejectedFiles.every(row=>!h3Uploads.some(sent=>sent.name===row.name)));
  assert.equal(flf["105:15"].inputs.noise_seed,0);
  assert.equal(flf["115"].inputs.multiple,32);
  assert.equal(h3Uploads.length,4);
  assert.match(await page.locator("#h3Dimensions").textContent(),/640 × 1152.*192 帧.*8 步/);
  await page.locator('[data-mode="t2v"]').click();
  await page.locator("#generateButton").click();
  await page.locator('[data-task-id="mock-8"] [data-status="success"]').waitFor();
  assert.equal(h3Uploads.length,4);
  await page.locator('[data-mode="i2v"]').click();
  await page.locator("#generateButton").click();
  await page.locator('[data-task-id="mock-9"] [data-status="success"]').waitFor();
  assert.equal(h3Uploads.length,5);
  assert.equal(prompts[8]["114"].inputs.image,h3Uploads[4].name);
  await page.locator('[data-mode="director"]').click();
  await page.locator("#referenceImagesInput").setInputFiles([media,media]);
  await page.locator("#directorPanel").evaluate(e=>e.open=true);
  await page.locator("#classicMode").click();
  const boxes=page.locator("#segmentList .segment-material-option input");
  await page.waitForFunction(()=>document.querySelectorAll("#segmentList .segment-material-option input").length===3);
  assert.deepEqual(await boxes.evaluateAll(items=>items.map(el=>el.value)),["picture-6.png","image.png","image (2).png"]);
  await boxes.nth(0).uncheck();
  await boxes.nth(1).uncheck();
  await page.locator("#segmentList input[type=number]").fill("8");
  await page.locator("#promptInput").fill("");
  await page.locator("#segmentList textarea").fill("分段独立提示词");
  assert.match(await page.locator("#h3Dimensions").textContent(),/640 × 1144.*192 帧/);
  await page.locator("#generateButton").click();
  await page.locator('[data-task-id="mock-10"] [data-status="success"]').waitFor();
  const director = prompts[9];
  assert.equal(director["18"].inputs.multiple,8);
  const timeline=JSON.parse(director["7"].inputs.timeline_data);
  assert.equal(timeline.images.length,3);
  assert.deepEqual(timeline.segmentConfig.segments[0].images,["ref3"]);
  assert.equal(timeline.segmentConfig.segments[0].prompt,"分段独立提示词");
  assert.equal(timeline.images[2].file,"minimax_h3_timeline_director/"+h3Uploads[7].name);
  assert.equal(h3Uploads.length,8);
  assert.equal(new Set(h3Uploads.map(row=>row.name)).size,h3Uploads.length);
  assert.ok(h3Uploads.every(row=>/^h3-\d+-\d+-\d+-\d+\.png$/.test(row.name) && row.overwrite==="false"));
  assert.ok(await page.locator("#toastRegion .toast").count()<=2);
  await page.locator("#toastRegion .toast").evaluateAll(nodes=>nodes.forEach(node=>node.remove()));
  for (const size of [1440,390,320]) {
    await page.setViewportSize({width:size,height:900});
    await page.evaluate(()=>{window.scrollTo(0,0);document.querySelector("#modeControl").scrollIntoView({block:"start"})});
    await screenshot("h3-sim-"+size+".png");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1),true,"H3 overflow "+size);
  }
  // Only the fixture sees these placeholder bytes. Verify the final API links independently of the UI labels.
  await page.setViewportSize({width:1440,height:1000});
  await page.locator('[data-mode="ref2va"]').click();
  await page.locator("#promptInput").fill("测试同名音视频素材");
  const mediaUploadsStart = h3Uploads.length;
  const mockFiles = (name, mimeType) => [1,2].map(index=>({name,mimeType,buffer:Buffer.from([index])}));
  await page.locator("#referenceVideosInput").setInputFiles(mockFiles("same.mp4","video/mp4"));
  await page.waitForFunction(()=>document.querySelectorAll("#referenceVideosList .reference-file-item").length===2);
  await page.locator("#referenceAudiosInput").setInputFiles(mockFiles("same.wav","audio/wav"));
  await page.waitForFunction(()=>document.querySelectorAll("#referenceAudiosList .reference-file-item").length===2);
  await page.locator("#generateButton").click();
  await page.locator('[data-task-id="mock-11"] [data-status="success"]').waitFor();
  const refs=prompts[10], refInputs=refs["136"].inputs;
  const uploaded=h3Uploads.slice(mediaUploadsStart);
  assert.equal(uploaded.length,7);
  assert.equal(new Set(uploaded.map(row=>row.name)).size,7);
  assert.ok(uploaded.every(row=>row.overwrite==="false"));
  for(const [field,key,index] of [["ref_videos.ref_video_","video",3],["ref_audios.ref_audio_","audio",5]]) {
    for(let i=0;i<2;i++) {
      const node=refs[refInputs[field+i][0]];
      assert.equal(node.inputs[key],uploaded[index+i].name);
      assert.equal(node.inputs[key].endsWith(key==="audio"?".wav":".mp4"),true);
    }
  }
  assert.deepEqual(refs["130"].inputs.audio,["121",0]);
  assert.equal(refs["121"].class_type,"VAEDecodeAudio");
  const toolsTest=await page.evaluate(async()=>{
    const {applyLiveProgress,elapsedLabel,executionTiming,mapSegmentFiles}=await import("/assets/task-tools.js");
    const task={id:"mine",steps:8,status:"queued",message:"untouched"};
    const wrong=applyLiveProgress(task,{promptId:"other",status:"running",source:"websocket",nodeType:"SamplerCustomAdvanced",value:1,max:8});
    const ignored=task.message;
    applyLiveProgress(task,{promptId:"mine",status:"running",source:"queue",nodeType:"SamplerCustomAdvanced",value:6,max:8});
    const fallback=task.message, progress=task.progress;
    const timing=executionTiming({status:{messages:[["execution_start",{timestamp:2500}],["execution_error",{timestamp:3500}]]}});
    const estimated=elapsedLabel({elapsedMs:122000,finishedAt:100000,status:"success"});
    const mapped=mapSegmentFiles([{imageNames:null,audioNames:["same (2).wav"]},{imageNames:[],audioNames:[]}],
      {images:[{name:"x.png"}],audios:[{name:"same.wav"},{name:"same (2).wav"}]},
      {directorImages:[{file:"dir/i.png"}],directorAudios:[{file:"dir/a.wav"},{file:"dir/b.wav"}]});
    return {wrong,ignored,fallback,progress,timing,estimated,mapped};
  });
  assert.equal(toolsTest.wrong,false);
  assert.equal(toolsTest.ignored,"untouched");
  assert.match(toolsTest.fallback,/等待连接实时进度/);
  assert.equal(toolsTest.progress,null);
  assert.equal(toolsTest.timing.executionMs,1000);
  assert.equal(toolsTest.timing.queueMs,null);
  assert.equal(toolsTest.estimated,"总计约 2 分 02 秒");
  assert.deepEqual(toolsTest.mapped,[{imageNames:null,audioNames:["b.wav"]},{imageNames:[],audioNames:[]}]);
  console.log("PASS same-name audio/video, audio link, selection filters, disconnected progress and estimated timing");
  // Changing the server while a preflight is in flight must never send a job to either address.
  const moveDuringCheck = async () => {
    await page.route("**/api/preflight",async route=>{
      const response=await route.fetch();
      await page.locator("#comfyUrl").evaluate(e=>{e.value="http://127.0.0.1:1"});
      await route.fulfill({response});
    },{times:1});
  };
  const resetAddress = () => page.locator("#comfyUrl").evaluate((e,old)=>{e.value=old},comfy);
  await page.locator('[data-mode="t2v"]').click();
  await moveDuringCheck();
  await page.locator("#generateButton").click();
  await page.getByText(/ComfyUI 地址已改变/).waitFor();
  assert.equal(prompts.length,11);
  await resetAddress();
  await page.locator("#toastRegion .toast").evaluateAll(nodes=>nodes.forEach(node=>node.remove()));
  await choose("qwen");
  await page.locator('[data-image-mode="qwen-t2i"]').click();
  await moveDuringCheck();
  await page.locator("#qGenerate").click();
  await page.getByText(/ComfyUI 地址已改变/).waitFor();
  assert.equal(prompts.length,11);
  await resetAddress();
  console.log("PASS H3 and Qwen destination changes prevent submission");
  await choose("h3");
  await testSeamless(base);
  await testHybrid(base);
  console.log("PASS same-name files, per-mode upload isolation, director selection and all H3 modes");
  console.log("PASS Qwen 2.1 browser → preflight → simulated ComfyUI: switching, image/edit, LoRA + CLIP, history, compare, mobile");
  assert.deepEqual(errors,[]);
  console.log("PASS browser + server: Ref2VA automatic retry, official Turbo, 8/12 steps, reset, manual off, reload, mobile");
}
main().catch(async error => {
  console.error(error, errors, "mock submissions", prompts.length);
  if (page && process.env.TEST_ARTIFACTS) await page.screenshot({path:path.join(process.env.TEST_ARTIFACTS,"qwen-fail.png")}).catch(()=>{});
  if (page) console.error(await page.locator("#toastRegion, #teStatus, #modelScanStatus, .task-message, #qStatus, #qChecks").allTextContents().catch(()=>[]));
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close();
  await fixture.close();
  for (const client of watchServer.clients) client.terminate();
  watchServer.close();
  mock.close();
});
