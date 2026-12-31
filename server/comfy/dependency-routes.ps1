# 检测允许局域网只读。安装计划只发给本机浏览器，绑定本机地址、进程和检测结果。
function Test-DependencyLocalRequest($Request, [string]$ComfyUrl) {
    $address = $Request.RemoteEndPoint.Address
    if (!$address) { return $false }
    if ($address.IsIPv4MappedToIPv6) { $address = $address.MapToIPv4() }
    return [Net.IPAddress]::IsLoopback($address) -and
        (Test-LocalComfyUrl $Request.Url.GetLeftPart([UriPartial]::Authority)) -and (Test-LocalComfyUrl $ComfyUrl)
}

function New-DependencyPlan($Report, $Runtime, [string]$ComfyUrl, $Store) {
    $actions = @{}
    foreach ($item in ($Report.packages + $Report.models)) {
        if (!$item.action) { continue }
        $actions[$item.id] = @{
            id=$item.id; label=$item.label; action=$item.action; target=[string]$item.target
            version=[string]$item.version; state='queued'; detail=''; bytes=0; total=0
        }
    }
    if (!$Report.writable -or !$actions.Count) { return '' }
    $token = [guid]::NewGuid().ToString('N')
    [Threading.Monitor]::Enter($Store.SyncRoot)
    try {
        foreach ($key in @($Store.Keys)) {
            if ($Store[$key].expires -lt [datetime]::UtcNow) { $Store.Remove($key) }
        }
        if ($Store.Count -ge 12) { $Store.Remove(($Store.Keys | Sort-Object { $Store[$_].expires } | Select-Object -First 1)) }
        $Store[$token] = @{
            url=$ComfyUrl; instance=[string]$Runtime.instance; expires=[datetime]::UtcNow.AddMinutes(10)
            actions=$actions; manager=[bool]$Report.manager.queue; manifest=Get-WorkflowFingerprint $script:DependencyManifest
        }
    } finally { [Threading.Monitor]::Exit($Store.SyncRoot) }
    return $token
}

function Start-DependencyScanRequest($Context) {
    if ($script:DependencyScans.Count -ge 3) { Throw-HttpError '检测正在进行，请稍后再试。' 429 }
    $url = Get-ComfyUrl $Context.Request
    $local = Test-DependencyLocalRequest $Context.Request $url
    $fresh = $Context.Request.QueryString['fresh'] -eq '1'
    $ps = [PowerShell]::Create()
    try {
        [void]$ps.AddScript({
            param($Base,$RequestContext,$Comfy,$Writable,$Force,$Plans,$CacheEntry,$TeStatus)
            $ErrorActionPreference='Stop'
            $http=$null
            try {
                . (Join-Path $Base 'server\load.ps1')
                $http = New-DependencyHttpClient 12 -Local:$Writable
                if ($CacheEntry -and !$Force) { $script:CapabilityCache[$Comfy]=$CacheEntry }
                if ($TeStatus) { $script:TeSpeedRuntime[$Comfy]=$TeStatus }
                $runtime = if ($Writable) { Get-DependencyRuntime $Comfy }
                $report = Get-DependencyReport $Comfy $Writable -Force:$Force -Runtime $runtime
                $plan = New-DependencyPlan $report $runtime $Comfy $Plans
                $report | Add-Member -NotePropertyName token -NotePropertyValue $plan
                Send-Json $RequestContext $report
            } catch {
                try { Send-Json $RequestContext @{connected=$false; error='无法读取 ComfyUI 环境，请确认服务已启动、地址正确后重新检测。'} } catch {}
            } finally {
                if ($http) { $http.Dispose() }
                try { $RequestContext.Response.Close() } catch {}
            }
        }.ToString()).AddArgument($root).AddArgument($Context).AddArgument($url).AddArgument($local).AddArgument($fresh).AddArgument($script:DependencyPlans).AddArgument($script:CapabilityCache[$url]).AddArgument($script:TeSpeedRuntime[$url])
        $handle = $ps.BeginInvoke()
        $script:DependencyScans += @{ ps=$ps; handle=$handle }
    } catch { $ps.Dispose(); Throw-HttpError '无法启动后台检测。' 500 }
}

