import { checkH3VaeRoles } from "./h3-vae.js?v=20261230-8";
import { excludesUploads, requestedImageCount } from "./assistant-references.js?v=20261231-8";

// Model output is data. Nothing outside this list can reach a workstation control.
export const modeNames = Object.freeze({
  "qwen-t2i": "Qwen 文生图", "qwen-edit": "Qwen 图片编辑",
  t2v: "文生视频", i2v: "图生视频", flf2v: "首尾帧", ref2va: "全能参考",
  seamless: "无缝续接", director: "长视频导演台",
});
const ratios = ["1:1","2:3","3:2","3:4","4:3","9:16","16:9","21:9"];
const choice = (...options) => value => options.includes(value);
const text = (length, required = false) => value =>
  typeof value === "string" && value.length <= length && (!required || !!value.trim());
const number = (low, high, step = 0) => value => Number.isFinite(value) &&
  value >= low && value <= high && (!step || Math.abs(value / step - Math.round(value / step)) < 1e-6);
const flag = value => typeof value === "boolean";
const fileName = value => text(512,true)(value) && !/[:\x00-\x1f]/.test(value) &&
  value.split(/[\\/]/).every(part => part && part.trim() !== "." && part.trim() !== "..");
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
const check = (condition, message) => { if (!condition) throw new Error(message); };
const transition = choice("auto", "cut", "continue");
const overlap = choice(22,39,56);
const basic = {
  mode: choice(...Object.keys(modeNames)), prompt:text(12000,true), aspectRatio:choice(...ratios),
  samplerName:text(128,true), unet:fileName, clip:fileName,
  loraLoader:choice("auto","official"), loras:Array.isArray, reference:choice("last-image","last-video"),
};
const image = {
  negativePrompt:text(12000), megapixels:number(.1,16,.01), steps:number(1,10000,1),
  seed:number(-1,Number.MAX_SAFE_INTEGER,1), cfg:number(0,100,.01), scheduler:text(128,true),
  vae:fileName, cacheDevice:choice("auto","gpu","cpu","off"), cacheDtype:choice("default","int8","int4"),
};
const video = {
  duration:number(1,15,1), megapixels:number(.1,4,.05), steps:number(1,50,1),
  seed:number(-1,2147483647,1), videoVae:fileName, audioVae:fileName,
};
const speed = {
  teEnabled:flag, teMode:text(96,true), teControl:number(0,1,.01),
  tePercent1:number(0,1,.05), tePercent2:number(0,1,.05), rtxUpscale:flag, rtxUpscaleScale:number(1,4,1),
};
const director = {
  duration:number(1,120,1), directorMode:choice("hybrid","classic"), strategy:transition, overlap, noMusic:flag,
  assembly:choice("auto","frames"), context:text(4000), shotCount:number(1,12,1), shots:Array.isArray,
  storyboard:flag, characterPrompt:text(4000,true),
  directorSecondPass:flag, directorSecondPassSteps:number(1,10,1), directorSecondPassModel:fileName,
};
const seam = {
  output:choice("full","overlap","new"), overlap, audio:choice("follow","mute"), mask:choice("ease_in","none"),
  sla:flag, scheduler:choice("beta57","simple"), start:number(0,86400,.01), end:number(.01,86400,.01),
};

