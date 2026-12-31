import { checkHybridPlan } from "./hybrid-director.js?v=20261230-9";

// A local action on a specific completed task. Never take a workflow, URL or
// input path from a conversation, and never reuse an already rendered shot.
export function canAddReferences(task) {
  const c=task?.hybridSource;
  return task?.status==="success" && task.mode==="director" && c?.mode==="director" &&
    !!task.recipe && !!c.directorHybrid && !!c.directorSegments?.length &&
    !c.directorImages?.length && !c.directorVideos?.length && !c.directorAudios?.length &&
    c.directorSegments.every(s=>!s.sourcePromptId && !s.imageNames?.length && !s.audioNames?.length);
}

export function canResumeDirector(task) {
  const c=task?.hybridSource;
  return task?.mode==="director" && task.assembly==="disk" && task.status==="failed" &&
    !!task.recipe && !!c?.directorHybrid && !!c.directorSegments?.length &&
    c.directorSegments.every(s=>!s.sourcePromptId) && !!task.recipe.referenceUsage?.verified;
}

function verifyDirector(task, config, plan, counts) {
  checkHybridPlan(config,plan);
  if (JSON.stringify(plan.referenceCounts)!==JSON.stringify(counts)) {
    throw new Error("未能核实每镜都使用了全部附图，已停止。请检查工作站版本与参考图。");
  }
  const joinOnly=plan.director.joinOnly;
  if (!plan.preflightOnly || !/^[0-9a-f]{64}$/i.test(plan.workflowFingerprint) || plan.mode!=="director" ||
      plan.seed!==config.seed || plan.steps!==config.steps || plan.samplerName!==config.samplerName ||
      plan.baseWidth+" × "+plan.baseHeight!==task.dimensions || (task.assembly && plan.director.assembly!==task.assembly) ||
      plan.loraCount!==(joinOnly ? 0 : config.loras.filter(l=>l.active!==false).length) ||
      (!joinOnly && (plan.teEnabled!==(task.teActive ?? config.teEnabled) ||
        (task.scheduler && plan.scheduler!==task.scheduler) || (task.loraLoader && plan.loraLoader!==task.loraLoader)))) {
    throw new Error("预检与原片的模型、采样、加速或合成配置不一致，未提交。");
  }
}

export async function checkImageReplay(task, images, guard, {validateReferenceFiles,uploadDirectorAsset,fetchJson,registerTask}) {
  guard();
  if (!canAddReferences(task) || !images.length || images.length>9 || images.some(f=>!f.type.startsWith("image/"))) {
    throw new Error("仅支持给无素材的原分镜补 1 到 9 张图片。");
  }
  const {comfyUrl}=task, config=structuredClone(task.hybridSource), recipe=structuredClone(task.recipe);
  await validateReferenceFiles(true,{images,videos:[],audios:[]},true);
  config.directorImages=[];
  for (const image of images) {
    guard();
    config.directorImages.push(await uploadDirectorAsset(image,comfyUrl));
  }
  const names=config.directorImages.map(x=>x.file.split(/[\\/]/).pop());
  if (new Set(names).size!==images.length) throw new Error("上传后的图片有重名，已停止预检。");
  for (const shot of config.directorSegments) shot.imageNames=names.slice();
  recipe.referenceUsage={counts:config.directorSegments.map(()=>images.length),verified:true,storyboard:false};
  return checkSubmission(task,config,recipe,guard,fetchJson,registerTask);
}

export function checkInterruptedDirector(task,guard,{fetchJson,registerTask}) {
  if (!canResumeDirector(task)) throw new Error("缺少已核对的原分镜，无法恢复。");
  return checkSubmission(task,structuredClone(task.hybridSource),structuredClone(task.recipe),guard,fetchJson,registerTask,true);
}

async function checkSubmission(task,config,recipe,guard,fetchJson,registerTask,recover=false) {
  const {comfyUrl}=task, {counts}=recipe.referenceUsage;
  const send=(path,extra={})=>fetchJson(path,{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({comfyUrl,config,...extra})},120000);
  guard();
  let plan=await send("/api/preflight",recover ? {inspectInterrupted:task.id} : {});
  guard();
  verifyDirector(task,config,plan,counts);
  const parts=[];
  if (recover) {
    const saved=plan.director.checkpoints;
    if (!Array.isArray(saved) || !saved.length || saved.length>counts.length) throw new Error("没有找到匹配的分镜，未提交。");
    for (const [i,file] of saved.entries()) {
      if (!/^[A-F0-9]{64}$/.test(file.sha256) || file.subfolder!=="video/H3Director/parts" || file.type!=="output" ||
          !/^shot\d\d_[A-F0-9]{20}_00001_\.mp4$/.test(file.filename) || Number(file.filename.slice(4,6))!==i+1) {
        throw new Error("分镜文件或顺序异常，未提交。");
      }
      const sourcePromptId=task.id;
      Object.assign(config.directorSegments[i],{sourcePromptId,checkpointHash:file.sha256});
      parts.push({sourcePromptId,file});
    }
    plan=await send("/api/preflight");
    guard();
    verifyDirector(task,config,plan,counts.map((n,i)=>i<parts.length ? -1 : n));
  }
  let sent=false;
  async function submit() {
    guard();
    if (sent) throw new Error("此方案已提交，请查看队列。");
    sent=true;
    const result=await send("/api/generate",{expectedWorkflowFingerprint:plan.workflowFingerprint});
    if (!result.prompt_id) throw new Error("未收到任务编号，请先查看队列，避免重复提交。");
    return registerTask(comfyUrl,config,result,recipe,plan,parts);
  }
  return {plan,recipe,submit,parts};
}
