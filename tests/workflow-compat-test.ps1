# 默认全离线。-LiveSchema 只允许向本机发送 GET /object_info[/节点名]。
param([switch]$LiveSchema)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'server\load.ps1')
$script:TeSpeedStateDir = Join-Path ([IO.Path]::GetTempPath()) ('workstation-test-' + [guid]::NewGuid().ToString('N'))
$endpoint = 'http://127.0.0.1:8188'
$files = [ordered]@{
    t2v = 'minimaxH3文生视频基础加速流.json'
    i2v = 'minimaxH3图生视频基础加速流.json'
    flf2v = 'minimaxH3首尾帧视频基础加速流.json'
    ref2va = 'minimaxh3全能参考(图片+视频+音频)+ai提示词生成+加速+Lora.json'
    director = 'minimaxH3长视频导演台加速流.json'
}
$turbo = 'MiniMax H3\minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors'
function New-Config($mode) {
    [pscustomobject]@{
        mode = $mode; workflowFile = $files[$mode]; prompt = 'test'; duration = 8
        unet = 'test_model'; clip = 'test_clip'; videoVae = 'test_video'; audioVae = 'test_audio'
        aspectRatio = '16:9'; megapixels = 0.7; steps = 8; samplerName = 'res_multistep'; seed = 123456789
        teEnabled = $true; teMode = '4-step LoRA'; teControl = 0.12; tePercent1 = 0.1; tePercent2 = 0.9
        rtxUpscale = $false; cleanVram = $false; rtxUpscaleScale = 2
        firstFrame = 'first.png'; lastFrame = 'last.png'; referenceImages = @('first.png')
        referenceVideos = @(); referenceAudios = @()
        directorGlobalPrompt = 'global'; directorSegments = @([pscustomobject]@{ duration = 8; prompt = '' })
        directorImages = @(); directorVideos = @(); directorAudios = @()
        directorSecondPass = $true; directorSecondPassSteps = 2
        loraLoader = 'auto'; loras = @([pscustomobject]@{ name = $turbo; strength = 1.0; active = $true })
    }
}
function Check($ok, $label) {
    if (-not $ok) { throw "FAIL $mode/$scenario/$loader -- $label" }
}
function Expect-Error([scriptblock]$action, $pattern) {
    try { & $action | Out-Null } catch { if ($_.Exception.Message -match $pattern) { return }; throw }
    throw "Expected error: $pattern"
}

$script:posts = @()
$script:absent = @()
$script:wrongPort = $false
$script:noManagerInput = $false
$classes = @('MiniMaxH3ImageToVideo','MiniMaxH3ReferenceToVideo','MiniMaxH3TimelinePlanner','MiniMaxH3TimelineEncoder',
    'MiniMaxH3FiniteSegmentSampler','ResolutionSelector','ComfyMathExpression','CreateVideo','SaveVideo',
    'VHS_LoadVideo','TESpeedMiniMaxH3','Lora Loader (LoraManager)','LoraLoaderModelOnly','LoraLoader',
    'PathchSageAttentionKJ','MiniMaxLowVRAMAttention','MiniMaxChunkFeedForward','H3SigmaRefiner',
    'RTXVideoSuperResolution','GetVideoComponents','easy cleanGpuUsed')
