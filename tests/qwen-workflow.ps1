# 本文件不提交任务。-LiveSchema 模式只访问运行实例的节点定义和本机模型文件列表。
param([switch]$LiveSchema, [string]$ExportDir)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$endpoint = 'http://127.0.0.1:8188'
. (Join-Path $root 'server\load.ps1')
$script:TeSpeedStateDir = [IO.Path]::GetTempPath()
$fixture = Read-WorkflowTemplate 'qwen'
$unet = $fixture.'459:451'.inputs.unet_name
$clip = $fixture.'459:453'.inputs.clip_name
$vae = $fixture.'459:454'.inputs.vae_name
$names = @('Qwen2.1\示例 A.safetensors', 'Qwen2.1\示例 B.safetensors')
$manifest = @{}
foreach ($node in $fixture.PSObject.Properties) { $manifest[$node.Value.class_type] = @{} }
$manifest.LoraLoader = @{}
$manifest['Lora Loader (LoraManager)'] = @{input=@{required=@{loras=@('LORA_STACK')}};output=@('MODEL','CLIP')}
$manifest.KSampler = @{input=@{required=@{sampler_name=@(@('euler','heun'),@{});scheduler=@(@('simple','beta'),@{})}}}
$manifest.ResolutionSelector = @{input=@{required=@{aspect_ratio=@('COMBO',@{options=@('16:9 (Widescreen)')})}}}
Add-Type -AssemblyName System.Net.Http
$handler = New-Object Net.Http.HttpClientHandler
$handler.AllowAutoRedirect = $false
$client = New-Object Net.Http.HttpClient($handler)
function Invoke-Comfy($Method,$Url,$Body,$ContentType) {
    if ($Method -ne 'GET' -or $Url -notmatch '^http://127\.0\.0\.1:8188/(?:object_info(?:/[^?]+)?|models/[a-z_]+)$') { throw 'Unexpected request' }
    if ($LiveSchema) { return @{Success=$true;Bytes=$client.GetByteArrayAsync($Url).GetAwaiter().GetResult()} }
    if ($Url -eq "$endpoint/object_info") { $data=$manifest }
    elseif ($Url -match '/models/([a-z_]+)$') {
        $data=@{diffusion_models=@($unet);text_encoders=@($clip);vae=@($vae);loras=$names}[$Matches[1]]
    } else { $key=[uri]::UnescapeDataString($Url.Split('/')[-1]); $data=@{$key=$manifest[$key]} }
    return @{Success=$true;Bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $data -Depth 20 -Compress))}
}
function Check($ok,$label) { if (!$ok) {throw "FAIL $label"} }
function Reject($action,$match) {
    try { [void](& $action) } catch {if ($_.Exception.Message -match $match){return};throw}
    throw "Expected rejection $match"
}
function New-PictureConfig {
    [pscustomobject]@{
        mode='qwen-t2i'; prompt='薄雾中的竹林'; negativePrompt='水印'; referenceImages=@()
        unet=$unet; clip=$clip; vae=$vae; seed=0; steps=12; cfg=1; samplerName='euler'; scheduler='simple'
        megapixels=2; aspectRatio='16:9 (Widescreen)'; sizeMode='custom'; resolution=1024
        cacheDevice='auto'; cacheDtype='default'; loras=@(); loraLoader='auto'
    }
}
function Final-Picture($config,$case) {
    Assert-SelectedModelsExist $config $endpoint
    $g=Build-Workflow $config $endpoint
    Complete-RequiredInputs $g $endpoint
    Assert-WorkflowLinks $g
    $json=$g|ConvertTo-Json -Depth 100
    $summary=Get-QwenWorkflowSummary $g $config $true
    Check ($summary.steps -eq $config.steps -and $summary.imageCount -eq $config.referenceImages.Count -and $summary.workflowFingerprint.Length -eq 64) $case
    Check ($summary.loraCount -eq @(Get-ActiveLoras $config.loras).Count -and $summary.sizeMode -eq $config.sizeMode) 'effective LoRA and sizing'
    Check ($g.'459:458'.inputs.seed -eq $config.seed -and $g.'459:458'.inputs.cfg -eq $config.cfg) 'seed and cfg'
    Check ($g.'459:474'.inputs.prompt -eq $config.prompt -and $g.'459:474'.inputs.negative_prompt -eq $config.negativePrompt) 'prompt'
    Check ($g.'461'.class_type -eq 'SaveImageAdvanced' -and $g.'459:453'.inputs.type -eq 'qwen_image') 'template'
    if ($ExportDir) {
        [void][IO.Directory]::CreateDirectory($ExportDir)
        [IO.File]::WriteAllText((Join-Path $ExportDir "$case.json"),$json)
    }
    Write-Host "PASS $case $($summary.nodeCount) nodes $($summary.loraLoader) $($summary.imageCount) refs"
    return ($json|ConvertFrom-Json)
}
try {
    if ($LiveSchema) {
        $names=@(Get-ComfyModelNames $endpoint 'loras' | Where-Object {$_ -match '(?i)qwen[ _.]?2[.]1'} | Sort-Object | Select-Object -First 2)
        Check ($names.Count -eq 2) 'need two Qwen LoRA files for live testing'
    }
    $c=New-PictureConfig
    $g=Final-Picture $c 'text'
    Check (!$g.'470' -and !$g.'472' -and !$g.'459:479' -and !$g.'459:474'.inputs.'images.image_1') 'remove unused inputs'
    Check ($g.'459:469'.inputs.model[0] -eq '459:451' -and $g.'459:474'.inputs.clip[0] -eq '459:453') 'bypass'
    $c.mode='qwen-edit';$c.referenceImages=@('example.png');$c.sizeMode='reference'
    $c.loras=@([pscustomobject]@{name=$names[0];strength=0.8;clipStrength=0.25;active=$true},
        [pscustomobject]@{name='disabled.safetensors';strength=0.6;active=$false},
        [pscustomobject]@{name=$names[1];strength=-0.5;active=$true})
    $g=Final-Picture $c 'edit-manager'
    $lm=$g.'459:479'.inputs.loras.__value__
    Check ($lm.Count -eq 2 -and $lm[0].name -eq $names[0] -and $lm[1].name -eq $names[1]) 'LoRA order'
    Check ($lm[0].clipStrength -eq 0.25 -and $lm[1].clipStrength -eq -0.5) 'independent CLIP strength'
    Check (!$g.'459:468'.inputs.switch -and $g.'459:474'.inputs.clip[1] -eq 1 -and $g.'472') 'reference size and CLIP'
    $c.referenceImages=@('example.png','example.png');$c.sizeMode='custom';$c.steps=7;$c.seed=12345;$c.cfg=1.5;$c.loraLoader='official'
    $g=Final-Picture $c 'multi-official'
    Check ($g.'459:474'.inputs.'images.image_2'[0] -eq '470_2' -and $g.'459:468'.inputs.switch) 'autogrow and switch'
    Check (($g.'459:474'.inputs.clip -join ',') -eq '459:479_lora_1,1' -and $g.'459:469'.inputs.model[0] -eq '459:479_lora_1') 'chain ends'
    Check ($g.'459:479_lora_1'.inputs.model[0] -eq '459:479' -and $g.'459:479'.inputs.strength_clip -eq 0.25) 'official strength'
    $c.loras=@($c.loras[1]);$c.resolution=0
    $g=Final-Picture $c 'disabled'
    Check (!$g.'459:479' -and $g.'459:474'.inputs.resolution -eq 0) 'disabled and full size'
    $c.referenceImages=@('example.png')*16
    $c.cacheDevice='off'; $c.resolution=2048
    $g=Final-Picture $c 'sixteen'
    Check ($g.'459:474'.inputs.'images.image_16'[0] -eq '470_16' -and $g.'459:469'.inputs.device -eq 'off') '16 image slots'
    $c=New-PictureConfig
    $c.loras=@([pscustomobject]@{name=$names[0];strength=1;active=$true})
    $g=Final-Picture $c 'text-manager'
    Check ($g.'459:479'.inputs.loras.__value__ -is [array]) 'single LoRA wrapped'
    if (!$LiveSchema) {
        $g.'459:474'.inputs.clip=@('459:453',0)
        Reject { Get-QwenLoadedLoraCount $g } 'CLIP'
        $script:CapabilityCache[$endpoint].Data.LoraManager=$false
        $g=Final-Picture $c 'fallback'
        Check ($g.'459:479'.class_type -eq 'LoraLoader' -and $script:BuildWarnings.Count) 'official fallback'
        $c.loras[0].name='missing';Reject { Assert-SelectedModelsExist $c $endpoint } 'LoRA'
        $c=New-PictureConfig; $c.mode='qwen-edit'
        Reject {Build-Workflow $c $endpoint} '参考图'
        $c.referenceImages='image.png'; Reject {Build-Workflow $c $endpoint} '数组'
        $c.referenceImages=@($null,'image.png'); Reject {Build-Workflow $c $endpoint} '文件名'
        $c.referenceImages=@('../bad.png'); Reject {Build-Workflow $c $endpoint} '文件名'
        $c.referenceImages=@('x.png')*17; Reject {Build-Workflow $c $endpoint} '参考图'
        $c.referenceImages=@('x.png'); $c.steps=0; Reject {Build-Workflow $c $endpoint} '步数'
        $c.steps=12; $c.scheduler='invalid'; Reject {Build-Workflow $c $endpoint} '调度器'
        $c.scheduler='simple'; $c.resolution=51; Reject {Build-Workflow $c $endpoint} '分辨率'
        $c.resolution=1024; $c.loraLoader='unsupported'; Reject {Build-Workflow $c $endpoint} '加载器'
        $c.loraLoader='auto'; $c.seed=-1; Reject {Build-Workflow $c $endpoint} '种子'
        $c.seed=0; $c.cfg=101; Reject {Build-Workflow $c $endpoint} 'CFG'
        $c.cfg=1; $c.negativePrompt=@('bad'); Reject {Build-Workflow $c $endpoint} '提示词'
        $c.negativePrompt=''; [void]$script:CapabilityCache[$endpoint].Nodes.Remove('ImageCompare')
        $g=Final-Picture $c 'without-comparison'
        Check (!$g.'472' -and $g.'470' -and $g.'461') 'optional comparison'
        [void]$script:CapabilityCache[$endpoint].Nodes.Remove('TextEncodeQwenImage21')
        Reject {Build-Workflow $c $endpoint} 'TextEncodeQwenImage21'
    }
    'PASS Qwen workflow tests, no prompt submitted'
} finally { $client.Dispose() }
