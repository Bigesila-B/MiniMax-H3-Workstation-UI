import { checkMedia, mediaGroups, validatePlan, resolveSamplingNames } from "./assistant-plan.js?v=20261231-8";
import { bindStoryboard, completeStoryboard, storyboardPrompts } from "./assistant-storyboard.js?v=20261231-2";
import { filePart, isTurboAlias, resolveTurbo } from "./h3-turbo.js?v=20261230-5";
import { workbenchDraft } from "./assistant-draft.js?v=20261231-6";
import { originalInputs } from "./assistant-references.js?v=20261231-8";

const $ = id => document.getElementById(id);
const isQwen = mode => mode.startsWith("qwen-");
const typeKeys = ["images","videos","audios"];
const flatten = media => typeKeys.flatMap(k => media[k]);
const equalFiles = (a,b) => a.length === b.length && a.every((file,i) => file === b[i]);
const modelFields = {unet:"unet",clip:"clip",videoVae:"vae",audioVae:"vae",vae:"vae"};

function resolveName(list, input) {
  if (list.includes(input)) return input;
  const matches = list.filter(name => filePart(name) === filePart(input));
  if (matches.length === 1) return matches[0];
  throw new Error((matches.length ? "有同名模型，请指定子目录 " : "当前工作站未找到模型 ") + input);
}

