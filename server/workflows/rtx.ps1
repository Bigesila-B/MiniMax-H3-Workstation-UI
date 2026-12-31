# RTX 超分「真实可用性」探测缓存（键为 ComfyUI 地址）。
# 与 CapabilityCache 分开：前者回答"节点在不在"，这里回答"节点跑不跑得起来"。
$script:RtxVfxCache = @{}

function Get-RtxScaleValue {
    # 放大倍数限制为 1-4 的整数（1 倍不改变分辨率、仅走 RTX 画质增强），异常输入回退默认 2 倍。
    param($RawValue)
    $scale = 2
    try { if ($null -ne $RawValue) { $scale = [int][Math]::Round([double]$RawValue) } } catch {}
    return [Math]::Max(1, [Math]::Min(4, $scale))
}

function Test-RtxVfxRuntime {
    # 【为什么需要这个函数】
    # 判断 RTXVideoSuperResolution「节点是否存在」远远不够。这个节点只是 Python 外壳，
    # 真正的超分能力来自 NVIDIA NGX / MAXINE VFX 运行时。当 nvidia-vfx 包自带的
    # nvngx_vsr.dll 与当前显卡驱动不匹配、或模型/feature 文件缺失时，
    # 节点依然会出现在 /object_info 里（所以存在性探测会误判为「可用」），
    # 但一旦真正创建效果实例就抛：
    #   nvvfx.NvVFXError: NvVFX_CreateEffect failed:
    #   The requested feature is not yet implemented (code -2)
    # 结果是整个任务在采样完成后、后处理阶段崩掉 —— 用户白白等了几分钟。
    #
    # 【做法】提交一个极小的一次性探测工作流（64x64 纯色图 -> RTX超分 -> 预览），
    # 用 ComfyUI 自己的 /history 读取执行结果。这比猜 nvidia-vfx 版本号可靠得多：
    # 它直接回答「这台机器上、这个 ComfyUI 进程里，VSR 到底能不能跑」。
    # 探测工作流与用户任务共用同一个 ComfyUI 进程，结论完全等价。
    #
    # 【开销】图极小，实测 1-3 秒；结果按 ComfyUI 地址缓存（见 $script:RtxVfxCache），
    # 用户点「测试连接」时用 -Force 立即重测。
    param([string]$ComfyUrl, [switch]$Force)
    $now = Get-Date
    $cached = $script:RtxVfxCache[$ComfyUrl]
    if (-not $Force -and $cached -and ($now - $cached.At).TotalMinutes -lt 10) { return $cached }

    $verdict = [pscustomobject]@{
        At      = $now
        Ok      = $false
        Reason  = ''
        Detail  = ''
    }
    try {
        $clientId = [guid]::NewGuid().ToString('N')
        # 探测工作流：颜色节点用 EmptyImage 生成纯色图，避免依赖任何外部素材文件。
        $probe = [ordered]@{
            '1' = [ordered]@{ class_type = 'EmptyImage'; inputs = [ordered]@{ width = 64; height = 64; batch_size = 1; color = 0 } }
            '2' = [ordered]@{
                class_type = 'RTXVideoSuperResolution'
                inputs = [ordered]@{
                    images = @('1', 0)
                    resize_type = 'scale by multiplier'
                    'resize_type.scale' = 2.0
                    quality = 'ULTRA'
                }
            }
            '3' = [ordered]@{ class_type = 'PreviewImage'; inputs = [ordered]@{ images = @('2', 0) } }
        }
        $payload = @{ prompt = $probe; client_id = $clientId } | ConvertTo-Json -Depth 100 -Compress
        $submit = Invoke-Comfy 'POST' "$ComfyUrl/prompt" ([Text.Encoding]::UTF8.GetBytes($payload)) 'application/json; charset=utf-8'
        if (-not $submit.Success) {
            $verdict.Reason = 'ProbeRejected'
            $verdict.Detail = "探测工作流被拒绝（HTTP $($submit.StatusCode)）"
            $script:RtxVfxCache[$ComfyUrl] = $verdict
            return $verdict
        }
        $submitObj = [Text.Encoding]::UTF8.GetString($submit.Bytes) | ConvertFrom-Json
        $promptId = [string]$submitObj.prompt_id
        if ([string]::IsNullOrWhiteSpace($promptId)) {
            $verdict.Reason = 'ProbeRejected'
            $verdict.Detail = '探测工作流未返回 prompt_id'
            $script:RtxVfxCache[$ComfyUrl] = $verdict
            return $verdict
        }

        # 轮询执行结果，最多等 30 秒。VSR 初始化失败通常几秒内就返回。
        for ($i = 0; $i -lt 60; $i++) {
            Start-Sleep -Milliseconds 500
            $hist = Invoke-Comfy 'GET' "$ComfyUrl/history/$promptId"
            if (-not $hist.Success) { continue }
            $histText = [Text.Encoding]::UTF8.GetString($hist.Bytes)
            if ([string]::IsNullOrWhiteSpace($histText) -or $histText -eq '{}') { continue }
            # 记录已出现：检查是否报错
            if ($histText -match '"status_str"\s*:\s*"error"') {
                $verdict.Ok = $false
                $verdict.Reason = 'VsrUnavailable'
                # 从异常信息里提取原始报错，便于网页展示真实原因
                $m = [regex]::Match($histText, '"exception_message"\s*:\s*"((?:[^"\\]|\\.)*)"')
                if ($m.Success) { $verdict.Detail = $m.Groups[1].Value -replace '\\n', ' ' -replace '\\"', '"' }
                $script:RtxVfxCache[$ComfyUrl] = $verdict
                return $verdict
            }
            if ($histText -match '"completed"\s*:\s*true' -or $histText -match '"status_str"\s*:\s*"success"') {
                $verdict.Ok = $true
                $verdict.Reason = 'Ok'
                $verdict.Detail = 'RTX 视频超分运行正常'
                $script:RtxVfxCache[$ComfyUrl] = $verdict
                return $verdict
            }
        }
        # 超时：不下"不可用"的结论（可能只是队列忙），标记为未知，调用方按可用处理但给出提示。
        $verdict.Ok = $true
        $verdict.Reason = 'ProbeTimeout'
        $verdict.Detail = '探测超时（ComfyUI 队列可能繁忙），未确认 RTX 超分是否可用'
        $script:RtxVfxCache[$ComfyUrl] = $verdict
        return $verdict
    } catch {
        # 探测本身失败（网络等）不应阻断生成：按"未知"处理，留给实际执行去暴露问题。
        $verdict.Ok = $true
        $verdict.Reason = 'ProbeError'
        $verdict.Detail = "探测异常：$($_.Exception.Message)"
        return $verdict
    }
}

