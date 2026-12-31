function Build-ReferenceWorkflow {
    param($Config, $Workflow, [string]$ComfyUrl, $Capabilities)
    if (-not $Capabilities) { $Capabilities = Get-ComfyCapabilities $ComfyUrl }
    # 新版全能参考工作流是 API 格式，节点 ID 与旧版不同；这里集中做参数注入，UI 不需要变化。
    $referenceNode = '136'
    $unetNode = '127'
    $clipNode = '128'
    $videoVaeNode = '119'
    $audioVaeNode = '120'
    $noiseNode = '129'
    $durationNode = '132'
    $resolutionNode = '171'
    $samplerNode = '123'
    $schedulerNode = '124'
    $loraNodeId = '167'
    $speedNode = '168'

    Set-InputValue $Workflow $unetNode 'unet_name' ([string]$Config.unet)
    Set-InputValue $Workflow $clipNode 'clip_name' ([string]$Config.clip)
    Set-InputValue $Workflow $videoVaeNode 'vae_name' ([string]$Config.videoVae)
    Set-InputValue $Workflow $audioVaeNode 'vae_name' ([string]$Config.audioVae)
    # 时长夹紧到 1-15 秒（与基础三模式的处理一致），否则直连 API 可以传任意值：
    # 因为 length 是一条连线，ComfyUI 的校验期看不到它的数值，超大时长会直接入队。
    # 帧数换算也必须与基础三模式共用同一个公式：此前这里沿用了工作流 JSON 里烘焙的旧公式
    # （向上取整到下一个 5+17n），而基础模式用的是"四舍五入到最近的 5+17n"，
    # 结果同一个秒数在两种模式下最多差 17 帧（0.71 秒），例如 6 秒分别是 158 帧与 141 帧。
    $duration = [Math]::Max(1, [Math]::Min(15, [int]$Config.duration))
    Set-InputValue $Workflow $durationNode 'value' ([double]$duration)
    Set-InputValue $Workflow '131' 'expression' $script:FrameExpression
    Set-InputValue $Workflow $noiseNode 'noise_seed' (Get-SafeSeed $Config.seed)

    # Ref2VA 使用独立的 BasicScheduler / KSamplerSelect 节点，不能复用普通模式的 105:* 节点。
    # 之前 UI 虽然提交了 steps、samplerName 和 TE-Speed 参数，但这里没有注入，导致实际始终按
    # JSON 默认的 4 步运行，也是 UI 速度异常快、改步数无明显效果的直接原因。
    Set-InputValue $Workflow $schedulerNode 'steps' ([int]$Config.steps)
    Set-InputValue $Workflow $samplerNode 'sampler_name' ([string]$Config.samplerName)
    $aspectRatio = Normalize-AspectRatio ([string]$Config.aspectRatio)
    Set-InputValue $Workflow $resolutionNode 'aspect_ratio' $aspectRatio
    Set-InputValue $Workflow $resolutionNode 'megapixels' (Get-SafeMegapixels $Config.megapixels)

    Set-InputValue $Workflow $referenceNode 'prompt' ([string]$Config.prompt)
    Set-InputValue $Workflow $referenceNode 'length' @('131', 1)
    Set-InputValue $Workflow $referenceNode 'width' @($resolutionNode, 0)
    Set-InputValue $Workflow $referenceNode 'height' @($resolutionNode, 1)

    $chain = Set-WorkflowLoras $Workflow $Config $Capabilities $loraNodeId $unetNode
    $modelLink = Set-WorkflowTeSpeed $Workflow $Config $Capabilities $ComfyUrl $speedNode $chain.Model
    Set-InputValue $Workflow $schedulerNode 'model' $modelLink
    Set-InputValue $Workflow '126' 'model' $modelLink

    $imageNames = Get-RequestArray $Config 'referenceImages'
    $videoNames = Get-RequestArray $Config 'referenceVideos'
    $audioNames = Get-RequestArray $Config 'referenceAudios'
    # 按全能参考官方规格保留最多 9 张图片、3 段视频、3 段音频，全部素材合计最多 12 个。
    if ($imageNames.Count -gt 9 -or $videoNames.Count -gt 3 -or $audioNames.Count -gt 3) { throw '全能参考模式最多接入 9 张图片、3 段视频和 3 段音频。' }
    if (($imageNames.Count + $videoNames.Count + $audioNames.Count) -gt 12) { throw '图片、视频和音频参考素材合计不能超过 12 个。' }
    if ($imageNames.Count -eq 0 -and $videoNames.Count -eq 0) { throw '音频不能单独提交，请至少上传图片或视频参考。' }

    $nextId = 1000
    foreach ($property in $Workflow.PSObject.Properties) {
        try { $nextId = [Math]::Max($nextId, [int]$property.Name + 1) } catch {}
    }
    for ($i = 0; $i -lt 9; $i++) {
        $inputName = "ref_images.ref_image_$i"
        if ($i -lt $imageNames.Count) {
            $nodeId = if ($i -eq 0) { '137' } elseif ($i -eq 1) { '169' } else { [string]$nextId++ }
            if (-not $Workflow.PSObject.Properties[$nodeId]) { Add-WorkflowNode $Workflow $nodeId 'LoadImage' ([ordered]@{ image = [string]$imageNames[$i] }) | Out-Null }
            else { Set-InputValue $Workflow $nodeId 'image' ([string]$imageNames[$i]) }
            Set-InputValue $Workflow $referenceNode $inputName @($nodeId, 0)
        } else {
            Remove-InputValue $Workflow $referenceNode $inputName
            # 预置但未使用的图片节点（169 等）：摘掉端口后若已无人引用，一并移除以避免空负载。
            # Remove-OrphanLoader 返回删除计数，必须丢弃：裸调用会把计数泄漏进本函数的输出流，
            # 导致 Build-Workflow 收到「计数+工作流」数组、prompt 字段序列化成 JSON 数组（ComfyUI 500）。
            if ($i -eq 1) { Remove-OrphanLoader $Workflow @('169') | Out-Null }
        }
    }

    if ($videoNames.Count -and -not $Capabilities.VhsLoadVideo) {
        throw '全能参考的视频素材需要 VHS_LoadVideo（VideoHelperSuite）。请安装该节点或移除视频参考。'
    }
    for ($i = 0; $i -lt 3; $i++) {
        $videoInputName = "ref_videos.ref_video_$i"
        $videoAudioInputName = "ref_video_audios.ref_video_audio_$i"
        if ($i -lt $videoNames.Count) {
            $videoNodeId = if ($i -eq 0) { '141' } else { [string]$nextId++ }
            $videoName = [string]$videoNames[$i]
            if (-not $Workflow.PSObject.Properties[$videoNodeId]) {
                [void](Add-WorkflowNode $Workflow $videoNodeId 'VHS_LoadVideo' ([ordered]@{
                    force_rate = 24; custom_width = 0; custom_height = 0; skip_first_frames = 0
                    select_every_nth = 1; format = 'AnimateDiff'
                }))
            }
            Set-InputValue $Workflow $videoNodeId 'video' $videoName
            # 复用同一个 INT 输出，避免旧的 SimpleMath+ 依赖和两套帧数计算。
            Set-InputValue $Workflow $videoNodeId 'frame_load_cap' @('131', 1)
            Set-InputValue $Workflow $referenceNode $videoInputName @($videoNodeId, 0)
            Set-InputValue $Workflow $referenceNode $videoAudioInputName @($videoNodeId, 2)
        } else {
            Remove-InputValue $Workflow $referenceNode $videoInputName
            Remove-InputValue $Workflow $referenceNode $videoAudioInputName
        }
    }
    # 宽高已直连 171，不再需要模板中的尺寸链。仅清理已无引用的节点。
    [void](Remove-OrphanLoader $Workflow @('154', '156', '141', '144', '137'))

    # 独立音频接入新版节点的 ref_audios.* 端口，不与视频原声端口混用。
    for ($i = 0; $i -lt 3; $i++) {
        if ($i -lt $audioNames.Count) {
            $audioNodeId = if ($i -eq 0) { '170' } else { [string]$nextId++ }
            if (-not $Workflow.PSObject.Properties[$audioNodeId]) { Add-WorkflowNode $Workflow $audioNodeId 'LoadAudio' ([ordered]@{ audio = [string]$audioNames[$i] }) | Out-Null }
            else { Set-InputValue $Workflow $audioNodeId 'audio' ([string]$audioNames[$i]) }
            Set-InputValue $Workflow $referenceNode "ref_audios.ref_audio_$i" @($audioNodeId, 0)
        } else {
            Remove-InputValue $Workflow $referenceNode "ref_audios.ref_audio_$i"
            # 未使用的音频加载节点（170）：同样按需移除。
            if ($i -eq 0) { Remove-OrphanLoader $Workflow @('170') | Out-Null }
        }
    }


    # 提示词已由网页独立生成并直接写入节点 136；移除工作流残留的 AI 节点与模板，
    # 防止无关 API Key、自定义节点校验或旧结果影响最终提交。
    Remove-WorkflowNode $Workflow '164'
    Remove-WorkflowNode $Workflow '165'
    Remove-WorkflowNode $Workflow '166'

    # 显存清理不再放进工作流：工作流末尾的清理节点会在推理刚结束时立刻清显存，而 ComfyUI 会
    # 马上接着执行队列里的下一个任务，导致下一个任务加载模型时读取失败
    # （comfy-aimdo 动态显存加载的页缓存被清掉）。现统一改为"提交任务前、且队列空闲时"
    # 调用 ComfyUI 官方 /free 接口，让清理时机与排队执行彻底解耦。
    # 保存节点(172)固定接在 CreateVideo(130) 上；RTX 放大插在两者之间。
    $saveSource = '130'
    # 统一走 Add-RtxUpscaleLink：未开启 RTX 时原样返回 CreateVideo 的连线。
    $finalVideoLink = Add-RtxUpscaleLink $Workflow $saveSource $nextId $Config $capabilities

    # 输出节点统一用 ComfyUI 官方内置的 SaveVideo（工作流 JSON 里节点 172 已经是 SaveVideo），
    # 全能参考因此不再依赖第三方的 ComfyUI-MetadataCleaner。
    Set-InputValue $Workflow '172' 'video' $finalVideoLink

    return $Workflow
}
