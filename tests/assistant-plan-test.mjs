// Pure checks on untrusted conversation output. No browser, secrets or providers.
import assert from "node:assert/strict";
import {bindAssistantImages,checkMedia, modeNames, recentAssistantResults, validatePlan, resolveSamplingNames} from "../web/assets/assistant-plan.js";
import {submissionIntent} from "../web/assets/assistant-intent.js";
import {requestedUploads, originalInputs} from "../web/assets/assistant-references.js";
import {createAssistantStudio} from "../web/assets/assistant-studio.js";
import {workbenchDraft} from "../web/assets/assistant-draft.js";
import {displayConfig,metrics,parameterRows} from "../web/assets/assistant-config.js";
import {defaultTurbo, isTurboAlias, resolveTurbo} from "../web/assets/h3-turbo.js";
import {selectH3Vae,wrongVaeRole} from "../web/assets/h3-vae.js";

const picture = {name:"test.png",type:"image/png",size:512};
{
  const config={mode:"ref2va",unet:"H3\\master.safetensors",steps:8,seed:0,teEnabled:true,
    teControl:0,tePercent1:0,tePercent2:1,teMode:"standard",loraLoader:"auto",loras:[
      {name:"first.safetensors",strength:0,active:true},{name:"second.safetensors",strength:-1,active:false}],
    apiKey:"never-share",workflowFile:"private-workflow",comfyUrl:"private-address",referenceImages:["private-path"]};
  const checked={baseWidth:768,baseHeight:1024,teEnabled:false,loraLoader:"LoraLoaderModelOnly",
    frames:192,steps:8,seed:0,scheduler:"simple",samplerName:"res_multistep"};
  const skipped=displayConfig(config,checked);
  assert.ok(metrics(skipped).includes("TE 已跳过"));
  assert.ok(metrics(skipped).includes("种子 0"));
  const values=Object.fromEntries(parameterRows(skipped));
  assert.equal(values["基础尺寸"],"768 × 1024");
  assert.equal(values["加载器"],"LoraLoaderModelOnly");
  assert.equal(values["加速模式"],undefined);
  assert.equal(values["TE 加速"],"已跳过");
  assert.match(values["LoRA 1"],/first\.safetensors · 启用 · 强度 0/);
  assert.match(values["LoRA 2"],/second\.safetensors · 停用 · 强度 -1/);
  assert.doesNotMatch(JSON.stringify(values),/private|never-share|apiKey|comfyUrl/);
  const afterRetry=displayConfig({...config,teEnabled:false},{...checked,teEnabled:true},
    {teActive:false,teRequested:true,teNotice:"已跳过加速"});
  assert.ok(metrics(afterRetry).includes("TE 已跳过"));
  assert.ok(metrics(displayConfig({...config,teEnabled:false},checked)).includes("TE 关"));
  assert.ok(metrics(displayConfig({...config,teAvailable:false})).includes("TE 将跳过"));
  assert.equal(Object.fromEntries(parameterRows(displayConfig(config)))["加速范围"],"0 – 1");
  const qwen=displayConfig({mode:"qwen-edit",cfg:0,seed:-1,loras:[{name:"model",strength:-.5,clipStrength:0}],
    sizeMode:"reference",resolution:0,aspectRatio:"3:4",megapixels:1});
  assert.deepEqual(metrics(qwen),["跟随首图","随机种子"]);
  const edit=Object.fromEntries(parameterRows(qwen));
  assert.equal(edit["参考分辨率"],"原图尺寸");
  assert.equal(edit.CFG,"0");
  assert.match(edit["LoRA 1"],/模型 -0\.5 · CLIP 0/);
  assert.equal(edit["画幅"],undefined);
  assert.equal(edit["预计尺寸"],undefined);
  assert.equal(Object.fromEntries(parameterRows({mode:"qwen-t2i",aspectRatio:"1:1",megapixels:1}))["预计尺寸"],"1024 × 1024");
  assert.equal(config.teEnabled,true);
  assert.equal(config.loraLoader,"auto");
  console.log("PASS display-only fields, disabled and zero strengths, fixed zero seed, skipped TE and retry precedence");
}
{
  const video={mode:"director",unet:"H3\\base.safetensors",clip:"C:\\private\\clip.safetensors",
    videoVae:"/private/vae.safetensors",audioVae:"https://private/audio",prompt:"本页故事",
    workflowFile:"private-draft.json",apiKey:"private-key",aspectRatio:"16:9",megapixels:.6,
    loras:[{name:"H3\\Turbo.safetensors",active:false,strength:0,trigger:"private-tag"}],
    seed:0,steps:8,teEnabled:true,teControl:0,teMode:"standard",directorSecondPass:false,
    directorHybrid:{totalSeconds:24,strategy:"auto",overlap:22,context:"本页设定",assembly:"frames",noMusic:true},
    directorSegments:[
      {prompt:"首镜",title:"开场",duration:12,transition:"start",imageNames:null,audioNames:[]},
      {prompt:"尾镜",title:"结尾",duration:12,transition:"cut",imageNames:["b.png","a.png","missing.png"],audioNames:["private.wav"]},
    ]};
  const image={mode:"qwen-t2i",prompt:"图片草稿",negativePrompt:"反向",seed:-1,steps:12,
    unet:"image.safetensors",aspectRatio:"3:4",loras:[{name:"A",strength:.5,clipStrength:0}]};
  const editor={capabilities:{TEspeed:false,TEspeedStatus:"incompatible",server:"private-endpoint"},
    automaticCount:true,transitions:["","auto"],images:[{name:"a.png"},{name:"b.png"}],audios:[{name:"private.wav"}]};
  const h3=workbenchDraft(false,image,video,editor);
  assert.equal(h3.parameters.unet,video.unet);
  assert.equal(h3.parameters.clip,"clip.safetensors");
  assert.equal(h3.parameters.videoVae,"vae.safetensors");
  assert.equal(h3.parameters.audioVae,"");
  assert.equal(h3.parameters.teAvailable,false);
  assert.equal(h3.parameters.teEnabled,true);
  assert.equal(h3.parameters.teStatus,"incompatible");
  assert.equal(h3.parameters.teControl,0);
  assert.equal(h3.parameters.shotCountAuto,true);
  assert.equal(h3.parameters.shots[1].transitionSetting,"auto");
  assert.equal(h3.parameters.shots[1].transition,"cut");
  assert.deepEqual(h3.parameters.shots.map(s=>s.imageIndices),["all",[2,1,null]]);
  assert.deepEqual(h3.parameters.shots.map(s=>s.audioIndices),[[],[1]]);
  assert.deepEqual(h3.loras,[{name:"H3\\Turbo.safetensors",strength:0,active:false}]);
  assert.deepEqual(h3.otherStudio.loras,[{name:"A",strength:.5,clipStrength:0,active:true}]);
  assert.doesNotMatch(JSON.stringify(h3),/private|\.png|\.wav|图片草稿|反向/);
  const qwen=workbenchDraft(true,image,video,editor);
  assert.equal(qwen.negativePrompt,"反向");
  assert.equal(qwen.otherStudio.parameters.duration,24);
  assert.doesNotMatch(JSON.stringify(qwen),/本页|首镜|尾镜|private/);
  assert.equal(video.clip,"C:\\private\\clip.safetensors");
  for (const query of ["列出当前生成参数","看看我选的 LoRA 和种子","我现在的模型是什么","TE-Speed 开了吗",
    "列出当前生图参数","我现在选择的种子是几","请读取我的生图设置","显示我选的生图模型和LoRA"]) {
    assert.equal(submissionIntent(query),"review",query);
    assert.equal(submissionIntent(query,{direct:true}),"review",query);
  }
  assert.equal(submissionIntent("按当前参数生成一张海报"),"image");
  assert.equal(submissionIntent("读取当前生图设置，帮我生成一张图片"),"image");
  assert.equal(submissionIntent("查看当前设置然后制作一条视频",{direct:true}),"once");
  console.log("PASS shared draft allowlist, per-shot indices, inactive LoRAs, TE capability and settings questions");
}
{
  const history=[{id:"old",imageStatus:"sent"},{id:"latest",imageStatus:"local"},{id:"text"}];
  const generated=new Map([[{mode:"qwen-edit"},{id:"latest"}]]);
  const pick=(text,outputs=new Map())=>requestedUploads(text,history,outputs).at(-1) ?? null;
  for(const text of ["你好","继续聊","你会做什么","上张图很不错，生成一张新图","为什么又用这张图",
    "别用我上传的照片","不要用刚才那张图，画一个机器人","不用之前的附件","用你刚生成的图片做视频",
    "我发送图片之后为什么每次说话都带上这张图","用工作台里的参数画一张新图","这张图是什么颜色"]) {
    assert.equal(pick(text),null,text);
  }
  for(const text of ["让这张图动起来","用刚才那张图做首帧","参考我刚才发的图片","把我上传的照片改成水彩",
    "根据之前的图片生成视频","按这张图改","这张图做成壁纸","用刚才那张图"]) {
    assert.equal(pick(text),"latest",text);
  }
  assert.equal(pick("用刚才那张图",generated),null);
  assert.equal(pick("用我上传的照片",generated),"latest");
  assert.deepEqual(requestedUploads("让这张图动起来",[],new Map()),[]);
  const batches=[...history,{id:"first",imageStatus:"sent",imageOnly:true},{id:"second",imageStatus:"local",imageOnly:true}];
  const refs=(text,rows=batches)=>requestedUploads(text,rows,new Map());
  for (const text of ["给我做个30秒长视频","用这组参考图制作长视频","按上面全部图片做一条视频","根据我发的这9张图片生成动画",
    "把这些图做成短片，先预检","用我刚刚发给你的这几张参考图拍个电影"]) assert.deepEqual(refs(text),["first","second"],text);
  for (const text of ["谈谈你的想法","这些图画得怎么样","别用之前的图片，拍个视频","全新设计，制作长视频","用你刚刚生成的图片做视频",
    "为什么又用这些图做视频","用纯文字生成长视频"]) assert.deepEqual(refs(text),[],text);
  assert.deepEqual(refs("做一条30秒长视频",[...batches,{id:"other"}]),[]);
  assert.deepEqual(refs("按刚才方案做成长视频",[...batches,{id:"plan",imageSources:["first","second"]}]),["first","second"]);
  const revise=(message,rows=history.slice(0,2))=>requestedUploads(message,rows,new Map([[{mode:"ref2va"},{id:"latest"}]]));
  for (const message of ["这次你试试生成一个节奏平稳，没那么急促的长视频","再做一个长视频","把它改成60秒","改为一分钟的长视频",
    "试试做个长版","保持上一次的造型做视频","帮我生成一条长视频"]) assert.deepEqual(revise(message),["latest"],message);
  for (const message of ["聊聊长视频","再拍一条全新的长视频","这次不要用旧图，做更长的视频","再给我做一条新的山水短片",
    "这次做一个纪录北极光的长视频","这次给我出一张节奏平稳的插画",
    "把原片无缝续接成60秒长视频","这次用文生视频拍长片","这次帮我画个视频封面","这次换个故事生成长视频"]) assert.deepEqual(revise(message),[],message);
  assert.deepEqual(revise("试试拍个长视频",history),[]);
  const past=[{id:"nine",imageStatus:"sent",attachmentCount:9},{id:"film"},{id:"five",imageStatus:"local",attachmentCount:5}];
  assert.deepEqual(refs("用之前那9张参考图，重做60秒长视频",past),["nine"]);
  assert.deepEqual(refs("用上面那五张参考图做视频",past),["five"]);
  assert.deepEqual(refs("用上面那8张参考图做视频",past),[]);
  const graph={"136":{class_type:"MiniMaxH3ReferenceToVideo",inputs:{"ref_images.ref_image_0":["b",0],"ref_images.ref_image_1":["a",0]}},
    a:{class_type:"LoadImage",inputs:{image:"h3-1-2-3-4.png"}},b:{class_type:"LoadImage",inputs:{image:"h3-4-3-2-1.png"}}};
  assert.deepEqual(originalInputs(graph,"ref2va").map(r=>r.filename),["h3-4-3-2-1.png","h3-1-2-3-4.png"]);
  for (const file of ["../h3-1-2-3-4.png","https://example.test/h3-1-2-3-4.png","unrelated.png","h3-4-3-2-1.png"]) {
    graph.a.inputs.image=file;
    assert.throws(()=>originalInputs(graph,"ref2va"),/原任务/);
  }
  console.log("PASS explicit upload reuse only, independent new prompts and generated result precedence");
}
{
  const last = {"last-image":{url:"local"}};
  const bind=(mode,text,files=[],params={},recent=last)=>validatePlan(bindAssistantImages({mode,prompt:"角色肖像",...params},text,files,recent));
  for (const mode of ["qwen-edit","qwen-t2i"]) {
    const edited=bind(mode,"把她的头发改成红色，其他都保持不变。");
    assert.equal(edited.mode,"qwen-edit");
    assert.equal(edited.reference,"last-image");
    assert.equal(edited.sizeMode,"reference");
    const uploaded=bind(mode,"按这张图改成插画",[picture],{reference:"last-image"});
    assert.equal(uploaded.mode,"qwen-edit");
    assert.equal(uploaded.reference,undefined);
    if (mode === "qwen-t2i") assert.throws(()=>bind(mode,"把上传的附件改成水彩",[],{},{}),/没有附图/);
    else assert.throws(()=>checkMedia(bind(mode,"把上传的附件改成水彩",[],{},{}),[]),/需要/);
  }
  assert.equal(bind("qwen-t2i","再来一张美女图").mode,"qwen-t2i");
  assert.equal(bind("qwen-edit","发色再深一点").reference,"last-image");
  assert.equal(bind("qwen-t2i","沿用参数，重新生成一张风景照片").mode,"qwen-t2i");
  assert.equal(bind("qwen-edit","生成一张美女图看看").reference,undefined);
  assert.equal(bind("qwen-edit","给图一换个发型").reference,undefined);
  assert.equal(bind("qwen-edit","用我上传的照片换成红发").reference,undefined);
  assert.throws(()=>bind("qwen-edit","用我上传的照片换成红发",[],{reference:"last-image"}),/没有附图/);
  assert.throws(()=>bind("qwen-t2i","用图一生成新头像"),/没有附图/);
  assert.throws(()=>bind("director","用我上传的照片拍一段短片",[],{duration:10}),/没有附图/);
  assert.throws(()=>bind("director","根据这些参考图生成视频",[],{duration:30}),/没有附图/);
  assert.throws(()=>bind("director","用之前那9张参考图生成长视频",[picture],{duration:60}),/要求使用 9 张/);
  assert.equal(bind("director","改为长视频",[picture],{duration:60,reference:"last-video"}).reference,undefined);
  assert.throws(()=>checkMedia({mode:"director",shots:[{prompt:"<Picture 2> 转身"}]},[picture]),/当前只有 1 张/);
  assert.throws(()=>checkMedia({mode:"t2v",prompt:"<Picture 1> 转身"},[]),/当前只有 0 张/);
  assert.equal(bind("qwen-t2i","画一张图一只小狐狸正在过桥").mode,"qwen-t2i");
  assert.equal(bind("qwen-t2i","画一张图 1:1，海边日落").mode,"qwen-t2i");
  assert.throws(()=>bind("qwen-t2i","把上一张图做成头像",[],{},{}),/尚不可用/);
  assert.throws(()=>bind("qwen-edit","不要用上一张图",[],{reference:"last-image"}),/停止沿用/);
  assert.throws(()=>bind("qwen-edit","不要用附件",[picture]),/移除/);
  assert.equal(bind("qwen-t2i","画一张横版海报",[picture],{aspectRatio:"16:9"}).sizeMode,"custom");
  assert.equal(bind("i2v","让刚刚生成的图片动起来").reference,"last-image");
  assert.equal(bind("t2v","让她动起来").mode,"i2v");
  assert.equal(bind("t2v","作为首帧动起来",[picture]).mode,"i2v");
  assert.equal(bind("t2v","参考人物制作短片",[picture]).mode,"ref2va");
  assert.equal(bind("t2v","首尾帧",[picture,picture]).mode,"flf2v");
  assert.equal(bind("i2v","多图片参考",[picture,picture]).mode,"ref2va");
  assert.equal(bind("ref2va","按图制作",[picture],{reference:"last-image"}).reference,undefined);
  assert.equal(bind("director","参考这个人拍短片",[picture],{duration:10}).mode,"director");
  assert.equal(bind("t2v","晨光中的渔船").mode,"t2v");
  console.log("PASS missing last-image repair, uploaded image precedence, Qwen edits, H3 first frame, reference and director routing");
}
{
  const a=Symbol(), b=Symbol(), c=Symbol();
  const first={image:true},second={image:true},video={image:false};
  const one={mode:"qwen-t2i"},two={mode:"qwen-edit"},film={mode:"i2v"};
  const jobs=new Map([[one,{id:a,result:first}],[two,{id:b}],[film,{id:c,result:video}]]);
  const pending=recentAssistantResults(jobs);
  assert.deepEqual(pending.available,["last-video"]);
  assert.deepEqual(pending.sources,new Set([b,c]));
  assert.equal(pending.lastTask,film);
  assert.throws(()=>bindAssistantImages({mode:"qwen-t2i"},"把她的头发改成红色",[],pending.recent),/尚不可用/);
  assert.throws(()=>bindAssistantImages({mode:"t2v"},"让她动起来",[],pending.recent),/尚不可用/);
  assert.equal(bindAssistantImages({mode:"qwen-t2i"},"另画一张大海",[],pending.recent).mode,"qwen-t2i");
  delete jobs.get(one).result;
  jobs.get(two).result=second;
  jobs.get(one).result=first; // old request finishes after the new one
  const lastImage=()=>recentAssistantResults(jobs).recent["last-image"];
  assert.equal(lastImage(),second);
  jobs.delete(two);
  assert.equal(lastImage(),first);
  const master={image:true}, board=Symbol();
  jobs.set({mode:"qwen-edit"},{id:board,result:master});
  assert.equal(lastImage(),master);
  jobs.set(two,{id:b,result:second}); // a separate edit while the storyboard is paused
  jobs.set({mode:"director"},{id:board,result:video});
  assert.equal(lastImage(),second);
  assert.equal(recentAssistantResults(jobs).recent["last-video"],video);
  jobs.delete(two);
  assert.equal(lastImage(),master);
  console.log("PASS late, pending and recalled results, independent video references and storyboard master");
}
const ae="ae.safetensors", video16="minimax_h3_video_vae_fp16.safetensors";
const video8="MiniMax H3\\minimax_h3_video_vae_int8_convrot.safetensors", audio32="minimax_h3_audio_vae_fp32.safetensors";
const vaes=[ae,"minimax_h3_image_vae_fp16.safetensors",audio32,video8,"custom.safetensors"];
for (const old of ["",ae,"dir/AE.safetensors",video16,vaes[1],audio32]) {
  assert.equal(selectH3Vae(vaes,old,"video"),video8);
}
assert.equal(selectH3Vae(vaes,video8,"audio"),audio32);
assert.equal(selectH3Vae(vaes,"custom.safetensors","video"),"custom.safetensors");
assert.equal(selectH3Vae(vaes,"gone.safetensors","video"),"");
assert.equal(selectH3Vae([ae,audio32],video16,"video"),"");
assert.equal(selectH3Vae([...vaes,video16],"","video"),video16);
assert.equal(selectH3Vae([...vaes,video16],video8,"video"),video8);
assert.equal(selectH3Vae([...vaes,"copy/"+video8],video16,"video"),"");
assert.equal(wrongVaeRole("mini/qwen_image_vae.safetensors","video"),true);
assert.equal(selectH3Vae([ae,"minimax_h3_video_vae.safetensors"],"","video"),"minimax_h3_video_vae.safetensors");
console.log("PASS H3 VAE default, migrated choices, custom models, missing/duplicate files and image/audio rejection");
const video = {name:"test.mp4",type:"video/mp4",size:1024};
const audio = {name:"test.wav",type:"audio/wav",size:64};
const base = {mode:"t2v",prompt:"  灯下的雨。  ",steps:8};
for (const teMode of ["default"," AUTO ","默认","自动"]) {
  assert.deepEqual(validatePlan({...base,teMode,teEnabled:true}),{...base,prompt:base.prompt.trim(),teEnabled:true});
}
assert.equal(validatePlan({...base,teMode:"4-step LoRA"}).teMode,"4-step LoRA");
const shot = {prompt:"在灯市向前奔跑",duration:10};
const story = {...base,mode:"director",duration:20,shots:[shot,{...shot,transition:"continue"}]};
const examples = {
  "qwen-t2i":[], "qwen-edit":[picture,picture], t2v:[], i2v:[picture], flf2v:[picture,picture],
  ref2va:[picture,audio,video],seamless:[video],director:[picture,audio],
};
for (const mode of Object.keys(modeNames)) {
  const plan=validatePlan({...base,mode,...(mode.startsWith("qwen")?{steps:24}:{duration:mode==="director"?45:8})});
  assert.equal(plan.prompt,"灯下的雨。");
  assert.doesNotThrow(()=>checkMedia(plan,examples[mode]));
  if (mode.startsWith("qwen")) {
    assert.doesNotThrow(()=>validatePlan({...plan,vae:"qwen_image_2.1_vae_bf16.safetensors"}));
  } else {
    for (const videoVae of [ae,"nested/ae.ckpt",audio32,vaes[1],"Qwen_Image_2.1_vae_bf16.safetensors"]) {
      assert.throws(()=>validatePlan({...plan,videoVae}),/视频 VAE 类型不匹配/);
    }
    assert.throws(()=>validatePlan({...plan,audioVae:video8}),/音频 VAE 类型不匹配/);
    assert.doesNotThrow(()=>validatePlan({...plan,videoVae:video8,audioVae:audio32}));
  }
}
const qwen = {mode:"qwen-edit",prompt:"换成傍晚的天空",aspectRatio:"16:9",seed:0,loras:[
  {name:"my-lora.safetensors",clipStrength:0,strength:-.8},{name:"collection\\second",active:false}]};
