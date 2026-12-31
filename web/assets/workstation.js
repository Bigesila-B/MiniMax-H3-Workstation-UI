import { addImageDestination, h3Recipe, initPresets } from "./recipes.js?v=20261229-7";
import { createHybridDirector, checkHybridPlan, addHybridActions, editRedoShot, replayConfig, savedShots } from "./hybrid-director.js?v=20261230-9";
import { addVideoDestination, createSeamlessPanel, seedHunterFrames } from "./seamless.js?v=20261231-6";
import { elapsedLabel, h3Size, mapSegmentFiles } from "./task-tools.js?v=20261231-8";
import { createLoraLibrary } from "./lora-library.js?v=20261104-5";

import { initPerformancePanel } from "./performance.js?v=20261228-3";

import { createQwenStudio, initStudioSwitch, inImageStudio, isImageTask, showTaskImage } from "./qwen.js?v=20261231-7";
import { createDiagnostics } from "./diagnostics.js?v=2";
import { createDependencyCenter } from "./dependencies.js?v=20261231-2";
import { createDirectorTimeline, segmentMaterialPicker, clampDuration, h3SegmentFrames, MAX_DIRECTOR_SEGMENTS } from "./director-timeline.js?v=1";
import { createReferenceMedia } from "./reference-media.js?v=20261230-9";
import { createTaskMonitor, isTaskTerminal } from "./task-monitor.js?v=1";
import { initAiPrompts } from "./ai-prompts.js?v=20261231-3";
import { initAssistant } from "./assistant.js?v=20261231-11";
import { createAssistantStudio } from "./assistant-studio.js?v=20261231-8";
import { defaultTurbo, filePart } from "./h3-turbo.js?v=20261230-5";
import { checkH3VaeRoles, selectH3Vae, wrongVaeRole } from "./h3-vae.js?v=20261230-8";
import { initUpdates } from "./updates.js?v=1";

const WORKFLOW_FILES = {
  t2v: "minimaxH3文生视频基础加速流.json",
  i2v: "minimaxH3图生视频基础加速流.json",
  flf2v: "minimaxH3首尾帧视频基础加速流.json",
  ref2va: "minimaxh3全能参考(图片+视频+音频)+ai提示词生成+加速+Lora.json",
  director: "minimaxH3长视频导演台加速流.json",
  seamless: "minimaxH3无缝续接SeedHunter.json",
};

const DEFAULT_MODELS = {
  unet: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
  clip: "qwen3vl_32b_minimax_h3_int8_convrot.safetensors",
  videoVae: "minimax_h3_video_vae_fp16.safetensors",
  audioVae: "minimax_h3_audio_vae_fp32.safetensors",
  lora: "minimax_h3_turbo_v4_step600_ema",
  fl2vaLora: "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16",
  ref2vaLora: "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16",
  ref2vaUnet: "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
  ref2vaClip: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
};

const STORAGE_KEYS = {
  settings: "minimax-h3-workstation-settings-v2",
  tasks: "minimax-h3-workstation-tasks-v2",
  draft: "minimax-h3-workstation-draft-v1",
  imageTasks: "qwen-image-2.1-workstation-tasks-v1",
};

const ASPECT_RATIO_ALIASES = {
  "1:1": "1:1 (Square)",
  "1:1 (Square)": "1:1 (Square)",
  "2:3": "2:3 (Portrait Photo)",
  "2:3 (Portrait)": "2:3 (Portrait Photo)",
  "2:3 (Portrait Photo)": "2:3 (Portrait Photo)",
  "3:2": "3:2 (Photo)",
  "3:2 (Landscape)": "3:2 (Photo)",
  "3:2 (Photo)": "3:2 (Photo)",
  "3:4": "3:4 (Portrait Standard)",
  "3:4 (Portrait Standard)": "3:4 (Portrait Standard)",
  "4:3": "4:3 (Standard)",
  "4:3 (Landscape Standard)": "4:3 (Standard)",
  "4:3 (Standard)": "4:3 (Standard)",
  "9:16": "9:16 (Portrait Widescreen)",
  "9:16 (Portrait)": "9:16 (Portrait Widescreen)",
  "9:16 (Portrait Widescreen)": "9:16 (Portrait Widescreen)",
  "16:9": "16:9 (Widescreen)",
  "16:9 (Landscape)": "16:9 (Widescreen)",
  "16:9 (Widescreen)": "16:9 (Widescreen)",
  "21:9": "21:9 (Ultrawide)",
  "21:9 (Ultrawide)": "21:9 (Ultrawide)",
};

function normalizeAspectRatio(value) {
  return ASPECT_RATIO_ALIASES[String(value || "").trim()] || "3:4 (Portrait Standard)";
}

function findModelName(list, preferredBase) {
  // 在模型/LoRA 列表里找首选名；忽略子文件夹前缀和扩展名差异
  // （文件被移入 "MiniMax H3" 之类的子文件夹后，旧的裸名字仍应能匹配到）。
  const preferred = String(preferredBase || "").trim();
  if (!preferred || !Array.isArray(list) || !list.length) return "";
  if (list.includes(preferred)) return preferred;
  const lowerBase = preferred.toLowerCase();
  const matches = list.filter((name) => {
    const file = String(name).split(/[\\/]/).pop().toLowerCase();
    return file === lowerBase || file.startsWith(lowerBase + ".");
  });
  return matches[0] || "";
}

const state = {
  mode: "t2v",
  firstFrame: null,
  lastFrame: null,
  referenceImages: [],
  referenceVideos: [],
  referenceAudios: [],
  models: { unet: [], clip: [], vae: [], lora: [] },
  storedModels: {},
  modelsScanned: false,
  // AI 下拉选项加载完成之前保留用户上次的选择。
  pendingAiSelection: { model: "", template: "" },
  loras: [],
  loraModeDefaults: true,
  tasks: [],
  pollers: new Map(),
  clockTimer: null,
  directorSegments: [],
};

// 任务列表内存上限：超出后从最旧的非活跃任务开始丢弃。
// 与 persistTasks 的 slice(0, 30) 不同——那个只管写入 localStorage 的内容，
// 内存里的 state.tasks 若不限制，长时间开着页面不断提交会一直增长（每个任务还带 outputs 数组）。
const MAX_TASKS_IN_MEMORY = 60;

const $ = (id) => document.getElementById(id);
const elements = {
  connectionPill: $("connectionPill"), connectionText: $("connectionText"), comfyUrl: $("comfyUrl"), connectionHint: $("connectionHint"),
  testConnectionButton: $("testConnectionButton"), scanModelsButton: $("scanModelsButton"), modelScanStatus: $("modelScanStatus"),
  modeControl: $("modeControl"), imageUploadArea: $("imageUploadArea"), firstFrameCard: $("firstFrameCard"), lastFrameCard: $("lastFrameCard"),
  firstFrameInput: $("firstFrameInput"), lastFrameInput: $("lastFrameInput"), firstFramePreview: $("firstFramePreview"), lastFramePreview: $("lastFramePreview"),
  referenceUploadArea: $("referenceUploadArea"), referenceImagesInput: $("referenceImagesInput"), referenceVideosInput: $("referenceVideosInput"), referenceAudiosInput: $("referenceAudiosInput"),
  referenceImagesList: $("referenceImagesList"), referenceVideosList: $("referenceVideosList"), referenceAudiosList: $("referenceAudiosList"),
  removeFirstFrame: $("removeFirstFrame"), removeLastFrame: $("removeLastFrame"), promptInput: $("promptInput"), promptCount: $("promptCount"),
  promptUndoButton: $("promptUndoButton"),
  generateAiPromptButton: $("generateAiPromptButton"), aiModelSelect: $("aiModelSelect"), aiTemplateSelect: $("aiTemplateSelect"), aiReadImages: $("aiReadImages"),
  durationRange: $("durationRange"), durationNumber: $("durationNumber"), durationValue: $("durationValue"), aspectRatio: $("aspectRatio"), megapixels: $("megapixels"),
  unetModel: $("unetModel"), clipModel: $("clipModel"), videoVae: $("videoVae"), audioVae: $("audioVae"), loraList: $("loraList"), loraEmpty: $("loraEmpty"),
  addLoraButton: $("addLoraButton"), steps: $("steps"), seed: $("seed"), samplerName: $("samplerName"),
  samplerNameOptions: $("samplerNameOptions"), samplerNamePicker: $("samplerNamePicker"), samplerNameHint: $("samplerNameHint"), randomSeedButton: $("randomSeedButton"),
  teControl: $("teControl"), tePercent1: $("tePercent1"), tePercent2: $("tePercent2"), cleanVram: $("cleanVram"), freeVramButton: $("freeVramButton"),
  teMode: $("teMode"), teModeHint: $("teModeHint"),
  teEnabled: $("teEnabled"), teStatus: $("teStatus"), teReset: $("teReset"), loraLoader: $("loraLoader"),
  // 长视频导演台
  directorPanel: $("directorPanel"), directorSummary: $("directorSummary"), segmentList: $("segmentList"),
  addSegmentButton: $("addSegmentButton"), segmentTotalHint: $("segmentTotalHint"),
  directorSecondPass: $("directorSecondPass"), directorSecondPassModel: $("directorSecondPassModel"),
  directorSecondPassSteps: $("directorSecondPassSteps"),
  timingPanel: $("timingPanel"), durationField: $("durationField"),
  promptFieldLabel: $("promptFieldLabel"), promptDirectorHint: $("promptDirectorHint"),
  rtxUpscale: $("rtxUpscale"), rtxUpscaleScale: $("rtxUpscaleScale"), capabilityNote: $("capabilityNote"), generationSummary: $("generationSummary"), generateButton: $("generateButton"),
  taskList: $("taskList"), taskEmpty: $("taskEmpty"), refreshTasksButton: $("refreshTasksButton"), clearTasksButton: $("clearTasksButton"), toastRegion: $("toastRegion"),
  checkUpdateButton: $("checkUpdateButton"), updateBanner: $("updateBanner"), updateTitle: $("updateTitle"), updateDetail: $("updateDetail"),
  applyUpdateButton: $("applyUpdateButton"), updateCommitLink: $("updateCommitLink"), dismissUpdateButton: $("dismissUpdateButton"),
  freeVramHint: $("freeVramHint"), aiPromptHint: $("aiPromptHint"),
  // 环境自检面板（取代原先写死的「工作流状态」四条 ✓）
  selfCheckRefresh: $("selfCheckRefresh"), selfCheckSummary: $("selfCheckSummary"),
  selfCheckModes: $("selfCheckModes"), selfCheckPackages: $("selfCheckPackages"),
};

let qwen, assistant;
const refreshAssistantPlans=()=>assistant?.refreshPlans();
const currentLoras = () => inImageStudio() ? qwen.loras : state.loras;
const studioTasks = () => state.tasks.filter((task) => isImageTask(task) === inImageStudio());
function saveLoras() {
  if (inImageStudio()) qwen.save();
  else {
    if (state.mode === "seamless") seamless.invalidate();
    state.loraModeDefaults = false;
    saveSettings();
  }
}
function loraChoices() {
  if (!inImageStudio()) return state.models.lora;
  const preferred = (name) => /qwen[._\s-]*(?:image[._\s-]*)?2[._-]?1/i.test(name);
  return [...state.models.lora.filter(preferred), ...state.models.lora.filter((name) => !preferred(name))];
}
const loraLibrary = createLoraLibrary({
  apiUrl, fetchJson, toast,
  getComfy: () => normalizeComfyUrl(),
  getLoras: currentLoras,
  syncNames: (names) => {
    state.models.lora = names;
    if (state.loraModeDefaults) syncAutomaticLora();
    else state.loras = state.loras.map((item) => ({ ...item, name: findModelName(names, item.name) || item.name }));
    if (qwen) {
      for (const item of qwen.loras) item.name = findModelName(names, item.name) || item.name;
      qwen.save();
    }
    renderLoras(); saveSettings();
  },
  add: (name, strength = 1) => {
    const rows = currentLoras();
    const existing = rows.find((item) => item.name === name);
    if (existing && existing.active !== false) return;
    if (existing) existing.active = true;
    else rows.push({ name, strength: Number.isFinite(strength) ? Math.max(-4, Math.min(4, strength)) : 1, active: true });
    renderLoras(); saveLoras();
  },
  remove: (names) => {
    if (state.loras.some((item) => names.includes(item.name))) state.loraModeDefaults = false;
    for (let i = qwen.loras.length - 1; i >= 0; i--) {
      if (names.includes(qwen.loras[i].name)) qwen.loras.splice(i, 1);
    }
    qwen.save();
    state.loras = state.loras.filter((item) => !names.includes(item.name));
    state.models.lora = state.models.lora.filter((name) => !names.includes(name));
    renderLoras(); saveSettings();
  },
});