export function createAssistantStudio({
  state, defaults, videoProfile, getDefaultLora, editors, qwen, hybrid, seamless, selectStudio, updateMode, syncDuration, syncPromptDraft, saveSettings,
  readVideoSettings, directorTotalSeconds, directorPromptMode,
  renderLoras, renderDirectorSegments, createDirectorSegment, validateReferenceFiles, replaceReferences, setImage,
  updateTeSpeedControls, getCapabilities, normalizeAspectRatio, normalizeComfyUrl, scanModels, runVideo, fileViewUrl, syncAutomaticLora, fetchJson,
}) {
  const currentMode = () => document.body.dataset.studio === "qwen" ? qwen.currentMode() : state.mode;
  // A checked card shows the resolved filename. Keep the user's "default"
  // intent locally so applying that same card again doesn't pin it as a custom LoRA.
  const automaticDrafts = new WeakSet();
  let edits = 0;
  function trackEdit(event) {
    if (!event.isTrusted || (event.type === "click" && !event.target.closest("button"))) return;
    edits++;
  }
  for (const target of editors) {
    for (const type of ["input","change","drop","click"]) target.addEventListener(type,trackEdit,true);
  }
  function preparePlan(plan) {
    if (!state.modelsScanned || state.scannedUrl !== normalizeComfyUrl()) return plan;
    if (plan.samplerName || plan.scheduler) {
      const options = id => [...$(id).options].map(o => o.value).filter(Boolean);
      plan = isQwen(plan.mode) ? resolveSamplingNames(plan,options("qSampler"),options("qScheduler"))
        : resolveSamplingNames(plan,options("samplerNameOptions"));
    }
    // Only pair the workstation's two known H3 defaults. Never guess a custom model or a LoRA.
    if (isQwen(plan.mode) || plan.mode === "seamless" || plan.unet) return plan;
    const profile = videoProfile(plan.mode) || defaults;
    const ref = plan.mode === "ref2va" || plan.mode === "director";
    const from = ref ? defaults.unet : defaults.ref2vaUnet;
    if (filePart(profile.unet) !== filePart(from)) return plan;
    const preferred = (list, name) => {
      const matches = list.filter(s => filePart(s) === filePart(name));
      return matches.length === 1 ? matches[0] : null;
    };
    const unet = preferred(state.models.unet,ref ? defaults.ref2vaUnet : defaults.unet);
    if (!unet) return plan;
    const next = {...plan,unet};
    if (!plan.clip && filePart(profile.clip) === filePart(ref ? defaults.clip : defaults.ref2vaClip)) {
      const clip = preferred(state.models.clip,ref ? defaults.ref2vaClip : defaults.clip);
      if (clip) next.clip = clip;
    }
    return next;
  }
  // Resolve the same file aliases for display and execution. Only mutate the
  // private copy returned by validatePlan, never the editor or chat history.
  function bindFiles(plan,automaticTurbo=false) {
    const mode=plan.mode;
    for (const [key,folder] of Object.entries(modelFields)) {
      if (plan[key]) plan[key] = resolveName(state.models[folder],plan[key]);
    }
    for (const row of plan.loras || []) {
      if (!isQwen(mode) && isTurboAlias(row.name)) {
        const unet = plan.unet || (videoProfile(mode) || defaults).unet;
        row.name = resolveTurbo(state.models.lora,defaults,mode,unet);
        plan.unet = resolveName(state.models.unet,unet);
        automaticTurbo = mode !== "seamless" && plan.loras.length === 1 && row.active && row.strength === 1;
      } else row.name = resolveName(state.models.lora,row.name);
    }
    return automaticTurbo;
  }

  // Read-only preview. A Qwen edit can use its own input tray, and switching
  // between Seed Hunter and regular H3 selects a different model profile.
  function previewSettings(data,hasImage) {
    const plan=preparePlan(validatePlan(data));
    const scanned=state.modelsScanned && state.scannedUrl===normalizeComfyUrl();
    let issue="";
    if (scanned) {
      try { bindFiles(plan); } catch (error) { issue=error.message; }
    }
    if (isQwen(plan.mode)) return {recipe:{...qwen.draft(plan.mode),...plan},issue};
    const profile=videoProfile(plan.mode);
    const recipe={...readVideoSettings(),...profile,loras:profile.loras || [],...plan};
    // An old timeline or trim selection belongs only to the open editor.
    delete recipe.directorHybrid;
    delete recipe.directorSegments;
    delete recipe.seamless;
    const continuation=plan.mode==="seamless";
    recipe.teEnabled=!continuation && (plan.teEnabled ?? $("teEnabled").checked);
    recipe.rtxUpscale=!continuation && (plan.rtxUpscale ?? $("rtxUpscale").checked);
    recipe.teAvailable=scanned ? getCapabilities()?.TEspeed : null;
    if (continuation) {
      recipe.seamless={...seamless.snapshot(),...plan.seamless};
    } else if (profile.loraModeDefaults && !plan.loras) {
      const name=scanned && getDefaultLora(plan.mode,recipe.unet);
      recipe.loras=name ? [{name,strength:1,active:true}] : scanned ? [] : null;
    }
    if (plan.mode==="director") {
      recipe.directorMode=plan.directorMode || "hybrid";
      if (recipe.directorMode==="hybrid") {
        const options=hybrid.options();
        recipe.strategy=plan.strategy ?? "auto";
        for (const key of ["noMusic","assembly","overlap"]) recipe[key]=plan[key] ?? options[key];
      }
    }
    const guide=plan.storyboard ? {...qwen.draft(hasImage ? "qwen-edit":"qwen-t2i"),
      aspectRatio:recipe.aspectRatio,sizeMode:"custom"} : null;
    return {recipe,guide,issue};
  }

  function existing(mode = currentMode()) {
    if (mode === "qwen-edit") return qwen.references();
    if (mode === "i2v") return [state.firstFrame].filter(Boolean);
    if (mode === "flf2v") return [state.firstFrame,state.lastFrame].filter(Boolean);
    if (mode === "director" || mode === "ref2va") return [...state.referenceImages,...state.referenceVideos,...state.referenceAudios];
    if (mode === "seamless") return [seamless.source()].filter(Boolean);
    return [];
  }
  function context(files, includeDraft, results, lastTask, storyboard, reusedImages=false) {
    const mode = currentMode();
    const assets = mediaGroups(files);
    const input = { mode, attachments:Object.fromEntries(typeKeys.map(k => [k,assets[k].length])), results };
    if (reusedImages) input.attachments.source="previous-upload";
    if (storyboard) input.storyboard = true;
    if (lastTask) input.lastTask = {mode:lastTask.mode,status:lastTask.status};
    if (includeDraft) {
      const video=readVideoSettings();
      const timeline=video.directorHybrid ? hybrid.snapshot() : null;
      Object.assign(input,workbenchDraft(isQwen(mode),qwen.draft(),video,{
        capabilities:getCapabilities(), loraModeDefaults:state.loraModeDefaults===true,
        selection:video.seamless ? seamless.selection() : null,
        directorTotalSeconds, directorPromptMode, automaticCount:timeline?.count===0,
        transitions:timeline?.shots.map(shot=>shot.transition),
        images:state.referenceImages, audios:state.referenceAudios,
      }));
      const pool=mediaGroups(existing(mode));
      input.workbenchMedia=Object.fromEntries(typeKeys.map(key=>[key,pool[key].length]));
      if (mode==="i2v" || mode==="flf2v") input.workbenchMedia.firstFrame=!!state.firstFrame;
      if (mode==="flf2v") input.workbenchMedia.lastFrame=!!state.lastFrame;
    }
    return JSON.stringify(input);
  }

  function setupDirector(plan) {
    if (plan.directorMode === "classic") {
      hybrid.applyRecipe({directorHybrid:null});
      state.directorSegments = plan.shots.map(row => createDirectorSegment(row.prompt,row.duration));
    } else {
      const options = hybrid.options();
      const {duration, strategy="auto", context="", overlap=options.overlap,
        noMusic=options.noMusic, assembly=options.assembly, shots=[]} = plan;
      hybrid.restore({enabled:true, count:shots.length || plan.shotCount || 0,
        options:{totalSeconds:duration,strategy,context,overlap,noMusic,assembly}, shots});
    }
  }

  function applyVideo(plan, media, automaticTurbo) {
    const {mode} = plan;
    if (mode === "director") setupDirector(plan);
    updateMode(mode);
    if (mode === "i2v" || mode === "flf2v") {
      setImage("first",media.images[0]);
      if (mode === "flf2v") setImage("last",media.images[1]);
    } else if (mode === "ref2va" || mode === "director") {
      replaceReferences(media);
    } else if (mode === "seamless") {
      const src = media.videos[0];
      if (src !== seamless.source()) seamless.select(src, !plan.aspectRatio);
      const {start,end,...opts} = plan.seamless || {};
      seamless.restore({...seamless.snapshot(),...opts});
      if (start != null) $("seamStart").value = String(start);
      if (end != null) $("seamEnd").value = String(end);
    }
    const models = {unetModel:plan.unet, clipModel:plan.clip, videoVae:plan.videoVae, audioVae:plan.audioVae};
    for (const [id,value] of Object.entries(models)) if (value) $(id).value = value;
    for (const key of ["megapixels","seed","steps","samplerName","loraLoader","teMode","teControl",
      "tePercent1","tePercent2","rtxUpscaleScale","directorSecondPassSteps","directorSecondPassModel"]) {
      if (plan[key] != null) $(key).value = String(plan[key]);
    }
    for (const key of ["teEnabled","rtxUpscale","directorSecondPass"]) {
      if (plan[key] != null) $(key).checked = plan[key];
    }
    if (plan.aspectRatio) $("aspectRatio").value = normalizeAspectRatio(plan.aspectRatio);
    if (plan.loras) {
      state.loras = plan.loras.map(row => ({...row}));
      state.loraModeDefaults = automaticTurbo;
    } else syncAutomaticLora();
    $("promptInput").value = plan.prompt;
    syncPromptDraft();
    $("samplerName").dispatchEvent(new Event("input"));
    updateTeSpeedControls();
    renderDirectorSegments();
    syncDuration(mode !== "director" && plan.duration || $("durationNumber").value);
    saveSettings();
  }

  async function execute(data, files, action, profile, checkProfile, automatic=false) {
    const version = edits;
    if (!["apply","check","submit"].includes(action)) throw new Error("无法识别这项操作。");
    let plan = validatePlan(data);
    if (plan.storyboard && action === "submit") throw new Error("请先完成角色和分镜图。");
    const media = checkMedia(plan,files);
    const mode = plan.mode, image = isQwen(mode);
    const url = normalizeComfyUrl();
    const scanned = () => state.modelsScanned && state.scannedUrl === url;
    const needsCatalog = action !== "apply" || Object.keys(modelFields).some(key => plan[key]) || plan.loras?.length;
    if ($("generateButton").disabled || $("qGenerate").disabled || $("hybridPlan").disabled) {
      throw new Error("工作台正在提交或编排，请稍后再操作。");
    }
    if (needsCatalog && !scanned()) await scanModels();
    if (needsCatalog && !scanned()) throw new Error("请先连接 ComfyUI 并扫描模型。你仍可以把普通方案填入工作台。");
    // A card can arrive before scanning finishes. Resolve the destination
    // profile first, then bind aliases once, inside the local workstation.
    plan = preparePlan(plan);
    const automaticTurbo=bindFiles(plan,automaticDrafts.has(data));
    if (plan.storyboard && /fl2va/i.test(filePart(plan.unet || (videoProfile(mode) || defaults).unet || ""))) {
      throw new Error("角色分镜需要 H3 Ref2VA，请更换当前的 FL2VA 主模型。");
    }
    if (plan.teMode) {
      const options = [...$("teMode").options].map(opt => opt.value);
      const selected = options.find(value => value.toLowerCase() === plan.teMode.trim().toLowerCase());
      if (selected) plan.teMode = selected;
      else if (plan.teEnabled === false || getCapabilities()?.TEspeed === false) delete plan.teMode;
      else throw new Error("当前 TE-Speed 不支持「"+plan.teMode+"」，可选 "+options.join("、")+"。");
    }
    if (plan.tePercent1 != null && plan.tePercent2 != null && plan.tePercent1 > plan.tePercent2) throw new Error("加速起点不能大于终点。");
    if (mode === "director" || mode === "ref2va") {
      const mixed = mode === "director" && plan.directorMode !== "classic";
      await validateReferenceFiles(!mixed,media,mixed);
    }
    const apply = image ? await qwen.prepareDraft(plan,media.images) : () => applyVideo(plan,media,automaticTurbo);
    checkProfile();
    if (url !== normalizeComfyUrl() || version !== edits) throw new Error("工作台参数或服务地址发生变化，请重新检查。");
    const before = existing(mode);
    const replaces = before.length && !equalFiles(before,flatten(media));
    // Use chat inputs directly when another set is open in the editor.
    const separate = automatic && action === "submit" && mode === "qwen-edit" && replaces;
    const discardImages=!plan.storyboard && mode==="director" && !media.images.length && state.referenceImages.length;
    const confirmText=discardImages ? "本次导演台没有参考图。继续将移除工作台的 "+discardImages+" 张图，各镜头都不会参考它们。确定继续吗？"
      : "助手将用本次选择的素材替换该模式下的已有素材，继续吗？";
    if (replaces && !separate && !window.confirm(confirmText)) {
      throw new Error("已保留工作台原素材，未执行。");
    }
    if (mode === "director") {
      const old = plan.directorMode === "classic" ? state.directorSegments : hybrid.snapshot().shots;
      if (old.some(s => s.prompt && !s.written) && !old.every((s,i) => !s.prompt || s.prompt === plan.shots?.[i]?.prompt) &&
          !window.confirm("新方案会替换现有分镜文字，继续吗？")) throw new Error("已保留原分镜，未执行。");
    }
    const expectedMode = separate ? currentMode() : mode;
    if (!separate) {
      selectStudio(image ? "qwen" : "h3");
      apply();
      renderLoras();
    }
    if (action === "apply") {
      $(image ? "qPrompt" : "promptInput").scrollIntoView({block:"center"});
      return {};
    }
    // A user editing the form or switching studios during the upload invalidates this request.
    function guard() {
      checkProfile();
      if (version !== edits || currentMode() !== expectedMode || url !== normalizeComfyUrl()) {
        throw new Error("预检期间工作台发生了变化，已停止提交。请核对参数。");
      }
    }
    const result = image ? await qwen.generate(action === "check",guard,separate ? {plan,images:media.images} : null) :
      await runVideo(action === "check",guard,profile,{preparing:plan.storyboard,expectedImages:media.images.slice()});
    if (action === "check") {
      // Reuse the checked random seed and shot choices without paying for another planning call.
      const checked = {...plan,seed:result.plan.seed};
      if (automaticTurbo) automaticDrafts.add(checked);
      if (mode === "director" && hybrid.active()) {
        const shots = hybrid.segments().map(({duration,title,prompt,transition},i) => {
          const imagePrompt = plan.shots?.[i]?.imagePrompt;
          return {duration,title,prompt,transition,...(imagePrompt ? {imagePrompt} : {})};
        });
        if (shots.every(s => s.prompt)) checked.shots = shots;
      }
      result.draft = checked;
    }
    return result;
  }

  async function prepareStoryboard(data, files, profile, checkProfile) {
    const version = edits, url = normalizeComfyUrl();
    const {images:inputs,audios} = checkMedia(data,files);
    let revision;
    function guard() {
      checkProfile();
      if (edits !== version || normalizeComfyUrl() !== url ||
          (revision != null && (currentMode() !== "director" || !hybrid.active() || hybrid.revision() !== revision))) {
        throw new Error("工作台、分镜或地址已更改，已停止后续生成。请重新预检。");
      }
    }
    await qwen.readImages(inputs);
    guard();
    const completed = await completeStoryboard(data,hybrid.options(),request =>
      fetchJson("/api/assistant/director-plan",{
        method:"POST",headers:{"Content-Type":"application/json","X-H3UI-Assistant":"1"},
        body:JSON.stringify({...request,modelId:profile.modelId,connectionId:profile.connectionId}),
      },120000));
    if (automaticDrafts.has(data)) automaticDrafts.add(completed);
    guard();
    // There are no generated files yet. Check the exact timing, transitions,
    // H3 model and audio here. Check the complete graph again after binding.
    const {plan,draft,recipe} = await execute(completed,audios,"check",profile,guard);
    revision = hybrid.revision();
    guard();
    const render = qwen.storyboardRenderer($("aspectRatio").value);
    const prompts = storyboardPrompts(draft,inputs.length > 0);
    const {plan:guide,recipe:guideRecipe} = await render(0,prompts[0],inputs,true,guard,()=>{});
    hybrid.notify("时间轴已预检，图片待绑定。请通过助手方案卡完成角色图和分镜制作。");
    const validate = file => validateReferenceFiles(true,{images:[file],videos:[],audios:[]},true);
    const finish = async (images,checkpoint,onSubmit) => {
      checkpoint();
      const shots = bindStoryboard(draft.shots,images);
      hybrid.restore({...hybrid.snapshot(),shots});
      replaceReferences({images,videos:[],audios});
      $("seed").value = String(draft.seed);
      saveSettings();
      revision = hybrid.revision();
      checkpoint();
      return runVideo(false,checkpoint,profile,{onSubmit,storyboard:true});
    };
    return {plan,draft,recipe,guide,guideRecipe,session:{prompts,inputs,render,finish,guard,validate}};
  }

  async function originalImages(task,signal) {
    const current=()=>task.comfyUrl===normalizeComfyUrl() && state.tasks.includes(task);
    if (!current() || !["director","ref2va"].includes(task.mode) || !/^[a-zA-Z0-9_-]{1,128}$/.test(task.id)) {
      throw new Error("原任务或 ComfyUI 地址已改变，请重新添加原图。");
    }
    const url="/api/history/"+encodeURIComponent(task.id)+"?comfy="+encodeURIComponent(task.comfyUrl);
    const data=await fetchJson(url,{signal},45000);
    const job=data[task.id];
    if (!current() || job?.prompt?.[1]!==task.id || job.status?.status_str!=="success") {
      throw new Error("当前 ComfyUI 找不到已完成的原任务，请重新添加原图。");
    }
    const inputs=originalInputs(job.prompt[2],task.mode);
    if (task.recipe?.referenceUsage?.counts?.some(n=>n!==inputs.length)) {
      throw new Error("原任务记录和实际图片数量不一致，请重新添加原图。");
    }
    return inputs.map(input=>({file:input.filename,url:fileViewUrl(task,input),comfyUrl:task.comfyUrl}));
  }

  function openTask(task) {
    selectStudio(isQwen(task.mode) ? "qwen" : "h3");
    const card = [...$("taskList").children].find(node => node.dataset.taskId === task.id);
    if (!card) throw new Error("任务记录已从工作台移除。");
    card.scrollIntoView({block:"center"});
  }
  function result(task) {
    const image = isQwen(task.mode);
    const format = image ? /\.(png|jpe?g|webp)$/i : /\.(mp4|mov|webm|mkv|m4v)$/i;
    const output = task.outputs?.find(o => o.type === "output" && format.test(o.filename));
    if (!output) return null;
    return {url:fileViewUrl(task,output), file:output.filename, image, comfyUrl:task.comfyUrl};
  }
  return { context, preparePlan, previewSettings, currentMode, existing, execute, prepareStoryboard, openTask, result, originalImages,
    tasks:() => state.tasks, currentServer:normalizeComfyUrl, editRevision:() => edits };
}
