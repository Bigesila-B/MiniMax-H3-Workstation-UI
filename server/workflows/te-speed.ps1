# 按 ComfyUI 地址记录执行证据。磁盘仅存不兼容标记，任务快照只在内存中短暂保留。
$script:TeSpeedRuntime = @{}
$script:TeSpeedJobs = [ordered]@{}
$script:TeSpeedStateDir = Join-Path $root '.te-speed'

function Get-TeSpeedMarker {
    param([string]$ComfyUrl)
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($ComfyUrl))
        return Join-Path $script:TeSpeedStateDir ([BitConverter]::ToString($bytes) + '.disabled')
    } finally { $hash.Dispose() }
}

function Set-TeSpeedRuntime {
    param([string]$ComfyUrl, [ValidateSet('incompatible','verified','unknown')] [string]$State)
    $marker = Get-TeSpeedMarker $ComfyUrl
    if ($State -eq 'unknown' -and (Test-Path -LiteralPath $marker)) {
        Remove-Item -LiteralPath $marker -ErrorAction Stop
    }
    $script:TeSpeedRuntime[$ComfyUrl] = $State
    $script:CapabilityCache.Remove($ComfyUrl)
    if ($State -eq 'incompatible') {
        try {
            [void][IO.Directory]::CreateDirectory($script:TeSpeedStateDir)
            [IO.File]::WriteAllText($marker, 'unsupported MiniMaxH3Model._forward version')
        } catch { Write-Warning 'TE-Speed 不兼容状态仅保留到工作站重启，无法写入本地标记。' }
    }
}

function Get-TeSpeedStatus {
    param([string]$ComfyUrl, [bool]$Installed)
    if (-not $Installed) { return 'missing' }
    if (-not $script:TeSpeedRuntime.ContainsKey($ComfyUrl)) {
        $script:TeSpeedRuntime[$ComfyUrl] = if (Test-Path -LiteralPath (Get-TeSpeedMarker $ComfyUrl)) { 'incompatible' } else { 'unknown' }
    }
    if ($script:TeSpeedRuntime[$ComfyUrl] -eq 'incompatible') { return 'incompatible' }
    # MODEL 输入/输出是必要条件。节点定义无法证明二进制插件支持当前 _forward。
    $schema = Get-ComfyNodeSchema $ComfyUrl 'TESpeedMiniMaxH3'
    if (-not $schema) { return 'unavailable' }
    if (-not $schema.input.required.model -or $schema.input.required.model[0] -ne 'MODEL' -or
        -not $schema.output -or $schema.output[0] -ne 'MODEL') { return 'schemaMismatch' }
    return $script:TeSpeedRuntime[$ComfyUrl]
}

function Set-TespeedMode {
    # 把网页上选的 TE-Speed 加速模式写进工作流。
    #
    # 兼容性说明（这就是本函数存在的全部理由）：
    #   mode 是 TE-Speed 3.5 才新增的输入。旧版节点没有这个输入，而 ComfyUI 会静默忽略
    #   未被节点声明的输入，所以「写进去」本身不会让旧版节点报错；但旧版节点是按实际采样
    #   步数自行切换内部策略的，用户选的模式并不会生效。因此这里必须先核对节点是否真的
    #   声明了 mode，不认识就明确提示——不能让用户以为切了模式，实际却被节点悄悄忽略。
    param($Workflow, [string]$NodeId, $Config, [string]$ComfyUrl)
    if (-not $Workflow -or -not $Workflow.PSObject.Properties[$NodeId]) { return }

    $mode = ''
    if ($Config -and $Config.PSObject.Properties['teMode']) { $mode = [string]$Config.teMode }
    # 网页没选模式（旧版网页、或该项被禁用）时什么都不做，
    # 交给提交前的 Complete-RequiredInputs 按节点声明的默认值补齐。
    if ([string]::IsNullOrWhiteSpace($mode)) { return }

    $info = Get-ComfyChoiceOptionsInfo $ComfyUrl 'TESpeedMiniMaxH3' 'mode'
    if (-not $info.Ok) {
        # 探测失败（ComfyUI 正在重启 / 读不到节点定义）：既不能写，也不要下结论。
        # 这里如果按「候选为空」处理，就会对着一个其实支持 mode 的节点打出「节点接口里没有 mode」——
        # 那是一句事实错误的话，还会把用户引向"去装/升级节点"这种无效操作。
        # 本次交给提交前的 Complete-RequiredInputs 兜底（它读同一份缓存，结论一致）。
        return
    }
    $supported = @($info.Options)
    if ($supported.Count -eq 0) {
        # 节点没有 mode 输入：standard 是它的固有行为，无需提示；选了非 standard 才提示。
        if ($mode -ne 'standard') {
            $message = "当前 TE-Speed 节点版本不支持加速模式选择（节点接口里没有 mode），已忽略「{0}」：" -f $mode
            Add-BuildWarning ($message + '该节点会按采样步数自行切换策略。安装 TE-Speed 3.5 及以上版本后本项才会生效。')
        }
        return
    }
    if ($supported -notcontains $mode) {
        Add-BuildWarning ("当前 TE-Speed 节点不认识加速模式「{0}」，本次已忽略；该节点可选：{1}。" -f $mode, ($supported -join ' / '))
        return
    }
    Set-InputValue $Workflow $NodeId 'mode' $mode
}

