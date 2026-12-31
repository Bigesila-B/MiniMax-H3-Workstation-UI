// Task progress is specific to a prompt, and a sampler's percentage is not the whole job's percentage.
const phase = (type) => {
  if (/sampler|sigmas/i.test(type) && !/select|schedule/i.test(type)) return "采样";
  if (/VAEDecodeAudio/i.test(type)) return "解码音频";
  if (/VAEDecode/i.test(type)) return "解码画面";
  if (/SaveVideo|CreateVideo/i.test(type)) return "合成与保存视频";
  if (/SaveImage|ImageCompare/i.test(type)) return "保存图片";
  if (/Upscale|SuperResolution/i.test(type)) return "放大画面";
  if (/TESpeed/i.test(type)) return "接入 TE-Speed";
  if (/Lora/i.test(type)) return "加载 LoRA";
  if (/LoadImage|LoadVideo|LoadAudio/i.test(type)) return "读取素材";
  if (/Loader/i.test(type)) return "加载模型";
  if (/Encode|Conditioning|ReferenceToVideo|ImageToVideo/i.test(type)) return "编码提示词与素材";
  return "";
};

export function applyLiveProgress(task, live) {
  if (live?.promptId !== task.id || !["queued", "running"].includes(live.status)) return false;
  task.status = live.status;
  task.failures = 0;
  task.progress = null;
  if (live.status === "queued") {
    task.message = live.position > 0 ? `等待执行 · 在待处理队列中排第 ${live.position} 位` : "已进入队列";
    return true;
  }
  task.observedStart ||= Date.now();
  const label = phase(live.nodeType || "");
  if (live.source !== "websocket") {
    task.message = "正在执行 · 等待连接实时进度";
    return true;
  }
  const {value, max} = live;
  if (label === "采样" && Number.isFinite(value) && Number.isFinite(max) && max > 0 && value >= 0 && value <= max) {
    task.progress = Math.round(value / max * 100);
    task.message = `采样 · ${value} / ${max}${max === task.steps ? " 步" : ""} · ${task.progress}%`;
  } else task.message = label || "正在执行 · 已连接实时进度";
  const shot = task.hybridSource && /^shot(\d+)_/.exec(live.node || "");
  if (shot) task.message = "第 "+Number(shot[1])+" / "+task.hybridSource.directorSegments.length+" 镜 · "+task.message;
  if (task.hybridSource && ["film_frames","9","10"].includes(live.node)) task.message="正在合成整片";
  return true;
}

export function executionTiming(item) {
  // These timestamps are from the same ComfyUI clock. Browser polling latency is irrelevant.
  const messages = Array.isArray(item?.status?.messages) ? item.status.messages : [];
  const timeOf = (types) => Number(messages.find((pair) => types.includes(pair?.[0]))?.[1]?.timestamp);
  const start = timeOf(["execution_start"]);
  const end = timeOf(["execution_success", "execution_interrupted", "execution_error"]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const created = Number(item.prompt?.[3]?.create_time);
  const queueMs = Number.isFinite(created) && created > 0 && created <= start ? start - created : null;
  return { executionMs: end - start, queueMs };
}

export function elapsedLabel(task) {
  const duration = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return s >= 60 ? `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, "0")} 秒` : `${s} 秒`;
  };
  if (Number.isFinite(task.executionMs)) {
    return [task.queueMs >= 1000 ? `排队 ${duration(task.queueMs)}` : "",
      task.retryMs != null ? `首次尝试 ${duration(task.retryMs)}` : "",
      `${task.previousPromptId ? "重试执行" : "执行"} ${duration(task.executionMs)}`].filter(Boolean).join(" · ");
  }
  const since = task.startedAt || task.createdAt || Date.now();
  const approx = task.elapsedMs ?? ((task.finishedAt || Date.now()) - since);
  if (!task.finishedAt && task.status === "queued") return "等待 " + duration(approx);
  if (!task.finishedAt && task.status === "running" && task.observedStart) {
    return "执行约 " + duration(Date.now() - task.observedStart);
  }
  return "总计约 " + duration(approx);
}

// Python's round() rounds exact halves to an even number. The director uses 8, the other H3 templates use 32.
export function h3Size(aspect, megapixels, mode) {
  const multiple = mode === "director" ? 8 : 32;
  const [w,h] = aspect.split(" ")[0].split(":").map(Number);
  const scale = Math.sqrt(megapixels * 1024 * 1024 / (w * h));
  const size = (n) => {
    const q = n * scale / multiple;
    return (q % 1 === 0.5 ? 2 * Math.round((q - 0.5) / 2) : Math.round(q)) * multiple;
  };
  return `${size(w)} × ${size(h)}`;
}

// Use distinct names in input/ even if two phones choose the same file name, e.g. image.png.
export function uploadForm(file, prefix, subfolder = "") {
  const form = new FormData();
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[file.type]
    || file.name.match(/\.([a-z0-9]{1,10})$/i)?.[1];
  if (!ext) throw new Error("找不到素材扩展名，请选择带文件格式的素材。");
  const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
  form.append("image", file, `${prefix}-${id}.${ext.toLowerCase()}`);
  form.append("type", "input");
  form.append("overwrite", "false");
  if (subfolder) form.append("subfolder", subfolder);
  return form;
}

export function uniqueDisplayFiles(existing, files) {
  const known = new Set(existing.map((file) => file.name.toLowerCase()));
  return Array.from(files, (file) => {
    const ext = file.name.match(/\.[^.]+$/)?.[0] || "";
    const base = file.name.slice(0, file.name.length - ext.length);
    let name = file.name;
    for (let i = 2; known.has(name.toLowerCase()); i++) name = `${base} (${i})${ext}`;
    known.add(name.toLowerCase());
    return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}

export function mapSegmentFiles(segments, media, uploaded) {
  const byName = (selection, pool, targets) => {
    if (!Array.isArray(selection)) return null;
    // 导入的分镜可能用 <Picture 1> 指代场景、<Picture 2> 指代人物，不能依赖文件选择顺序。
    return selection.map(name => {
      const i=pool.findIndex(file=>file.name===name);
      if (i<0 || !targets[i]?.file) throw new Error("分镜引用的素材缺失，请补回原文件，或在该镜重新选择素材。");
      return targets[i].file.split(/[\\/]/).pop();
    });
  };
  return segments.map((segment) => ({
    ...segment,
    imageNames: byName(segment.imageNames, media.images, uploaded.directorImages),
    audioNames: byName(segment.audioNames, media.audios, uploaded.directorAudios),
  }));
}
