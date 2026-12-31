# Read the actual sampler path, not the requested options: bypassed or disconnected loaders must not count.
function Get-H3RenderInfo {
    param($Workflow, $Config)
    if ($Config.mode -eq 'director' -and $Config.directorHybrid -and $Workflow.'9'._meta.joinOnly) { return $Workflow.'9'._meta.joinOnly }
    $scheduler, $consumer, $source, $resolution = switch ($Config.mode) {
        'seamless' { '22:7', '125:14', '171:4', '22:9' }
        'ref2va'   { '124', '126', '127', '171' }
        'director' { '5', '8', '1', '18' }
        default    { '105:9', '105:16', '105:6', '115' }
    }
    $sampler = (Get-Node $Workflow $scheduler).inputs
    $link = $sampler.model
    if ($sampler.steps -ne $Config.steps -or ($link -join ',') -ne ((Get-Node $Workflow $consumer).inputs.model -join ',')) {
        throw '采样步数或模型连线与当前工作流不一致。'
    }
    $seen = @{}
    $loaded = @()
    $speed = $false
    $loader = $null
    while ($true) {
        if ($link -isnot [array] -or $link.Count -ne 2 -or $link[1] -ne 0) { throw 'H3 模型输入连线异常。' }
        $id = [string]$link[0]
        if ($id -eq $source) { break }
        if ($seen[$id]) { throw 'H3 模型连线存在循环。' }
        $seen[$id] = $true
        $node = Get-Node $Workflow $id
        if ($node.class_type -eq 'TESpeedMiniMaxH3') { $speed = $true }
        if ($node.class_type -eq 'Lora Loader (LoraManager)') {
            $loader = $node.class_type
            $loaded = @(Get-ActiveLoras $node.inputs.loras.__value__) + $loaded
        } elseif ($node.class_type -in @('LoraLoader','LoraLoaderModelOnly')) {
            $loader = $node.class_type
            $loaded = @([pscustomobject]@{ name=$node.inputs.lora_name; strength=$node.inputs.strength_model }) + $loaded
        }
        $link = $node.inputs.model
    }
    $selected = @(Get-ActiveLoras $Config.loras)
    if ($selected.Count -ne $loaded.Count) { throw '实际接入 H3 模型的 LoRA 数量与启用项不一致。' }
    for ($i=0; $i -lt $selected.Count; $i++) {
        if ($loaded[$i].name -cne $selected[$i].name -or [double]$loaded[$i].strength -ne [double]$selected[$i].strength) {
            throw "H3 第 $($i+1) 个 LoRA 的文件或强度与配置不一致。"
        }
    }
    $size = (Get-Node $Workflow $resolution).inputs
    $w, $h = ($size.aspect_ratio -split ' ')[0] -split ':'
    $m = [int]$size.multiple
    if (!$m -or !$w -or !$h) { throw '无法读取 H3 基础画幅。' }
    $scale = [Math]::Sqrt([double]$size.megapixels * 1024 * 1024 / ([double]$w * [double]$h))
    $seed = switch ($Config.mode) {
        'seamless' { $Workflow.'125:17'.inputs.noise_seed }
        'ref2va'   { $Workflow.'129'.inputs.noise_seed }
        'director' { if ($Workflow.'8'.class_type -eq 'BasicGuider') { Get-SafeSeed $Config.seed } else { $Workflow.'8'.inputs.seed } }
        default    { $Workflow.'105:15'.inputs.noise_seed }
    }
    return [ordered]@{
        seed=$seed; steps=$sampler.steps; teEnabled=$speed; loraLoader=$loader; loraCount=$loaded.Count
        baseWidth=[int]([Math]::Round([double]$w * $scale / $m) * $m)
        baseHeight=[int]([Math]::Round([double]$h * $scale / $m) * $m)
    }
}

