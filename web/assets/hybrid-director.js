// 时间轴使用成片秒数。与 Get-HybridLayout 独立计算，预检时交叉核对。
const $ = (id) => document.getElementById(id);
const modes = { start: "开场", auto: "AI 自动判断", continue: "无缝续接", cut: "独立切镜" };
const valid = (x) => ["auto", "cut", "continue"].includes(x);
const clamp = (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) || min)));
const pad = n => String(n).padStart(2, "0");
const fileVersion = "H3-Director-1";
const time = n => pad(Math.floor(n / 60)) + ":" + pad(n % 60);
function summarizeShot(text) {
  const summary = text.match(/^\s*(?:summary|故事梗概|画面概述)\s*[:：]\s*(?:\[[^\]\n]+\]\s*)?([^\n]+)/im);
  return (summary?.[1] || text).trim().slice(0,160);
}
const make = (tag, cls, content) => {
  const node = document.createElement(tag);
  node.className = cls;
  if (content != null) node.textContent = content;
  return node;
};

export function hybridDurations(seconds, count) {
  const total = clamp(seconds, 1, 120);
  const n = clamp(count || Math.ceil(total / 9), Math.ceil(total / 12), Math.min(12, total));
  const edge = i => Math.round(total * i / n);
  return Array.from({length:n}, (_,i) => edge(i+1) - edge(i));
}

// 只导入本地分镜，不允许文件更改服务地址、执行节点、选择模型或触发生成。
export function parseStoryboard(file) {
  const data=JSON.parse(file.replace(/^\uFEFF/,""));
  const c=data?.config;
  const rows=c?.directorSegments;
  const o=c?.directorHybrid;
  const text=(value, n)=>typeof value==="string" && value.length<=n;
  const names=list=>list==null || (Array.isArray(list) && list.length<=12 && list.every(x=>text(x,255) && x && !/[\\/\x00]/.test(x)));
  if (data.format!==fileVersion || !Array.isArray(rows) || !rows.length || rows.length>12 ||
      !text(c.prompt,12000) || !text(o?.context,4000) || !valid(o.strategy) || ![22,39,56].includes(o.overlap) ||
      !Number.isInteger(o.totalSeconds) || o.totalSeconds<1 || o.totalSeconds>120 || typeof o.noMusic!=="boolean" ||
      rows.some((s,i)=>!s || !Number.isInteger(s.duration) || s.duration<1 || s.duration>12 || !text(s.prompt,12000) ||
        !names(s.imageNames) || !names(s.audioNames) || (i && !valid(s.transition))) ||
      rows.reduce((sum,row)=>sum+row.duration,0)!==o.totalSeconds) {
    throw new Error("分镜格式或时长不正确，请选择由导演台保存的 JSON 文件。");
  }
  return {story:c.prompt,board:{enabled:true,count:rows.length,options:o,shots:rows.map(s=>({
    duration:s.duration,transition:s.transition,title:text(s.title,60) ? s.title : "",prompt:s.prompt,imageNames:s.imageNames,audioNames:s.audioNames,
  }))}};
}

export function hybridLayout(config) {
  const {directorHybrid:o, directorSegments:rows} = config;
  let start = 0;
  return rows.map((row, i) => {
    const frames = row.duration * 24;
    const transition = !i ? "start" : row.transition || o.strategy;
    const overlap = transition === "continue" ?
      [56,39,22].find(n => n <= o.overlap && n < rows[i-1].duration * 24) : 0;
    const sampleFrames = 5 + 17 * Math.ceil((frames + overlap - 5) / 17);
    const result = {index:i+1, start, transition, frames, overlap, sampleFrames, padding:sampleFrames-frames-overlap};
    start += frames;
    return result;
  });
}

