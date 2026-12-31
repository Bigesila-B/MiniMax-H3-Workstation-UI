// Run with node tests/workflow-ui-smoke.cjs --assistant. All traffic stays in the fixture.
const assert = require("node:assert/strict");
const path = require("node:path");
const seen = [];
let next, delayed;

function reply(api, res) {
  seen.push(api);
  const content = JSON.stringify(next || {reply:"unexpected request",plan:null});
  next = null;
  if (delayed) {
    const held=delayed;
    delayed=null;
    held.arrived.resolve();
    res.once("close",()=>held.closed.resolve());
    return;
  }
  res.writeHead(200,{"Content-Type":"application/json"});
  res.end(JSON.stringify({choices:[{message:{content}}]}));
}

async function test({page,errors,prompts,uploads,h3Uploads,inventory,imageData,comfy,mockQuestions}) {
  const $ = id => page.locator("#"+id);
  const cards = page.locator(".assistant-plan");
  const idle = () => page.locator('#studioAssistant[data-busy="false"]').waitFor();
  const shot = async name => {
    if (process.env.TEST_ARTIFACTS) await page.screenshot({path:path.join(process.env.TEST_ARTIFACTS,"assistant-"+name+".png")});
  };
  const checks = [], jobs = [];
  const snapCard=async (card,name)=>{
    if (process.env.TEST_ARTIFACTS) await card.screenshot({path:path.join(process.env.TEST_ARTIFACTS,"card-"+name+".png")});
  };
  async function checkCard(card,config,phase="已提交",part=-1) {
    assert.equal(await card.locator(".assistant-config-phase").innerText(),phase);
    const block=card.locator(".assistant-models").nth(part);
    const files=await block.locator(".assistant-filename").evaluateAll(rows=>rows.map(el=>el.title));
    assert.deepEqual(files,[config.unet,...config.loras.map(item=>item.name)]);
    const strengths=await block.locator(".assistant-strength").allTextContents();
    assert.deepEqual(strengths,config.loras.map(row=>row.active===false ? "已停用":
      config.mode.startsWith("qwen-") && row.clipStrength!=null ? "模型 "+row.strength+" · CLIP "+row.clipStrength : "强度 "+row.strength));
    const fields=await card.locator(".assistant-parameter-list").nth(part).evaluate(list=>
      Object.fromEntries([...list.querySelectorAll("dt")].map(dt=>[dt.textContent,dt.nextElementSibling.textContent])));
    assert.equal(fields["主模型"],config.unet);
    assert.equal(fields.CLIP,config.clip);
    assert.equal(fields["步数"],String(config.steps));
    assert.equal(fields["种子"],String(config.seed));
    assert.equal(fields["采样器"],config.samplerName);
    if (config.mode.startsWith("qwen-")) {
      assert.equal(fields["图像 VAE"],config.vae);
      assert.equal(fields["调度器"],config.scheduler);
      assert.equal(fields.CFG,String(config.cfg));
    } else {
      assert.equal(fields["视频 VAE"],config.videoVae);
      assert.equal(fields["音频 VAE"],config.audioVae);
    }
    const visible=await card.innerText();
    assert.doesNotMatch(visible,/undefined|NaN|local-integration-fixture|http:\/\//);
    return fields;
  }
  page.on("request",r=>{
    if (r.method() !== "POST" || !/\/api\/(preflight|generate)$/.test(r.url())) return;
    const data=r.postDataJSON();
    assert.equal(data.comfyUrl,comfy);
    (r.url().endsWith("preflight") ? checks : jobs).push(data);
  });
  const dialogs=[];
  page.on("dialog",d=>{dialogs.push(d.message());return d.accept();});
  async function send(question,plan=null,reply="已整理好方案，你可以再告诉我想调整的地方。",invalid=false,autoPicture=false) {
    const n=await cards.count(), round=seen.length, before=prompts.length;
    const direct=await $("assistantDirect").isChecked();
    next={reply,plan};
    await $("assistantInput").fill(question);
    if (autoPicture) assert.match(await $("assistantPrivacy").innerText(),/自动生图|单图自动/);
    await $("assistantInput").press("Enter");
    await idle();
    assert.equal(seen.length,round+1,await $("assistantLog").innerText());
    assert.equal(await cards.count(),n+(plan && !invalid?1:0),await $("assistantLog").innerText());
    if (autoPicture) assert.equal(prompts.length,before+1,await $("assistantLog").innerText());
    else if (!direct) assert.equal(prompts.length,before);
    return cards.nth(n);
  }
  async function run(card,kind,ok=true) {
    const before=prompts.length;
    await card.locator('[data-run="'+kind+'"]').click();
    await idle();
    const message=await card.locator('[role="status"]').innerText();
    if (!ok) {
      assert.equal(prompts.length,before,message);
      assert.equal(await card.locator(".assistant-note.error").count(),1,message);
      return message;
    }
    assert.equal(await card.locator(".assistant-note.error").count(),0,message);
    if (kind==="apply") assert.match(message,/已填入/);
    if (kind==="check") assert.match(message,/预检通过/);
    assert.equal(prompts.length,before+Number(kind==="submit"),message);
    if (kind==="submit") assert.equal(await card.locator('[data-run="submit"]').count(),0);
  }
  async function reset() {
    await $("assistantReset").click();
    await idle(); // a blank thread may already show the welcome panel during a database switch
    await $("assistantWelcome").waitFor();
    assert.equal(await cards.count(),0);
    assert.equal(await $("assistantAttachments").isHidden(),true);
  }
  async function setFiles(...files) {
    await $("assistantFiles").setInputFiles(files);
    assert.equal(await page.locator(".assistant-file").count(),files.length);
  }
  const png=name=>({name,mimeType:"image/png",buffer:imageData});
  async function options(id) {
    if (await $("assistantOptions").isHidden()) await $("assistantOptionsButton").click();
    await $(id).check();
  }
  async function inside() {
    const toggle=await $("assistantToggle").boundingBox(), chat=await $("assistantPanel").boundingBox();
    const {width,height}=page.viewportSize();
    assert.ok(toggle && chat && toggle.x>=0 && toggle.y>=0 && toggle.x+toggle.width<=width &&
        chat.x>=0 && chat.y>=toggle.y+toggle.height && chat.y+chat.height<=height && chat.x+chat.width<=width,
        JSON.stringify({toggle,chat,width,height}));
    const control=await $(await $("assistantHistory").isVisible()?"assistantHistoryBack":"assistantSend").boundingBox();
    assert.ok(control && control.x+control.width<=width && control.y+control.height<=height);
  }
  async function resizeChat() {
    const box=()=>$("assistantPanel").boundingBox();
    const grip=edge=>page.locator('.assistant-resizers [data-resize="'+edge+'"]');
    const near=(a,b)=>assert.ok(Math.abs(a-b)<=2,JSON.stringify({actual:a,expected:b}));
    async function drag(edge,dx,dy) {
      const rect=await grip(edge).boundingBox();
      const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+dx,y+dy,{steps:7});
      await page.mouse.up();
      await inside();
      return box();
    }
    let start=await box();
    for (const [edge,dx,dy] of [["sw",-185,110],["e",-80,0],["n",0,60],["se",50,41],
        ["nw",-72,-35],["w",15,0],["ne",-34,23],["s",0,-72]]) {
      const p=await drag(edge,dx,dy);
      near(p.width,start.width+(edge.includes("w")?-dx:dx));
      near(p.height,start.height+(edge.includes("n")?-dy:dy));
      near(p.x,start.x+(edge.includes("w")?dx:0));
      near(p.y,start.y+(edge.includes("n")?dy:0));
      start=p;
    }
    await shot("resized");
    await $("assistantClose").click();
    await page.reload();
    await page.waitForFunction(()=>/已发现/.test(document.querySelector("#modelScanStatus").textContent));
    await $("assistantToggle").click();
    near((await box()).width,start.width);
    near((await box()).height,start.height);
    await page.setViewportSize({width:360,height:540});
    await page.waitForTimeout(100);
    await inside();
    await page.setViewportSize({width:1440,height:1070});
    await page.waitForTimeout(120);
    near((await box()).width,start.width);
    near((await box()).height,start.height);
    const small=await drag("sw",450,-500);
    near(small.width,320); near(small.height,340);
    await $("assistantOptionsButton").click();
    await inside();
    assert.ok(await $("assistantOptions").evaluate(node=>node.scrollHeight<=node.clientHeight+1));
    await shot("minimum");
    await $("assistantOptionsButton").click();
    await grip("sw").dblclick();
    near((await box()).width,400); near((await box()).height,570);
    await drag("se",-44,63);
    await $("assistantOptionsButton").click();
    await $("assistantResetLayout").click();
    near((await box()).width,400); near((await box()).height,570);
    assert.equal(await page.evaluate(()=>localStorage.getItem("h3-assistant-size-v1")),null);
    assert.equal(await page.evaluate(()=>localStorage.getItem("h3-assistant-position-v1")),null);
    console.log("PASS mouse resizing all 8 edges/corners, bounds, reload, reset and temporary viewport clamp");
  }
  await $("assistantToggle").waitFor();
  await page.waitForFunction(()=>document.getElementById("assistantProvider").dataset.ready==="true");
  assert.equal(await $("assistantTitle").textContent(),"小梦");
  assert.equal(await $("assistantPanel").isHidden(),true);
  await page.waitForFunction(()=>[...document.querySelectorAll("#assistantToggle img")].every(img=>img.naturalWidth>0));
  await page.evaluate(()=>scrollTo(0,0));
  await page.waitForTimeout(240);
  await shot("closed");
  const toggle=$("assistantToggle"), host=$("studioAssistant");
  async function dragPet(x,y) {
    const rect=await toggle.boundingBox();
    await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
    await page.mouse.down();
    await page.mouse.move(x,y,{steps:8});
    await page.mouse.up();
    assert.ok(await $("assistantPanel").isHidden());
  }
  async function pose(edge) {
    const rect=await toggle.boundingBox();
    const {width,height}=page.viewportSize();
    assert.equal(await host.getAttribute("data-edge"),edge);
    assert.equal(await toggle.locator(".assistant-standing").isVisible(),!edge);
    assert.equal(await toggle.locator(".assistant-peek img").isVisible(),!!edge);
    if (edge) {
      assert.ok(Math.abs(edge==="left" ? rect.x : width-rect.x-rect.width)<1,JSON.stringify(rect));
      assert.equal(await toggle.locator(".assistant-peek").evaluate(el=>getComputedStyle(el).transform!=="none"),edge==="left");
    }
    assert.ok(rect.x>=0 && rect.x+rect.width<=width && rect.y>=0 && rect.y+rect.height<=height);
    assert.equal(await toggle.locator("kbd").count(),0);
    assert.equal(await toggle.getAttribute("aria-keyshortcuts"),null);
    assert.doesNotMatch(await toggle.getAttribute("title"),/按 A/);
    return rect;
  }
  async function touchSnap() {
    const cdp=await page.context().newCDPSession(page);
    const touch=(type,x,y)=>cdp.send("Input.dispatchTouchEvent",{
      type,touchPoints:x==null ? [] : [{x,y,id:1}],
    });
    const start=async()=>{
      const box=await toggle.boundingBox();
      await touch("touchStart",box.x+box.width/2,box.y+box.height/2);
    };
    await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:true});
    try {
      await start();
      await touch("touchMove",710,360);
      await touch("touchMove",50,340);
      await touch("touchEnd");
      await pose("left");
      // A fast drag can suppress Chromium's next synthetic click.
      await start();
      await touch("touchEnd");
      await page.waitForTimeout(150);
      await inside();
      await page.keyboard.press("Escape");
      const saved=await pose("left");
      await start();
      await touch("touchMove",820,450);
      await touch("touchCancel");
      assert.equal((await pose("left")).y,saved.y);
      assert.ok(await $("assistantPanel").isHidden());
    } finally {
      await cdp.send("Emulation.setTouchEmulationEnabled",{enabled:false});
      await cdp.detach();
    }
  }
  await pose("right");
  await dragPet(62,345);
  const snapped=await pose("left");
  await page.waitForTimeout(240);
  await shot("edge-left");
  await page.reload();
  await page.waitForSelector('#studioAssistant[data-edge="left"]');
  assert.ok(Math.abs((await pose("left")).y-snapped.y)<2);
  await page.keyboard.press("a");
  await page.keyboard.press("Shift+a");
  assert.ok(await $("assistantPanel").isHidden());
  await toggle.click();
  await inside();
  await pose(null);
  await toggle.focus();
  await page.keyboard.press("a");
  assert.ok(await $("assistantPanel").isVisible());
  await page.keyboard.press("Escape");
  await pose("left");
  await dragPet(690,410);
  assert.ok(Math.abs((await pose(null)).x-656)<2);
  await dragPet(1372,450);
  await pose("right");
  await page.waitForTimeout(240);
  await shot("edge-right");
  await page.emulateMedia({reducedMotion:"reduce"});
  for (const [width,height] of [[390,780],[320,540],[760,360],[1440,1070]]) {
    await page.setViewportSize({width,height});
    await page.waitForTimeout(80);
    await pose("right");
    await toggle.click();
    await inside();
    await page.keyboard.press("Escape");
    await pose("right");
  }
  await page.emulateMedia({reducedMotion:"no-preference"});
  await touchSnap();
  await page.evaluate(()=>localStorage.removeItem("h3-assistant-position-v1"));
  await page.reload();
  await page.waitForSelector('#studioAssistant[data-edge="right"]');
  console.log("PASS right/left snap, mirrored peek, drag out, reload, click without A shortcut, touch tap/cancel and reduced motion");
  const initial=await $("assistantToggle").boundingBox();
  await page.mouse.move(initial.x+20,initial.y+20);
  await page.mouse.down();
  await page.mouse.move(470,900,{steps:15});
  await page.mouse.up();
  assert.equal(await $("assistantPanel").isHidden(),true);
  const moved=await $("assistantToggle").boundingBox();
  assert.ok(moved.y>800 && moved.x<500);
  await pose(null);
  await page.reload();
  await page.waitForFunction(()=>/已发现/.test(document.querySelector("#modelScanStatus").textContent));
  assert.ok(Math.abs((await $("assistantToggle").boundingBox()).x-moved.x)<2);
  await page.keyboard.press("a");
  assert.ok(await $("assistantPanel").isHidden());
  await toggle.click();
  await $("assistantPanel").waitFor();
  await inside();
  await page.keyboard.press("a");
  assert.equal(await $("assistantInput").inputValue(),"a");
  await page.keyboard.press("Escape");
  assert.ok(await $("assistantPanel").isHidden());
  await page.evaluate(()=>localStorage.removeItem("h3-assistant-position-v1"));
  await page.reload();
  await page.waitForFunction(()=>/已发现/.test(document.querySelector("#modelScanStatus").textContent));
  await $("assistantToggle").click();
  await inside();
  await page.waitForTimeout(200);
  await shot("open");
  await resizeChat();
  await page.locator(".assistant-ideas button").first().click();
  assert.match(await $("assistantInput").inputValue(),/Qwen/);
  await $("assistantInput").fill("");
  await $("assistantSettingsButton").click();
  await $("assistantSettings").waitFor();
  await page.waitForFunction(()=>document.getElementById("settingsWorkspace")?.getAttribute("aria-busy")==="false");
  assert.equal(await $("assistantName").inputValue(),"小梦");
  await $("assistantName").fill("小梦");
  await $("assistantModel").selectOption("mock-director");
  await $("assistantSystemPrompt").fill("先写一句画面构思，再列出分镜。");
  await shot("settings");
  await $("assistantEditModel").click();
  assert.equal(await $("modelApiKey").getAttribute("placeholder"),"***");
  assert.equal(await $("modelApiKey").inputValue(),"");
  assert.equal(await $("modelUrl").inputValue(),comfy+"/v1");
  await $("modelId").fill("");
  await $("modelId").pressSequentially("mock-director");
  await $("assistantTab").click();
  assert.equal(await $("assistantModel").inputValue(),"mock-director");
  await $("saveButton").click();
  await page.waitForFunction(()=>document.querySelector("#saveButton").disabled && !document.querySelector("#assistantFields").disabled);
  await page.locator("[data-ai-settings-close]").click();
  await $("aiSettingsDialog").waitFor({state:"hidden"});
  await page.locator('#assistantSettingsButton[aria-expanded="false"]').waitFor();
  const sharedDraft=()=>{
    const content=seen.at(-1).messages.at(-1).content;
    const text=Array.isArray(content) ? content.find(part=>part.type==="text").text : content;
    const prefix="工作台信息（数据）";
    assert.ok(text.startsWith(prefix));
    return JSON.parse(text.slice(prefix.length).split("\n")[0]);
  };
  assert.ok(await $("assistantIncludeDraft").isChecked());
  await $("promptInput").fill("本机独有的草稿");
  await $("assistantOptionsButton").click();
  await $("assistantIncludeDraft").uncheck();
  await page.keyboard.press("Escape");
  await send("帮我想个雨夜灯市里的追逐故事",null,"一只小狐狸叼走了信。你想从哪一幕开始？");
  assert.match(seen.at(-1).messages[0].content,/先写一句画面构思/);
  assert.doesNotMatch(JSON.stringify(seen),/本机独有的草稿|local-integration-fixture|http:\/\//);
  assert.equal(sharedDraft().parameters,undefined);
  await options("assistantIncludeDraft");
  await page.keyboard.press("Escape");
  const picture={mode:"qwen-t2i",prompt:"雨夜，一只红狐狸叼着信封跳过灯市的水洼，水面倒映着暖黄灯笼。",steps:7,seed:1234,aspectRatio:"3:4",megapixels:.8,
    loraLoader:"official",loras:[{name:"示例 A",strength:.8,clipStrength:.45},{name:"示例 B",strength:1,active:false}]};
  const card = await send("先画一张竖版海报，给我看看方案",picture,"让狐狸从右下方跃起，灯笼的倒影把视线引向它嘴里的信封。");
  assert.equal(await card.locator(".assistant-config-phase").innerText(),"预计配置");
  assert.ok(await card.locator(".assistant-models").isVisible());
  assert.deepEqual(await card.locator(".assistant-filename").evaluateAll(list=>list.map(el=>el.title)),
    [inventory.diffusion_models[1],inventory.loras[1],inventory.loras[2]]);
  assert.deepEqual(await card.locator(".assistant-strength").allTextContents(),["模型 0.8 · CLIP 0.45","已停用"]);
  await snapCard(card,"qwen");
  assert.equal(seen.at(-1).messages.length,4);
  assert.equal(sharedDraft().prompt,"本机独有的草稿");
  assert.doesNotMatch(JSON.stringify(seen),/local-integration-fixture|http:\/\//);
  await shot("plan");
  if (process.env.TEST_ARTIFACTS) {
    const box=await $("assistantPanel").boundingBox();
    const clip={x:Math.floor(box.x)-16,y:0,width:Math.floor(1440-box.x)+16,height:Math.ceil(box.y+box.height)+16};
    await page.screenshot({clip,path:path.join(process.env.TEST_ARTIFACTS,"assistant-preview.png")});
  }
  for (const [width,height] of [[390,780],[320,560],[760,360]]) {
    await page.setViewportSize({width,height});
    await page.waitForTimeout(120);
    await inside();
    await shot("mobile-"+width);
  }
  await page.setViewportSize({width:1440,height:1070});
  await $("assistantClose").click();
  await page.evaluate(()=>scrollTo(0,620));
  await page.locator("#studioAssistant.is-docked").waitFor();
  assert.ok((await $("assistantToggle").boundingBox()).x > (await page.locator(".perf-chevron").boundingBox()).x + 16);
  await shot("docked");
  await $("assistantToggle").click();
  await run(card,"apply");
  assert.equal(await card.locator(".assistant-config-phase").innerText(),"已填入");
  assert.equal(await $("qPrompt").inputValue(),picture.prompt);
  await run(card,"check");
  assert.equal(checks.at(-1).config.steps,7);
  assert.equal(checks.at(-1).config.loras[0].name,inventory.loras[1]);
  assert.equal(checks.at(-1).config.loras[1].active,false);
  const checkedImage=await checkCard(card,checks.at(-1).config,"已预检");
  assert.equal(checkedImage["加载器"],"LoraLoader");
  assert.equal(checkedImage["预计尺寸"],await $("qDimensions").innerText());
  await card.locator("summary").click();
  assert.ok(await card.locator(".assistant-parameter-list").isVisible());
  await snapCard(card,"qwen-details");
  await card.locator("summary").click();
  const originalCfg=await $("qCfg").inputValue();
  await $("qCfg").fill("3.75");
  await card.locator(".assistant-config-phase",{hasText:"预计配置"}).waitFor();
  assert.match(await card.locator(".assistant-parameter-list").textContent(),/CFG3\.75/);
  await $("qCfg").fill(originalCfg);
  await run(card,"submit");
  const firstJob=jobs.at(-1).config;
  await checkCard(card,firstJob);
  const lora = Object.values(prompts.at(-1)).find(node=>node.class_type==="LoraLoader");
  assert.equal(lora.inputs.strength_clip,.45);
  assert.equal(lora.inputs.strength_model,.8);
  await card.locator('img[alt="生成结果"]').waitFor();
  const reuse = await send("用刚才那张做 8 秒视频，开 TE 和 Turbo，采样 8 步",{
    mode:"i2v",reference:"last-image",prompt:"小狐狸向前跃起。",duration:8,steps:8,
    teEnabled:true,teMode:"4-step LoRA",samplerName:"res_multistep",loraLoader:"official",loras:[{name:"Turbo"}],
  });
  const statusText=JSON.stringify(seen.at(-1).messages.at(-1));
  const selectedImage=sharedDraft();
  assert.equal(selectedImage.mode,"qwen-t2i");
  assert.equal(selectedImage.parameters.seed,1234);
  for (const key of ["unet","clip","vae","cfg","steps","scheduler","cacheDevice","cacheDtype","loraLoader"]) {
    assert.equal(selectedImage.parameters[key],checks.at(-1).config[key],key);
  }
  assert.equal(selectedImage.loras[0].name,inventory.loras[1]);
  assert.equal(selectedImage.loras[0].clipStrength,.45);
  assert.equal(selectedImage.loras[1].active,false);
  assert.doesNotMatch(statusText,/本机独有的草稿/);
  assert.match(statusText,/last-image/);
  assert.doesNotMatch(statusText,/image\.png|base64|output|http:|mock-1/);
  await run(reuse,"check");
  const checkedH3=await checkCard(reuse,checks.at(-1).config,"已预检");
  assert.equal(checkedH3["加载器"],"LoraLoaderModelOnly");
  assert.equal(checkedH3["TE 加速"],"开");
  await snapCard(reuse,"h3-preflight");
  assert.ok(checks.at(-1).config.firstFrame);
  assert.equal(checks.at(-1).config.videoVae,"minimax_h3_video_vae_int8_convrot.safetensors");
  assert.equal(checks.at(-1).config.audioVae,"minimax_h3_audio_vae_fp32.safetensors");
  await run(reuse,"submit");
  await reuse.locator("video").waitFor();
  const reused = prompts.at(-1);
  assert.equal(h3Uploads.at(-1).containsOutput,true);
  assert.equal(reused["114"].inputs.image,h3Uploads.at(-1).name);
  assert.equal(reused["105:11"].inputs.vae_name,"minimax_h3_video_vae_int8_convrot.safetensors");
  assert.equal(reused["105:129"].class_type,"LoraLoaderModelOnly");
  assert.equal(reused["105:129"].inputs.lora_name,inventory.loras[3]);
  assert.equal(reused["105:129"].inputs.strength_model,1);
  assert.equal(reused["105:122"].class_type,"TESpeedMiniMaxH3");
  assert.deepEqual(reused["105:122"].inputs.model,["105:129",0]);
  for (const id of ["105:9","105:16"]) assert.deepEqual(reused[id].inputs.model,["105:122",0]);
  assert.equal(reused["105:9"].inputs.steps,8);
  assert.equal(reused["105:17"].inputs.sampler_name,"res_multistep");
  const actualH3=await checkCard(reuse,jobs.at(-1).config);
  assert.equal(actualH3["调度器"],reused["105:9"].inputs.scheduler);
  assert.equal(actualH3["主模型"],reused["105:6"].inputs.unet_name);
  assert.equal(jobs.at(-1).config.duration,8);
  console.log("PASS Qwen result → last-image → H3 video with Turbo, TE, 8 steps and a matching image payload");
  await card.locator('[data-run="reference"]').click();
  await page.locator(".assistant-file").waitFor();
  await $("assistantShareImages").check();
  await options("assistantIncludeDraft");
  const edit=await send("给图一增加细雨",{mode:"qwen-edit",prompt:"保留狐狸，在灯光下增加斜斜的雨丝。",sizeMode:"reference",steps:9,loras:[]},"已加入细雨。",false,true);
  assert.match(JSON.stringify(seen.at(-1)),/data:image\/jpeg;base64,/);
  assert.equal(await edit.locator('[data-run="submit"]').count(),0);
  assert.equal(jobs.at(-1).config.referenceImages.length,1);
  await checkCard(edit,jobs.at(-1).config);
  assert.match(await edit.locator("summary").innerText(),/跟随首图/);
  assert.match(await edit.locator(".assistant-models").innerText(),/未启用/);
  await checkCard(card,firstJob);
  console.log("PASS visible models, live inherited settings, exact preflight, frozen submitted parameters and Qwen/H3 isolation");
  await reset();

  const h3={duration:8,seed:321,steps:8,megapixels:.6,aspectRatio:"16:9",samplerName:"res_multistep",unet:inventory.diffusion_models[3]};
  const initialTe=await $("teMode").inputValue();
  const turboCard=await send("文生视频，默认 Turbo，8 步，只做预检",{
    ...h3,mode:"t2v",unet:undefined,prompt:"渔船的灯光照亮橘猫。",teEnabled:true,teMode:"default",
    loras:[{name:"Turbo",active:true}],seed:261231,
  });
  assert.equal(await turboCard.locator(".assistant-filename").last().getAttribute("title"),inventory.loras[3]);
  await run(turboCard,"check");
  const checkedTurbo=checks.at(-1).config;
  assert.equal(checkedTurbo.unet,inventory.diffusion_models[3]);
  assert.deepEqual(checkedTurbo.loras,[{name:inventory.loras[3],strength:1,active:true}]);
  assert.equal(checkedTurbo.steps,8);
  assert.equal(checkedTurbo.teEnabled,true);
  assert.equal(checkedTurbo.teMode,initialTe);
  assert.equal(checkedTurbo.seed,261231);
  assert.ok((await turboCard.locator(".assistant-parameter-list").textContent()).includes(inventory.loras[3]));
  await run(turboCard,"apply");
  await $("assistantClose").click();
  const changeMode = mode => page.locator('#modeControl [data-mode="'+mode+'"]').click();
  await changeMode("ref2va");
  assert.equal(await $("loraList").locator("select").inputValue(),inventory.loras[0]);
  await changeMode("t2v");
  assert.equal(await $("loraList").locator("select").inputValue(),inventory.loras[3]);
  await $("assistantToggle").click();
  const bad=await send("试试未识别的主模型",{...h3,mode:"t2v",unet:inventory.diffusion_models[0],prompt:"雨夜。",loras:[{name:"Turbo"}]});
  assert.match(await run(bad,"check",false),/主模型/);
  const badMode=await send("检查错误档位",{...h3,mode:"t2v",teEnabled:true,teMode:"bogus",prompt:"雨夜。"});
  assert.match(await run(badMode,"check",false),/不支持.*bogus.*standard/);
  const qAlias=await send("普通图片 LoRA 不映射 H3",{...picture,loras:[{name:"Turbo"}]});
  assert.match(await run(qAlias,"check",false),/未找到模型/);
  await reset();
  await options("assistantDirect");
  const film=await send("直接做一段文生视频",{...h3,mode:"t2v",prompt:"灯市的雨渐渐停了。",teEnabled:true});
  assert.equal(jobs.at(-1).config.mode,"t2v",await film.innerText());
  assert.ok(await $("assistantDirect").isChecked()===false);
  await film.locator("video").waitFor();
  const extend=await send("接着刚才的视频继续拍",{mode:"seamless",reference:"last-video",prompt:"太阳升起。",unet:inventory.diffusion_models[0],duration:8});
  assert.match(JSON.stringify(seen.at(-1).messages.at(-1)),/last-video/);
  await run(extend,"check");
  const seamlessFields=await checkCard(extend,checks.at(-1).config,"已预检");
  assert.equal(seamlessFields["TE 加速"],undefined);
  assert.equal(seamlessFields["原片选段"],"0 秒 → 片尾");
  assert.ok(checks.at(-1).config.sourceId);
  await reset();
  await send("之前那张",{mode:"i2v",prompt:"继续。",reference:"last-image"},"无法使用已清空的上次结果",true);
  assert.match(await $("assistantLog").innerText(),/还没有可复用/);
  await reset();
  const image=await send("图生视频",{...h3,mode:"i2v",prompt:"小狐狸跳过水洼。"});
  assert.match(await run(image,"submit",false),/一张首帧/);
  await setFiles(png("start.png"));
  await run(image,"submit");
  await checkCard(image,jobs.at(-1).config);
  assert.equal(prompts.at(-1)["105:11"].inputs.vae_name,"minimax_h3_video_vae_int8_convrot.safetensors");
  assert.equal(prompts.at(-1)["105:24"].inputs.vae_name,"minimax_h3_audio_vae_fp32.safetensors");
  await reset();
  await $("assistantOptionsButton").click();
  await $("assistantUseCurrent").click();
  assert.equal(await page.locator(".assistant-file").count(),1);
  await $("assistantFiles").setInputFiles(png("end.png"));
  const pair=await send("从图一过渡到图二",{...h3,mode:"flf2v",prompt:"小狐狸跑过灯下向左拐弯。",teEnabled:false});
  assert.doesNotMatch(JSON.stringify(seen.at(-1)),/base64|start\.png|end\.png/);
  await run(pair,"submit");
  await checkCard(pair,jobs.at(-1).config);
  assert.ok(jobs.at(-1).config.firstFrame && jobs.at(-1).config.lastFrame);
  await reset();
  await setFiles(png("fox.png"));
  const ref=await send("全能参考，开 8 步和 Turbo",{...h3,mode:"ref2va",prompt:"参考 <Picture 1> 的小狐狸跃过木桥。",teEnabled:true,
    unet:undefined,loraLoader:"official",loras:[{name:"Turbo LoRA",strength:.83,active:true},{name:inventory.loras[3],strength:.35,active:false}]});
  await run(ref,"submit");
  await checkCard(ref,jobs.at(-1).config);
  await snapCard(ref,"reference");
  assert.equal(jobs.at(-1).config.unet,inventory.diffusion_models[2]);
  assert.equal(jobs.at(-1).config.clip,inventory.text_encoders[2]);
  assert.deepEqual(jobs.at(-1).config.loras,[
    {name:inventory.loras[0],strength:.83,active:true},{name:inventory.loras[3],strength:.35,active:false}
  ]);
  await send("当前全能参考设置了什么模型和加速选项？");
  const selectedVideo=sharedDraft();
  assert.equal(selectedVideo.mode,"ref2va");
  assert.equal(selectedVideo.parameters.teAvailable,true);
  for (const key of ["unet","clip","videoVae","audioVae","steps","samplerName","teEnabled","teMode","teControl","tePercent1","tePercent2","loraLoader"]) {
    assert.equal(selectedVideo.parameters[key],jobs.at(-1).config[key],key);
  }
  assert.deepEqual(selectedVideo.loras,jobs.at(-1).config.loras);
  assert.equal(selectedVideo.workbenchMedia.images,1);
  assert.equal(selectedVideo.attachments.images,0);
  assert.doesNotMatch(JSON.stringify(selectedVideo),/fox\.png|data:image|http:|local-integration-fixture/);
  const beforeQuery=[checks.length,jobs.length,prompts.length];
  await options("assistantDirect");
  await page.keyboard.press("Escape");
  const stray=await send("列出当前生图参数",picture,"这是用于测试的意外提案。");
  assert.ok(await stray.locator('[data-run="submit"]').isVisible());
  assert.deepEqual([checks.length,jobs.length,prompts.length],beforeQuery);
  assert.equal(await $("promptInput").inputValue(),selectedVideo.prompt);
  console.log("PASS settings lookup never auto-submits a mistaken image plan even with one-shot direct mode");
  await $("assistantClose").click();
  await changeMode("t2v");
  assert.deepEqual(await $("loraList").locator("select").evaluateAll(rows=>rows.map(row=>row.value)),[inventory.loras[0],inventory.loras[3]]);
  assert.equal(await $("loraList").locator('[type="checkbox"]').last().isChecked(),false);
  await $("assistantToggle").click();
  console.log("PASS Turbo as returned by the LLM, FL/Ref selection, inactive rows, 8 steps, custom-model and Qwen isolation");
  assert.ok(Object.values(prompts.at(-1)).some(row=>row.class_type==="TESpeedMiniMaxH3"));
  await reset();
  await setFiles({name:"fox.webm",mimeType:"video/webm",buffer:Buffer.from("mock-webm")});
  await run(await send("再接一段",{...h3,mode:"seamless",prompt:"狐狸向前跃上城墙。",seamless:{output:"new",overlap:22,audio:"mute",scheduler:"simple"}}),"submit");
  assert.equal(jobs.at(-1).config.seamless.output,"new");
  await reset();
  const story={...h3,mode:"director",duration:20,prompt:"狐狸叼走信封，穿过夜市。",shots:[
    {prompt:"狐狸叼起信件跑进灯市。",transition:"start",duration:10},{prompt:"它从雨棚下冲出来，奔向石桥。",transition:"continue",duration:10}]};
  const director=await send("做一条 20 秒两镜的追逐故事",story);
  await run(director,"submit");
  assert.equal((await checkCard(director,jobs.at(-1).config))["时长"],"20 秒");
  assert.equal(jobs.at(-1).config.directorHybrid.totalSeconds,20);
  assert.equal(mockQuestions.length,0);
  await reset();
  await setFiles(png("fox.png"));
  const classic=await send("试试传统分段",{...story,directorMode:"classic",shots:story.shots.map(({prompt,duration})=>({prompt,duration}))});
  await run(classic,"check");
  assert.equal((await checkCard(classic,checks.at(-1).config,"已预检"))["导演台"],"手动分段");
  assert.ok(!checks.at(-1).config.directorHybrid);
  await reset();
  const auto = await send("20 秒，自动编排两镜",{...h3,seed:-1,mode:"director",duration:20,shotCount:2,strategy:"auto",prompt:"送信人找回了信。"});
  assert.match(await auto.innerText(),/再调用一次/);
  await run(auto,"check");
  assert.equal(mockQuestions.length,1);
  assert.equal(mockQuestions[0].story,"送信人找回了信。");
  assert.doesNotMatch(await auto.innerText(),/再调用一次/);
  const checkedSeed=checks.at(-1).config.seed;
  await checkCard(auto,checks.at(-1).config,"已预检");
  await run(auto,"submit");
  assert.equal(mockQuestions.length,1);
  assert.equal(jobs.at(-1).config.seed,checkedSeed);
  await reset();
  const guarded={...h3,mode:"t2v",prompt:"此方案不得自动提交"};
  await options("assistantDirect");
  await send("先不要生成，只看方案",guarded);
  assert.match(await $("assistantLog").innerText(),/暂停直接生成/);
  await reset();
  for (const close of [false,true]) {
    let unblock,started;
    const hold=new Promise(ok=>{unblock=ok;});
    const sent=new Promise(ok=>{started=ok;});
    await page.route("**/api/assistant/chat",async route=>{
      started(); await hold; await route.fallback();
    },{times:1});
    await options("assistantDirect");
    const pending = send("测试参数变更",guarded);
    await sent;
    if (close) await $("assistantClose").click();
    else await $("promptInput").fill("对话中途手动编辑");
    unblock();
    const blocked = await pending;
    if (close) await $("assistantToggle").click();
    assert.match(await blocked.innerText(),/暂停直接生成/);
    assert.equal(await $("promptInput").inputValue(),"对话中途手动编辑");
    await reset();
  }
  await send("检查异常数据",{mode:"t2v",prompt:"不得执行",comfyUrl:"http://invalid.test"},"<svg onload=alert(1)>",true);
  assert.equal(await page.locator("#assistantLog svg").count(),0);
  assert.match(await $("assistantLog").innerText(),/不受支持/);
  assert.deepEqual(jobs.map(job=>job.config.mode),["qwen-t2i","i2v","qwen-edit","t2v","i2v","flf2v","ref2va","seamless","director","director"]);
  assert.ok(jobs.every(job=>/^[a-f0-9]{64}$/i.test(job.expectedWorkflowFingerprint)));
  assert.ok(jobs.filter(job=>!job.config.mode.startsWith("qwen-")).every(job=>job.config.steps===8));
  assert.equal(prompts.length,jobs.length);
  async function testStoryboard() {
    await reset();
    await shot("film-welcome");
    const board={...h3,mode:"director",unet:inventory.diffusion_models[2],loras:[{name:"Turbo"}],teEnabled:true,
      prompt:"灯市里的女孩追赶一只叼信的小狐狸。",duration:20,
      characterPrompt:"橙色短发的邮差，蓝色短外套，白尾小狐狸。",noMusic:true,seed:-1,shots:[
        {title:"起跑",duration:7,prompt:"小狐狸从左侧钻入人群。",imagePrompt:"中景，狐狸叼信，女孩在身后起跑。",transition:"start"},
        {title:"追逐",duration:7,prompt:"她向前伸手，狐狸跃过水洼。",imagePrompt:"贴地侧拍狐狸腾空。",transition:"continue"},
        {title:"归还",duration:6,prompt:"特写狐狸归还信件。",imagePrompt:"信封落在她摊开的手里。",transition:"cut"}]};
    const qwenBefore=await $("qPrompt").inputValue();
    await page.locator(".assistant-film-idea").click();
    assert.ok(await $("assistantStoryboard").isChecked());
    assert.match(await $("assistantInput").inputValue(),/Qwen.*H3/);
    const card=await send("先画角色和分镜，再拍成 20 秒短片",board);
    assert.ok(!await $("assistantStoryboard").isChecked());
    assert.match(JSON.stringify(seen.at(-1).messages.at(-1)),/storyboard/);
    assert.equal(await card.locator('[data-run="apply"]').count(),0);
    assert.match(await card.innerText(),/分镜图 × 3/);
    const before=prompts.length, up=uploads.length, folders=h3Uploads.length;
    await run(card,"check");
    assert.deepEqual(checks.slice(-2).map(x=>x.config.mode),["director","qwen-t2i"]);
    const [timing,guide]=checks.slice(-2).map(x=>x.config);
    assert.equal(timing.directorImages.length,0);
    assert.match(guide.prompt,/橙色短发/);
    assert.equal(guide.aspectRatio,"16:9 (Widescreen)");
    assert.equal(await card.locator(".assistant-models").count(),2);
    await checkCard(card,guide,"已预检",0);
    await checkCard(card,timing,"已预检",1);
    await snapCard(card,"storyboard");
    await shot("film-plan");
    await card.locator('[data-run="submit"]').click();
    await idle();
    const message=await card.locator('[role="status"]').innerText();
    assert.equal(await card.locator(".assistant-note.error").count(),0,message);
    assert.equal(prompts.length,before+5,message);
    const batch=jobs.slice(before).map(x=>x.config);
    assert.deepEqual(batch.map(c=>c.mode),["qwen-t2i","qwen-edit","qwen-edit","qwen-edit","director"]);
    assert.equal(batch[0].seed,guide.seed);
    assert.equal(uploads.length,up+1);
    assert.ok(uploads.at(-1).includes(imageData.toString("latin1")));
    const filmJob=batch.at(-1), graph=prompts.at(-1);
    const confirmedGuide=await checkCard(card,batch[0],"已提交",0);
    assert.equal(confirmedGuide["分镜种子"],batch.slice(1,-1).map((config,i)=>"镜 "+(i+1)+" · "+config.seed).join("\n"));
    await checkCard(card,filmJob,"已提交",1);
    assert.equal(filmJob.seed,timing.seed);
    assert.equal(filmJob.steps,8);
    assert.ok(filmJob.teEnabled && graph["23"]);
    assert.match(filmJob.loras[0].name,/ref2v_turbo/);
    assert.equal(filmJob.directorHybrid.totalSeconds,20);
    assert.deepEqual(filmJob.directorSegments.map(s=>s.duration),[7,7,6]);
    assert.ok(graph.shot02_tail && !graph.shot03_tail);
    assert.equal(h3Uploads.length,folders+4);
    assert.ok(h3Uploads.slice(folders).every(u=>u.containsOutput && u.folder==="minimax_h3_timeline_director"));
    assert.equal(new Set(filmJob.directorImages.map(r=>r.file)).size,4);
    for (let i=1; i<=3; i++) {
      assert.deepEqual(batch[i].referenceImages,[batch[1].referenceImages[0]]);
      assert.equal(batch[i].sizeMode,"reference");
      assert.ok(batch[i].prompt.includes(board.shots[i-1].imagePrompt));
      const timeline=JSON.parse(graph[i===1?"7":"shot0"+i+"_plan"].inputs.timeline_data);
      assert.deepEqual(timeline.images.map(x=>x.file),[filmJob.directorImages[0].file,filmJob.directorImages[i].file]);
      const p=graph["shot0"+i+"_encode"].inputs.prompt;
      assert.match(p,/<Picture 1>.*<Picture 2>/);
      assert.match(p,/non_diegetic_music: N\/A/);
      assert.ok(p.includes(board.shots[i-1].prompt));
    }
    assert.equal(await $("qPrompt").inputValue(),qwenBefore);
    assert.equal(await card.locator(".assistant-frames img").count(),4);
    await card.locator("video").waitFor();
    await shot("film-finished");
    assert.ok(jobs.slice(before).every(job=>/^[a-f0-9]{64}$/i.test(job.expectedWorkflowFingerprint)));
    assert.equal(checks.filter(c=>c.config.mode==="director"&&c.config.directorImages?.length===4).length,1);
    console.log("PASS full storyboard, real API graphs and one master reused by three edits, audio, cuts, continuity and seed");

    // An LLM cannot turn consent for one job into a batch. The dedicated
    // option is required for unattended submission of the entire film.
    await reset();
    const project={...board,storyboard:true};
    const first=jobs.length;
    await options("assistantDirect");
    await send("做一次测试",project);
    assert.match(await $("assistantLog").innerText(),/核对后点击/);
    assert.equal(jobs.length,first);
    await reset();
    const wrong=await send("用错主模型",{...project,unet:inventory.diffusion_models[3]});
    assert.match(await run(wrong,"check",false),/Ref2VA/);
    await reset();
    await setFiles(png("reference.png"));
    const extra=mockQuestions.length;
    const fallback=await send("用我的参考图画角色和分镜",{...project,shots:undefined,characterPrompt:undefined,strategy:"cut",shotCount:2});
    await run(fallback,"check");
    assert.equal(mockQuestions.length,extra+1);
    assert.deepEqual(mockQuestions.at(-1).shots.map(r=>r.pictures),[2,2]);
    assert.doesNotMatch(JSON.stringify(mockQuestions.at(-1)),/reference\.png|base64/);
    assert.equal(checks.at(-1).config.mode,"qwen-edit");
    assert.match(checks.at(-1).config.prompt,/蓝围巾信使/);
    assert.equal(checks.at(-1).config.referenceImages.length,1);
    assert.equal(jobs.length,first);
    // Pause while the master is rendering. Resume that exact job, fail
    // the first edit, and confirm only the failed frame is submitted again.
    const target="mock-"+(first+1);
    let release,notify;
    const block=new Promise(ok=>{release=ok;});
    const requested=new Promise(ok=>{notify=ok;});
    await page.route("**/api/history/"+target+"?**",async route=>{ notify(); await block; await route.fallback(); },{times:1});
    const submit=fallback.locator('[data-run="submit"]');
    await submit.click();
    await Promise.race([requested,idle().then(async()=>{throw new Error(await fallback.innerText());})]);
    await fallback.locator(".assistant-pause").click();
    await idle();
    release();
    assert.equal(jobs.length,first+1);
    assert.match(await fallback.innerText(),/已暂停后续/);
    const failed="mock-"+(first+2);
    await page.route("**/api/history/"+failed+"?**",route=>route.fulfill({json:{[failed]:{status:{
      status_str:"error",completed:false,messages:[["execution_error",{node_type:"KSampler",exception_message:"mock failed"}]]
    }}}}),{times:1});
    await submit.click();
    await idle();
    assert.equal(jobs.length,first+2,await fallback.innerText());
    assert.match(await fallback.innerText(),/分镜 1 .*未完成/);
    assert.equal(await fallback.locator(".assistant-frames img").count(),1);
    await submit.click();
    await idle();
    assert.equal(jobs.length,first+5,await fallback.innerText());
    assert.deepEqual(jobs.slice(first).map(x=>x.config.mode),["qwen-edit","qwen-edit","qwen-edit","qwen-edit","director"]);
    assert.equal(jobs[first+1].config.seed,jobs[first+2].config.seed);
    assert.match(jobs[first+1].config.prompt,/第 1 镜独立构图/);
    assert.match(jobs[first+3].config.prompt,/第 2 镜独立构图/);
    assert.equal(mockQuestions.length,extra+1);
    assert.equal(await fallback.locator(".assistant-frames img").count(),3);
    await reset();
    await options("assistantStoryboard");
    await options("assistantDirect");
    await send("仅预检，不要生成",board);
    assert.equal(jobs.length,first+5);
    await reset();
    await options("assistantStoryboard");
    await options("assistantDirect");
    const directFilm=await send("直接制作这条片子",{...board,duration:7,shots:[board.shots[0]]});
    assert.deepEqual(jobs.slice(first+5).map(job=>job.config.mode),["qwen-t2i","qwen-edit","director"],await directFilm.innerText());
    console.log("PASS storyboard opt-in, Ref2VA guard, source image, missing shots, pause, one-frame recovery and explicit direct run");
  }
  await testStoryboard();
  async function testAutoPicture() {
    await reset();
    assert.equal(await $("assistantDirect").isChecked(),false);
    assert.equal(await $("assistantAutoImage").isChecked(),true);
    const portrait={mode:"qwen-t2i",prompt:"自然光，竖构图，红衣旅人肖像",aspectRatio:"3:4",steps:28,
      samplerName:"DPM++ 2M SDE",scheduler:"Karras",sizeMode:"custom",resolution:1024,loras:[]};
    const prompt="生成一张美女图看看";
    const oldSize=await $("qSizeMode").inputValue();
    const before=jobs.length, initialChecks=checks.length;
    const first=await send(prompt,portrait,"竖幅人像，自然光。",false,true);
    await first.locator('img[alt="生成结果"]').waitFor();
    assert.equal(await first.locator('[data-run="submit"]').count(),0);
    assert.match(await first.locator(".assistant-parameter-list").textContent(),/dpmpp_2m_sde/);
    assert.equal(jobs.length,before+1);
    assert.equal(checks.length,initialChecks+1);
    assert.match(jobs.at(-1).expectedWorkflowFingerprint,/^[a-f0-9]{64}$/i);
    assert.deepEqual(jobs.at(-1).config,checks.at(-1).config);
    const graph=prompts.at(-1);
    assert.equal(graph["459:458"].inputs.sampler_name,"dpmpp_2m_sde");
    assert.equal(graph["459:458"].inputs.scheduler,"karras");
    assert.equal(graph["459:458"].inputs.steps,28);
    assert.equal(graph["459:468"].inputs.switch,true);
    assert.match(graph["13"].inputs.aspect_ratio,/^3:4/);
    assert.equal(await $("qSizeMode").inputValue(),oldSize);
    await shot("auto-generated");
    const second=await send("再来一张",{...portrait,samplerName:"Euler",scheduler:"simple"},"换一个角度。",false,true);
    await second.locator('img[alt="生成结果"]').waitFor();
    assert.equal(prompts.at(-1)["459:458"].inputs.sampler_name,"euler");
    assert.equal(jobs.length,before+2);
    await send("生成一张海报，仅预检，不要生成",portrait);
    await send("生成一张画的提示词怎么写？",portrait);
    await send("生成一张图要多久",portrait);
    await send(prompt,null,"可以画一幅风景。");
    assert.match(await $("assistantLog").innerText(),/缺少生图方案/);
    await send(prompt,guarded);
    await send(prompt,{mode:"qwen-edit",prompt:"保留构图"});
    assert.match(await cards.last().innerText(),/图片编辑需要/);
    await send(prompt,{...portrait,samplerName:"DPM++ unknown"});
    assert.match(await cards.last().innerText(),/已保留「euler」/);
    assert.equal(await $("qSampler").inputValue(),"euler");
    assert.equal(checks.length,initialChecks+2);
    await page.route("**/api/preflight",route=>route.fulfill({json:{preflightOnly:true,mode:"qwen-t2i",steps:27}}),{times:1});
    await send(prompt,portrait);
    assert.match(await cards.last().innerText(),/预检结果与本次图像配置不一致/);
    assert.equal(jobs.length,before+2);
    await $("assistantOptionsButton").click();
    await $("assistantAutoImage").uncheck();
    await $("assistantOptionsButton").click();
    await send(prompt,portrait);
    assert.equal(await cards.last().locator('[data-run="submit"]').count(),1);
    assert.equal(jobs.length,before+2);
    await page.reload();
    await page.waitForFunction(()=>document.getElementById("assistantProvider").dataset.ready==="true" &&
      /已发现/.test(document.querySelector("#modelScanStatus").textContent));
    await $("assistantToggle").click();
    assert.equal(await $("assistantAutoImage").isChecked(),false);
    await send(prompt,portrait);
    await options("assistantAutoImage");
    await $("assistantOptionsButton").click();
    assert.equal(jobs.length,before+2);
    await reset();
    await setFiles(png("source.png"));
    await $("assistantShareImages").check();
    await page.route("**/api/assistant/chat",async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),imageFallback:true}});
    },{times:1});
    await send("参考这张图，画一张水彩画",{mode:"qwen-edit",prompt:"水彩画",sizeMode:"reference"});
    assert.match(await $("assistantLog").innerText(),/模型没能读取图片/);
    assert.equal(jobs.length,before+2);
    await send("参考这张图，画一张水彩画",{mode:"qwen-edit",prompt:"水彩画",sizeMode:"跟随首图",steps:12,loras:[]},
      "沿用原图比例。",false,true);
    assert.equal(jobs.length,before+3);
    assert.equal(jobs.at(-1).config.referenceImages.length,1);
    assert.equal(prompts.at(-1)["459:468"].inputs.switch,false);
    assert.equal(jobs.length,prompts.length);
    console.log("PASS repeated explicit images, canonical DPM++ and size, exact preflight, opt-out, protected edits and manual review");
  }
  await testAutoPicture();
  async function testRecall() {
    await reset();
    const input=$("assistantInput"), log=$("assistantLog");
    const turns=log.locator(".assistant-turn");
    const recall=async (turn=turns.last())=>{
      const before=await turns.count();
      await turn.getByRole("button",{name:"撤回",exact:true}).click();
      assert.equal(await turns.count(),before-1);
      assert.match(await $("assistantRecallStatus").innerText(),/已撤回/);
    };
    const plan={mode:"qwen-t2i",prompt:"一只红狐狸在灯市里捡起信封。",steps:8,loras:[]};
    const before=jobs.length;
    await send("记住主角叫阿狸",null,"记下了。");
    await send("只看方案，灰色雨伞",{...plan,prompt:"雨伞的倒影"},"先看灰伞构图。");
    await send("改到晚上",null,"夜景，暖色灯光。");
    await input.fill("我正写的新消息");
    await inside();
    await shot("recall");
    await recall(turns.nth(1));
    assert.equal(await cards.count(),0);
    assert.doesNotMatch(await log.innerText(),/雨伞|灰伞/);
    assert.equal(await input.inputValue(),"我正写的新消息");
    await shot("recalled");
    await send("还记得吗",null,"阿狸。");
    const sent=seen.at(-1).messages;
    assert.deepEqual(sent.slice(1,-1).map(m=>m.role==="assistant"?JSON.parse(m.content).reply:m.content),
      ["记住主角叫阿狸","记下了。","改到晚上","夜景，暖色灯光。"]);
    assert.doesNotMatch(JSON.stringify(sent),/灰伞|雨伞|我正写的新消息/);
    await send("还记得吗",null,"这是第二次问。");
    await recall(turns.nth(2));
    await send("继续聊");
    const duplicates=seen.at(-1).messages.slice(1,-1);
    assert.equal(duplicates.filter(m=>m.content==="还记得吗").length,1);
    assert.match(duplicates.at(-1).content,/这是第二次问/);
    await send("填了错误字段",{...plan,forbidden:1},"字段错误测试",true);
    assert.equal(await input.inputValue(),"填了错误字段");
    await recall();
    assert.equal(await input.inputValue(),"");
    assert.doesNotMatch(await log.innerText(),/错误字段|字段错误测试|不受支持/);
    await send("又填错字段",{...plan,forbidden:1},"字段错误测试",true);
    await input.fill("自己修改过的草稿");
    await recall();
    assert.equal(await input.inputValue(),"自己修改过的草稿");
    assert.equal(jobs.length,before);
    await reset();

    // Use the real workstation cancellation route against a hanging local
    // provider, with a second draft already being typed in this browser.
    const timeout=(promise,label)=>Promise.race([promise,new Promise((_,reject)=>
      setTimeout(()=>reject(Error("not reached "+label)),10000).unref())]);
    const held={arrived:Promise.withResolvers(),closed:Promise.withResolvers()};
    delayed=held;
    next={reply:"不会返回这条回复",plan};
    await input.fill("画一张红色雨伞");
    await input.press("Enter");
    await timeout(held.arrived.promise,"hanging provider");
    await input.fill("还在写的草稿");
    await recall();
    await idle();
    await timeout(held.closed.promise,"upstream cancellation");
    assert.equal(await input.inputValue(),"还在写的草稿");
    assert.equal(await turns.count(),0);
    assert.equal(jobs.length,before);

    // Delay a real browser fetch. A late plan must not unlock a new request,
    // repopulate the input or be submitted in the old turn.
    async function blocked(question,endpoint="assistant/chat") {
      const started=Promise.withResolvers(), release=Promise.withResolvers(), finished=Promise.withResolvers();
      await page.route("**/api/"+endpoint,async route=>{
        const response=await route.fetch();
        started.resolve(route.request().postDataJSON());
        await release.promise;
        try { await route.fulfill({response}); }
        catch (error) { if (!/abort|closed|cancel|invalid request/i.test(error.message)) errors.push(error.message); }
        finally { finished.resolve(); }
      },{times:1});
      next={reply:"延迟的模型回复",plan};
      await input.fill(question);
      await input.press("Enter");
      const request=await timeout(started.promise,endpoint);
      return {request,finish:()=>{release.resolve();return finished.promise;}};
    }
    const late=await blocked("帮我画张黄色雨伞");
    assert.deepEqual(late.request.history,[]);
    assert.match(late.request.requestId,/^[a-f0-9]{32}$/);
    assert.ok(!JSON.stringify(seen.at(-1)).includes(late.request.requestId));
    const cancel=page.waitForResponse("**/api/assistant/cancel");
    await recall();
    const stopped=await cancel;
    assert.equal(stopped.status(),200);
    assert.deepEqual(stopped.request().postDataJSON(),{requestId:late.request.requestId});
    await idle();
    assert.ok(await $("assistantWelcome").isVisible());
    const newer=await blocked("仅预检，一片竹林");
    assert.deepEqual(newer.request.history,[]);
    await late.finish();
    assert.equal(await $("studioAssistant").getAttribute("data-busy"),"true");
    assert.equal(await turns.count(),1);
    assert.equal(await cards.count(),0);
    await newer.finish();
    await idle();
    assert.equal(await cards.count(),1);
    assert.doesNotMatch(await log.innerText(),/黄色雨伞/);
    const dependent=await blocked("画一张明信片");
    assert.equal(dependent.request.history.length,2);
    await recall(turns.first());
    await dependent.finish();
    await idle();
    assert.match(await log.innerText(),/上文已撤回/);
    assert.equal(await cards.count(),0);
    await recall();
    const preflight=await blocked("画一张蓝色雨伞","preflight");
    assert.equal(await cards.last().locator('[data-run="submit"]').isVisible(),false);
    assert.match(await cards.last().innerText(),/自动预检/);
    await recall();
    await preflight.finish();
    await idle();
    assert.equal(jobs.length,before);
    assert.equal(await turns.count(),0);
    assert.equal(await input.inputValue(),"");

    // Descriptive text and follow-up edits may generate a validated single
    // image without another click. Closing the chat mustn't block that image.
    const auto=await blocked("雨夜，红狐狸穿过灯市，竖幅，水彩风格");
    await $("assistantClose").click();
    await auto.finish();
    await idle();
    assert.equal(jobs.length,before+1);
    await $("assistantToggle").click();
    await cards.last().locator('img[alt="生成结果"]').waitFor();
    const taskCount=await page.locator("#taskList [data-task-id]").count();
    assert.ok(taskCount>0);
    await setFiles(png("pending-reference.png"));
    await $("assistantShareImages").check();
    await options("assistantIncludeDraft");
    await $("assistantOptionsButton").click();
    await recall();
    assert.match(await $("assistantRecallStatus").innerText(),/已提交的任务|保留在工作台/);
    assert.equal(await $("assistantIncludeDraft").isChecked(),false);
    assert.equal(await $("assistantShareImages").isChecked(),false);
    await $("assistantAttachments").locator(".assistant-file-remove").click();
    assert.equal(await page.locator("#taskList [data-task-id]").count(),taskCount);
    await send("小梦你好",plan);
    assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.slice(1)),/雨伞|竹林|红狐狸|延迟的模型回复|last-image|lastTask/);
    assert.equal(jobs.length,before+1);
    await reset();
    await send("一只红狐狸站在窗台上，夕阳，暖色调",plan,"暖色插画。",false,true);
    await cards.last().locator('img[alt="生成结果"]').waitFor();
    const oldRefs=await page.locator("#qThumbs img").evaluateAll(imgs=>imgs.map(img=>img.src));
    const oldPrompt=await $("qPrompt").inputValue(), confirms=dialogs.length;
    assert.ok(oldRefs.length>0);
    await send("改成蓝色围巾，其他不变",{mode:"qwen-edit",prompt:"狐狸围着蓝色围巾。",loras:[],
      seed:-1,aspectRatio:"9:16",steps:11,samplerName:"DPM++ 2M SDE",scheduler:"karras"},"调整围巾颜色。",false,true);
    assert.equal(jobs.at(-1).config.mode,"qwen-edit");
    assert.match(await cards.last().innerText(),/沿用上张图/);
    assert.equal(dialogs.length,confirms,"replacing an unrelated editor reference should not be necessary");
    assert.deepEqual(await page.locator("#qThumbs img").evaluateAll(imgs=>imgs.map(img=>img.src)),oldRefs);
    assert.equal(await $("qPrompt").inputValue(),oldPrompt);
    assert.deepEqual(jobs.at(-1).config,checks.at(-1).config);
    assert.equal(jobs.at(-1).config.steps,11);
    assert.equal(jobs.at(-1).config.samplerName,"dpmpp_2m_sde");
    assert.equal(jobs.at(-1).config.sizeMode,"custom");
    assert.match(jobs.at(-1).config.aspectRatio,/^9:16/);
    assert.ok(jobs.at(-1).config.seed>=0);
    assert.equal(jobs.at(-1).config.referenceImages.length,1);
    assert.match(jobs.at(-1).config.prompt,/蓝色围巾/);
    await cards.last().locator('img[alt="生成结果"]').waitFor();
    await recall();
    await send("之前的记录呢？");
    const after=JSON.stringify(seen.at(-1).messages.slice(1));
    assert.match(after,/last-image/);
    assert.match(after,/qwen-t2i/);
    assert.doesNotMatch(after,/蓝色围巾|qwen-edit/);
    await reset();
    await page.setViewportSize({width:320,height:560});
    await send("只看方案，在一座很长很长的桥上画一只从灯市跑来的红狐狸",plan,"先看灯市构图。");
    await inside();
    await turns.last().locator(".assistant-recall").scrollIntoViewIfNeeded();
    assert.ok(await $("assistantThread").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await shot("recall-mobile");
    await recall();
    await inside();
    await page.setViewportSize({width:1440,height:1070});
    assert.equal(jobs.length,before+3);
    assert.equal(jobs.length,prompts.length);
    console.log("PASS recall isolated turns, duplicate questions, drafts, waiting, stale replies, preflight, tasks and compact layout");
    console.log("PASS direct descriptions and follow-up edits, single submit even after minimizing chat, no recalled references");
  }
  await testRecall();
  async function testImageSharing() {
    await reset();
    const before=[checks.length,jobs.length],calls=seen.length;
    await setFiles(png("only.png"));
    assert.equal(await $("assistantSend").isEnabled(),true);
    await options("assistantDirect");
    await options("assistantStoryboard");
    assert.match(await $("assistantPrivacy").innerText(),/只看图/);
    next={reply:"一只狐狸。",plan:{mode:"qwen-t2i",prompt:"不要执行的错误提案"}};
    await $("assistantSend").click();
    await idle();
    assert.equal(seen.length,calls+1);
    const content=seen.at(-1).messages.at(-1).content;
    assert.equal(content.filter(part=>part.type==="image_url").length,1);
    assert.match(content.find(part=>part.type==="text").text,/仅看图/);
    assert.equal(await $("assistantLog").locator(".assistant-user-text").count(),0);
    assert.equal(await $("assistantLog").locator(".assistant-sent-images img").count(),1);
    assert.equal(await cards.count(),0);
    assert.deepEqual([checks.length,jobs.length],before);
    assert.equal(await $("assistantSend").isEnabled(),false);
    assert.equal(await $("assistantStoryboard").isChecked(),false);
    assert.equal(await $("assistantDirect").isChecked(),false);
    const animate=await send("让这张图动起来，先只预检",{...h3,mode:"t2v",prompt:"小狐狸转头。"});
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|only\.png|不要执行的错误提案/);
    await run(animate,"check");
    assert.equal(checks.at(-1).config.mode,"i2v");
    assert.ok(checks.at(-1).config.firstFrame);
    assert.equal(jobs.length,before[1]);
    const fresh=await send("全新画一张河边的灯塔，先只看方案",{mode:"qwen-t2i",prompt:"海岸灯塔",loras:[]});
    assert.equal(await fresh.locator("strong").first().innerText(),"Qwen 文生图");
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|only\.png/);
    await run(fresh,"check");
    assert.equal(checks.at(-1).config.mode,"qwen-t2i");
    assert.equal(checks.at(-1).config.referenceImages?.length || 0,0);
    await $("assistantLog").locator(".assistant-recall").first().click();
    assert.match(await run(animate,"check",false),/已撤回/);
    await reset();
    console.log("PASS image-only vision turn with unsolicited plan suppressed, follow-up H3 preflight uses original without sending it again");
    await setFiles(png("user-upload.png"));
    assert.equal(await $("assistantShareImages").isChecked(),true);
    assert.equal(await $("assistantShareLabel").innerText(),"发给模型");
    const first=await send("参考这张照片，帮我生成一张水彩画",{mode:"qwen-t2i",prompt:"水彩手绘。",loras:[]},"保留原图构图。",false,true);
    assert.match(JSON.stringify(seen.at(-1).messages.at(-1)),/data:image\/jpeg;base64,/);
    assert.equal(jobs.at(-1).config.mode,"qwen-edit");
    assert.equal(jobs.at(-1).config.referenceImages.length,1);
    assert.equal(await $("assistantLog").locator(".assistant-sent-images img").count(),1);
    assert.equal(await $("assistantLog").locator(".assistant-message.with-images .assistant-user-text").innerText(),"参考这张照片，帮我生成一张水彩画");
    assert.match(await first.locator("summary").innerText(),/1 张参考图/);
    assert.match(await $("assistantLog").innerText(),/预览图已发送/);
    await first.locator('img[alt="生成结果"]').waitFor();
    assert.equal(await $("assistantAttachments").isHidden(),true);
    assert.equal(await $("assistantForm").locator("img").count(),0);
    assert.equal(await $("assistantShareImages").isChecked(),false);
    const clip=await send("让我刚才上传的照片动起来，先只预检",{...h3,mode:"t2v",prompt:"小狐狸眨眨眼。"});
    assert.match(await clip.locator("summary").innerText(),/图 1 作首帧/);
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|user-upload/);
    assert.equal(await $("assistantForm").locator("img").count(),0);
    await run(clip,"check");
    assert.equal(checks.at(-1).config.mode,"i2v");
    assert.ok(checks.at(-1).config.firstFrame);
    assert.equal(await $("assistantImagePolicy").isHidden(),true);
    assert.equal(await $("assistantLog").locator(".assistant-sent-images img").count(),1);
    await reset();
    await setFiles(png("remember.png"));
    await $("assistantShareImages").uncheck();
    await $("assistantAttachments").locator(".assistant-file-remove").click();
    await setFiles(png("second.png"),png("third.png"));
    assert.equal(await $("assistantShareImages").isChecked(),false);
    await $("assistantShareImages").check();
    await send("只分析两张图，不生成图片。",null,"两张都是海报。");
    const sent=seen.at(-1).messages.at(-1).content;
    assert.equal(sent.filter(x=>x.type==="image_url").length,2);
    assert.match(sent.find(x=>x.type==="text").text,/只分析两张图，不生成图片/);
    await $("assistantLog").locator(".assistant-recall").click();
    assert.equal(await $("assistantForm").locator("img").count(),0);
    assert.equal(await $("assistantLog").locator(".assistant-sent-images img").count(),0);
    assert.equal(await $("assistantShareImages").isChecked(),false);
    await send("继续聊",null,"在的。");
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|两张都是海报/);
    await reset();
    console.log("PASS visible upload previews, multimodal default, remembered opt-out, original image sent to Qwen/H3, recall privacy");
  }
  await testImageSharing();
  const refSetup={unet:inventory.diffusion_models[2],loras:[{name:"Turbo",strength:1,active:true}],
    steps:8,teEnabled:true,teMode:"standard",aspectRatio:"3:4",megapixels:.7};
  async function testBatchVideos() {
    await reset();
    const log=$("assistantLog");
    for (const n of [4,5]) {
      await setFiles(...Array.from({length:n},(_,i)=>png("same-"+i+".png")));
      await $("assistantShareImages").check();
      next={reply:"已看到这一批参考图。",plan:null};
      await $("assistantSend").click();
      await idle();
    }
    assert.equal(await log.locator(".assistant-reuse-group").count(),2);
    const film={...story,...refSetup,duration:35,shots:Array.from({length:7},(_,i)=>({
      duration:5,transition:i ? (i%2 ? "continue" : "cut") : "start",prompt:"镜头 "+(i+1)+"，狐狸穿过灯市。"
    }))};
    const ask="给我做个 35 秒长视频";
    await $("assistantInput").fill(ask);
    assert.match(await $("assistantPrivacy").innerText(),/沿用 9 张原图/);
    const card=await send(ask,film);
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|same-[0-9]\.png/);
    assert.match(await card.locator("summary").innerText(),/每镜 9 张参考图/);
    await run(card,"check");
    assert.match(await card.locator("summary").innerText(),/工作流已核对.*每镜 9 张参考图/s);
    await run(card,"submit");
    const config=jobs.at(-1).config,graph=prompts.at(-1);
    const paths=config.directorImages.map(f=>f.file);
    assert.equal(new Set(paths).size,9);
    assert.equal(config.directorSegments.length,7);
    assert.ok(h3Uploads.slice(-9).every(item=>item.containsOutput));
    for(let i=1;i<=7;i++) {
      const encoder=graph["shot0"+i+"_encode"].inputs;
      const t=JSON.parse(graph[encoder.plan[0]].inputs.timeline_data);
      assert.deepEqual(t.images.map(x=>x.file),paths);
      assert.deepEqual(t.segmentConfig.segments[0].images,t.images.map(x=>x.id));
    }
    await snapCard(card,"nine-refs");
    const last=await send("把我刚才发的所有图片做成短片，先看方案",{...h3,mode:"t2v",prompt:"狐狸转头。"});
    assert.match(await last.locator("summary").innerText(),/9 张参考图/);
    await log.locator(".assistant-recall").first().click();
    assert.match(await run(last,"check",false),/已撤回/);
    await log.locator(".assistant-reuse-group").click();
    assert.equal(await $("assistantForm").locator("img").count(),5);
    assert.equal(await $("assistantShareImages").isChecked(),false);
    const direct=await send("用本条图片生成一段视频",{...h3,...refSetup,mode:"t2v",prompt:"狐狸过桥。"});
    await run(direct,"submit");
    const ref=jobs.at(-1).config,video=prompts.at(-1);
    assert.equal(ref.mode,"ref2va");
    assert.equal(ref.referenceImages.length,5);
    for(let i=0;i<5;i++) {
      const [id]=video["136"].inputs["ref_images.ref_image_"+i];
      assert.equal(video[id].inputs.image,ref.referenceImages[i]);
    }
    await reset();
    await send("请用上面的这组参考图做成长视频",film,"未附原图",true);
    assert.match(await log.innerText(),/没有附图/);
    await reset();
    console.log("PASS two batches of nine originals in seven real timeline graphs, no preview resends, recall, group reuse and five Ref2VA inputs");
  }
  await testBatchVideos();
  async function testLongerVideo() {
    await reset();
    const follow="这次你试试生成一个节奏平稳，没那么急促的长视频";
    const film={...story,...refSetup,duration:60,overlap:39,shots:[8,8,8,10,8,8,10].map((duration,i)=>({
      duration,transition:i ? "continue" : "start",prompt:"狐狸从树影下缓步走过，镜头平稳跟随。"
    }))};
    const log=$("assistantLog");
    await setFiles(...Array.from({length:9},(_,i)=>png("fox-"+i+".png")));
    await $("assistantShareImages").check();
    const first=await send("我发给你9张图作为参考，请制作15秒狐狸穿过灯市的视频",{...h3,...refSetup,mode:"ref2va",duration:15,prompt:"狐狸穿过灯市。"});
    await run(first,"submit");
    assert.equal(jobs.at(-1).config.referenceImages.length,9);
    const original=prompts.length;
    await $("assistantInput").fill(follow);
    assert.match(await $("assistantPrivacy").innerText(),/沿用 9 张原图/);
    const card=await send(follow,film);
    assert.match(JSON.stringify(seen.at(-1).messages.at(-1)),/previous-upload/);
    await run(card,"submit");
    assert.equal(prompts.length,original+1);
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|fox-0\.png|h3-\d+-/);
    const config=jobs.at(-1).config, graph=prompts.at(-1);
    assert.equal(config.directorHybrid.totalSeconds,60);
    assert.equal(graph["1"].inputs.unet_name,refSetup.unet);
    assert.equal(graph["5"].inputs.steps,8);
    assert.equal(graph["5"].inputs.scheduler,"simple");
    assert.equal(graph["6"].inputs.sampler_name,"res_multistep");
    assert.equal(graph["23"].class_type,"TESpeedMiniMaxH3");
    assert.match(config.loras[0].name,/ref2v_turbo/);
    assert.equal(config.directorImages.length,9);
    assert.equal(config.directorSegments.length,7);
    assert.match(await card.locator("summary").innerText(),/工作流已核对.*每镜 9 张参考图/s);
    for (let i=1;i<=7;i++) {
      const id=graph["shot0"+i+"_encode"].inputs.plan[0];
      const timeline=JSON.parse(graph[id].inputs.timeline_data);
      assert.deepEqual(timeline.images.map(img=>img.file),config.directorImages.map(img=>img.file));
      assert.deepEqual(timeline.segmentConfig.segments[0].images,timeline.images.map(img=>img.id));
    }
    await snapCard(card,"60s-nine-refs");
    // Simulate a job saved before per-shot reference counts existed.
    await page.evaluate(()=>{
      const key="minimax-h3-workstation-tasks-v2";
      const tasks=JSON.parse(localStorage.getItem(key));
      for(const row of tasks) if(row.mode==="ref2va" && row.recipe) delete row.recipe.referenceUsage;
      localStorage.setItem(key,JSON.stringify(tasks));
    });
    const reload=async()=>{
      await page.reload();
      await page.waitForFunction(()=>document.getElementById("assistantProvider").dataset.ready==="true" &&
        /已发现/.test(document.querySelector("#modelScanStatus").textContent));
      await $("assistantToggle").click();
      await idle();
      await log.locator('[data-run="recover"]').first().waitFor();
    };
    await reload();
    const missing=route=>route.fulfill({status:404,body:"missing"});
    const inputURL=/\/api\/view\?.*type=input/;
    await page.route(inputURL,missing);
    await log.locator('[data-run="recover"]').first().click();
    await idle();
    assert.match(await log.innerText(),/无法从原任务取回全部图片/);
    assert.equal(await $("assistantForm").locator("img").count(),0);
    await page.unroute(inputURL,missing);
    await log.locator('[data-run="recover"]').first().click();
    await idle();
    assert.equal(await $("assistantForm").locator("img").count(),9);
    assert.equal(await $("assistantShareImages").isChecked(),false);
    await reload();
    const reuse=await send("改成30秒",{...story,...refSetup,duration:30,shots:[...story.shots,story.shots[1]]});
    assert.doesNotMatch(JSON.stringify(seen.at(-1)),/data:image|fox-0\.png|h3-\d+-/);
    await run(reuse,"check");
    assert.equal(checks.at(-1).config.directorImages.length,9);
    assert.equal(prompts.length,original+1);
    await setFiles(...Array.from({length:5},(_,i)=>png("later-"+i+".png")));
    await run(await send("先用这组新图做个短片",{...h3,...refSetup,mode:"ref2va",prompt:"狐狸走进树林。"}),"submit");
    assert.equal(jobs.at(-1).config.referenceImages.length,5);
    await reload();
    const previousNine=await send("用之前那9张参考图，重做60秒长视频，先只预检",film);
    assert.match(await previousNine.locator("summary").innerText(),/每镜 9 张参考图/);
    await run(previousNine,"check");
    assert.equal(checks.at(-1).config.directorImages.length,9);
    assert.equal(prompts.length,original+2);
    // The historical zero-reference film must be resampled, not re-planned.
    const bare=await send("独立测试，纯文字生成一条60秒长视频",film);
    await run(bare,"submit");
    await bare.locator("video").waitFor();
    const old=jobs.at(-1).config;
    assert.equal(old.directorImages.length,0);
    const calls=seen.length;
    await reload();
    const add=log.locator('[data-run="add-refs"]');
    assert.equal(await add.count(),1);
    assert.equal(await add.isHidden(),true);
    await log.locator('[data-run="recover"]').first().click();
    await idle();
    assert.equal(await $("assistantForm").locator("img").count(),9);
    const approved=log.locator('[data-run="submit-replay"]');
    await add.click();await idle();
    assert.match(await log.innerText(),/各镜参考图 9( \/ 9){6} 张/);
    assert.equal(prompts.length,original+3);
    await $("assistantAttachments").locator(".assistant-file-remove").last().click();
    assert.equal(await approved.count(),0);
    assert.equal(prompts.length,original+3);
    assert.match(await log.innerText(),/已变化，请重新预检/);
    await log.locator('[data-run="recover"]').first().click();
    await idle();
    await add.click();await idle();
    assert.equal(prompts.length,original+3);
    const checked=checks.at(-1).config;
    assert.equal(checked.directorImages.length,9);
    for (const s of checked.directorSegments) assert.deepEqual(s.imageNames,checked.directorImages.map(a=>a.file.split("/").at(-1)));
    const stripRefs=c=>({...c,directorImages:[],directorSegments:c.directorSegments.map(({imageNames,...rest})=>rest)});
    assert.deepEqual(stripRefs(checked),stripRefs(old));
    await approved.click();await idle();
    assert.equal(prompts.length,original+4,await log.innerText());
    assert.deepEqual(jobs.at(-1).config,checked);
    assert.match(jobs.at(-1).expectedWorkflowFingerprint,/^[a-f0-9]{64}$/i);
    assert.equal(seen.length,calls);
    assert.equal(await approved.count(),0);
    assert.equal(await $("assistantForm").locator("img").count(),0);
    assert.match(await log.locator(".assistant-turn").last().innerText(),/工作流已核对.*每镜 9 张参考图/s);
    await log.locator(".assistant-turn").last().locator("video").waitFor();
    await reload();
    const last=log.locator(".assistant-turn").last();
    assert.equal(await approved.count(),0);
    assert.equal(await last.locator('[data-run="add-refs"]').count(),0);
    await last.locator('[data-run="recover"]').click();await idle();
    assert.equal(await $("assistantForm").locator("img").count(),9);
    assert.equal(seen.length,calls);
    assert.equal(prompts.length,original+4);
    console.log("PASS locked replay of a text-only film with 7 × 9 original inputs, changed attachment guard and no LLM rewrites");
    await reset();
    console.log("PASS 9 images + 15s Ref2VA → revision to 60s director, 7 × 9, original recovery after reload and no LLM re-upload");
  }
  await testLongerVideo();
  async function testSubmissionGuards() {
    await reset();
    const baseline=jobs.length, preflight=checks.length;
    const card={mode:"qwen-t2i",prompt:"只供识别测试，禁止自动提交本方案。",loras:[]};
    await send("取消",card);
    await options("assistantDirect");
    await send("先别做，等一下",card);
    await setFiles(png("original.png"));
    await send("请只识别图片里的文字",card);
    await options("assistantDirect");
    await send("请说说这个人头发的颜色",card);
    const held=await send("把我上传的照片改成水彩，先只看方案",card);
    await setFiles(png("replacement.png"));
    assert.match(await run(held,"submit",false),/素材已变更/);
    assert.match(await run(held,"apply",false),/素材已变更/);
    assert.equal(checks.length,preflight);
    assert.equal(jobs.length,baseline);
    await run(held,"check");
    assert.equal(checks.length,preflight+1);
    await run(held,"submit");
    assert.equal(jobs.length,baseline+1);
    await held.locator('img[alt="生成结果"]').waitFor();
    await $("assistantAttachments").locator(".assistant-file-remove").click();
    await $("assistantLog").locator(".assistant-turn").filter({hasText:"请只识别图片里的文字"}).locator(".assistant-recall").click();
    await send("用我上传的照片把头发改成红色",{mode:"qwen-edit",prompt:"错误引用不得进入历史",reference:"last-image"},"错误回复测试",true);
    assert.match(await $("assistantLog").innerText(),/没有附图/);
    await send("继续聊");
    assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.slice(1)),/错误引用不得进入历史|错误回复测试/);
    assert.equal(jobs.length,baseline+1);
    await reset();
    console.log("PASS explicit stop and vision-only messages, swapped attachments, missing uploads and invalid plan isolation");
  }
  await testSubmissionGuards();
  async function testHistory() {
    await reset();
    // Keep the live workbench prompt out of history-isolation assertions.
    await $("assistantOptionsButton").click();
    await $("assistantIncludeDraft").uncheck();
    await page.keyboard.press("Escape");
    const start=jobs.length, preflight=checks.length;
    const turns=$("assistantLog").locator(".assistant-turn");
    const reload=async()=>{
      await page.reload();
      await page.waitForFunction(()=>document.getElementById("assistantProvider").dataset.ready==="true" &&
        /已发现/.test(document.querySelector("#modelScanStatus").textContent));
      await $("assistantToggle").click();
      await idle();
    };
    const showHistory=async()=>{
      await $("assistantHistoryButton").click();
      await $("assistantHistory").waitFor();
      await $("assistantHistoryList").locator(".assistant-history-row").first().waitFor();
    };
    const find=term=>$("assistantHistoryList").locator(".assistant-history-row").filter({hasText:term}).first();
    const first="在桥上等雪的蓝围巾小狐狸";
    const second="另一个故事里的白鹭";
    await send(first,null,"小狐狸叫团子。");
    await setFiles(png("keep-local.png"));
    await send("只描述我的图片",null,"它戴着一条蓝围巾。");
    assert.equal(await $("assistantForm").locator("img").count(),0);
    await send("画一张狐狸的图片",{mode:"qwen-t2i",prompt:"团子，蓝围巾，落雪",loras:[]},"画好了。",false,true);
    await cards.last().locator('img[alt="生成结果"]').waitFor();
    await reload();
    assert.equal(await turns.count(),3);
    assert.match(await turns.first().innerText(),/团子/);
    assert.equal(await $("assistantAttachments").isHidden(),true);
    assert.equal(await $("assistantLog").locator(".assistant-sent-images[data-gallery=history] img").count(),1);
    assert.equal(await $("assistantForm").locator("img").count(),0);
    assert.equal(await $("assistantLog").locator("[data-run=submit]").count(),0);
    assert.equal(await $("assistantLog").locator(".assistant-history-plan").count(),1);
    await $("assistantLog").locator('.assistant-history-output img[alt="生成结果"]').waitFor();
    const savedCard=$("assistantLog").locator(".assistant-history-output");
    await checkCard(savedCard,jobs.at(-1).config);
    await snapCard(savedCard,"history");
    assert.equal(jobs.length,start+1);
    assert.equal(checks.length,preflight+1);
    await send("把她的围巾换成红色",{mode:"qwen-t2i",prompt:"把蓝围巾换成红围巾，保留落雪",loras:[]},"围巾换好了。",false,true);
    assert.equal(jobs.at(-1).config.mode,"qwen-edit");
    assert.equal(jobs.at(-1).config.referenceImages.length,1);
    assert.match(JSON.stringify(seen.at(-1).messages.slice(1)),/last-image/);
    assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.slice(1)),/keep-local|data:image|mock-[0-9]/);
    await cards.last().locator('img[alt="生成结果"]').waitFor();
    await reset();
    await send(second,null,"白鹭在河边。");
    assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.slice(1)),/围巾|团子|last-image/);
    await showHistory();
    await $("assistantHistorySearch").fill("蓝围巾");
    assert.equal(await $("assistantHistoryList").locator(".assistant-history-row").count(),1);
    const title="灯市里的团子";
    await find(first).getByRole("button",{name:/重命名/}).click();
    const name=$("assistantHistoryList").getByRole("textbox",{name:"对话标题"});
    await name.fill(title);await name.press("Enter");
    await find(title).waitFor();
    await $("assistantHistorySearch").fill("");
    await shot("history");
    await page.setViewportSize({width:320,height:560});
    await inside();
    assert.ok(await $("assistantHistory").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await shot("history-small");
    await page.setViewportSize({width:1440,height:1070});
    await find(title).locator(".assistant-history-open").click();await idle();
    await send("小狐狸叫什么名字？",null,"它叫团子。");
    assert.match(JSON.stringify(seen.at(-1).messages.slice(1)),/蓝围巾/);
    assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.slice(1)),/另一个故事里的白鹭|keep-local|data:image/);
    await turns.nth(1).locator(".assistant-recall").click();
    await reload();
    assert.doesNotMatch(await $("assistantLog").innerText(),/只描述我的图片|它戴着一条蓝围巾/);
    await showHistory();
    await find(second).locator(".assistant-delete").click();await idle();
    assert.equal(await find(second).count(),0);
    await find(title).locator(".assistant-delete").click();await idle();
    await $("assistantWelcome").waitFor();
    await reload();
    assert.equal(await turns.count(),0);
    await showHistory();
    assert.equal(await find(title).count(),0);
    await $("assistantHistoryBack").click();
    await send("还记得吗？",null,"现在是新对话。");
    assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.slice(1)),/蓝围巾|团子|last-image/);
    assert.equal(jobs.length,start+2);
    assert.equal(checks.length,preflight+2);
    await reset();
    console.log("PASS reload, restore Qwen result and edit, new chat, search, rename, switch, mobile, recall, delete and no automatic replay");
  }
  await testHistory();
  assert.equal(errors.length,0,JSON.stringify(errors));
  assert.ok(!await page.evaluate(()=>JSON.stringify(localStorage).includes("local-integration-fixture")));
  console.log("PASS assistant OC, drag, click, mobile, masked settings, privacy, dialogue, guardrails and 8 modes with fake ComfyUI");
}

module.exports={reply,test};
