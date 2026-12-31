// Keep H3's prompt, automatic Turbo selection and sampler settings out of the image workflow.
import { uploadForm } from "./task-tools.js?v=20261229-3";
const $ = (id) => document.getElementById(id);
const STORAGE = "qwen-image-2.1-workstation-v1";
const MODELS = {
  qUnet: ["unet", "qwen_image_2.1_int8_convrot.safetensors"],
  qClip: ["clip", "qwen3vl_8b_int8_convrot.safetensors"],
  qVae: ["vae", "qwen_image_2.1_vae_bf16.safetensors"],
};
const RATIOS = [
  "1:1 (Square)", "2:3 (Portrait Photo)", "3:2 (Photo)", "3:4 (Portrait Standard)",
  "4:3 (Standard)", "9:16 (Portrait Widescreen)", "16:9 (Widescreen)", "21:9 (Ultrawide)",
];
const REQUIRED = ["UNETLoader", "CLIPLoader", "VAELoader", "TextEncodeQwenImage21", "QwenImage21Cache",
  "ResolutionSelector", "ComfySwitchNode", "EmptyLatentImage", "KSampler", "VAEDecode", "SaveImageAdvanced"];
const IMAGE_FIELDS = ["qPrompt", "qNegativePrompt", "qPixels", "qSteps", "qCfg", "qSeed", "qSizeMode",
  "qResolution", "qCacheDevice", "qCacheDtype", "qLoraLoader"];
const MAX_IMAGES = 16;
const isEdit = (mode) => mode === "qwen-edit";
export const isImageTask = (task) => isEdit(task.mode) || task.mode === "qwen-t2i";
export const inImageStudio = () => document.body.dataset.studio === "qwen";

export function initStudioSwitch(onChange) {
  const buttons = document.querySelectorAll("[data-workspace]");
  const brand = document.querySelector(".brand-block");
  function select() {
    const image = location.hash === "#qwen";
    document.body.dataset.studio = image ? "qwen" : "h3";
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.workspace === document.body.dataset.studio));
    brand.querySelector(".brand-mark").textContent = image ? "Qwen" : "H3";
    brand.querySelector("h1").textContent = document.title = image ? "Qwen 2.1 图像工作站" : "MiniMax H3 视频工作站";
    brand.querySelector("p").textContent = image ? "本地工作流 · 文生图 · 多图编辑 · LoRA" : "本地工作流 · TE-Speed · LoRA · AI 提示词";
    $("taskEmpty").querySelector("p").textContent = image ? "提交后，进度和生成的图片会显示在这里。" : "配置参数并提交后，进度和视频会显示在这里。";
    document.querySelector(".tasks-scroll").scrollTop = 0;
    onChange();
  }
  for (const button of buttons) button.addEventListener("click", () => { location.hash = button.dataset.workspace; });
  window.addEventListener("hashchange", select);
  select();
  return (studio) => {
    if (studio === document.body.dataset.studio) return;
    history.replaceState(null, "", "#" + studio);
    select();
  };
}

// Match Python's round-to-even on exact half multiples in the two ComfyUI nodes.
function aligned(value, multiple) {
  const n = value / multiple;
  return Math.max(1, n % 1 === 0.5 ? 2 * Math.round((n - 0.5) / 2) : Math.round(n)) * multiple;
}

export function qwenCustomSize(ratio,megapixels) {
  const [w,h]=String(ratio || "").split(" ")[0].split(":").map(Number);
  if (!w || !h || !(megapixels>0)) return "";
  const scale = Math.sqrt(megapixels * 1024 * 1024 / (w * h));
  // ResolutionSelector rounds to 8. fix_empty_latent_channels then rescales
  // the 8x EmptyLatentImage to QwenImage21's 16x latent format before sampling.
  const outputSize = (px) => aligned(aligned(px, 8), 16);
  return `${outputSize(w * scale)} × ${outputSize(h * scale)}`;
}

function nodeOptions(info, node, name) {
  const spec = info?.[node]?.input?.required?.[name];
  return Array.isArray(spec?.[0]) ? spec[0] : spec?.[1]?.options || [];
}

