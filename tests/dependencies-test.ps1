# 全程离线。只在本次新建的临时目录测试模型校验和内存保护节点。
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'server\load.ps1')
$temp = Join-Path ([IO.Path]::GetTempPath()) ('h3-deps-test-' + [guid]::NewGuid().ToString('N'))
$fixture = [IO.Directory]::CreateDirectory($temp).FullName
$script:TeSpeedStateDir = $fixture
$script:checks = 0
$url = 'http://127.0.0.1:55441'
function Check($Value, $Message) {
    if (!$Value) { throw "FAIL $Message" }
    $script:checks++
}
function Reject([scriptblock]$Code,[string]$Pattern) {
    try { & $Code | Out-Null } catch { Check ($_.Exception.Message -match $Pattern) "wrong error $($_.Exception.Message)"; return }
    throw "Accepted invalid input $Pattern"
}
function Get-DependencyRuntime([string]$ComfyUrl) {
    return @{ directory=$fixture; site=(Join-Path $fixture 'Lib\site-packages'); layout='模拟环境'; instance='test'; gitAllowed=$true }
}
$runtime = Get-DependencyRuntime $url
$manifest = $script:DependencyManifest
$script:all = @($manifest.packages.nodes + @('LoraLoader','LoraLoaderModelOnly'))
$script:models = @{}
foreach ($m in $manifest.models) {
    $type,$leaf=$m.path.Split('/')
    $script:models[$type] = @($script:models[$type] | Where-Object {$_}) + @("folder\$leaf")
}
$script:absent=@()
$script:installed=@{}
$script:startup=$script:installed
$script:hasManager=$true
$script:wrongSchema=$false
$script:inputOK=$true
$script:invalidList=$false
$script:badQueue=$false
$script:managerQueue=0
$script:flag='NodeVersionStatusActive'
$script:repo='https://github.com/kijai/ComfyUI-KJNodes'
$script:dependencies=@()
$script:torch='2.9.1+cu130'
$script:testBytes=[Text.Encoding]::UTF8.GetBytes('abc')
function Invoke-Comfy($Method,$Url,$Body,$ContentType) {
    if ($Method -ne 'GET') { throw "Unsafe request $Method" }
    if ($Url -like 'https://api.comfy.org/nodes/comfyui-kjnodes*') {
        if ($Url -like '*/versions/*') {
            $result=@{node_id='comfyui-kjnodes';version='1.5.0';status=$script:flag;dependencies=$script:dependencies}
        } else { $result=@{id='comfyui-kjnodes';repository=$script:repo} }
    } elseif ($Url -notlike 'http://127.0.0.1:55441/*') { throw 'unexpected endpoint' }
    elseif ($Url.EndsWith('/object_info')) {
        $result=@{}
        foreach ($k in $script:all) { if ($k -notin $script:absent) { $result[$k]=@{} } }
    } elseif ($Url -match '/object_info/(.+)$') {
        $k=[uri]::UnescapeDataString($Matches[1])
        $result=@{}
        if ($k -eq 'TESpeedMiniMaxH3') {
            $result[$k]=@{input=@{required=@{model=@('MODEL')}};output=@('MODEL')}
            if ($script:wrongSchema) { $result[$k].output=@('IMAGE') }
        } elseif ($k -eq 'Lora Loader (LoraManager)') {
            $result[$k]=@{input=@{required=@{loras=@('STACK')}};output=@('MODEL','CLIP')}
            if (!$script:inputOK) { $result[$k].input.required=@{} }
        } else { $result[$k]=@{input=@{required=@{output_mode=@('COMBO');preserve_audio_length=@('BOOLEAN')}}} }
    } elseif ($Url.EndsWith('/system_stats')) {
        $result=@{system=@{python_version='3.11.9';comfyui_version='0.45.2';pytorch_version=$script:torch;argv=@('DO-NOT-ECHO')}}
    } elseif ($Url -match '/models/(\w+)$') {
        $result=$script:models[$Matches[1]]
        if ($script:invalidList) { $result=@{error='invalid'} }
    } elseif ($Url.EndsWith('/manager/version')) {
        return @{Success=$script:hasManager;Bytes=[Text.Encoding]::UTF8.GetBytes('V3.42')}
    } elseif ($Url.EndsWith('/customnode/installed')) { $result=$script:installed }
    elseif ($Url.EndsWith('/customnode/installed?mode=imported')) { $result=$script:startup }
    elseif ($Url.EndsWith('/manager/queue/status')) { $result=@{is_processing=$false;in_progress_count=0;total_count=$script:managerQueue;done_count=0} }
    elseif ($Url.EndsWith('/queue')) {
        $result=@{queue_running=@();queue_pending=@()}
        if ($script:badQueue) { $result=@{} }
    } else { throw "Unknown route $Url" }
    return @{Success=$true;Bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $result -Compress -Depth 9))}
}
function Scan([bool]$Write=$true) { return Get-DependencyReport $url $Write -Force -Runtime $runtime }
function Row($Report,$Id) { return ($Report.packages + $Report.models) | Where-Object id -ceq $Id }
function Open-DependencyModelStream($Client,$Model) {
    return @{ stream=[IO.MemoryStream]::new($script:testBytes) }
}