export function checkHybridPlan(config, plan) {
  const expected = hybridLayout(config);
  const actual = plan.director;
  if (!actual || actual.fps !== 24 || plan.frames !== config.directorHybrid.totalSeconds * 24 ||
      actual.frames !== plan.frames || actual.shots?.length !== expected.length ||
      actual.reused !== config.directorSegments.filter(s => s.sourcePromptId).length ||
      expected.some((s,i) => Object.keys(s).some(k => s[k] !== actual.shots[i]?.[k]))) {
    throw new Error("预检返回的分镜时间或衔接方式不一致，未提交生成。");
  }
}

export function createHybridDirector({elements, state, toast, fetchJson, changeMode, refresh, save, pick, submit}) {
  let enabled = true, busy = false, count = 0, shots = [], revision = 0;
  const active = () => enabled && state.mode === "director";
  const total = () => clamp($("hybridTotal").value, 1, 120);
  const options = () => ({
    totalSeconds:total(), strategy:$("hybridStrategy").value, overlap:Number($("hybridOverlap").value),
    noMusic:$("hybridNoMusic").checked, context:$("hybridContext").value.trim(), assembly:$("hybridAssembly").value,
  });
  function resolved(s,i) {
    if (i === 0) return "start";
    const choice = s.transition || $("hybridStrategy").value;
    return choice === "auto" && s.planned ? s.planned : choice;
  }
  // 编辑时的 null 表示跟随素材池。保存和导出时记住当时的实际文件名及顺序，
  // 以免刷新后文件选择器清空，原本带角色参考的分镜变成纯文字生成。
  const refs = () => [["imageNames",state.referenceImages],["audioNames",state.referenceAudios]];
  const namesFor = s => Object.fromEntries(refs().map(([key,pool])=>[
    key, s[key]?.slice() ?? (pool.length ? pool.map(f=>f.name) : null),
  ]));
  const absent = (s,key,pool) => (s[key] || []).filter(name=>!pool.some(f=>f.name===name));
  function showMissing() {
    const missing = [...new Set(shots.flatMap(s=>refs().flatMap(([key,pool])=>absent(s,key,pool))))];
    $("hybridMissing").classList.toggle("hidden",!missing.length);
    $("hybridMissingText").textContent = missing.length ?
      "请在上方补回 "+missing.length+" 个分镜素材，或移除缺失引用后重新选材。缺少 "+missing.join("、") : "";
  }
  const segments = () => shots.map((s,i) => ({
    duration:s.duration, transition:resolved(s,i), title:s.title.trim(), prompt:s.prompt.trim(),
    ...namesFor(s),
  }));
  const needsPlan = () => shots.some((s,i) =>
    resolved(s,i) === "auto" || (!s.prompt.trim() && (s.transition || $("hybridStrategy").value) === "auto"));
  function notify(text="", bad=false) {
    $("hybridStatus").textContent = text;
    $("hybridStatus").classList.toggle("is-error", bad);
  }
  function invalidate(replan=false) {
    revision++;
    notify();
    if (replan) {
      for (const s of shots) {
        s.planned = "";
        if (s.written) { s.prompt = ""; s.written = false; }
        if (s.autoTitle) { s.title = ""; s.autoTitle=false; }
      }
    }
  }
  const newShot = (s={}, duration=1) => ({
    title: String(s.title || "").slice(0,60),
    autoTitle: !!s.autoTitle,
    prompt: String(s.prompt || ""), written:!!s.written, duration,
    transition:valid(s.transition) ? s.transition : "",
    planned:["continue","cut"].includes(s.planned) ? s.planned : "",
    imageNames:Array.isArray(s.imageNames) ? s.imageNames.slice() : null,
    audioNames:Array.isArray(s.audioNames) ? s.audioNames.slice() : null,
  });
  function distribute(source=[], keep=false) {
    const totalSeconds = total();
    const durations = hybridDurations(totalSeconds, count);
    const validTiming = keep && durations.length === source.length &&
      source.every(s => s && Number.isInteger(s.duration) && s.duration >= 1 && s.duration <= 12) &&
      source.reduce((n,s) => n + s.duration, 0) === totalSeconds;
    shots = durations.map((n,i) => newShot(source[i], validTiming ? source[i].duration : n));
    $("hybridCount").replaceChildren(new Option("自动 · " + hybridDurations(totalSeconds).length + " 镜","0"));
    for (let n=Math.ceil(totalSeconds/12); n<=Math.min(12,totalSeconds); n++) {
      $("hybridCount").add(new Option(n+" 镜", String(n)));
    }
    if (count) count = shots.length;
    $("hybridCount").value = String(count);
  }
  function setDuration(i, seconds) {
    const before = shots[i].duration;
    const lo = Math.max(1,total() - 12 * (shots.length-1));
    const hi = Math.min(12,total() - (shots.length-1));
    shots[i].duration = clamp(seconds, lo, hi);
    let delta = before - shots[i].duration;
    // 优先与后一镜调剂，必要时继续向后环绕。始终满足总时长。
    for (let k=1; k<shots.length && delta; k++) {
      const other = shots[(i+k)%shots.length];
      const next = clamp(other.duration + delta,1,12);
      delta -= next - other.duration;
      other.duration = next;
    }
    invalidate(true);
    refreshAll();
  }
  function drawTimeline() {
    const layout = hybridLayout({directorHybrid:options(),directorSegments:segments()});
    const strip = $("hybridStrip");
    strip.replaceChildren();
    for (const shot of layout) {
      const marker = make("button", "hybrid-marker", pad(shot.index));
      marker.dataset.transition = shot.transition;
      marker.style.flexGrow = String(shot.frames);
      marker.type = "button";
      marker.title = "第 "+ shot.index+" 镜 · "+modes[shot.transition]+" · "+shot.frames/24+" 秒";
      marker.setAttribute("aria-label", marker.title);
      marker.onclick = () => {
        const editor = $("hybridShots").children[shot.index-1].querySelector("details");
        editor.open=true;
        editor.scrollIntoView({block:"center"});
        editor.querySelector("textarea").focus({preventScroll:true});
      };
      strip.append(marker);
    }
    const counts = k => layout.filter(s=>s.transition===k).length;
    $("hybridLegend").textContent = [total()+" 秒 · "+total()*24+" 帧", "开场 1",
      ...["continue","cut","auto"].filter(k=>counts(k)).map(k=> (k==="auto" ? "待判断" : modes[k])+" "+counts(k))
    ].join("   ·   ");
    $("hybridOverlap").disabled = !counts("auto") && !counts("continue");
    const model = elements.aiModelSelect.selectedOptions[0]?.textContent || "上方所选的 AI 模型";
    $("hybridHelp").textContent = (needsPlan() ?
      "预检或生成会先调用 "+model+"。只发送故事、设定和分镜文字。" :
      "按下列分镜直接生成，空白镜头使用故事梗概。") + " 切换策略会应用到全部镜头，可再逐镜调整。";
    $("hybridPlan").textContent = shots.some(s=>s.written || s.planned) ? "AI 重新编排" : "AI 编排分镜";
    if (active() && !elements.generateButton.disabled) elements.generateButton.textContent = label();
  }
  function render() {
    $("hybridPanel").classList.toggle("hidden",!enabled);
    $("classicPanel").classList.toggle("hidden",enabled);
    for (const id of ["classicMode","hybridMode"]) {
      const on = (id==="hybridMode") === enabled;
      $(id).classList.toggle("active",on);
      $(id).setAttribute("aria-pressed", String(on));
    }
    $("referenceVideosPicker").classList.toggle("hidden",active());
    const list = $("hybridShots");
    const expanded = Array.from(list.children, e => e.querySelector("details")?.open);
    list.querySelectorAll("[data-preview-url]").forEach(node=>URL.revokeObjectURL(node.dataset.previewUrl));
    list.replaceChildren();
    if (!active()) return;
    drawTimeline();
    showMissing();
    const layout = hybridLayout({directorHybrid:options(),directorSegments:segments()});
    shots.forEach((s,i) => {
      const shot = layout[i];
      const box = make("div","hybrid-shot");
      const head = make("div","hybrid-head");
      const title = make("span","hybrid-index",pad(i+1));
      const range = make("span","hybrid-range",time(shot.start/24)+" – "+time((shot.start+shot.frames)/24));
      const strategy = make("select","hybrid-transition");
      strategy.setAttribute("aria-label","第 "+(i+1)+" 镜衔接方式");
      if (i === 0) { strategy.add(new Option("开场","start")); strategy.disabled = true; }
      else {
        const def = s.planned && !s.transition ? "AI · "+ modes[s.planned] : "跟随 · "+modes[$("hybridStrategy").value];
        strategy.add(new Option(def,""));
        for (const k of ["auto","continue","cut"]) strategy.add(new Option(k==="auto" && s.planned ? "AI · "+modes[s.planned] : modes[k],k));
        strategy.value = s.transition;
        strategy.onchange = () => {
          s.transition = strategy.value;
          s.planned = "";
          invalidate();
          refreshAll();
        };
      }
      const length = make("select","hybrid-duration");
      length.setAttribute("aria-label","第 "+(i+1)+" 镜时长（修改时自动调剂其余镜头）");
      for (let n=Math.max(1,total()-12*(shots.length-1)); n<=Math.min(12,total()-(shots.length-1)); n++) {
        length.add(new Option(n+" 秒",String(n)));
      }
      length.value = String(s.duration);
      length.disabled = length.options.length < 2;
      length.onchange = () => setDuration(i,length.value);
      head.append(title,range,strategy,length);
      const editor = make("details","hybrid-editor");
      editor.open = !!expanded[i];
      const headline = make("summary","");
      const preview = make("span","");
      const setPreview = () => { preview.textContent = s.title.trim() || summarizeShot(s.prompt) || (needsPlan() ? "由 AI 补全镜头，或手动填写" : "使用故事梗概，或手动填写"); };
      setPreview();
      headline.append(preview, make("span","hybrid-edit-label","编辑"));
      const body = make("div","hybrid-body");
      const name = make("input","hybrid-name");
      name.setAttribute("aria-label","第 "+(i+1)+" 镜标题");
      name.placeholder = "镜头标题（可选，仅用于整理分镜）";
      name.maxLength = 60; name.type="text"; name.value=s.title;
      name.oninput=()=>{ s.title=name.value; s.autoTitle=false; setPreview(); save(); };
      body.append(name);
      const field = make("label","field");
      field.append(make("span","","第 "+(i+1)+" 镜 · "+modes[shot.transition]+(shot.overlap ? " · 承接 "+shot.overlap+" 帧" : "")));
      const text = make("textarea","");
      text.maxLength=12000; text.rows=4; text.value=s.prompt;
      text.placeholder="描述镜头中的动作、运镜和声音，留空可自动补全。";
      text.oninput = () => {
        s.prompt=text.value; s.written=false;
        invalidate(); setPreview(); drawTimeline(); save();
      };
      field.append(text);
      body.append(field);
      if (state.referenceImages.length) body.append(pick("image",s));
      if (state.referenceAudios.length) body.append(pick("audio",s));
      editor.append(headline,body);
      box.append(head,editor);
      list.append(box);
    });
  }
  function refreshAll() { render(); refresh(); save(); }
  function label() { return needsPlan() ? "一键编排并生成" : "一键生成整片"; }
  function snapshot() {
    const stored = active() ? shots.map(s=>({...s,...namesFor(s)})) : shots;
    return {enabled, options:options(),count,shots:stored};
  }
  function restore(data) {
    enabled = data?.enabled !== false;
    const o = data?.options || {};
    $("hybridTotal").value = String(clamp(o.totalSeconds || 45,1,120));
    $("hybridStrategy").value = valid(o.strategy) ? o.strategy : "auto";
    $("hybridOverlap").value = [22,39,56].includes(o.overlap) ? String(o.overlap) : "39";
    $("hybridNoMusic").checked = o.noMusic !== false;
    $("hybridAssembly").value = o.assembly === "frames" ? "frames" : "auto";
    $("hybridContext").value = String(o.context || "");
    count = clamp(data?.count,0,12);
    distribute(Array.isArray(data?.shots)?data.shots:[],true);
    invalidate();
  }
  function applyRecipe(recipe, preset) {
    enabled = !!recipe.directorHybrid;
    if (!enabled) { invalidate(); return; }
    const params = {...recipe.directorHybrid};
    if (preset) params.context = $("hybridContext").value;
    const rows = recipe.directorSegments.map((row,i) => preset ? {...shots[i],...row} : row);
    restore({enabled, options:params, count:rows.length, shots:rows});
  }
  async function plan(force=false, assistant=null) {
    if (!active() || busy) throw new Error("请等待当前分镜编排完成。");
    if (!$("hybridTotal").reportValidity()) throw new Error("请检查成片总时长。");
    if (state.referenceVideos.length) throw new Error("请移除参考视频，或切换到手动分段。");
    for (const [i,shot] of shots.entries()) {
      if ((shot.imageNames?.length ?? state.referenceImages.length) > 9) {
        throw new Error("第 "+(i+1)+" 镜最多使用 9 张图片，请在该镜勾选所需素材。");
      }
      for (const [key,pool] of refs()) {
        const missing=absent(shot,key,pool)[0];
        if (missing) throw new Error("第 "+(i+1)+" 镜缺少素材「"+missing+"」，请在上方添加或重新勾选该镜素材。");
      }
    }
    if (!force && !needsPlan()) return;
    if (force && shots.every((s,i)=>s.prompt.trim() && !s.written && (!i || (s.transition || $("hybridStrategy").value)!=="auto"))) {
      return notify("每镜都已有手写内容和明确的衔接方式，未调用 AI。要重新判断衔接，请先选择 AI 自动判断。");
    }
    const story = elements.promptInput.value.trim();
    if (!story) throw new Error("请先填写故事梗概，或手动填写镜头并选择衔接方式。");
    const modelId = assistant ? assistant.modelId : elements.aiModelSelect.value;
    if (!modelId) throw new Error("请先在 AI 设置中选择模型，或手动指定衔接方式。");
    const request = {
      modelId, story, options:options(),
      segments:shots.map((s,i)=>({duration:s.duration, transition:i ? s.transition || $("hybridStrategy").value : "start",
        pictures:s.imageNames?.length ?? state.referenceImages.length, prompt:s.written ? "" : s.prompt})),
    };
    const current = revision;
    busy = true;
    $("hybridPlan").disabled = $("hybridCheck").disabled = true;
    notify("AI 正在编排 "+shots.length+" 个镜头…");
    try {
      const headers = {"Content-Type":"application/json"};
      if (assistant) {
        request.connectionId = assistant.connectionId;
        headers["X-H3UI-Assistant"] = "1";
      }
      const result = await fetchJson(assistant ? "/api/assistant/director-plan" : "/api/director/plan", {
        method:"POST", headers, body:JSON.stringify(request),
      },120000);
      if (revision !== current || !active() || (!assistant && modelId !== elements.aiModelSelect.value) || story !== elements.promptInput.value.trim()) {
        throw new Error("编排期间输入发生变化，已丢弃旧分镜。请重新编排。");
      }
      if (result.shots?.length !== shots.length || result.shots.some((s,i)=>!s.prompt?.trim() || (i && !["continue","cut"].includes(s.transition)))) {
        throw new Error("AI 返回的分镜不完整，请重试或手动选择。");
      }
      shots.forEach((s,i)=>{
        const row=result.shots[i];
        if (!s.prompt.trim() || s.written) { s.prompt=row.prompt; s.written=true; }
        if (row.title && (!s.title || s.autoTitle)) { s.title=row.title; s.autoTitle=true; }
        s.planned=i && request.segments[i].transition==="auto" ? row.transition : "";
      });
      refreshAll();
      notify("已编排 "+shots.length+" 镜。可以展开各镜头调整动作、时长和参考素材。");
    } catch (e) { notify(e.message,true); throw e; }
    finally {
      busy=false;
      $("hybridPlan").disabled=$("hybridCheck").disabled=false;
    }
  }
  function bindMode(on) {
    if (enabled===on) return;
    enabled=on;
    invalidate();
    changeMode("director");
  }
  $("classicMode").onclick = () => bindMode(false);
  $("hybridMode").onclick = () => bindMode(true);
  $("hybridPlan").onclick = () => plan(true).catch(e=>toast(e.message,"error"));
  $("hybridCheck").onclick = () => submit(true);
  $("hybridForgetMissing").onclick = () => {
    for (const s of shots) for (const [key,pool] of refs()) {
      const lost=absent(s,key,pool);
      if (lost.length) s[key]=s[key].filter(name=>!lost.includes(name));
    }
    invalidate();
    refreshAll();
    notify("已移除缺失引用。请核对各镜头的素材勾选和提示词中的图片编号。");
  };
  $("hybridShots").addEventListener("change",e=>{
    if (e.target.closest(".segment-material-option")) { invalidate(); showMissing(); }
  });
  $("hybridExport").onclick = () => {
    const config={prompt:elements.promptInput.value.trim(),directorHybrid:options(),directorSegments:segments()};
    const blob=new Blob([JSON.stringify({format:fileVersion,config},null,2)],{type:"application/json"});
    const a=make("a","");
    a.href=URL.createObjectURL(blob);
    a.download="H3-分镜-"+total()+"秒.json";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    notify("已保存分镜文字、时长、衔接和素材文件名，素材本身需另外保留。");
  };
  $("hybridImport").onclick = () => $("hybridFile").click();
  $("hybridFile").onchange=async e=>{
    const file=e.target.files[0];
    e.target.value="";
    if (!file) return;
    try {
      if (file.size>1024*1024) throw new Error("分镜文件超过 1 MB。");
      const {story,board}=parseStoryboard(await file.text());
      if (!active()) return;
      if ((shots.some(s=>s.prompt) || elements.promptInput.value.trim()) &&
          !window.confirm("导入会替换当前故事和分镜，保留模型、素材和采样设置。继续吗？")) return;
      elements.promptInput.value=story;
      elements.promptInput.dispatchEvent(new Event("input"));
      restore(board);
      refreshAll();
      notify("已导入 "+shots.length+" 镜，未提交生成。请核对上方素材和采样设置。");
    } catch (err) { notify(err instanceof SyntaxError ? "文件不是有效的分镜 JSON。" : err.message,true); }
  };
  function resize() {
    const seconds=total();
    const nextCount=Number($("hybridCount").value);
    const next = hybridDurations(seconds,nextCount);
    if (shots.slice(next.length).some(s=>s.prompt.trim() && !s.written) &&
        !window.confirm("缩短时间轴会移除末尾已填写的镜头，继续调整吗？")) {
      $("hybridTotal").value=String(shots.reduce((a,b)=>a+b.duration,0));
      $("hybridCount").value=String(count);
      return;
    }
    $("hybridTotal").value=String(seconds);
    count=nextCount;
    invalidate(true); distribute(shots); refreshAll();
  }
  $("hybridTotal").onchange=$("hybridCount").onchange=resize;
  $("hybridStrategy").onchange=()=>{
    shots.forEach(s=>{s.transition="";s.planned="";});
    invalidate(); refreshAll();
  };
  $("hybridOverlap").onchange=$("hybridAssembly").onchange=()=>{ invalidate(); refreshAll(); };
  $("hybridContext").oninput=$("hybridNoMusic").onchange=()=>{ invalidate(true); refreshAll(); };
  elements.promptInput.addEventListener("input",()=>{
    if (active()) { invalidate(true); refreshAll(); }
  });
  elements.aiModelSelect.addEventListener("change",()=>{ if (active()) { invalidate(); drawTimeline(); } });
  return {active, render, restore, applyRecipe, snapshot, notify, plan, options, segments, total, label,
    summary:()=>({count:shots.length,total:total()}), invalidate, revision:()=>revision,
    modelLoaded() { if (active()) drawTimeline(); },
  };
}

