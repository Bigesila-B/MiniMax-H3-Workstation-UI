import { applyLiveProgress, executionTiming } from "./task-tools.js?v=20261229-4";
import { savedShots } from "./hybrid-director.js?v=20261229-3";
import { isImageTask } from "./qwen.js?v=20261229-3";

// 单个任务的轮询时长上限：超过后停止轮询并提示用户手动刷新。
// 场景：ComfyUI 重启导致 history 记录丢失，任务会永远停在「恢复中」；
// 或用户在别处取消了任务，工作站这边拿不到终态。没有这个上限会无限轮询下去。
const MAX_POLL_DURATION_MS = 6 * 60 * 60 * 1000; // 6 小时
// 连续查询失败达到该次数时，停止轮询并明确告知用户（而不是无限重试）。
const MAX_QUERY_FAILURES = 60;

// 任务的「终结状态」：到达后不再自动查询，也不再显示「停止任务」按钮。
//  - success / failed 是 ComfyUI 给出的结果；
//  - cancelled 既是本地判定的「用户点了停止任务」，也是识别到 ComfyUI 侧中断（execution_interrupted）
//    后的结论；它和 failed 分开，是为了不把「用户主动停掉」显示成「生成失败」。
const TERMINAL_TASK_STATUSES = ["success", "failed", "cancelled"];
export function isTaskTerminal(task) {
  return TERMINAL_TASK_STATUSES.includes(task?.status);
}

function collectOutputFiles(historyItem, mixed = false) {
  const files = [];
  const outputs = historyItem?.outputs || {};
  for (const [nodeId,nodeOutput] of Object.entries(outputs)) {
    if (mixed && nodeId !== "10") continue;
    if (!nodeOutput || typeof nodeOutput !== "object") continue;
    for (const key of ["videos", "gifs", "images", "audio", "files"]) {
      const list = nodeOutput[key];
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (file?.filename) files.push({
          filename: file.filename,
          subfolder: file.subfolder || "",
          type: file.type || "output",
          mediaType: key,
        });
      }
    }
  }
  return files;
}

function historyStatus(historyItem, mixed = false) {
  const status = historyItem?.status || {};
  const messages = Array.isArray(status.messages) ? status.messages : [];
  const progressMessage = messages.find((entry) => Array.isArray(entry) && /progress/i.test(String(entry[0])));
  const progressValue = progressMessage?.[1]?.value ?? progressMessage?.[1]?.progress;
  const progress = Number.isFinite(Number(progressValue)) ? Math.max(0, Math.min(100, Number(progressValue) <= 1 ? Number(progressValue) * 100 : Number(progressValue))) : null;
  const executionError = messages.find((entry) => Array.isArray(entry) && entry[0] === "execution_error");
  // 中断与报错必须分开判：ComfyUI 在 /interrupt 后往历史里写的是 execution_interrupted
  // （而不是 execution_error），但它同样会把 status_str 记成 error。若先按 error 判，用户自己
  // 停掉的任务会在别的标签页里被显示成「生成失败」。所以中断优先。
  const interrupted = messages.find((entry) => Array.isArray(entry) && entry[0] === "execution_interrupted");
  if (interrupted) {
    return { terminal: true, status: "cancelled", progress: 0, message: "任务已在 ComfyUI 中被中断（已停止）。" };
  }
  if (status.status_str === "error" || executionError) {
    const detail = executionError?.[1]?.exception_message || executionError?.[1]?.node_type || "ComfyUI 明确返回执行错误";
    return { terminal: true, status: "failed", progress: 0, message: detail };
  }
  const outputs = collectOutputFiles(historyItem,mixed);
  if (outputs.length > 0) return { terminal: true, status: "success", progress: 100, message: `生成完成，共找到 ${outputs.length} 个输出文件`, outputs };
  if (status.completed || status.status_str === "success") {
    return {
      terminal: true,
      status: "success",
      progress: 100,
      message: outputs.length
        ? `生成完成，共找到 ${outputs.length} 个输出文件`
        : "ComfyUI 已完成，但历史记录中暂未发现输出文件",
      outputs,
    };
  }
  return { terminal: false, status: "running", progress: progress ?? null, message: "ComfyUI 正在生成，工作站会持续查询" };
}

