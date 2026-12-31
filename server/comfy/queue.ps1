function Get-ComfyQueueState {
    # 读取 ComfyUI 队列状态，用于判断现在是否"完全空闲"。
    # 只有「正在执行」和「排队等待」的任务都为 0 时才算空闲，显存清理只在这个时机执行，
    # 保证清理落在"上一个任务已结束、下一个任务还没开始"的安全间隙里，不会打断排队生成。
    param([string]$ComfyUrl)
    $remote = Invoke-Comfy 'GET' "$ComfyUrl/queue"
    if (-not $remote.Success) { throw "无法读取 ComfyUI 队列状态（HTTP $($remote.StatusCode)）" }
    $queue = [Text.Encoding]::UTF8.GetString($remote.Bytes) | ConvertFrom-Json
    $running = @($queue.queue_running).Count
    $pending = @($queue.queue_pending).Count
    return [pscustomobject]@{
        Running = $running
        Pending = $pending
        Idle    = (($running -eq 0) -and ($pending -eq 0))
    }
}

function Clear-ComfyVram {
    # 调用 ComfyUI 官方 /free 接口卸载模型并释放显存，效果等同在 ComfyUI 界面点「清理显存」。
    # 注意：这是"任务边界"清理，调用方必须先确认队列空闲。
    param([string]$ComfyUrl)
    $body = [Text.Encoding]::UTF8.GetBytes('{"unload_models":true,"free_memory":true}')
    $remote = Invoke-Comfy 'POST' "$ComfyUrl/free" $body 'application/json'
    if (-not $remote.Success) { throw "ComfyUI 清理显存失败（HTTP $($remote.StatusCode)）" }
}

function Get-ComfyQueueIds {
    # 读取 ComfyUI 队列中「正在执行」与「排队等待」两组的 prompt_id。
    # 【为什么要分开拿到这两组 id】停止任务必须先知道这个任务处在哪个状态：排队中的可以
    # 直接从队列里删掉，正在执行的只能发中断；而「两组里都没有」说明它已经结束、已被取消
    # 或 ComfyUI 重启过 —— 这种情况绝不能动手，否则会误伤此刻真正在跑的那个任务。
    # 队列条目结构由 ComfyUI 固定为：[序号, prompt_id, prompt, extra_data, outputs_to_execute]。
    param([string]$ComfyUrl)
    $remote = Invoke-Comfy 'GET' "$ComfyUrl/queue"
    if (-not $remote.Success) { throw "无法读取 ComfyUI 队列状态（HTTP $($remote.StatusCode)）" }
    $queue = [Text.Encoding]::UTF8.GetString($remote.Bytes) | ConvertFrom-Json
    # 用显式循环而不是管道展开：JSON 里的队列是「数组的数组」，
    # 空队列或字段缺失时管道写法容易产出 $null 元素，显式循环的判断更直白。
    $running = @()
    $pending = @()
    foreach ($item in @($queue.queue_running)) {
        if ($item -and $item.Count -gt 1) { $running += [string]$item[1] }
    }
    foreach ($item in @($queue.queue_pending)) {
        if ($item -and $item.Count -gt 1) { $pending += [string]$item[1] }
    }
    return [pscustomobject]@{ Running = $running; Pending = $pending }
}

