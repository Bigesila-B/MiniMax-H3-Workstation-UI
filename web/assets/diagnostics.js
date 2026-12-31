export function createDiagnostics({ elements, normalizeComfyUrl, fetchJson, apiUrl, toast, saveSettings, openDependency }) {
  // 缺少可选节点时要在提示里说的项目：
  // [服务端能力字段, 服务端降级提示里出现的节点名, 简短标签, 完整说明]
  const CAPABILITY_ITEMS = [
    ["RtxUpscale", "RTXVideoSuperResolution", "RTX 放大", "RTX 视频放大（需 NVIDIA RTX Video 节点包）：不可用，开关已禁用，提交时会自动跳过"],
    ["TEspeed", "TE-SpeedMiniMaxH3", "TE-Speed 加速", "TE-SpeedMiniMaxH3：未检测到，提交时会跳过加速（生成变慢，结果正常）"],
    ["LoraManager", "Lora-Manager", "LoRA", "LoRA Manager 不可用，将尝试官方加载器。无法加载已启用项时会停止提交。"],
    ["VhsLoadVideo", "VideoHelperSuite", "视频参考素材", "VideoHelperSuite（VHS_LoadVideo）：未检测到，全能参考无法使用视频参考素材"],
    ["SaveVideo", "内置 SaveVideo", "视频保存节点", "内置 SaveVideo：未检测到，所有模式都无法保存视频，请更新 ComfyUI"],
    ["MiniMaxH3ImageToVideo", "MiniMaxH3ImageToVideo", "文生/图生/首尾帧", "MiniMaxH3ImageToVideo：未检测到，文生 / 图生 / 首尾帧模式不可用，请更新 ComfyUI"],
    ["MiniMaxH3ReferenceToVideo", "MiniMaxH3ReferenceToVideo", "全能参考", "MiniMaxH3ReferenceToVideo：未检测到，全能参考模式不可用，请更新 ComfyUI"],
    ["ResolutionSelector", "ResolutionSelector", "画面比例", "ResolutionSelector：未检测到，请更新 ComfyUI"],
    ["ComfyMathExpression", "ComfyMathExpression", "帧数换算", "ComfyMathExpression：未检测到，请更新 ComfyUI"],
    ["CreateVideo", "CreateVideo", "视频合成", "CreateVideo：未检测到，请更新 ComfyUI"],
  ];

  // TE-Speed 加速模式的显示名。值本身照读节点声明，这里只把已知的值翻成人话；
  // 节点若声明了这里没有登记的模式，直接显示原始值——绝不因为前端没登记就丢掉一个选项。
  const TESPEED_MODE_LABELS = {
    "standard": "standard（长采样加速）",
    "4-step LoRA": "4-step LoRA（4 步蒸馏）",
    "8-step LoRA": "8-step LoRA（8 步蒸馏）",
  };
  // 记录 HTML 里的原始说明文案：节点不支持 mode 时会被替换成解释性文案，恢复时要还原。
  const TESPEED_MODE_HINT_DEFAULT = elements.teModeHint ? elements.teModeHint.innerHTML : "";

  // 用节点当前声明的 mode 候选重建下拉。
  // 为什么不写死在 HTML 里：mode 是 TE-Speed 3.5 才引入的，以后还可能加新模式（比如 16 步），
  // 写死的话上游每改一次都要跟着改前端。这里完全跟随 /api/capabilities 回传的 TEspeedModes。
  // 候选为空有两种情况——节点版本太旧（没有 mode 输入）或压根没装 TE-Speed——都禁用下拉，
  // 避免用户以为切换生效了，实际却被节点静默忽略。
  function applyTespeedModes(modes) {
    const select = elements.teMode;
    if (!select) return;
    const list = Array.isArray(modes) ? modes.filter((item) => typeof item === "string" && item) : [];
    const current = select.value || "standard";
    const hint = elements.teModeHint;

    if (!list.length) {
      select.disabled = true;
      select.replaceChildren();
      const option = document.createElement("option");
      // 保留原值：服务端仍会收到它，并在节点确实不支持时给出明确提示，而不是静默丢弃用户的选择。
      option.value = current;
      option.textContent = "（当前节点版本不支持选择）";
      select.appendChild(option);
      if (hint) {
        hint.textContent = "当前没有可选的 TE-Speed 模式，使用节点默认策略。";
        hint.dataset.unsupported = "1";
      }
      return;
    }

    select.disabled = false;
    select.replaceChildren();
    list.forEach((value) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = TESPEED_MODE_LABELS[value] || value;
      select.appendChild(option);
    });
    // 存过的值在当前节点上不存在时回退到第一项（节点把最保守的选项排在第一位）。
    select.value = list.includes(current) ? current : list[0];
    if (hint && hint.dataset.unsupported === "1") {
      hint.innerHTML = TESPEED_MODE_HINT_DEFAULT;
      delete hint.dataset.unsupported;
    }
  }

  let teCapabilities = null;
  function updateTeSpeedControls() {
    const caps = teCapabilities;
    const enabled = elements.teEnabled.checked;
    const usable = enabled && caps?.TEspeed !== false;
    const status = caps?.TEspeedStatus;
    const messages = {
      missing: "未安装 TE-Speed，提交时会跳过加速。",
      unavailable: "无法读取节点定义，本次跳过加速。可重新测试连接。",
      schemaMismatch: "TE-Speed 模型接口不匹配，提交时会跳过加速。",
      incompatible: "已确认 TE-Speed 与当前 MiniMaxH3Model._forward 不兼容，后续任务会跳过加速。",
      verified: "本次服务运行期间已成功使用 TE-Speed。",
      unknown: "节点接口可用，运行兼容性待验证。若遇到已知版本错误，将跳过加速自动重试一次。",
    };
    elements.teStatus.textContent = !enabled ? "已手动关闭。采样步数和 LoRA 设置保持不变。"
      : messages[status] || (usable ? "连接后检查 TE-Speed 接口。" : messages.missing);
    elements.teReset.classList.toggle("hidden", status !== "incompatible");
    for (const input of [elements.teControl, elements.tePercent1, elements.tePercent2]) input.disabled = !usable;
    elements.teMode.disabled = !usable || Boolean(caps && !caps.TEspeedModes?.length);
    elements.teModeHint.hidden = !usable;
  }

  async function resetTeSpeed() {
    const url = normalizeComfyUrl();
    elements.teReset.disabled = true;
    try {
      await fetchJson(apiUrl("/api/tespeed/reset", url), { method: "POST" });
      await loadCapabilities(url, true);
      loadSelfCheck(url, true);
      toast("已清除当前地址的不兼容记录。下次启用加速生成时再验证。");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      elements.teReset.disabled = false;
    }
  }

  function applyCapabilities(caps) {
    if (!caps) return;
    teCapabilities = caps;
    const assembly = document.getElementById("hybridAssembly");
    if (assembly) {
      const disk = caps.HybridDiskAssembly, frames = caps.HybridFrameAssembly;
      assembly.options[0].textContent = disk === true ? "自动 · 分段合成"
        : disk === false ? (frames === false ? "自动 · 缺少合成节点" : "自动 · 按帧合成")
        : "自动 · 优先分段合成";
      assembly.options[1].textContent = frames === false ? "按帧合成 · 缺少节点" : "按帧合成 · 不使用 T8";
      assembly.options[1].disabled = frames === false;
    }
    const missing = CAPABILITY_ITEMS.filter(([key]) => key !== "TEspeed" && caps[key] === false).map(([, , , text]) => text);

    // RTX 放大依赖节点包，缺节点时直接禁用并取消勾选：避免用户以为开了但实际被跳过。
    const rtxAvailable = caps.RtxUpscale !== false;
    elements.rtxUpscale.disabled = !rtxAvailable;
    elements.rtxUpscaleScale.disabled = !rtxAvailable;
    if (!rtxAvailable && elements.rtxUpscale.checked) {
      elements.rtxUpscale.checked = false;
      saveSettings();
    }

    // TE-Speed 加速模式：候选列表与可用性完全由节点声明决定（见 applyTespeedModes）。
    applyTespeedModes(caps.TEspeedModes);
    updateTeSpeedControls();

    const note = elements.capabilityNote;
    if (!note) return;
    if (!missing.length) {
      note.replaceChildren();
      note.classList.add("hidden");
      return;
    }
    const title = document.createElement("strong");
    title.textContent = "当前 ComfyUI 环境提示";
    const list = document.createElement("ul");
    missing.forEach((text) => {
      const item = document.createElement("li");
      item.textContent = text;
      list.appendChild(item);
    });
    note.replaceChildren(title, list);
    note.classList.remove("hidden");
  }

  // 模式状态 -> 中文标签。服务端给的是 ok / degraded / unavailable 三种。
  // 措辞刻意避开「会降级」这类读起来像「不能用」的说法 —— 降级仍然照常出片。
  const SELF_CHECK_STATE_TEXT = { ok: "正常", degraded: "有降级", unavailable: "不可用" };

  // 把某模式的缺失节点拼成一段说明，用作悬停提示。
  function selfCheckMissingText(mode) {
    const describe = (entry) => `${entry.node}（${entry.impact}）`;
    const lines = [];
    if (mode.requiredMissing?.length) lines.push(`必需缺失：${mode.requiredMissing.map(describe).join("；")}`);
    if (mode.optionalMissing?.length) lines.push(`可选缺失：${mode.optionalMissing.map(describe).join("；")}`);
    return lines.join("\n");
  }

  function selfCheckPackageCard(pkg) {
    const box = document.createElement("div");
    box.className = "self-check-package";
    const name = document.createElement("strong");
    name.className = "self-check-package-name";
    name.textContent = pkg.isCore ? "ComfyUI 内置节点" : pkg.package;
    const nodes = document.createElement("p");
    nodes.className = "self-check-package-nodes";
    nodes.textContent = (pkg.nodes || []).join("、");
    const action = document.createElement("button");
    action.type = "button";
    action.className = "button secondary small-button";
    action.textContent = "查看处理建议";
    action.addEventListener("click", () => openDependency(pkg.package));
    box.append(name, nodes, action);
    return box;
  }

  function renderSelfCheck(report) {
    const summary = elements.selfCheckSummary;
    const modeList = elements.selfCheckModes;
    const packageBox = elements.selfCheckPackages;
    if (!summary || !modeList || !packageBox) return;

    if (!report) {
      summary.textContent = "自检数据暂不可用（不影响生成）。";
      modeList.replaceChildren();
      packageBox.replaceChildren();
      return;
    }

    // 「连不上 ComfyUI」与「缺节点」必须分开说 —— 都报红的话用户会以为节点装崩了。
    if (report.connected === false) {
      summary.replaceChildren();
      const bad = document.createElement("strong");
      bad.className = "is-bad";
      bad.textContent = "未连接到 ComfyUI";
      const detail = document.createElement("span");
      detail.textContent = `　${report.error || "请确认 ComfyUI 已启动，然后点「重新检测」。"}`;
      summary.append(bad, detail);
      modeList.replaceChildren();
      packageBox.replaceChildren();
      return;
    }

    const stats = report.summary || {};
    summary.replaceChildren();
    const badge = (cls, text) => {
      const el = document.createElement("span");
      el.className = cls;
      el.textContent = text;
      return el;
    };
    summary.append(document.createTextNode(`${stats.modes || 0} 个模式：`));
    summary.append(badge("is-ok", `${stats.available || 0} 正常`));
    if (stats.degraded) summary.append(document.createTextNode(" · "), badge("is-soft", `${stats.degraded} 有降级`));
    if (stats.unavailable) summary.append(document.createTextNode(" · "), badge("is-bad", `${stats.unavailable} 不可用`));

    modeList.replaceChildren();
    (report.modes || []).forEach((mode) => {
      const item = document.createElement("li");
      item.className = `self-check-mode is-${mode.status}`;
      const name = document.createElement("span");
      name.className = "self-check-mode-name";
      name.textContent = mode.label;
      const state = document.createElement("span");
      state.className = "self-check-mode-state";
      state.textContent = SELF_CHECK_STATE_TEXT[mode.status] || mode.status;
      const detail = selfCheckMissingText(mode);
      if (detail) item.title = detail;
      item.append(name, state);
      modeList.appendChild(item);
    });

    packageBox.replaceChildren();
    // 先讲清「降级 ≠ 不能用」：否则只缺一个 RTX 放大就会让五个模式全变黄，
    // 用户会以为环境装坏了。这也点明了本面板是只读诊断、不拦生成。
    if (stats.degraded || stats.unavailable) {
      const note = document.createElement("p");
      note.className = "self-check-hint";
      note.textContent = stats.unavailable
        ? "请先补齐对应模式的必需节点。"
        : "部分功能将自动降级，请查看下方说明。";
      packageBox.appendChild(note);
    }
    if (report.teWarning) {
      const warning = document.createElement("p");
      warning.className = "self-check-hint";
      warning.textContent = report.teWarning + "，已跳过加速。详情见高级参数。";
      packageBox.appendChild(warning);
    }
    const packages = report.packages || [];
    const unknown = report.unknownNodes || [];
    if (!packages.length) {
      const ok = document.createElement("p");
      ok.className = "self-check-hint";
      ok.textContent = "没有需要补装的节点包。";
      packageBox.appendChild(ok);
    } else {
      const head = document.createElement("p");
      head.className = "self-check-hint";
      head.textContent = "需要检查的节点包";
      packageBox.appendChild(head);
      packages.forEach((pkg) => packageBox.appendChild(selfCheckPackageCard(pkg)));
    }
    if (unknown.length) {
      const hint = document.createElement("p");
      hint.className = "self-check-hint";
      hint.textContent = `另有未登记来源的缺失节点：${unknown.join("、")}（请在 ComfyUI-Manager 中按节点名搜索）。`;
      packageBox.appendChild(hint);
    }
  }

  // 拉取并渲染自检结果。失败只让面板显示中性提示，绝不影响生成流程 ——
  // 与 loadCapabilities 的容错策略一致：旧版服务端没有这个接口时应当静默降级。
  let selfCheckId = 0;
  async function loadSelfCheck(comfyUrl, force = false) {
    const id = ++selfCheckId;
    if (!elements.selfCheckSummary) return null;
    try {
      const suffix = force ? "?fresh=1" : "";
      const report = await fetchJson(apiUrl("/api/self-check" + suffix, comfyUrl), {}, 30000);
      if (id === selfCheckId && comfyUrl === normalizeComfyUrl()) renderSelfCheck(report);
      return report;
    } catch {
      if (id === selfCheckId && comfyUrl === normalizeComfyUrl()) renderSelfCheck(null);
      return null;
    }
  }
  // 只复用当前地址的结果。手动刷新会取代旧请求，较晚返回的旧响应不能覆盖新状态。
  let latestProbe = null;
  let lastSuccess = null;
  function loadCapabilities(comfyUrl, force = false) {
    if (!force && latestProbe?.url === comfyUrl) return latestProbe.pending;
    if (!force && lastSuccess?.url === comfyUrl && Date.now() - lastSuccess.at < 3000) {
      return Promise.resolve(lastSuccess.caps);
    }
    const probe = { url: comfyUrl };
    latestProbe = probe;
    const path = force ? "/api/capabilities?fresh=1" : "/api/capabilities";
    probe.pending = fetchJson(apiUrl(path, comfyUrl), {}, 30000)
      .then((caps) => {
        if (latestProbe === probe && comfyUrl === normalizeComfyUrl()) {
          lastSuccess = { url: comfyUrl, caps, at: Date.now() };
          applyCapabilities(caps);
        }
        return caps;
      })
      .catch(() => null)
      .finally(() => { if (latestProbe === probe) latestProbe = null; });
    return probe.pending;
  }

  elements.teEnabled.addEventListener("change", () => { updateTeSpeedControls(); saveSettings(); });
  elements.teReset.addEventListener("click", resetTeSpeed);
  // 「重新检测」= 强制重新探测（fresh=1），供用户刚装完节点包时立刻看到变化。
  if (elements.selfCheckRefresh) {
    elements.selfCheckRefresh.addEventListener("click", async () => {
      elements.selfCheckRefresh.disabled = true;
      try {
        await loadSelfCheck(normalizeComfyUrl(), true);
      } finally {
        elements.selfCheckRefresh.disabled = false;
      }
    });
  }
  return { loadSelfCheck, loadCapabilities, updateTeSpeedControls, getCapabilities: () => teCapabilities };
}
