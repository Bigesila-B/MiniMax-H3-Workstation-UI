const statusLabels = {
  ok:"已就绪", missing:"缺失", disabled:"已禁用", unknown:"待核对", restart:"待重启",
  partial:"部分缺失", unloaded:"未加载", conflict:"不兼容", fallback:"已回退",
  alternative:"同系列", optional:"可选", active:"处理中", queued:"等待中", done:"已完成",
  pending:"待重启", failed:"未完成", cancelled:"已取消", skipped:"已跳过",
};
const actions = {install:"安装", enable:"启用", update:"更新", repair:"修复", download:"下载"};
const sources = {core:"ComfyUI 内置", bundled:"工作站随附", registry:"Comfy Registry", git:"作者 Git 仓库", model:"Hugging Face"};
const $ = id => document.getElementById(id);
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function button(label, style, onClick) {
  const b = el("button", "button small-button " + style, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}
function chip(state, label) {
  const span = el("span", "dep-status", label || statusLabels[state] || "待核对");
  span.dataset.state = state;
  return span;
}
function size(value) {
  if (!value) return "0 MB";
  if (value < 1000) return value + " B";
  const gb = value >= 1e9;
  return (value / (gb ? 1e9 : 1e6)).toFixed(gb ? 2 : 1) + (gb ? " GB" : " MB");
}
function version(v) {
  return /^[0-9a-f]{40}$/i.test(v) ? "Git " + v.slice(0,7) : v || "—";
}
function detail(parent, label, value) {
  if (!value) return;
  const pair = el("div", "dep-pair");
  pair.append(el("span","",label), typeof value === "string" ? el("span","",value) : value);
  parent.append(pair);
}
function sourceLink(row) {
  if (!/^https:\/\/(github\.com|huggingface\.co|docs\.comfy\.org)\//.test(row.source)) return sources[row.kind];
  const link = el("a", "", row.source.split("://")[1].split("/").slice(0,3).join("/"));
  link.href = row.source;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}
function isIssue(row) {
  return !["ok","optional","fallback"].includes(row.state) || !!row.issues?.length;
}

export function createDependencyCenter({ apiUrl, fetchJson, normalizeComfyUrl, currentMode, refreshWorkspace, toast }) {
  const dialog = $("dependencyDialog"), entry = $("dependenciesButton"), badge = $("depBadge");
  const main = $("depContent"), footer = $("depFooter"), scope = $("depScope"), issues = $("depIssues");
  const bar = $("depOverview"), refresh = $("depRefresh"), notice = $("depNotice");
  const tabs = [...dialog.querySelectorAll("[data-dep-tab]")];
  let url = "", report = null, pending = null, serial = 0, scanError = "";
  let mode = "all", tab = "packages", expandId = "", step = "list", busy = false;
  let currentJob = null, timer, jobUrl, lastScan = 0;
  const endpoint = (suffix = "", target = url) => apiUrl("/api/dependencies" + suffix, target);
  const post = (suffix, data, target) => fetchJson(endpoint(suffix, target), {
    method:"POST", headers:{"Content-Type":"application/json", "X-H3-Dependencies":"1"}, body:JSON.stringify(data),
  });
  const selected = modes => mode === "all" || modes?.includes(mode);
  const modeLabel = key => report?.modes.find(m => m.mode === key)?.label || key;
  function showNotice(text, bad = false) {
    notice.hidden = !text;
    notice.textContent = text || "";
    notice.classList.toggle("is-error",bad);
  }
  function dataFor(key) {
    if (key === "environment") return report.environment;
    return report[key].filter(row => selected(row.modes)).map(row => {
      // 一个包可服务多个模式。只处理此模式缺少的节点。
      if (mode !== "all" && row.byMode) {
        const nodes = row.byMode[mode] || [];
        const missing = row.missing.filter(node => nodes.includes(node));
        if (row.affected.length && !row.affected.includes(mode)) {
          return {...row, nodes, missing, state:"ok", action:"", hint:"当前模式依赖的节点均已加载。"};
        }
        return {...row,nodes,missing};
      }
      return row;
    });
  }
  function statusSummary() {
    const rows = [...dataFor("packages"), ...dataFor("models")];
    const blocking = rows.filter(r => r.blocked?.length && selected(r.blocked));
    const affected = new Set(blocking.flatMap(row => row.blocked.filter(m => mode === "all" || m === mode)));
    const unsure = rows.some(row => ["unknown","alternative"].includes(row.state) && selected(row.essential) && row.essential.length);
    const conflicts = report.environment.filter(row => row.state === "conflict").length;
    const opt = rows.filter(row => isIssue(row) && !blocking.includes(row)).length;
    const count = mode === "all" ? report.modes.length : 1;
    const warning = !!(blocking.length || unsure || conflicts);
    $("depSummary").classList.toggle("is-warn", warning);
    $("depSign").textContent = warning ? "!" : "✓";
    $("depHeadline").textContent = blocking.length ? blocking.length + " 项必需依赖待处理" :
      unsure ? "部分必需依赖尚未确认" : (mode === "all" ? count + " 种模式" : modeLabel(mode)) + "的必需依赖已就绪";
    const hints = [];
    const models = blocking.filter(row => row.kind === "model").length;
    if (blocking.length > models) hints.push((blocking.length - models) + " 项节点依赖");
    if (models) hints.push(models + " 个模型文件");
    if (affected.size && mode === "all") hints.push("影响 " + affected.size + " 种模式");
    if (opt) hints.push(opt + " 项其他依赖待核对");
    if (conflicts) hints.push(conflicts + " 项版本冲突");
    if (!report.manager.available) hints.push("未检测到 Manager");
    if (!report.writable) hints.push("远程连接仅支持检测");
    if (!hints.length) hints.push("节点与默认模型已识别", "未执行生成测试");
    $("depSubline").textContent = hints.join(" · ");
  }
  function rowDetails(row) {
    const body = el("div","dep-details");
    if (row.hint) body.append(el("p","dep-advice",row.hint));
    detail(body,"适用模式",row.modes?.map(modeLabel).join("、"));
    detail(body,"缺少节点",row.missing?.join("、"));
    if (row.nodes) {
      const loaded = row.nodes.filter(node => !row.missing.includes(node));
      detail(body,"已检测节点",loaded.join("、"));
    }
    detail(body,"Python 检查",row.issues?.join(" · "));
    if (row.version && row.version.length > 17) detail(body,"Git 提交",row.version);
    if (row.target && row.kind === "registry" && row.action) detail(body,"目标版本",row.target);
    if (row.found) detail(body,"已识别文件",row.found);
    if (row.path) detail(body,"默认位置","models/" + row.path);
    if (row.sha256) detail(body,"SHA-256",row.sha256);
    if (row.kind) detail(body,sources[row.kind],sourceLink(row));
    if (row.label === "ComfyUI Manager" && row.state !== "ok") {
      const guide = el("a","","查看 Manager 安装指引");
      guide.href = "https://docs.comfy.org/zh/manager/install";
      guide.target = "_blank";
      guide.rel = "noopener noreferrer";
      detail(body,"官方文档",guide);
    }
    return body;
  }
  function renderRow(row, index) {
    const isModel = row.kind === "model", env = tab === "environment";
    const box = el("article","dep-row");
    const line = el("div","dep-row-line");
    const summary = el("button","dep-row-main");
    summary.type = "button";
    const name = el("span","dep-name");
    name.append(el("strong","",row.label));
    const required = row.missing?.length ? row.blocked : row.essential;
    if (!env) name.append(el("span","dep-kind",required.length && selected(required) ? "必需" : "可选"));
    const text = el("span","dep-row-text");
    const desc = isModel ? row.found || row.path.split("/").pop() : (isIssue(row) && row.hint) || row.description || row.hint;
    text.append(name, el("span","dep-desc",desc));
    const meta = el("span","dep-version",isModel ? size(row.size) : version(row.projectVersion || row.version));
    meta.title = isModel ? "默认文件大小" : row.version || "";
    const state = row.state === "ok" && row.issues?.length ? "unknown" : row.state;
    const label = state === "ok" ? (isModel ? "已识别" : env ? "已检测" : "已就绪") : "";
    const stateChip = chip(state,label);
    const caret = el("span","dep-caret");
    caret.setAttribute("aria-hidden","true");
    summary.append(caret,text,meta,stateChip);
    const body = rowDetails(row);
    body.id = "depDetail" + index;
    summary.setAttribute("aria-controls",body.id);
    function expand(value) {
      body.hidden = !value;
      summary.setAttribute("aria-expanded",String(value));
      box.classList.toggle("is-open",value);
    }
    expand(!!expandId && expandId === row.id);
    if (row.id) box.dataset.depId = row.id;
    summary.addEventListener("click", () => expand(body.hidden));
    line.append(summary);
    if (row.action) {
      const action = button(actions[row.action], "secondary dep-action", () => confirm([row]));
      action.setAttribute("aria-label",actions[row.action] + row.label);
      line.append(action);
    }
    box.append(line,body);
    return box;
  }
  function empty(title, text) {
    const box = el("div","dep-empty");
    box.append(el("strong","",title),el("p","",text));
    return box;
  }
  function renderList() {
    step = "list";
    dialog.dataset.step = step;
    bar.hidden = !report || !!pending;
    refresh.hidden = false;
    refresh.disabled = !!pending;
    refresh.classList.toggle("is-busy", !!pending);
    main.replaceChildren();
    main.scrollTop = 0;
    footer.replaceChildren();
    showNotice("");
    if (!report || pending) {
      $("depRuntime").textContent = pending ? "正在读取 ComfyUI 环境" : "尚未连接";
      const box = pending ? empty("正在核对依赖","读取节点、模型和 Python 版本，请稍候。")
        : empty("暂时无法检测",scanError || "请确认 ComfyUI 已启动，再重新检测。");
      if (pending) box.prepend(el("span","dep-spinner"));
      main.append(box);
      footer.append(el("span","dep-footnote","检测不会下载文件或提交生成任务。"),button("关闭","secondary",() => dialog.close()));
      return;
    }
    $("depRuntime").textContent = [report.layout || (report.writable ? "本机" : "只读"),"ComfyUI " + (report.environment[0]?.version || ""),report.manager.version && "Manager " + report.manager.version].filter(Boolean).join(" · ");
    scope.replaceChildren(new Option("全部生成模式","all"),...report.modes.map(m => new Option(m.label,m.mode)));
    if (!report.modes.some(m => m.mode === mode)) mode="all";
    scope.value = mode;
    statusSummary();
    for (const b of tabs) {
      const key = b.dataset.depTab;
      b.setAttribute("aria-pressed", String(tab === key));
      const data = dataFor(key);
      b.querySelector("span").textContent = (issues.checked ? data.filter(isIssue) : data).length;
      b.classList.toggle("has-issues", data.some(isIssue));
    }
    const rows = dataFor(tab).filter(r => !issues.checked || isIssue(r));
    const rank = row => row.blocked?.length && selected(row.blocked) ? 0 : isIssue(row) ? 1 : 2;
    if (tab !== "environment") rows.sort((a,b) => rank(a)-rank(b));
    if (!rows.length) main.append(empty("这一栏没有发现异常","取消勾选「只看异常」可查看全部检测结果。"));
    else main.append(...rows.map(renderRow));
    if (expandId) {
      const target = [...main.children].find(row => row.dataset.depId === expandId);
      if (target) main.scrollTop = Math.max(0,target.offsetTop - main.offsetTop - 10);
      expandId = "";
    }
    const available = dataFor("packages").filter(p => p.action);
    const required = available.filter(p => p.blocked.length && selected(p.blocked));
    let message;
    if (!report.writable) message = "只读模式。请在本机用 127.0.0.1 打开工作站和 ComfyUI。";
    else if (tab === "models") message = "默认文件按名称检测。模型需单独确认下载，保存前会核对 SHA-256。";
    else if (tab === "environment") message = "只核对版本信息，不会改动 Python、PyTorch 或 CUDA。";
    else if (available.length) message = "可处理 " + available.length + " 项节点依赖。模型需单独下载。";
    else if (rows.some(isIssue)) message = "请展开异常项目，查看处理建议。";
    else message = "当前无需补装节点。";
    const note = el("span","dep-footnote",message);
    if (tab === "packages" && !available.length && dataFor("models").some(isIssue)) {
      const link = el("button","dep-jump","查看待核对的模型");
      link.type = "button";
      link.addEventListener("click", () => {
        tab="models";
        issues.checked=true;
        renderList();
        tabs[1].focus();
      });
      note.append(document.createTextNode(" "),link);
    }
    footer.append(note);
    if (tab === "packages") {
      const primary = button("一键补齐全部依赖","primary",() => confirm(available,"all"));
      const basic = button("仅安装必需依赖","secondary",() => confirm(required,"required"));
      basic.disabled = !required.length;
      primary.disabled = !available.length;
      footer.append(basic,primary);
    } else footer.append(button("完成","secondary",() => dialog.close()));
  }

  function confirm(rows, batch) {
    if (!rows.length || !report?.token || busy || url !== normalizeComfyUrl()) return;
    const model = rows[0].kind === "model";
    step = "confirm";
    dialog.dataset.step = step;
    bar.hidden = refresh.hidden = true;
    showNotice("");
    const heading = el("div","dep-step");
    heading.append(el("h3","",model ? "确认下载模型" : "确认处理 " + rows.length + " 项依赖"),
      el("p","", model ? "确认文件来源、大小和目标目录。下载完成后将校验文件，不会覆盖已有文件。"
        : "只处理下列项目。第三方节点可以运行安装脚本，Manager 可能同时安装或调整 Python 依赖。"));
    main.replaceChildren(heading);
    main.scrollTop = 0;
    if (batch) {
      const manual = dataFor("packages").filter(row => isIssue(row) && !row.action &&
        (batch === "all" || (row.blocked.length && selected(row.blocked))));
      const remaining = dataFor("models").filter(row => row.state === "missing");
      const skips = [];
      if (manual.length) skips.push("需手动核对 " + manual.map(row => row.label).join("、"));
      if (remaining.length) skips.push(remaining.length + " 个模型文件需单独下载");
      if (skips.length) main.append(el("div","dep-skips","本次跳过 · " + skips.join("。") + "。"));
    }
    for (const row of rows) {
      const block = el("div","dep-confirm-item");
      const title = el("strong","",actions[row.action] + " · " + row.label);
      block.append(title);
      if (model) {
        detail(block,"下载大小",size(row.size));
        detail(block,"保存到","models/" + row.path);
        detail(block,"SHA-256",row.sha256);
      } else {
        detail(block,"目标版本",row.kind === "git" ? "作者仓库当前版本，未固定提交" : row.target);
        if (row.kind === "bundled") detail(block,"保存到","custom_nodes/h3_director_memory.py");
      }
      detail(block,sources[row.kind],sourceLink(row));
      main.append(block);
    }
    const restart = el("input");
    restart.type = "checkbox";
    restart.id = "depRestart";
    if (!model && report.manager.queue) {
      const option = el("label","dep-restart");
      option.append(restart,document.createTextNode("处理后等队列空闲，自动重启 ComfyUI 并复检"));
      main.append(option);
    }
    const cancel = button("返回","secondary",renderList);
    const proceed = button(model ? "确认下载 " + size(rows[0].size) : "确认执行","primary",async () => {
      if (busy) return;
      if (url !== normalizeComfyUrl()) { showNotice("连接已改变，请返回重新检测。",true); return; }
      busy = cancel.disabled = proceed.disabled = restart.disabled = true;
      proceed.textContent = "正在提交…";
      try {
        jobUrl = url;
        const job = await post("/apply",{token:report.token,ids:rows.map(r => r.id),restart:restart.checked},jobUrl);
        report = null;
        showNotice("");
        updateJob(job);
      } catch (error) {
        showNotice(error.message || "无法提交操作，请重新检测。",true);
        const retry = button("重新检测","primary",() => scan(true));
        proceed.replaceWith(retry);
        cancel.disabled = false;
      } finally { busy = false; }
    });
    const note = el("span","dep-footnote",model ? "模型文件不参与批量安装。" : "处理后需手动重启 ComfyUI。");
    restart.addEventListener("change", () => {
      note.textContent = restart.checked ? "将在队列空闲时重启一次。" : "处理后需手动重启 ComfyUI。";
    });
    footer.replaceChildren(note,cancel,proceed);
    cancel.focus();
  }
  function renderJob() {
    step = "job";
    dialog.dataset.step = step;
    bar.hidden = refresh.hidden = true;
    const job = currentJob;
    const offset = main.scrollTop;
    const heading = el("div","dep-step");
    heading.append(el("h3","",job.running ? "正在处理依赖" : "处理结果"),el("p","",job.message));
    const children = [heading];
    for (const item of job.items) {
      const block = el("div","dep-confirm-item");
      const line = el("div","dep-progress-title");
      line.append(el("strong","",item.label),chip(item.state));
      block.append(line);
      if (item.total) {
        const progress = el("progress");
        progress.max = item.total;
        progress.value = item.bytes;
        progress.setAttribute("aria-label",item.label);
        block.append(progress,el("p","",size(item.bytes) + " / " + size(item.total)));
      }
      if (item.detail) block.append(el("p","",item.detail));
      children.push(block);
    }
    main.replaceChildren(...children);
    main.scrollTop = offset;
    if (job.running && $("depStop")) {
      if (["restarting","verifying"].includes(job.stage)) $("depStop").disabled=true;
      return;
    }
    if (job.running) {
      const stop = button("停止后续操作","secondary",async () => {
        stop.disabled = true;
        try {
          await post("/cancel",{jobId:job.jobId},jobUrl);
          stop.textContent = "正在停止…";
        } catch (error) { showNotice(error.message,true); stop.disabled=false; }
      });
      stop.id = "depStop";
      stop.disabled = job.stage === "restarting" || job.stage === "verifying";
      footer.replaceChildren(el("span","dep-footnote","关闭窗口后继续处理。停止不会中断正在安装的节点。"),stop,button("后台运行","primary",() => dialog.close()));
    } else {
      footer.replaceChildren(el("span","dep-footnote",job.needsRestart ? "重启后请重新检测。" : ""),
        button("关闭","secondary",() => dialog.close()),button("查看检测结果","primary",() => {
          currentJob=null;
          if (report && url === jobUrl) renderList(); else scan(true);
        }));
    }
  }
  function updateBadge() {
    const missing = report ? [...report.packages,...report.models].filter(p => p.blocked.length).length : 0;
    const running = currentJob?.running && jobUrl === normalizeComfyUrl();
    badge.hidden = !missing && !running;
    badge.textContent = running ? "…" : String(missing);
    entry.title = running ? "正在处理环境依赖" : missing ? missing + " 项必需依赖待处理" : "环境依赖管理中心";
  }
  function updateJob(job) {
    clearTimeout(timer);
    currentJob=job;
    updateBadge();
    if (dialog.open && jobUrl === normalizeComfyUrl()) renderJob();
    if (job.running) { timer=setTimeout(poll,1100); return; }
    if (jobUrl !== normalizeComfyUrl()) return;
    if (!dialog.open) toast(job.message,job.stage === "done" ? "success" : "info");
    if (!job.needsRestart && job.items.some(i => i.state === "done")) {
      refreshWorkspace(jobUrl,true).catch(() => {});
    }
    scan(true,true);
  }
  async function poll() {
    try {
      const result = await fetchJson(endpoint("/job",jobUrl),{},10000);
      if (result.jobId !== currentJob?.jobId) {
        currentJob=null;
        updateBadge();
        return scan(true);
      }
      if (step === "job") showNotice("");
      updateJob(result);
    } catch {
      if (dialog.open) showNotice("暂时无法读取进度，正在重连。请勿重复安装。",true);
      timer=setTimeout(poll,3500);
    }
  }
  function scan(force = false, quiet = false) {
    const target = normalizeComfyUrl();
    if (pending && url === target && !force) {
      if (dialog.open && !quiet) renderList();
      return pending;
    }
    const id = ++serial;
    url = target;
    report=null;
    scanError="";
    pending = (async () => {
      try {
        const data = await fetchJson(endpoint(force ? "?fresh=1" : "",target),{},45000);
        if (serial !== id || target !== normalizeComfyUrl()) return;
        if (!data.connected) throw new Error(data.error);
        if (!data.manager || !["packages","models","modes","environment"].every(key => Array.isArray(data[key]))) {
          throw new Error("依赖检测结果不完整，请重新检测。");
        }
        report = data;
        lastScan = Date.now();
      } catch (error) {
        if (serial === id) scanError = error.status === 404 ? "请重新启动 H3 工作站以加载新版依赖管理功能。" :
          error.name === "AbortError" ? "检测超时，请检查 ComfyUI 是否仍在启动。" : error.message;
      } finally {
        if (serial === id) {
          pending=null;
          updateBadge();
          if (dialog.open && step === "list") renderList();
        }
      }
    })();
    if (dialog.open && !quiet) renderList();
    return pending;
  }
  function connected(target, force = false) {
    if (target !== normalizeComfyUrl() || currentJob?.running || busy || (dialog.open && step === "confirm")) return;
    if (url !== target || force || (!pending && !report)) {
      scan(force,true);
      fetchJson(endpoint("/job",target)).then(job => {
        if (job.running && !currentJob?.running && target === normalizeComfyUrl()) {
          jobUrl=target;
          updateJob(job);
        }
      }).catch(() => {});
    }
  }
  function open(selectedMode = "all", packageId = "") {
    if (!dialog.open) dialog.showModal();
    entry.setAttribute("aria-expanded","true");
    mode=selectedMode; expandId=packageId; tab="packages"; issues.checked=false;
    if (currentJob && jobUrl === normalizeComfyUrl()) { renderJob(); return; }
    if (url !== normalizeComfyUrl() || !report || Date.now() - lastScan > 60000) scan();
    else renderList();
  }
  entry.addEventListener("click", () => open());
  document.querySelectorAll("[data-dep-current]").forEach(b => b.addEventListener("click",() => open(currentMode())));
  $("depClose").addEventListener("click",() => dialog.close());
  dialog.addEventListener("close",() => {
    entry.setAttribute("aria-expanded","false");
    if (currentJob && !currentJob.running) currentJob=null;
    step="list";
    showNotice("");
  });
  function cancelStep(e) {
    if (busy) e.preventDefault();
    else if (step === "confirm") { e.preventDefault(); renderList(); refresh.focus(); }
  }
  // 浏览器可能将连续的原生 cancel 事件标记为不可取消，先处理键盘返回。
  dialog.addEventListener("keydown",e => {
    if (e.key === "Escape" && !e.isComposing) cancelStep(e);
  });
  dialog.addEventListener("cancel",cancelStep);
  refresh.addEventListener("click",() => {
    scan(true);
    refreshWorkspace(url,false).catch(() => {});
  });
  scope.addEventListener("change",() => { mode=scope.value; renderList(); });
  issues.addEventListener("change",renderList);
  tabs.forEach(b => b.addEventListener("click",() => { tab=b.dataset.depTab; renderList(); }));
  $("comfyUrl").addEventListener("input",() => {
    ++serial; report=null; pending=null; url=""; updateBadge();
  });
  return { open, connected };
}
