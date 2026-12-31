$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'server\load.ps1')

$port = 8000
if ($env:WORKSTATION_PORT) {
    # 非法端口直接 [int] 转换会在脚本最外层抛错退出，这里改为提示后回退默认值。
    $parsedPort = 0
    if ([int]::TryParse($env:WORKSTATION_PORT, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
        $port = $parsedPort
    } else {
        Write-Host "  [提示] 环境变量 WORKSTATION_PORT=$($env:WORKSTATION_PORT) 不是合法端口，已回退到 8000。" -ForegroundColor DarkYellow
    }
}

# 复用同一个 HTTP 客户端，避免每次轮询都创建新连接。
$handler = New-Object System.Net.Http.HttpClientHandler
$handler.AllowAutoRedirect = $true
$http = New-Object System.Net.Http.HttpClient($handler)
$http.Timeout = [TimeSpan]::FromMinutes(3)
$aiHttp = New-AiHttpClient
$listener = $null
try {
    Initialize-UpdateClient
    Initialize-AiPromptConfig
    $listener = Start-WorkstationListener $port
    $isLan = $listener.Prefixes.Count -gt 2
    . (Join-Path $PSScriptRoot 'server\console.ps1')
    Start-PerfCollector

    while ($listener.IsListening -and -not $script:UpdateRestartPending) {
        $ctx = $listener.GetContext()
        foreach ($key in @($script:TaskWatches.Keys)) {
            if ($script:TaskWatches[$key].Handle.IsCompleted) { Close-TaskWatch $key }
        }
        Invoke-WorkstationRequest $ctx
    }
} finally {
    if ($listener) { $listener.Close() }
    Clear-AssistantWorkers -All
    Clear-DependencyWorkers -All
    foreach ($key in @($script:TaskWatches.Keys)) { Close-TaskWatch $key }
    Stop-PerfCollector
    foreach ($stream in $script:LoraStreams) {
        try { $stream.job.Stop(); $stream.job.Dispose() } catch {}
    }
    $http.Dispose()
    $aiHttp.Dispose()
    if ($script:UpdateHttpClient) { $script:UpdateHttpClient.Dispose() }
}

if ($script:UpdateRestartPending) {
    Write-Host ""
    Write-Host "  工作站服务已退出，更新助手正在替换文件并重启服务，请稍候……" -ForegroundColor Cyan
    Write-Host "  如长时间没有新窗口弹出，请重新运行「启动工作站.bat」。" -ForegroundColor DarkGray
}
