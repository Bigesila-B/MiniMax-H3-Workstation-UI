// 分段数量上限（含第 1 段）。
export const MAX_DIRECTOR_SEGMENTS = 12;

export function clampDuration(value) {
  return Math.max(1, Math.min(15, Number.parseInt(value, 10) || 1));
}

// 导演台单段时长 -> 帧数。与服务端 Get-H3FrameCount 是同一套公式：
// 秒数先按 24fps 折算帧数，再取到 H3 合法的 5+17n 上。
export function h3SegmentFrames(seconds) {
  return Math.max(5, 5 + Math.round((clampDuration(seconds) * 24 - 5) / 17) * 17);
}

// 相邻分镜的默认重叠帧数：与节点包 js/segment_windows.mjs 里 createWindows 的
// overlap 默认值（字面量 39）保持一致。
const DIRECTOR_SEAM_OVERLAP = 39;

// 复刻节点的 nearestOverlap：候选集 = [0, 1] 加上所有 5+17n，筛掉超过上限的，
// 取最接近 39 的那个。段很短、上限不足 39 时，重叠会退到 22 / 5 / 1 / 0。
function nearestSeamOverlap(maximum, target = DIRECTOR_SEAM_OVERLAP) {
  const choices = [0, 1];
  for (let i = 0; i < Math.max(0, Math.floor((maximum - 5) / 17) + 1); i++) choices.push(5 + 17 * i);
  return choices
    .filter((n) => n <= maximum)
    .reduce((best, n) => (Math.abs(n - target) < Math.abs(best - target) ? n : best), 0);
}

// 每段的参考素材勾选器：候选来自上方「参考素材」区已上传的文件。
// 与服务端约定用「文件名」关联——服务端登记素材时也记 name，最后映射成 timeline_data 里的 id。
export function segmentMaterialPicker(state, saveSettings, kind, segment) {
  const isImage = kind === "image";
  const pool = isImage ? state.referenceImages : state.referenceAudios;
  const key = isImage ? "imageNames" : "audioNames";
  const field = document.createElement("div");
  field.className = "field segment-materials";
  const title = document.createElement("span");
  title.textContent = isImage ? "本段参考图片" : "本段参考音频";
  field.appendChild(title);

  if (!pool.length) {
    const empty = document.createElement("small");
    empty.textContent = isImage
      ? "先在上方「参考素材」里添加图片，再回到这里勾选本段要用的。"
      : "先在上方「参考素材」里添加音频，再回到这里勾选本段要用的。";
    field.appendChild(empty);
    return field;
  }

  const list = document.createElement("div");
  list.className = "segment-material-options";
  const chosen = Array.isArray(segment[key]) ? segment[key] : null;

  pool.forEach((file) => {
    const item = document.createElement("label");
    item.className = "segment-material-option";
    item.title = file.name;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = file.name;
    box.checked = chosen === null || chosen.includes(file.name);

    // 预览小图：图片直接读本地文件生成 object URL；音频没有画面，用音符占位。
    // object URL 记在 data 上，renderDirectorSegments 重建前统一 revoke（否则每次重建都漏一个）。
    const thumb = document.createElement("span");
    thumb.className = "segment-material-thumb";
    if (isImage) {
      const preview = document.createElement("img");
      const objectUrl = URL.createObjectURL(file);
      preview.src = objectUrl;
      preview.alt = "";
      thumb.dataset.previewUrl = objectUrl;
      thumb.appendChild(preview);
    } else {
      thumb.classList.add("is-audio");
      thumb.textContent = "♪";
    }
    box.addEventListener("change", () => {
      const boxes = Array.from(list.querySelectorAll("input"));
      const checked = boxes.filter((node) => node.checked).map((node) => node.value);
      // 三种状态要分清楚，和服务端一一对应（素材规划台本身允许一段不引用任何素材）：
      //   全勾   -> null   ：未指定，引用全部，且以后新增的素材自动包含
      //   部分勾 -> 具体名单
      //   全不勾 -> 空数组 ：显式声明"这一段不引用任何同类素材"
      segment[key] = checked.length === pool.length ? null : checked;
      saveSettings();
    });
    const text = document.createElement("span");
    text.className = "segment-material-name";
    text.textContent = file.name;
    item.append(box, thumb, text);
    list.appendChild(item);
  });

  field.appendChild(list);
  const hint = document.createElement("small");
  hint.textContent = "全选 = 引用所有素材（含以后新增的）；全不选 = 这一段不引用任何素材。";
  field.appendChild(hint);
  return field;
}