function Add-RtxUpscaleChain {
    # 在输出端接入 RTX 放大链（只做后处理，不碰采样链）：
    #   [可选：清显存] -> GetVideoComponents（拆出图像帧/音频/fps/位深/色彩空间）
    #   -> RTXVideoSuperResolution（只放大图像帧）-> CreateVideo（用原参数与原音频重新合成）。
    # 返回新 CreateVideo 的节点 ID，由调用方把保存节点的 video 输入改接到它。
    #
    # 【为什么要把「清显存」插在放大之前】
    # RTX 放大是整个图的最后一步。执行到它时采样刚结束，MiniMax H3 的权重和中间张量仍然占着
    # 显存（ComfyUI 不会在节点之间自动卸载模型）。而 RTX Video Super Resolution 走 NVIDIA NGX，
    # 需要自己申请一块显存去创建效果实例；显存已经吃紧时这一步很容易失败，
    # 表现就是"采样跑完了、后处理崩掉"，用户白等几分钟。
    # 所以先把模型卸掉、把缓存还回去，再让 VSR 申请显存。
    #
    # 【实现方式】用 ComfyUI-Easy-Use 的 easy cleanGpuUsed 做「透传式清显存」：
    #   anything 进、anything 出（INPUT_TYPES 里 required.anything 是 '*' 类型），
    #   且 OUTPUT_NODE=True。ComfyUI 的 validate_node_input 对 '*' 直接放行
    #   （comfy_execution/validation.py：received_type 或 input_type 为 '*' 即返回 True），
    #   所以它的输出可以直接接进 GetVideoComponents 的 VIDEO 输入，
    #   靠依赖关系强制出「先清显存、再放大」的顺序。
    #   它内部只做 gc.collect() + unload_all_models() + soft_empty_cache()，
    #   以及清 ComfyUI-Easy-Use 自己那张 tagged cache，不会破坏 ComfyUI 的执行缓存，
    #   因此接在图中段是安全的。
    #
    # 【和 v20260912 移除的「末尾清显存」不冲突】那次的移除原因是：清理节点接在整张图末尾，
    # 会在任务刚结束、队列里下一个任务刚要加载模型的瞬间执行，两边抢时序导致下一个任务读页缓存失败。
    # 这里插在图中段，本任务还在跑、队列里的下一个任务还没轮到，不存在这个问题。
    param($Workflow, [string]$SourceNodeId, [double]$Scale, [int]$StartId, [bool]$ClearVramBefore = $false)

    $need = 3
    if ($ClearVramBefore) { $need = 4 }
    $ids = @()
    $candidate = $StartId
    while ($ids.Count -lt $need) {
        $name = [string]$candidate
        if (-not $Workflow.PSObject.Properties[$name]) { $ids += $name }
        $candidate++
    }

    # 逐段往下接：每插入一级就把来源换成上一级的输出，保证执行顺序严格递增。
    $videoSource = @($SourceNodeId, 0)
    $index = 0
    if ($ClearVramBefore) {
        Add-WorkflowNode $Workflow $ids[0] 'easy cleanGpuUsed' ([ordered]@{ anything = $videoSource }) | Out-Null
        $videoSource = @($ids[0], 0)
        $index = 1
    }
    Add-WorkflowNode $Workflow $ids[$index] 'GetVideoComponents' ([ordered]@{ video = $videoSource }) | Out-Null
    Add-WorkflowNode $Workflow $ids[$index + 1] 'RTXVideoSuperResolution' ([ordered]@{
        resize_type = 'scale by multiplier'
        'resize_type.scale' = $Scale
        quality = 'ULTRA'
        images = @($ids[$index], 0)
    }) | Out-Null
    Add-WorkflowNode $Workflow $ids[$index + 2] 'CreateVideo' ([ordered]@{
        fps = @($ids[$index], 2)
        bit_depth = @($ids[$index], 3)
        color_space = @($ids[$index], 4)
        images = @($ids[$index + 1], 0)
        audio = @($ids[$index], 1)
    }) | Out-Null
    return $ids[$index + 2]
}

