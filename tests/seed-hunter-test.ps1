# 默认离线；-LiveSchema 仅允许对本机 /object_info 发 GET，禁止任何队列或文件写入请求。
param([switch]$LiveSchema, [string]$ExportGraphs)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'server\load.ps1')
$script:TeSpeedStateDir = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
$baseUrl = 'http://127.0.0.1:8188'
if ($LiveSchema) {
    Add-Type -AssemblyName System.Net.Http
    $http = [System.Net.Http.HttpClient]::new()
}
function Assert-Test($condition, $why) { if (-not $condition) { throw "FAIL: $why" } }
function Assert-Rejected($action, $pattern) {
    try { & $action | Out-Null } catch { if ($_.Exception.Message -match $pattern) { return }; throw }
    throw "Should have rejected: $pattern"
}
$media = [pscustomobject]@{ file = 'minimax_h3/fixture.mp4 [input]'; kind='video'; duration=45; width=1280; height=720; has_audio=$true }
$absent = ''
$beta = $true
function Invoke-Comfy {
    param($Method, $Url, $Body, $ContentType, $Headers)
    if ($LiveSchema) {
        if ($Method -ne 'GET' -or $Url -notmatch '^http://127\.0\.0\.1:8188/object_info(?:/[^/?]+)?$') { throw "Unexpected request: $Method $Url" }
        return @{Success=$true; Bytes=$http.GetByteArrayAsync($Url).GetAwaiter().GetResult()}
    }
    $result = @{}
    if ($Url -eq "$baseUrl/minimax_h3/token" -and $Method -eq 'GET') {
        $result.token = 'mock-session'
    } elseif ($Url -eq "$baseUrl/minimax_h3/upload" -and $Method -eq 'POST') {
        Assert-Test ($Headers['X-MiniMaxH3-Token'] -eq 'mock-session') 'missing session header'
        $result = $media
    } elseif ($Url -eq "$baseUrl/object_info") {
        foreach ($name in ($script:SeedHunterNodes + @('LoraLoaderModelOnly','Lora Loader (LoraManager)','ModelAttentionBackend','BlockSparseAttention'))) {
            if ($name -ne $absent) { $result[$name]=@{} }
        }
    } elseif ($Url -match '/object_info/(.+)$') {
        $name = [uri]::UnescapeDataString($Matches[1])
        $result[$name] = @{}
        if ($name -eq 'BasicScheduler') {
            $options = @('simple')
            if ($beta) { $options += 'beta57' }
            $result[$name] = @{input=@{required=@{scheduler=@('COMBO',@{options=$options})}}}
        }
        if ($name -eq 'ModelAttentionBackend') {
            $result[$name] = @{input=@{required=@{attention=@('COMBO',@{options=@('comfy kitchen attention')})}}}
        }
        if ($name -eq 'Lora Loader (LoraManager)') {
            $result[$name] = @{input=@{required=@{loras=@('LORAS',@{})}};output=@('MODEL','CLIP')}
        }
    } else { throw "Unexpected request: $Method $Url" }
    return @{ Success=$true; Bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $result -Depth 12 -Compress)) }
}
if (-not $LiveSchema) {
    $r = Receive-SeedHunterVideo $baseUrl ([byte[]]@(1)) 'multipart/form-data; boundary=test'
    Assert-Test ($r.hasAudio -and $r.sourceId.Length -eq 32 -and -not $r.file -and -not $r.token) 'upload metadata'
    $id = $r.sourceId
    $media.file = '../bad.mp4 [input]'
    Assert-Rejected { Receive-SeedHunterVideo $baseUrl ([byte[]]@(1)) 'multipart/form-data; boundary=test' } '画幅'
} else {
    $id = 'mock-live'
    $script:SeedHunterSources[$id] = @{Comfy=$baseUrl; Media=$media}
}
$config = [pscustomobject]@{
    mode='seamless'; workflowFile='minimaxH3无缝续接SeedHunter.json'
    unet='minimax_h3_fl2va_pruned_int8_convrot.safetensors'; clip='qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'
    videoVae='minimax_h3_video_vae_int8_convrot.safetensors'; audioVae='minimax_h3_audio_vae_fp32.safetensors'
    prompt='保持镜头连续，人物向前走'; steps=6; samplerName='lcm'; seed=0; loras=@(); loraLoader='auto'
    aspectRatio='16:9'; megapixels=0.5; duration=7; sourceId=$id
    seamless=[pscustomobject]@{output='full'; overlap=39; mask='ease_in'; audio='follow'; scheduler='beta57'; sla=$false; start=0; end=$null}
}
function Get-TestGraph {
    $g = Build-Workflow $config $baseUrl
    Complete-RequiredInputs $g $baseUrl
    Assert-WorkflowLinks $g
    $g = $g | ConvertTo-Json -Depth 100 -Compress | ConvertFrom-Json
    if ($LiveSchema) {
        foreach ($p in $g.PSObject.Properties) {
            $schema = Get-ComfyNodeSchema $baseUrl $p.Value.class_type
            Assert-Test ($null -ne $schema) $p.Value.class_type
            foreach ($req in $schema.input.required.PSObject.Properties) {
                Assert-Test ($p.Value.inputs.PSObject.Properties[$req.Name] -or @($p.Value.inputs.PSObject.Properties.Name -like "$($req.Name).*").Count) "$($p.Name) missing $($req.Name)"
            }
            foreach ($f in $p.Value.inputs.PSObject.Properties) {
                if ($f.Value -isnot [array]) { continue }
                $up = Get-ComfyNodeSchema $baseUrl (Get-Node $g $f.Value[0]).class_type
                Assert-Test ($f.Value[1] -lt $up.output.Count) "$($p.Name) bad port: $($f.Value -join ',')"
            }
        }
    }
    return $g
}
$graphs = [ordered]@{}
foreach ($output in 'full','overlap','new') {
    foreach ($sound in 'source','silent','mute') {
        foreach ($overlap in 22,39,56) {
            $script:SeedHunterSources[$id].Media.has_audio = $sound -ne 'silent'
            $o = $config.seamless
            $o.audio = if ($sound -eq 'mute') { 'mute' } else { 'follow' }
            $o.output = $output
            $o.overlap = $overlap
            $o.mask = if ($output -eq 'new') { 'none' } else { 'ease_in' }
            $o.sla = $overlap -eq 56
            $config.steps = if ($o.sla) { 8 } else { 6 }
            $g = Get-TestGraph
            $summary = Get-SeedHunterSummary $g $config
            $info = Get-H3RenderInfo $g $config
            $key = "$output-$sound-$overlap"
            $graphs[$key] = $g
            $items = @($g.'416'.inputs.media_state | ConvertFrom-Json)
            Assert-Test ($items.Count -eq 1 -and $items[0].file -eq 'minimax_h3/fixture.mp4 [input]' -and $items[0].has_audio -eq ($sound -eq 'source')) "$key paired media"
            Assert-Test ($g.'764'.inputs.length -eq 175 -and $g.'5'.inputs.length -eq 175 -and $g.'841:805'.inputs.frames -eq 175 -and $g.'747'.inputs.length -eq $overlap) "$key frame count"
            Assert-Test ($g.'125:12'.inputs.latent_image[0] -eq '772' -and $g.'772'.inputs.source_video[0] -eq '747' -and $g.'259'.inputs.samples[1] -eq 1) "$key sampling path"
            Assert-Test ($info.steps -eq $config.steps -and $info.seed -eq 0 -and -not $info.teEnabled -and $info.loraCount -eq 0 -and !$g.'554') "$key sampler"
            Assert-Test ($summary.newFrames -eq 175-$overlap -and $summary.sla -eq $o.sla -and $summary.output -eq $output -and $summary.mask -eq $o.mask) "$key summary"
            Assert-Test ($summary.audioOutput -eq ($sound -ne 'mute') -and $summary.audioGuide -eq ($sound -eq 'source')) "$key audio"
            Assert-Test ([bool]$g.'368' -eq ($output -eq 'full') -and [bool]$g.'952' -eq ($output -eq 'new')) "$key branches"
            if ($sound -ne 'mute') {
                $skip = if ($output -eq 'overlap') {0} else {$overlap}
                Assert-Test ([Math]::Abs($g.'815'.inputs.start_index*24-$skip) -lt 0.0001) "$key audio start"
                Assert-Test ([bool]$g.'326' -eq ($output -eq 'full')) "$key audio join"
            } else { Assert-Test (!$g.'258' -and !$g.'825') "$key muted branch" }
        }
    }
}
if ($ExportGraphs) { $graphs | ConvertTo-Json -Depth 100 -Compress | Set-Content -LiteralPath $ExportGraphs -Encoding UTF8 }
Write-Output "PASS: $($graphs.Count) single-pass continuations, linked audio/video, no submissions (LiveSchema=$LiveSchema)"
if ($LiveSchema) { $http.Dispose(); return }
$o.start=3.25; $o.end=8.75; $o.output='full'; $o.overlap=39; $o.sla=$false; $o.audio='follow'
$config.duration=8
$config.loras=@(@{ name='a'; strength=0.8 },@{name='skip';strength=1;active=$false},@{name='b'; strength=0.3})
$g = Get-TestGraph
Assert-Test ($g.'764'.inputs.length -eq 192 -and $g.'554'.inputs.loras.__value__.Count -eq 2) 'LoRA Manager values'
Assert-Test (($g.'416'.inputs.media_state | ConvertFrom-Json).trim.start -eq 3.25) 'trim source'
$config.loraLoader='official'
$g = Get-TestGraph
Assert-Test ($g.'554'.inputs.lora_name -eq 'a' -and $g.'554_lora_1'.inputs.strength_model -eq 0.3 -and $g.'22:7'.inputs.model[0] -eq '554_lora_1') 'ordered model LoRAs'
Assert-Test ((Get-WorkflowFingerprint $g) -eq (Get-WorkflowFingerprint (Get-TestGraph))) 'unstable graph fingerprint'
foreach ($bad in @(@('overlap',40,'重叠帧'),@('output','bad','输出'),@('start',8.5,'太短'),@('end',77,'起止时间'),@('mask','fast','衔接'))) {
    $old = $o.($bad[0]); $o.($bad[0]) = $bad[1]
    Assert-Rejected { Get-TestGraph } $bad[2]
    $o.($bad[0]) = $old
}
$config.duration=1
Assert-Rejected { Get-TestGraph } '采样时长'
$config.duration=8
$script:SeedHunterSources[$id].Comfy='another'
Assert-Rejected { Get-TestGraph } '失效'
$script:SeedHunterSources[$id].Comfy=$baseUrl
$absent='H3ApplyEditMask'
$caps = Get-ComfyCapabilities $baseUrl -Force
Assert-Rejected { Get-TestGraph } 'H3ApplyEditMask'
$check = Get-SelfCheckReport $caps
Assert-Test (($check.modes | Where-Object mode -eq 'seamless').status -eq 'unavailable') 'self check missing edit mask'
$absent='ModelAttentionBackend'
[void](Get-ComfyCapabilities $baseUrl -Force)
$g=Get-TestGraph
Assert-Test ($g.'554'.inputs.model[0] -eq '171:4' -and !$g.'196') 'attention fallback'
$beta=$false
[void](Get-ComfyCapabilities $baseUrl -Force)
Assert-Rejected { Get-TestGraph } 'beta57'
$o.scheduler='simple'
Assert-Test ((Get-TestGraph).'22:7'.inputs.scheduler -eq 'simple') 'explicit scheduler'
Write-Output 'PASS: metadata, trim, ordered LoRAs, fallback, invalid options, self-check, fingerprints'