// The assistant often copies image-edit settings into text-to-image plans.
// Text-to-image always takes the custom size branch and must not overwrite
// the saved reference-image settings used by later edits.
function normalizeImageSize(plan) {
  if (typeof plan.aspectRatio === "string") {
    const ratio = plan.aspectRatio.normalize("NFKC").trim().match(/^(\d+)\s*[:/]\s*(\d+)(?:\s*\([^()]*\))?$/);
    if (ratio) plan.aspectRatio = ratio[1]+":"+ratio[2];
  }
  if (plan.sizeMode == null) delete plan.sizeMode;
  if (plan.resolution == null) delete plan.resolution;
  if (plan.mode === "qwen-t2i") {
    if (text(64)(plan.sizeMode)) delete plan.sizeMode;
    if (number(0,4096,32)(plan.resolution)) delete plan.resolution;
    return;
  }
  if (typeof plan.sizeMode !== "string") return;
  const mode = plan.sizeMode.trim().toLowerCase().replace(/[\s_-]/g,"");
  if (["","auto","default","自动","默认"].includes(mode)) delete plan.sizeMode;
  else if (["custom","aspectratio","自定义","自定义画幅"].includes(mode)) plan.sizeMode = "custom";
  else if (["reference","followreference","firstimage","跟随首图","跟随处理后的首图"].includes(mode)) plan.sizeMode = "reference";
}

// Resolve display names against this server's options. Never guess a GPU,
// Heun, SDE or other variant by prefix, or change an unknown sampler to Euler.
function optionKey(name) {
  return name.normalize("NFKC").trim().toLowerCase().replace(/\+\+/g,"pp")
    .replace(/[\s_-]+/g,"").replace(/^(euler|dpm2|dpmpp2s)a$/,"$1ancestral");
}
function matchOption(options, input) {
  if (options.includes(input)) return input;
  const key = optionKey(input);
  const matches = options.filter(name => name && optionKey(name) === key);
  return matches.length === 1 ? matches[0] : null;
}
export function resolveSamplingNames(plan, samplers, schedulers = []) {
  const result = {...plan};
  if (plan.scheduler) result.scheduler = matchOption(schedulers,plan.scheduler) || plan.scheduler;
  if (!plan.samplerName) return result;
  const matched = matchOption(samplers,plan.samplerName);
  if (matched) result.samplerName = matched;
  else if (schedulers.length) {
    // Some providers combine the two dropdowns, e.g. "DPM++ 2M SDE Karras".
    const words = plan.samplerName.trim().split(/[\s_-]+/);
    const pairs = [];
    for (let i=1; i<words.length; i++) {
      const sampler = matchOption(samplers,words.slice(0,i).join(" "));
      const scheduler = matchOption(schedulers,words.slice(i).join(" "));
      if (sampler && scheduler && (!result.scheduler || result.scheduler === scheduler)) pairs.push([sampler,scheduler]);
    }
    if (pairs.length === 1) [result.samplerName,result.scheduler] = pairs[0];
  }
  return result;
}

function fields(data, schema, label) {
  check(object(data), label + "格式不正确。");
  for (const key of Object.keys(data)) {
    check(Object.hasOwn(schema,key) && schema[key](data[key]),
      label + "中的 " + key.slice(0,48) + " 不受支持或超出范围，请调整方案。");
  }
}

function checkShots(plan) {
  const classic = plan.directorMode === "classic";
  const rows = plan.shots;
  check(!plan.storyboard || !classic, "Qwen 角色分镜需要按总时长编排，请使用混合导演台。");
  check(plan.storyboard || !plan.characterPrompt, "角色图描述仅用于 Qwen 角色分镜。");
  const validReferences = s => !/<Picture\s+(?![12]>)[0-9]+>/i.test(s);
  if (plan.storyboard) check(validReferences(plan.context || ""), "角色分镜中每镜仅有两张参考图。");
  if (classic) {
    check(rows?.length, "手动分段需要逐镜提示词和时长。");
    check(!["strategy","overlap","noMusic","assembly","context"].some(k => k in plan), "手动分段不支持按总时长编排的选项。");
  }
  if (!classic) check(!Object.keys(plan).some(key => key.startsWith("directorSecondPass")), "二次采样只适用于手动分段。");
  if (rows) {
    check(rows.length >= 1 && rows.length <= 12, "导演台支持 1 至 12 镜。");
    for (const [i, row] of rows.entries()) {
      const spec = {duration:number(1,classic ? 15 : 12,1), prompt:text(12000,true)};
      if (!classic) Object.assign(spec,{title:text(60),transition:!i ? choice("start") : transition});
      if (plan.storyboard) spec.imagePrompt = text(4000,true);
      fields(row,spec,"第 " + (i+1) + " 镜");
      check(row.prompt && row.duration, "请为每个镜头填写时长和画面。");
      if (plan.storyboard) check(validReferences(row.prompt), "第 "+(i+1)+" 镜只能引用角色图和本镜分镜图。");
    }
    const total = rows.reduce((sum,row) => sum + row.duration,0);
    plan.duration ??= total;
    check(total === plan.duration && total <= 120 && (!plan.shotCount || plan.shotCount === rows.length),
      "分镜的时长或数量与整片不一致，请让助手重新分配。");
  }
  if (!classic) {
    check(plan.duration, "请指定长视频的总时长。");
    if (plan.shotCount) check(plan.shotCount <= plan.duration && plan.shotCount * 12 >= plan.duration,
      "每镜需为 1 到 12 秒，请调整分镜数量。");
  }
}