function Add-RtxUpscaleLink {
    # RTX 放大的统一接入点：基础三模式与全能参考共用，避免两处逻辑各写一遍后漂移。
    # 返回「最终视频连线」(@(节点ID, 输出槽))；未开启放大或节点缺失时原样返回来源连线。
    param($Workflow, [string]$SourceNodeId, [int]$StartId, $Config, $Capabilities)

    $link = @($SourceNodeId, 0)
    if (-not $Config.rtxUpscale) { return $link }

    # RTX 放大是可选的画质增强：没装节点包时跳过放大继续出片，而不是阻断整个生成。
    if (-not $Capabilities.RtxUpscale) {
        Add-BuildWarning '未检测到 RTXVideoSuperResolution 节点（NVIDIA RTX Video 节点包），本次已跳过 RTX 放大，视频按原分辨率输出。安装节点包并重启 ComfyUI 后会自动恢复。'
        return $link
    }

    # 仅在用户开启自动清理时，才在放大前清显存（见 Add-RtxUpscaleChain 的详细说明）。
    # 清显存节点是 ComfyUI-Easy-Use 提供的可选节点：缺失时不让放大失败，但要明确告诉用户
    # 「这次没能在放大前腾显存」——放大真失败时，这就是最可能的原因。
    $clearBefore = [bool]$Config.cleanVram -and [bool]$Capabilities.ClearVramNode
    if ($Config.cleanVram -and -not $clearBefore) {
        Add-BuildWarning '未检测到 ComfyUI-Easy-Use（easy cleanGpuUsed），本次无法在 RTX 放大前预先清理显存。若放大失败，请安装该节点包后重试；也可以把放大倍数降到 1-2 倍减少显存压力。'
    }

    $scale = Get-RtxScaleValue $Config.rtxUpscaleScale
    $videoOut = Add-RtxUpscaleChain $Workflow $SourceNodeId $scale $StartId -ClearVramBefore:$clearBefore
    return @($videoOut, 0)
}
