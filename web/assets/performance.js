// The collector timestamps each sample. The page keeps at most 30 s per metric.
const WINDOW_MS = 30000;
const available = value => typeof value === "number" && Number.isFinite(value);
const percent = value => Math.min(100, Math.max(0, value));
const gb = value => available(value) ? value.toFixed(1) : "—";

function drawMetric(tile, samples, value, now) {
  const valid = available(value);
  tile.querySelector("b").textContent = valid ? `${Math.round(percent(value))}%` : "—";
  tile.dataset.level = !valid ? "missing" : value >= 90 ? "high" : value >= 75 ? "warn" : "normal";
  const last = samples.at(-1);
  if (!valid || (last && (now < last.time || now - last.time > 4500))) samples.length = 0;
  if (valid && last?.time !== now) samples.push({ time: now, value: percent(value) });
  while (samples.length && (now - samples[0].time > WINDOW_MS || samples.length > 128)) samples.shift();
  // Grow the time axis while the tab is warming up. Don't invent zeroes before the first sample.
  const span = Math.max(3000, now - (samples[0]?.time ?? now));
  const points = samples.map(p => [Math.round(120 * (1 - (now - p.time) / span)), (30 - p.value * .28).toFixed(1)]);
  const line = points.length ? "M" + points.join(" L") : "";
  tile.querySelector(".perf-line").setAttribute("d", line);
  tile.querySelector(".perf-area").setAttribute("d", line ? `${line} V32 H${points[0][0]} Z` : "");
  const dot = tile.querySelector("circle");
  dot.setAttribute("cy", points.at(-1)?.[1] || 0);
  dot.setAttribute("opacity", valid ? 1 : 0);
}

function createRenderer(grid) {
  const history = new Map();
  function metric(id, title, value, detail, now, device) {
    let tile = grid.querySelector(`[data-perf-key="${id}"]`);
    if (!tile) {
      tile = document.createElement("div");
      tile.className = "perf-metric";
      tile.dataset.perfKey = id;
      tile.dataset.kind = id.split(":")[0];
      tile.innerHTML = `<div><span></span><b></b></div>
        <svg viewBox="0 0 124 32" preserveAspectRatio="none" aria-hidden="true">
          <path class="perf-area"/><path class="perf-line"/><circle cx="120" r="2.1"/>
        </svg><small></small>`;
    }
    // An index can be reused after a reconnect. Never carry over a different device's peak.
    if (tile.dataset.device !== device) {
      history.set(id, []);
      tile.dataset.device = device;
    }
    tile.querySelector("span").textContent = title;
    tile.querySelector("small").textContent = detail;
    tile.title = detail;
    drawMetric(tile, history.get(id), value, now);
    if (id.startsWith("gpu:") && available(value)) {
      const peak = Math.max(...history.get(id).map(p => p.value));
      tile.querySelector("small").textContent = `峰值 ${Math.round(peak)}%`;
    }
    return tile;
  }
  function textRow(id, text, detail, css) {
    const row = grid.querySelector(`[data-perf-key="${id}"]`) || document.createElement("div");
    row.className = css;
    row.dataset.perfKey = id;
    if (!row.children.length) row.innerHTML = "<span></span><small></small>";
    row.firstElementChild.textContent = text;
    row.firstElementChild.title = text;
    row.lastElementChild.textContent = detail;
    return row;
  }
  return stats => {
    const now = available(stats.sampleTimeMs) ? stats.sampleTimeMs : Date.now();
    const { cpu = {}, memory = {}, gpus = [] } = stats;
    const rows = [];
    for (const [idx, gpu] of gpus.entries()) {
      const id = Number.isInteger(gpu.index) ? gpu.index : idx;
      const readings = [];
      if (available(gpu.temperatureC)) readings.push(`${gpu.temperatureC} °C`);
      if (available(gpu.powerW)) readings.push(`${Math.round(gpu.powerW)} W`);
      const measured = gpu.source !== "wmi";
      const at = available(gpu.sampleTimeMs) ? gpu.sampleTimeMs : now;
      const name = gpu.name || `GPU ${id}`;
      const utilLabel = gpus.length > 1 ? `GPU ${id}` : "GPU";
      const capacity = gpu.memoryTotalMb;
      const used = gpu.memoryUsedMb;
      const device = `${name}/${capacity ?? ""}`;
      const hasVram = available(used) && available(capacity) && capacity > 0;
      rows.push(textRow(`device:${id}`, name, readings.join(" · "), "perf-device"));
      if (!measured) continue;
      rows.push(metric(`gpu:${id}`, utilLabel, gpu.utilizationPercent,
        available(gpu.utilizationPercent) ? "图形处理器" : "暂时无法读取", at, device));
      rows.push(metric(`vram:${id}`, "显存", hasVram ? 100 * used / capacity : null,
        hasVram ? `${gb(used / 1024)} / ${gb(capacity / 1024)} GB` : "暂时无法读取", at, device));
    }
    const cpuLabel = (cpu.name || "处理器").replace(/^\d+(?:st|nd|rd|th) Gen\s+/i, "")
      .replace(/\((?:R|TM)\)/gi, "").replace(/^Intel Core /i, "").replace(/ \d+-Core Processor$/i, "");
    const cpuTile = metric("cpu", "CPU", cpu.loadPercent, cpuLabel, now, cpuLabel);
    cpuTile.title = [cpu.name, cpu.logicalCores ? `${cpu.logicalCores} 线程` : ""].filter(Boolean).join(" · ");
    rows.push(cpuTile);
    rows.push(metric("memory", "内存", memory.usedPercent,
      available(memory.totalGb) ? `${gb(memory.usedGb)} / ${gb(memory.totalGb)} GB` : "暂时无法读取", now, gb(memory.totalGb)));
    const notes = [...(stats.errors || [])];
    if (stats.collector?.note) notes.push(stats.collector.note);
    if (notes.length) rows.push(textRow("note", notes.join("　"), "", "perf-note"));
    // Keep the same SVG and DOM nodes when the hardware list hasn't changed.
    rows.forEach((row, i) => {
      if (grid.children[i] !== row) grid.insertBefore(row, grid.children[i] || null);
    });
    while (grid.children.length > rows.length) {
      history.delete(grid.lastElementChild.dataset.perfKey);
      grid.lastElementChild.remove();
    }
    const oldest = Math.min(...Array.from(history.values(), samples => samples[0]?.time ?? now));
    document.getElementById("perfRange").textContent = `最近 ${Math.min(30, Math.max(1, Math.ceil((now - oldest) / 1000)))} 秒`;
    return now;
  };
}

