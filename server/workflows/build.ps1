# API 和本地保存的配置继续用文件名。磁盘路径一律由服务端登记表决定。
$script:WorkflowTemplates = [ordered]@{
    t2v      = 'minimaxH3文生视频基础加速流.json'
    i2v      = 'minimaxH3图生视频基础加速流.json'
    flf2v    = 'minimaxH3首尾帧视频基础加速流.json'
    ref2va   = 'minimaxh3全能参考(图片+视频+音频)+ai提示词生成+加速+Lora.json'
    director = 'minimaxH3长视频导演台加速流.json'
    seamless = 'minimaxH3无缝续接SeedHunter.json'
    qwen     = 'qwen-image-2.1.json'
}

function Read-WorkflowTemplate {
    param([string]$Mode, [string]$RequestedName)
    $name = $script:WorkflowTemplates[$Mode]
    $directory = Join-Path $root 'workflows'
    # 兼容单独保留旧全能参考模板的安装。仅这个固定文件名可以回读旧位置。
    $legacy = '图片+音频参考加速ai提示词工作流.json'
    if ($Mode -eq 'ref2va' -and $RequestedName -eq $legacy) {
        $name = $legacy
        if (-not (Test-Path -LiteralPath (Join-Path $directory $name) -PathType Leaf)) { $directory = $root }
    }
    if (-not $name -or ($PSBoundParameters.ContainsKey('RequestedName') -and $name -ne $RequestedName)) {
        throw '不允许使用指定的工作流文件。'
    }
    $file = Join-Path $directory $name
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "找不到工作流：$name" }
    $workflow = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    # 参考和导演台同时支持画布导出与 API 格式。
    if ($Mode -in @('ref2va','director') -and $workflow.PSObject.Properties['nodes']) {
        return Convert-UiWorkflowToApi $workflow
    }
    return $workflow
}

# MiniMax H3 的 length 必须落在 5 + 17n 上（节点 length 的 min=5、step=17）。
# 基础三模式（节点 105:107）与全能参考（节点 131/141）用最近值，Seed Hunter 按其原图向上取整。
$script:FrameExpression = 'max(5, 5 + round((a * 24 - 5) / 17) * 17)'

# 本次构建产生的降级提示（例如缺少 RTX 节点而跳过放大）。每次构建前清空，构建后随响应回给网页。
$script:BuildWarnings = @()

function Add-BuildWarning {
    # 记录本次构建的降级提示，最终由 /api/generate 放进响应里，网页会弹出提示。
    param([string]$Message)
    if ([string]::IsNullOrWhiteSpace($Message)) { return }
    if ($script:BuildWarnings -notcontains $Message) { $script:BuildWarnings += $Message }
}

function Normalize-AspectRatio {
    param([string]$Value)
    $aliases = @{
        '1:1' = '1:1 (Square)'
        '1:1 (Square)' = '1:1 (Square)'
        '2:3' = '2:3 (Portrait Photo)'
        '2:3 (Portrait)' = '2:3 (Portrait Photo)'
        '2:3 (Portrait Photo)' = '2:3 (Portrait Photo)'
        '3:2' = '3:2 (Photo)'
        '3:2 (Landscape)' = '3:2 (Photo)'
        '3:2 (Photo)' = '3:2 (Photo)'
        '3:4' = '3:4 (Portrait Standard)'
        '3:4 (Portrait Standard)' = '3:4 (Portrait Standard)'
        '4:3' = '4:3 (Standard)'
        '4:3 (Landscape Standard)' = '4:3 (Standard)'
        '4:3 (Standard)' = '4:3 (Standard)'
        '9:16' = '9:16 (Portrait Widescreen)'
        '9:16 (Portrait)' = '9:16 (Portrait Widescreen)'
        '9:16 (Portrait Widescreen)' = '9:16 (Portrait Widescreen)'
        '16:9' = '16:9 (Widescreen)'
        '16:9 (Landscape)' = '16:9 (Widescreen)'
        '16:9 (Widescreen)' = '16:9 (Widescreen)'
        '21:9' = '21:9 (Ultrawide)'
        '21:9 (Ultrawide)' = '21:9 (Ultrawide)'
    }
    $normalizedInput = if ($null -eq $Value) { '' } else { $Value.Trim() }
    if (-not $aliases.ContainsKey($normalizedInput)) {
        throw "不支持的画面比例：$normalizedInput"
    }
    return $aliases[$normalizedInput]
}

