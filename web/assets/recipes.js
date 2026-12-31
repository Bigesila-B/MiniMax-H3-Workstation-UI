// Parameter-only snapshots stay in this browser. File objects and ComfyUI input paths never go into a preset.
export function h3Recipe(config, totalSeconds = null) {
  const { firstFrame, lastFrame, sourceId, workflowFile, directorGlobalPrompt, ...recipe } = config;
  if (config.seamless) {
    const { start, end, ...options } = config.seamless;
    recipe.seamless = options;
  }
  return { ...recipe, totalSeconds };
}

const STORE = "minimax-h3-presets-v1";

export function initPresets({snapshot, restore, toast}) {
  const $ = (id) => document.getElementById(id);
  const menu = $("h3Preset");
  let saved = [];
  try {
    const list = JSON.parse(localStorage.getItem(STORE));
    if (Array.isArray(list)) saved = list.filter((row) => row?.name && row.recipe);
  } catch {}
  function menuState() {
    const selected = Boolean(saved[menu.value]);
    $("applyPreset").disabled = !selected;
    $("deletePreset").disabled = !selected;
  }
  function render(selected = "") {
    menu.disabled = saved.length === 0;
    menu.replaceChildren(new Option(saved.length ? "选择参数预设" : "暂无已保存预设", ""));
    saved.forEach(({name}, i) => menu.add(new Option(name, String(i))));
    menu.value = selected;
    menuState();
  }
  function commit(list, selected) {
    try {
      localStorage.setItem(STORE, JSON.stringify(list));
      saved = list;
      render(selected);
      return true;
    } catch {
      toast("浏览器存储空间不足，预设未修改。", "error");
      return false;
    }
  }
  menu.addEventListener("change", menuState);
  $("savePreset").addEventListener("click", () => {
    if (!$("seed").reportValidity()) return toast("请先检查随机种子。", "error");
    const recipe = snapshot();
    if (![recipe.unet, recipe.clip, recipe.videoVae, recipe.audioVae].every(Boolean)) return toast("请先扫描并选择模型。", "error");
    if (!Number.isInteger(recipe.steps) || recipe.steps < 1 || recipe.steps > 50) return toast("请检查采样步数。", "error");
    if (!$("seed").value.trim() || Number($("seed").value) < 0) recipe.seed = -1;
    delete recipe.prompt;
    // A named preset stores the shot lengths only, never a storyboard or file selection.
    recipe.directorSegments = recipe.directorSegments.map(({duration}) => ({duration}));
    if (recipe.directorHybrid) {
      const {context, ...options} = recipe.directorHybrid;
      recipe.directorHybrid = options;
    }
    const name = window.prompt("给这组参数命名（不保存提示词、素材和分镜内容）")?.trim();
    if (!name) return;
    if (name.length > 40) return toast("名称最多 40 个字符。", "error");
    const i = saved.findIndex((row) => row.name === name);
    if (i !== -1 && !window.confirm(`替换同名预设「${name}」？`)) return;
    const list = [...saved];
    const index = i === -1 ? list.length : i;
    list[index] = {name, recipe};
    if (commit(list, String(index))) toast("已保存到当前浏览器。", "success");
  });
  $("applyPreset").addEventListener("click", () => {
    const row = saved[menu.value];
    if (row) restore(row.recipe, true);
  });
  $("deletePreset").addEventListener("click", () => {
    const row = saved[menu.value];
    if (row && window.confirm(`删除预设「${row.name}」？`)) commit(saved.filter((item) => item !== row));
  });
  render();
}

export function addImageDestination(actions, task, output, viewUrl, onImage, toast) {
  const menu = document.createElement("select");
  menu.setAttribute("aria-label", "使用这张图片");
  for (const [key, label] of [
    ["", "使用图片…"], ["i2v", "H3 图生视频"], ["first", "H3 设为首帧"],
    ["last", "H3 设为尾帧"], ["ref2va", "H3 全能参考"], ["edit", "Qwen 继续编辑"],
  ]) menu.add(new Option(label, key));
  menu.addEventListener("change", async () => {
    const target = menu.value;
    if (!target || menu.disabled) return;
    menu.disabled = true;
    try {
      const response = await fetch(viewUrl(task, output), {signal: AbortSignal.timeout(60000)});
      if (!response.ok) throw new Error("图片已移动或无法读取，请检查 ComfyUI 输出目录。");
      const blob = await response.blob();
      if (blob.size > 30 * 1024 * 1024) throw new Error("图片超过 30 MB，请缩小后再使用。");
      const type = {png:"image/png", jpg:"image/jpeg", jpeg:"image/jpeg", webp:"image/webp"}[output.filename.split(".").pop().toLowerCase()];
      const file = new File([blob], output.filename, {type});
      const img = await createImageBitmap(file);
      img.close();
      await onImage(target, file);
    } catch (error) {
      toast("未能使用图片。" + error.message, "error");
    } finally {
      menu.value = "";
      menu.disabled = false;
    }
  });
  actions.append(menu);
}