$classes += $script:SeedHunterNodes
$classes += @('LoadImage','LoadAudio','LoadVideo','ConcatenateVideo','MiniMaxH3SafeAVSaveT8Advanced','H3DirectorShotMemory')
$classes += @('PrimitiveFloat','BatchImagesNode','ModelAttentionBackend','BlockSparseAttention')
function Invoke-Comfy {
    param($Method,$Url,$Body,$ContentType)
    if ($LiveSchema) {
        if ($Method -ne 'GET' -or $Url -notmatch '^http://127\.0\.0\.1:8188/object_info(?:/[^/?]+)?$') { throw "Unsafe request: $Method $Url" }
        return @{ Success = $true; Bytes = $http.GetByteArrayAsync($Url).GetAwaiter().GetResult() }
    }
    $result = @{}
    if ($Method -eq 'POST' -and $Url -eq "$endpoint/prompt") {
        $script:posts += ([Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json).prompt
        $result.prompt_id = 'mock-' + $script:posts.Count
    } elseif ($Url.EndsWith('/object_info')) {
        foreach ($name in $classes) { if ($script:absent -notcontains $name) { $result[$name] = @{} } }
    } elseif ($Url -match '/object_info/(.+)$') {
        $name = [uri]::UnescapeDataString($Matches[1])
        if ($name -eq 'TESpeedMiniMaxH3') {
            $type = if ($script:wrongPort) { 'IMAGE' } else { 'MODEL' }
            $result[$name] = @{ input = @{ required = @{ model = @($type); mode = @(@('standard','4-step LoRA','8-step LoRA'),@{default='standard'}) } }; output = @('MODEL') }
        } elseif ($name -eq 'Lora Loader (LoraManager)' -and -not $script:noManagerInput) {
            $result[$name] = @{ input = @{ required = @{ loras = @('LORAS',@{}) } }; output = @('MODEL','CLIP') }
        }
    } else { throw "Unexpected request: $Method $Url" }
    return @{ Success = $true; Bytes = [Text.Encoding]::UTF8.GetBytes(($result | ConvertTo-Json -Depth 20 -Compress)) }
}
function Final-Graph($config) {
    $g = Build-Workflow $config $endpoint
    Complete-RequiredInputs $g $endpoint
    Assert-WorkflowLinks $g
    # 检查实际 JSON 类型、所有节点（包括输出不可达的支路）以及采样链。
    $g = $g | ConvertTo-Json -Depth 100 -Compress | ConvertFrom-Json
    foreach ($p in $g.PSObject.Properties) {
        $node = $p.Value
        if ($LiveSchema) {
            $schema = Get-ComfyNodeSchema $endpoint $node.class_type
            Check ($null -ne $schema) "missing class $($node.class_type)"
            foreach ($required in $schema.input.required.PSObject.Properties) {
                Check ($node.inputs.PSObject.Properties[$required.Name] -or @($node.inputs.PSObject.Properties.Name -like "$($required.Name).*").Count) "$($node.class_type) missing $($required.Name)"
            }
        }
        foreach ($f in $node.inputs.PSObject.Properties) {
            $v = $f.Value
            if ($v -isnot [array]) { continue }
            Check ($v.Count -eq 2 -and $null -ne $g.PSObject.Properties[$v[0]]) "dangling $($p.Name).$($f.Name)"
            if ($LiveSchema) {
                $source = Get-ComfyNodeSchema $endpoint $g.($v[0]).class_type
                Check ($v[1] -ge 0 -and $v[1] -lt $source.output.Count) "bad output $v"
                $definition = Get-ComfyInputDefinition $schema $f.Name
                if ($definition -and $definition[0] -is [string] -and $definition[0] -notin @('*','COMBO') -and $source.output[$v[1]] -ne '*') {
                    Check ($definition[0] -eq $source.output[$v[1]]) "$($p.Name).$($f.Name) type mismatch"
                }
            }
        }
    }
    $sch,$consumer,$sampler,$sample = if ($config.mode -eq 'ref2va') { '124','126','123','125' }
        elseif ($config.mode -eq 'director') { '5','8','6','8' } else { '105:9','105:16','105:17','105:14' }
    Check ($g.$sch.inputs.steps -eq $config.steps -and $g.$sch.inputs.scheduler -eq 'simple' -and $g.$sch.inputs.denoise -eq 1) 'scheduler'
    Check ($g.$sampler.inputs.sampler_name -eq $config.samplerName -and $g.$sample.inputs.sampler[0] -eq $sampler) 'sampler'
    Check ($g.$sample.inputs.sigmas[0] -eq $sch) 'extra or missing steps'
    Check (($g.$sch.inputs.model -join ',') -eq ($g.$consumer.inputs.model -join ',')) 'scheduler and consumer diverged'
    Check ($g.$sch.inputs.model[1] -eq 0) 'model port'
    Check ($g.PSObject.Properties.Value.class_type -contains 'SaveVideo') 'save node'
    $info = Get-H3RenderInfo $g $config
    Check ($info.steps -eq $config.steps -and $info.seed -ge 0 -and ($config.seed -eq -1 -or $info.seed -eq $config.seed)) 'reported steps and seed'
    Check ($info.teEnabled -eq ($g.PSObject.Properties.Value.class_type -contains 'TESpeedMiniMaxH3')) 'actual speed path'
    Check ($info.loraCount -eq @(Get-ActiveLoras $config.loras).Count) 'active LoRAs on sampler path'
    $expectedWidth = if ($config.mode -eq 'director') { 1144 } else { 1152 }
    Check ($info.baseWidth -eq $expectedWidth -and $info.baseHeight -eq 640) 'resolution selector and alignment'
    $videoNodes = @($g.PSObject.Properties.Value | Where-Object { $_.class_type -eq 'CreateVideo' })
    Check ($videoNodes.Count -gt 0 -and $videoNodes[0].inputs.audio.Count -eq 2) 'original audio link retained'
    $script:graphs++
    return $g
}

$script:graphs = 0
if ($LiveSchema) {
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false
    $http = New-Object System.Net.Http.HttpClient($handler)
    try {
        $caps = Get-ComfyCapabilities $endpoint
        "Schema TE-Speed=$($caps.TEspeedStatus), LoraManager=$($caps.LoraManager), modelOnly=$($caps.LoraLoaderModelOnly), model+clip=$($caps.LoraLoader)"
        foreach ($mode in $files.Keys) {
            foreach ($loader in @('auto','official','off')) {
                $c = New-Config $mode
                $c.teEnabled = $loader -eq 'auto'
                $c.rtxUpscale = $loader -eq 'official'
                $c.cleanVram = $c.rtxUpscale
                if ($loader -eq 'off') { $c.loras = @() } else { $c.loraLoader = $loader }
                if ($mode -eq 'ref2va' -and $caps.VhsLoadVideo) {
                    $c.referenceVideos = @('test.mp4','test2.mp4')
                    $c.referenceAudios = @('test.wav')
                }
                [void](Final-Graph $c)
            }
            "PASS live schema $mode"
        }
        "PASS $script:graphs live schema workflows (GET only)"
    } finally { $http.Dispose() }
    return
}

function New-History($node, $message = 'TE-Speed-MiniMaxH3: unsupported MiniMaxH3Model._forward version') {
    return @{ status = @{ status_str = 'error'; completed = $false; messages = ,@('execution_error',
        @{ node_id = $node; node_type = 'TESpeedMiniMaxH3'; exception_message = $message }) } }
}
function Reset-Fixture {
    $script:absent = @()
    $script:wrongPort = $false
    $script:noManagerInput = $false
    Set-TeSpeedRuntime $endpoint 'unknown'
    Clear-ComfyNodeSchemaCache $endpoint
}
try {
    # These files exist in real shared VAE directories but cannot feed H3 video conditioning.
    foreach ($mode in (@($files.Keys) + 'seamless')) {
        foreach ($badVae in @('ae.safetensors','folder\AE.safetensors','qwen_image_vae.safetensors',
            'mini/minimax_h3_image_vae_fp16.safetensors','minimax_h3_audio_vae_fp32.safetensors')) {
            $bad = New-Config $mode
            $bad.videoVae = $badVae
            Expect-Error { Assert-SelectedModelsExist $bad $endpoint } '视频 VAE 类型不匹配'
        }
        $bad = New-Config $mode
        $bad.audioVae = 'minimax_h3_video_vae_int8_convrot.safetensors'
        Expect-Error { Assert-SelectedModelsExist $bad $endpoint } '音频 VAE 类型不匹配'
    }
    "PASS H3 image/video/audio VAE mismatch guards in all 6 modes"
    foreach ($mode in $files.Keys) {
        $director = $mode -eq 'director'
        $speed,$lora,$unet,$scheduler,$consumer = if ($director) { '23','20','1','5','8' }
            elseif ($mode -eq 'ref2va') { '168','167','127','124','126' }
            else { '105:122','105:129','105:6','105:9','105:16' }
        foreach ($scenario in @('normal','missing','manual','incompatible','wrongPort')) {
            foreach ($loader in @('manager','off','official','fallback','unsupportedManager')) {
                Reset-Fixture
                $c = New-Config $mode
                $c.steps = @{ normal=4; missing=11; manual=8; incompatible=13; wrongPort=1 }[$scenario]
                $c.loras += @([pscustomobject]@{name='disabled'; active=$false; strength=2},
                    [pscustomobject]@{name='another.safetensors'; strength=-0.375; clipStrength=0.25})
                switch ($scenario) {
                    'missing' { $script:absent = @('TESpeedMiniMaxH3','PathchSageAttentionKJ','MiniMaxLowVRAMAttention','MiniMaxChunkFeedForward','RTXVideoSuperResolution','easy cleanGpuUsed','VHS_LoadVideo') }
                    'manual' { $c.teEnabled = $false; $script:absent = @('MiniMaxLowVRAMAttention','easy cleanGpuUsed') }
                    'incompatible' { Set-TeSpeedRuntime $endpoint 'incompatible'; $script:absent = @('PathchSageAttentionKJ') }
                    'wrongPort' { $script:wrongPort = $true }
                }
                switch ($loader) {
                    'off' { $c.loras = @($c.loras[1]) }
                    'official' { $c.loraLoader = 'official' }
                    'fallback' { $script:absent += 'Lora Loader (LoraManager)' }
                    'unsupportedManager' { $script:noManagerInput = $true }
                }
                $c.rtxUpscale = $true
                $c.cleanVram = $scenario -ne 'normal'
                $g = Final-Graph $c
                $types = @($g.PSObject.Properties.Value.class_type)
                Check (($types -contains 'RTXVideoSuperResolution') -eq ($scenario -ne 'missing')) 'RTX bypass'
                Check (($types -contains 'easy cleanGpuUsed') -eq ($scenario -in @('incompatible','wrongPort'))) 'VRAM bypass'
                Check ($g.$unet.inputs.unet_name -eq $c.unet) 'model preserved'
                $expected = $unet
                $clip = '2,0'
                if ($loader -eq 'off') {
                    Check (-not $g.$lora) 'disabled loader retained'
                } elseif ($loader -eq 'manager') {
                    $expected = $lora
                    $clip = '20,1'
                    $list = $g.$lora.inputs.loras.__value__
                    Check ($list -is [array] -and $list.Count -eq 2 -and $list[0].name -eq $turbo -and $list[0].active -and $list[1].strength -eq -0.375 -and $list[1].clipStrength -eq 0.25) 'dynamic LoRA wrapper/order'
                    Check ($g.$lora.inputs.model[0] -eq $unet) 'manager input'
                } else {
                    $expected = "$($lora)_lora_1"
                    $clip = "$expected,1"
                    $kind = if ($director) { 'LoraLoader' } else { 'LoraLoaderModelOnly' }
                    Check ($g.$lora.class_type -eq $kind -and $g.$expected.class_type -eq $kind) 'official class'
                    Check ($g.$lora.inputs.model[0] -eq $unet -and $g.$lora.inputs.lora_name -eq $turbo -and $g.$lora.inputs.strength_model -eq 1) 'first LoRA'
                    Check ($g.$expected.inputs.model[0] -eq $lora -and $g.$expected.inputs.lora_name -eq 'another.safetensors' -and $g.$expected.inputs.strength_model -eq -0.375) 'second LoRA'
                    if ($director) { Check ($g.$expected.inputs.clip[0] -eq '20' -and $g.$expected.inputs.strength_clip -eq 0.25) 'official CLIP chain' }
                    else { Check (-not $g.$expected.inputs.clip) 'unexpected CLIP input' }
                }
                if ($director) {
                    Check (($g.'8'.inputs.clip -join ',') -eq $clip) 'director CLIP'
                    if ($g.$lora) { Check (($g.$lora.inputs.clip -join ',') -eq '2,0') 'director CLIP source' }
                    $tl = $g.'7'.inputs.timeline_data | ConvertFrom-Json
                    Check ($tl.secondPass -and $tl.secondPassHighSteps -eq 2) 'second pass'
                    foreach ($id in @('32','33')) {
                        if ($g.$id) { Check ($g.$id.inputs.model[0] -eq $expected) "director model $id"; $expected = $id }
                    }
                } elseif ($mode -eq 'ref2va') { Check ($g.'136'.inputs.clip[0] -eq '128') 'reference CLIP changed' }
                else { Check ($g.'105:104'.inputs.clip[0] -eq '105:13') 'base CLIP changed' }
                if ($scenario -eq 'normal') {
                    Check ($g.$speed.inputs.model[0] -eq $expected -and $g.$speed.inputs.mode -eq $c.teMode -and $g.$speed.inputs.processing_control_value -eq 0.12) 'speed input'
                    $expected = $speed
                } else {
                    Check (-not $g.$speed -and ($script:BuildWarnings -match '跳过加速')) 'speed bypass warning'
                }
                if ($director -and $g.'17') { Check ($g.'17'.inputs.model[0] -eq $expected) 'SageAttention'; $expected = '17' }
                Check ($g.$scheduler.inputs.model[0] -eq $expected) 'final model source'
            }
        }
        Reset-Fixture
        $scenario = 'runtime'
        $c = New-Config $mode
        $c.seed = -1
        $g = Final-Graph $c
        Check ($g.$lora.inputs.loras.__value__ -is [array] -and $g.$lora.inputs.loras.__value__.Count -eq 1) 'single LoRA wrapper'
        $id = (Submit-Workflow $g $endpoint).prompt_id
        $before = $script:posts[-1]
        Check (Update-TeSpeedHistory $endpoint $id (New-History $speed)) 'failed to identify failure'
        Check ((Get-ComfyCapabilities $endpoint -Force).TEspeedStatus -eq 'incompatible') 'refresh erased evidence'
        $report = Get-SelfCheckReport (Get-ComfyCapabilities $endpoint)
        Check ($report.summary.modes -eq 6 -and $report.summary.available -eq 1 -and ($report.modes | Where-Object mode -eq 'seamless').status -eq 'ok') 'TE bypass must not degrade Seed Hunter'
        Check ($report.summary.degraded -eq 5 -and $report.teWarning -match '_forward' -and $report.summary.missingPackages -eq 0) 'recommending installation for runtime incompatibility'
        Check ((Get-ComfyCapabilities 'http://127.0.0.1:8999').TEspeed) 'runtime leaked to another address'
        $script:TeSpeedRuntime.Clear()
        Check ((Get-ComfyCapabilities $endpoint -Force).TEspeedStatus -eq 'incompatible') 'restart erased evidence'
        $count = $script:posts.Count
        $retry = Retry-WithoutTeSpeed $endpoint $id
        $again = Retry-WithoutTeSpeed $endpoint $id
        Check ($retry.prompt_id -eq $again.prompt_id -and $script:posts.Count -eq $count + 1) 'duplicate submission'
        $after = $script:posts[-1]
        Assert-WorkflowLinks $after
        Check (-not $after.$speed -and $after.$scheduler.inputs.steps -eq 8) 'retry did not bypass'
        # 只允许删除加速和重连它的所有下游。包括随机种子在内的其它值必须逐字相同。
        $upstream = $before.$speed.inputs.model
        $before.PSObject.Properties.Remove($speed)
        foreach ($node in $before.PSObject.Properties) {
            if ($node.Value.inputs.model -and $node.Value.inputs.model[0] -eq $speed) { $node.Value.inputs.model = $upstream }
        }
        Check (($before | ConvertTo-Json -Compress -Depth 100) -ceq ($after | ConvertTo-Json -Compress -Depth 100)) 'retry changed workflow'
        Expect-Error { Retry-WithoutTeSpeed $endpoint $retry.prompt_id } '没有可降级'
        "PASS offline $mode"
    }
    # All 16 combinations of optional director model patches, including isolated removals.
    $mode = 'director'
    $scenario = 'all patch combinations'
    $patches = @('MiniMaxLowVRAMAttention','MiniMaxChunkFeedForward','TESpeedMiniMaxH3','PathchSageAttentionKJ')
    for ($mask = 0; $mask -lt 16; $mask++) {
        Reset-Fixture
        $c = New-Config $mode
        $c.steps = 8
        $c.loras = @()
        for ($j = 0; $j -lt 4; $j++) {
            if ($mask -band (1 -shl $j)) { $script:absent += $patches[$j] }
        }
        $g = Final-Graph $c
        $id = $g.'8'.inputs.model[0]
        for ($j = 3; $j -ge 0; $j--) {
            if ($script:absent -contains $patches[$j]) { continue }
            Check ($g.$id.class_type -eq $patches[$j]) "patch order $mask"
            $id = $g.$id.inputs.model[0]
        }
        Check ($id -eq '1') 'director model source'
    }
    Reset-Fixture
    $multi=New-Config 'ref2va'
    $multi.referenceImages=@(1..9 | ForEach-Object { "ref-$_.png" })
    $graph=Final-Graph $multi
    Check (((Get-H3ReferenceCounts $graph $multi) -join ',') -eq '9') 'all nine images bound'
    $graph.'136'.inputs.'ref_images.ref_image_8' = $graph.'136'.inputs.'ref_images.ref_image_0'
    Expect-Error { Get-H3ReferenceCounts $graph $multi } '图 9'
    $classic=New-Config 'director'
    $classic.directorImages=@('x.png','y.png' | ForEach-Object { [pscustomobject]@{ file="dir/$_" } })
    $classic.directorSegments=@([pscustomobject]@{duration=4;prompt='one';imageNames=$null},
        [pscustomobject]@{duration=4;prompt='two';imageNames=@('y.png')},[pscustomobject]@{duration=4;prompt='three';imageNames=@()})
    $classic.directorGlobalPrompt=''
    $graph=Final-Graph $classic
    Check (((Get-H3ReferenceCounts $graph $classic) -join ',') -eq '2,1,0') 'classic all, one and explicit none'
    $classic.directorSegments[1].imageNames=@('x.png')
    Expect-Error { Get-H3ReferenceCounts $graph $classic } '第 2 镜'
    'PASS preflight verifies real image paths, IDs and order, including altered graphs'
    $mode = 'ref2va'
    $c = New-Config $mode
    $c.teEnabled = $false
    $c.loraLoader = 'official'
    $c.referenceVideos = @('a.mp4','b.mp4')
    $c.referenceImages = @()
    $g = Final-Graph $c
    Check ($g.'124'.inputs.model[0] -eq '167' -and $g.'126'.inputs.model[0] -eq '167' -and
        $g.'167'.class_type -eq 'LoraLoaderModelOnly' -and $g.'167'.inputs.lora_name -eq $turbo -and
        $g.'167'.inputs.strength_model -eq 1 -and $g.'124'.inputs.steps -eq 8 -and $g.'132'.inputs.value -eq 8) 'known working graph'
    Check (-not $g.'137' -and -not $g.'144' -and ($g.'141'.inputs.frame_load_cap -join ',') -eq '131,1') 'video only'
    $g.'124'.inputs.model = $g.'126'.inputs.model = @('127',0)
    Expect-Error { Get-H3RenderInfo $g $c } 'LoRA'
    $g.'124'.inputs.model = @('168',0)
    Expect-Error { Assert-WorkflowLinks $g } '悬空'
    $c.steps = 8.5
    Expect-Error { Build-Workflow $c $endpoint } '采样步数'
    $c = New-Config $mode
    $script:absent = @('Lora Loader (LoraManager)','LoraLoaderModelOnly')
    $script:CapabilityCache.Clear()
    Expect-Error { Build-Workflow $c $endpoint } '无法加载'
    $c.loras = @()
    [void](Final-Graph $c)
    Reset-Fixture
    $c = New-Config $mode
    $interrupted = New-History '168'
    $interrupted.status.messages += ,@('execution_interrupted',@{})
    foreach ($item in @($interrupted,(New-History '168' 'CUDA out of memory'),(New-History '124'))) {
        $id = (Submit-Workflow (Final-Graph $c) $endpoint).prompt_id
        Check (-not (Update-TeSpeedHistory $endpoint $id $item)) 'false positive'
        Expect-Error { Retry-WithoutTeSpeed $endpoint $id } '没有可降级'
    }
    $id = (Submit-Workflow (Final-Graph $c) $endpoint).prompt_id
    Update-TeSpeedHistory $endpoint $id @{status=@{status_str='success'; completed=$true}}
    Check ((Get-ComfyCapabilities $endpoint).TEspeedStatus -eq 'verified') 'runtime success'
    "PASS $script:graphs offline workflows, retry guards and invalid input checks"
} finally {
    $marker = Get-TeSpeedMarker $endpoint
    if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    if (Test-Path -LiteralPath $script:TeSpeedStateDir) { [IO.Directory]::Delete($script:TeSpeedStateDir) }
}