function Confirm-DependencyPlan($Body, [string]$ComfyUrl) {
    if ($Body -isnot [pscustomobject] -or $Body.token -isnot [string] -or $Body.token -cnotmatch '^[a-f0-9]{32}$' -or
        $Body.restart -isnot [bool] -or $Body.ids -isnot [array] -or $Body.ids.Count -lt 1 -or $Body.ids.Count -gt 20 -or
        @($Body.PSObject.Properties.Name | Where-Object { $_ -cnotin 'token','ids','restart' }).Count) {
        Throw-HttpError '请从检测结果选择项目并确认操作。'
    }
    $plan = $script:DependencyPlans[$Body.token]
    if (!$plan -or $plan.url -cne $ComfyUrl -or $plan.expires -lt [datetime]::UtcNow -or
        $plan.manifest -cne (Get-WorkflowFingerprint $script:DependencyManifest)) { Throw-HttpError '确认清单已失效或连接已更改，请重新检测。' 409 }
    $selected = @()
    foreach ($id in $Body.ids) {
        if ($id -isnot [string] -or !$plan.actions.ContainsKey($id) -or $plan.actions[$id].id -cne $id -or $selected.id -contains $id) {
            Throw-HttpError '所选项目不在本次可执行清单中。'
        }
        $selected += $plan.actions[$id]
    }
    if (($selected.action -contains 'download') -and ($selected.Count -ne 1 -or $Body.restart)) { Throw-HttpError '每次只允许单独下载一个模型，无需重启。' }
    if ($Body.restart -and !$plan.manager) { Throw-HttpError 'Manager 不支持自动重启。' }
    $script:DependencyPlans.Remove($Body.token)
    Start-DependencyWorker $plan $selected $Body.restart
}

function Invoke-DependencyRoute($Context, $Path, $Method) {
    if ($Path -eq '/api/install-package') {
        Send-Error $Context '请刷新工作站并在「依赖管理」中重新检测和确认安装。' 410
        return $true
    }
    if ($Path -notin '/api/dependencies/job','/api/dependencies/apply','/api/dependencies/cancel') { return $false }
    $Context.Response.Headers['Cache-Control'] = 'no-store'
    $request = $Context.Request
    $url = Get-ComfyUrl $request
    $local = Test-DependencyLocalRequest $request $url
    $worker = if ($script:DependencyWorker) { $script:DependencyWorker } else { $script:DependencyLastJob }
    if ($Path -eq '/api/dependencies/job' -and $Method -eq 'GET') {
        if ($local -and $worker -and $worker.url -ceq $url) { Send-Json $Context $worker.signal.json }
        else { Send-Json $Context @{ running=$false; stage='idle'; items=@() } }
        return $true
    }
    if ($Method -ne 'POST') { Throw-HttpError '请从依赖管理中心发起操作。' 405 }
    $origin = [string]$request.Headers['Origin']
    if (!$local -or $origin -ine $request.Url.GetLeftPart([UriPartial]::Authority) -or
        $request.Headers['X-H3-Dependencies'] -cne '1') { Throw-HttpError '仅允许在本机工作站管理本机依赖。' 403 }
    if ($request.ContentType -notmatch '^application/json(?:\s*;|$)') { Throw-HttpError '请使用 JSON 请求。' 415 }
    $body = Read-RequestJson $request 4KB '依赖请求过大。'
    if ($Path -eq '/api/dependencies/cancel') {
        if (!$script:DependencyWorker -or $worker.url -cne $url -or $body.jobId -isnot [string] -or $worker.id -cne $body.jobId) {
            Throw-HttpError '当前任务已结束或不匹配。' 409
        }
        $worker.signal.cancel = $true
        Send-Json $Context @{ok=$true}
    } elseif ($Path -eq '/api/dependencies/apply') {
        if ($script:DependencyWorker) { Throw-HttpError '已有依赖任务正在执行，请等待完成。' 409 }
        Confirm-DependencyPlan $body $url
        Send-Json $Context $script:DependencyWorker.signal.json 202
    } else { Throw-HttpError '不支持的操作。' 405 }
    return $true
}