function Stop-ComfyPrompt {
    # 停止 ComfyUI 中的某一个任务（网页任务中心的「停止任务」）。
    # 只操作调用方明确指定的 promptId，无论它排在哪个位置，都不会牵连同队列里的其它任务。
    #
    # 【为什么优先用 /api/jobs/{id}/cancel】ComfyUI 新版（master 0.39 起）提供了状态无关的
    # 单任务取消接口：它内部用 interrupt_if_running() 在队列锁内原子地判断「这个 prompt 还
    # 在不在跑」再发中断，从根上避免了「判断时在跑 → 真正发信号时已经跑完 → 中断落到下一个
    # 任务头上」的串味；对已完成或未知的 id 也是幂等的（回 {"cancelled": false}，而非报错）。
    # 本项目验证过的 0.34.5 不一定有这个路由，所以 404/405 时回退到手工两步走。
    #
    # 【回退路径为什么必须先读队列】不带 prompt_id 的 /interrupt 是**全局**中断（见 ComfyUI
    # server.py 的 post_interrupt）：只要此刻真有任务在跑，一个全局中断就会把它打断。所以
    # 回退路径必须先用 /queue 确认「正在执行的就是这一个」，才允许发中断 —— 此时全局中断
    # 与定向中断等价，不会伤到别的任务。
    param([string]$ComfyUrl, [string]$PromptId)

    $jsonBody = [Text.Encoding]::UTF8.GetBytes((@{ prompt_id = $PromptId } | ConvertTo-Json -Compress))
    $jobUrl = "$ComfyUrl/api/jobs/$([Uri]::EscapeDataString($PromptId))/cancel"
    $cancel = Invoke-Comfy 'POST' $jobUrl $jsonBody 'application/json'

    if ($cancel.StatusCode -eq 404 -or $cancel.StatusCode -eq 405) {
        # 旧版 ComfyUI 没有这个路由，往下走手工回退。
    } elseif ($cancel.Success) {
        $cancelResult = [Text.Encoding]::UTF8.GetString($cancel.Bytes) | ConvertFrom-Json
        if ($cancelResult.cancelled) {
            return [pscustomobject]@{
                Stopped = $true
                Action  = 'cancelled'
                Message = '已在 ComfyUI 中停止该任务。'
            }
        }
        return [pscustomobject]@{
            Stopped = $false
            Action  = 'missing'
            Message = '该任务已不在 ComfyUI 队列中（可能刚好生成完成、已被取消，或 ComfyUI 重启过）。'
        }
    } else {
        throw "ComfyUI 拒绝停止任务（HTTP $($cancel.StatusCode)）。"
    }

    # —— 旧版回退：查队列 → 排队中则删除 → 再确认一次是否已开跑 → 是则中断 ——
    $queueState = Get-ComfyQueueIds $ComfyUrl
    # 【必须靠这个标志记住"删过"】删除成功之后要重读队列确认有没有开跑，而重读的结果里
    # 这个 id **必然**已经不在 pending 里了 —— 如果再拿重读结果判断"是不是排队任务"，
    # 刚删掉的任务会被判成"不在队列中"，向用户回报一个与事实相反的结论。
    $removedFromQueue = $false
    if ($queueState.Pending -contains $PromptId) {
        $deleteBody = [Text.Encoding]::UTF8.GetBytes((@{ delete = @($PromptId) } | ConvertTo-Json -Compress))
        $deleted = Invoke-Comfy 'POST' "$ComfyUrl/queue" $deleteBody 'application/json'
        if (-not $deleted.Success) { throw "ComfyUI 拒绝移除排队任务（HTTP $($deleted.StatusCode)）。" }
        # 「从队列删除」与「刚好被取出去执行」之间存在竞态窗口，删完再确认一次：
        # 如果它已经开跑，删除是空操作，必须补一次中断，否则用户以为停了、实际还在跑。
        $removedFromQueue = $true
        $queueState = Get-ComfyQueueIds $ComfyUrl
    }
    if ($queueState.Running -contains $PromptId) {
        $interrupt = Invoke-Comfy 'POST' "$ComfyUrl/interrupt" $jsonBody 'application/json'
        if (-not $interrupt.Success) { throw "ComfyUI 拒绝中断任务（HTTP $($interrupt.StatusCode)）。" }
        return [pscustomobject]@{
            Stopped = $true
            Action  = 'interrupted'
            Message = '已中断正在执行的任务，本次生成作废。'
        }
    }
    if ($removedFromQueue) {
        return [pscustomobject]@{
            Stopped = $true
            Action  = 'deleted'
            Message = '已从 ComfyUI 队列中移除，该任务不会再开始生成。'
        }
    }
    return [pscustomobject]@{
        Stopped = $false
        Action  = 'missing'
        Message = '该任务已不在 ComfyUI 队列中（可能刚好生成完成、已被取消，或 ComfyUI 重启过）。'
    }
}
