function Get-Node {
    param($Workflow, [string]$Id)
    $property = $Workflow.PSObject.Properties[$Id]
    if (-not $property) { throw "工作流缺少节点 $Id" }
    return $property.Value
}

function Set-InputValue {
    param($Workflow, [string]$NodeId, [string]$InputName, $Value)
    $node = Get-Node $Workflow $NodeId
    if (-not $node.inputs) { $node | Add-Member -NotePropertyName inputs -NotePropertyValue ([pscustomobject]@{}) }
    $inputProperty = $node.inputs.PSObject.Properties[$InputName]
    if ($inputProperty) { $inputProperty.Value = $Value } else { $node.inputs | Add-Member -NotePropertyName $InputName -NotePropertyValue $Value }
}

function Remove-WorkflowNode {
    param($Workflow, [string]$NodeId)
    if ($Workflow.PSObject.Properties[$NodeId]) {
        $Workflow.PSObject.Properties.Remove($NodeId)
    }
}

# 移除「没有任何其他节点连线引用它」的孤立节点（含按指定方向级联）。
# 背景：全能参考工作流 JSON 里预置了 137/169(图片)、141(视频)、170(音频) 等加载节点，
# 用户没上传对应素材时，服务端只把聚合节点 136 上的 ref_* 端口摘掉，预置节点本身仍留在
# 提交内容里（值是空字符串）。ComfyUI 的可达性校验只从 output_node 反向递归，这些孤立节点
# 既不参与校验也不执行，功能上无害；但它们会白白占用请求体积，且在旧版工作流里曾把
# 用户本地的素材文件名原样带到请求体中。这里在摘掉端口后顺带清理掉，避免无用负载与信息暴露。
#
# 【安全约束】只允许在 $Allowed 白名单内删除，白名单之外的节点一律保留。
# 这是硬性护栏：视频链里 156(ImageResizeKJv2) 同时引用 171(ResolutionSelector)，
# 而 171 是聚合节点 136 的 width/height 来源；一旦越界删除 171，整个工作流会构建失败。
# 因此这里不做「智能推断」，只删除调用方显式点名的那几个节点。
function Remove-OrphanLoader {
    param($Workflow, [string[]]$Allowed = @())
    $removed = 0
    # 多轮扫描：删掉一个节点后，原本只被它引用的节点会变成新的孤立节点，需要再来一轮。
    # 最多循环 10 轮，避免异常数据导致死循环。
    for ($round = 0; $round -lt 10; $round++) {
        $changed = $false
        foreach ($nodeId in $Allowed) {
            if (-not $Workflow.PSObject.Properties[$nodeId]) { continue }
            # 仍被别的节点引用则保留（例如同一张参考图被多处复用）。
            $referenced = $false
            foreach ($property in $Workflow.PSObject.Properties) {
                if ($property.Name -eq $nodeId) { continue }
                $inputs = $property.Value.inputs
                if (-not $inputs) { continue }
                foreach ($input in $inputs.PSObject.Properties) {
                    $value = $input.Value
                    # 连线形如 @('137', 0)：第一个元素是上游节点 ID。
                    if ($value -is [System.Array] -and $value.Count -ge 1 -and [string]$value[0] -eq $nodeId) {
                        $referenced = $true
                        break
                    }
                }
                if ($referenced) { break }
            }
            if ($referenced) { continue }
            Remove-WorkflowNode $Workflow $nodeId
            $removed++
            $changed = $true
        }
        if (-not $changed) { break }
    }
    return $removed
}

