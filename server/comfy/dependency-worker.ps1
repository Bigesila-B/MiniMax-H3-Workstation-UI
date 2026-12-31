# 单次确认对应一个后台任务。轮询使用原子替换的 JSON 快照，不跨线程枚举可变对象。
function Write-DependencyProgress($Run, [string]$Stage, [string]$Message) {
    $Run.view.stage = $Stage
    $Run.view.message = $Message
    $Run.signal.json = $Run.view | ConvertTo-Json -Compress -Depth 7
}

function Get-DependencyError($Record) {
    # 外部异常中可能包含本机路径或下载签名，只透出工作站自己的操作提示。
    $text = [string]$Record.Exception.Message
    if ($text -match 'https?://|[a-z]:\\|[/\\]{2}|[\r\n]' -or $text.Length -gt 165 -or $text -notmatch '[\u4e00-\u9fff]') {
        return '操作未完成。请检查网络、目录权限和 ComfyUI 日志后重试。'
    }
    return $text
}

function Restart-DependencyComfy($Run) {
    Wait-DependencyIdle $Run
    $Run.signal.exclusive = $true
    $before = Get-DependencyRuntime $Run.url
    if ($Run.instance -ne [string]$before.instance -or !(Test-DependencyIdle $Run.url $true)) { throw 'ComfyUI 状态已改变，请在空闲时手动重启。' }
    if ($Run.signal.cancel) { throw '已取消自动重启。' }
    Write-DependencyProgress $Run 'restarting' '正在通过 Manager 重启 ComfyUI，等待节点加载。'
    # Manager 执行进程替换时连接可能先断开。只有重新探测到节点才算通过。
    $reply = $null
    try { $reply = Invoke-Comfy 'POST' "$($Run.url)/manager/reboot" ([Text.Encoding]::UTF8.GetBytes('{}')) 'application/json' } catch {}
    if ($reply -and !$reply.Success) { throw 'Manager 拒绝或不支持重启，请用原启动器重启后重新检测。' }
    $limit = [datetime]::UtcNow.AddMinutes(4)
    do {
        Start-Sleep -Milliseconds 1800
        try {
            $stats = Read-DependencyJson "$($Run.url)/system_stats"
            if ($stats.system -and (Get-ComfyCapabilities $Run.url -Force)) { return }
        } catch { }
    } while (!$Run.signal.cancel -and [datetime]::UtcNow -lt $limit)
    throw '尚未确认 ComfyUI 恢复，请查看启动器并在启动完成后重新检测。'
}

function Invoke-DependencyJob($Run) {
    $view = $Run.view
    $problem = ''
    $isModel = $view.items[0].action -eq 'download'
    try {
        Write-DependencyProgress $Run 'checking' '正在核对确认清单和当前环境。'
        if ($Run.manifest -cne (Get-WorkflowFingerprint $script:DependencyManifest)) { throw '依赖清单已变化，请重启工作站后重新检测。' }
        if (!$isModel) { Wait-DependencyIdle $Run }
        $runtime = Get-DependencyRuntime $Run.url
        if ($Run.instance -ne [string]$runtime.instance) { throw 'ComfyUI 已重新启动。请重新检测后再操作。' }
        $fresh = Get-DependencyReport $Run.url $true -Force -Runtime $runtime
        foreach ($item in $view.items) {
            if ($Run.signal.cancel) { break }
            $row = ($fresh.packages + $fresh.models) | Where-Object id -CEQ $item.id
            if (!$row -or $row.action -ne $item.action -or [string]$row.target -ne $item.target -or [string]$row.version -ne $item.version) {
                $item.state='skipped'; $item.detail='安装条件已改变，请重新检测。'
                continue
            }
            $item.state='active'
            try {
                if ($isModel) {
                    $model = $script:DependencyManifest.models | Where-Object id -CEQ $item.id
                    Save-DependencyModel $Run $model $item
                    $item.state='done'; $item.detail='已保存并核对文件大小和 SHA-256。'
                } else {
                    Write-DependencyProgress $Run 'checking' ("正在核对 " + $item.label + ' 的来源和版本。')
                    $package = $script:DependencyManifest.packages | Where-Object id -CEQ $item.id
                    Install-DependencyPackage $Run $package $item
                    $item.state='pending'
                    $item.detail=if ($item.deferred) { "仍显示原版本，重启后将检查是否已切换至 $($item.target)。" }
                        else { '已处理，等待重启后检查节点。' }
                    $view.needsRestart=$true
                }
            } catch {
                $item.state = if ($Run.signal.cancel) { 'cancelled' } else { 'failed' }
                $item.detail = Get-DependencyError $_
            } finally { $Run.signal.exclusive = $false }
        }
        if ($view.needsRestart -and $Run.restart -and !$Run.signal.cancel) {
            Restart-DependencyComfy $Run
            Write-DependencyProgress $Run 'verifying' '正在重新检测已处理的节点。'
            $verified = Get-DependencyReport $Run.url $true -Force -Runtime (Get-DependencyRuntime $Run.url)
            foreach ($item in $view.items) {
                if ($item.state -ne 'pending') { continue }
                $row = $verified.packages | Where-Object id -CEQ $item.id
                if ($row.kind -eq 'registry' -and $row.version -ne $item.target) {
                    $item.state='failed'; $item.detail="未确认目标版本 $($item.target)，请核对 Manager 的启动日志。"
                } elseif ($item.action -eq 'repair' -and $row.issues.Count) {
                    $item.state='failed'; $item.detail='节点能加载，但 Python 依赖仍有异常，请查看运行环境。'
                } elseif ($row -and $row.state -eq 'ok' -and !$row.missing.Count) {
                    $item.state='done'; $item.detail='重启后已检测到所需节点。'
                } else {
                    $item.state='failed'; $item.detail='复检仍有问题。' + $row.hint
                }
            }
            $view.needsRestart=$false
        }
    } catch { $problem = Get-DependencyError $_ }
    finally {
        $Run.signal.exclusive = $false
        foreach ($item in $view.items) {
            if ($item.state -in 'queued','active') { $item.state='skipped'; $item.detail='未继续操作。' }
        }
        $view.running = $false
        $remaining = @($view.items | Where-Object state -NotIn 'done','pending').Count
        if ($Run.signal.cancel) { $stage='cancelled'; $message='已停止后续操作，已完成的项目保留。' }
        elseif ($problem) { $stage='failed'; $message=$problem }
        elseif ($remaining) { $stage='partial'; $message="有 $remaining 项未完成，请查看详情。" }
        elseif ($view.needsRestart) { $stage='pending'; $message='处理完成。请重启 ComfyUI 后重新检测。' }
        elseif ($isModel) { $stage='done'; $message='下载和校验完成，正在刷新模型列表。' }
        else { $stage='done'; $message='处理完成，所选节点均已通过复检。' }
        if ($view.needsRestart -and $stage -ne 'pending') { $message += ' 仍有节点等待重启。' }
        Write-DependencyProgress $Run $stage $message
    }
}

