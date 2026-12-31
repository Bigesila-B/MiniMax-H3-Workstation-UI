// Seed Hunter v3.7 • same upward rounding as the original node 22:24.
export function seedHunterFrames(seconds) {
  return 5 + 17 * Math.ceil((Number(seconds) * 24 - 5) / 17);
}

const $ = (id) => document.getElementById(id);
const videoExt = /\.(mp4|mov|webm|mkv|m4v|avi|mpg|mpeg)$/i;
const maxBytes = 200 * 1024 * 1024;
const seconds = (value) => Number(value.toFixed(2)) + " 秒";
const controls = {
  output: "seamOutput", overlap: "seamOverlap", mask: "seamMask",
  audio: "seamAudio", scheduler: "seamScheduler", sla: "seamSla",
};

export function createSeamlessPanel({toast, onChange, fetchJson, apiUrl}) {
  const video = $("seamVideo");
  const input = $("seamFile");
  const result = $("seamResult");
  const start = $("seamStart");
  const end = $("seamEnd");
  let file = null;
  let url = "";
  let duration = 0;
  let metadata = "";
  let revision = 0;
  // A successful dry run can reuse its upload in this tab. Never persist the server's source id.
  let uploaded = null;

  function invalidate() {
    revision++;
    result.classList.add("hidden");
  }
  function snapshot() {
    return Object.fromEntries(Object.entries(controls).map(([key, id]) => {
      const el = $(id);
      return [key, el.type === "checkbox" ? el.checked : key === "overlap" ? Number(el.value) : el.value];
    }));
  }
  function restore(options = {}) {
    for (const [key, id] of Object.entries(controls)) {
      const el = $(id);
      if (el.type === "checkbox") el.checked = options[key] === true;
      else if ([...el.options].some(o => o.value === String(options[key]))) el.value = String(options[key]);
    }
    invalidate();
  }
  function trim() {
    return {start: Number(start.value || 0), end: end.value === "" ? null : Number(end.value)};
  }
  function estimate(length) {
    const {overlap, output} = snapshot();
    const selection = trim();
    const frames = seedHunterFrames(length);
    const extra = frames - overlap;
    const span = (selection.end ?? duration) - selection.start;
    const prefix = Math.max(0, span * 24 - overlap);
    const total = output === "new" ? extra / 24 : output === "overlap" ? frames / 24 : duration ? span + extra / 24 : null;
    let error = "";
    if (extra <= 0) error = "采样时长不足，请增加秒数或减少重叠帧。";
    else if (start.validity.badInput || end.validity.badInput || selection.start < 0 ||
        (duration && (span <= 0 || (selection.end ?? 0) > duration + 0.01))) {
      error = "请选择原片范围内的起点和续接位置。";
    } else if (duration && span * 24 < overlap + 1) error = "原片选段太短，请扩大选段或减少重叠帧。";
    return {overlap, output, frames, extra, prefix, span, total, error};
  }
  function summary(length) {
    const {overlap, output, extra, prefix, span, total, error} = estimate(length);
    const counts = [output === "full" ? prefix : 0, output === "new" ? 0 : overlap, Math.max(0, extra)];
    ["seamPrefixBar", "seamOverlapBar", "seamNewBar"].forEach((id, i) => {
      $(id).hidden = !counts[i];
      $(id).style.flexGrow = String(counts[i]);
    });
    $("seamSummary").classList.toggle("invalid", Boolean(error));
    $("seamSummary").textContent = error || [
      duration && output === "full" ? "原片选段 " + seconds(span) : "",
      "重叠 " + seconds(overlap / 24),
      "新增 " + seconds(extra / 24),
      total != null ? "预计导出 " + seconds(total) : "",
    ].filter(Boolean).join(" · ");
    const note = output === "new" ? "只导出重叠之后的新画面，建议选「锁定重叠帧」。"
      : output === "overlap" ? "包含重叠段，方便在剪辑软件中对齐原片。"
      : "重叠段只保留一次。";
    $("seamHint").textContent = note + "提示词先描述原片末尾，再从第 " +
      (overlap / 24).toFixed(3) + " 秒起写新动作。";
    return error ? "请检查续接参数" : total != null ? "预计导出 " + seconds(total) : "新增 " + seconds(extra / 24);
  }
  function showResult(text, error = false) {
    result.classList.toggle("invalid", error);
    result.classList.remove("hidden");
    result.textContent = text;
  }
  function resetRange() {
    start.value = "0";
    end.value = "";
    invalidate();
    onChange();
  }
  let followSourceRatio = true;
  function select(candidate, matchRatio = true) {
    if (candidate && (!videoExt.test(candidate.name) || !candidate.size || candidate.size > maxBytes)) {
      toast("请选择不超过 200 MB 的视频，推荐 MP4。", "error");
      return false;
    }
    if (url) URL.revokeObjectURL(url);
    uploaded = null;
    file = candidate || null;
    followSourceRatio = matchRatio;
    duration = 0;
    input.value = "";
    url = file ? URL.createObjectURL(file) : "";
    video.pause();
    video.removeAttribute("src");
    video.classList.remove("hidden");
    $("seamPick").classList.toggle("hidden", !!file);
    $("seamSelected").classList.toggle("hidden", !file);
    $("seamTrim").classList.toggle("hidden", !file);
    $("seamUseTime").disabled = true;
    $("seamFileName").textContent = file?.name || "";
    $("seamFileName").title = file?.name || "";
    metadata = file ? "正在读取原片…" : "";
    $("seamFileInfo").textContent = metadata;
    if (file) video.src = url;
    video.load();
    resetRange();
    return true;
  }
  function choose(files) {
    if (files.length !== 1) return toast("无缝续接一次只用一段原片。", "error");
    select(files[0]);
  }
  function capture(length, caps) {
    if (!file) throw new Error("请先选择要续接的原片。");
    const missing = ["MiniMaxH3MediaLoader", "MiniMaxH3ReferenceSplitter", "H3ApplyEditMask",
      "ImageResizeKJv2", "GetImageSizeAndCount", "CreateFadeMaskAdvanced"].filter(key => caps?.[key] === false);
    if (missing.length) throw new Error("无缝续接缺少 " + missing.join("、") + "。请查看环境自检。");
    if (caps?.SeedHunterSchedulers?.length && !caps.SeedHunterSchedulers.includes($("seamScheduler").value)) {
      throw new Error("当前 ComfyUI 未提供 " + $("seamScheduler").value + "，请检查调度器或选择可用项。");
    }
    if (caps?.SeedHunterSla === false && $("seamSla").checked) throw new Error("当前缺少 BlockSparseAttention，请关闭 SLA。");
    const {error} = estimate(length);
    if (error) throw new Error(error);
    return {file, selection: trim(), revision};
  }
  async function upload(captured, comfyUrl) {
    if (uploaded?.file === captured.file && uploaded.comfyUrl === comfyUrl) return uploaded.info;
    const data = new FormData();
    // The plugin probes the real streams, including codecs the current browser cannot preview.
    const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
    data.append("file", captured.file, "h3-source-" + id + captured.file.name.match(videoExt)[0].toLowerCase());
    const info = await fetchJson(apiUrl("/api/seamless/upload", comfyUrl), {method:"POST", body:data}, 180000);
    if (!info.sourceId || typeof info.hasAudio !== "boolean" || !info.duration) {
      throw new Error("未收到原片信息，请确认工作站与 ComfyUI 已更新。");
    }
    if (captured.file === file) {
      uploaded = {file, comfyUrl, info};
      duration = info.duration;
      metadata = info.width + " × " + info.height + " · " + seconds(duration) + (info.hasAudio ? " · 有音轨" : " · 无音轨");
      $("seamFileInfo").textContent = metadata;
      onChange();
    }
    return info;
  }
  function verify(captured, info, plan, config) {
    const s = plan.seamless;
    const opt = config.seamless;
    if (!s || s.output !== opt.output || s.overlap !== opt.overlap || s.mask !== opt.mask ||
        s.sla !== opt.sla || s.sourceAudio !== info.hasAudio || s.audioOutput !== (opt.audio === "follow") ||
        s.audioGuide !== (info.hasAudio && opt.audio === "follow") || plan.scheduler !== opt.scheduler ||
        s.newFrames !== plan.frames - opt.overlap || !(s.outputSeconds > 0)) {
      throw new Error("预检返回的续接参数不一致，已停止提交。");
    }
    if (revision !== captured.revision) throw new Error("原片或参数已改变，请重新预检。");
    const sound = !s.audioOutput ? "静音导出" : !s.sourceAudio ? "原片无音轨，将生成续接声音" :
      s.output === "full" ? "保留原声并续写声音" : "参考原声生成";
    showResult("预检通过 · " + plan.baseWidth + " × " + plan.baseHeight + " · " + plan.steps +
      " 步 · 新增 " + s.newFrames + " 帧 · 预计导出 " + seconds(s.outputSeconds) + " · " + sound);
  }

  video.addEventListener("loadedmetadata", () => {
    if (!file || video.currentSrc !== url || !Number.isFinite(video.duration)) return;
    duration = video.duration;
    $("seamUseTime").disabled = false;
    metadata = video.videoWidth + " × " + video.videoHeight + " · " + seconds(duration);
    $("seamFileInfo").textContent = metadata;
    // Choose the nearest H3 ratio for a fresh clip. The user may still change it before generation.
    if (!followSourceRatio || $("seamPanel").classList.contains("hidden") || !video.videoWidth || !video.videoHeight) return;
    const target = video.videoWidth / video.videoHeight;
    const distance = option => {
      const [w, h] = option.value.split(" ")[0].split(":").map(Number);
      return Math.abs(Math.log(w / h / target));
    };
    const ratio = $("aspectRatio");
    ratio.value = [...ratio.options].sort((a,b) => distance(a) - distance(b))[0].value;
    onChange();
  });
  video.addEventListener("error", () => {
    if (!file || video.currentSrc !== url) return;
    video.classList.add("hidden");
    $("seamFileInfo").textContent = "浏览器无法预览此格式，可点「仅预检」由 ComfyUI 读取。";
    $("seamUseTime").disabled = true;
  });
  $("seamUseTime").addEventListener("click", () => {
    video.pause();
    end.value = video.currentTime.toFixed(2);
    invalidate();
    onChange();
  });
  $("seamReset").addEventListener("click", resetRange);
  $("seamPick").addEventListener("click", () => input.click());
  $("seamReplace").addEventListener("click", () => input.click());
  $("seamRemove").addEventListener("click", () => select(null));
  input.addEventListener("change", () => { if (input.files.length) choose(input.files); });
  for (const el of [start, end, ...Object.values(controls).map($)]) {
    el.addEventListener("input", () => { invalidate(); onChange(); });
  }
  return {select, choose, capture, upload, verify, snapshot, selection:trim, restore, summary, showResult, invalidate,
    source: () => file, resetUpload: () => { uploaded = null; }, pause: () => video.pause()};
}

export function addVideoDestination(actions, task, output, viewUrl, onVideo, toast) {
  if (output.type !== "output" || !videoExt.test(output.filename)) return;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "续接此视频";
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "读取中…";
    try {
      const response = await fetch(viewUrl(task, output), {signal: AbortSignal.timeout(90000)});
      if (!response.ok) throw new Error("无法读取原视频，请检查 ComfyUI 输出目录。");
      if (Number(response.headers.get("Content-Length")) > maxBytes) {
        throw new Error("视频超过 200 MB，请先裁短。");
      }
      const blob = await response.blob();
      await onVideo(new File([blob], output.filename, {type: blob.type || "video/mp4"}));
    } catch (err) {
      toast("未能使用视频。" + err.message, "error");
    } finally {
      button.textContent = "续接此视频";
      button.disabled = false;
    }
  });
  actions.append(button);
}