export function validatePlan(data) {
  check(object(data) && basic.mode(data.mode) && basic.prompt(data.prompt), "需要完整的工作站模式与提示词。");
  const plan = { ...data, prompt:data.prompt.trim() };
  const qwen = plan.mode.startsWith("qwen-");
  if (qwen) normalizeImageSize(plan);
  for (const name of qwen ? ["samplerName","scheduler"] : ["samplerName"]) {
    if (typeof plan[name] === "string" && /^(?:default|auto|默认|自动|沿用工作台)$/i.test(plan[name].trim())) delete plan[name];
  }
  const extension = qwen ? (plan.mode === "qwen-edit" ? {sizeMode:choice("reference","custom"),resolution:number(0,4096,32)} : {})
    : plan.mode === "seamless" ? { seamless:object } : { ...speed, ...(plan.mode === "director" ? director : {}) };
  fields(plan, { ...basic, ...(qwen ? image : video), ...extension }, "方案");
  if (!qwen) checkH3VaeRoles(plan);
  // Some providers turn "use current settings" into a literal mode name.
  // Omitting this field preserves the user's TE choice, independently of steps.
  if (plan.teMode && /^(?:default|auto|默认|自动)$/i.test(plan.teMode.trim())) delete plan.teMode;
  if (plan.reference) {
    const modes = plan.reference === "last-image" ? ["qwen-edit","i2v","ref2va","director"] : ["seamless","ref2va"];
    check(modes.includes(plan.mode),"该模式不能使用所选的上次结果，请调整参考方式。");
  }
  if (plan.loras) {
    check(plan.loras.length <= 32, "一次最多安排 32 项 LoRA。");
    plan.loras = plan.loras.map(row => {
      fields(row, {name:fileName,strength:number(-4,4),active:flag,...(qwen ? {clipStrength:number(-4,4)} : {})}, "LoRA");
      check(row.name, "LoRA 必须提供本地模型名。");
      return {...row,name:row.name.trim(),strength:row.strength ?? 1,active:row.active ?? true};
    });
  }
  if (plan.mode === "director") checkShots(plan);
  if (plan.seamless) {
    fields(plan.seamless,seam,"续接选项");
    if (plan.seamless.end != null) check((plan.seamless.start || 0) < plan.seamless.end, "续接位置必须在原片起点之后。");
  }
  if (plan.mode === "qwen-edit" && (plan.aspectRatio || plan.megapixels)) {
    check(plan.sizeMode !== "reference", "跟随首图时不能同时指定自定义画幅。");
    plan.sizeMode = "custom";
  }
  return plan;
}

export function mediaGroups(files) {
  const ofType = type => files.filter(file => file.type.startsWith(type + "/"));
  return {images:ofType("image"),videos:ofType("video"),audios:ofType("audio")};
}

