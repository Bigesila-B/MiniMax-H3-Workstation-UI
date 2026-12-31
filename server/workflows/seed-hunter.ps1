# Seed Hunter v3.7 / FoxFurEssence，本机 FL2VA 版的单次采样续接分支。
# 仅接收工作站上传得到的素材编号。原片路径、音轨判断和 ComfyUI 会话令牌不由网页提供。
$script:SeedHunterSources = [ordered]@{}
$script:SeedHunterRequestLimit = 200MB + 64KB # 留出 multipart 边界和头部

function Receive-SeedHunterVideo {
    param([string]$ComfyUrl, [byte[]]$Body, [string]$ContentType)
    if (-not $Body.Length -or $Body.Length -gt $script:SeedHunterRequestLimit -or $ContentType -notmatch '^multipart/form-data;') {
        throw '请上传不超过 200 MB 的视频文件。'
    }
    # 复用 PromptBuilder 原生上传：服务端用 PyAV 探测元数据，避免浏览器误把无声原片标成有音轨。
    $session = Invoke-Comfy 'GET' "$ComfyUrl/minimax_h3/token"
    if (-not $session.Success) { throw '未找到 MiniMax H3 原片上传接口，请检查 Fantastic MiniMaxH3 PromptBuilder 插件。' }
    $token = ([Text.Encoding]::UTF8.GetString($session.Bytes) | ConvertFrom-Json).token
    if (-not $token) { throw '无法初始化 MiniMax H3 原片上传。' }
    $upload = Invoke-Comfy 'POST' "$ComfyUrl/minimax_h3/upload" $Body $ContentType @{ 'X-MiniMaxH3-Token' = $token }
    if (-not $upload.Success) { throw "原片上传失败（HTTP $($upload.StatusCode)），请检查视频格式与 PromptBuilder 插件。" }
    $media = [Text.Encoding]::UTF8.GetString($upload.Bytes) | ConvertFrom-Json
    if ($media.kind -ne 'video' -or $media.file -notmatch '^minimax_h3/[^/\\:\[\]\x00-\x1f]+\.(mp4|mov|webm|mkv|m4v|avi|mpg|mpeg) \[input\]$' -or
        [int]$media.width -le 0 -or [int]$media.height -le 0 -or -not ([double]$media.duration -gt 0) -or $media.has_audio -isnot [bool]) {
        throw 'ComfyUI 无法确认原片的画幅、时长或音轨，请使用可解码的 MP4 视频。'
    }
    $id = [guid]::NewGuid().ToString('N')
    while ($script:SeedHunterSources.Count -ge 128) { $script:SeedHunterSources.RemoveAt(0) }
    $script:SeedHunterSources[$id] = @{ Comfy = $ComfyUrl; Media = $media }
    return [ordered]@{
        sourceId = $id; width = [int]$media.width; height = [int]$media.height
        duration = [double]$media.duration; hasAudio = $media.has_audio
    }
}

function Get-SeedHunterFrameCount {
    # v3.7 节点 22:24 向上取到 5+17n，区别于普通模式的就近取整。
    param([int]$Seconds)
    return [int](5 + 17 * [Math]::Ceiling(($Seconds * 24 - 5) / 17.0))
}

function Get-SeedHunterSpan {
    param($Options, $Media)
    $start = [double]$Options.start
    $end = if ($null -eq $Options.end) { [double]$Media.duration } else { [double]$Options.end }
    if ([double]::IsNaN($start) -or [double]::IsNaN($end) -or $start -lt 0 -or $end -le $start -or $end -gt [double]$Media.duration + 0.01) {
        throw '请检查原片的起止时间，结束位置必须晚于起点且在原片范围内。'
    }
    if (($end - $start) * 24 -lt [int]$Options.overlap + 1) {
        throw '选取的原片太短，请扩大选段或减少重叠帧数。'
    }
    return [pscustomobject]@{ Start = $start; End = $end; Seconds = $end - $start }
}