assert.deepEqual(validatePlan(qwen).loras,[
  {name:"my-lora.safetensors",clipStrength:0,strength:-.8,active:true},{name:"collection\\second",active:false,strength:1}]);
assert.equal(validatePlan(qwen).sizeMode,"custom");
assert.equal(qwen.sizeMode,undefined);
const portrait={mode:"qwen-t2i",prompt:"一位旅人的肖像",aspectRatio:"3:4",steps:28};
for (const sizeMode of ["custom","reference","auto","自定义画幅","preset",null]) {
  const raw={...portrait,aspectRatio:"3：4 (Portrait Standard)",sizeMode,resolution:1024};
  assert.deepEqual(validatePlan(raw),portrait);
  assert.equal(raw.sizeMode,sizeMode);
}
assert.deepEqual(validatePlan({...portrait,samplerName:"default",scheduler:"自动"}),portrait);
assert.equal(validatePlan({...qwen,sizeMode:"自定义画幅"}).sizeMode,"custom");
assert.equal(validatePlan({mode:"qwen-edit",prompt:"换颜色",sizeMode:"follow_reference"}).sizeMode,"reference");
const samplerNames=["dpmpp_2m","dpmpp_2m_sde","dpmpp_2m_sde_gpu","dpmpp_2m_sde_heun","euler","euler_ancestral"];
const match=(samplerName,scheduler)=>resolveSamplingNames({...portrait,samplerName,scheduler},samplerNames,["simple","karras","sgm_uniform"]);
for (const name of ["DPM++ 2M SDE","DPM＋＋ 2M SDE","dpmpp_2m_sde","DPMpp-2m-sde"]) {
  const mapped = match(name,"Karras");
  assert.equal(mapped.samplerName,"dpmpp_2m_sde");
  assert.equal(mapped.scheduler,"karras");
  assert.equal(mapped.steps,28);
}
assert.equal(match("DPM++ 2M SDE GPU").samplerName,"dpmpp_2m_sde_gpu");
assert.equal(match("DPM++ 2M SDE Heun").samplerName,"dpmpp_2m_sde_heun");
assert.equal(match("Euler a","SGM Uniform").samplerName,"euler_ancestral");
assert.equal(match("Euler a","SGM Uniform").scheduler,"sgm_uniform");
assert.equal(match("DPM++ 2M SDE Karras").samplerName,"dpmpp_2m_sde");
assert.equal(match("DPM++ 2M SDE Karras").scheduler,"karras");
assert.equal(match("DPM++ 2M SDE Karras","simple").samplerName,"DPM++ 2M SDE Karras");
assert.equal(match("Unknown").samplerName,"Unknown");
const ambiguous = {samplerName:"DPM++ 2M SDE"};
assert.deepEqual(resolveSamplingNames(ambiguous,["dpmpp_2m_sde_gpu","dpmpp_2m_sde_heun"]),ambiguous);
assert.deepEqual(resolveSamplingNames(ambiguous,["dpmpp_2m_sde","dpmpp-2m-sde"]),ambiguous);
console.log("PASS Qwen text/edit size fields, sampler labels, scheduler pairs and ambiguous variants");
for (const question of [
  "生成一张美女图看看","帮我生成一张图片","小梦，帮我用 Qwen 2.1 生成一张人像",
  "用 Qwen 生成一张图片，画面是小狐狸","请画一幅街景","给我画只小猫","生成一个女孩正面图",
  "参考这张图，帮我画张海报","把上一张图改成水彩画","再来一张","直接出图","please create an image of a fox",
  "我想让你画一张电影感海报","用 Qwen2.1 帮我生一张动画风格的场景","生成一幅手绘插图，用来当视频封面",
  "来个正面人像","给图一增加细雨","可以帮我生成一张海报吗？","再把头发改成蓝色","那你就画个白狐狸吧",
  "比例用3:4，我想要一张漫画风头像","按刚才的方案出图","不用给我确认了，直接生成一张照片","请帮忙生成美女图片，清新自然",
  "能不能帮我生成一张图","参考这两张图，生成一张新的照片","想要两个角色站在一起，画一张电影级海报",
  "生成一张女孩照片，别画成动漫","我想要一张美女图看看，人物不要画得太大了","不用手动确认，画一张猫的照片"
]) {
  assert.equal(submissionIntent(question),"image",question);
  assert.equal(submissionIntent(question,{autoImage:false}),"review",question);
  assert.equal(submissionIntent(question,{storyboard:true}),"review",question);
}
for (const question of ["一位红衣旅人站在雨夜街头，竖屏3:4","背景再亮些，风格不变","人物要写实，按这个方案直接生成"]) {
  assert.equal(submissionIntent(question),"if-image",question);
  assert.equal(submissionIntent(question,{autoImage:false}),"review",question);
  assert.equal(submissionIntent(question,{storyboard:true}),"review",question);
}
for (const question of [
  "帮我生成一张猫的图片，只预检","生成一张海报，先别真的生成","只看方案","不要实际生成视频",
  "生成一张图，等我确认后再提交","先只做预检不要实际生成","暂不生成","别出图","先给我看方案",
  "do not generate an image","generate an image, preflight only","don't submit",
  "画一张图，暂时别动手","生成一张图，别真的跑","生成一张猫咪，确认后再执行","生成一张图片先不要发起调用",
  "画一张海报，先给我一个文案","生成一张图，等我说了再画","白衣女孩，暂时请勿提交","先等等，画一张夕阳",
  "先给我看看方案","给图一增加细雨，先不要调用工具生成","先只写一份草稿，等我审核","不用问我，但先别生图",
  "先不需要真实跑图","我没让你生图","我只是问问，不要真的给我生图","先确认一下","我现在还不想生成",
  "暂时不用做图片","先不要帮我做这个图","我不要重新生图，只想知道原因","不用再确认，先别生成",
  "取消","先别做，等一下","先停一下","暂时不做","先别，等一等再做","画个猫，先别直接生","先不用你生成",
  "我说了不要你生成图片","只识别图片里的文字","请只描述一下这张图","生成前请先问我",
  "生成一张海报，先让我看一下再决定","小梦，一会再生成吧","只想让你告诉我发色"
]) {
  assert.equal(submissionIntent(question),"hold",question);
  assert.equal(submissionIntent(question,{direct:true}),"hold",question);
}
for (const question of [
  "怎么生成一张图","生成一张图片要多久？","生成一张图的提示词","你能画一张海报吗","先画一张竖版海报，给我看看方案",
  "我说“生成一张美女图看看”为什么要我确认","来两张图","生成一张图再用它制作视频","生成一段 8 秒视频",
  "请解释这个参数","我让它生成图片都得我手动点击生成","聊聊海报","换个思路","小梦你好","好的","生成一张海报要多久",
  "换一个话题","有没有好看的","帮我看看刚才那张图","能不能生成一张竖图，要多久","参考这两张图，生成两张新图",
  "生图失败了","生成一张图要多久","生成一张图需要多少钱","生图的工作流在哪","生成一张图需要什么条件"
]) assert.equal(submissionIntent(question),"review",question);
assert.equal(submissionIntent("用 H3 做一条视频",{direct:true}),"once");
for (const text of ["麻烦描述一下这张图片","请说说这个人头发的颜色","识别这张图片","提取画面中的文字"]) {
  assert.equal(submissionIntent(text),"review",text);
  assert.equal(submissionIntent(text,{direct:true}),"review",text);
}
for (const text of ["先看一下这张照片，再画一张海报","画一张竖构图人像，不要画成动漫","把头发改成红色，不要改动背景","生成一张照片，给我看看"]) {
  assert.equal(submissionIntent(text),"image",text);
}
console.log("PASS explicit single-image commands, review-only instructions, manual mode and one-shot opt-in");
assert.equal(validatePlan(story).duration,20);
let rejected=0;
function deny(fn) { assert.throws(fn); rejected++; }
for (const invalid of [
  null,[],{...base,mode:"shell"},{...base,command:"test"},{...base,workflowFile:"other.json"},{...base,prompt:" "},
  {...base,comfyUrl:"http://example.invalid"},{...base,seed:2**31},{...base,seed:-2},{...base,aspectRatio:"22:9"},
  {...base,megapixels:0},{...base,megapixels:.57},{...base,steps:"8"},{...base,steps:0},{...base,steps:1.5},
  {...base,steps:51},{...base,duration:16},{...base,teEnabled:1},{...base,loras:[{name:"x",strength:5}]},
  {...base,loras:[{name:"x",clipStrength:1}]},{...base,loras:[{name:"../not-a-model"}]},
  {...base,loras:[{name:"D:\\new"}]},{...base,unet:"https://example.invalid"},
  {...base,reference:"last-image"},{...base,mode:"seamless",reference:"last-image"},
  {...qwen,sizeMode:"reference"},{...qwen,teEnabled:false},{...qwen,resolution:49},
  {...portrait,sizeMode:{mode:"custom"}},{...portrait,sizeMode:["custom"]},{...portrait,resolution:49},
  {...portrait,comfyUrl:"http://invalid"},{...qwen,sizeMode:"not-a-size"},
  {...qwen,cacheDevice:"other"},{...qwen,loras:[{name:"x",clipStrength:Infinity}]},
  {...story,duration:19},{...story,shotCount:3},{...story,shots:[{...shot,transition:"cut"},shot]},
  {...story,shots:[{...shot,duration:14},{...shot,duration:6}]},
  {...story,shots:[shot,{...shot,sourcePromptId:"old"}]},{...story,directorSecondPass:true},
  {...story,directorMode:"classic"},{...story,shots:[],duration:1},
  {...qwen,storyboard:true},{...base,storyboard:true},{...story,storyboard:"true"},
  {...story,storyboard:true,directorMode:"classic",shots:[shot,shot]},
  {...story,characterPrompt:"不应绕过开关"},{...story,storyboard:true,characterPrompt:{file:"image.png"}},
  {...story,storyboard:true,characterPrompt:"x".repeat(4001)},
  {...story,shots:[{...shot,imagePrompt:"不能混入普通导演台"},shot]},
  {...story,storyboard:true,shots:[{...shot,imageNames:["other.png"]},shot]},
  {...story,storyboard:true,shots:[{...shot,imagePrompt:["123",0]},shot]},
  {...story,storyboard:true,shots:[{...shot,prompt:"<Picture 3> 不存在"},shot]},
  {...story,storyboard:true,context:"<Picture 0>"},
  {...base,mode:"seamless",seamless:{start:9,end:3}},{...base,mode:"seamless",seamless:{url:"http://invalid"}},
  JSON.parse('{"mode":"t2v","prompt":"x","__proto__":{"a":true}}'),
]) deny(()=>validatePlan(invalid));
for (const [mode,files] of [
  ["i2v",[]],["flf2v",[picture]],["i2v",[video]],["t2v",[picture]],["qwen-t2i",[audio]],
  ["qwen-edit",Array(17).fill(picture)],["director",[video]],["ref2va",[audio]],["seamless",[picture]],
  ["seamless",[{...video,size:200*1024*1024+1}]],["qwen-edit",[{...picture,type:"text/html"}]],
]) deny(()=>checkMedia({mode},files));

