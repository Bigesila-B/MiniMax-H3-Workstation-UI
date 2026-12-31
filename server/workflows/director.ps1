function Get-H3FrameCount {
    # 秒数 -> MiniMax H3 合法帧数（必须落在 5 + 17n 上）。
    # 与 $script:FrameExpression 是同一套公式，这里先算成整数，供导演台划分各分镜的帧范围。
    param([double]$Seconds)
    $steps = [Math]::Round(($Seconds * 24 - 5) / 17)
    if ($steps -lt 0) { $steps = 0 }
    return [int](5 + $steps * 17)
}

function Get-H3Overlap {
    # 相邻分镜之间的重叠帧数，复刻节点包 js/segment_windows.mjs 的 nearestOverlap。
    #
    # 候选集 = [0, 1] 再加上所有 5+17n（H3 的合法帧数梯度），筛掉超过上限的，
    # 最后挑出最接近目标值（默认 39）的那个。所以：
    #   * 段足够长时结果就是 39；
    #   * 段很短、上限不足 39 时会退到 22 / 5 / 1 / 0。
    # 比较用严格小于、初值取 0，与官方 reduce 的行为一致（等距时保留先出现的）。
    param([int]$Maximum, [int]$Target = 39)
    $candidates = New-Object System.Collections.Generic.List[int]
    $candidates.Add(0)
    $candidates.Add(1)
    $steps = [Math]::Max(0, [Math]::Floor(($Maximum - 5) / 17) + 1)
    for ($i = 0; $i -lt $steps; $i++) { $candidates.Add(5 + 17 * $i) }
    $best = 0
    foreach ($candidate in $candidates) {
        if ($candidate -gt $Maximum) { continue }
        if ([Math]::Abs($candidate - $Target) -lt [Math]::Abs($best - $Target)) { $best = $candidate }
    }
    return $best
}