function Convert-UiWorkflowToApi {
    param($UiWorkflow)
    $linkMap = @{}
    foreach ($link in @($UiWorkflow.links)) {
        if ($link.Count -ge 5) {
            $linkMap[[string]$link[0]] = @{ node = [string]$link[1]; slot = [int]$link[2] }
        }
    }
    $api = [ordered]@{}
    # 【节点的输入有两条来源，必须都取】
    # ComfyUI 0.4 导出的工作流里，`inputs` 数组**不一定包含 widget**：
    # 纯 widget、没有任何连线的节点（UNETLoader / CLIPLoader / BasicScheduler /
    # KSamplerSelect 等）的 `inputs` 干脆是空数组，它们的参数只存在于 `widgets_values_named`。
    # 只按 `inputs` 枚举的话，这些节点的参数会整个丢失（实测 BasicScheduler 的
    # scheduler="simple" 与 denoise=1 就是这么丢的，补默认值后会悄悄变成 normal）。
    # 所以分两步：① 按 inputs 的 link 建立连线；② 从 widgets_values_named 把
    # 「没有被连线覆盖」的参数逐个补上。两路合起来才等于节点的完整输入。
    # 旧版格式没有 widgets_values_named，退回按 inputs 声明顺序读 widgets_values 的位置法。
    #
    # 另外按名字取还有个附带好处：control_after_generate 这类「有值但没有同名输入」的
    # 前端专用 widget 不会再造成错位（位置法实测会把 "fixed" 塞进布尔输入 continue_audio_latent）。
    $uiOnlyNames = @('upload', 'audioUI', 'preview', 'control_after_generate', '__lm_autocomplete_meta_text')
    foreach ($node in @($UiWorkflow.nodes)) {
        $inputs = [ordered]@{}
        foreach ($input in @($node.inputs)) {
            if ($null -eq $input.link) { continue }
            $link = $linkMap[[string]$input.link]
            if ($link) { $inputs[[string]$input.name] = @($link.node, $link.slot) }
        }
        $named = $node.widgets_values_named
        if ($null -ne $named) {
            foreach ($property in $named.PSObject.Properties) {
                $name = [string]$property.Name
                if ($uiOnlyNames -contains $name) { continue }
                # 已被连线覆盖的输入以连线为准，不再写 widget 值。
                if ($inputs.Contains($name)) { continue }
                $inputs[$name] = $property.Value
            }
        } elseif ($null -ne $node.widgets_values) {
            $widgetIndex = 0
            $values = @($node.widgets_values)
            foreach ($input in @($node.inputs)) {
                if ($null -eq $input.widget) { continue }
                $name = [string]$input.name
                if ($widgetIndex -lt $values.Count -and $uiOnlyNames -notcontains $name -and -not $inputs.Contains($name)) {
                    $inputs[$name] = $values[$widgetIndex]
                }
                $widgetIndex++
            }
        }
        $api[[string]$node.id] = [pscustomobject]@{
            inputs = [pscustomobject]$inputs
            class_type = [string]$node.type
            _meta = [pscustomobject]@{ title = if ($node.title) { [string]$node.title } else { [string]$node.type } }
        }
    }
    return ($api | ConvertTo-Json -Depth 100 -Compress | ConvertFrom-Json)
}

function Add-WorkflowNode {
    param($Workflow, [string]$NodeId, [string]$ClassType, $Inputs)
    $node = [pscustomobject]@{ inputs = [pscustomobject]$Inputs; class_type = $ClassType; _meta = [pscustomobject]@{ title = $ClassType } }
    # PowerShell 5.1 会把数字节点 ID（如 8）当成 PSMemberTypes 枚举值。
    $Workflow | Add-Member -MemberType NoteProperty -Name $NodeId -Value $node
    return $node
}

function Remove-InputValue {
    param($Workflow, [string]$NodeId, [string]$InputName)
    $node = Get-Node $Workflow $NodeId
    if ($node.inputs.PSObject.Properties[$InputName]) { $node.inputs.PSObject.Properties.Remove($InputName) }
}

function Assert-WorkflowLinks {
    param($Workflow)
    if (-not $Workflow -or $Workflow -is [array]) { throw '工作流必须为单个 API 对象。' }
    foreach ($node in $Workflow.PSObject.Properties) {
        foreach ($field in $node.Value.inputs.PSObject.Properties) {
            $link = $field.Value
            if ($link -isnot [array]) { continue }
            # ComfyUI 将顶层数组视作连线。动态参数（如 loras）必须在 __value__ 中。
            if ($link.Count -ne 2 -or $link[0] -isnot [string] -or $link[1] -isnot [ValueType] -or
                [string]$link[1] -notmatch '^\d+$' -or -not $Workflow.PSObject.Properties[$link[0]]) {
                throw "工作流节点 $($node.Name).$($field.Name) 存在无效连线或悬空引用，已阻止提交。"
            }
        }
    }
}