const defaults={unet:"fl.safetensors",ref2vaUnet:"ref.safetensors",clip:"text",ref2vaClip:"vl",
  lora:"legacy",fl2vaLora:"fl-turbo",ref2vaLora:"ref-turbo"};
const fl="H3\\fl-turbo.safetensors", refTurbo="one/ref-turbo.safetensors";
const names=["other/Turbo.safetensors","unrelated-turbo",refTurbo,fl];
for (const alias of ["Turbo","默认 Turbo LoRA","H3 Turbo","turbo lora"]) assert.ok(isTurboAlias(alias));
for (const name of ["Turbo.safetensors","foo/Turbo","Turbo-V2","custom Turbo"]) assert.ok(!isTurboAlias(name));
for (const mode of ["t2v","i2v","flf2v","seamless","director"]) {
  assert.equal(resolveTurbo(names,defaults,mode,"H3/FL.safetensors"),fl);
}
for (const mode of ["ref2va","director"]) assert.equal(resolveTurbo(names,defaults,mode,"ref"),refTurbo);
assert.equal(defaultTurbo([...names,"default/legacy.safetensors"],defaults,false).name,"default/legacy.safetensors");
assert.throws(()=>resolveTurbo([...names,"two/fl-turbo.safetensors"],defaults,"t2v","fl"),/同名/);
assert.throws(()=>resolveTurbo([refTurbo],defaults,"t2v","fl"),/没有找到/);
assert.throws(()=>resolveTurbo([fl],defaults,"ref2va","ref"),/没有找到/);
assert.throws(()=>resolveTurbo(names,defaults,"t2v","unknown"),/主模型/);
assert.throws(()=>resolveTurbo(names,defaults,"ref2va","fl"),/主模型/);
assert.throws(()=>resolveTurbo(names,defaults,"i2v","ref"),/主模型/);
console.log("PASS local Turbo alias, model families, exact names, legacy priority, missing and ambiguous files");
const profile={unet:defaults.unet,clip:defaults.clip};
const state={scannedUrl:"local",modelsScanned:true,models:{unet:["dir/fl.safetensors","dir/ref.safetensors"],clip:["text","vl"]}};
const studio=createAssistantStudio({state,defaults,editors:[],videoProfile:()=>profile,normalizeComfyUrl:()=>"local"});
const ref={...base,mode:"ref2va"};
assert.deepEqual(studio.preparePlan(ref),{...ref,unet:"dir/ref.safetensors",clip:"vl"});
assert.equal(studio.preparePlan({...ref,unet:"custom"}).unet,"custom");
profile.unet="custom";
assert.deepEqual(studio.preparePlan(ref),ref);
profile.unet=defaults.unet;
state.models.unet.push("other/ref.safetensors");
assert.deepEqual(studio.preparePlan(ref),ref);
console.log("PASS assistant plan, 8 media modes, LoRA order, user models and "+rejected+" rejected inputs");