function normalizeComfyUrl(value = elements.comfyUrl.value) {
  return value.trim().replace(/\/+$/, "");
}

function apiUrl(path, comfyUrl = normalizeComfyUrl()) {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}comfy=${encodeURIComponent(comfyUrl)}`;
}

async function fetchJson(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort",cancel,{once:true});
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
    if (!response.ok) {
      const error = new Error(data?.error || data?.message || "请求失败（HTTP " + response.status + "）");
      error.status = response.status;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort",cancel);
  }
}

function toast(message, type = "") {
  const node = document.createElement("div");
  node.className = `toast ${type}`.trim();
  node.textContent = message;
  const region = elements.toastRegion;
  for (const current of [...region.children]) if (current.textContent === message) current.remove();
  while (region.childElementCount >= 2) (region.querySelector(".toast:not(.error)") || region.firstElementChild).remove();
  region.appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

function setConnection(stateName, text) {
  elements.connectionPill.dataset.state = stateName;
  elements.connectionText.textContent = text;
}

// 基础分辨率（百万像素）：允许留空或输入非法字符时回退默认值 0.4。
// 之前这里直接 Number() 转换，空串会变成 0 —— 0 是合法数字但毫无意义，
// 而 ResolutionSelector 的 megapixels 有取值下界，最终表现为提交后 ComfyUI 报参数错误。
const DEFAULT_MEGAPIXELS = 0.4;
function clampMegapixels(value) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MEGAPIXELS;
  return Math.max(0.1, Math.min(4, parsed));
}

function syncDuration(value) {
  const seconds = clampDuration(value);
  elements.durationRange.value = String(seconds);
  elements.durationNumber.value = String(seconds);
  elements.durationValue.textContent = `${seconds} 秒`;
  updateSummary();
  saveSettings();
}

function updateSummary() {
  const modeLabels = { t2v: "文生视频", i2v: "图生视频", flf2v: "首尾帧视频", ref2va: "全能参考视频", director: "长视频导演台" };
  const ratio = elements.aspectRatio.value.split(" ")[0];
  const pixels = h3Size(ratio, clampMegapixels(elements.megapixels.value), hybrid.active() ? "hybrid" : state.mode);
  const continuation = state.mode === "seamless";
  const frames = hybrid.active() ? hybrid.total() * 24 : state.mode === "director" ? (directorSegmentsLayout().at(-1)?.end || 0) :
    continuation ? seedHunterFrames(clampDuration(elements.durationNumber.value)) : h3SegmentFrames(elements.durationNumber.value);
  const steps = Number(elements.steps.value);
  $("h3Dimensions").textContent = [
    "基础画幅 " + pixels, frames + " 帧", "24 fps", "约 " + Number((frames / 24).toFixed(2)) + " 秒",
    Number.isInteger(steps) && steps >= 1 && steps <= 50 ? "主采样 " + steps + " 步" : "请检查采样步数",
    (state.mode === "director" && !hybrid.active() && elements.directorSecondPass.checked) || (!continuation && elements.rtxUpscale.checked) ? "放大前" : "",
  ].filter(Boolean).join(" · ");
  if (continuation) {
    const estimate = seamless.summary(clampDuration(elements.durationNumber.value));
    elements.generationSummary.textContent = `无缝续接 · ${estimate} · ${ratio} · ${pixels}`;
    return;
  }
  if (state.mode === "director") {
    if (hybrid.active()) {
      const {count,total} = hybrid.summary();
      elements.directorSummary.textContent = count + " 镜 · " + total + " 秒";
      elements.generationSummary.textContent = ["混合导演台",elements.directorSummary.textContent,ratio,pixels].join(" · ");
      updateDirectorPromptHint();
      return;
    }
    const total = directorTotalSeconds();
    const count = directorSegmentCount();
    elements.generationSummary.textContent = `${modeLabels.director} · ${count} 段 · 共约 ${total} 秒 · ${ratio} · ${pixels}`;
    if (elements.directorSummary) {
      elements.directorSummary.textContent = `${count} 段 · 共约 ${total} 秒`;
    }
    if (elements.segmentTotalHint) {
      elements.segmentTotalHint.textContent = `当前 ${count} 段 · 共约 ${total} 秒`;
    }
    updateDirectorPromptHint();
    return;
  }
  elements.generationSummary.textContent = `${modeLabels[state.mode]} · ${clampDuration(elements.durationNumber.value)} 秒 · ${ratio} · ${pixels}`;
}

// The five original modes share their preferences. Seed Hunter has its own sampling and LoRA settings.
let inactiveProfile = null;
const defaultDurationHint = $("durationHint").textContent;
const profileModels = {unet:"unetModel", clip:"clipModel", videoVae:"videoVae", audioVae:"audioVae"};
function currentProfile() {
  const models = Object.fromEntries(Object.entries(profileModels).map(([key,id]) =>
    [key, elements[id].value || state.storedModels[key] || ""]));
  return {
    ...models, duration: clampDuration(elements.durationNumber.value), aspectRatio: normalizeAspectRatio(elements.aspectRatio.value),
    megapixels: elements.megapixels.value, steps: elements.steps.value, samplerName: elements.samplerName.value,
    loras: state.loras.map(lora => ({...lora})), loraModeDefaults: state.loraModeDefaults, loraLoader: elements.loraLoader.value,
  };
}
function otherVideoProfile(continuation) {
  return inactiveProfile || (continuation ? {
    ...DEFAULT_MODELS, clip: DEFAULT_MODELS.ref2vaClip, videoVae: "minimax_h3_video_vae_int8_convrot.safetensors",
    duration: 7, aspectRatio: "9:16", megapixels: 0.5, steps: 6, samplerName: "lcm", loraModeDefaults: false,
  } : { ...DEFAULT_MODELS, duration: 5, steps: 8, megapixels: 0.7, samplerName: "res_multistep", loraModeDefaults: true });
}

function exchangeProfile(continuation) {
  const profile = otherVideoProfile(continuation);
  inactiveProfile = currentProfile();
  state.loras = Array.isArray(profile.loras) ? profile.loras.map(lora => ({...lora})) : [];
  state.loraModeDefaults = profile.loraModeDefaults === true && !continuation;
  elements.loraLoader.value = profile.loraLoader === "official" ? "official" : "auto";
  elements.aspectRatio.value = normalizeAspectRatio(profile.aspectRatio);
  elements.megapixels.value = String(clampMegapixels(profile.megapixels));
  elements.steps.value = profile.steps;
  elements.samplerName.value = profile.samplerName;
  for (const [key, id] of Object.entries(profileModels)) {
    state.storedModels[key] = profile[key] || DEFAULT_MODELS[key];
    elements[id].value = "";
    fillSelect(elements[id], state.models[key.endsWith("Vae") ? "vae" : key], state.storedModels[key]);
  }
  markSamplerValidity(samplerNameCache);
  syncDuration(profile.duration);
  renderLoras();
}

function updateMode(mode) {
  const previousMode = state.mode;
  state.mode = mode;
  const continuation = mode === "seamless";
  if (continuation !== (previousMode === "seamless")) exchangeProfile(continuation);
  if (!continuation) seamless.pause();
  seamless.invalidate();
  $("seamPanel").classList.toggle("hidden", !continuation);
  $("seamAdvanced").classList.toggle("hidden", !continuation);
  elements.teEnabled.closest(".param-group").classList.toggle("hidden", continuation);
  elements.rtxUpscale.closest(".param-group").classList.toggle("hidden", continuation);
  elements.aiReadImages.closest("label").classList.toggle("hidden", continuation);
  $("durationLabel").textContent = continuation ? "采样时长（含重叠）" : "视频时长";
  $("durationHint").textContent = continuation
    ? "采样帧数向上取到 5+17n。实际新增时长需减去重叠段。原片按所选比例居中裁切。"
    : defaultDurationHint;
  if (!elements.generateButton.disabled) elements.generateButton.textContent = continuation ? "开始无缝续接" : "开始生成视频";
  // 仅当用户仍在使用自动默认 LoRA 时，随模式切换普通 Turbo / Ref2V 专用 4-step Turbo。
  // 一旦用户手动新增、删除、启停、改名或改强度，就保留用户配置，不再强制覆盖。
  if (state.loraModeDefaults && previousMode !== mode) {
    syncAutomaticLora();
    renderLoras();
  }
  [...elements.modeControl.querySelectorAll(".segment")].forEach((button) => {
    const active = button.dataset.mode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  elements.imageUploadArea.classList.toggle("hidden", !["i2v", "flf2v"].includes(mode));
  elements.lastFrameCard.classList.toggle("hidden", mode !== "flf2v");
  // 导演台与全能参考共用「参考素材」区；导演台当前只取其中的图片（见下方提示）。
  elements.referenceUploadArea?.classList.toggle("hidden", mode !== "ref2va" && mode !== "director");
  // 导演台与全能参考一样支持图片 / 视频 / 音频三类参考素材，参考区不区分显示。
  const directorMode = mode === "director";
  elements.directorPanel?.classList.toggle("hidden", !directorMode);
  if (directorMode) elements.directorPanel.open = true;
  $("referenceHeadingHint").textContent = hybrid.active() ? "可直接用故事生成，添加参考图有助于稳定角色。支持按镜头选择图片和声音。" : "图片最多 9 张；视频最多 3 段；音频最多 3 段；全部参考素材合计最多 12 个。";
  $("referenceLimitBadge").textContent = hybrid.active() ? "最多 13 张图片 · 每镜最多 9 张 · 3 段音频" : "图片/视频至少一种 · 支持 9 图片 / 3 视频 / 3 音频 / 总数 12";
  $("referenceHelp").textContent = hybrid.active() ? "在各镜头内选择参考素材。每镜选中的图片都从 1 开始编号。" :
    "每个素材都可以预览或移除。浏览器无法读取的视频会交给 ComfyUI 解析。音频需要配合图片或视频提交。";
  // 导演台的时长全部由各分段决定，顶部的「视频时长」不再适用；
  // 主提示词框在导演台里的语义是「全局提示词」（与分段提示词互斥，见 updateDirectorPromptHint）。
  elements.durationField?.classList.toggle("hidden", directorMode);
  elements.timingPanel?.classList.toggle("director-mode", directorMode);
  if (elements.promptFieldLabel) {
    elements.promptFieldLabel.textContent = hybrid.active() ? "故事梗概" : directorMode ? "全局提示词" : continuation ? "续接动作与镜头" : "提示词或简短创意";
  }
  elements.promptInput.placeholder = hybrid.active() ? "写下谁在什么地方、发生了什么，以及你希望的结局。例如，雨夜的灯市里，送信人追赶一只叼走信封的狐狸。" : directorMode
    ? "整条时间线的整体描述。所有分段提示词都留空时，它会复用到每一段。"
    : continuation ? "延续原片的同一个镜头。先描述结尾时人物的位置、动作方向和镜头运动，再写接下来的动作与声音。"
    : "可以输入简单想法，再点击 AI 生成提示词；也可以直接填写最终视频提示词。";
  renderDirectorSegments();
  updateSummary();
  saveSettings();
}

function setImage(slot, file) {
  const isFirst = slot === "first";
  const preview = isFirst ? elements.firstFramePreview : elements.lastFramePreview;
  const card = isFirst ? elements.firstFrameCard : elements.lastFrameCard;
  if (file && !file.type.startsWith("image/")) return toast("请选择图片文件。", "error");
  if (preview.src.startsWith("blob:")) URL.revokeObjectURL(preview.src);
  if (!file) {
    if (isFirst) state.firstFrame = null; else state.lastFrame = null;
    preview.removeAttribute("src");
    card.classList.remove("has-image");
    return;
  }
  if (isFirst) state.firstFrame = file; else state.lastFrame = file;
  preview.src = URL.createObjectURL(file);
  card.classList.add("has-image");
}

function appendOption(select, value, label = value) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}

function fillSelect(select, items, preferred) {
  const current = select.value || preferred;
  const unique = [...new Set(items.filter(Boolean))];
  select.replaceChildren();

  if (!unique.length) {
    appendOption(select, "", "未扫描到本地模型");
    select.disabled = true;
    return;
  }

  unique.forEach((name) => appendOption(select, name));
  select.disabled = false;
  if (select === elements.videoVae || select === elements.audioVae) {
    const role = select === elements.videoVae ? "video" : "audio";
    const label = role === "video" ? "视频" : "音频";
    const selected = selectH3Vae(unique,current,role);
    if (!selected) appendOption(select,"","请手动选择 H3 " + label + " VAE");
    select.value = selected;
    if (wrongVaeRole(current,role) && selected) toast("已纠正不匹配的" + label + " VAE，当前使用 " + selected);
    return;
  }
  // 当前值失效时（例如模型被移进子文件夹），优先按文件名兜底匹配首选模型。
  select.value = unique.includes(current) ? current : (findModelName(unique, preferred) || unique[0]);
}

function fillDatalist(datalist, items) {
  // 把可选项填进 <datalist>，配合 <input list="..."> 使用。
  // 与 fillSelect 的区别：不替换输入框的值、不禁用输入框——用户仍然可以手动输入
  // 列表以外的值（例如自定义节点提供的采样器），只是会失去下拉提示。
  if (!datalist) return 0;
  const unique = [...new Set((items || []).filter((item) => typeof item === "string" && item.trim()))];
  datalist.replaceChildren();
  unique.forEach((item) => {
    const option = document.createElement("option");
    option.value = item;
    datalist.appendChild(option);
  });
  return unique.length;
}

// 采样器候选：从 ComfyUI 的 /object_info 里读 KSampler 系节点的 sampler_name 选项。
// 这些节点任取其一即可拿到完整列表（ComfyUI 全局只有一套采样器注册表）。
// 拿不到时返回空数组，输入框保持可手动输入，不阻断使用。
const SAMPLER_NODE_CLASSES = ["KSampler", "KSamplerAdvanced", "KSamplerSelect", "SamplerCustom"];
function collectSamplerNames(objectInfo) {
  if (!objectInfo || typeof objectInfo !== "object") return [];
  return findNodeOptions(objectInfo, SAMPLER_NODE_CLASSES, ["sampler_name"]);
}

// 本机采样器候选的最近一次结果：输入框被手动编辑时要重新判断「这个名字本机到底有没有」，
// 不能为此再去重扫一遍 ComfyUI。
let samplerNameCache = [];

// 输入框里填的采样器不在本机列表时给出提示。
// 只提示、不强行改值——用户可能有意使用自定义节点提供的采样器，替用户改掉更糟。
function markSamplerValidity(names) {
  const input = elements.samplerName;
  if (!input) return;
  const list = Array.isArray(names) ? names : [];
  const current = input.value.trim();
  if (list.length && current && !list.includes(current)) {
    input.title = `当前填写的「${current}」不在本机采样器列表中，提交可能失败。可从右侧下拉里选择。`;
  } else {
    input.removeAttribute("title");
  }
}

// 下拉是「选择动作」而不是状态显示：选完立刻回到占位项。
// 为什么不复读输入框的值：左边本来就是同一个值的输入框，右边再显示一遍会看起来像两个重复控件，
// 而且下拉的宽度会把输入框挤窄。保持「选择…」既省空间，也让「点了会弹出列表」这件事一目了然。
// 附带好处：连续选同一个采样器两次也能各触发一次 change（value 每次都从占位项变过去）。
function resetSamplerPicker() {
  const picker = elements.samplerNamePicker;
  if (picker) picker.value = "";
}

// 把本机 ComfyUI 的真实采样器列表填进右侧下拉。
// 为什么不能只靠 <datalist>：它在不少浏览器里不点那个极小的箭头就不弹列表，用户根本发现不了；
// 显式的 <select> 一眼就知道「这里能选」。datalist 仍然保留，手打时有自动补全。
// 列表为空（还没扫描过模型 / ComfyUI 没起来）时禁用下拉，避免点开一个空菜单。
function applySamplerPicker(names) {
  const picker = elements.samplerNamePicker;
  if (!picker) return;
  samplerNameCache = [...new Set((names || []).filter((item) => typeof item === "string" && item.trim()))];

  picker.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = samplerNameCache.length ? "选择…" : "（先扫描模型）";
  picker.appendChild(placeholder);
  samplerNameCache.forEach((name) => {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    picker.appendChild(option);
  });
  picker.disabled = samplerNameCache.length === 0;
  if (elements.samplerNameHint) {
    elements.samplerNameHint.textContent = samplerNameCache.length
      ? `下拉里是本机 ComfyUI 现有的 ${samplerNameCache.length} 个采样器；也可以在左边直接输入其它名称。`
      : "下拉列表取自本机 ComfyUI（点「扫描模型」后填充）。也可以直接在左边输入其它采样器名。";
  }
  resetSamplerPicker();
}

function getDefaultLora(mode=state.mode, unet=elements.unetModel.value) {
  const reference = mode === "ref2va" || (mode === "director" && /ref2va/i.test(unet));
  // Do not introduce a new automatic FL2V LoRA for a custom model.
  if (!reference && filePart(unet) !== filePart(DEFAULT_MODELS.unet)) {
    return findModelName(state.models.lora, DEFAULT_MODELS.lora);
  }
  return defaultTurbo(state.models.lora, DEFAULT_MODELS, reference).name || "";
}

function syncAutomaticLora() {
  if (!state.loraModeDefaults || state.mode === "seamless") return;
  const name = getDefaultLora();
  state.loras = name ? [{ name, strength: 1, active: true }] : [];
}

function recursivelyCollectOptions(value, result = []) {
  if (!value) return result;
  if (Array.isArray(value)) {
    if (value.length && value.every((item) => typeof item === "string")) result.push(...value);
    else value.forEach((item) => recursivelyCollectOptions(item, result));
  } else if (typeof value === "object") {
    Object.values(value).forEach((item) => recursivelyCollectOptions(item, result));
  }
  return result;
}

function findNodeOptions(objectInfo, classNames, inputNames) {
  const result = [];
  for (const className of classNames) {
    const node = objectInfo[className];
    if (!node?.input) continue;
    for (const inputName of inputNames) {
      recursivelyCollectOptions(node.input.required?.[inputName], result);
      recursivelyCollectOptions(node.input.optional?.[inputName], result);
    }
  }
  return [...new Set(result.filter((item) => typeof item === "string" && item.trim()))];
}

async function testConnection(showSuccess = true, comfyUrl = normalizeComfyUrl()) {
  if (!/^https?:\/\//i.test(comfyUrl)) throw new Error("ComfyUI 地址必须以 http:// 或 https:// 开头。");
  setConnection("loading", "正在连接 ComfyUI…");
  elements.testConnectionButton.disabled = true;
  try {
    const data = await fetchJson(apiUrl("/api/health", comfyUrl), {}, 15000);
    setConnection("connected", data.device || "ComfyUI 已连接");
    setConnectionHint("");
    // 顺带探测可选节点是否存在：缺 RTX / LoRA 管理器之类的节点时提前禁用或提示，
    // 而不是等用户提交后才从错误里知道（服务端同样会自动降级，双保险）。
    // 手动点「测试连接」时强制重新探测，方便刚装完节点包后立刻生效。
    await loadCapabilities(comfyUrl, showSuccess);
    // 顺带刷新环境自检面板：它复用服务端刚探测好的能力缓存，不额外打 ComfyUI。
    // loadSelfCheck 内部已自行兜底，失败不会冒泡到这里、不影响连接结果。
    loadSelfCheck(comfyUrl, showSuccess);
    dependencyCenter.connected(comfyUrl, showSuccess);
    if (showSuccess) toast("ComfyUI 连接成功。", "success");
    saveSettings();
    return true;
  } catch (error) {
    setConnection("error", "连接失败");
    if (showSuccess) toast(error.message, "error");
    // 地址被安全白名单拦下时，在地址框下方常驻显示原因，避免用户只看到一条会消失的提示。
    setConnectionHint(
      String(error.message || "").includes("WORKSTATION_ALLOW_COMFY_HOSTS")
        ? "该地址不在允许范围内。工作站默认只连接本机与局域网内的 ComfyUI；如需连接其它主机（如公网地址），请先设置环境变量 WORKSTATION_ALLOW_COMFY_HOSTS 并重启服务。"
        : ""
    );
    return false;
  } finally {
    elements.testConnectionButton.disabled = false;
  }
}

// 在 ComfyUI 地址下方常驻显示一行说明；传空串即隐藏。
function setConnectionHint(message) {
  const hint = elements.connectionHint;
  if (!hint) return;
  if (message) {
    hint.textContent = message;
    hint.classList.remove("hidden");
  } else {
    hint.textContent = "";
    hint.classList.add("hidden");
  }
}

// Persist all workflow notices on the job, including late fallbacks. Transient toasts stay short.
function showWorkflowNotes(content, task) {
  const notes = (task.warnings || []).filter((text) => text !== task.teNotice);
  if (!notes.length || content.querySelector(".task-notes")) return;
  const details = document.createElement("details");
  details.className = "task-notes";
  const summary = document.createElement("summary");
  summary.textContent = "工作流提示 · " + notes.length;
  details.append(summary);
  for (const text of notes) {
    const p = document.createElement("p");
    p.textContent = text;
    details.append(p);
  }
  content.append(details);
}

async function scanModels() {
  if (elements.scanModelsButton.disabled) return;
  const url = normalizeComfyUrl();
  elements.scanModelsButton.disabled = true;
  $("qCheck").disabled = true;
  elements.modelScanStatus.textContent = "正在扫描…";
  try {
    const objectInfo = await fetchJson(apiUrl("/api/object-info", url), {}, 60000);
    const readModelFolder = async (type) => {
      try {
        const result = await fetchJson(apiUrl(`/api/model-list?type=${encodeURIComponent(type)}`, url), {}, 60000);
        return Array.isArray(result) ? result : Array.isArray(result?.files) ? result.files : [];
      } catch (error) { if (type === "loras") throw error; return []; }
    };
    const [unetFiles, clipFiles, vaeFiles, loraFiles] = await Promise.all([
      readModelFolder("diffusion_models"), readModelFolder("text_encoders"), readModelFolder("vae"), readModelFolder("loras"),
    ]);
    if (url !== normalizeComfyUrl()) throw new Error("服务地址已更改，请重新扫描。");
    state.models.unet = [...new Set(unetFiles.filter(Boolean))];
    state.models.clip = [...new Set(clipFiles.filter(Boolean))];
    state.models.vae = [...new Set(vaeFiles.filter(Boolean))];
    state.models.lora = [...new Set(loraFiles.filter(Boolean))];
    state.modelsScanned = true;
    state.scannedUrl = url;
    qwen.setCatalog(state.models, objectInfo, url);

    fillSelect(elements.unetModel, state.models.unet, state.storedModels.unet || DEFAULT_MODELS.unet);
    fillSelect(elements.clipModel, state.models.clip, state.storedModels.clip || DEFAULT_MODELS.clip);
    fillSelect(elements.videoVae, state.models.vae, state.storedModels.videoVae || DEFAULT_MODELS.videoVae);
    fillSelect(elements.audioVae, state.models.vae, state.storedModels.audioVae || DEFAULT_MODELS.audioVae);
    // 顺手把本机 ComfyUI 的真实采样器列表填进 datalist（复用同一次 object-info 响应，不额外发请求）。
    // 这样用户从下拉里选就不会填出不存在的采样器名，从而避免提交后被 ComfyUI 校验拒绝。
    // 注意：只是「候选项」，输入框仍允许手动输入其它值。
    const samplerNames = collectSamplerNames(objectInfo);
    fillDatalist(elements.samplerNameOptions, samplerNames);
    // 下拉与 datalist 一起填；若当前保存的采样器不在新列表里，只提示不强改
    // （用户可能有意使用自定义节点提供的采样器）。
    applySamplerPicker(samplerNames);
    markSamplerValidity(samplerNames);
    // 扫描后把旧保存的 LoRA 名归一化成当前库里的名字（文件可能被移入了子文件夹）。
    // 手动选中的文件丢失时保留“未找到”行，由提交校验提示，不能在扫描时静默删掉。
    if (!state.loraModeDefaults) {
      state.loras = state.loras.map((lora) => ({ ...lora, name: findModelName(state.models.lora, lora.name) || lora.name }));
    }
    syncAutomaticLora();
    renderLoras();
    await loraLibrary.refresh();

    const total = state.models.unet.length + state.models.clip.length + state.models.vae.length + state.models.lora.length;
    elements.modelScanStatus.textContent = total ? `已发现 ${total} 个候选` : "未扫描到可用模型";
    toast(total ? "本地 ComfyUI 模型扫描完成。" : "未扫描到可用模型，已阻止提交生成任务。", total ? "success" : "error");
    saveSettings();
  } catch (error) {
    state.modelsScanned = false;
    qwen.unavailable("模型扫描失败，请检查连接并重新检测。");
    elements.modelScanStatus.textContent = "扫描失败";
    toast(`模型扫描失败：${error.message}`, "error");
  } finally {
    elements.scanModelsButton.disabled = false;
    $("qCheck").disabled = false;
  }
}

function renderLoras() {
  const rows = currentLoras();
  const choices = loraChoices();
  elements.loraList.replaceChildren();
  elements.loraEmpty.classList.toggle("hidden", rows.some((item) => item.active !== false && item.name));
  loraLibrary.updateSelection();
  rows.forEach((lora, index) => {
    const row = document.createElement("div");
    row.className = "lora-row";

    const active = document.createElement("input");
    active.type = "checkbox";
    active.checked = lora.active !== false;
    active.title = "启用此 LoRA";
    active.setAttribute("aria-label", "启用 LoRA " + (index + 1));
    active.addEventListener("change", () => {
      lora.active = active.checked;
      elements.loraEmpty.classList.toggle("hidden", rows.some((item) => item.active !== false && item.name));
      loraLibrary.updateSelection();
      saveLoras();
    });

    const select = document.createElement("select");
    select.setAttribute("aria-label", "LoRA 文件 " + (index + 1));
    choices.forEach((name) => appendOption(select, name));
    if (lora.name && !state.models.lora.includes(lora.name)) appendOption(select, lora.name, `未找到：${lora.name}`);
    select.value = lora.name || choices[0] || "";
    select.disabled = !state.models.lora.length;
    select.addEventListener("change", () => {
      lora.name = select.value;
      renderLoras();
      saveLoras();
    });

    const makeStrength = (className, label, key) => {
      const wrapper = document.createElement("label");
      wrapper.className = `lora-strength ${className}`;
      const caption = document.createElement("span");
      caption.textContent = label;
      const controls = document.createElement("div");
      controls.className = "lora-strength-controls";
      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "-4";
      slider.max = "4";
      slider.step = "0.05";
      slider.value = String(lora[key] ?? 1);
      const input = document.createElement("input");
      input.type = "number";
      input.min = "-4";
      input.max = "4";
      input.step = "0.05";
      input.value = slider.value;
      const updateStrength = (value) => {
        const strength = Math.max(-4, Math.min(4, Number(value) || 0));
        lora[key] = strength;
        slider.value = String(strength);
        input.value = String(strength);
        saveLoras();
      };
      slider.addEventListener("input", () => updateStrength(slider.value));
      input.addEventListener("change", () => updateStrength(input.value));
      controls.append(slider, input);
      wrapper.append(caption, controls);
      return wrapper;
    };

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove-lora";
    remove.textContent = "×";
    remove.title = "移除 LoRA";
    remove.setAttribute("aria-label", "移除 LoRA " + (index + 1));
    remove.addEventListener("click", () => { rows.splice(index, 1); renderLoras(); saveLoras(); });
    row.append(active, select, makeStrength("model-strength", "模型强度", "strength"));
    if (inImageStudio()) {
      const label = document.createElement("label");
      label.className = "lora-strength q-clip-strength";
      const caption = document.createElement("span");
      caption.textContent = "CLIP 强度";
      const input = document.createElement("input");
      Object.assign(input, { type: "number", min: "-4", max: "4", step: "0.05", placeholder: "跟随模型", value: lora.clipStrength ?? "" });
      input.addEventListener("change", () => {
        if (input.value === "") delete lora.clipStrength;
        else {
          lora.clipStrength = Math.min(4, Math.max(-4, Number(input.value)));
          input.value = String(lora.clipStrength);
        }
        saveLoras();
      });
      label.append(caption, input);
      row.append(label);
    }
    row.append(remove);
    elements.loraList.appendChild(row);
  });
}

function randomSeed() {
  // 生成 ComfyUI / PowerShell Int64 可稳定接收的非负种子，避免旧版 64 位无符号值溢出。
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return values[0] % 2147483647;
}

// Reading the editor must not draw a random seed or start a preflight.
function readVideoSettings() {
  const duration = clampDuration(elements.durationNumber.value);
  const seedValue = elements.seed.value.trim() === "" ? -1 : Number(elements.seed.value);
  return {
    workflowFile: WORKFLOW_FILES[state.mode],
    mode: state.mode,
    ...(state.mode === "seamless" ? {seamless: seamless.snapshot()} : {}),
    prompt: elements.promptInput.value.trim(),
    duration,
    aspectRatio: normalizeAspectRatio(elements.aspectRatio.value),
    megapixels: clampMegapixels(elements.megapixels.value),
    unet: elements.unetModel.value,
    clip: elements.clipModel.value,
    videoVae: elements.videoVae.value,
    audioVae: elements.audioVae.value,
    loras: state.loras.filter((item) => item.name).map((item) => ({ ...item })),
    loraLoader: elements.loraLoader.value,
    teEnabled: state.mode !== "seamless" && elements.teEnabled.checked,
    steps: Number(elements.steps.value),
    seed: Number.isSafeInteger(seedValue) && seedValue>=0 && seedValue<=2147483647 ? seedValue : -1,
    samplerName: elements.samplerName.value.trim() || (state.mode === "seamless" ? "lcm" : "res_multistep"),
    teControl: Number(elements.teControl.value),
    tePercent1: Number(elements.tePercent1.value),
    tePercent2: Number(elements.tePercent2.value),
    // 加速模式：节点没有 mode 输入时下拉被禁用并保留原值，服务端会按节点实际能力判断是否采纳。
    teMode: elements.teMode ? elements.teMode.value : "",
    cleanVram: elements.cleanVram.checked,
    rtxUpscale: state.mode !== "seamless" && elements.rtxUpscale.checked,
    rtxUpscaleScale: Math.max(1, Math.min(4, Math.round(Number(elements.rtxUpscaleScale.value) || 2))),
    // ---- 长视频导演台专用（只有 director 模式会被服务端读取）----
    // 主提示词框在导演台里是「全局提示词」：所有分段提示词都为空时由服务端复用到每一段。
    // 分段整份带过去（含提示词为空的），由服务端的同一套互斥规则决定用哪一套。
    directorGlobalPrompt: state.mode === "director" ? elements.promptInput.value.trim() : "",
    ...(hybrid.active() ? {directorHybrid:hybrid.options()} : {}),
    directorSegments: hybrid.active() ? hybrid.segments() : (state.mode === "director" ? state.directorSegments : []).map((item) => ({
      prompt: String(item.prompt || "").trim(),
      duration: clampDuration(item.duration),
      imageNames: Array.isArray(item.imageNames) ? [...item.imageNames] : null,
      audioNames: Array.isArray(item.audioNames) ? [...item.audioNames] : null,
    })),
    directorSecondPass: !hybrid.active() && (elements.directorSecondPass ? elements.directorSecondPass.checked : true),
    directorSecondPassModel: elements.directorSecondPassModel ? elements.directorSecondPassModel.value.trim() : "",
    directorSecondPassSteps: elements.directorSecondPassSteps
      ? Math.max(1, Math.min(10, Number(elements.directorSecondPassSteps.value) || 2))
      : 2,
  };
}

function buildGenerationConfig() {
  const config=readVideoSettings();
  if (config.seed===-1) config.seed=randomSeed();
  return config;
}

async function generate(preflightOnly = false) {
  try { await runVideo(preflightOnly); }
  catch (error) { toast(error.message, "error"); }
}

// Both the editor and assistant share the upload, verification and single-submit path.
async function runVideo(preflightOnly = false, checkCurrent = () => {}, assistantProfile = null, stage = {}) {
  if (inImageStudio() || elements.generateButton.disabled) throw new Error("当前视频面板正在切换或已有提交，请稍后重试。");
  if (!state.modelsScanned && !elements.scanModelsButton.disabled) await scanModels();
  if (inImageStudio() || elements.generateButton.disabled) throw new Error("当前视频面板正在切换或已有提交，请稍后重试。");
  if (elements.scanModelsButton.disabled) throw new Error("模型扫描中，请等扫描完成后再提交。");
  if (!state.modelsScanned || state.scannedUrl !== normalizeComfyUrl()) {
    throw new Error("请先扫描当前 ComfyUI 的模型并核对选择。");
  }
  if (!elements.seed.reportValidity()) throw new Error("请检查种子。留空或 -1 随机，0 到 2147483647 为固定值。");
  if (hybrid.active()) {
    const server = normalizeComfyUrl();
    elements.generateButton.disabled = true;
    elements.generateButton.textContent = "检查分镜…";
    try {
      await hybrid.plan(false,assistantProfile);
      if (inImageStudio() || !hybrid.active() || server !== normalizeComfyUrl()) throw new Error("模式或地址已更改，已取消提交。");
    } finally {
      elements.generateButton.disabled = false;
      elements.generateButton.textContent = hybrid.active() ? hybrid.label() : state.mode === "seamless" ? "开始无缝续接" : "开始生成视频";
    }
  }
  checkCurrent();
  const config = buildGenerationConfig();
  const continuation = config.mode === "seamless";
  const mixed = !!config.directorHybrid;
  const boardRevision = mixed ? hybrid.revision() : null;
  const recipe = h3Recipe(config, mixed ? config.directorHybrid.totalSeconds : config.mode === "director" ? directorTotalSeconds() : null);
  const expectedFrames = mixed ? recipe.totalSeconds * 24 : config.mode === "director" ? directorSegmentsLayout().at(-1)?.end :
    continuation ? seedHunterFrames(config.duration) : h3SegmentFrames(config.duration);
  const expectedSize = h3Size(config.aspectRatio, config.megapixels, mixed ? "hybrid" : config.mode);
  if (!Number.isInteger(config.steps) || config.steps < 1 || config.steps > 50) {
    throw new Error("采样步数必须是 1 到 50 之间的整数。");
  }
  const requiredModels = [
    ["UNET", config.unet],
    ["CLIP", config.clip],
    ["视频 VAE", config.videoVae],
    ["音频 VAE", config.audioVae],
  ];
  const missingModels = requiredModels.filter(([, name]) => !name).map(([label]) => label);
  checkH3VaeRoles(config);
  if (missingModels.length) throw new Error(`请先扫描并选择可用模型：${missingModels.join("、")}。`);
  if (config.mode !== "director" && !config.prompt) throw new Error("请先填写视频提示词。");
  const needsFirstFrame = ["i2v", "flf2v"].includes(config.mode);
  if (needsFirstFrame && !state.firstFrame) throw new Error("当前模式需要上传首帧图片。");
  if (state.mode === "flf2v" && !state.lastFrame) throw new Error("首尾帧模式还需要上传尾帧图片。");
  let source, sourceInfo;
  if (continuation) {
    if (/ref2va/i.test(config.unet.split(/[\\/]/).pop())) throw new Error("请先选择 MiniMax H3 FL2VA 主模型。");
    source = seamless.capture(config.duration, getCapabilities());
  }
  const comfyUrl = normalizeComfyUrl();
  const media = {
    first: state.firstFrame, last: state.lastFrame,
    images: [...state.referenceImages], videos: [...state.referenceVideos], audios: [...state.referenceAudios],
  };
  if (stage.expectedImages && ["director","ref2va"].includes(config.mode)) {
    const expected=stage.expectedImages;
    // Direct assistant plans use all chosen originals in order. Storyboards
    // bind their master and keyframe separately after the Qwen stage.
    const wrongPool=expected.length!==media.images.length || expected.some((f,i)=>media.images[i]!==f);
    const wrongShot=config.mode==="director" && config.directorSegments.some(({imageNames})=>
      imageNames!=null && (imageNames.length!==expected.length || expected.some((f,i)=>imageNames[i]!==f.name)));
    if (wrongPool || wrongShot) throw new Error("工作台的参考图或分镜顺序与本次选择不符，已停止提交。请重新选择原图。");
  }
  if (mixed) {
    if (!config.prompt && config.directorSegments.some(s=>!s.prompt)) throw new Error("请填写故事梗概，或补充空白镜头的内容。");
  } else if (state.mode === "director") {
    // 提示词按「全局 / 分段」的互斥规则校验，与素材规划台的语义一致。
    const promptMode = directorPromptMode();
    if (promptMode === "global" && !elements.promptInput.value.trim()) {
      throw new Error("请填写「全局提示词」，或给每一段分别填写提示词。");
    }
    if (promptMode === "incomplete") {
      const emptyIndex = state.directorSegments.findIndex((item) => !String(item.prompt || "").trim());
      throw new Error(`第 ${emptyIndex + 1} 段还没填提示词：要么把每段都补全，要么把所有分段的提示词清空、改用全局提示词。`);
    }
  }

  elements.generateButton.disabled = true;
  $("seamCheck").disabled = true;
  $("hybridCheck").disabled = $("hybridPlan").disabled = true;
  elements.generateButton.textContent = "正在提交…";
  try {
    if (["ref2va", "director"].includes(config.mode)) await validateReferenceFiles(!mixed, media);
    if (!(await testConnection(false, comfyUrl))) throw new Error("无法连接 ComfyUI，请先检查地址和服务状态。");
    if (continuation) {
      elements.generateButton.textContent = "检查原片中…";
      seamless.showResult("正在检查原片和音轨…");
      sourceInfo = await seamless.upload(source, comfyUrl);
      config.sourceId = sourceInfo.sourceId;
      Object.assign(config.seamless, source.selection);
    }
    if (needsFirstFrame) config.firstFrame = await uploadMedia(media.first, comfyUrl);
    if (config.mode === "flf2v") config.lastFrame = await uploadMedia(media.last, comfyUrl);
    if (config.mode === "ref2va" || config.mode === "director") {
      const director = config.mode === "director";
      const upload = director ? uploadDirectorAsset : uploadMedia;
      for (const kind of ["Images", "Videos", "Audios"]) {
        const files = [];
        for (const file of media[kind.toLowerCase()]) {
          checkCurrent();
          files.push(await upload(file, comfyUrl));
        }
        config[(director ? "director" : "reference") + kind] = files;
      }
      if (director) config.directorSegments = mapSegmentFiles(config.directorSegments, media, config);
    }
    // Match the plan to the captured inputs, even if another tab changes the UI or a template changes on disk.
    const send = (path, extra = {}) => fetchJson(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ comfyUrl, config, ...extra }),
    }, 120000);
    elements.generateButton.textContent = "正在预检…";
    const plan = await send("/api/preflight");
    if (config.mode==="director" || config.mode==="ref2va") {
      const counts=config.mode==="director" ? config.directorSegments.map(s=>s.imageNames?.length ?? config.directorImages.length)
        : [config.referenceImages.length];
      if (plan.referenceCounts!=null && JSON.stringify(plan.referenceCounts)!==JSON.stringify(counts)) {
        throw new Error("预检工作流实际使用的参考图数量与选择不一致，已停止提交。");
      }
      // Older servers lack the graph count. Keep the source of that
      // information explicit, including when reopening a past task.
      recipe.referenceUsage={counts,verified:plan.referenceCounts!=null,storyboard:!!stage.storyboard};
    }
    if (!plan.preflightOnly || !/^[0-9a-f]{64}$/i.test(plan.workflowFingerprint) ||
        plan.mode !== config.mode || plan.steps !== config.steps || plan.samplerName !== config.samplerName ||
        plan.seed !== config.seed || plan.frames !== expectedFrames || plan.baseWidth + " × " + plan.baseHeight !== expectedSize ||
        plan.loraCount !== config.loras.filter((item) => item.active !== false).length ||
        (!config.teEnabled && plan.teEnabled)) {
      throw new Error("预检结果与视频参数不一致，已停止提交。请检查工作站服务版本、画幅、采样和 LoRA 设置。");
    }
    if (normalizeComfyUrl() !== comfyUrl) throw new Error("ComfyUI 地址已改变，已停止提交。请重新扫描。");
    if (mixed) {
      if (!hybrid.active() || inImageStudio() || hybrid.revision() !== boardRevision) {
        throw new Error("预检期间分镜或素材发生了变化，已停止提交。请核对后重试。");
      }
      checkHybridPlan(config,plan);
      const message = ["预检通过", plan.director.shots.length+" 镜", plan.frames+" 帧", expectedSize, plan.steps+" 步",
        plan.director.assembly==="disk" ? "分段合成" : "按帧合成", ...plan.warnings].join(" · ");
      hybrid.notify(message);
    }
    if (continuation) {
      seamless.verify(source, sourceInfo, plan, config);
      recipe.totalSeconds = plan.seamless.outputSeconds;
    }
    checkCurrent();
    if (preflightOnly) {
      if (!stage.preparing && (mixed || continuation)) toast((mixed ? "整片" : "续接") + "预检通过，未提交生成。", "success");
      // Trim belongs to this checked clip only, not to reusable presets.
      return { plan, recipe:continuation ? {...recipe,seamless:{...recipe.seamless,...source.selection}} : recipe };
    }
    elements.generateButton.textContent = "正在提交…";
    stage.onSubmit?.();
    const result = await send("/api/generate", { expectedWorkflowFingerprint: plan.workflowFingerprint });
    if (!result.prompt_id) throw new Error("未收到 ComfyUI 任务编号，请先查看队列，避免重复提交。");
    return { plan, task:registerTask(comfyUrl, config, result, recipe, plan) };
  } catch (error) {
    if (mixed) hybrid.notify(error.message,true);
    if (continuation) {
      seamless.resetUpload();
      seamless.showResult(error.message, true);
    }
    throw error;
  } finally {
    $("seamCheck").disabled = false;
    $("hybridCheck").disabled = $("hybridPlan").disabled = false;
    elements.generateButton.disabled = false;
    elements.generateButton.textContent = hybrid.active() ? hybrid.label() : state.mode === "seamless" ? "开始无缝续接" : "开始生成视频";
  }
}

const replays = new WeakSet();
async function replayDirector(task, redo, button) {
  if (replays.has(task)) return;
  if (task.comfyUrl !== normalizeComfyUrl()) return toast("请确认当前连接的是原任务使用的 ComfyUI。","error");
  replays.add(task);
  button.disabled=true;
  try {
    const url = apiUrl("/api/history/"+encodeURIComponent(task.id),task.comfyUrl);
    const data = await fetchJson(url,{},45000);
    const item = data[task.id];
    if (!item?.status) throw new Error("未找到已结束的原任务，请等待 ComfyUI 写入历史。");
    const parts=savedShots(task,item);
    const config=replayConfig(task.hybridSource,parts,redo,randomSeed());
    const render=config.directorSegments.flatMap((s,i)=>s.sourcePromptId ? [] : [i+1]);
    const scope=render.length ? "将生成第 "+render.join("、")+" 镜。" : "所有分镜均已完成，只需重新合成。";
    const hint=scope+(redo>=0 && render.length>1 ? "后续依赖本镜的续接镜头会一起重做。" : "")+
      "复用 "+(parts.length-render.length)+" 个已完成镜头，保留原成片。";
    if (redo>=0) {
      if (!await editRedoShot(config,redo,hint)) return;
    } else if (!window.confirm(hint+"继续吗？")) return;
    if (task.comfyUrl!==normalizeComfyUrl()) throw new Error("连接地址已改变，取消重做。");
    const send=(path,extra={})=>fetchJson(path,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({comfyUrl:task.comfyUrl,config,...extra})},120000);
    const plan=await send("/api/preflight");
    checkHybridPlan(config,plan);
    if (!plan.preflightOnly || !/^[0-9a-f]{64}$/i.test(plan.workflowFingerprint) || plan.mode!=="director" ||
        plan.seed!==config.seed || plan.steps!==config.steps || plan.samplerName!==config.samplerName ||
        plan.baseWidth+" × "+plan.baseHeight!==task.dimensions || plan.loraCount!==(render.length ? config.loras.filter(l=>l.active!==false).length : 0) ||
        task.comfyUrl!==normalizeComfyUrl()) throw new Error("原任务参数与续做预检不符，已停止提交。");
    const result=await send("/api/generate",{expectedWorkflowFingerprint:plan.workflowFingerprint});
    if (!result.prompt_id) throw new Error("未收到任务编号，请先查看 ComfyUI 队列。");
    const recipe=structuredClone(task.recipe);
    if (recipe && redo>=0) {
      const {seed,transition,prompt}=config.directorSegments[redo];
      Object.assign(recipe.directorSegments[redo],{seed,transition,prompt});
    }
    registerTask(task.comfyUrl,config,result,recipe,plan,parts.map((p,i)=>config.directorSegments[i].sourcePromptId ? p : null));
  } catch (err) { toast(err.message,"error"); }
  finally { replays.delete(task); button.disabled=false; }
}

function registerTask(comfyUrl, config, result, recipe, plan, parts = []) {
  loraLibrary.recordUsed(config.loras.filter((item) => item.active !== false && item.name).map((item) => item.name));
  // 服务端在缺少可选节点时会自动降级并附带 warnings，这里给用户一个简短提示（不影响本次出片）。
  const warnings = Array.isArray(result.warnings) ? [...new Set(result.warnings.map(String))] : [];

  const createdAt = Date.now();
  const task = {
    id: result.prompt_id,
    warnings,
    teNotice: config.teEnabled && warnings.find((text) => text.includes("TE-Speed") && text.includes("跳过加速")) || "",
    number: result.number ?? null,
    comfyUrl,
    mode: config.mode,
    prompt: config.prompt,
    seed: config.seed,
    steps: config.steps,
    // Keep only the checked display fields, independent of later editor changes.
    scheduler: plan.scheduler,
    loraLoader: plan.loraLoader,
    recipe,
    ...(isImageTask(config) ? { firstReference: config.referenceImages[0] } : {
      frames: plan.frames,
      assembly: plan.director?.assembly,
      teRequested: config.teEnabled,
      ...(config.mode==="seamless" ? {trim:{start:config.seamless.start,end:config.seamless.end}} : {}),
      duration: ["director", "seamless"].includes(config.mode) ? recipe.totalSeconds : config.duration,
      teActive: result.teEnabled ?? (config.teEnabled && plan.teEnabled!==false && !warnings.some((text) => text.includes("跳过加速"))),
      dimensions: h3Size(config.aspectRatio, config.megapixels, config.directorHybrid ? "hybrid" : config.mode),
      ...(config.directorHybrid ? {hybridSource:config,parts} : {}),
    }),
    createdAt,
    startedAt: createdAt,
    finishedAt: null,
    status: "queued",
    progress: null,
    message: result.number != null ? `已进入队列，序号 ${result.number}` : "已提交到 ComfyUI 队列",
    outputs: [],
    failures: 0,
  };
  if (task.recipe && task.teActive === false) task.recipe.teEnabled = false;
  if (task.recipe && ["LoraLoader", "LoraLoaderModelOnly"].includes(plan.loraLoader)) {
    task.recipe.loraLoader = "official";
  }
  state.tasks.unshift(task);
  persistTasks();
  renderTasks();
  startPolling(task.id, true);
  if (task.teNotice) toast("已提交。" + task.teNotice);
  else if (warnings.length) toast("任务已提交，工作流提示已保存在任务卡中。");
  else toast("任务已提交。页面或网络短暂中断不会取消 ComfyUI 生成。", "success");
  return task;
}

function fileViewUrl(task, output) {
  const params = new URLSearchParams({
    comfy: task.comfyUrl,
    filename: output.filename,
    subfolder: output.subfolder || "",
    type: output.type || "output",
  });
  return `/api/view?${params.toString()}`;
}

function outputIdentity(output) {
  return [output.type || "output", output.subfolder || "", output.filename || ""].join("/");
}

function ensureTaskVideo(card, task, output) {
  const source = fileViewUrl(task, output);
  const identity = outputIdentity(output);
  let video = card.querySelector("video[data-output-id]");
  if (!video) {
    video = document.createElement("video");
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.dataset.outputId = identity;
    video.src = source;
    card.prepend(video);
    return;
  }
  // 只有输出文件真的变化时才替换 src，普通轮询不会重置播放位置。
  if (video.dataset.outputId !== identity) {
    video.dataset.outputId = identity;
    video.src = source;
  }
}

function restoreRecipe(recipe, preset = false) {
  try {
    if (!state.modelsScanned || state.scannedUrl !== normalizeComfyUrl()) throw new Error("请先扫描当前服务的模型。");
    if (!recipe || !Array.isArray(recipe.loras)) throw new Error("本条任务没有可复用的参数。");
    if (recipe.loras.some((item) => item.active !== false && !state.models.lora.includes(item.name))) {
      throw new Error("未找到启用的 LoRA " + recipe.loras.filter((item) =>
        item.active !== false && !state.models.lora.includes(item.name)).map((item) => item.name).join("、"));
    }
    if (isImageTask(recipe)) {
      qwen.restore(recipe);
      renderLoras();
      $("qPrompt").scrollIntoView({block: "center"});
    } else {
      if (!Object.hasOwn(WORKFLOW_FILES, recipe.mode)) throw new Error("未识别的视频模式。");
      const models = { unet: "unetModel", clip: "clipModel", videoVae: "videoVae", audioVae: "audioVae" };
      const resolved = {};
      for (const [key, id] of Object.entries(models)) {
        const value = findModelName([...elements[id].options].map((o) => o.value), recipe[key]);
        if (!value) throw new Error("本机缺少模型 " + recipe[key]);
        resolved[key] = value;
      }
      const modes = [...elements.teMode.options].map((o) => o.value);
      if (recipe.teEnabled && getCapabilities()?.TEspeed && recipe.teMode && !modes.includes(recipe.teMode)) {
        throw new Error("当前 TE-Speed 不支持模式 " + recipe.teMode);
      }
      if (recipe.mode === "director" && recipe.directorSegments?.length && state.directorSegments.some((s) => s.prompt || s.imageNames || s.audioNames) &&
          (!preset || recipe.directorSegments.length < state.directorSegments.length) &&
          !window.confirm("这将替换当前分镜内容或减少段数，继续应用吗？")) return;

      if ((recipe.mode === "seamless") !== (state.mode === "seamless")) updateMode(recipe.mode);
      if (recipe.mode === "seamless") seamless.restore(recipe.seamless);
      state.storedModels = resolved;
      for (const [key, id] of Object.entries(models)) elements[id].value = resolved[key];
      for (const key of ["aspectRatio", "megapixels", "steps", "seed", "samplerName", "loraLoader", "teControl",
        "tePercent1", "tePercent2", "rtxUpscaleScale", "directorSecondPassModel", "directorSecondPassSteps"]) {
        if (recipe[key] != null) elements[key].value = String(recipe[key]);
      }
      if (modes.includes(recipe.teMode)) elements.teMode.value = recipe.teMode;
      for (const key of ["teEnabled", "cleanVram", "rtxUpscale", "directorSecondPass"]) {
        if (recipe.mode === "seamless" && key !== "cleanVram") continue;
        if (recipe[key] != null) elements[key].checked = recipe[key] === true;
      }
      if (!preset) {
        elements.promptInput.value = recipe.prompt;
        elements.promptInput.dispatchEvent(new Event("input"));
      }
      state.loras = recipe.loras.map((lora) => ({...lora}));
      state.loraModeDefaults = false;
      if (recipe.mode === "director") hybrid.applyRecipe(recipe,preset);
      if (recipe.mode === "director" && !recipe.directorHybrid && recipe.directorSegments?.length) {
        state.directorSegments = recipe.directorSegments.map((s, i) => {
          if (preset && state.directorSegments[i]) return {...state.directorSegments[i], duration: s.duration};
          const segment = createDirectorSegment(s.prompt, s.duration);
          if (s.imageNames) segment.imageNames = [...s.imageNames];
          if (s.audioNames) segment.audioNames = [...s.audioNames];
          return segment;
        });
      }
      updateMode(recipe.mode);
      syncDuration(recipe.duration);
      renderLoras();
      updateTeSpeedControls();
      markSamplerValidity(samplerNameCache);
      elements.modeControl.scrollIntoView({block:"center"});
    }
    const media = ["qwen-t2i", "t2v"].includes(recipe.mode) ? "" : "请核对当前素材。";
    toast((preset ? "已应用参数预设。" : "已恢复提示词和参数。") + media + "尚未提交。", "success");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function useTaskImage(target, file) {
  if (!inImageStudio()) throw new Error("请回到 Qwen 页面再使用图片。");
  if (target === "edit") {
    if (!qwen.acceptImages([file], true)) return;
    $("qPick").scrollIntoView({block: "center"});
    toast("已作为首张参考图加入 Qwen，填写编辑指令后再提交。", "success");
    return;
  }
  if (target === "ref2va") {
    if (!await setReferenceFiles("images", [file])) return;
  } else {
    const slot = target === "last" ? "last" : "first";
    const label = slot === "last" ? "尾帧" : "首帧";
    if (state[slot + "Frame"] && !window.confirm(`替换 H3 中已有的${label}图片？`)) return;
    elements[slot + "FrameInput"].value = "";
    setImage(slot, file);
  }
  const mode = ["first", "last"].includes(target) ? "flf2v" : target;
  location.hash = "h3";
  updateMode(mode);
  requestAnimationFrame(() => elements.modeControl.scrollIntoView({block: "center"}));
  toast("图片已放入 H3，请检查提示词和视频参数后再提交。", "success");
}

function buildTaskActions(content, task) {
  let actions = content.querySelector(".task-actions");
  const terminal = isTaskTerminal(task);
  // 被兜底停止自动查询的任务即使没有输出，也要保留一个「恢复查询」入口，
  // 否则它会永远钉在失败态、界面上一个按钮都没有。
  const needsResume = terminal && Boolean(task.pollingStopped);
  const key = JSON.stringify([task.id, terminal, needsResume, task.outputs]);
  if (actions?.dataset.actionsKey === key) return;
  if (!task.outputs?.length && terminal && !needsResume && !task.recipe) {
    actions?.remove();
    return;
  }
  if (!actions) {
    actions = document.createElement("div");
    actions.className = "task-actions";
    content.appendChild(actions);
  }
  actions.dataset.actionsKey = key;
  actions.replaceChildren();
  task.outputs?.forEach((output, index) => {
    const link = document.createElement("a");
    link.href = fileViewUrl(task, output);
    link.target = "_blank";
    link.rel = "noopener";
    link.download = output.filename;
    link.textContent = task.outputs.length > 1 ? `打开输出 ${index + 1}` : isImageTask(task) ? "下载图片" : "打开 / 下载视频";
    actions.appendChild(link);
    if (isImageTask(task) && output.type === "output" && /\.(png|jpe?g|webp)$/i.test(output.filename)) {
      addImageDestination(actions, task, output, fileViewUrl, useTaskImage, toast);
    } else if (!isImageTask(task)) {
      addVideoDestination(actions, task, output, fileViewUrl, (file) => {
        document.querySelector('[data-workspace="h3"]').click();
        updateMode("seamless");
        if (seamless.select(file)) {
          elements.modeControl.scrollIntoView({block: "start"});
          toast("已选为续接原片，请填写下一段动作。", "success");
        }
      }, toast);
    }
  });
  if (task.hybridSource && terminal && !needsResume) addHybridActions(actions, task, fileViewUrl, replayDirector);
  if (task.recipe) {
    const reuse = document.createElement("button");
    reuse.type = "button";
    reuse.textContent = "复用参数";
    reuse.title = "恢复提示词与参数，保留当前素材，不提交任务";
    reuse.addEventListener("click", () => restoreRecipe(task.recipe));
    actions.appendChild(reuse);
  }
  if (!terminal) {
    // 卡片上只留「停止任务」一个按钮。
    // 【为什么不做「立即查询」】自动轮询本来就只有 5 秒一次，而性能监控面板那种秒级场景
    // 才需要手动催一下；任务卡片上多一个"点了基本看不出变化"的按钮只会让人犹豫点哪个。
    // 真要立刻催一次，标题栏的「重新查询」会对所有未结束任务一起催，够用了。
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "task-stop-button";
    stop.textContent = "停止任务";
    stop.addEventListener("click", () => cancelTask(task.id, stop));
    actions.appendChild(stop);
  } else if (needsResume) {
    const resume = document.createElement("button");
    resume.type = "button";
    // 叫「恢复查询」而不是「重新查询」：标题栏那个「重新查询」只对**未结束**的任务催一次，
    // 这个按钮是重置超时计时与失败计数、把自动轮询整个重新拉起来 —— 同名会让人以为是一回事。
    resume.textContent = "恢复查询";
    resume.addEventListener("click", () => resumeStoppedTask(task.id));
    actions.appendChild(resume);
  }
}

function updateTaskElapsedDisplays() {
  elements.taskList.querySelectorAll(".task-card[data-task-id]").forEach((card) => {
    const task = state.tasks.find((item) => String(item.id) === card.dataset.taskId);
    const elapsed = card.querySelector(".task-elapsed");
    if (task && elapsed && !isTaskTerminal(task)) elapsed.textContent = elapsedLabel(task);
  });
}

function updateTaskCard(card, task) {
  card.dataset.taskId = task.id;
  if (isImageTask(task)) showTaskImage(card, task, fileViewUrl);
  const videoOutput = task.outputs?.find((output) => output.mediaType === "videos" || /\.(mp4|webm|mov|mkv)$/i.test(output.filename));
  if (videoOutput) ensureTaskVideo(card, task, videoOutput);
  else card.querySelector("video[data-output-id]")?.remove();

  const terminal = isTaskTerminal(task);
  let progress = card.querySelector(".progress-track");
  if (!progress) {
    progress = document.createElement("div");
    progress.className = "progress-track";
    progress.innerHTML = "<span></span>";
    const content = card.querySelector(".task-content");
    card.insertBefore(progress, content || null);
  }
  const progressFill = progress.querySelector("span");
  const progressValue = terminal ? (task.status === "success" ? 100 : 0) : task.progress;
  progress.classList.toggle("indeterminate", progressValue == null);
  progressFill.style.width = progressValue == null ? "42%" : `${Math.max(0, Math.min(100, progressValue))}%`;

  const labels = { queued: "等待中", running: "生成中", recovering: "状态恢复中", success: "已完成", failed: "生成失败", cancelled: "已停止" };
  const content = card.querySelector(".task-content");
  const taskModeLabels = { t2v: "文生", i2v: "图生", flf2v: "首尾帧", ref2va: "全能参考", director: "导演台", seamless: "无缝续接" };
  content.querySelector(".task-title-line strong").textContent = isImageTask(task)
    ? (task.mode === "qwen-edit" ? "图片编辑" : "文生图") + " · " + task.steps + " 步"
    : task.mode === "seamless" ? `无缝续接 · 约 ${Number(Number(task.duration).toFixed(2))} 秒`
    : `${taskModeLabels[task.mode] || "视频"} · ${task.duration} 秒`;
  content.querySelector(".task-time").textContent = new Date(task.createdAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  content.querySelector(".task-elapsed").textContent = elapsedLabel(task);
  const status = content.querySelector(".task-status");
  status.dataset.status = task.status;
  status.textContent = labels[task.status] || task.status;
  content.querySelector(".task-message").textContent = [task.teNotice, task.message || task.prompt].filter(Boolean).join(" ");
  const enabled = task.recipe?.loras?.filter((lora) => lora.active !== false && lora.name);
  content.querySelector(".task-params").textContent = [
    task.dimensions && "基础 " + task.dimensions,
    !isImageTask(task) && task.steps ? task.steps + " 步" : "",
    task.seed != null ? "种子 " + task.seed : "",
    task.mode === "seamless" && task.recipe?.seamless ? task.recipe.seamless.overlap + " 帧重叠" :
      task.teActive != null ? (task.teActive ? "TE-Speed 开" : "TE-Speed 关") : "",
    task.recipe?.seamless?.audio === "mute" ? "静音" : "",
    enabled?.length ? "LoRA × " + enabled.length : "",
  ].filter(Boolean).join(" · ");
  showWorkflowNotes(content, task);
  buildTaskActions(content, task);
}

function createTaskCard(task) {
  const card = document.createElement("article");
  card.className = "task-card";
  card.innerHTML = `
    <div class="task-content">
      <div class="task-title-line"><strong></strong><span class="task-time"></span></div>
      <div class="task-meta"><span class="task-status"></span><span class="task-elapsed"></span></div>
      <p class="task-message"></p>
      <p class="task-params"></p>
    </div>`;
  updateTaskCard(card, task);
  return card;
}

function renderTasks() {
  const visible = studioTasks();
  elements.taskEmpty.classList.toggle("hidden", visible.length > 0);
  // 兼容旧记录：已处于终结状态但没有固化耗时的任务只补算一次。
  let taskStorageChanged = false;
  state.tasks.forEach((task) => {
    if (isTaskTerminal(task) && !Number.isFinite(Number(task.elapsedMs))) {
      const start = Number(task.startedAt || task.createdAt || task.finishedAt || Date.now());
      const end = Number(task.finishedAt || start);
      task.elapsedMs = Math.max(0, end - start);
      task.finishedAt = task.finishedAt || end;
      taskStorageChanged = true;
    }
  });
  if (taskStorageChanged) persistTasks();
  const expectedIds = new Set(visible.map((task) => String(task.id)));
  elements.taskList.querySelectorAll(".task-card[data-task-id]").forEach((card) => {
    if (!expectedIds.has(card.dataset.taskId)) card.remove();
  });
  visible.forEach((task, index) => {
    const taskId = String(task.id);
    let card = [...elements.taskList.children].find((item) => item.dataset.taskId === taskId);
    if (!card) card = createTaskCard(task);
    else updateTaskCard(card, task);
    const currentAtIndex = elements.taskList.children[index];
    if (currentAtIndex !== card) elements.taskList.insertBefore(card, currentAtIndex || null);
  });
  updateTaskElapsedDisplays();
}

function saveSettings() {
  refreshAssistantPlans();
  const data = {
    comfyUrl: elements.comfyUrl.value,
    mode: state.mode,
    aiModel: elements.aiModelSelect.value || state.pendingAiSelection.model,
    aiTemplate: elements.aiTemplateSelect.value || state.pendingAiSelection.template,
    aiReadImages: elements.aiReadImages.checked,
    ...currentProfile(),
    inactiveProfile,
    seamless: seamless.snapshot(),
    teEnabled: elements.teEnabled.checked,
    teControl: elements.teControl.value,
    tePercent1: elements.tePercent1.value,
    tePercent2: elements.tePercent2.value,
    teMode: elements.teMode ? elements.teMode.value : "",
    directorSegments: state.directorSegments,
    hybrid: hybrid.snapshot(),
    directorSecondPass: elements.directorSecondPass ? elements.directorSecondPass.checked : true,
    directorSecondPassModel: elements.directorSecondPassModel ? elements.directorSecondPassModel.value : "",
    directorSecondPassSteps: elements.directorSecondPassSteps ? elements.directorSecondPassSteps.value : "2",
    autoCleanVram: elements.cleanVram.checked,
    rtxUpscale: elements.rtxUpscale.checked,
    rtxUpscaleScale: elements.rtxUpscaleScale.value,
  };
  try { localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(data)); }
  catch { warnStorage(); }
}

let storageWarningShown = false;
function warnStorage() {
  if (storageWarningShown) return;
  storageWarningShown = true;
  toast("浏览器存储不可用或空间不足。当前仍会跟踪任务，刷新后部分记录和参数可能无法恢复。", "error");
}

function persistTasks() {
  // 分别保留两个工作站的历史。活动任务继续轮询，切换工作站不会挤掉另一边的记录。
  const counts = [0, 0];
  state.tasks = state.tasks.filter((task) =>
    !isTaskTerminal(task) || ++counts[Number(isImageTask(task))] <= MAX_TASKS_IN_MEMORY);
  for (const [image, key] of [[false, STORAGE_KEYS.tasks], [true, STORAGE_KEYS.imageTasks]]) {
    const items = state.tasks.filter((task) => isImageTask(task) === image);
    const recent = items.filter((task, i) => i < 30 || !isTaskTerminal(task));
    // A quota error after a successful POST must never make the UI report submission failure or stop polling.
    try { localStorage.setItem(key, JSON.stringify(recent)); }
    catch {
      warnStorage();
      try {
        localStorage.setItem(key, JSON.stringify(recent.map(({recipe, hybridSource, ...rest}) => rest)));
      } catch {}
    }
  }
}

function startElapsedClock() {
  if (state.clockTimer) clearInterval(state.clockTimer);
  state.clockTimer = setInterval(updateTaskElapsedDisplays, 1000);
}

function clearCurrentTasks() {
  const visible = studioTasks();
  if (!visible.length) return toast("当前没有可清空的任务记录。");
  const activeCount = visible.filter((task) => !isTaskTerminal(task)).length;
  const warning = activeCount
    ? `其中有 ${activeCount} 个任务仍在查询。清空只会移除本浏览器记录并停止查询，不会取消 ComfyUI 中正在生成的任务。确定继续吗？`
    : "确定清空当前工作站在此浏览器中的生成记录吗？这不会删除 ComfyUI 输出文件。";
  if (!window.confirm(warning)) return;
  visible.forEach((task) => stopPolling(task.id));
  state.tasks = state.tasks.filter((task) => !visible.includes(task));
  persistTasks();
  renderTasks();
  toast("当前任务记录已清空。", "success");
}

function syncPromptDraft() {
  const text = elements.promptInput.value;
  elements.promptCount.textContent = text.length + " / 12000";
  try {
    if (text) sessionStorage.setItem(STORAGE_KEYS.draft, text);
    else sessionStorage.removeItem(STORAGE_KEYS.draft);
  } catch {}
}

function loadStoredState() {
  try { elements.promptInput.value = sessionStorage.getItem(STORAGE_KEYS.draft) || ""; } catch {}
  syncPromptDraft();
  let settings = {};
  try { settings = JSON.parse(localStorage.getItem(STORAGE_KEYS.settings) || "{}"); } catch {}
  inactiveProfile = settings.inactiveProfile || null;
  seamless.restore(settings.seamless);
  hybrid.restore(settings.hybrid || {enabled: !settings.directorSegments?.some(s=>s?.prompt || s?.imageNames || s?.audioNames)});
  if (settings.mode === "seamless") state.mode = "seamless";
  state.pendingAiSelection = { model: settings.aiModel || "", template: settings.aiTemplate || "" };
  elements.comfyUrl.value = settings.comfyUrl || "http://127.0.0.1:8188";
  elements.aiReadImages.checked = settings.aiReadImages !== false;
  elements.aspectRatio.value = normalizeAspectRatio(settings.aspectRatio);
  elements.megapixels.value = String(clampMegapixels(settings.megapixels || "0.7"));
  elements.steps.value = settings.steps || "8";
  elements.loraLoader.value = settings.loraLoader === "official" ? "official" : "auto";
  elements.teEnabled.checked = settings.teEnabled !== false;
  updateTeSpeedControls();
  elements.samplerName.value = settings.samplerName || "res_multistep";
  elements.teControl.value = settings.teControl || "0.12";
  elements.tePercent1.value = settings.tePercent1 || "0.1";
  elements.tePercent2.value = settings.tePercent2 || "0.9";
  // 存过的模式先写回下拉（此处 HTML 里已有兜底选项）；等 /api/capabilities 回来后会按
  // 节点真实声明的候选重建，届时若该值已不存在会自动回退到第一项。
  if (elements.teMode && settings.teMode) elements.teMode.value = settings.teMode;
  // 旧版 cleanVram 默认开启，缓存中的 true 不代表用户主动选择。
  // 使用新偏好字段，升级后先关闭；用户再次手动开启的选择仍会保存。
  elements.cleanVram.checked = settings.autoCleanVram === true;
  elements.rtxUpscale.checked = settings.rtxUpscale === true;
  elements.rtxUpscaleScale.value = ["1", "2", "3", "4"].includes(String(settings.rtxUpscaleScale)) ? String(settings.rtxUpscaleScale) : "2";
  // 长视频导演台：恢复追加的分镜与二采超分设置（分镜卡片由 updateMode → renderDirectorSegments 渲染）
  state.directorSegments = Array.isArray(settings.directorSegments)
    ? settings.directorSegments
        .filter((item) => item && typeof item.prompt === "string")
        .slice(0, MAX_DIRECTOR_SEGMENTS)
        .map((item) => {
          const segment = createDirectorSegment(item.prompt, item.duration);
          segment.imageNames = Array.isArray(item.imageNames) ? item.imageNames : null;
          segment.audioNames = Array.isArray(item.audioNames) ? item.audioNames : null;
          return segment;
        })
    : [];
  if (elements.directorSecondPass) elements.directorSecondPass.checked = settings.directorSecondPass !== false;
  if (elements.directorSecondPassModel) {
    elements.directorSecondPassModel.value = settings.directorSecondPassModel || "minimax_h3_latent_upscaler_3d_bf16.safetensors";
  }
  if (elements.directorSecondPassSteps) {
    elements.directorSecondPassSteps.value = settings.directorSecondPassSteps || "2";
  }
  state.loras = Array.isArray(settings.loras) && settings.loras.length
    ? settings.loras.map((lora) => ({
        name: lora.name,
        strength: Number(lora.strength ?? 1),
        ...(lora.clipStrength != null ? { clipStrength: Number(lora.clipStrength) } : {}),
        active: lora.active !== false,
      }))
    : state.loras;
  // 旧版缓存没有该标记时，只把“单个官方默认 LoRA”识别为自动配置；
  // 多 LoRA 或自定义名称继续按用户配置保留，避免升级后被模式切换覆盖。
  const cachedLoras = Array.isArray(settings.loras) ? settings.loras : [];
  const looksLikeAutomaticDefault = cachedLoras.length === 0 || (
    cachedLoras.length === 1 &&
    [DEFAULT_MODELS.lora, DEFAULT_MODELS.ref2vaLora].includes(cachedLoras[0]?.name) &&
    Number(cachedLoras[0]?.strength ?? 1) === 1 &&
    cachedLoras[0]?.active !== false
  );
  state.loraModeDefaults = typeof settings.loraModeDefaults === "boolean"
    ? settings.loraModeDefaults
    : looksLikeAutomaticDefault;

  state.storedModels = {
    unet: settings.unet || "",
    clip: settings.clip || "",
    videoVae: settings.videoVae || "",
    audioVae: settings.audioVae || "",
  };
  fillSelect(elements.unetModel, [], "");
  fillSelect(elements.clipModel, [], "");
  fillSelect(elements.videoVae, [], "");
  fillSelect(elements.audioVae, [], "");
  syncDuration(settings.duration || 5);
  updateMode(settings.mode || "t2v");
  renderLoras();

  try {
    const tasks = [STORAGE_KEYS.tasks, STORAGE_KEYS.imageTasks].flatMap((key) => {
      try {
        const stored = JSON.parse(localStorage.getItem(key) || "[]");
        return Array.isArray(stored) ? stored : [];
      } catch { return []; }
    });
    state.tasks = tasks.map((task) => {
      if (task.finishedAt && !Number.isFinite(Number(task.elapsedMs))) {
        task.elapsedMs = Math.max(0, task.finishedAt - Number(task.startedAt || task.createdAt || task.finishedAt));
      }
      // 恢复时重置轮询起点与连续失败计数：
      // 页面重新打开相当于开启新一轮跟踪，不应继承上次会话的计时，否则会立刻触发超时兜底。
      if (!isTaskTerminal(task)) {
        task.pollingSince = Date.now();
        task.failures = 0;
      }
      return task;
    });
  } catch { state.tasks = []; }
  renderTasks();
  state.tasks.filter((task) => !isTaskTerminal(task)).forEach((task) => startPolling(task.id, true));
}

function setupDropZone(element, onFiles) {
  if (!element) return;
  element.addEventListener("dragover", (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    element.classList.add("drag-over");
  });
  element.addEventListener("dragleave", (event) => {
    if (!element.contains(event.relatedTarget)) element.classList.remove("drag-over");
  });
  element.addEventListener("drop", (event) => {
    event.preventDefault();
    event.stopPropagation();
    element.classList.remove("drag-over");
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length) onFiles(files);
  });
}

function routeDroppedFiles(files) {
  if (inImageStudio()) return qwen.acceptImages(files);
  if (state.mode === "seamless") return seamless.choose(files);
  // 按当前模式把拖入的文件自动归类：全能参考按图片/视频/音频分桶，图生/首尾帧取图片，
  // 导演台按素材类型分组，再按各段的选择上传。
  if (state.mode === "ref2va" || state.mode === "director") {
    const images = files.filter((file) => file.type.startsWith("image/"));
    const videos = files.filter((file) => file.type.startsWith("video/"));
    const audios = files.filter((file) => file.type.startsWith("audio/"));
    const skipped = files.length - images.length - videos.length - audios.length;
    if (images.length) setReferenceFiles("images", images);
    if (videos.length) setReferenceFiles("videos", videos);
    if (audios.length) setReferenceFiles("audios", audios);
    if (skipped) toast(`已跳过 ${skipped} 个无法识别的文件。`, "error");
    return;
  }
  if (state.mode === "i2v" || state.mode === "flf2v") {
    const images = files.filter((file) => file.type.startsWith("image/"));
    if (!images.length) return toast("当前模式只需要图片素材，视频/音频请在全能参考模式中使用。", "error");
    setImage("first", images[0]);
    if (state.mode === "flf2v") {
      if (images[1]) setImage("last", images[1]);
      if (images.length > 2) toast("只取前两张图片作为首帧和尾帧。");
    } else if (images.length > 1) {
      toast("图生视频模式只使用首帧，多余图片已忽略。");
    }
    return;
  }
  toast("文生视频无需素材。请切换到对应模式，再拖入图片、视频或音频。要延长原片，请选择「无缝续接」。", "error");
}

function bindEvents() {
  elements.loraLoader.addEventListener("change", saveSettings);
  elements.testConnectionButton.addEventListener("click", () => testConnection());
  elements.scanModelsButton.addEventListener("click", scanModels);
  elements.modeControl.addEventListener("click", (event) => {
    const button = event.target.closest("[data-mode]");
    if (button) updateMode(button.dataset.mode);
  });
  elements.firstFrameInput.addEventListener("change", () => setImage("first", elements.firstFrameInput.files[0]));
  elements.lastFrameInput.addEventListener("change", () => setImage("last", elements.lastFrameInput.files[0]));
  elements.removeFirstFrame.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); elements.firstFrameInput.value = ""; setImage("first", null); });
  elements.removeLastFrame.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); elements.lastFrameInput.value = ""; setImage("last", null); });
  elements.promptInput.addEventListener("input", syncPromptDraft);
  elements.durationRange.addEventListener("input", () => syncDuration(elements.durationRange.value));
  elements.durationNumber.addEventListener("change", () => syncDuration(elements.durationNumber.value));
  elements.aspectRatio.addEventListener("change", () => { updateSummary(); saveSettings(); });
  elements.megapixels.addEventListener("change", () => {
    elements.megapixels.value = String(clampMegapixels(elements.megapixels.value));
    updateSummary();
    saveSettings();
  });
  for (const input of [elements.megapixels, elements.steps, elements.durationNumber, elements.rtxUpscale, elements.directorSecondPass]) {
    input.addEventListener("input", updateSummary);
  }
  [elements.unetModel, elements.clipModel, elements.videoVae, elements.audioVae, elements.steps, elements.samplerName, elements.teControl, elements.teMode, elements.tePercent1, elements.tePercent2, elements.cleanVram, elements.rtxUpscale, elements.rtxUpscaleScale, elements.comfyUrl].forEach((element) => element && element.addEventListener("change", saveSettings));
  // 采样器：右边下拉是「从本机列表里挑」的动作入口，左边输入框负责自由填写。
  elements.samplerNamePicker?.addEventListener("change", () => {
    const value = elements.samplerNamePicker.value;
    if (!value) return;
    elements.samplerName.value = value;
    resetSamplerPicker();
    markSamplerValidity(samplerNameCache);
    updateSummary();
    saveSettings();
  });
  // 手打采样器名时即时判断这个名字本机到底有没有，并给出提示。
  elements.samplerName.addEventListener("input", () => {
    markSamplerValidity(samplerNameCache);
  });
  elements.addLoraButton.addEventListener("click", () => {
    if (!state.models.lora.length) return toast("请先扫描到至少一个本地 LoRA。", "error");
    const rows = currentLoras();
    const choices = loraChoices();
    const next = inImageStudio() ? choices.find((name) => !rows.some((item) => item.name === name)) : choices[0];
    rows.push({ name: next || choices[0], strength: 1, active: true });
    renderLoras();
    saveLoras();
  });
  elements.randomSeedButton.addEventListener("click", () => { elements.seed.value = String(randomSeed()); });
  elements.referenceImagesInput?.addEventListener("change", () => setReferenceFiles("images", elements.referenceImagesInput.files));
  elements.referenceVideosInput?.addEventListener("change", () => setReferenceFiles("videos", elements.referenceVideosInput.files));
  elements.referenceAudiosInput?.addEventListener("change", () => setReferenceFiles("audios", elements.referenceAudiosInput.files));
  // 拖拽上传：素材区/首尾帧卡片可直接拖入，页面任意位置拖入也会按类型自动归类。
  setupDropZone(elements.firstFrameCard, (files) => {
    const image = files.find((file) => file.type.startsWith("image/"));
    if (!image) return toast("请拖入图片文件（PNG/JPG/WebP）。", "error");
    if (files.length > 1) toast("一次只取第一张图片作为首帧。");
    setImage("first", image);
  });
  setupDropZone(elements.lastFrameCard, (files) => {
    const image = files.find((file) => file.type.startsWith("image/"));
    if (!image) return toast("请拖入图片文件（PNG/JPG/WebP）。", "error");
    if (files.length > 1) toast("一次只取第一张图片作为尾帧。");
    setImage("last", image);
  });
  setupDropZone(elements.referenceUploadArea, routeDroppedFiles);
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => {
    event.preventDefault();
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length) routeDroppedFiles(files);
  });
  elements.generateButton.addEventListener("click", () => generate());
  $("seamCheck").addEventListener("click", () => generate(true));
  setupDropZone($("seamDrop"), seamless.choose);
  document.querySelector(".editor-column").addEventListener("input", (event) => {
    if (state.mode === "seamless" && !event.target.closest("#seamPanel")) seamless.invalidate();
    if (hybrid.active() && !event.target.closest("#hybridPanel")) hybrid.notify();
  });
  elements.refreshTasksButton.addEventListener("click", () => {
    const active = studioTasks().filter((task) => !isTaskTerminal(task));
    active.forEach((task) => queryTask(task.id, true));
    if (!active.length) toast("没有需要恢复查询的任务。");
  });
  elements.clearTasksButton.addEventListener("click", clearCurrentTasks);
}

const dependencyCenter = createDependencyCenter({
  apiUrl, fetchJson, normalizeComfyUrl, toast,
  currentMode: () => inImageStudio() ? qwen.currentMode() : state.mode,
  async refreshWorkspace(url, models) {
    if (url !== normalizeComfyUrl()) return;
    await loadCapabilities(url, true);
    if (url !== normalizeComfyUrl()) return;
    await loadSelfCheck(url);
    if (models && url === normalizeComfyUrl()) await scanModels();
  },
});
const { loadCapabilities, loadSelfCheck, updateTeSpeedControls, getCapabilities } = createDiagnostics({
  openDependency: id => dependencyCenter.open("all", id),
  elements, normalizeComfyUrl, fetchJson, apiUrl, toast, saveSettings,
});
const pick = (kind, segment) => segmentMaterialPicker(state, saveSettings, kind, segment);
const seamless = createSeamlessPanel({ toast, fetchJson, apiUrl, onChange() { updateSummary(); saveSettings(); } });
const hybrid = createHybridDirector({
  elements, state, toast, fetchJson, changeMode: updateMode, refresh: updateSummary,
  save: saveSettings, pick, submit: generate,
});
const {
  directorSegmentsLayout, directorSegmentCount, directorTotalSeconds, directorPromptMode,
  updateDirectorPromptHint, renderDirectorSegments, createDirectorSegment,
} = createDirectorTimeline({
  state, elements, toast, saveSettings, updateSummary, hybrid, pick,
});
const { uploadMedia, uploadDirectorAsset, validateReferenceFiles, setReferenceFiles, replaceReferences } = createReferenceMedia({
  state, elements, hybrid, renderDirectorSegments, toast, fetchJson, apiUrl,
});
const { startPolling, stopPolling, cancelTask, resumeStoppedTask, queryTask } = createTaskMonitor({
  state, elements, fetchJson, apiUrl, normalizeComfyUrl, toast, persistTasks,
  renderTasks, updateTaskCard, loadCapabilities, loadSelfCheck,
});

bindEvents();
initPerformancePanel();
qwen = createQwenStudio({ fetchJson, apiUrl, normalizeComfyUrl, randomSeed, findModelName, toast, scanModels, registerTask, refreshAssistantPlans });
loadStoredState();
initPresets({ snapshot: () => h3Recipe(buildGenerationConfig()), restore: restoreRecipe, toast });
const selectStudio = initStudioSwitch(() => { if (inImageStudio()) seamless.pause(); renderLoras(); renderTasks(); });
startElapsedClock();
const assistantStudio = createAssistantStudio({
  editors:document.querySelectorAll(".editor-column, .studio-switch"),
  readVideoSettings, directorTotalSeconds, directorPromptMode,
  defaults:DEFAULT_MODELS, getDefaultLora,
  videoProfile:mode => (mode === "seamless") === (state.mode === "seamless") ? currentProfile() : otherVideoProfile(mode === "seamless"),
  state, qwen, hybrid, seamless, selectStudio, updateMode, syncDuration, syncPromptDraft, saveSettings,
  renderLoras, renderDirectorSegments, createDirectorSegment, validateReferenceFiles, replaceReferences, setImage,
  updateTeSpeedControls, getCapabilities, normalizeAspectRatio, normalizeComfyUrl, scanModels, runVideo, fileViewUrl, syncAutomaticLora, fetchJson,
});
const promptTools = initAiPrompts({
  state, elements, settingsKey: STORAGE_KEYS.settings, hybrid, appendOption, fetchJson, toast, syncPromptDraft, saveSettings,
  onConfig: profile => assistant?.configure(profile),
});
assistant = initAssistant({ studio: assistantStudio, fetchJson, ...promptTools,
  replayTools:{validateReferenceFiles,uploadDirectorAsset,fetchJson,registerTask} });
initUpdates({ elements, fetchJson, toast });
testConnection(false).then((connected) => { if (connected) scanModels(); });
