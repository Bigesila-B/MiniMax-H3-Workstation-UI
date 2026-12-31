# 在调用者创建的空临时目录中运行工作站。只复制运行所需的公开代码，不复制个人配置或缓存。
param(
    [Parameter(Mandatory)][string]$Destination,
    [ValidateRange(0, 65535)][int]$MockComfyPort = 0,
    [switch]$CollectPerformance
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = (Resolve-Path -LiteralPath $Destination).ProviderPath
if ((Get-ChildItem -LiteralPath $target -Force) -or -not (Test-Path -LiteralPath $target -PathType Container)) {
    throw '测试目标必须是新建的空目录。'
}
foreach ($item in @('server.ps1','server','web','workflows','AI提示词配置.example.json')) {
    Copy-Item -LiteralPath (Join-Path $root $item) -Destination $target -Recurse
}
$agent = [IO.Directory]::CreateDirectory((Join-Path $target 'agent'))
Copy-Item -LiteralPath (Join-Path $root 'agent\workstation_mcp.py') -Destination $agent.FullName
$server = Join-Path $target 'server'
$listener = Get-Content -LiteralPath (Join-Path $server 'listener.ps1') -Encoding UTF8 -Raw
if (-not $listener.Contains('$env:WORKSTATION_LOCAL_ONLY')) { throw '测试服务缺少本机访问限制。' }
if (-not $CollectPerformance) {
    # 只覆盖副本里的采集器入口，不向正式服务添加调试开关。
    Add-Content -LiteralPath (Join-Path $server 'load.ps1') -Encoding UTF8 -Value 'function Start-PerfCollector { }'
}
if ($MockComfyPort) {
    $client = Join-Path $server 'comfy\client.ps1'
    $code = Get-Content -LiteralPath $client -Raw -Encoding UTF8
    if (-not $code.Contains('127.0.0.1:8188')) { throw '找不到测试用的默认 ComfyUI 地址。' }
    [IO.File]::WriteAllText($client, $code.Replace('127.0.0.1:8188', "127.0.0.1:$MockComfyPort"), [Text.UTF8Encoding]::new($true))
}