// Resolve "last" by submission order. A queued or failed replacement has
// no result yet. Falling back to an older person/scene would edit the wrong file.
export function recentAssistantResults(submitted) {
  const latest = {}, recent = {}, sources = new Set();
  let lastTask;
  for (const [task,entry] of submitted) {
    latest[task.mode.startsWith("qwen-") ? "last-image" : "last-video"] = entry;
    lastTask = task;
  }
  for (const [key,entry] of Object.entries(latest)) {
    sources.add(entry.id);
    recent[key] = entry.result ?? null;
  }
  // Only advertise ready files to the model. Null locally distinguishes
  // an unfinished/failed job from a new conversation with no prior image.
  const available = Object.keys(recent).filter(key=>recent[key]);
  return {recent,available,sources,lastTask};
}

// The model knows counts and labels, never local file names. Bind the source
// before validation so the card, conversation and final workflow all agree.
export function bindAssistantImages(data, question, files, recent) {
  const plan = {...data};
  const {images} = mediaGroups(files);
  const text = question.replace(/\s+/gu,"");
  const ignore = excludesUploads(text);
  const requestedCount=requestedImageCount(text);
  if (!ignore && requestedCount && ["director","ref2va","t2v","i2v","flf2v"].includes(plan.mode) && requestedCount!==images.length) {
    throw new Error("要求使用 "+requestedCount+" 张原图，当前匹配到 "+images.length+" 张。请先从原任务取回整组图片，已停止提交。");
  }
  if (ignore && plan.reference === "last-image") throw new Error("本条要求不使用旧图，已停止沿用上张图。");
  if (images.length) {
    if (ignore) throw new Error("本条要求不使用参考图。请先移除聊天中的图片，再发送需求。");
    if (plan.mode==="director" && plan.reference==="last-video" ||
        plan.reference==="last-image" && ["qwen-edit","qwen-t2i","i2v","ref2va","director","flf2v","t2v"].includes(plan.mode)) {
      delete plan.reference;
    }
    // Never drop an uploaded image because the LLM returned a text-only mode.
    if (plan.mode === "qwen-t2i") plan.mode = "qwen-edit";
    if (plan.mode === "t2v" || (plan.mode === "i2v" && files.length>1)) {
      const endpoints = /首尾帧|首帧.{0,20}尾帧|开始帧.{0,20}结束帧/u.test(text);
      const animate = /图生视频|首帧|第一帧|动起来|原图动|照片动/u.test(text);
      plan.mode = endpoints ? "flf2v" : animate && files.length===1 ? "i2v" : "ref2va";
    }
  } else if (!files.length && !ignore) {
    const missingUpload = /附件|我(?:刚刚?)?(?:上传|发来|发给你|(?:给你|发)的[这那一张些]{0,3}(?:图|参考图|照片|素材))|图(?:[一二三四五六七八九十]{1,2}|[0-9]{1,2})(?![0-9只个条匹幅张座朵棵:：])|工作台素材/u.test(text);
    const needsOriginal = /(?:这|那|上面|刚才|之前|前面|上传|发来|发给你|发的|工作台|原来|所有|全部|整组|提供).{0,9}(?:参考图|原图|图片|照片|[组套批些张幅]图)|(?:用|参考|结合|按照?|根据|照着|拿|把)(?:我|给你|提供|发|的|全部|所有|这|那|几|张|[一二三四五六七八九十\d]){0,10}(?:参考图|照片|图片)|图[中里](?:的|人物|角色|主角)|<Picture\s*\d+>/iu.test(text);
    if (needsOriginal && ["director","ref2va","t2v","i2v","flf2v"].includes(plan.mode) &&
        !/(?:你|刚|已经|刚才|刚刚)(?:生成|画|做|出)的/u.test(text)) {
      throw new Error("当前对话没有附图。请点原消息的「整组用作参考」，或重新添加原图，已停止提交视频。");
    }
    const previous = /刚才那张|刚(?:刚)?生成|上张图|上一张|刚出的|沿用上[次张]|原图/u.test(text);
    const fresh = /全新|重新生成|从头开始|(?:画|生成|来|做|出)(?:一|1)?[张幅]|文生图/u.test(text);
    const edit = /改成|改为|改一下|换成|换个|换一下|替换|修图|调成|染成|去掉|删掉|加上|其他.{0,6}不变|其余.{0,6}不变/u.test(text);
    if (missingUpload && (plan.reference==="last-image" || ["qwen-t2i","t2v","director"].includes(plan.mode))) {
      throw new Error("当前对话没有附图，请先添加要使用的参考图。");
    }
    const followUp = (!fresh && edit && plan.mode==="qwen-t2i") || (plan.mode==="t2v" && /让[她他它].{0,6}动起来/u.test(text));
    if (!recent["last-image"] && !plan.reference && ["qwen-t2i","t2v","director"].includes(plan.mode) &&
        (previous || (recent["last-image"]===null && followUp))) {
      throw new Error("上一张图片尚不可用，请等它完成后再试，或直接添加参考图。");
    }
    const canReuse = !missingUpload && !plan.reference && recent["last-image"];
    if (canReuse && (previous || !fresh && (edit || plan.mode==="qwen-edit")) && ["qwen-edit","qwen-t2i"].includes(plan.mode)) {
      plan.mode = "qwen-edit";
      plan.reference = "last-image";
    } else if (canReuse && (previous || /让[她他它].{0,6}动起来/u.test(text)) && ["i2v","t2v","ref2va","director"].includes(plan.mode)) {
      if (plan.mode==="t2v") plan.mode="i2v";
      plan.reference = "last-image";
    }
  }
  if (plan.mode==="qwen-edit" && (images.length || plan.reference==="last-image") &&
      !plan.sizeMode && !plan.aspectRatio && plan.megapixels==null) plan.sizeMode="reference";
  return plan;
}

