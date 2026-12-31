// Local display only. This never becomes a generation plan or a chat message.
import { qwenCustomSize } from "./qwen.js?v=20261231-7";

const isImage=mode=>mode==="qwen-t2i" || mode==="qwen-edit";
const ratioOf=p=>String(p.aspectRatio || "").split(" ")[0];
const follows=p=>p.mode==="qwen-edit" && p.sizeMode==="reference";
const enabled=row=>row.active!==false && row.enabled!==false;
const onOff=value=>value==null ? "" : value ? "开" : "关";
const seedText=seed=>seed===-1 ? "随机" : seed;
const labels={
  official:"官方",auto:"自动",custom:"自定义",reference:"跟随首图",default:"默认",
  gpu:"GPU",cpu:"CPU",off:"关闭",cut:"独立切镜",continue:"无缝续接",disk:"分段合成",
  frames:"按帧合成",full:"完整视频",overlap:"重叠段与新增段",new:"仅新增段",
  follow:"延续原声",mute:"静音",ease_in:"渐进过渡",none:"锁定重叠帧",
};
const label=value=>Object.hasOwn(labels,value) ? labels[value] : value;
const cleanLoras=rows=>Array.isArray(rows) ? rows.filter(row=>row && typeof row.name==="string" && row.name) : [];
const loraValues=(row,mode)=>{
  const strength=row.strength ?? 1;
  return isImage(mode) && row.clipStrength!=null ?
    ["模型 "+strength,"CLIP "+row.clipStrength] : ["强度 "+strength];
};

// Use checked graph values for the scheduler, loader, frame count and TE.
// A recorded task wins over an earlier check, including a TE retry.
export function displayConfig(recipe,check={},task={}) {
  const p={...recipe};
  p.loras=recipe.loras==null ? null : cleanLoras(recipe.loras);
  p.seed=task.seed ?? check.seed ?? p.seed;
  p.steps=task.steps ?? check.steps ?? p.steps;
  p.samplerName=check.samplerName ?? p.samplerName;
  p.scheduler=task.scheduler || check.scheduler || p.scheduler;
  p.loraLoader=task.loraLoader || check.loraLoader || p.loraLoader;
  if (isImage(p.mode)) return p;
  p.frames=task.frames ?? check.frames;
  p.baseSize=task.dimensions || (check.baseWidth && check.baseHeight ? check.baseWidth+" × "+check.baseHeight : "");
  p.teEnabled=task.teActive ?? check.teEnabled ?? p.teEnabled;
  p.teSkipped=!!task.teNotice || ((task.teRequested ?? recipe.teEnabled) && p.teEnabled===false);
  if (p.mode==="seamless" && task.trim) p.seamless={...p.seamless,...task.trim};
  if (p.mode==="director") {
    const hybrid=p.directorHybrid;
    p.directorMode=p.directorMode || (hybrid ? "hybrid" : "classic");
    p.duration=task.duration ?? p.totalSeconds ?? hybrid?.totalSeconds ?? p.duration;
    p.shotCount=p.shots?.length || p.shotCount || p.directorSegments?.length;
    if (hybrid) Object.assign(p,hybrid);
    p.assembly=task.assembly || check.director?.assembly || p.assembly;
  }
  return p;
}

export function metrics(p) {
  const parts=[];
  if (!isImage(p.mode) && p.duration!=null) parts.push(p.duration+(p.mode==="seamless" ? " 秒采样":" 秒"));
  if (p.mode==="director" && p.shotCount) parts.push(p.shotCount+" 镜");
  if (follows(p)) parts.push("跟随首图");
  else {
    if (ratioOf(p)) parts.push(ratioOf(p));
    if (p.baseSize) parts.push(p.baseSize);
    else if (p.megapixels) parts.push(p.megapixels+" MP");
  }
  if (p.steps) parts.push(p.steps+" 步");
  if (p.seed!=null) parts.push(p.seed===-1 ? "随机种子" : "种子 "+p.seed);
  if (!isImage(p.mode) && p.mode!=="seamless" && p.teEnabled!=null) {
    parts.push(p.teSkipped ? "TE 已跳过" : p.teEnabled && p.teAvailable===false ? "TE 将跳过" : "TE "+onOff(p.teEnabled));
  }
  return parts;
}