export function createDirectorTimeline({ state, elements, toast, saveSettings, updateSummary, hybrid, pick }) {
  // 分段的自增 id 序号（仅用于 DOM 上标 data-segment-id，不参与提交）
  let directorSegmentSeq = 0;

  // 分镜布局：逐段算出 startFrame / endFrame。**必须与服务端 Build-DirectorWorkflow
  // 的帧范围算法保持一致**——两边都按「相邻段重叠 39 帧（首段从 0 起）」排布，
  // 否则界面上的「共约 X 秒」会和实际成片时长对不上。
  function directorSegmentsLayout() {
    const layout = [];
    state.directorSegments.forEach((segment, index) => {
      const frames = h3SegmentFrames(segment.duration);
      if (index === 0) {
        layout.push({ frames, start: 0, end: frames });
        return;
      }
      const previous = layout[index - 1];
      const maximum = Math.min(frames, previous.frames) - 1;
      const overlap = maximum >= 0 ? nearestSeamOverlap(maximum) : 0;
      const start = previous.end - overlap;
      layout.push({ frames, start, end: start + frames });
    });
    return layout;
  }

  // 分段总数：导演台至少保留一段。列表里就是全部段——第 1 段也在其中，
  // 不再是"复用上方提示词框"的特殊段（这样才能给每一段单独选参考素材）。
  function directorSegmentCount() {
    return state.directorSegments.length;
  }

  function directorTotalSeconds() {
    // 总长取「最后一段的结束帧 ÷ 24」，而不是各段秒数直接相加 ——
    // 相邻段重叠 39 帧，直接相加会把重叠部分重复计算。
    const layout = directorSegmentsLayout();
    if (!layout.length) return 0;
    return Math.round((layout[layout.length - 1].end / 24) * 100) / 100;
  }

  // 「全局提示词 / 分段提示词」的互斥关系，语义照抄素材规划台：
  //   * 每一段提示词都留空 -> 全局提示词生效，并复用到每一段；
  //   * 只要有任何一段填了 -> 全局提示词不生效，且要求每一段都补齐。
  // 返回 "global" | "segment" | "incomplete"。
  function directorPromptMode() {
    const segments = state.directorSegments;
    if (!segments.length) return "global";
    const filled = segments.filter((item) => String(item.prompt || "").trim()).length;
    if (filled === 0) return "global";
    if (filled === segments.length) return "segment";
    return "incomplete";
  }

  // 把互斥关系实时显示在提示词框下方（文案改写自素材规划台的 globalPromptHint / globalPromptInactive）。
  function updateDirectorPromptHint() {
    const hint = elements.promptDirectorHint;
    if (!hint) return;
    if (state.mode !== "director") {
      hint.classList.add("hidden");
      return;
    }
    if (hybrid.active()) {
      hint.classList.remove("hidden", "director-hint-warn");
      hint.textContent = "在下方导演台设置总时长。可用 AI 把梗概拆成分镜，也可以手动指定镜头。";
      return;
    }
    const mode = directorPromptMode();
    hint.classList.remove("hidden");
    if (mode === "global") {
      hint.textContent = "全局提示词生效中：所有分段提示词都为空，它会复用到每一段。";
    } else if (mode === "segment") {
      hint.textContent = "各分段都已有自己的提示词，全局提示词不生效。";
    } else {
      hint.textContent = "已有分段提示词，全局提示词不生效；请补全每一段提示词，或把这些分段清空以改用全局提示词。";
    }
    hint.classList.toggle("director-hint-warn", mode === "incomplete");
  }

  function createDirectorSegment(prompt = "", duration = 5) {
    directorSegmentSeq += 1;
    return {
      id: `director-seg-${directorSegmentSeq}`,
      prompt: String(prompt || ""),
      duration: clampDuration(duration),
      // 该段引用的参考素材（按文件名记录）。null = 引用全部（之后新增的素材自动包含），
      // 数组 = 只引用列出的这些；空数组表示这一段不引用任何同类素材。
      imageNames: null,
      audioNames: null,
    };
  }

  function directorSegmentCard(segment, index) {
    const row = document.createElement("div");
    row.className = "segment-row";
    row.dataset.segmentId = segment.id;

    const head = document.createElement("div");
    head.className = "segment-row-head";
    const label = document.createElement("span");
    label.className = "segment-index";
    label.textContent = `第 ${index + 1} 段`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove-segment";
    remove.textContent = "移除";
    remove.addEventListener("click", () => {
      state.directorSegments = state.directorSegments.filter((item) => item.id !== segment.id);
      // 至少保留一段，否则提交时没有任何分段可展开。
      if (!state.directorSegments.length) state.directorSegments.push(createDirectorSegment());
      renderDirectorSegments();
      saveSettings();
    });
    head.append(label, remove);

    const body = document.createElement("div");
    body.className = "segment-row-body";

    const promptField = document.createElement("label");
    promptField.className = "field";
    const promptLabel = document.createElement("span");
    promptLabel.textContent = "本段提示词";
    const promptInput = document.createElement("textarea");
    promptInput.rows = 4;
    promptInput.maxLength = 12000;
    promptInput.placeholder = "留空则整条时间线共用上方的「全局提示词」。";
    promptInput.value = segment.prompt;
    promptInput.addEventListener("input", () => {
      segment.prompt = promptInput.value;
      updateDirectorPromptHint();
      saveSettings();
    });
    promptField.append(promptLabel, promptInput);

    const durationField = document.createElement("label");
    durationField.className = "field";
    const durationLabel = document.createElement("span");
    durationLabel.textContent = "时长（秒）";
    const durationInput = document.createElement("input");
    durationInput.type = "number";
    durationInput.min = "1";
    durationInput.max = "15";
    durationInput.step = "1";
    durationInput.inputMode = "numeric";
    durationInput.value = String(segment.duration);
    durationInput.addEventListener("input", () => {
      segment.duration = clampDuration(durationInput.value);
      updateSummary();
      saveSettings();
    });
    durationField.append(durationLabel, durationInput);

    body.append(promptField, durationField, pick("image", segment), pick("audio", segment));
    row.append(head, body);
    return row;
  }

  function renderDirectorSegments() {
    hybrid.render();
    if (!elements.segmentList) return;
    // 至少保留一段：分段列表为空时导演台没有任何可展开的内容。
    if (!state.directorSegments.length) state.directorSegments.push(createDirectorSegment());
    // 先回收上一轮为素材预览创建的 blob URL —— 分段卡会随素材增删/模式切换频繁重建，
    // 不回收的话每重建一次就漏一批（图片缩略图每张一个）。
    elements.segmentList.querySelectorAll("[data-preview-url]").forEach((node) => {
      URL.revokeObjectURL(node.dataset.previewUrl);
    });
    elements.segmentList.replaceChildren();
    state.directorSegments.forEach((segment, index) => {
      elements.segmentList.appendChild(directorSegmentCard(segment, index));
    });
    updateSummary();
  }

  function addDirectorSegment() {
    if (state.directorSegments.length >= MAX_DIRECTOR_SEGMENTS) {
      return toast(`最多 ${MAX_DIRECTOR_SEGMENTS} 段。`, "error");
    }
    state.directorSegments.push(createDirectorSegment());
    renderDirectorSegments();
    saveSettings();
    const lastCard = elements.segmentList?.lastElementChild;
    if (lastCard) lastCard.querySelector("textarea")?.focus();
  }

  elements.addSegmentButton?.addEventListener("click", addDirectorSegment);
  return { directorSegmentsLayout, directorSegmentCount, directorTotalSeconds, directorPromptMode,
      updateDirectorPromptHint, renderDirectorSegments, createDirectorSegment };
}
