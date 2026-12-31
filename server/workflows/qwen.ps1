# Qwen Image 2.1 基础流。模板保留原子图 ID，输入图片、提示词和 LoRA 均来自本次配置。
function Build-QwenWorkflow {
    param($Config, [string]$ComfyUrl, $Capabilities)
    $nodes = $script:CapabilityCache[$ComfyUrl].Nodes
    $workflow = Read-WorkflowTemplate 'qwen'
    $edit = $Config.mode -eq 'qwen-edit'
    if ($Config.loraLoader -and $Config.loraLoader -notin @('auto','official')) { throw '请检查 Qwen LoRA 加载器。' }
    if ($null -ne $Config.referenceImages -and $Config.referenceImages -isnot [array]) { throw '参考图须按顺序传入数组。' }
    $images = @($Config.referenceImages)
    if ($null -eq $Config.referenceImages) { $images = @() }
    if (($edit -and !$images.Count) -or (!$edit -and $images.Count) -or $images.Count -gt 16) {
        throw 'Qwen 图片编辑需要 1 至 16 张参考图，文生图不接收参考图。'
    }
    if ($Config.prompt -isnot [string] -or [string]::IsNullOrWhiteSpace($Config.prompt) -or
        ($null -ne $Config.negativePrompt -and $Config.negativePrompt -isnot [string]) -or
        $Config.prompt.Length -gt 12000 -or ([string]$Config.negativePrompt).Length -gt 12000) {
        throw '请填写图片提示词。正面和负面提示词各限 12000 个字符。'
    }
    if ([string]$Config.seed -notmatch '^\d{1,16}$' -or [long]$Config.seed -gt 9007199254740991) {
        throw '种子必须是 0 到 9007199254740991 之间的整数。'
    }
    if ($null -eq $Config.cfg -or !([double]$Config.cfg -ge 0) -or [double]$Config.cfg -gt 100 -or
        !([double]$Config.megapixels -ge 0.1) -or [double]$Config.megapixels -gt 16 -or
        [string]$Config.resolution -notmatch '^\d{1,4}$' -or [int]$Config.resolution -gt 4096 -or [int]$Config.resolution % 32) {
        throw '检查 CFG（0–100）、百万像素（0.1–16）和参考分辨率（0–4096，32 的倍数）。'
    }
    if ($Config.sizeMode -notin @('custom','reference') -or (!$edit -and $Config.sizeMode -eq 'reference')) {
        throw '仅图片编辑可跟随首张参考图的尺寸。'
    }
    if ($Config.cacheDevice -cnotin @('auto','gpu','cpu','off') -or $Config.cacheDtype -cnotin @('default','int8','int4')) {
        throw '请检查 Qwen 缓存设置。'
    }
    foreach ($lora in (Get-ActiveLoras $Config.loras)) {
        foreach ($strength in @($lora.strength, $lora.clipStrength)) {
            if ($null -ne $strength -and !([double]$strength -ge -4 -and [double]$strength -le 4)) {
                throw 'Qwen LoRA 的模型和 CLIP 强度均应在 -4 到 4 之间。'
            }
        }
    }
    if (@(Get-ComfyChoiceOptions $ComfyUrl 'KSampler' 'sampler_name') -cnotcontains $Config.samplerName -or
        @(Get-ComfyChoiceOptions $ComfyUrl 'KSampler' 'scheduler') -cnotcontains $Config.scheduler) {
        throw '本机 KSampler 不支持所选采样器或调度器，请重新扫描模型。'
    }
    if (@(Get-ComfyChoiceOptions $ComfyUrl 'ResolutionSelector' 'aspect_ratio') -cnotcontains $Config.aspectRatio) {
        throw '本机 ResolutionSelector 不支持该画幅，请重新选择。'
    }

    Set-InputValue $workflow '459:451' 'unet_name' ([string]$Config.unet)
    Set-InputValue $workflow '459:453' 'clip_name' ([string]$Config.clip)
    Set-InputValue $workflow '459:454' 'vae_name' ([string]$Config.vae)
    $chain = Set-WorkflowLoras $workflow $Config $Capabilities '459:479' '459:451' '459:453'
    Set-InputValue $workflow '459:474' 'clip' $chain.Clip
    Set-InputValue $workflow '459:474' 'prompt' ([string]$Config.prompt)
    Set-InputValue $workflow '459:474' 'negative_prompt' ([string]$Config.negativePrompt)
    Set-InputValue $workflow '459:474' 'resolution' ([int]$Config.resolution)
    Set-InputValue $workflow '459:469' 'model' $chain.Model
    Set-InputValue $workflow '459:469' 'device' ([string]$Config.cacheDevice)
    Set-InputValue $workflow '459:469' 'dtype' ([string]$Config.cacheDtype)
    Set-InputValue $workflow '13' 'aspect_ratio' ([string]$Config.aspectRatio)
    Set-InputValue $workflow '13' 'megapixels' ([double]$Config.megapixels)
    Set-InputValue $workflow '459:468' 'switch' ($Config.sizeMode -eq 'custom')
    Set-InputValue $workflow '459:458' 'steps' ([int]$Config.steps)
    Set-InputValue $workflow '459:458' 'seed' ([long]$Config.seed)
    Set-InputValue $workflow '459:458' 'cfg' ([double]$Config.cfg)
    Set-InputValue $workflow '459:458' 'sampler_name' ([string]$Config.samplerName)
    Set-InputValue $workflow '459:458' 'scheduler' ([string]$Config.scheduler)

    if (!$edit) {
        Remove-InputValue $workflow '459:474' 'images.image_1'
        Remove-WorkflowNode $workflow '470'
    }
    if (!$edit -or !$nodes.Contains('ImageCompare')) { Remove-WorkflowNode $workflow '472' }
    for ($i = 0; $i -lt $images.Count; $i++) {
        $name = $images[$i]
        if ($name -isnot [string] -or $name -match '(^[\\/]|[\\/]$|[:\x00-\x1f]|(^|[\\/])\.\.?([\\/]|$))' -or
            $name -notmatch '\.(png|jpe?g|webp)$') { throw "第 $($i+1) 张参考图的文件名或格式无效。" }
        if ($i -eq 0) {
            Set-InputValue $workflow '470' 'image' $name
        } else {
            $id = "470_$($i+1)"
            [void](Add-WorkflowNode $workflow $id 'LoadImage' @{ image = $name })
            Set-InputValue $workflow '459:474' "images.image_$($i+1)" @($id, 0)
        }
    }
    $missing = @($workflow.PSObject.Properties | ForEach-Object { $_.Value.class_type } |
        Where-Object { !$nodes.Contains($_) } | Sort-Object -Unique)
    if ($missing.Count) { throw "Qwen Image 2.1 缺少节点：$($missing -join '、')" }
    Assert-WorkflowLinks $workflow
    if ((Get-QwenLoadedLoraCount $workflow) -ne @(Get-ActiveLoras $Config.loras).Count) {
        throw 'Qwen 生效的 LoRA 数量与启用的配置不符，已停止提交。'
    }
    return $workflow
}