export function checkMedia(plan, files) {
  const media = mediaGroups(files);
  const {images, videos, audios} = media;
  const count = files.length;
  check(count === images.length + videos.length + audios.length, "有无法识别的素材。");
  if (!plan.storyboard && ["director","ref2va","t2v"].includes(plan.mode)) {
    const prompts=[plan.prompt,plan.context,...(plan.shots || []).map(s=>s.prompt)];
    for (const value of prompts) for (const tag of String(value || "").matchAll(/<Picture\s*(\d+)>/gi)) {
      check(Number(tag[1])>=1 && Number(tag[1])<=images.length,
        "提示词引用了图 "+tag[1]+"，当前只有 "+images.length+" 张参考图。请补齐原图后再生成。");
    }
  }
  switch (plan.mode) {
    case "qwen-edit":
      check(images.length > 0 && images.length <= 16 && images.length === count, "图片编辑需要 1 到 16 张图片。");
      break;
    case "i2v":
      check(count === 1 && images.length === 1, "请添加一张首帧图片。");
      break;
    case "flf2v":
      check(count === 2 && images.length === 2, "请按首帧、尾帧的顺序添加两张图片。");
      break;
    case "seamless":
      check(count === 1 && videos.length === 1 && videos[0].size <= 200*1024*1024 &&
        /\.(mp4|mov|webm|mkv|m4v|avi|mpg|mpeg)$/i.test(videos[0].name), "无缝续接需要一段 200 MB 以内的原片。");
      break;
    case "ref2va":
    case "director":
      if (plan.mode === "director" && plan.directorMode !== "classic") {
        check(!videos.length, "按总时长的导演台接受图片和音频。参考视频请用手动分段。");
        if (plan.storyboard) check(images.length <= 16 && audios.length <= 3, "角色分镜最多接收 16 张角色参考图和 3 段音频。");
      } else check(images.length || videos.length, "请添加参考图片或视频。");
      break;
    default:
      check(!count, "纯文字模式不会使用附件。请移除附件，或让助手改用参考模式。");
  }
  return media;
}
