# 仅模拟，不触发 GPU。-LiveSchema 只允许访问 127.0.0.1:8188 的节点定义。
param([switch]$LiveSchema,[string]$ExportGraphs)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'server\load.ps1')
$script:TeSpeedStateDir = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
$endpoint = 'http://127.0.0.1:8188'
if ($LiveSchema) {
    Add-Type -AssemblyName System.Net.Http
    $http = [System.Net.Http.HttpClient]::new()
}
function Assert-True($value,$message) { if (-not $value) { throw "FAIL: $message" } }
function Assert-Rejected($fn, $pattern) {
    try { & $fn | Out-Null } catch { if ($_.Exception.Message -match $pattern) { return }; throw }
    throw "Should have rejected: $pattern"
}
$script:missing = ''
$script:history = @{}
function Invoke-Comfy {
    param($Method, $Url, $Body, $ContentType, $Headers)
    if ($Method -ne 'GET') { throw "Unexpected request: $Method $Url" }
    if ($Url -eq "$endpoint/history/mock") {
        $result = $script:history
    } elseif ($Url -eq "$endpoint/queue") {
        $result = @{queue_running=@();queue_pending=@()}
        if ($script:checkpointBusy) { $result.queue_running=@('working') }
    } elseif ($Url.StartsWith("$endpoint/view?type=output&subfolder=video%2FH3Director%2Fparts&filename=")) {
        $file=$Url.Split('=')[-1]
        if (!$script:mp4Parts.ContainsKey($file)) { return @{Success=$false;StatusCode=404} }
        return @{Success=$true;StatusCode=200;Bytes=$script:mp4Parts[$file]}
    } elseif ($LiveSchema) {
        if ($Url -notmatch '^http://127\.0\.0\.1:8188/object_info(?:/[^/?]+)?$') { throw "Unexpected URL: $Url" }
        return @{ Success=$true; Bytes=$http.GetByteArrayAsync($Url).GetAwaiter().GetResult() }
    } elseif ($Url -eq "$endpoint/object_info") {
        $result = @{}
        foreach ($name in @('MiniMaxH3TimelinePlanner','MiniMaxH3FiniteSegmentSampler','MiniMaxH3TimelineEncoder',
            'VAELoader','CLIPLoader','UNETLoader','ResolutionSelector','BasicScheduler','KSamplerSelect',
            'LoraLoader','LoraLoaderModelOnly','TESpeedMiniMaxH3','MiniMaxLowVRAMAttention','MiniMaxChunkFeedForward',
            'PathchSageAttentionKJ','ImageFromBatch','TrimAudioDuration','EmptyAudio','AudioConcat','BatchImagesNode',
            'H3ApplyEditMask','MiniMaxH3AddGuide','CreateFadeMaskAdvanced','BasicGuider','RandomNoise','SamplerCustomAdvanced',
            'VAEDecode','VAEDecodeAudio','LoadVideo','LoadAudio','GetVideoComponents','CreateVideo','SaveVideo','MiniMaxH3SafeAVSaveT8Advanced','ConcatenateVideo',
            'H3DirectorShotMemory')) {
            if ($name -ne $script:missing) { $result[$name]=@{} }
        }
    } elseif ($Url -match '/object_info/(.+)$') {
        $result = @{}
        $className = [uri]::UnescapeDataString($Matches[1])
        $result[$className] = @{}
        if ($className -eq 'TESpeedMiniMaxH3') {
            $result[$className] = @{ input=@{ required=@{model=@('MODEL');mode=@(@('standard','4-step LoRA'),@{})} };output=@('MODEL') }
        }
    } else { throw "Unexpected URL: $Url" }
    return @{ Success=$true; Bytes=[Text.Encoding]::UTF8.GetBytes(($result | ConvertTo-Json -Depth 16 -Compress)) }
}

