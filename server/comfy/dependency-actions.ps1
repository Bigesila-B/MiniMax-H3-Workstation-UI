# Manager 负责节点与 Python 依赖。工作站不运行 git、pip 和来自浏览器的命令。
function New-DependencyHttpClient([int]$Seconds, [switch]$Local) {
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    if ($Local) { $handler.UseProxy = $false }
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [timespan]::FromSeconds($Seconds)
    return $client
}

function Assert-DependencyRelease($Package, [string]$Version) {
    if ($Package.registry -notmatch '^[a-z0-9_.-]+$' -or $Version -notmatch '^\d+\.\d+\.\d+$') { throw '缺少已登记的节点版本。' }
    $http = New-DependencyHttpClient 15
    try {
        $base = "https://api.comfy.org/nodes/$($Package.registry)"
        $node = Read-DependencyJson $base
        $release = Read-DependencyJson "$base/versions/$Version"
    } catch { throw '无法核实 Comfy Registry 的版本状态。请稍后重试，或在 Manager 里检查。' }
    finally { $http.Dispose() }
    if ($node.id -ne $Package.registry -or ($node.repository -replace '\.git/?$|/$','') -ne "https://github.com/$($Package.repo)" -or
        $release.node_id -ne $Package.registry -or $release.version -cne $Version -or
        $release.status -cne 'NodeVersionStatusActive' -or $release.deprecated) {
        throw '注册表来源或版本状态有变化，已跳过。请先核对作者发布信息。'
    }
    foreach ($requirement in $release.dependencies) {
        if ($requirement -match '^\s*(torch(vision|audio)?|xformers|triton|nvidia-(cuda|cudnn|cublas))\b|://|^\s*-') {
            throw '此版本直接涉及核心运行库或外部安装来源，请使用原启动器人工核对。'
        }
    }
}

function Send-DependencyManager([string]$ComfyUrl, [string]$Path, $Data) {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($Data | ConvertTo-Json -Compress -Depth 5))
    try { $reply = Invoke-Comfy 'POST' ($ComfyUrl + $Path) $bytes 'application/json' }
    catch { throw 'Manager 连接中断，请先查看启动日志和安装队列。' }
    if (!$reply.Success) {
        $why = [Text.Encoding]::UTF8.GetString($reply.Bytes)
        if ($why -match 'comfyui_outdated') { throw 'Manager 要求更新 ComfyUI，请通过原启动器处理。' }
        if ($why -match 'allow_git_url_install') { throw 'Manager 未允许从 Git 安装。请通过原启动器处理，工作站不会改动安全设置。' }
        if ($reply.StatusCode -in 401,403 -or $why -match 'security') { throw 'Manager 权限策略拒绝了此操作。请检查 Manager 的提示。' }
        throw "Manager 返回 HTTP $($reply.StatusCode)，请查看 ComfyUI 日志。"
    }
}

function Test-DependencyIdle([string]$ComfyUrl, [bool]$Manager) {
    try { $queue = Read-DependencyJson "$ComfyUrl/queue" }
    catch { throw '无法确认 ComfyUI 任务状态，已停止操作。' }
    if ($queue.queue_running -isnot [array] -or $queue.queue_pending -isnot [array]) { throw '无法核实 ComfyUI 队列，已停止操作。' }
    if ($queue.queue_running.Count -or $queue.queue_pending.Count) { return $false }
    if ($Manager) {
        $other = Get-DependencyManagerQueue $ComfyUrl
        if ($other.busy) { return $false }
        if ($other.pending) { throw 'Manager 内有其他待执行的操作。请先处理原队列，工作站不会启动或清空它。' }
    }
    return $true
}

function Wait-DependencyIdle($Run) {
    $limit = [datetime]::UtcNow.AddHours(1)
    while (!$Run.signal.cancel) {
        if (Test-DependencyIdle $Run.url $Run.manager) { return }
        $Run.signal.exclusive = $false
        if ([datetime]::UtcNow -gt $limit) { throw '等待队列空闲超时。请在任务结束后重新检测。' }
        Write-DependencyProgress $Run 'waiting' '正在等待生成任务和 Manager 队列空闲。'
        Start-Sleep -Milliseconds 2000
    }
    throw '已取消。'
}