export function initPerformancePanel() {
  const panel = document.getElementById("perfPanel");
  if (!panel) return;
  const status = document.getElementById("perfSummaryNote");
  const stamp = document.getElementById("perfStamp");
  const render = createRenderer(document.getElementById("perfGrid"));
  let stream, timer, request, active = false;
  function setState(state, label) {
    if (panel.dataset.state !== state) panel.dataset.state = state;
    if (status.textContent !== label) status.textContent = label;
  }
  function update(stats, live) {
    if (!stats?.cpu || !stats?.memory || !Array.isArray(stats.gpus)) throw new Error("无效性能数据");
    const time = new Date(render(stats)).toLocaleTimeString("zh-CN", { hour12: false });
    stamp.textContent = `更新于 ${time}`;
    if (stats.collector?.fresh === false) setState("slow", "按需采集");
    else if (stats.errors?.length || stats.collector?.note) setState("slow", "部分数据可用");
    else if (live) setState("live", "实时");
    else setState("poll", "定时刷新");
  }
  function disconnect() {
    clearTimeout(timer);
    stream?.close();
    stream = null;
    request?.abort();
    request = null;
  }
  // Keep older servers usable. Fetch the next snapshot only after the previous request finishes.
  async function poll(retryAt) {
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 7000);
    let delay = 1000;
    try {
      const response = await fetch("/api/system-stats", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("读取失败");
      const stats = await response.json();
      if (request !== controller) return;
      update(stats, false);
      if (stats.collector?.fresh === false) delay = 3000;
    } catch {
      if (request !== controller) return;
      setState("offline", "断开 · 重试中");
      delay = 2500;
    } finally {
      clearTimeout(timeout);
      if (request === controller) {
        request = null;
        timer = setTimeout(() => Date.now() >= retryAt ? connect() : poll(retryAt), delay);
      }
    }
  }
  function connect() {
    if (!active) return;
    if (!window.EventSource) return poll(Infinity);
    let channel;
    const fallback = () => {
      if (!active || channel !== stream) return;
      disconnect();
      setState("connecting", "正在重连");
      poll(Date.now() + 15000);
    };
    try {
      stream = channel = new EventSource("/api/system-stats/stream");
    } catch {
      return poll(Date.now() + 15000);
    }
    timer = setTimeout(fallback, 6000);
    channel.onmessage = event => {
      if (channel !== stream) return;
      try {
        update(JSON.parse(event.data), true);
        clearTimeout(timer);
        timer = setTimeout(fallback, 4500);
      } catch { fallback(); }
    };
    channel.onerror = fallback;
  }
  function sync() {
    const shouldRun = panel.open && !document.hidden;
    if (shouldRun === active) return;
    active = shouldRun;
    disconnect();
    if (active) {
      setState("connecting", "正在连接");
      connect();
    } else setState("paused", "已暂停");
  }
  panel.addEventListener("toggle", sync);
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("pagehide", () => { active = false; disconnect(); });
  window.addEventListener("pageshow", sync);
  sync();
}