function Build-DirectorWorkflow {
    # 「长视频导演台」（ComfyUI-MiniMaxH3-TimelineDirector · Songssx）构建。
    #
    # 它与其余四个模式最大的不同：提示词 / 参考图 / 分镜划分 / 二采超分设置
    # 全部塞在节点 7（MiniMaxH3TimelinePlanner）的 timeline_data 这一条 JSON 字符串里，
    # 而不是挂在普通节点的输入上。所以这里的主要工作是把网页表单重新组装成 timeline_data。
    #
    # 分镜帧范围的约定：每段各自取 5+17n 帧（单段生成必须满足这个约束），
    # 段与段之间按「绝对帧号」累加 —— 第 2 段从第 1 段的 endFrame 接着往下排。
    # 单段时结果与画布上手工导出的工作流完全一致（15 秒 -> 362 帧 -> 15.0833 秒）。
    param($Config, $Workflow, [string]$ComfyUrl, $Capabilities)

    # ---- 分段与提示词 ----
    # 语义照抄素材规划台（它的 globalPromptHint / globalPromptInactive 两条文案）：
    #   * 每一段提示词都为空  -> 「全局提示词」生效，并复用到每一段；
    #   * 只要有任何一段填了 -> 全局提示词不生效，且要求每一段都补齐。
    $globalPrompt = [string]$Config.directorGlobalPrompt
    $hybrid = $Config.directorHybrid
    if ($hybrid) { $layout = Get-HybridLayout $hybrid @($Config.directorSegments) }
    $segments = @()
    foreach ($item in @($Config.directorSegments)) {
        if (-not $item) { continue }
        $text = if ($item.PSObject.Properties['prompt']) { [string]$item.prompt } else { '' }
        if ($hybrid -and [string]::IsNullOrWhiteSpace($text)) { $text = $globalPrompt }
        $seconds = 5
        if ($item.PSObject.Properties['duration']) { $seconds = [int]$item.duration }
        # 该段引用哪些素材（按文件名）。这里必须区分两种"空"：
        #   null（字段为 null） = 未指定 -> 引用全部（"全选"时前端存的就是 null）
        #   数组（含空数组）    = 显式指定 -> 空数组表示这一段不引用任何同类素材，
        #                         素材规划台本身是允许的（官方用例里有 images:[] 只挂音频的段）。
        # 注意别用 @() 兜底把两者抹平：PowerShell 5.1 能区分（null 判为 $null，空数组是长度 0 的
        # Object[]），但比较时**必须把 $null 写在左边**，否则 -ne 会退化成「数组过滤」而不是标量比较。
        $imageNamesProperty = $item.PSObject.Properties['imageNames']
        $hasImageFilter = $false
        $imageNames = @()
        if ($imageNamesProperty -and ($null -ne $imageNamesProperty.Value)) {
            $hasImageFilter = $true
            $imageNames = @($imageNamesProperty.Value)
        }
        $audioNamesProperty = $item.PSObject.Properties['audioNames']
        $hasAudioFilter = $false
        $audioNames = @()
        if ($audioNamesProperty -and ($null -ne $audioNamesProperty.Value)) {
            $hasAudioFilter = $true
            $audioNames = @($audioNamesProperty.Value)
        }
        $segments += [pscustomobject]@{
            Prompt         = $text
            Duration       = [Math]::Max(1, [Math]::Min(15, $seconds))
            ImageNames     = $imageNames
            HasImageFilter = $hasImageFilter
            AudioNames     = $audioNames
            HasAudioFilter = $hasAudioFilter
        }
    }
    if ($segments.Count -eq 0) { throw '长视频导演台至少需要 1 个分段。' }

    $useGlobalPrompt = $true
    foreach ($segment in $segments) {
        if (-not [string]::IsNullOrWhiteSpace($segment.Prompt)) { $useGlobalPrompt = $false; break }
    }
    if ($useGlobalPrompt) {
        if ([string]::IsNullOrWhiteSpace($globalPrompt)) { throw '请填写「全局提示词」，或给每一段分别填写提示词。' }
        foreach ($segment in $segments) { $segment.Prompt = $globalPrompt }
    } else {
        for ($index = 0; $index -lt $segments.Count; $index++) {
            if ([string]::IsNullOrWhiteSpace($segments[$index].Prompt)) {
                throw ("第 {0} 段还没填提示词：要么把每段都补全，要么把所有分段的提示词清空、改用全局提示词。" -f ($index + 1))
            }
        }
    }

    # ---- 参考图：网页已上传到 minimax_h3_timeline_director/ 子目录，这里登记成 images[] ----
    $imageObjects = @()
    $imageIds = @()
    $imageIndex = 0
    foreach ($item in @($Config.directorImages)) {
        if (-not $item) { continue }
        $file = if ($item.PSObject.Properties['file']) { [string]$item.file } else { '' }
        $file = $file.Replace('\', '/').TrimStart('/')
        if ([string]::IsNullOrWhiteSpace($file)) { continue }
        $imageIndex++
        $id = 'ref{0}' -f $imageIndex
        $imageIds += $id
        $width = 0
        $height = 0
        if ($item.PSObject.Properties['width']) { $width = [int]$item.width }
        if ($item.PSObject.Properties['height']) { $height = [int]$item.height }
        $imageObjects += [pscustomobject]@{
            id     = $id
            file   = $file
            name   = [System.IO.Path]::GetFileName($file)
            width  = $width
            height = $height
        }
    }

    # ---- 参考视频 / 音频：登记进 videoClips[] 与 audios[]，再由分镜按 id 引用 ----
    # 字段结构取自节点包源码（Songssx/ComfyUI-MiniMaxH3-TimelineDirector）：
    #   * js/minimax_h3_timeline_director.js 导入视频时构造的对象是
    #     {id,file,name,start,duration,trimStart,sourceDuration,hasAudio,referenceMode,peaks,proxy}；
    #   * 同一文件加载音频时会补上 id 与 audioMode（"reference" | "locked"），且只要求存在 file；
    #   * segments[].images / segments[].audios 都是「id 字符串数组」，videoClips 则是全局的。
    $videoObjects = @()
    $videoIds = @()
    $videoIndex = 0
    foreach ($item in @($Config.directorVideos)) {
        if (-not $item) { continue }
        $file = if ($item.PSObject.Properties['file']) { [string]$item.file } else { '' }
        $file = $file.Replace('\', '/').TrimStart('/')
        if ([string]::IsNullOrWhiteSpace($file)) { continue }
        $videoIndex++
        $id = 'clip{0}' -f $videoIndex
        $videoIds += $id
        $seconds = 0.0
        if ($item.PSObject.Properties['duration']) { $seconds = [double]$item.duration }
        # 【必须保证 duration > 0 且 hasAudio 不为 false】
        # 节点侧 minimax_h3_finite_segments.py 对 videoClips 有两道硬过滤：
        #     clip.get("file") and clip.get("hasAudio", True) is not False
        #     and float(clip.get("duration") or 0.0) > 0.0
        # 即：hasAudio=false 的视频、以及时长读不出来（0 或缺失）的视频都会被【静默丢弃】——
        # 界面上传了却完全不参与生成，而且没有任何报错。所以这里宁可兜底也不能留 0。
        # 兜底 5 秒与节点侧 JS 归一化的 num(c.duration, 5) 默认值一致。
        if ($seconds -le 0) { $seconds = 5 }
        $videoObjects += [pscustomobject]@{
            id             = $id
            file           = $file
            name           = [System.IO.Path]::GetFileName($file)
            start          = 0
            duration       = $seconds
            trimStart      = 0
            sourceDuration = $seconds
            # 官方网页的归一化是 c.hasAudio !== false（默认 true），这里必须跟随默认值：
            # 给 false 会让整条参考视频被过滤掉。
            hasAudio       = $true
            referenceMode  = 'guide'
            peaks          = @()
            proxy          = ''
        }
    }

    $audioObjects = @()
    $audioIds = @()
    $audioIndex = 0
    foreach ($item in @($Config.directorAudios)) {
        if (-not $item) { continue }
        $file = if ($item.PSObject.Properties['file']) { [string]$item.file } else { '' }
        $file = $file.Replace('\', '/').TrimStart('/')
        if ([string]::IsNullOrWhiteSpace($file)) { continue }
        $audioIndex++
        $id = 'audio{0}' -f $audioIndex
        $audioIds += $id
        $seconds = 0.0
        if ($item.PSObject.Properties['duration']) { $seconds = [double]$item.duration }
        $audioObjects += [pscustomobject]@{
            id        = $id
            file      = $file
            name      = [System.IO.Path]::GetFileName($file)
            duration  = $seconds
            audioMode = 'reference'
        }
    }

    # ---- 帧范围：与节点包 js/segment_windows.mjs 的 createWindows 保持同一几何 ----
    # 每段各自取 5+17n 帧；**相邻两段默认重叠 39 帧**，首段仍从 0 开始。
    #
    # 为什么是 39：官方 createWindows 里 overlap 的默认值就是这个字面量，并且会用
    # nearestOverlap 把它吸附到 [0, 1, 5, 22, 39, 56, ...] 中「不超过
    # min(本段帧数, 上段帧数) - 1」的最接近值 —— 段很短时重叠会随之变小。
    # 三处佐证（均取自节点包源码，非推断）：
    #   * 官方单测 tests/segment_windows.test.mjs：createWindows([],4,243) 的
    #     startFrame = [0, 204, 408, 612]，步长 204 = 243 - 39；
    #   * 官方示例工作流 example_workflows/…导演台工作流.json 里两段是 {0,192}
    #     与 {153,396}，192 - 153 = 39；
    #   * editWindow() 的注释明确要求 "preserve existing seam overlaps"。
    # 这段重叠是跨段承接用的。早先按「无缝累加」实现（上一段 endFrame 直接当下一段
    # 起点），会让成片比官方长、且段边界缺少承接区间，故改回官方几何。
    $segmentLengths = @()
    foreach ($segment in $segments) { $segmentLengths += (Get-H3FrameCount $segment.Duration) }

    $segmentObjects = @()
    $lastFrame = 0
    for ($index = 0; $index -lt $segments.Count; $index++) {
        $segment = $segments[$index]
        $frames = $segmentLengths[$index]
        if ($index -eq 0) {
            $startFrame = 0
        } else {
            # 重叠上限 = min(本段, 上段) - 1；理论上限为负时按 0 处理（不重叠且不可后移）。
            $overlapLimit = [Math]::Min($frames, $segmentLengths[$index - 1]) - 1
            $overlap = if ($overlapLimit -ge 0) { Get-H3Overlap $overlapLimit } else { 0 }
            $startFrame = $lastFrame - $overlap
        }
        # 本段引用的素材：没指定过（null）就引用全部；指定过（哪怕是空数组）就按名单挑，
        # 空名单即"这一段不引用任何同类素材"。
        $segmentImageIds = @()
        foreach ($image in $imageObjects) {
            if (-not $segment.HasImageFilter) { $segmentImageIds += $image.id; continue }
            if ($segment.ImageNames -contains $image.name) { $segmentImageIds += $image.id }
        }
        $segmentAudioIds = @()
        foreach ($audio in $audioObjects) {
            if (-not $segment.HasAudioFilter) { $segmentAudioIds += $audio.id; continue }
            if ($segment.AudioNames -contains $audio.name) { $segmentAudioIds += $audio.id }
        }
        $segmentObjects += [pscustomobject]@{
            images     = @($segmentImageIds)
            audios     = @($segmentAudioIds)
            prompt     = $segment.Prompt
            startFrame = $startFrame
            endFrame   = $startFrame + $frames
        }
        $lastFrame = $startFrame + $frames
    }
    # 成片总长 = 最后一段的结束帧（段间重叠已经体现为总长的减少）。
    $totalSeconds = [Math]::Round($lastFrame / 24.0, 6)

    # ---- 二采超分（secondPass） ----
    $secondPass = $true
    if ($null -ne $Config.directorSecondPass) { $secondPass = [bool]$Config.directorSecondPass }
    $secondPassModel = [string]$Config.directorSecondPassModel
    if ([string]::IsNullOrWhiteSpace($secondPassModel)) { $secondPassModel = 'minimax_h3_latent_upscaler_3d_bf16.safetensors' }
    $highSteps = 2
    if ($null -ne $Config.directorSecondPassSteps) { $highSteps = [int]$Config.directorSecondPassSteps }
    $highSteps = [Math]::Max(1, [Math]::Min(10, $highSteps))

    $timeline = [ordered]@{
        version             = 9
        fps                 = 24
        globalPrompt        = $globalPrompt
        secondPass          = $secondPass
        secondPassModel     = $secondPassModel
        secondPassHighSteps = $highSteps
        selection           = [ordered]@{ start = 0; duration = $totalSeconds }
        videoAudioEnabled   = $true
        videoClips          = @($videoObjects)
        images              = @($imageObjects)
        audios              = @($audioObjects)
        segmentConfig       = [ordered]@{
            count       = $segmentObjects.Count
            activeIndex = 0
            mode        = 'timeline'
            segments    = @($segmentObjects)
        }
    }
    Set-InputValue $Workflow '7' 'timeline_data' ($timeline | ConvertTo-Json -Depth 20 -Compress)
    Set-InputValue $Workflow '7' 'generation_seconds' $totalSeconds

    # ---- 常规参数 ----
    Set-InputValue $Workflow '18' 'aspect_ratio' (Normalize-AspectRatio ([string]$Config.aspectRatio))
    Set-InputValue $Workflow '18' 'megapixels' (Get-SafeMegapixels $Config.megapixels)
    Set-InputValue $Workflow '1' 'unet_name' ([string]$Config.unet)
    Set-InputValue $Workflow '2' 'clip_name' ([string]$Config.clip)
    Set-InputValue $Workflow '3' 'vae_name' ([string]$Config.videoVae)
    Set-InputValue $Workflow '4' 'vae_name' ([string]$Config.audioVae)
    Set-InputValue $Workflow '5' 'steps' ([int]$Config.steps)
    Set-InputValue $Workflow '6' 'sampler_name' ([string]$Config.samplerName)
    Set-InputValue $Workflow '8' 'seed' (Get-SafeSeed $Config.seed)

    # 模型和 CLIP 分开接线。按模板顺序逐个加入可用的可选节点。
    $chain = Set-WorkflowLoras $Workflow $Config $Capabilities '20' '1' '2'
    Set-InputValue $Workflow '8' 'clip' $chain.Clip
    $source = $chain.Model
    $modelChain = @(
        [pscustomobject]@{ Id = '32'; Name = 'MiniMaxLowVRAMAttention' }
        [pscustomobject]@{ Id = '33'; Name = 'MiniMaxChunkFeedForward' }
        [pscustomobject]@{ Id = '23'; Name = 'TEspeed' }
        [pscustomobject]@{ Id = '17'; Name = 'SageAttentionKJ' }
    )
    foreach ($link in $modelChain) {
        if ($link.Id -eq '23') {
            $source = Set-WorkflowTeSpeed $Workflow $Config $Capabilities $ComfyUrl '23' $source
        } elseif ($Capabilities.($link.Name)) {
            Set-InputValue $Workflow $link.Id 'model' $source
            $source = @($link.Id, 0)
        } else {
            Remove-WorkflowNode $Workflow $link.Id
            Add-BuildWarning "导演台已跳过缺失的可选节点 $($link.Name)。"
        }
    }
    Set-InputValue $Workflow '5' 'model' $source
    Set-InputValue $Workflow '8' 'model' $source

    # 模板 30 的 extra_steps=1 会把 8 步变成 9 步。二采超分仍由 timeline_data 独立控制。
    Remove-WorkflowNode $Workflow '30'
    Set-InputValue $Workflow '8' 'sigmas' @('5', 0)

    if ($hybrid) {
        Set-HybridDirectorGraph $Workflow $Config $ComfyUrl $timeline $layout
    }
    # RTX 放大只处理完整影片，分镜保存为基础画幅。
    # 直接复用同一个统一接入点把它插在两者之间；未开启放大（或没装节点包）时原样返回
    # CreateVideo 的连线，走的是和以前完全一样的直连路径。
    $nextId = 1000
    foreach ($property in $Workflow.PSObject.Properties) {
        try { $nextId = [Math]::Max($nextId, [int]$property.Name + 1) } catch {}
    }
    $finalVideoLink = Add-RtxUpscaleLink $Workflow '9' $nextId $Config $Capabilities
    Set-InputValue $Workflow '10' 'video' $finalVideoLink
    if ($hybrid) {
        Assert-WorkflowLinks $Workflow
        $present = $script:CapabilityCache[$ComfyUrl].Nodes
        $missing = @($Workflow.PSObject.Properties | ForEach-Object { $_.Value.class_type } |
            Where-Object { -not $present.Contains($_) } | Sort-Object -Unique)
        if ($missing.Count) { throw "混合导演台缺少节点：$($missing -join '、')。请检查导演台、Seed Hunter 和 ComfyUI 节点。" }
    }

    return $Workflow
}