function Install-DependencyPackage($Run, $Package, $Item) {
    if ($Package.registry) { Assert-DependencyRelease $Package $Item.target }
    Wait-DependencyIdle $Run
    $Run.signal.exclusive = $true
    $runtime = Get-DependencyRuntime $Run.url
    if ($Run.instance -ne [string]$runtime.instance) { throw 'ComfyUI 进程已变化，请重新检测。' }
    Write-DependencyProgress $Run 'installing' ("正在处理 " + $Package.label)
    if ($Package.bundled) {
        $destination = Get-DependencyDestination $runtime $Package
        if (!$destination) { throw '未确认安全的 custom_nodes 目录或已有同名文件。' }
        $source = Join-Path $PSScriptRoot 'h3_director_memory.py'
        if (!$Run.signal.cancel) { [IO.File]::Copy($source,$destination,$false) } else { throw '已取消。' }
        return
    }
    $inventory = Get-DependencyInventory $Run.url
    if ($null -eq $inventory) { throw '无法检查当前安装记录，已停止。' }
    $old = Find-DependencyPackage $inventory $Package
    if (!$old) { $old = Get-DependencyLocalPackage $runtime $Package }
    if (($Item.action -eq 'install' -and $old) -or ($Item.action -ne 'install' -and
        (!$old -or $old.version -ne $Item.version -or $old.registry -ne $Package.registry -or
        ($old.repo -and $old.repo -ne $Package.repo) -or $old.enabled -eq ($Item.action -eq 'enable')))) {
        throw '安装记录已更改，请重新检测。'
    }
    if (!(Test-DependencyIdle $Run.url $true) -or $Run.signal.cancel) { throw '队列状态已变化或操作已取消。' }
    if ($Package.git -and $Item.action -eq 'install' -and $Package.repo -match '^[\w.-]+/[\w.-]+$') {
        Send-DependencyManager $Run.url '/customnode/install/git_url' @{url="https://github.com/$($Package.repo)"}
    } elseif ($Package.registry) {
        $payload = @{
            ui_id=[guid]::NewGuid().ToString('N'); id=$Package.registry; version=$Item.target
            selected_version=$Item.target; channel='default'; mode='cache'
        }
        if ($Item.action -eq 'enable') { $payload.skip_post_install = $true }
        $operation = if ($Item.action -eq 'repair') { 'fix' } else { 'install' }
        Send-DependencyManager $Run.url "/manager/queue/$operation" $payload
        $state = Get-DependencyManagerQueue $Run.url
        if (!$state.busy -and $state.pending -eq 1 -and $Item.action -ne 'enable') {
            Send-DependencyManager $Run.url '/manager/queue/start' @{}
        } elseif ($state.pending -or $state.busy -or $Item.action -ne 'enable') {
            throw 'Manager 的实际队列和本次操作不一致，请打开 Manager 核对。'
        }
        $limit = [datetime]::UtcNow.AddMinutes(20)
        do {
            $state = Get-DependencyManagerQueue $Run.url
            if (!$state.busy -and !$state.pending) { break }
            if ([datetime]::UtcNow -gt $limit) { throw 'Manager 仍在执行。请在原队列查看进度，避免重复提交。' }
            Start-Sleep -Milliseconds 900
        } while ($true)
    } else { throw '该项目需要手动处理。' }
    $installed = Find-DependencyPackage (Get-DependencyInventory $Run.url) $Package
    # Manager 可在下次启动时执行 CNR 版本切换。只接受原版本暂时仍在的情形，
    # 复检时必须同时看到目标版本和预期的节点，不能把队列受理当成切换成功。
    if ($Item.action -eq 'update' -and $installed.enabled -and $installed.registry -eq $Package.registry -and
        $installed.version -eq $Item.version -and (!$installed.repo -or $installed.repo -eq $Package.repo)) {
        $Item.deferred = $true
        return
    }
    if (!$installed.enabled -or ($Package.registry -and ($installed.registry -ne $Package.registry -or $installed.version -ne $Item.target)) -or
        ($installed.repo -and $installed.repo -ne $Package.repo)) {
        throw 'Manager 未确认已启用目标版本，请查看安装日志，再重新检测。'
    }
}