try {
    foreach ($dir in 'custom_nodes','models\diffusion_models','models\vae','models\loras','models\text_encoders','Lib\site-packages\xformers-0.0.33.post2.dist-info') { [void][IO.Directory]::CreateDirectory((Join-Path $fixture $dir)) }
    [IO.File]::WriteAllText((Join-Path $runtime.site 'xformers-0.0.33.post2.dist-info\METADATA'),'Requires-Dist: torch==2.9.1')
    $ids=@($manifest.packages.id + $manifest.models.id)
    Check (($ids | Select-Object -Unique).Count -eq $ids.Count) 'unique manifest IDs'
    foreach ($template in $script:WorkflowTemplates.Keys) {
        $graph=Read-WorkflowTemplate $template
        if ($template -eq 'director') { $classes=$graph.nodes.type }
        else { $classes=$graph.PSObject.Properties.Value.class_type }
        # 这些 UI 辅助节点在提交 API 工作流之前必定删除。
        $removed='AIChatPrompt','AIPromptTemplate','SimpleMath+','GetImageSize','ImageScaleToTotalPixels','H3SigmaRefiner'
        $unknown=@($classes | Where-Object { $_ -and $_ -notin $removed -and $_ -notin $manifest.packages.nodes })
        Check (!$unknown.Count) "template mapping $template $unknown"
    }
    foreach ($m in $manifest.models) {
        Check ($m.size -gt 0 -and $m.sha256 -cmatch '^[a-f0-9]{64}$' -and $m.revision -match '^[a-f0-9]{40}$' -and $m.path.Split('/')[-1] -match $m.match) "model $($m.id)"
    }
    Check (Test-DependencyVersion '2.9.0+cu130' '==2.9') 'Python version zero padding with CUDA build'
    Check (Test-DependencyVersion '2.9' '>=2.9.0') 'short Python version'
    Check ((Test-DependencyVersion '2.0.0' '<2') -eq $false) 'strict comparison with a major version'
    Check ($null -eq (Test-DependencyVersion '1.2.3rc1' '>=1.2')) 'prerelease left to package manager'
    Check ($null -eq (Test-DependencyVersion '1.2.3' '>=99999999999999.0')) 'large metadata value does not interrupt scan'
    $good=Scan
    Check ($good.modes.Count -eq 8 -and @($good.modes | Where-Object status -ne 'ok').Count -eq 0) 'all eight modes ready'
    Check ($good.models.Count -eq 10 -and !($good.models | Where-Object state -ne 'ok')) 'models in subfolders'
    Check ($good.packages.Count -eq 12 -and !($good.packages | Where-Object action)) 'no unnecessary changes'
    Check (($good.environment | Where-Object label -eq xFormers).state -eq 'ok') 'xformers build matches'
    Check (($good|ConvertTo-Json -Depth 12) -notmatch 'DO-NOT-ECHO|site-packages|h3-deps-test-') 'no arguments or absolute paths in report'
    Check ((Row $good 'TE-Speed-MiniMaxH3').hint -match '采样验证') 'unknown runtime is not reported as tested'
    $script:torch='2.10.0+cu130'
    Check (((Scan).environment | Where-Object label -eq xFormers).state -eq 'conflict') 'xformers mismatch'
    $script:torch='2.9.1+cu130'
    $script:absent=@('ImageResizeKJv2','MiniMaxH3ReferenceSplitter','H3ApplyEditMask','TESpeedMiniMaxH3','Lora Loader (LoraManager)','H3DirectorShotMemory','TextEncodeQwenImage21')
    $kj=Row (Scan) 'ComfyUI-KJNodes'
    Check ($kj.state -eq 'partial' -and !$kj.action -and $kj.blocked.Count -eq 1 -and $kj.blocked[0] -eq 'seamless' -and $kj.affected -notcontains 'director') 'KJ per-mode impact'
    $script:absent+=@($manifest.packages|Where-Object id -in 'ComfyUI-KJNodes','ComfyUI-Fantastic-MiniMaxH3-PromptBuilder'|ForEach-Object { $_.nodes })
    $missing=Scan
    Check ((Row $missing 'ComfyUI-KJNodes').action -eq 'install') 'entire package missing'
    Check ((Row $missing 'ComfyUI-Fantastic-MiniMaxH3-PromptBuilder').action -eq 'install') 'prompt builder'
    Check (!(Row $missing 'comfyui-h3-editor').action) 'restricted package stays manual'
    Check ((Row $missing 'ComfyUI-Lora-Manager').state -eq 'fallback') 'official fallback'
    Check ((Row $missing 'TE-Speed-MiniMaxH3').action -eq 'install' -and !(Row $missing 'TE-Speed-MiniMaxH3').blocked.Count) 'optional acceleration'
    Check ((Row $missing 'h3-director-memory').action -eq 'install') 'only install missing bundled file'
    Check ((Row $missing 'comfy-core').blocked.Count -eq 2 -and !(Row $missing 'comfy-core').action) 'built-in update is manual'
    Check (!((Scan $false).packages | Where-Object action)) 'read-only report'
    $script:hasManager=$false
    Check (!(Row (Scan) 'ComfyUI-KJNodes').action) 'Manager absent'
    $script:hasManager=$true
    $entry=@{ver='1.5.0';enabled=$false;cnr_id='comfyui-kjnodes';aux_id=''}
    $script:installed['ComfyUI-KJNodes']=$entry
    Check ((Row (Scan) 'ComfyUI-KJNodes').action -eq 'enable') 'disabled'
    $entry.enabled=$true
    $script:startup=@{}
    Check ((Row (Scan) 'ComfyUI-KJNodes').state -eq 'restart') 'pending restart'
    $script:startup=$script:installed
    $entry.ver='1.4.9'
    Check ((Row (Scan) 'ComfyUI-KJNodes').action -eq 'update') 'deficient older version'
    $entry.ver='1.5.3'
    Check (!(Row (Scan) 'ComfyUI-KJNodes').action) 'no downgrade'
    $entry.ver='1.5.0'; $entry.aux_id='unknown/other'
    Check ((Row (Scan) 'ComfyUI-KJNodes').state -eq 'conflict') 'source mismatch'
    $entry.aux_id=''
    $dir=[IO.Directory]::CreateDirectory((Join-Path $fixture 'custom_nodes\ComfyUI-KJNodes'))
    [IO.File]::WriteAllText((Join-Path $dir.FullName 'requirements.txt'),'color-matcher')
    Check ((Row (Scan) 'ComfyUI-KJNodes').action -eq 'repair') 'verified package dependency repair'
    [IO.File]::WriteAllText((Join-Path $dir.FullName 'requirements.txt'),'torch==0.0.0')
    Check (!(Row (Scan) 'ComfyUI-KJNodes').action) 'core changes manual'
    $script:installed.Clear()
    Check ((Row (Scan) 'ComfyUI-KJNodes').state -eq 'unloaded' -and !(Row (Scan) 'ComfyUI-KJNodes').action) 'unregistered plugin directory is protected'
    $disabled=[IO.Directory]::CreateDirectory((Join-Path $fixture 'custom_nodes\.disabled\TE-Speed-MiniMaxH3'))
    Check ((Row (Scan) 'TE-Speed-MiniMaxH3').state -eq 'disabled' -and !(Row (Scan) 'TE-Speed-MiniMaxH3').action) 'unregistered disabled directory'
    $script:absent=@()
    $script:wrongSchema=$true; $script:inputOK=$false
    $bad=Scan
    Check ((Row $bad 'TE-Speed-MiniMaxH3').state -eq 'conflict' -and !(Row $bad 'TE-Speed-MiniMaxH3').action) 'schema mismatch'
    Check ((Row $bad 'ComfyUI-Lora-Manager').state -eq 'conflict') 'invalid LoRA port'
    $script:wrongSchema=$false; $script:inputOK=$true
    $script:TeSpeedRuntime[$url]='incompatible'
    Check ((Row (Scan) 'TE-Speed-MiniMaxH3').hint -match '_forward') 'runtime marker'
    $script:TeSpeedRuntime.Clear()
    $script:invalidList=$true
    Check (!((Scan).models | Where-Object state -ne 'unknown')) 'failed enumeration is not missing'
    $script:invalidList=$false; $script:models.diffusion_models=@('MiniMaxH3_FL2VA_bf16.safetensors')
    $different=Scan
    Check ((Row $different 'h3-fl').state -eq 'alternative' -and !(Row $different 'h3-fl').action) 'model variant'
    Check ((Row $different 'h3-ref').action -eq 'download') 'only confirmed absent model'

    foreach ($address in 'http://localhost:8188','https://127.0.0.1','http://[::1]:8188') { Check (Test-LocalComfyUrl $address) "local $address" }
    foreach ($address in 'http://localhost.attacker.com','http://localhost:8188/any','http://localhost@somehost','http://192.168.1.1:8188','http://localhost:8188?url=foo') { Check (!(Test-LocalComfyUrl $address)) "not local $address" }
    $script:badQueue=$true
    Reject { Test-DependencyIdle $url $true } '队列'
    $script:badQueue=$false; $script:managerQueue=1
    Reject { Test-DependencyIdle $url $true } '其他'
    $script:managerQueue=0
    $package=$manifest.packages|Where-Object id -eq 'ComfyUI-KJNodes'
    Assert-DependencyRelease $package $package.version
    $script:flag='NodeVersionStatusFlagged'
    Reject { Assert-DependencyRelease $package $package.version } '状态'
    $script:flag='NodeVersionStatusActive'; $script:dependencies=@('torch==1.0.0')
    Reject { Assert-DependencyRelease $package $package.version } '运行库'
    $script:dependencies=@();$script:repo='https://github.com/someone/another'
    Reject { Assert-DependencyRelease $package $package.version } '来源'
    $script:testModel=@{ id='sample';label='mock';path='vae/tiny.safetensors';size=3;sha256='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
    $run=@{view=@{};url=$url;instance='test';manager=$true;signal=@{cancel=$false}}
    $item=@{}
    Check (!(Get-DependencyDestination $runtime @{path='vae/../attack.safetensors'})) 'traversal rejected'
    $script:testBytes=[Text.Encoding]::UTF8.GetBytes('bad')
    Reject { Save-DependencyModel $run $testModel $item } 'SHA-256'
    Check (!(Get-ChildItem (Join-Path $fixture 'models\vae') -Force)) 'no broken model or partial files'
    $script:testBytes=[Text.Encoding]::UTF8.GetBytes('abc')
    $run.signal.cancel=$true
    Reject { Save-DependencyModel $run $testModel $item } '取消'
    $run.signal.cancel=$false
    Save-DependencyModel $run $testModel $item
    Check ([IO.File]::ReadAllText((Join-Path $fixture 'models\vae\tiny.safetensors')) -ceq 'abc') 'verified atomic placement'
    Reject { Save-DependencyModel $run $testModel $item } '同名'
    $bundle=$manifest.packages|Where-Object bundled
    Install-DependencyPackage $run $bundle @{action='install'}
    Check ((Get-FileHash (Join-Path $fixture 'custom_nodes\h3_director_memory.py')).Hash -eq (Get-FileHash (Join-Path $root 'server\comfy\h3_director_memory.py')).Hash) 'only bundle copied'
    Reject { Install-DependencyPackage $run $bundle @{action='install'} } '同名'
    function Start-DependencyWorker($Plan,$Items,[bool]$Restart) { $script:approved=@($Items.id) }
    $token=New-DependencyPlan $missing $runtime $url $script:DependencyPlans
    $data=[pscustomobject]@{token=$token;ids=@('ComfyUI-KJNodes');restart=$true}
    Reject { Confirm-DependencyPlan $data 'http://localhost:55441' } '失效'
    $data.ids=@('comfy-core')
    Reject { Confirm-DependencyPlan $data $url } '可执行'
    $data.ids=@('ComfyUI-KJNodes','ComfyUI-KJNodes')
    Reject { Confirm-DependencyPlan $data $url } '可执行'
    $data.ids=@('ComfyUI-KJNodes')
    Confirm-DependencyPlan $data $url
    Check ($script:approved.Count -eq 1 -and $script:approved[0] -eq 'ComfyUI-KJNodes') 'exact confirmed ID'
    Reject { Confirm-DependencyPlan $data $url } '失效'
    $data.token=New-DependencyPlan $different $runtime $url $script:DependencyPlans
    $data.ids=@('h3-ref','qwen-unet'); $data.restart=$false
    Reject { Confirm-DependencyPlan $data $url } '单独'
    $script:DependencyPlans[$data.token].expires=[datetime]::UtcNow.AddSeconds(-5)
    Reject { Confirm-DependencyPlan $data $url } '失效'
    Write-Output "PASS $script:checks dependency checks, including version, safety, queue and download simulations"
} finally {
    if ($fixture -eq $temp -and [IO.Path]::GetDirectoryName($fixture) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
        [IO.Path]::GetFileName($fixture) -match '^h3-deps-test-[a-f0-9]{32}$') {
        [IO.Directory]::Delete($fixture,$true)
    }
}