$script:DependencyWorker = $null
$script:DependencyScans = @()
$script:DependencyPlans = [hashtable]::Synchronized(@{})
$script:DependencyLastJob = $null

function Clear-DependencyWorkers([switch]$All) {
    $active = @()
    foreach ($worker in $script:DependencyScans) {
        if (!$worker.handle.IsCompleted -and !$All) { $active += $worker; continue }
        try {
            if (!$worker.handle.IsCompleted) { $worker.ps.Stop() }
            [void]$worker.ps.EndInvoke($worker.handle)
        } catch {} finally { $worker.ps.Dispose() }
    }
    $script:DependencyScans = $active
    $worker = $script:DependencyWorker
    if (!$worker -or (!$worker.handle.IsCompleted -and !$All)) { return }
    try {
        if (!$worker.handle.IsCompleted) { $worker.signal.cancel=$true; $worker.ps.Stop() }
        [void]$worker.ps.EndInvoke($worker.handle)
    } catch {} finally { $worker.ps.Dispose() }
    $snapshot = $worker.signal.json | ConvertFrom-Json
    if ($snapshot.running) {
        $snapshot.running=$false; $snapshot.stage='failed'; $snapshot.message='后台任务异常结束，请先复检。'
        $worker.signal.json = $snapshot | ConvertTo-Json -Depth 7 -Compress
    }
    $script:CapabilityCache.Remove($worker.url)
    Clear-ComfyNodeSchemaCache $worker.url
    $script:DependencyLastJob = @{url=$worker.url; id=$worker.id; signal=$worker.signal}
    $script:DependencyWorker = $null
}

function Start-DependencyWorker($Plan, $Items, [bool]$Restart) {
    $signal = [hashtable]::Synchronized(@{ cancel=$false; exclusive=$false; json='' })
    $view = @{
        jobId=[guid]::NewGuid().ToString('N'); running=$true; stage='queued'; message='准备处理。'
        needsRestart=$false; items=@($Items)
    }
    $run = @{ url=$Plan.url; instance=$Plan.instance; signal=$signal; view=$view; restart=$Restart; manager=$Plan.manager; manifest=$Plan.manifest }
    Write-DependencyProgress $run 'queued' '准备处理。'
    $ps = [PowerShell]::Create()
    try {
        [void]$ps.AddScript({
            param($Base, $Task)
            $ErrorActionPreference='Stop'
            . (Join-Path $Base 'server\load.ps1')
            $http = New-DependencyHttpClient 90 -Local
            try { Invoke-DependencyJob $Task } finally { $http.Dispose() }
        }.ToString()).AddArgument($root).AddArgument($run)
        $handle = $ps.BeginInvoke()
        $script:DependencyWorker = @{ ps=$ps; handle=$handle; signal=$signal; url=$Plan.url; id=$view.jobId }
    } catch { $ps.Dispose(); Throw-HttpError '未能启动后台安装任务。' 500 }
}