# 从最终模型链和 CLIP 链读取实际生效的 LoRA，避免只回显请求中的条数。
function Get-QwenLoadedLoraCount {
    param($Workflow)
    $model = $Workflow.'459:469'.inputs.model
    $clip = $Workflow.'459:474'.inputs.clip
    $count = 0
    $seen = @{}
    while ($model[0] -ne '459:451') {
        $id = [string]$model[0]
        if ($seen[$id] -or $model[1] -ne 0 -or $clip[0] -ne $id -or $clip[1] -ne 1) {
            throw 'Qwen LoRA 的模型或 CLIP 连线异常。'
        }
        $seen[$id] = $true
        $item = $Workflow.$id
        if ($item.class_type -eq 'Lora Loader (LoraManager)') {
            $count += @(Get-ActiveLoras $item.inputs.loras.__value__).Count
        } elseif ($item.class_type -eq 'LoraLoader') {
            $count++
        } else { throw 'Qwen LoRA 模型链包含意外节点。' }
        $model = $item.inputs.model
        $clip = $item.inputs.clip
    }
    if ($model[1] -ne 0 -or $clip[0] -ne '459:453' -or $clip[1] -ne 0) { throw 'Qwen 主模型和文本编码器连线异常。' }
    return $count
}

function Get-QwenWorkflowSummary {
    param($Workflow, $Config, [bool]$Preflight)
    $sampler = $Workflow.'459:458'.inputs
    $loader = $Workflow.'459:479'
    return [ordered]@{
        preflightOnly = $Preflight
        workflowFingerprint = Get-WorkflowFingerprint $Workflow
        mode = $Config.mode
        nodeCount = @($Workflow.PSObject.Properties).Count
        steps = $sampler.steps
        samplerName = $sampler.sampler_name
        scheduler = $sampler.scheduler
        cfg = $sampler.cfg
        seed = $sampler.seed
        sizeMode = if ($Workflow.'459:468'.inputs.switch) { 'custom' } else { 'reference' }
        imageCount = @($Workflow.PSObject.Properties | Where-Object { $_.Value.class_type -eq 'LoadImage' }).Count
        loraLoader = $loader.class_type
        loraCount = Get-QwenLoadedLoraCount $Workflow
        warnings = @($script:BuildWarnings)
    }
}