# 模型单独确认，不经过 Manager 的任意 URL 下载接口。
function Open-DependencyModelStream($Client, $Model) {
    if ($Model.repo -notin 'Comfy-Org/MiniMax-H3','Comfy-Org/Qwen-Image-2.1' -or $Model.revision -notmatch '^[0-9a-f]{40}$') {
        throw '模型来源未登记。'
    }
    $url = [uri]"https://huggingface.co/$($Model.repo)/resolve/$($Model.revision)/$($Model.path)"
    for ($n=0; $n -le 5; $n++) {
        if ($url.Scheme -ne 'https' -or !$url.IsDefaultPort -or $url.UserInfo -or $url.DnsSafeHost -notmatch '(^|\.)(huggingface\.co|hf\.co)$') { throw '模型重定向到了未授权的站点。' }
        try { $response = $Client.GetAsync($url, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult() }
        catch { throw '无法连接模型仓库，请检查网络后重试。' }
        if ([int]$response.StatusCode -in 301,302,303,307,308 -and $response.Headers.Location) {
            $url = [uri]::new($url, $response.Headers.Location)
            $response.Dispose()
            continue
        }
        if ([int]$response.StatusCode -ne 200 -or ($response.Content.Headers.ContentLength -and $response.Content.Headers.ContentLength -ne $Model.size)) {
            $response.Dispose()
            throw '模型仓库未返回预期大小的文件。'
        }
        return @{ response=$response; stream=$response.Content.ReadAsStreamAsync().GetAwaiter().GetResult() }
    }
    throw '模型下载重定向过多。'
}

function Save-DependencyModel($Run, $Model, $Item) {
    $runtime = Get-DependencyRuntime $Run.url
    if ($Run.instance -ne [string]$runtime.instance) { throw 'ComfyUI 进程已变化，请重新检测。' }
    $file = Get-DependencyDestination $runtime $Model
    if (!$file -or $Model.size -le 0 -or $Model.sha256 -notmatch '^[0-9a-f]{64}$') { throw '无法核实下载目标，或已存在同名文件。' }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($file))
    if ($drive.AvailableFreeSpace -lt ($Model.size + 1GB)) { throw '磁盘空间不足。请为模型和至少 1 GiB 剩余空间腾出位置。' }
    $tmp = $file + '.' + [guid]::NewGuid().ToString('N') + '.part'
    $client = New-DependencyHttpClient 40
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = $null
    $download = $null
    $created = $false
    $timeout = [Threading.CancellationTokenSource]::new()
    try {
        $Item.total = $Model.size
        $Item.bytes = [long]0
        Write-DependencyProgress $Run 'downloading' ("正在下载 " + $Model.label)
        $download = Open-DependencyModelStream $client $Model
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
        if ((Get-DependencyDestination $runtime $Model) -ne $file) { throw '下载目录已更改。' }
        $stream = [IO.File]::Open($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $created = $true
        $buffer = New-Object byte[] (1MB)
        $watch = [diagnostics.stopwatch]::StartNew()
        while (!$Run.signal.cancel) {
            $timeout.CancelAfter(60000)
            $count = $download.stream.ReadAsync($buffer,0,$buffer.Length,$timeout.Token).GetAwaiter().GetResult()
            if (!$count) { break }
            $Item.bytes += $count
            if ($Item.bytes -gt $Model.size) { throw '下载超过预期大小。' }
            [void]$sha.TransformBlock($buffer,0,$count,$buffer,0)
            $stream.Write($buffer,0,$count)
            if ($watch.ElapsedMilliseconds -gt 450) { Write-DependencyProgress $Run 'downloading' ("正在下载 " + $Model.label); $watch.Restart() }
        }
        $stream.Dispose()
        if ($Run.signal.cancel) { throw '已取消模型下载。' }
        [void]$sha.TransformFinalBlock($buffer,0,0)
        if ($Item.bytes -ne $Model.size -or [BitConverter]::ToString($sha.Hash).Replace('-','') -ne $Model.sha256) {
            throw '模型大小或 SHA-256 校验不符，已丢弃临时文件。'
        }
        $current = Get-DependencyRuntime $Run.url
        if ($Run.instance -ne [string]$current.instance -or (Get-DependencyDestination $current $Model) -ne $file -or $Run.signal.cancel) {
            throw '下载目标已变化或任务已取消。'
        }
        [IO.File]::Move($tmp,$file)
        $created = $false
    } finally {
        if ($stream) { $stream.Dispose() }
        if ($download.stream) { $download.stream.Dispose() }
        if ($download.response) { $download.response.Dispose() }
        $timeout.Dispose()
        $sha.Dispose()
        $client.Dispose()
        if ($created -and [IO.File]::Exists($tmp) -and (Test-LoraContained $tmp $runtime.directory)) { [IO.File]::Delete($tmp) }
    }
}