function fillChoices(id, names, preferred) {
  const select = $(id);
  select.replaceChildren(...names.map((name) => new Option(name, name)));
  if (!names.includes(preferred)) {
    select.prepend(new Option(`未找到 · ${preferred}`, ""));
    select.value = "";
  } else select.value = preferred;
}

export function createQwenStudio({ fetchJson, apiUrl, normalizeComfyUrl, randomSeed, findModelName, toast, scanModels, registerTask, refreshAssistantPlans }) {
  let prefs = {};
  try { prefs = JSON.parse(localStorage.getItem(STORAGE)) || {}; } catch {}
  let mode = isEdit(prefs.mode) ? "qwen-edit" : "qwen-t2i";
  let ratio = RATIOS.includes(prefs.ratio) ? prefs.ratio : RATIOS[6];
  const refs = [];
  const loras = Array.isArray(prefs.loras) ? prefs.loras.filter((row) => row?.name) : [];
  const active = () => loras.filter((item) => item.active !== false);
  let catalog = null;
  let catalogUrl = "";
  let files = null;
  let scanError = "";
  const follow = () => isEdit(mode) && $("qSizeMode").value === "reference";
  const dynamic = [...Object.keys(MODELS), "qSampler", "qScheduler"];
  const buttons = document.querySelectorAll("[data-image-mode]");
  const negative = (show) => {
    $("qNegativeToggle").setAttribute("aria-expanded", String(show));
    $("qNegative").classList.toggle("hidden", !show);
    $("qNegativeToggle").classList.toggle("has-value", !!$("qNegativePrompt").value.trim());
  };

  function save() {
    refreshAssistantPlans();
    for (const id of IMAGE_FIELDS) prefs[id] = $(id).value;
    for (const id of dynamic) if (catalog && $(id).value) prefs[id] = $(id).value;
    try { localStorage.setItem(STORAGE, JSON.stringify({ ...prefs, ratio, mode, loras })); } catch {}
    update();
  }

  function setCatalog(models, info, url) {
    const wanted = [...REQUIRED, "LoadImage", "Lora Loader (LoraManager)", "LoraLoader"];
    catalog = Object.fromEntries(wanted.map((node) => [node, info[node]]));
    catalogUrl = url;
    files = models;
    scanError = "";
    for (const [id, [kind, base]] of Object.entries(MODELS)) {
      const wanted = prefs[id] || base;
      const choices = models[kind];
      fillChoices(id, choices, findModelName(choices, wanted) || wanted);
    }
    fillChoices("qSampler", nodeOptions(info, "KSampler", "sampler_name"), prefs.qSampler || "euler");
    fillChoices("qScheduler", nodeOptions(info, "KSampler", "scheduler"), prefs.qScheduler || "simple");
    for (const entry of loras) entry.name = findModelName(models.lora, entry.name) || entry.name;
    save();
  }

  function unavailable(reason) {
    catalog = null;
    scanError = reason;
    update();
  }

  function checks(targetMode = mode, targetRatio = ratio) {
    const rows = [];
    const missing = [...REQUIRED, ...(isEdit(targetMode) ? ["LoadImage"] : [])].filter((name) => !catalog[name]);
    const absent = Object.keys(MODELS).filter((id) => !$(id).value).map((id) => MODELS[id][0].toUpperCase());
    const auto = $("qLoraLoader").value === "auto";
    const manager = catalog["Lora Loader (LoraManager)"];
    const compatible = (manager?.input?.required?.loras || manager?.input?.optional?.loras)
      && manager.output?.[0] === "MODEL" && manager.output?.[1] === "CLIP";
    const loader = auto && compatible ? "Lora Loader (LoraManager)" : "LoraLoader";
    const names = nodeOptions(catalog, "ResolutionSelector", "aspect_ratio");
    const samplerOk = $("qSampler").value && $("qScheduler").value && names.includes(targetRatio);
    rows.push(["基础节点", missing.length ? "缺少 " + missing.join("、") : "已就绪", !missing.length]);
    rows.push(["模型文件", absent.length ? "请选择 " + absent.join("、") : "已找到 3 项", !absent.length]);
    rows.push(["画幅与采样", samplerOk ? "支持当前设置" : "请重新选择参数", !!samplerOk]);
    const enabled = active().length;
    const missingLoRAs = active().filter((item) => !files.lora.includes(item.name));
    if (missingLoRAs.length) rows.push(["LoRA", "未找到 " + missingLoRAs.map((x) => x.name).join("、"), false]);
    else if (!enabled) rows.push(["LoRA", "未启用", true]);
    else if (!catalog[loader]) rows.push(["LoRA", "缺少 " + loader, false]);
    else rows.push(["LoRA", (loader === "LoraLoader" ? "官方加载器" : "LoRA Manager") + ` · ${enabled} 项`, true]);
    return rows;
  }

  function status() {
    const connected = catalog && catalogUrl === normalizeComfyUrl();
    const rows = connected ? checks() : [];
    const ready = connected && rows.every((row) => row[2]);
    $("qStatus").textContent = !connected ? (scanError || "请连接 ComfyUI 并扫描本地模型。")
      : ready ? "当前配置所需的节点和模型已就绪。" : "请先检查下面标出的项目。";
    $("qStatus").dataset.ready = String(!!ready);
    $("qChecks").replaceChildren(...rows.map(([name, detail, valid]) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = name;
      const value = document.createElement("strong");
      value.textContent = detail;
      item.dataset.valid = String(valid);
      item.append(label, value);
      return item;
    }));
    return ready;
  }

  function dimensions() {
    if (follow()) {
      if (!refs[0]?.width) return "跟随首图";
      const { width, height } = refs[0];
      const res = Number($("qResolution").value);
      const aspect = width / height;
      const w = res ? Math.sqrt(res * res * aspect) : width;
      const h = res ? Math.sqrt(res * res / aspect) : height;
      return `${aligned(w, 32)} × ${aligned(h, 32)}`;
    }
    const mp = Number($("qPixels").value);
    if (!mp || !$("qPixels").validity.valid) return "自定义";
    return qwenCustomSize(ratio,mp);
  }

  function update() {
    const edit = isEdit(mode);
    for (const btn of buttons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.imageMode === mode));
      btn.classList.toggle("active", btn.dataset.imageMode === mode);
    }
    $("qPromptTitle").textContent = edit ? "编辑指令" : "画面描述";
    $("qPrompt").placeholder = edit ? "描述要修改的内容。多图时可用「图 1」「图 2」指代对应的参考图…" : "描述画面中的主体、环境、光线与风格…";
    $("qCount").textContent = `${$("qPrompt").value.length} / 12000`;
    $("qNegativeToggle").classList.toggle("has-value", !!$("qNegativePrompt").value.trim());
    for (const id of ["qReferences", "qEditSizes"]) $(id).classList.toggle("hidden", !edit);
    for (const id of ["qRatios", "qPixelsField"]) $(id).classList.toggle("hidden", follow());
    for (const tile of $("qRatios").children) tile.setAttribute("aria-pressed", String(tile.dataset.ratio === ratio));
    $("qDimensions").textContent = dimensions();
    $("qSamplingNote").textContent = [$("qSampler").value, $("qScheduler").value].filter(Boolean).join(" · ");
    $("qSummary").textContent = [edit ? "图片编辑" : "文生图", dimensions(), `${$("qSteps").value || "–"} 步`,
      active().length ? `${active().length} 个 LoRA` : ""].filter(Boolean).join(" · ");
    status();
  }

  function renderRefs() {
    $("qFileCount").textContent = `${refs.length} / ${MAX_IMAGES}`;
    $("qThumbs").replaceChildren(...refs.map((ref, index) => {
      const item = document.createElement("li");
      const img = document.createElement("img");
      img.alt = ref.file.name;
      img.title = ref.file.name;
      img.addEventListener("load", () => {
        ref.width = img.naturalWidth;
        ref.height = img.naturalHeight;
        if (ref === refs[0]) update();
      });
      img.addEventListener("error", () => {
        if (!refs.includes(ref)) return;
        refs.splice(refs.indexOf(ref), 1);
        URL.revokeObjectURL(ref.url);
        toast("无法读取参考图 " + ref.file.name, "error");
        renderRefs();
      });
      img.src = ref.url;
      const label = document.createElement("span");
      label.textContent = `图 ${index + 1}`;
      const button = (title, text, action) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.title = title + label.textContent;
        btn.setAttribute("aria-label", btn.title);
        btn.textContent = text;
        btn.addEventListener("click", () => { action(); renderRefs(); });
        return btn;
      };
      const remove = button("移除", "×", () => { refs.splice(index, 1); URL.revokeObjectURL(ref.url); });
      item.append(img, label, remove);
      if (index > 0) item.append(button("前移", "←", () => {
        [refs[index - 1], refs[index]] = [refs[index], refs[index - 1]];
      }));
      return item;
    }));
    update();
  }

  function acceptImages(files, first = false) {
    const list = Array.from(files);
    const images = list.filter((f) => /^image\/(png|jpeg|webp)$/i.test(f.type) || (!f.type && /\.(png|jpe?g|webp)$/i.test(f.name)));
    if (images.length !== list.length) toast("已跳过不支持的文件。仅支持 PNG、JPG 和 WebP。", "error");
    if (!images.length) return;
    if (refs.length + images.length > MAX_IMAGES) return toast("一次最多使用 16 张参考图，请减少数量后重试。", "error");
    mode = "qwen-edit";
    const added = images.map((file) => ({ file, url: URL.createObjectURL(file) }));
    if (first) refs.unshift(...added); else refs.push(...added);
    renderRefs();
    save();
    return true;
  }

  async function upload(file, url) {
    const form = uploadForm(file, "qwen");
    const result = await fetchJson(apiUrl("/api/upload", url), { method: "POST", body: form }, 120000);
    const name = result.name || result.filename;
    if (!name) throw new Error("ComfyUI 未返回上传的图片名。");
    return [result.subfolder, name].filter(Boolean).join("/");
  }

  function snapshot() {
    const prompt = $("qPrompt").value.trim();
    if (!prompt) { $("qPrompt").focus(); throw new Error("请先填写画面描述或编辑指令。"); }
    if (isEdit(mode) && !refs.length) throw new Error("请先添加参考图，再提交图片编辑。");
    if (isEdit(mode) && refs.some((ref) => !ref.width)) throw new Error("正在读取参考图，请稍后再试。");
    const check = ["qSteps", "qCfg", "qSeed"];
    if (!follow()) check.push("qPixels");
    if (isEdit(mode)) check.push("qResolution");
    if (!check.every((id) => $(id).reportValidity())) throw new Error("请检查画幅和采样参数。");
    if (!status()) throw new Error(!catalog || catalogUrl !== normalizeComfyUrl() ? "请先扫描本地模型。" :
      checks().filter((row) => !row[2]).map(([name, detail]) => name + " · " + detail).join("，"));
    return imageConfig(mode, prompt, ratio, follow());
  }

  function imageSettings(targetMode, prompt, aspectRatio, followReference) {
    return {
      mode:targetMode, prompt, negativePrompt: $("qNegativePrompt").value.trim(), referenceImages: [],
      unet: $("qUnet").value, clip: $("qClip").value, vae: $("qVae").value,
      aspectRatio, megapixels: followReference && !$("qPixels").validity.valid ? 2 : Number($("qPixels").value),
      sizeMode: followReference ? "reference" : "custom", resolution: isEdit(targetMode) ? Number($("qResolution").value) : 1024,
      seed: $("qSeed").value === "" ? -1 : Number($("qSeed").value), steps: Number($("qSteps").value),
      cfg: Number($("qCfg").value), samplerName: $("qSampler").value, scheduler: $("qScheduler").value,
      cacheDevice: $("qCacheDevice").value, cacheDtype: $("qCacheDtype").value,
      loraLoader: $("qLoraLoader").value, loras: loras.map((item) => ({ ...item })), cleanVram: false,
    };
  }

  function imageConfig(targetMode, prompt, aspectRatio, followReference) {
    const config=imageSettings(targetMode,prompt,aspectRatio,followReference);
    if (config.seed===-1) config.seed=randomSeed();
    return config;
  }

  // The editor and each storyboard frame use the same fingerprint-bound submission.
  async function runImage(config, images, url, preflightOnly, checkCurrent, report, uploads = new Map(), onSubmit = () => {}) {
    const send = (path, extra = {}) => fetchJson(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ comfyUrl: url, config, ...extra }),
    }, 120000);
    for (const file of images) {
      report(`上传参考图 ${config.referenceImages.length + 1} / ${images.length}`);
      checkCurrent();
      if (!uploads.has(file)) uploads.set(file,await upload(file,url));
      config.referenceImages.push(uploads.get(file));
    }
    checkCurrent();
    report("正在预检…");
    const plan = await send("/api/preflight");
    if (!plan.preflightOnly || !/^[0-9a-f]{64}$/i.test(plan.workflowFingerprint) || plan.mode !== config.mode || plan.steps !== config.steps ||
        plan.seed !== config.seed || plan.cfg !== config.cfg || plan.scheduler !== config.scheduler ||
        plan.samplerName !== config.samplerName || plan.imageCount !== images.length || plan.sizeMode !== config.sizeMode ||
        plan.loraCount !== config.loras.filter((item) => item.active !== false).length) {
      throw new Error("预检结果与本次图像配置不一致，已停止提交。请检查工作站版本。");
    }
    if (normalizeComfyUrl() !== url) throw new Error("ComfyUI 地址已改变，已停止提交。请重新扫描。");
    checkCurrent();
    const { referenceImages, ...recipe } = config;
    if (preflightOnly) return { plan, recipe };
    report("正在提交…");
    onSubmit();
    const result = await send("/api/generate", { expectedWorkflowFingerprint: plan.workflowFingerprint });
    if (!result.prompt_id) throw new Error("ComfyUI 未返回任务编号，请先查看队列。");
    return { plan, task:registerTask(url, config, result, recipe, plan) };
  }

  // Snapshot the image settings once. Never switch the visible studio or overwrite
  // the user's Qwen prompt, reference tray, size or sampler during a film.
  function storyboardRenderer(aspectRatio) {
    const url = normalizeComfyUrl();
    if (!catalog || catalogUrl !== url) throw new Error("请先扫描 Qwen 模型。");
    const target = RATIOS.find(r => r.split(" ")[0] === aspectRatio.split(" ")[0]);
    const errors = checks("qwen-edit",target).filter(row => !row[2]);
    if (errors.length) throw new Error("Qwen " + errors.map(([key,detail]) => key + " · " + detail).join("，"));
    if (["qSteps","qCfg","qSeed","qPixels","qResolution"].some(id => !$(id).validity.valid)) {
      throw new Error("请检查 Qwen 画幅、参考分辨率和采样参数。");
    }
    const base = imageConfig("qwen-edit","",target,false);
    const uploads = new Map();
    return (index,prompt,images,preflightOnly,guard,report,onSubmit) => {
      const seed = base.seed <= Number.MAX_SAFE_INTEGER-index ? base.seed+index : index-(Number.MAX_SAFE_INTEGER-base.seed)-1;
      const config = {...base, seed, prompt, referenceImages:[], mode:images.length ? "qwen-edit" : "qwen-t2i",
        sizeMode:index ? "reference" : "custom"};
      if (index && images.length !== 1) throw new Error("分镜缺少角色定稿。");
      return runImage(config,images,url,preflightOnly,guard,report,uploads,onSubmit);
    };
  }

  // prepareDraft has checked options and decoded the input. Use the same
  // fingerprint-bound submission without replacing an open reference tray.
  function chatEditConfig(plan) {
    const target = plan.aspectRatio ? RATIOS.find(r=>r.startsWith(plan.aspectRatio+" ")) : ratio;
    const followReference = (plan.sizeMode ?? $("qSizeMode").value) === "reference";
    const config = imageConfig("qwen-edit",plan.prompt,target,followReference);
    for (const key of Object.keys(config)) {
      if (key !== "aspectRatio" && Object.hasOwn(plan,key)) config[key] = plan[key];
    }
    if (config.seed === -1) config.seed = randomSeed();
    return config;
  }

  async function generate(preflightOnly = false, checkCurrent = () => {}, chatEdit = null) {
    const button = $("qGenerate");
    if (button.disabled || (!chatEdit && !inImageStudio())) throw new Error("图像工作台正忙，请稍后重试。");
    button.disabled = true;
    try {
      const config = chatEdit ? chatEditConfig(chatEdit.plan) : snapshot();
      const url = normalizeComfyUrl();
      const images = chatEdit ? chatEdit.images : isEdit(config.mode) ? refs.map((ref) => ref.file) : [];
      return await runImage(config,images,url,preflightOnly,checkCurrent,text => { button.textContent = text; });
    } finally {
      button.disabled = false;
      button.textContent = "开始生成图片";
    }
  }

  for (const value of RATIOS) {
    const tile = document.createElement("button");
    const label = value.split(" ")[0];
    const [w, h] = label.split(":").map(Number);
    const marker = document.createElement("i");
    marker.setAttribute("aria-hidden", "true");
    marker.style.width = `${24 * w / Math.max(w, h)}px`;
    marker.style.height = `${24 * h / Math.max(w, h)}px`;
    tile.type = "button";
    tile.dataset.ratio = value;
    tile.append(marker, label);
    tile.addEventListener("click", () => { ratio = value; save(); });
    $("qRatios").append(tile);
  }
  for (const id of IMAGE_FIELDS) {
    const field = $(id);
    if (prefs[id] != null && (!field.options || Array.from(field.options).some((option) => option.value === prefs[id]))) field.value = prefs[id];
    field.addEventListener("input", save);
  }
  for (const id of dynamic) $(id).addEventListener("change", save);
  for (const btn of buttons) btn.addEventListener("click", () => { mode = btn.dataset.imageMode; save(); });
  $("qNegativeToggle").addEventListener("click", () => negative($("qNegative").classList.contains("hidden")));
  negative(!!$("qNegativePrompt").value);
  $("qPick").addEventListener("click", () => $("qFiles").click());
  $("qFiles").addEventListener("change", (event) => { acceptImages(event.target.files); event.target.value = ""; });
  document.addEventListener("paste", (event) => {
    if (!inImageStudio() || !event.clipboardData?.files.length || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    acceptImages(event.clipboardData.files);
  });
  $("qGenerate").addEventListener("click", () => generate().catch(error => toast(error.message, "error")));
  $("qCheck").addEventListener("click", scanModels);
  $("comfyUrl").addEventListener("input", status);
  update();
  function restore(recipe) {
    if (!catalog || catalogUrl !== normalizeComfyUrl()) throw new Error("请先扫描当前服务的模型。");
    const fields = {
      qUnet: recipe.unet, qClip: recipe.clip, qVae: recipe.vae,
      qPrompt: recipe.prompt, qNegativePrompt: recipe.negativePrompt, qPixels: recipe.megapixels,
      qSteps: recipe.steps, qCfg: recipe.cfg, qSeed: recipe.seed,
      qCacheDevice: recipe.cacheDevice, qCacheDtype: recipe.cacheDtype,
      qSampler: recipe.samplerName, qScheduler: recipe.scheduler, qLoraLoader: recipe.loraLoader,
    };
    if (isEdit(recipe.mode)) Object.assign(fields, { qSizeMode: recipe.sizeMode, qResolution: recipe.resolution });
    for (const [id, value] of Object.entries(fields)) {
      if ($(id).options && ![...$(id).options].some((o) => o.value === value)) {
        throw new Error("缺少模型或选项，无法复用 " + value);
      }
    }
    mode = recipe.mode;
    ratio = recipe.aspectRatio;
    for (const [id, value] of Object.entries(fields)) $(id).value = value;
    loras.splice(0, loras.length, ...recipe.loras.map((item) => ({...item})));
    negative(!!recipe.negativePrompt);
    save();
  }
  // Check all named options and decode the files before replacing an existing draft.
  async function readImages(images) {
    const prepared = [];
    for (const file of images) {
      if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) throw new Error("图片编辑支持 PNG、JPG 和 WebP。");
      const image = new Image();
      image.src = URL.createObjectURL(file);
      try {
        await image.decode();
        prepared.push({file, width:image.naturalWidth, height:image.naturalHeight});
      } catch { throw new Error("无法读取参考图 " + file.name); }
      finally { URL.revokeObjectURL(image.src); }
    }
    return prepared;
  }

  async function prepareDraft(plan, images) {
    const fields = {
      qPrompt:plan.prompt, qNegativePrompt:plan.negativePrompt, qSteps:plan.steps, qSeed:plan.seed === -1 ? "" : plan.seed,
      qCfg:plan.cfg, qPixels:plan.megapixels, qResolution:plan.resolution, qSizeMode:plan.sizeMode,
      qCacheDevice:plan.cacheDevice, qCacheDtype:plan.cacheDtype, qLoraLoader:plan.loraLoader,
      qSampler:plan.samplerName, qScheduler:plan.scheduler, qUnet:plan.unet, qClip:plan.clip, qVae:plan.vae,
    };
    for (const [id,value] of Object.entries(fields)) {
      if (value != null && $(id).options && ![...$(id).options].some(o => o.value === value)) {
        if (id === "qSampler" || id === "qScheduler") {
          const label = id === "qSampler" ? "采样器" : "调度器";
          const current = $(id).value;
          throw new Error("本机 Qwen 没有匹配的"+label+"「"+value+"」。"+(current ?
            "已保留「"+current+"」，可以告诉小梦「沿用工作台"+label+"」。" : "请重新扫描模型并选择"+label+"。"));
        }
        throw new Error("未找到 Qwen 选项 " + value + "，请检查模型与采样设置。");
      }
    }
    const prepared = await readImages(images);
    return () => {
      mode = plan.mode;
      if (plan.aspectRatio) ratio = RATIOS.find(r => r.startsWith(plan.aspectRatio + " "));
      for (const [id,value] of Object.entries(fields)) if (value != null) $(id).value = String(value);
      if (plan.loras) loras.splice(0, loras.length, ...plan.loras.map(row => ({...row})));
      if (isEdit(mode)) {
        refs.forEach(ref => URL.revokeObjectURL(ref.url));
        refs.splice(0, refs.length, ...prepared.map(ref => ({...ref,url:URL.createObjectURL(ref.file)})));
        renderRefs();
      }
      negative(!!$("qNegativePrompt").value);
      save();
    };
  }
  return {
    loras, setCatalog, unavailable, save, acceptImages, restore, prepareDraft, generate, storyboardRenderer, readImages,
    currentMode: () => mode, references: () => refs.map(ref => ref.file),
    draft: (target=mode) => ({...imageSettings(target,$("qPrompt").value.trim(),ratio,
      isEdit(target) && $("qSizeMode").value==="reference"),dimensions:target===mode ? dimensions() : undefined}),
  };
}