$config = [pscustomobject]@{
    mode='director'; workflowFile='minimaxH3长视频导演台加速流.json'; aspectRatio='16:9'; megapixels=0.6; seed=91234
    unet='minimax_h3_ref2va_pruned_int8_convrot.safetensors'; clip='qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'
    videoVae='minimax_h3_video_vae_int8_convrot.safetensors'; audioVae='minimax_h3_audio_vae_fp32.safetensors'
    steps=8; samplerName='res_multistep'; teEnabled=$true; teMode='4-step LoRA'; teControl=0.12; tePercent1=0.1; tePercent2=0.9
    loraLoader='official'; loras=@([pscustomobject]@{name='MiniMax H3\minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors';strength=1;clipStrength=0;active=$true})
    directorSecondPass=$false; directorImages=@(); directorVideos=@(); directorAudios=@()
    directorGlobalPrompt='故事'; directorHybrid=[pscustomobject]@{ totalSeconds=45; overlap=39; noMusic=$true; context='雨夜'; strategy='auto';assembly='frames' }
    directorSegments=@('start','cut','continue','cut','continue' | ForEach-Object {
        [pscustomobject]@{ duration=9; transition=$_; prompt="动作 $_"; imageNames=$null; audioNames=$null; sourcePromptId=$null }
    })
}
function Get-TestGraph {
    $g=Build-Workflow $config $endpoint
    if ($LiveSchema) { Complete-RequiredInputs $g $endpoint }
    Assert-WorkflowLinks $g
    $info=Get-H3RenderInfo $g $config
    Assert-True ($info.seed -eq $config.seed -and $info.steps -eq $config.steps) 'seed, steps'
    Assert-True ($info.baseWidth -eq 1056 -and $info.baseHeight -eq 608) 'dimensions'
    return $g
}
function Assert-Paths($g) {
    $layout=Get-HybridLayout $config.directorHybrid $config.directorSegments
    $cursor=0
    for ($i=0; $i -lt $layout.shots.Count; $i++) {
        $p='shot{0:00}' -f ($i+1)
        $s=$layout.shots[$i]
        Assert-True ($s.start -eq $cursor -and ($s.sampleFrames-5)%17 -eq 0 -and $s.padding -ge 0 -and $s.padding -lt 17) 'frame layout'
        Assert-True ($g.($p+'_frames').inputs.length -eq $s.frames -and $g.($p+'_frames').inputs.batch_index -eq $s.overlap) 'video trim'
        Assert-True ($g.($p+'_track').inputs.start_index -eq $s.overlap/24.0 -and $g.($p+'_track').inputs.duration -eq $s.frames/24.0) 'audio trim'
        Assert-True ($g.($p+'_sample').inputs.sigmas[0] -eq '5' -and $g.'5'.inputs.steps -eq $config.steps) 'shared scheduler'
        $guider=$g.($p+'_sample').inputs.guider[0]
        Assert-True (($g.$guider.inputs.model -join ',') -eq ($g.'5'.inputs.model -join ',')) 'model route'
        $planId=$g.($p+'_encode').inputs.plan[0]
        $plan=$g.$planId.inputs.timeline_data | ConvertFrom-Json
        Assert-True ($plan.segmentConfig.count -eq 1 -and $plan.segmentConfig.segments[0].endFrame -eq $s.sampleFrames) 'single timeline'
        Assert-True ($g.($p+'_encode').inputs.prompt -match '雨夜' -and $g.($p+'_encode').inputs.prompt -match 'non_diegetic_music: N/A') 'context and sound'
        Assert-True ($g.film_frames.inputs.("images.image$i")[0] -eq $p+'_saved') 'film order'
        if ($s.transition -eq 'continue') {
            $prev='shot{0:00}_saved' -f $i
            Assert-True ($g.($p+'_tail').inputs.image[0] -eq $prev -and $g.($p+'_sound').inputs.audio[0] -eq $prev) 'previous audio+video'
            Assert-True ($g.($p+'_tail').inputs.batch_index -eq $layout.shots[$i-1].frames-$s.overlap) 'tail offset'
            Assert-True ($g.($p+'_sample').inputs.latent_image[0] -eq $p+'_carry' -and $g.$guider.inputs.conditioning[0] -eq $p+'_guide') 'mask, guide'
        } else {
            Assert-True (-not $g.($p+'_tail') -and -not $g.($p+'_carry') -and -not $g.($p+'_guide')) 'independent cut'
        }
        $cursor+=$s.frames
    }
    Assert-True ($cursor -eq 24 * $config.directorHybrid.totalSeconds -and $g.'9'.inputs.fps -eq 24) 'exact film duration'
}
$graphs=[ordered]@{}
$first=Get-TestGraph
Assert-Paths $first
Assert-True (!$first.shot01_memory) 'frame assembly does not claim to free still-needed frames'
$graphs.mixed=$first
Assert-True ((Get-WorkflowFingerprint $first) -eq (Get-WorkflowFingerprint (Get-TestGraph))) 'deterministic'
$original=$config.directorSegments
# One shared Qwen master plus a separate keyframe for each shot. The pool can
# exceed the per-shot limit. Every actual encoder must see just its own pair.
foreach ($n in @(6,12)) {
    $seconds = if ($n -eq 6) { 5 } else { 10 }
    $config.directorHybrid.totalSeconds = $n * $seconds
    $config.directorImages = @(0..$n | ForEach-Object {
        [pscustomobject]@{file="minimax_h3_timeline_director/frame-$_.png";width=1344;height=768}
    })
    $config.directorSegments = @(1..$n | ForEach-Object {
        $transition = if ($_ -eq 1) { 'start' } elseif ($_ % 2) { 'cut' } else { 'continue' }
        [pscustomobject]@{duration=$seconds;transition=$transition;prompt="动作 $_";imageNames=@("frame-0.png","frame-$_.png")}
    })
    $film = Get-TestGraph
    Assert-Paths $film
    $counts=Get-H3ReferenceCounts $film $config
    Assert-True ($counts.Count -eq $n -and -not @($counts | Where-Object { $_ -ne 2 }).Count) 'preflight counts bound images per shot'
    foreach ($i in 1..$n) {
        $encoder = 'shot{0:00}_encode' -f $i
        $node = $film.$encoder.inputs.plan[0]
        $row = $film.$node.inputs.timeline_data | ConvertFrom-Json
        Assert-True (($row.images.name -join ',') -eq "frame-0.png,frame-$i.png") 'wrong keyframe'
        Assert-True (($row.images.id -join ',') -eq ($row.segmentConfig.segments[0].images -join ',')) 'reference order'
    }
    if ($n -eq 12) {
        $broken=$film.'7'.inputs.timeline_data | ConvertFrom-Json
        $broken.segmentConfig.segments[0].images=@()
        $film.'7'.inputs.timeline_data=$broken | ConvertTo-Json -Compress -Depth 20
        Assert-Rejected { Get-H3ReferenceCounts $film $config } '第 1 镜参考图数量'
        $config.directorSegments[0].imageNames = $null
        Assert-Rejected { Get-TestGraph } '最多使用 9 张'
    }
}
$config.directorHybrid.totalSeconds=45
$config.directorImages=@()
$config.directorSegments=$original
"PASS 30s / 6 shots and 120s / 12 shots with master and shot-specific images"
foreach ($mode in @('cut','continue')) {
    $config.directorSegments=@('start',$mode,$mode,$mode,$mode | ForEach-Object {
        [pscustomobject]@{duration=9;transition=$_;prompt=''}
    })
    foreach ($ov in @(22,39,56)) {
        $config.directorHybrid.overlap=$ov
        $config.teEnabled=($ov -ne 22)
        $config.loras[0].active=($ov -ne 56)
        $config.steps=if ($ov -eq 22) { 12 } else { 8 }
        $graph=Get-TestGraph
        Assert-Paths $graph
        Assert-True ([bool]$graph.'23' -eq $config.teEnabled) 'TE-Speed toggle'
        Assert-True ((Get-H3RenderInfo $graph $config).loraCount -eq [int]$config.loras[0].active) 'LoRA toggle'
        $graphs["$mode-$ov"]=$graph
    }
}
$config.directorHybrid.overlap=39
$config.directorSegments=$original
$config.loras[0].active=$true
$config.directorHybrid.assembly='auto'
$diskGraph=Get-TestGraph
if ($diskGraph.'9'.class_type -eq 'ConcatenateVideo') {
    $guarded = $script:CapabilityCache[$endpoint].Nodes.Contains('H3DirectorShotMemory')
    if ($guarded) {
        Assert-True ($diskGraph.shot01_memory -and !$diskGraph.shot01_memory.inputs.previous) 'first admission check'
        Assert-True ($diskGraph.shot02_memory.inputs.previous[0] -eq 'shot01_save' -and !$diskGraph.shot02_memory.inputs.tail) 'cut waits for checkpoint without carrying pixels'
        Assert-True ($diskGraph.shot03_memory.inputs.tail[0] -eq 'shot03_tail' -and $diskGraph.shot03_memory.inputs.overlap -eq 39) 'raw tail ready before cache release'
        Assert-True ($diskGraph.shot03_memory.inputs.previous_frames -eq 216) 'verify exact checkpoint length'
    }
    Assert-True ($diskGraph.'9'.inputs.'videos.video4'[0] -eq 'shot05_save' -and $diskGraph.'9'.inputs.complete_audio[0] -eq 'shot05_join') 'stream join'
    Assert-True ($diskGraph.shot01_save.class_type -eq 'MiniMaxH3SafeAVSaveT8Advanced' -and !$diskGraph.film_frames) 'T8 output'
    Assert-True ($diskGraph.shot03_tail.inputs.image[0] -eq 'shot02_frames' -and $diskGraph.shot03_sound.inputs.audio[0] -eq 'shot02_track') 'uncompressed continuation'
    $graphs.disk=$diskGraph
    # Simulate a lost history after restart. No real files, queue or prompts.
    $summary=@{mode='director';director=@{assembly='disk';reused=0;shots=@(1..5|ForEach-Object{@{index=$_}})}}
    $script:mp4Parts=@{}
    $bytes=[Text.Encoding]::ASCII.GetBytes('0000ftypisom' + ('x' * 48))
    foreach ($i in 1..4) {
        $n='shot{0:00}_save' -f $i
        $script:mp4Parts[$diskGraph.$n.inputs.filename_prefix.Split('/')[-1]+'_00001_.mp4']=$bytes
    }
    $script:checkpointBusy=$true
    Assert-Rejected { Find-HybridCheckpoints $diskGraph $endpoint mock $summary } '队列空闲'
    $script:checkpointBusy=$false
    Assert-Rejected { Read-HybridCheckpoint $endpoint '../file' } '本机导演台'
    $parts=Find-HybridCheckpoints $diskGraph $endpoint mock $summary
    Assert-True ($parts.Count -eq 4) 'only completed shots before gap'
    for($i=0;$i -lt $parts.Count;$i++){
        $original[$i].sourcePromptId='mock'
        $original[$i]|Add-Member NoteProperty checkpointHash $parts[$i].sha256 -Force
    }
    $continued=Get-TestGraph
    Assert-True ($continued.shot04_load -and !$continued.shot04_sample -and $continued.shot05_sample -and $continued.shot05_tail) 'resume missing tail after restart'
    if ($guarded) {
        Assert-True (!$continued.shot04_memory -and $continued.shot05_memory.inputs.previous[0] -eq 'shot04_load') 'only check shots to be rendered'
    }
    if ($script:CapabilityCache[$endpoint].Nodes.Contains('LoadAudio')) {
        Assert-True ($continued.shot01_audio.class_type -eq 'LoadAudio' -and $continued.shot01_audio.inputs.audio -ceq $continued.shot01_load.inputs.file) 'audio comes from the verified checkpoint'
        Assert-True (!$continued.shot01_decode -and !$continued.shot03_frames -and $continued.shot04_decode -and $continued.shot05_tail.inputs.image[0] -eq 'shot04_frames') 'decode only the checkpoint needed by continuation'
    }
    Assert-True ($continued.shot05_save.inputs.filename_prefix -ceq $diskGraph.shot05_save.inputs.filename_prefix) 'same final shot fingerprint'
    if (-not $LiveSchema) {
        $script:missing='LoadAudio'
        [void](Get-ComfyCapabilities $endpoint -Force)
        $fallback=Get-TestGraph
        Assert-True ($fallback.shot01_decode -and !$fallback.shot01_audio -and $fallback.shot05_memory) 'audio-only loader unavailable'
        $script:missing=''
        [void](Get-ComfyCapabilities $endpoint -Force)
        $original[0].sourcePromptId=$null
        $partial=Get-TestGraph
        Assert-True ($partial.shot05_memory.inputs.previous[0] -eq 'shot01_save' -and $partial.shot05_tail.inputs.image[0] -eq 'shot04_frames') 'wait for latest render even across a reused cut'
        $original[0].sourcePromptId='mock'
    }
    $last=$diskGraph.shot05_save.inputs.filename_prefix.Split('/')[-1]+'_00001_.mp4'
    $script:mp4Parts[$last]=$bytes
    $original[4].sourcePromptId='mock'
    $original[4]|Add-Member NoteProperty checkpointHash $parts[0].sha256 -Force
    $joinOnly=Get-TestGraph
    Assert-True ($joinOnly.'9'._meta.joinOnly -and !$joinOnly.shot01_memory -and !$joinOnly.shot05_memory -and !$joinOnly.'1') 'no guards or model loading on reassembly'
    if ($script:CapabilityCache[$endpoint].Nodes.Contains('LoadAudio')) {
        Assert-True (!@($joinOnly.PSObject.Properties | Where-Object { $_.Value.class_type -in @('GetVideoComponents','ImageFromBatch') }).Count) 'reassembly reads no full RGB batches'
    }
    $original[4].sourcePromptId=$null
    $original[4].PSObject.Properties.Remove('checkpointHash')
    $script:mp4Parts.Remove($last)
    $dup=$parts[0].filename.Replace('_00001_', '_00002_')
    $script:mp4Parts[$dup]=$bytes
    Assert-Rejected { Get-TestGraph } '多个分镜'
    $script:mp4Parts.Remove($dup)
    $script:mp4Parts[$parts[0].filename]=[Text.Encoding]::ASCII.GetBytes('0000ftypisom' + ('y' * 48))
    Assert-Rejected { Get-TestGraph } '变化或丢失'
    $script:mp4Parts.Remove($parts[0].filename)
    Assert-Rejected { Get-TestGraph } '变化或丢失'
    foreach ($row in $original) { $row.sourcePromptId=$null; $row.PSObject.Properties.Remove('checkpointHash') }
    if (-not $LiveSchema) {
        $script:missing='H3DirectorShotMemory'
        [void](Get-ComfyCapabilities $endpoint -Force)
        $legacy=Get-TestGraph
        Assert-True (!$legacy.shot02_memory -and $legacy.shot02_plan.inputs.generation_seconds -isnot [array]) 'optional memory guard fallback'
        Assert-True ($legacy.shot05_save.inputs.filename_prefix -ceq $diskGraph.shot05_save.inputs.filename_prefix) 'guard does not invalidate existing checkpoints'
        $script:missing=''
        [void](Get-ComfyCapabilities $endpoint -Force)
    }
    # The failing workload, with synthetic references and text. No sampling.
    $config.directorHybrid.totalSeconds=60
    $config.directorImages=@(1..9 | ForEach-Object { [pscustomobject]@{file="minimax_h3_timeline_director/test-$_.png";width=736;height=992} })
    $durations=@(8,8,8,10,8,8,10)
    $config.directorSegments=@(0..6 | ForEach-Object {
        [pscustomobject]@{duration=$durations[$_];transition=if ($_) {'continue'} else {'start'};prompt="test $_";imageNames=$null;audioNames=$null}
    })
    $film=Get-TestGraph
    $refs=Get-H3ReferenceCounts $film $config
    Assert-True (($refs -join ',') -eq '9,9,9,9,9,9,9') '9 references on all seven shots'
    $layout=Get-HybridLayout $config.directorHybrid $config.directorSegments
    Assert-True ($layout.frames -eq 1440 -and $layout.shots[-1].sampleFrames -eq 294) '60 seconds, 294 samples for final shot'
    foreach ($shot in $layout.shots) {
        $p='shot{0:00}' -f $shot.index
        $plan=$film.($p+'_encode').inputs.plan[0]
        $seconds=$film.$plan.inputs.generation_seconds
        if ($guarded) {
            Assert-True ($seconds[0] -eq $p+'_memory' -and $film.($p+'_memory').inputs.sample_frames -eq $shot.sampleFrames) 'duration depends on memory check'
            if ($shot.index -gt 1) {
                Assert-True ($film.($p+'_memory').inputs.previous[0] -eq ('shot{0:00}_save' -f ($shot.index-1))) 'ordered checkpoint chain'
            }
        } else {
            Assert-True ($seconds -eq [math]::Round($shot.sampleFrames/24.0,6)) 'unchanged duration without guard'
        }
        Assert-True ($film.($p+'_noise').inputs.noise_seed -eq $config.seed+$shot.index-1) 'shot seed'
    }
    $graphs.seven=$film
    $config.directorHybrid.totalSeconds=45
    $config.directorImages=@()
    $config.directorSegments=$original
    Write-Output "PASS 60s / 7 shots / 9 references per shot, memory guard: $guarded"
    Write-Output 'PASS post-restart recovery, idle queue, exact content, duplicate and changed or missing part rejection'
}
$config.directorHybrid.assembly='frames'
if ($ExportGraphs) { $graphs | ConvertTo-Json -Depth 48 -Compress | Set-Content -Encoding UTF8 -LiteralPath $ExportGraphs }
$h=$config.directorHybrid
$segments=$config.directorSegments
$h.totalSeconds=46
Assert-Rejected { Get-TestGraph } '时长之和'
$h.totalSeconds=45
$segments[2].transition='auto'
Assert-Rejected { Get-TestGraph } '尚未确定'
$segments[2].transition='continue'
$config.directorVideos=@([pscustomobject]@{file='fixture.mp4'})
Assert-Rejected { Get-TestGraph } '参考视频'
$config.directorVideos=@()
$config.directorSecondPass=$true
Assert-Rejected { Get-TestGraph } '单次采样'
$config.directorSecondPass=$false
$config.directorImages=@([pscustomobject]@{file='actor.png'},[pscustomobject]@{file='scene.png'})
$segments[0].imageNames=@('scene.png','actor.png')
$segments[1].imageNames=@('actor.png')
$segments[2].imageNames=@()
$filtered=Get-TestGraph
Assert-True ((($filtered.'7'.inputs.timeline_data|ConvertFrom-Json).images.name -join ',') -eq 'scene.png,actor.png') 'reference sequence'
Assert-True (($filtered.shot02_plan.inputs.timeline_data|ConvertFrom-Json).images.Count -eq 1) 'reference filter'
Assert-True (($filtered.shot03_plan.inputs.timeline_data|ConvertFrom-Json).images.Count -eq 0) 'no references'
$segments[1].imageNames=@('missing.png')
Assert-Rejected { Get-TestGraph } '素材找不到'
$config.directorImages=@()
$segments[0].imageNames=$null
$segments[1].imageNames=$null
$segments[2].imageNames=$null
$short=Get-HybridLayout ([pscustomobject]@{totalSeconds=2;overlap=56;strategy='continue'}) @([pscustomobject]@{duration=1},[pscustomobject]@{duration=1})
Assert-True ($short.shots[1].overlap -eq 22) 'short clip clamp'
$config.directorHybrid.noMusic=$false
Assert-True ((Get-TestGraph).shot01_encode.inputs.prompt -notmatch 'non_diegetic_music') 'music control'
$config.directorHybrid.noMusic=$true
$muted = Get-HybridPrompt ("non_diegetic_music:" + [char]10 + "old score" + [char]10 + "overall_soundscape: rain") $h
Assert-True ($muted -notmatch 'old score' -and $muted -match 'rain' -and $muted.EndsWith('non_diegetic_music: N/A')) 'multiline music instruction'
# 保存记录只能复用同一份镜头内容和同一条上游链，不能用请求指定磁盘路径。
$historyOut=@{}
foreach ($i in 1..5) {
    $id='shot{0:00}_save' -f $i
    $prefix=$first.$id.inputs.filename_prefix
    $historyOut[$id]=@{images=@(@{type='output';subfolder='video/H3Director/parts';filename=($prefix.Split('/')[-1]+'_00001_.mp4')})}
}
$script:history=@{mock=@{outputs=$historyOut}}
$segments[0].sourcePromptId='mock'
$resumed=Get-TestGraph
Assert-True ($resumed.shot01_load -and !$resumed.shot01_sample -and $resumed.shot02_sample) 'resume'
$segments[0].prompt='changed'
Assert-Rejected { Get-TestGraph } '未找到匹配'
$segments[0].prompt='动作 start'
foreach ($s in $segments) { $s.sourcePromptId='mock' }
$merged=Get-TestGraph
Assert-True ($merged.'9'._meta.joinOnly -and !$merged.'1' -and $merged.shot05_load) 'join only'
$segments[1].sourcePromptId=$null
$segments[1].prompt='new'
Assert-Rejected { Get-TestGraph } '未找到匹配'
$segments[2].sourcePromptId=$null
$redo=Get-TestGraph
Assert-True ($redo.shot04_load -and $redo.shot05_load -and $redo.shot03_sample) 'cut breaks dependency'
foreach ($s in $segments) { $s.sourcePromptId=$null }
if (-not $LiveSchema) {
    $script:missing='MiniMaxH3FiniteSegmentSampler'
    $caps=Get-ComfyCapabilities $endpoint -Force
    Assert-True ((Get-TestGraph).'8'.class_type -eq 'BasicGuider') 'hybrid independent of legacy sampler'
    Assert-True (((Get-SelfCheckReport $caps).modes|Where-Object mode -eq 'director').status -eq 'degraded') 'classic missing is not fatal to hybrid'
    $script:missing='MiniMaxH3TimelineEncoder'
    $caps=Get-ComfyCapabilities $endpoint -Force
    $classicOnly=(Get-SelfCheckReport $caps).modes|Where-Object mode -eq 'director'
    Assert-True ($classicOnly.status -eq 'degraded' -and $classicOnly.optionalMissing.node -contains 'MiniMaxH3TimelineEncoder') 'encoder missing is not fatal to classic'
    Assert-Rejected { Get-TestGraph } 'MiniMaxH3TimelineEncoder'
    foreach ($script:missing in @('TESpeedMiniMaxH3','H3ApplyEditMask')) {
        [void](Get-ComfyCapabilities $endpoint -Force)
        if ($script:missing -eq 'TESpeedMiniMaxH3') { Assert-True (-not (Get-TestGraph).'23') 'TE missing' }
        else { Assert-Rejected { Get-TestGraph } 'H3ApplyEditMask' }
    }
}
Write-Output "PASS: mixed, cut, continue, exact frame and sound layout, $($graphs.Count) graphs, TE/LoRA, reference selection, checkpoint reuse, invalid inputs"