// Names retain their model subfolders in the expanded view to distinguish duplicates.
export function parameterRows(p) {
  const rows=[];
  const add=(key,value)=>{ if (value!=null && value!=="") rows.push([key,String(value)]); };
  const image=isImage(p.mode), seam=p.mode==="seamless";
  add("主模型",p.unet);
  add("CLIP",p.clip);
  if (image) add("图像 VAE",p.vae);
  else { add("视频 VAE",p.videoVae); add("音频 VAE",p.audioVae); }
  const loras=cleanLoras(p.loras);
  if (loras.some(enabled)) add("加载器",label(p.loraLoader));
  for (const [i,row] of loras.entries()) {
    add("LoRA "+(i+1),[row.name,enabled(row) ? "启用" : "停用",...loraValues(row,p.mode)].join(" · "));
  }
  if (follows(p)) add("输出尺寸","跟随首图");
  else {
    add("画幅",[ratioOf(p),p.megapixels && p.megapixels+" MP"].filter(Boolean).join(" · "));
    if (image) add("预计尺寸",qwenCustomSize(p.aspectRatio,p.megapixels));
    else add("基础尺寸",p.baseSize);
  }
  if (p.mode==="qwen-edit" && p.resolution!=null) add("参考分辨率",p.resolution || "原图尺寸");
  if (!image && p.duration!=null) add(seam ? "采样时长":"时长",p.duration+" 秒");
  if (p.frames) add(seam ? "采样帧数":"帧数",p.frames);
  add("种子",seedText(p.seed));
  add("步数",p.steps);
  add("采样器",p.samplerName);
  add("调度器",p.scheduler || (seam ? p.seamless?.scheduler : null));
  if (image) {
    add("CFG",p.cfg);
    if (p.frameSeeds?.length) add("分镜种子",p.frameSeeds.map((seed,i)=>"镜 "+(i+1)+" · "+seed).join("\n"));
    add("缓存设备",label(p.cacheDevice));
    if (p.cacheDevice!=="off") add("缓存精度",label(p.cacheDtype));
  } else if (seam) {
    const s=p.seamless || {};
    add("导出范围",label(s.output));
    if (p.totalSeconds!=null) add("成片时长",p.totalSeconds+" 秒");
    if (s.start!=null || s.end!=null) add("原片选段",(s.start ?? 0)+" 秒 → "+(s.end==null ? "片尾" : s.end+" 秒"));
    add("重叠帧数",s.overlap);
    add("过渡蒙版",label(s.mask));
    add("音频",label(s.audio));
    add("SLA",onOff(s.sla));
  } else {
    add("TE 加速",p.teSkipped ? "已跳过" : p.teEnabled && p.teAvailable===false ? "开启，预计跳过" : onOff(p.teEnabled));
    if (p.teEnabled) {
      add("加速模式",p.teMode);
      add("加速控制",p.teControl);
      if (p.tePercent1!=null && p.tePercent2!=null) add("加速范围",p.tePercent1+" – "+p.tePercent2);
    }
    add("RTX 放大",p.rtxUpscale && p.rtxUpscaleScale ? "请求 "+p.rtxUpscaleScale+" 倍" : onOff(p.rtxUpscale));
    if (p.mode==="director") {
      add("导演台",p.directorMode==="classic" ? "手动分段" : "按总时长");
      add("镜头数",p.shotCount);
      if (p.directorMode==="classic") {
        add("二次采样",onOff(p.directorSecondPass));
        if (p.directorSecondPass) {
          add("二采模型",p.directorSecondPassModel);
          add("二采步数",p.directorSecondPassSteps);
        }
      } else {
        add("衔接方式",label(p.strategy));
        add("重叠帧数",p.overlap);
        add("无背景音乐",onOff(p.noMusic));
        add("合成方式",label(p.assembly));
      }
    }
  }
  if (!image) add("清理显存",onOff(p.cleanVram));
  return rows;
}

const el=(tag,cls,text)=>{
  const item=document.createElement(tag);
  if (cls) item.className=cls;
  if (text!=null) item.textContent=text;
  return item;
};

function modelList(p,title) {
  const group=el("div","assistant-models");
  if (title) group.append(el("b","",title));
  const list=el("dl");
  const loras=cleanLoras(p.loras);
  const short=name=>name.split(/[\\/]/).at(-1).replace(/\.(safetensors|ckpt|gguf|pt|pth)$/i,"");
  const row=(key,name,info)=>{
    const value=el("dd");
    const sameName=info && loras.some(item=>item.name!==name && short(item.name)===short(name));
    const file=el("span","assistant-filename");
    if (name) {
      file.title=name;
      const parts=(sameName ? name : short(name)).split(/(?<=[_\\/])/);
      for (const part of parts) file.append(part,el("wbr"));
    } else file.textContent="待选择";
    value.append(file);
    if (info) {
      if (!enabled(info)) value.className="is-disabled";
      const text=enabled(info) ? loraValues(info,p.mode).join(" · ") : "已停用";
      value.append(el("span","assistant-strength",text));
    }
    list.append(el("dt","",key),value);
  };
  row("模型",p.unet);
  if (!loras.length) list.append(el("dt","","LoRA"),el("dd","is-disabled",p.loras==null ? "待核对" : "未启用"));
  else loras.forEach((item,i)=>row(i ? "" : "LoRA",item.name,item));
  group.append(list);
  return group;
}

function fullList(p) {
  const block=el("dl","assistant-parameter-list");
  for (const [key,value] of parameterRows(p)) block.append(el("dt","",key),el("dd","",value));
  return block;
}

export function parameterView(box,title) {
  const heading=el("div","assistant-config-heading");
  const badge=el("span","assistant-config-phase");
  heading.append(el("strong","",title),badge);
  const models=el("div","assistant-model-stack");
  const detail=el("details","assistant-config-detail");
  detail.addEventListener("toggle",()=>{
    if (detail.open) detail.querySelector("summary").scrollIntoView({block:"start"});
  });
  box.append(heading,models,detail);
  return (p,{phase,guide,reference,prompt,issue}={})=>{
    badge.textContent=issue ? "待核对" : phase;
    badge.dataset.state=issue ? "warning" : phase==="已预检" || phase==="已提交" ? "checked" : "draft";
    models.replaceChildren();
    if (guide) models.append(modelList(guide,"Qwen · 角色与分镜"));
    models.append(modelList(p,guide ? "H3 · 整片" : ""));
    if (issue) models.append(el("div","assistant-config-issue",issue));
    const summary=el("summary");
    const text=el("span","assistant-metrics");
    for (const value of [reference,...metrics(p)].filter(Boolean)) {
      if (text.childElementCount) text.append(" · ");
      text.append(el("span",value==="TE 已跳过" || value==="TE 将跳过" ? "assistant-config-issue" : "",value));
    }
    summary.append(text,el("span","assistant-config-more","详情"));
    detail.replaceChildren(summary);
    if (guide) detail.append(el("b","","Qwen · 角色图参数"),fullList(guide),el("b","","H3 · 视频参数"));
    detail.append(fullList(p));
    if (prompt) detail.append(el("b","","提示词与画面"),el("pre","",prompt));
  };
}
