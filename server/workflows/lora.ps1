function Get-ActiveLoras {
    param($Loras)
    foreach ($lora in @($Loras)) {
        if ($null -eq $lora -or $lora.active -eq $false -or $lora.enabled -eq $false) { continue }
        if ([string]::IsNullOrWhiteSpace($lora.name) -or $null -eq $lora.strength) {
            throw '启用的 LoRA 缺少文件名或强度，请检查 LoRA 配置。'
        }
        $lora
    }
}

function Set-LoraManagerInputs {
    param($Workflow, [string]$NodeId, $Loras)
    $loraNode = Get-Node $Workflow $NodeId
    $loraText = @()
    $loraValues = @()
    foreach ($lora in (Get-ActiveLoras $Loras)) {
        $strength = [double]$lora.strength
        $name = [string]$lora.name
        $loraText += ('<lora:{0}:{1:0.00}>' -f $name, $strength)
        # 当前 LoraManager 的 API 执行代码不会读取 text，而是读取动态 loras.__value__ 输入。
        # 仅写 text 会让节点正常运行但实际不加载任何 LoRA。
        $loraValues += [pscustomobject]@{
            name = $name
            strength = $strength
            clipStrength = if ($null -ne $lora.clipStrength) { [double]$lora.clipStrength } else { $strength }
            active = $true
            expanded = $false
            selected = $true
            locked = $false
        }
    }
    Set-InputValue $Workflow $NodeId 'text' ($loraText -join ' ')
    if ($loraValues.Count -gt 0) {
        Set-InputValue $Workflow $NodeId 'loras' ([pscustomobject]@{ __value__ = @($loraValues) })
        # 部分工作流 JSON 会烘焙 lora_name 输入，LoRA 文件被移入子文件夹/重命名后会失效；
        # 仅当节点本来就有该输入时才同步成当前选中的名字，避免给节点塞多余输入。
        if ($loraNode.inputs.PSObject.Properties['lora_name']) {
            Set-InputValue $Workflow $NodeId 'lora_name' $loraValues[0].name
        }
    } elseif ($loraNode.inputs.PSObject.Properties['loras']) {
        $loraNode.inputs.PSObject.Properties.Remove('loras')
    }
    return $loraText
}

# 导演台与 Qwen 传入 ClipId，其余 H3 模式保持原 CLIP 直连。
function Set-WorkflowLoras {
    param($Workflow, $Config, $Capabilities, [string]$NodeId, [string]$UnetId, [string]$ClipId = '')
    $active = @(Get-ActiveLoras $Config.loras)
    $chain = [pscustomobject]@{ Model = @($UnetId, 0); Clip = @($ClipId, 0) }
    if (-not $active.Count) {
        Remove-WorkflowNode $Workflow $NodeId
        return $chain
    }
    if ($Config.loraLoader -ne 'official' -and $Capabilities.LoraManager) {
        Set-InputValue $Workflow $NodeId 'model' $chain.Model
        if ($ClipId) {
            Set-InputValue $Workflow $NodeId 'clip' $chain.Clip
            $chain.Clip = @($NodeId, 1)
        }
        [void](Set-LoraManagerInputs $Workflow $NodeId $active)
        $chain.Model = @($NodeId, 0)
        return $chain
    }

    $loader = if ($ClipId) { 'LoraLoader' } else { 'LoraLoaderModelOnly' }
    if (-not $Capabilities.$loader) {
        throw "无法加载已启用的 LoRA，缺少 $loader。请检查加载器或明确停用 LoRA 后重试。"
    }
    if ($Config.loraLoader -ne 'official') {
        Add-BuildWarning "LoRA Manager 不可用，已用官方 $loader 按原顺序加载 $($active.Count) 个 LoRA。"
    }
    Remove-WorkflowNode $Workflow $NodeId
    for ($i = 0; $i -lt $active.Count; $i++) {
        $lora = $active[$i]
        $id = if ($i -eq 0) { $NodeId } else { "$($NodeId)_lora_$i" }
        $inputs = [ordered]@{
            model = $chain.Model
            lora_name = [string]$lora.name
            strength_model = [double]$lora.strength
        }
        if ($ClipId) {
            $inputs.clip = $chain.Clip
            $inputs.strength_clip = if ($null -ne $lora.clipStrength) { [double]$lora.clipStrength } else { [double]$lora.strength }
            $chain.Clip = @($id, 1)
        }
        [void](Add-WorkflowNode $Workflow $id $loader $inputs)
        $chain.Model = @($id, 0)
    }
    return $chain
}