const shotKey = i => "shot" + pad(i+1) + "_save";
export function savedShots(task, history) {
  return task.hybridSource.directorSegments.map((row,i) => {
    if (row.sourcePromptId) return task.parts?.[i] || {sourcePromptId:row.sourcePromptId};
    const out = history?.outputs?.[shotKey(i)];
    const file = [...(out?.images || []), ...(out?.videos || []), ...(out?.gifs || [])]
      .find(f=>f.type === "output" && f.subfolder?.replaceAll("\\","/")==="video/H3Director/parts" &&
         /^shot\d\d_[A-F0-9]{20}_\d+_?\.mp4$/.test(f.filename));
    return file ? {sourcePromptId:task.id,file} : null;
  });
}

// 重做一镜会使紧接着它的每个续接镜头失效，独立切镜处结束依赖。
export function replayConfig(source, parts, redo, newSeed) {
  const config = structuredClone(source);
  let changed = false;
  config.directorSegments.forEach((row,i) => {
    changed = i===redo || !parts[i]?.sourcePromptId || (changed && row.transition==="continue");
    if (i===redo) row.seed = newSeed;
    if (changed) delete row.sourcePromptId;
    else row.sourcePromptId=parts[i].sourcePromptId;
  });
  return config;
}

// 只编辑克隆的本次任务。原分镜和已存文件始终可用。
export async function editRedoShot(config, index, hint) {
  const row=config.directorSegments[index];
  const dialog=$("hybridRedoDialog");
  const transition=$("hybridRedoTransition");
  const field=$("hybridRedoPrompt");
  $("hybridRedoTitle").textContent="重做第 "+(index+1)+" 镜 · "+row.duration+" 秒"+(row.title ? " · "+row.title : "");
  $("hybridRedoHint").textContent=hint;
  transition.replaceChildren(...(index ? ["continue","cut"] : ["start"]).map(k=>new Option(modes[k],k)));
  transition.disabled=!index;
  transition.value=row.transition;
  field.value=row.prompt || config.prompt || "";
  field.setCustomValidity("");
  field.oninput=()=>field.setCustomValidity(field.value.trim() ? "" : "请填写本镜提示词。");
  dialog.returnValue="";
  dialog.showModal();
  await new Promise(resolve=>dialog.addEventListener("close",resolve,{once:true}));
  if (dialog.returnValue!=="render" || !field.value.trim()) return false;
  row.transition=index ? transition.value : "start";
  row.prompt=field.value.trim();
  return true;
}

export function addHybridActions(actions, task, viewUrl, replay) {
  const rows=task.hybridSource.directorSegments;
  const bar=make("div","hybrid-retry");
  const select=make("select","");
  select.setAttribute("aria-label","选择要查看或重做的分镜");
  rows.forEach((s,i)=>select.add(new Option("镜头 "+pad(i+1)+" · "+modes[s.transition],String(i))));
  const open=make("a","","查看分镜");
  open.target="_blank"; open.rel="noopener";
  const update=()=>{
    const file=task.parts?.[Number(select.value)]?.file;
    open.hidden=!file;
    if (file) open.href=viewUrl(task,file);
    else open.removeAttribute("href");
  };
  select.onchange=update; update();
  const button=make("button","","重做此镜");
  button.type="button";
  button.onclick=()=>replay(task,Number(select.value),button);
  bar.append(select,open,button);
  if (task.status!=="success") {
    const resume=make("button","","继续未完成");
    resume.type="button";
    resume.onclick=()=>replay(task,-1,resume);
    bar.append(resume);
  }
  actions.append(bar);
}