# Count the inputs consumed by the final graph. A successful upload, or a path
# present only in the timeline's asset pool, is not proof of a shot binding.
function Get-H3ReferenceCounts {
    param($Workflow, $Config)
    if ($Config.mode -eq 'ref2va') {
        $expected = Get-RequestArray $Config 'referenceImages'
        $inputs = (Get-Node $Workflow '136').inputs
        $ports = @($inputs.PSObject.Properties.Name | Where-Object { $_ -like 'ref_images.ref_image_*' })
        if ($ports.Count -ne $expected.Count) { throw '全能参考的图片数量与输入不一致，已停止提交。' }
        for ($i=0; $i -lt $expected.Count; $i++) {
            $link = $inputs.("ref_images.ref_image_$i")
            $loader = Get-Node $Workflow $link[0]
            if ($loader.class_type -ne 'LoadImage' -or $link[1] -ne 0 -or $loader.inputs.image -cne $expected[$i]) {
                throw "全能参考的图 $($i+1) 未正确连接，已停止提交。"
            }
        }
        return ,@($expected.Count)
    }
    $pool = Get-RequestArray $Config 'directorImages'
    $shots = Get-RequestArray $Config 'directorSegments'
    $counts = @()
    if (-not $Config.directorHybrid) {
        $timeline = (Get-Node $Workflow '7').inputs.timeline_data | ConvertFrom-Json
        if ($timeline.segmentConfig.segments.Count -ne $shots.Count) { throw '导演台分镜数量与预检不一致。' }
    }
    for ($i=0; $i -lt $shots.Count; $i++) {
        $spec = $shots[$i]
        $segmentIndex = $i
        if ($Config.directorHybrid) {
            # Reused shots load a finished clip, not a new timeline.
            if ($spec.sourcePromptId) { $counts += -1; continue }
            $encoder = Get-Node $Workflow ('shot{0:00}_encode' -f ($i+1))
            $planner = Get-Node $Workflow $encoder.inputs.plan[0]
            $timeline = $planner.inputs.timeline_data | ConvertFrom-Json
            $segmentIndex = 0
        }
        $segment = $timeline.segmentConfig.segments[$segmentIndex]
        $expected = $pool
        if ($null -ne $spec.imageNames) {
            $expected = @(foreach ($name in $spec.imageNames) {
                $pool | Where-Object { [IO.Path]::GetFileName($_.file) -ceq $name }
            })
            if ($expected.Count -ne $spec.imageNames.Count) { throw "第 $($i+1) 镜缺少参考图，已停止提交。" }
            # Classic timelines keep the shared pool's order for selected assets.
            if (-not $Config.directorHybrid) { $expected = @($pool | Where-Object { $spec.imageNames -ccontains [IO.Path]::GetFileName($_.file) }) }
        }
        if (-not $segment -or $segment.images.Count -ne $expected.Count) {
            throw "第 $($i+1) 镜参考图数量与输入不一致，已停止提交。"
        }
        for ($j=0; $j -lt $expected.Count; $j++) {
            $asset = @($timeline.images | Where-Object { $_.id -ceq $segment.images[$j] })
            $path = ([string]$expected[$j].file).Replace('\','/').TrimStart('/')
            if ($asset.Count -ne 1 -or $asset[0].file -cne $path) {
                throw "第 $($i+1) 镜的图 $($j+1) 未正确绑定，已停止提交。"
            }
        }
        $counts += $expected.Count
    }
    return ,$counts
}

function Get-WorkflowSummary {
    param($Workflow, $Config, [string]$Comfy, [bool]$Preflight)
    if ($Config.mode -in @('qwen-t2i','qwen-edit')) {
        return Get-QwenWorkflowSummary $workflow $Config $preflight
    }
    if ($preflight) {
        # 复用同一次能力探测。可选节点已经在构建阶段旁路，只检查最终参与的节点。
        $present = $script:CapabilityCache[$comfy].Nodes
        $missing = @($workflow.PSObject.Properties | ForEach-Object { $_.Value.class_type } |
            Where-Object { -not $present.Contains($_) } | Sort-Object -Unique)
        if ($missing.Count) { throw "预检发现缺失节点：$($missing -join '、')" }
        $samplers = @(Get-ComfyChoiceOptions $comfy 'KSamplerSelect' 'sampler_name')
        if (-not $samplers.Count -or $samplers -cnotcontains $Config.samplerName) {
            throw '无法确认所选采样器，请检查 KSamplerSelect 的候选列表。'
        }
    }
    $nodeIds = @($workflow.PSObject.Properties.Name)
    $ref = $Config.mode -eq 'ref2va'
    $director = $Config.mode -eq 'director'
    $seamless = $Config.mode -eq 'seamless'
    $schedulerId, $consumerId, $samplerId, $speedId, $loraId = if ($ref) {
        '124', '126', '123', '168', '167'
    } elseif ($seamless) {
        '22:7', '125:14', '22:6', 'no-te', '554'
    } elseif ($director) {
        '5', '8', '6', '23', '20'
    } else {
        '105:9', '105:16', '105:17', '105:122', '105:129'
    }
    $hybrid = $director -and $Config.directorHybrid
    $joinOnly = $hybrid -and $workflow.'9'._meta.joinOnly
    $scheduler = if ($joinOnly) { $null } else { Get-Node $workflow $schedulerId }
    $speed = $workflow.$speedId
    $loader = $workflow.$loraId
    $debug = [ordered]@{
        nodeCount = $nodeIds.Count
        warnings = @($script:BuildWarnings)
        steps = if ($joinOnly) { $Config.steps } else { $scheduler.inputs.steps }
        scheduler = $scheduler.inputs.scheduler
        samplerName = if ($joinOnly) { $Config.samplerName } else { (Get-Node $workflow $samplerId).inputs.sampler_name }
        schedulerModel = $scheduler.inputs.model
        consumerModel = if ($joinOnly) { $null } else { (Get-Node $workflow $consumerId).inputs.model }
        teEnabled = [bool]$speed
        teControl = $speed.inputs.processing_control_value
        tePercent1 = $speed.inputs.processing_percent_1
        tePercent2 = $speed.inputs.processing_percent_2
        teMode = $speed.inputs.mode
        speedModel = $speed.inputs.model
        loraLoader = $loader.class_type
        loraText = if ($loader) { $loader.inputs.text } else { '(未启用 LoRA，节点已移除)' }
        loraValues = $loader.inputs.loras
        containsLoraMetadata = [bool]$loader.inputs.loras
        officialLoras = @($workflow.PSObject.Properties | Where-Object {
            $_.Value.class_type -in @('LoraLoaderModelOnly','LoraLoader')
        } | ForEach-Object { $_.Value.inputs })
    }
    if ($seamless) {
        $debug.seamless = Get-SeedHunterSummary $workflow $Config
    }
    if ($hybrid) {
        $debug.director = Get-HybridLayout $Config.directorHybrid @($Config.directorSegments)
        $debug.director.reused = @($Config.directorSegments | Where-Object { $_.sourcePromptId }).Count
        $debug.director.joinOnly = $joinOnly
        $debug.director.assembly = if ($workflow.'9'.class_type -eq 'ConcatenateVideo') { 'disk' } else { 'frames' }
        $debug.director.memoryGuardShots = @($workflow.PSObject.Properties | Where-Object { $_.Value.class_type -eq 'H3DirectorShotMemory' }).Count
    }
    if ($preflight) {
        # 只回传核验摘要，不排队、不清显存、不返回提示词或完整工作流。
        $info = Get-H3RenderInfo $workflow $Config
        $schedulers = @(Get-ComfyChoiceOptions $comfy 'BasicScheduler' 'scheduler')
        if (-not $joinOnly -and $schedulers -cnotcontains $debug.scheduler) {
            throw "本机 BasicScheduler 不支持或无法确认调度器 $($debug.scheduler)。"
        }
        $frames = if ($hybrid) {
            $debug.director.frames
        } elseif ($director) {
            [int][Math]::Round([double](Get-Node $workflow '7').inputs.generation_seconds * 24)
        } elseif ($seamless) {
            $workflow.'764'.inputs.length
        } else {
            Get-H3FrameCount ([Math]::Max(1, [Math]::Min(15, [int]$Config.duration)))
        }
        $plan = [ordered]@{
            preflightOnly = $true
            workflowFingerprint = Get-WorkflowFingerprint $workflow
            mode = $Config.mode
            nodeCount = $debug.nodeCount
            frames = $frames
            estimatedSeconds = [Math]::Round($frames / 24.0, 3)
            steps = $info.steps
            seed = $info.seed
            baseWidth = $info.baseWidth
            baseHeight = $info.baseHeight
            loraCount = $info.loraCount
            scheduler = $debug.scheduler
            samplerName = $debug.samplerName
            teEnabled = $info.teEnabled
            teStatus = $script:CapabilityCache[$comfy].Data.TEspeedStatus
            loraLoader = $info.loraLoader
            warnings = $debug.warnings
        }
        if ($seamless) { $plan.seamless = $debug.seamless }
        if ($hybrid) { $plan.director = $debug.director }
        if ($ref -or $director) { $plan.referenceCounts = Get-H3ReferenceCounts $workflow $Config }
        return $plan
    }
    if ($ref) {
        $reference = Get-Node $workflow '136'
        $debug.ref2va = $true
        $debug.prompt = $reference.inputs.prompt
        $debug.width = $reference.inputs.width
        $debug.height = $reference.inputs.height
        $debug.length = $reference.inputs.length
        $debug.referenceInputs = @($reference.inputs.PSObject.Properties.Name | Where-Object { $_ -like 'ref_*' })
        $debug.unet = (Get-Node $workflow '127').inputs.unet_name
        $debug.clip = (Get-Node $workflow '128').inputs.clip_name
        $debug.containsAiChatPrompt = $nodeIds -contains '165'
    } elseif (-not $director -and -not $seamless) {
        $debug.containsAiChatPrompt = $nodeIds -contains '105:123'
        $debug.containsOfficialTemplate = $nodeIds -contains '105:124'
        $debug.containsActionTemplate = $nodeIds -contains '105:132'
        $debug.finalPrompt = (Get-Node $workflow '105:104').inputs.prompt
        $debug.aspectRatio = (Get-Node $workflow '115').inputs.aspect_ratio
    }
    return $debug
}