export function createTaskMonitor({
  state, elements, fetchJson, apiUrl, normalizeComfyUrl, toast, persistTasks,
  renderTasks, updateTaskCard, loadCapabilities, loadSelfCheck,
}) {
  let vramCleanInFlight = false;

  async function cleanVramAfterTask(task) {
    // 任务进入终态后自动清理显存（「自动清理显存」开关开启时）。
    // 传 soft=1 给服务端：队列里还有任务在跑或排队时静默跳过，等最后一个任务结束再清——
    // 这样既做到"生成完就释放显存"，又不会清掉排队中下一个任务刚加载的模型。
    if (task.recipe?.cleanVram === false || !elements.cleanVram.checked || vramCleanInFlight) return;
    vramCleanInFlight = true;
    try {
      await fetchJson(apiUrl("/api/free?soft=1", task.comfyUrl || normalizeComfyUrl()), { method: "POST" }, 60000);
    } catch {
      // 清理属于优化动作，失败静默处理，不影响任务结果展示。
    } finally {
      vramCleanInFlight = false;
    }
  }

  async function freeVram() {
    // 手动清理显存：交给服务端调用 ComfyUI 官方 /free（unload_models + free_memory）。
    // 服务端会先确认队列空闲，队列里还有任务时直接拒绝，避免打断正在执行或排队的生成。
    const button = elements.freeVramButton;
    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = "清理中…";
    try {
      const comfyUrl = normalizeComfyUrl();
      if (!/^https?:\/\//i.test(comfyUrl)) throw new Error("ComfyUI 地址必须以 http:// 或 https:// 开头。");
      const result = await fetchJson(apiUrl("/api/free", comfyUrl), { method: "POST" }, 60000);
      toast(result.message || "显存已清理。", "success");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = originalText;
    }
  }

  const activeQueries = new Set();
  async function queryTask(taskId, manual = false) {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task || isTaskTerminal(task) || activeQueries.has(taskId)) return;
    activeQueries.add(taskId);
    try {
      await pollTask(task, taskId, manual);
    } finally {
      activeQueries.delete(taskId);
    }
  }

  async function pollTask(task, taskId, manual) {
    const stale = () => task.id !== taskId || isTaskTerminal(task) || !state.tasks.includes(task);
    const before = [task.status, task.message, task.progress];
    try {
      const live = await fetchJson(apiUrl(`/api/progress?promptId=${encodeURIComponent(taskId)}`, task.comfyUrl), {}, 7000).catch(() => null);
      if (stale()) return;
      const active = applyLiveProgress(task, live);
      const data = active && !manual ? {} :
        await fetchJson(apiUrl(`/api/history/${encodeURIComponent(taskId)}`, task.comfyUrl), {}, 45000);
      if (stale()) return;
      const historyItem = data[taskId] || (data.status ? data : null);
      if (!isImageTask(task) && data.workstationTeSpeedRetry && !task.previousPromptId && historyStatus(historyItem).status === "failed") {
        // 只有服务端核对本站原始工作流与执行错误后才允许重试。重复 POST 返回同一新编号。
        const retry = await fetchJson(apiUrl("/api/tespeed/retry/" + encodeURIComponent(taskId), task.comfyUrl), { method: "POST" }, 45000);
        if (stale()) return;
        stopPolling(taskId);
        task.previousPromptId = taskId;
        task.retryMs = executionTiming(historyItem)?.executionMs;
        task.observedStart = null;
        task.teActive = false;
        if (task.recipe) task.recipe.teEnabled = false;
        if (task.hybridSource) task.hybridSource.teEnabled = false;
        task.id = retry.prompt_id;
        task.number = retry.number ?? null;
        task.teNotice = "TE-Speed 版本不兼容，已跳过加速并按原参数重试一次。";
        task.status = "queued";
        task.message = "正在等待 ComfyUI 执行。";
        task.failures = 0;
        task.progress = null;
        persistTasks();
        renderTasks();
        toast(task.teNotice);
        if (task.comfyUrl === normalizeComfyUrl()) {
          loadCapabilities(task.comfyUrl, true);
          loadSelfCheck(task.comfyUrl);
        }
        startPolling(task.id);
        return;
      }
      if (!historyItem) {
        if (!active) {
          task.failures = 0;
          task.status = "recovering";
          task.progress = null;
          task.message = "正在同步 ComfyUI 队列与历史记录";
        }
      } else {
        if (task.hybridSource) task.parts=savedShots(task,historyItem);
        const result = historyStatus(historyItem, !!task.hybridSource);
        task.status = result.status;
        task.progress = result.progress;
        task.message = result.message;
        task.outputs = result.outputs || task.outputs || [];
        task.failures = 0;
        if (result.terminal) {
          const timing = executionTiming(historyItem);
          if (timing) Object.assign(task, timing);
          task.finishedAt = task.finishedAt || Date.now();
          if (!Number.isFinite(Number(task.elapsedMs))) {
            task.elapsedMs = Math.max(0, task.finishedAt - Number(task.startedAt || task.createdAt || task.finishedAt));
          }
          stopPolling(task.id);
          // 任务结束后清理显存：服务端会先确认 ComfyUI 队列空闲，队列里还有任务时静默跳过。
          if (!isImageTask(task)) cleanVramAfterTask(task);
        }
      }
    } catch (error) {
      if (stale()) return;
      if (error.status === 409) {
        stopPolling(task.id);
        task.status = "failed";
        task.message = "TE-Speed 版本不兼容，未能确认重试入队。请检查 ComfyUI 队列。 " + error.message;
        task.finishedAt = Date.now();
        persistTasks();
        renderTasks();
        return;
      }
      task.failures = (task.failures || 0) + 1;
      task.status = "recovering";
      task.progress = null;
      task.message = `暂时无法查询 ComfyUI（第 ${task.failures} 次），任务不会被判定失败，将继续恢复：${error.message}`;
      if (manual) toast(task.message, "error");
    }
    // 兜底：超过时长上限或连续失败次数上限时停止轮询，避免永久卡在「恢复中」。
    const stopReason = !isTaskTerminal(task) && pollingStopReason(task);
    if (stopReason) {
      const wasPolling = state.pollers.has(task.id);
      stopPolling(task.id);
      task.status = "failed";
      task.progress = task.progress || 0;
      task.message = stopReason;
      // 标记「这次失败是兜底停下来的」，而不是 ComfyUI 真的报了错。
      // 有它任务卡片才会保留一个「重新查询」入口 —— 否则任务会被钉死在失败态，
      // 而提示里还写着「可以再查一次」，用户却找不到任何能点的按钮。
      task.pollingStopped = true;
      // 只在自动轮询时提示一次，避免手动刷新后反复弹同一个提示。
      if (wasPolling && !manual) toast(stopReason, "error");
    }
    if (isTaskTerminal(task) || before[0] !== task.status) {
      persistTasks();
      renderTasks();
    } else if (before[1] !== task.message || before[2] !== task.progress) {
      const card = [...elements.taskList.children].find((item) => item.dataset.taskId === task.id);
      if (card) updateTaskCard(card, task);
    }
  }

  // 恢复一个被兜底停止的任务：重置计时与失败计数，重新开始轮询。
  // 这是一次全新的跟踪，所以 pollingSince 必须重设 —— 否则刚恢复就会撞上同一个超时阈值，
  // 用户点一下、界面闪一下又变回停止，等于按钮没用。
  function resumeStoppedTask(taskId) {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task || !task.pollingStopped) return;
    task.pollingStopped = false;
    task.failures = 0;
    task.pollingSince = Date.now();
    task.status = "recovering";
    task.message = "已恢复自动查询，正在向 ComfyUI 确认任务状态…";
    persistTasks();
    renderTasks();
    startPolling(task.id, true);
    toast("已恢复查询。", "success");
  }

  // 停止任务：把用户在任务中心点的那一个任务从 ComfyUI 侧真正停掉。
  // 排队中的会从队列移除，正在执行的会被中断；两者都不影响同队列里的其它任务。
  async function cancelTask(taskId, button = null) {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task || isTaskTerminal(task)) return;
    // 停止会丢弃已经算出来的部分，属于不可撤销操作，先确认一次（与「清空任务」的处理保持一致）。
    const confirmed = window.confirm(
      "停止这个任务？\n\n" +
      "排队中的任务会从 ComfyUI 队列里移除；已经开始生成的任务会立即中断，本次生成作废。\n" +
      "该操作只影响这一个任务，不会打断其它任务。"
    );
    if (!confirmed) return;

    const originalText = button ? button.textContent : "";
    if (button) {
      button.disabled = true;
      button.textContent = "停止中…";
    }
    try {
      const result = await fetchJson(apiUrl("/api/cancel", task.comfyUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ promptId: task.id }),
      }, 30000);

      if (!result.stopped) {
        // 任务已经不在 ComfyUI 队列里（可能刚好跑完，或 ComfyUI 重启过）。
        // 这里**不伪造「已停止」**：只提示，并主动同步一次真实状态，避免界面与 ComfyUI 说法不一致。
        toast(result.message || "该任务已不在 ComfyUI 队列中。", "error");
        queryTask(task.id, true);
        return;
      }

      stopPolling(task.id);
      task.status = "cancelled";
      task.finishedAt = Date.now();
      task.elapsedMs = Math.max(0, task.finishedAt - Number(task.startedAt || task.createdAt || task.finishedAt));
      task.message = result.message || "任务已停止。";
      persistTasks();
      renderTasks();
      toast(task.message, "success");
      // 队列可能因为这次停止而空出来，顺手走一遍「任务边界」显存清理（队列非空时服务端会自动跳过）。
      if (!isImageTask(task)) cleanVramAfterTask(task);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      // 成功停止时卡片已经重绘、这个按钮已被换掉，isConnected 为 false，无需恢复。
      if (button && button.isConnected) {
        button.disabled = false;
        button.textContent = originalText;
      }
    }
  }

  function startPolling(taskId, immediate = false) {
    stopPolling(taskId);
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task || isTaskTerminal(task)) return;
    // 记录本次轮询的起点（只在首次进入轮询时记，后续 resume 不会重置），
    // 用于 MAX_POLL_DURATION_MS 的时长兜底。
    if (!task.pollingSince) task.pollingSince = Date.now();
    if (immediate) queryTask(taskId);
    let ticks = 0;
    const timer = setInterval(() => {
      ++ticks;
      if (!task.failures || ticks % 5 === 0) queryTask(taskId);
    }, 1000);
    state.pollers.set(taskId, timer);
  }

  function stopPolling(taskId) {
    const timer = state.pollers.get(taskId);
    if (timer) clearInterval(timer);
    state.pollers.delete(taskId);
  }

  // 判断某个仍在轮询的任务是否已经超过兜底阈值。
  // 返回 null 表示继续轮询；返回一段文字表示应当停止，文字用作提示。
  // 提示里点名的按钮必须是**任务卡片上**那个「恢复查询」：顶部的「重新查询」只处理仍在
  // 查询中的任务，对已经停下来的任务它什么也不做（还会提示"没有需要恢复查询的任务"）。
  function pollingStopReason(task) {
    if (task.pollingSince && Date.now() - task.pollingSince > MAX_POLL_DURATION_MS) {
      return `已连续查询超过 ${Math.round(MAX_POLL_DURATION_MS / 3600000)} 小时仍未取得结果，工作站已停止自动查询。任务可能已在 ComfyUI 中结束或被取消，可点这张卡片上的「恢复查询」再试一次。`;
    }
    if ((task.failures || 0) >= MAX_QUERY_FAILURES) {
      return `已连续 ${task.failures} 次无法查询 ComfyUI，工作站已停止自动查询。请确认 ComfyUI 仍在运行且地址正确，然后点这张卡片上的「恢复查询」重试。`;
    }
    return null;
  }

  elements.freeVramButton.addEventListener("click", freeVram);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) state.tasks.filter((task) => !isTaskTerminal(task)).forEach((task) => queryTask(task.id));
  });
  return { startPolling, stopPolling, cancelTask, resumeStoppedTask, queryTask };
}