function Build-SeamlessWorkflow {
    param($Config, [string]$ComfyUrl, $Capabilities)
    $template = $script:WorkflowTemplates.seamless
    if ($Config.workflowFile -cne $template) { throw '无缝续接只允许使用工作站自带的 Seed Hunter 模板。' }
    $options = $Config.seamless
    $entry = $script:SeedHunterSources[[string]$Config.sourceId]
    if (-not $entry -or $entry.Comfy -ne $ComfyUrl) { throw '续接原片已失效或来自其他 ComfyUI，请重新选择原片。' }
    if ([string]$options.overlap -notin @('22','39','56') -or $options.output -cnotin @('full','overlap','new') -or
        $options.mask -cnotin @('ease_in','none') -or $options.audio -cnotin @('follow','mute') -or
        $options.scheduler -cnotin @('beta57','simple')) { throw '请检查续接模式的重叠帧、输出、衔接、声音和调度器选项。' }
    if ([string]$Config.duration -notmatch '^([1-9]|1[0-5])$') { throw '续接采样时长应为 1 至 15 秒的整数。' }
    if ([string]::IsNullOrWhiteSpace($Config.prompt)) { throw '请描述要续接的动作。' }
    if ($Config.teEnabled -or $Config.rtxUpscale) { throw 'Seed Hunter 采用单次采样，请关闭 TE-Speed 和 RTX 放大。' }
    if ([IO.Path]::GetFileName($Config.unet) -match 'ref2va') { throw '当前 Seed Hunter 模板使用 FL2VA，请切换到 MiniMax H3 FL2VA 主模型。' }
    $overlap = [int]$options.overlap
    $frames = Get-SeedHunterFrameCount $Config.duration
    $newFrames = $frames - $overlap
    if ($newFrames -le 0) { throw '采样时长必须大于重叠时长，请增加采样秒数或减少重叠帧。' }
    $media = $entry.Media
    $span = Get-SeedHunterSpan $options $media
    $present = $script:CapabilityCache[$ComfyUrl].Nodes
    $schedulers = @(Get-ComfyChoiceOptions $ComfyUrl 'BasicScheduler' 'scheduler')
    if ($schedulers -cnotcontains $options.scheduler) {
        throw "当前 BasicScheduler 不支持 $($options.scheduler)，请检查 beta57 兼容节点或手动选择可用的调度器。"
    }
    $workflow = Read-WorkflowTemplate 'seamless'
    Set-InputValue $workflow '171:4' 'unet_name' $Config.unet
    Set-InputValue $workflow '171:3' 'clip_name' $Config.clip
    Set-InputValue $workflow '171:2' 'vae_name' $Config.videoVae
    Set-InputValue $workflow '171:1' 'vae_name' $Config.audioVae
    $base = '171:4'
    if ($present.Contains('ModelAttentionBackend') -and
        @(Get-ComfyChoiceOptions $ComfyUrl 'ModelAttentionBackend' 'attention') -ccontains 'comfy kitchen attention') {
        $base = '196'
    }
    $model = (Set-WorkflowLoras $workflow $Config $Capabilities '554' $base).Model
    if ($options.sla) {
        if (-not $present.Contains('BlockSparseAttention')) { throw '缺少 BlockSparseAttention，关闭 SLA 后可继续。' }
        Set-InputValue $workflow '402' 'model' $model
        $model = @('402',0)
    }
    Set-InputValue $workflow '22:7' 'model' $model
    Set-InputValue $workflow '125:14' 'model' $model
    Set-InputValue $workflow '22:7' 'steps' ([int]$Config.steps)
    Set-InputValue $workflow '22:7' 'scheduler' $options.scheduler
    Set-InputValue $workflow '22:6' 'sampler_name' $Config.samplerName
    Set-InputValue $workflow '125:17' 'noise_seed' (Get-SafeSeed $Config.seed)
    $ratio = Normalize-AspectRatio $Config.aspectRatio
    $mp = Get-SafeMegapixels $Config.megapixels
    Set-InputValue $workflow '22:9' 'aspect_ratio' $ratio
    Set-InputValue $workflow '22:9' 'megapixels' $mp
    Set-InputValue $workflow '5' 'prompt' $Config.prompt
    Set-InputValue $workflow '5' 'length' $frames
    Set-InputValue $workflow '764' 'length' $frames

    # 音画一起按选段裁切。仅导出后两种片段时，只解码末尾所需的帧和少量时间戳余量。
    $withAudio = $options.audio -eq 'follow'
    $useGuide = $withAudio -and $media.has_audio
    $start = $span.Start
    if ($options.output -ne 'full') {
        # 在与完整导出相同的 24 fps 时间格上取尾段，避免因容器时长取整而移动音频采样点。
        $skip = [Math]::Max(0.0, [Math]::Floor($span.Seconds * 24) - $overlap - 24)
        $start += $skip / 24.0
    }
    $w, $h = ($ratio -split ' ')[0] -split ':'
    $scale = [Math]::Sqrt($mp * 1024 * 1024 / ([double]$w * [double]$h))
    $edge = [int]([Math]::Ceiling([Math]::Max([double]$w,[double]$h) * $scale / 32) * 32)
    $item = [ordered]@{
        kind = 'video'; file = $media.file; enabled = $true; has_audio = $useGuide
        audio_mode = 'paired'; resize = $edge
        trim = [ordered]@{ start = $start; end = $options.end }
    }
    Set-InputValue $workflow '416' 'media_state' (ConvertTo-Json -InputObject @($item) -Compress -Depth 6)
    # 由实际 24fps 解码帧数决定切点，不能用浏览器估计的秒数切片。
    Set-InputValue $workflow '782' 'expression' "max(0, a - $overlap)"
    Set-InputValue $workflow '747' 'length' $overlap
    Set-InputValue $workflow '772' 'overlap_frames' $overlap
    # 841 中的渐变及后续全白是逐帧纯色。H3ApplyEditMask 会在池化前扩到画布，
    # 直接用 1x1 时间遮罩，避免创建几百帧的 RGB 白底及一份额外的全尺寸遮罩。
    $whiteAt = if ($options.mask -eq 'none') { $overlap } else { $overlap - 1 }
    Set-InputValue $workflow '841:805' 'frames' $frames
    Set-InputValue $workflow '841:805' 'points_string' ("0:(0.0)," + [char]10 + "$($whiteAt):(1.0)")
    Set-InputValue $workflow '841:805' 'interpolation' $options.mask

    # 整片：原画面去掉重叠尾段再接采样结果。原声保留到原片结束，新增音频从重叠后开始。
    # 短音轨先补静音再按帧裁齐；无声原片不调用必须有音频输入的 AddGuide。
    if (-not $useGuide) {
        Set-InputValue $workflow '125:14' 'conditioning' @('5',0)
        Set-InputValue $workflow '814' 'audio' @('334',0)
    }
    Set-InputValue $workflow '825' 'duration' ($overlap / 24.0)
    Set-InputValue $workflow '815' 'start_index' ($overlap / 24.0)
    Set-InputValue $workflow '815' 'duration' ($newFrames / 24.0)
    if ($options.output -eq 'overlap') {
        Set-InputValue $workflow '130' 'images' @('259',0)
        Set-InputValue $workflow '815' 'start_index' 0.0
        Set-InputValue $workflow '815' 'duration' ($frames / 24.0)
        Set-InputValue $workflow '130' 'audio' @('815',0)
    } elseif ($options.output -eq 'new') {
        [void](Add-WorkflowNode $workflow '952' 'ImageFromBatch' ([ordered]@{
            image = @('259',0); batch_index = $overlap; length = $newFrames
        }))
        Set-InputValue $workflow '130' 'images' @('952',0)
        Set-InputValue $workflow '130' 'audio' @('815',0)
    }
    if (-not $withAudio) { Remove-InputValue $workflow '130' 'audio' }

    # 只发送最终输出可达的节点，避免旁路分支要求额外插件，或留下失效链接。
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push('34')
    $used = @{}
    while ($pending.Count) {
        $id = $pending.Pop()
        if ($used[$id]) { continue }
        $used[$id] = $true
        foreach ($field in (Get-Node $workflow $id).inputs.PSObject.Properties) {
            if ($field.Value -is [array]) { $pending.Push([string]$field.Value[0]) }
        }
    }
    foreach ($id in @($workflow.PSObject.Properties.Name)) {
        if (-not $used[$id]) { Remove-WorkflowNode $workflow $id }
    }
    $missing = @($workflow.PSObject.Properties | ForEach-Object { $_.Value.class_type } |
        Where-Object { -not $present.Contains($_) } | Sort-Object -Unique)
    if ($missing.Count) { throw "无缝续接缺少节点：$($missing -join '、')。请在环境自检中检查节点包。" }
    Assert-WorkflowLinks $workflow
    [void](Get-H3RenderInfo $workflow $Config)
    return $workflow
}

function Get-SeedHunterSummary {
    param($Workflow, $Config)
    $source = $script:SeedHunterSources[[string]$Config.sourceId].Media
    $span = Get-SeedHunterSpan $Config.seamless $source
    $overlap = $Workflow.'772'.inputs.overlap_frames
    $frames = $Workflow.'764'.inputs.length
    $output = switch ($Workflow.'130'.inputs.images[0]) {
        '368' { 'full' }
        '259' { 'overlap' }
        '952' { 'new' }
        default { throw '无法确认续接输出节点。' }
    }
    $seconds = switch ($output) {
        'full' { $span.Seconds + ($frames - $overlap) / 24.0 }
        'overlap' { $frames / 24.0 }
        'new' { ($frames - $overlap) / 24.0 }
    }
    return [ordered]@{
        output = $output; mask = $Workflow.'841:805'.inputs.interpolation
        overlap = $overlap; newFrames = $frames - $overlap; sla = [bool]$Workflow.'402'
        sourceAudio = $source.has_audio; audioGuide = [bool]$Workflow.'839'
        audioOutput = [bool]$Workflow.'130'.inputs.audio
        sourceSeconds = [Math]::Round($span.Seconds,3)
        outputSeconds = [Math]::Round($seconds,3)
    }
}