function Get-TeSpeedBypassReason {
    param([string]$Status)
    switch ($Status) {
        'incompatible' { return 'TE-Speed 与当前 MiniMaxH3Model._forward 运行时不兼容' }
        'schemaMismatch' { return 'TE-Speed 的 MODEL 接口不匹配' }
        'unavailable' { return '无法读取 TE-Speed 节点定义' }
        'missing' { return '未检测到 TE-SpeedMiniMaxH3 节点' }
        default { return '' }
    }
}

# 返回实际的模型来源。先判断旁路，再写参数，避免已删节点或模板默认值泄漏。
function Set-WorkflowTeSpeed {
    param($Workflow, $Config, $Capabilities, $ComfyUrl, [string]$NodeId, $ModelLink)
    $reason = Get-TeSpeedBypassReason $Capabilities.TEspeedStatus
    if ($Config.teEnabled -eq $false) { $reason = '已手动关闭 TE-Speed' }
    elseif (-not $reason -and (-not $Capabilities.TEspeed -or -not $Workflow.PSObject.Properties[$NodeId])) {
        $reason = Get-TeSpeedBypassReason 'missing'
    }
    if ($reason) {
        Remove-WorkflowNode $Workflow $NodeId
        Add-BuildWarning "$reason，本次已跳过加速，保持原采样步数。"
        return ,$ModelLink
    }
    Set-InputValue $Workflow $NodeId 'model' $ModelLink
    Set-InputValue $Workflow $NodeId 'processing_control_value' ([double]$Config.teControl)
    Set-InputValue $Workflow $NodeId 'processing_percent_1' ([double]$Config.tePercent1)
    Set-InputValue $Workflow $NodeId 'processing_percent_2' ([double]$Config.tePercent2)
    Set-TespeedMode $Workflow $NodeId $Config $ComfyUrl
    return ,@($NodeId, 0)
}

function Update-TeSpeedHistory {
    param([string]$ComfyUrl, [string]$PromptId, $Item)
    $key = "$ComfyUrl|$PromptId"
    $job = $script:TeSpeedJobs[$key]
    if (-not $job -or -not $Item.status) { return }
    if ($job.Confirmed) { return $true }
    $status = $Item.status
    $events = @(foreach ($event in $status.messages) { if ($event) { $event[0] } })
    if ($events -contains 'execution_interrupted') {
        $script:TeSpeedJobs.Remove($key)
        return
    }
    if (($status.completed -or $status.status_str -eq 'success') -and $events -notcontains 'execution_error' -and $status.status_str -ne 'error') {
        if ($script:TeSpeedRuntime[$ComfyUrl] -eq 'unknown') { Set-TeSpeedRuntime $ComfyUrl 'verified' }
        $script:TeSpeedJobs.Remove($key)
        return
    }
    foreach ($message in $status.messages) {
        if (-not $message -or $message[0] -ne 'execution_error') { continue }
        $detail = $message[1]
        if ([string]$detail.node_id -eq $job.SpeedId -and
            (-not $detail.node_type -or $detail.node_type -eq 'TESpeedMiniMaxH3') -and
            $detail.exception_message -match 'unsupported MiniMaxH3Model\._forward version\b') {
            Set-TeSpeedRuntime $ComfyUrl 'incompatible'
            $job.Confirmed = $true
            return $true
        }
    }
    if ($status.status_str -eq 'error' -or $events -contains 'execution_error') { $script:TeSpeedJobs.Remove($key) }
}

function Retry-WithoutTeSpeed {
    param([string]$ComfyUrl, [string]$PromptId)
    $job = $script:TeSpeedJobs["$ComfyUrl|$PromptId"]
    if (-not $job.Confirmed) { throw '没有可降级重试的 TE-Speed 任务。' }
    # 单线程 HTTP 循环，发出请求前消费快照。多标签页、重复轮询和超时均不能二次入队。
    if ($job.Result) { return $job.Result }
    if (-not $job.Workflow -or ((Get-Date) - $job.At).TotalHours -gt 12) {
        throw '自动重试已尝试或原任务已过期，请先查看 ComfyUI 队列。'
    }
    $workflow = $job.Workflow
    $job.Workflow = $null
    $modelLink = (Get-Node $workflow $job.SpeedId).inputs.model
    foreach ($node in $workflow.PSObject.Properties) {
        $inputModel = $node.Value.inputs.model
        if ($inputModel -is [array] -and $inputModel[0] -eq $job.SpeedId) {
            Set-InputValue $workflow $node.Name 'model' $modelLink
        }
    }
    Remove-WorkflowNode $workflow $job.SpeedId
    $job.Result = Submit-Workflow $workflow $ComfyUrl
    return $job.Result
}