export function showTaskImage(card, task, fileViewUrl) {
  const image = task.outputs?.find((file) => file.type === "output" && /\.(png|jpe?g|webp)$/i.test(file.filename));
  if (!image) return;
  const src = fileViewUrl(task, image);
  if (card.querySelector(".q-preview")?.dataset.source === src) return;
  card.querySelector(".q-preview")?.remove();
  const preview = document.createElement("button");
  preview.type = "button";
  preview.className = "q-preview";
  preview.dataset.source = src;
  preview.setAttribute("aria-label", "放大查看生成结果");
  const img = document.createElement("img");
  img.src = src;
  img.alt = task.prompt;
  img.loading = "lazy";
  preview.append(img);
  preview.addEventListener("click", () => {
    const viewer = $("qViewer");
    const compare = $("qCompare");
    const input = task.firstReference?.replaceAll("\\", "/").split("/");
    const original = input && fileViewUrl(task, { filename: input.pop(), subfolder: input.join("/"), type: "input" });
    const display = (before) => {
      $("qFull").src = before ? original : src;
      $("qFull").alt = $("qViewerTitle").textContent = before ? "首张参考图" : "生成结果";
      compare.textContent = before ? "查看成图" : "查看首图";
      compare.setAttribute("aria-pressed", String(before));
    };
    compare.hidden = !original;
    compare.onclick = () => display(compare.getAttribute("aria-pressed") !== "true");
    $("qDownload").href = src;
    $("qDownload").download = image.filename;
    $("qClose").onclick = () => viewer.close();
    viewer.onclose = () => { $("qFull").removeAttribute("src"); };
    display(false);
    viewer.showModal();
  });
  card.prepend(preview);
}