function Get-SafeMegapixels {
    param($Value)
    # ResolutionSelector 的 megapixels 有取值下界，且它是一条「数值输入」而不是连线，
    # ComfyUI 在提交时会直接校验。网页输入框留空 / 非数字时前端会回退默认值，
    # 但直连 API 的请求不受前端约束，因此服务端再做一次夹紧。
    #
    # 【踩坑记录】不要写成 [Math]::Max(0.1, [Math]::Min(4, $number))：
    # PowerShell 5.1 在函数作用域内解析 [Math]::Min(4, <double变量>) 时会选中 Int32 重载，
    # 把 double 直接截断成整数 —— 0.4 变 0、0.7 变 1（顶层作用域反而正常，所以极易漏测）。
    # 两个参数都显式转 [double] 才会走 Double 重载。详见开发文档「踩坑记录」。
    $fallback = 0.4
    try {
        if ($null -eq $Value) { return $fallback }
        $number = [double]$Value
        if ([double]::IsNaN($number) -or [double]::IsInfinity($number)) { return $fallback }
        if ($number -le 0) { return $fallback }
        return [Math]::Max([double]0.1, [Math]::Min([double]4, $number))
    } catch {
        return $fallback
    }
}

function Get-SafeSeed {
    param($Value)
    # ComfyUI 工作流节点这里最终按 Int64 接收种子；前端旧版可能生成超过 Int64 上限的 64 位无符号数。
    # 对缺失、负数、过大或无法解析的值回退到安全的非负种子，避免整次任务提交失败。
    $fallback = [int64]([DateTime]::UtcNow.Ticks % 2147483647)
    try {
        if ($null -eq $Value) { return $fallback }
        $decimal = [decimal]$Value
        $maxInt64 = [decimal][long]::MaxValue
        if ($decimal -lt 0 -or $decimal -gt $maxInt64) { return $fallback }
        return [int64]$decimal
    } catch {
        return $fallback
    }
}

function Build-Workflow {
    param($Config, [string]$ComfyUrl)
    # 每次构建都重置降级提示；能力探测结果按地址缓存 60 秒。
    $script:BuildWarnings = @()
    $capabilities = Get-ComfyCapabilities $ComfyUrl
    if ([string]$Config.steps -notmatch '^[1-9][0-9]{0,4}$' -or [int]$Config.steps -gt 10000) {
        throw '采样步数必须是 1 到 10000 之间的整数。'
    }
    # 关键节点缺失时给出明确原因（这些由较新版本 ComfyUI 内置，无法自动降级）。
    if ($Config.mode -in @('qwen-t2i','qwen-edit')) {
        return Build-QwenWorkflow $Config $ComfyUrl $capabilities
    }
    if ($Config.mode -eq 'seamless') {
        return Build-SeamlessWorkflow $Config $ComfyUrl $capabilities
    }
    $missingCore = @()
    $missingDirector = @()
    if ([string]$Config.mode -eq 'director') {
        # 只检查本次使用的 TimelineDirector 节点，避免一个分支缺失时阻断另一个。
        if (-not $capabilities.MiniMaxH3TimelinePlanner) { $missingDirector += 'MiniMaxH3TimelinePlanner' }
        if ($Config.directorHybrid) {
            if (-not $capabilities.MiniMaxH3TimelineEncoder) { $missingDirector += 'MiniMaxH3TimelineEncoder' }
        } elseif (-not $capabilities.MiniMaxH3FiniteSegmentSampler) { $missingDirector += 'MiniMaxH3FiniteSegmentSampler' }
    } elseif ([string]$Config.mode -eq 'ref2va') {
        if (-not $capabilities.MiniMaxH3ReferenceToVideo) { $missingCore += 'MiniMaxH3ReferenceToVideo' }
    } elseif (-not $capabilities.MiniMaxH3ImageToVideo) {
        $missingCore += 'MiniMaxH3ImageToVideo'
    }
    if (-not $capabilities.ResolutionSelector) { $missingCore += 'ResolutionSelector' }
    # ComfyMathExpression 只被三个基础模式的帧数表达式用到，导演台没有这个节点。
    if ([string]$Config.mode -ne 'director' -and -not $capabilities.ComfyMathExpression) { $missingCore += 'ComfyMathExpression' }
    if (-not $capabilities.CreateVideo) { $missingCore += 'CreateVideo' }
    # 五个工作流的输出节点都是官方内置的 SaveVideo，它是必需节点。
    if (-not $capabilities.SaveVideo) { $missingCore += 'SaveVideo' }
    if ($missingDirector.Count -gt 0) {
        throw "「长视频导演台」需要 ComfyUI-MiniMaxH3-TimelineDirector 节点包，当前缺少：$($missingDirector -join '、')。请安装该节点包（Songssx/ComfyUI-MiniMaxH3-TimelineDirector）并重启 ComfyUI 后重试。"
    }
    if ($missingCore.Count -gt 0) {
        throw "当前 ComfyUI 缺少必需节点：$($missingCore -join '、')。这些节点由较新版本 ComfyUI 内置（comfy_extras），请更新 ComfyUI 后重试（本项目在 0.34.5 上验证）。"
    }
    $workflow = Read-WorkflowTemplate $Config.mode $Config.workflowFile
    switch ($Config.mode) {
        'ref2va'   { return Build-ReferenceWorkflow $Config $workflow $ComfyUrl $capabilities }
        'director' { return Build-DirectorWorkflow $Config $workflow $ComfyUrl $capabilities }
    }
    return Build-BasicWorkflow $Config $workflow $ComfyUrl $capabilities
}

