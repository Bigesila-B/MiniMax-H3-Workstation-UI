// Allowlist what the dialogue model can see. Workbench reference files, task
// locations, connection details and the inactive editor's text stay local.
import { h3Size } from "./task-tools.js?v=20261229-4";

function modelName(value) {
  if (typeof value!=="string") return "";
  const name=value.trim();
  if (/^(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:/i.test(name)) return "";
  return /^(?:[a-z]:[\\/]|[\\/]|~[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(name)
    ? name.split(/[\\/]/).at(-1) : name;
}

function core(config) {
  const parameters={
    unet:modelName(config.unet), clip:modelName(config.clip),
    aspectRatio:config.aspectRatio.split(" ")[0], megapixels:config.megapixels,
    seed:config.seed, seedMode:config.seed===-1 ? "random" : "fixed",
    steps:config.steps, samplerName:config.samplerName, loraLoader:config.loraLoader,
    cleanVram:config.cleanVram,
  };
  const loras=config.loras.map(row=>({
    name:modelName(row.name), active:row.active!==false, strength:Number(row.strength ?? 1),
    ...(row.clipStrength!=null ? {clipStrength:Number(row.clipStrength)} : {}),
  }));
  return {mode:config.mode,parameters,loras};
}

function imageDraft(config,active) {
  const draft=core(config);
  Object.assign(draft.parameters,{
    vae:modelName(config.vae), cfg:config.cfg, scheduler:config.scheduler,
    cacheDevice:config.cacheDevice, cacheDtype:config.cacheDtype, dimensions:config.dimensions,
  });
  if (config.mode==="qwen-edit") {
    draft.parameters.sizeMode=config.sizeMode;
    draft.parameters.resolution=config.resolution;
    if (config.sizeMode==="reference") {
      // These controls are hidden while the output follows the first reference.
      delete draft.parameters.aspectRatio;
      delete draft.parameters.megapixels;
    }
  }
  if (active) {
    draft.prompt=config.prompt;
    draft.negativePrompt=config.negativePrompt;
  }
  return draft;
}

// A null selection follows the pool, [] is an explicit empty selection.
// Positions are one-based like the UI. A missing reference has no position.
function positions(names,pool) {
  if (names==null) return "all";
  return names.map(name=>pool.findIndex(file=>file.name===name)+1 || null);
}

function directorSettings(p,config,editor,active) {
  const hybrid=config.directorHybrid;
  p.directorMode=hybrid ? "hybrid" : "classic";
  p.shotCount=config.directorSegments.length;
  p.duration=hybrid ? hybrid.totalSeconds : editor.directorTotalSeconds();
  p.directorSecondPass=config.directorSecondPass;
  if (hybrid) {
    p.strategy=hybrid.strategy;
    p.overlap=hybrid.overlap;
    p.assembly=hybrid.assembly;
    p.noMusic=hybrid.noMusic;
    p.shotCountAuto=editor.automaticCount;
    if (active) p.context=hybrid.context;
  } else {
    p.promptMode=editor.directorPromptMode();
    p.directorSecondPassModel=modelName(config.directorSecondPassModel);
    p.directorSecondPassSteps=config.directorSecondPassSteps;
  }
  if (!active) return;
  p.shots=config.directorSegments.map((shot,index)=>({
    duration:shot.duration, prompt:shot.prompt,
    ...(hybrid ? {
      title:shot.title, transition:shot.transition,
      transitionSetting:index ? editor.transitions[index] || hybrid.strategy : "start",
    } : {}),
    imageIndices:positions(shot.imageNames,editor.images),
    audioIndices:positions(shot.audioNames,editor.audios),
  }));
}

function videoDraft(config,active,editor) {
  const draft=core(config), p=draft.parameters;
  const continuation=config.mode==="seamless";
  const caps=editor.capabilities;
  Object.assign(p,{
    videoVae:modelName(config.videoVae), audioVae:modelName(config.audioVae),
    duration:config.duration, fps:24,
    baseSize:h3Size(config.aspectRatio,config.megapixels,config.directorHybrid ? "hybrid" : config.mode),
    loraModeDefaults:editor.loraModeDefaults, teEnabled:config.teEnabled,
    rtxUpscale:config.rtxUpscale,
  });
  if (continuation) {
    const {output,overlap,mask,audio,scheduler,sla}=config.seamless;
    const {start,end}=editor.selection;
    p.seamless={output,overlap,mask,audio,scheduler,sla,start,end};
  } else {
    Object.assign(p,{
      teMode:config.teMode, teControl:config.teControl,
      tePercent1:config.tePercent1, tePercent2:config.tePercent2,
      teAvailable:caps?.TEspeed ?? null, teStatus:caps?.TEspeedStatus || "unknown",
      rtxUpscaleScale:config.rtxUpscaleScale,
    });
  }
  if (config.mode==="director") directorSettings(p,config,editor,active);
  if (active) draft.prompt=config.prompt;
  return draft;
}

export function workbenchDraft(imageActive,image,video,editor) {
  const qwen=imageDraft(image,imageActive);
  const h3=videoDraft(video,!imageActive,editor);
  return imageActive ? {...qwen,otherStudio:h3} : {...h3,otherStudio:qwen};
}
