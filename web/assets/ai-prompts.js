import { createAiSettingsModal } from "./ai-settings-modal.js?v=20261231-3";

export function initAiPrompts({ state, elements, settingsKey, hybrid, appendOption, fetchJson, toast, syncPromptDraft, saveSettings, onConfig }) {
  let promptUndoSnapshot = null;
  let aiConfigRequest = 0;
  let aiConfigRefreshTimer;
  function refreshAiPromptConfig() {
    clearTimeout(aiConfigRefreshTimer);
    aiConfigRefreshTimer = setTimeout(() => loadAiPromptConfig({ quiet: true }), 120);
  }
  async function loadAiPromptConfig({ quiet = false } = {}) {
    const requestId = ++aiConfigRequest;
    try {
      const config = await fetchJson("/api/ai-config", {}, 15000);
      if (requestId !== aiConfigRequest) return;
      onConfig?.(config.assistant);
      const stored = JSON.parse(localStorage.getItem(settingsKey) || "{}");
      const preferredModel = elements.aiModelSelect.value || stored.aiModel || config.defaultModel;
      const preferredTemplate = elements.aiTemplateSelect.value || stored.aiTemplate || config.defaultTemplate;
      elements.aiModelSelect.replaceChildren();
      elements.aiTemplateSelect.replaceChildren();
      config.models.forEach((item) => appendOption(elements.aiModelSelect, item.id, item.id));
      config.templates.forEach((item) => appendOption(elements.aiTemplateSelect, item.id, item.name));
      elements.aiModelSelect.value = config.models.some((item) => item.id === preferredModel) ? preferredModel : config.defaultModel || config.models[0]?.id || "";
      elements.aiTemplateSelect.value = config.templates.some((item) => item.id === preferredTemplate) ? preferredTemplate : config.defaultTemplate || config.templates[0]?.id || "";
      // 选项已就绪，之后 saveSettings 直接读下拉即可，不再需要暂存值兜底。
      state.pendingAiSelection = { model: "", template: "" };
      elements.generateAiPromptButton.disabled = !config.models.length || !config.templates.length;
      hybrid.modelLoaded();
      saveSettings();
    } catch (error) {
      if (requestId !== aiConfigRequest || quiet) return;
      onConfig?.(null);
      elements.aiModelSelect.replaceChildren();
      elements.aiTemplateSelect.replaceChildren();
      appendOption(elements.aiModelSelect, "", "配置读取失败");
      appendOption(elements.aiTemplateSelect, "", "配置读取失败");
      elements.generateAiPromptButton.disabled = true;
      toast(`AI 配置读取失败：${error.message}`, "error");
    }
  }

  async function fileToAiDataUrl(file, maxSide = 1536) {
    const originalUrl = URL.createObjectURL(file);
    try {
      const image = await new Promise((resolve, reject) => {
        const node = new Image();
        node.onload = () => resolve(node);
        node.onerror = () => reject(new Error(`无法解析图片：${file.name}`));
        node.src = originalUrl;
      });
      const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d", { alpha: false });
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(image, 0, 0, width, height);
      return canvas.toDataURL("image/jpeg", 0.84);
    } finally {
      URL.revokeObjectURL(originalUrl);
    }
  }

  async function generateAiPrompt() {
    const question = elements.promptInput.value.trim();
    if (!question) return toast("请先在提示词框输入一个简短创意或要求。", "error");
    if (!elements.aiModelSelect.value || !elements.aiTemplateSelect.value) return toast("AI 模型或模板配置不可用。", "error");
    // 撤回快照取发送前的内容，只在生成成功覆盖后生效；请求失败不会丢失当前输入。
    const preSendText = elements.promptInput.value;
    elements.generateAiPromptButton.disabled = true;
    elements.generateAiPromptButton.textContent = "AI 正在生成…";
    try {
      const images = [];
      if (elements.aiReadImages.checked && state.mode !== "seamless") {
        if (state.firstFrame) images.push(await fileToAiDataUrl(state.firstFrame));
        if (state.lastFrame) images.push(await fileToAiDataUrl(state.lastFrame));
        if (state.mode === "ref2va") {
          for (const file of state.referenceImages) {
            images.push(await fileToAiDataUrl(file));
          }
        }
      }
      const result = await fetchJson("/api/ai-prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          modelId: elements.aiModelSelect.value,
          templateId: elements.aiTemplateSelect.value,
          question,
          images,
        }),
      }, 180000);
      elements.promptInput.value = result.prompt || "";
      syncPromptDraft();
      promptUndoSnapshot = preSendText;
      elements.promptUndoButton.classList.remove("hidden");
      const imageSourceLabel = state.mode === "ref2va" && state.referenceImages.length
        ? `，其中全能参考图片 ${state.referenceImages.length} 张`
        : "";
      toast(images.length ? `AI 已结合 ${images.length} 张图片${imageSourceLabel}生成提示词。` : "AI 提示词已生成并填入文本框。", "success");
      saveSettings();
    } catch (error) {
      toast(`AI 提示词生成失败：${error.message}`, "error");
    } finally {
      elements.generateAiPromptButton.disabled = false;
      elements.generateAiPromptButton.textContent = "AI 生成提示词";
    }
  }

  function undoAiPrompt() {
    if (promptUndoSnapshot == null) return;
    elements.promptInput.value = promptUndoSnapshot;
    promptUndoSnapshot = null;
    elements.promptUndoButton.classList.add("hidden");
    syncPromptDraft();
    toast("已撤回到 AI 生成前的提示词内容。", "success");
  }

  elements.promptUndoButton.addEventListener("click", (event) => {
    // 按钮在 label 内部，阻止默认行为避免触发提示词框聚焦。
    event.preventDefault();
    event.stopPropagation();
    undoAiPrompt();
  });
  elements.generateAiPromptButton.addEventListener("click", generateAiPrompt);
  elements.aiModelSelect.addEventListener("change", saveSettings);
  elements.aiTemplateSelect.addEventListener("change", saveSettings);
  createAiSettingsModal({ getSelection: () => ({ model: elements.aiModelSelect.value, template: elements.aiTemplateSelect.value }), onSave: refreshAiPromptConfig, toast });
  window.addEventListener("storage", (event) => { if (event.key === "h3ui-ai-config-changed") refreshAiPromptConfig(); });
  window.addEventListener("focus", refreshAiPromptConfig);
  try { const channel = new BroadcastChannel("h3ui-ai-config"); channel.addEventListener("message", (event) => { if (event.data?.type === "saved") refreshAiPromptConfig(); }); } catch {}
  elements.aiReadImages.addEventListener("change", saveSettings);
  loadAiPromptConfig();
  return { fileToAiDataUrl, refreshAiPromptConfig };
}