function Build-BasicWorkflow {
    param($Config, $Workflow, [string]$ComfyUrl, $Capabilities)
    $duration = [Math]::Max(1, [Math]::Min(15, [int]$Config.duration))
    Set-InputValue $workflow '105:111' 'value' $duration
    # MiniMax H3 接受 5 + 17n 帧。按 24fps 将秒数映射到最接近的合法帧数（公式见 $script:FrameExpression，
    # 全能参考模式共用同一份，避免同一个秒数在两种模式下算出不同时长）。
    Set-InputValue $workflow '105:107' 'expression' $script:FrameExpression
    # ResolutionSelector 的 COMBO 值必须逐字匹配。这里同时兼容旧版网页保存在 localStorage 中的名称。
    $aspectRatio = Normalize-AspectRatio ([string]$Config.aspectRatio)
    Set-InputValue $workflow '115' 'aspect_ratio' $aspectRatio
    Set-InputValue $workflow '115' 'megapixels' (Get-SafeMegapixels $Config.megapixels)
    Set-InputValue $workflow '105:6' 'unet_name' ([string]$Config.unet)
    Set-InputValue $workflow '105:13' 'clip_name' ([string]$Config.clip)
    Set-InputValue $workflow '105:11' 'vae_name' ([string]$Config.videoVae)
    Set-InputValue $workflow '105:24' 'vae_name' ([string]$Config.audioVae)
    Set-InputValue $workflow '105:9' 'steps' ([int]$Config.steps)
    Set-InputValue $workflow '105:15' 'noise_seed' (Get-SafeSeed $Config.seed)
    Set-InputValue $workflow '105:17' 'sampler_name' ([string]$Config.samplerName)

    if ($Config.firstFrame -and $workflow.PSObject.Properties['114']) {
        Set-InputValue $workflow '114' 'image' ([string]$Config.firstFrame)
    }
    if ($Config.lastFrame -and $workflow.PSObject.Properties['134']) {
        Set-InputValue $workflow '134' 'image' ([string]$Config.lastFrame)
    }

    # AI 提示词在提交视频前由独立接口生成并回填文本框，因此工作流始终接收最终文本。
    Set-InputValue $workflow '105:104' 'prompt' ([string]$Config.prompt)
    # ComfyUI 会校验并可能执行工作流中未连到最终输出的自定义节点。彻底移除 AI 节点，
    # 防止旧 JSON 里的 Agnes API 故障、无效 Key 或节点验证错误阻断视频生成。
    Remove-WorkflowNode $workflow '105:123'
    Remove-WorkflowNode $workflow '105:124'
    Remove-WorkflowNode $workflow '105:132'

    $chain = Set-WorkflowLoras $workflow $Config $capabilities '105:129' '105:6'
    $modelLink = Set-WorkflowTeSpeed $workflow $Config $capabilities $ComfyUrl '105:122' $chain.Model
    Set-InputValue $workflow '105:9' 'model' $modelLink
    Set-InputValue $workflow '105:16' 'model' $modelLink
    # 宽高已直连 115，去掉模板遗留且缺少 image 输入的尺寸支路。
    [void](Remove-OrphanLoader $workflow @('120','119'))

    # 普通三模式的工作流 JSON 内置了 easy cleanGpuUsed（105:130，接在 CreateVideo 之后），
    # 这里始终移除它并把保存节点接回 CreateVideo：工作流末尾清显存会在推理刚结束时执行，
    # 与紧接着从队列启动的下一个任务抢时序，导致下一个任务加载模型失败。显存清理统一改由
    # /api/generate 在"提交前且队列空闲"时调用 ComfyUI 官方 /free 接口完成。
    Remove-WorkflowNode $workflow '105:130'
    Set-InputValue $workflow '92' 'video' @('105:91', 0)
    # RTX 放大链从 CreateVideo 接入；统一走 Add-RtxUpscaleLink 处理能力判断与降级提示。
    # 未开启 RTX 时保持上面那条直连，不新增任何节点。
    $saveSource = '105:91'
    if ($Config.rtxUpscale) {
        $nextId = 1000
        foreach ($property in $workflow.PSObject.Properties) {
            try { $nextId = [Math]::Max($nextId, [int]$property.Name + 1) } catch {}
        }
        Set-InputValue $workflow '92' 'video' (Add-RtxUpscaleLink $workflow $saveSource $nextId $Config $capabilities)
    }
    return $workflow
}


# 预检和生成走同一条构建路径。调试允许没有真实模型，但仍需校验整个图的连线。
function Get-PreparedWorkflow {
    param($Config, [string]$ComfyUrl, [switch]$DebugOnly)
    if (-not $DebugOnly) { Assert-SelectedModelsExist $Config $ComfyUrl }
    $workflow = Build-Workflow $Config $ComfyUrl
    if ($workflow -is [array]) { throw '工作流构建结果含多余输出，已阻止提交。' }
    Complete-RequiredInputs $workflow $ComfyUrl
    Assert-WorkflowLinks $workflow
    return $workflow
}
