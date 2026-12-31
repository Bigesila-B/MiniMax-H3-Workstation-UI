$ErrorActionPreference = 'Stop'
# 此脚本只允许在更新程序创建的临时目录运行，双击源码不会启动更新。
$workDir = (Resolve-Path -LiteralPath $PSScriptRoot).ProviderPath
$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\')
if ((Split-Path -Parent $workDir) -ne $tempRoot -or
    (Split-Path -Leaf $workDir) -notmatch '^MiniMaxH3-update-\d{8}-\d{6}$' -or
    ((Get-Item -LiteralPath $workDir).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    -not (Test-Path -LiteralPath (Join-Path $workDir 'update-job.json') -PathType Leaf)) {
    throw '请通过工作站的更新按钮启动更新。'
}
try {
    $job = Get-Content -LiteralPath (Join-Path $workDir 'update-job.json') -Raw -Encoding UTF8 | ConvertFrom-Json

    # 等待工作站服务退出（最多 45 秒；超时则强制结束，避免文件被占用导致替换失败）。
    try {
        Wait-Process -Id ([int]$job.serverPid) -Timeout 45 -ErrorAction Stop
    } catch {
        $stillRunning = Get-Process -Id ([int]$job.serverPid) -ErrorAction SilentlyContinue
        if ($stillRunning) { try { Stop-Process -Id $stillRunning.Id -Force } catch {} }
    }
    Start-Sleep -Milliseconds 1200

    # 覆盖复制新版文件：只增改、不删除本地多出的文件；保留清单中的文件本地已存在时跳过。
    $source = [string]$job.extractDir
    $target = [string]$job.targetDir
    $preserve = @(@($job.preserve) | ForEach-Object { ([string]$_).TrimStart('\', '/') })
    $copied = 0
    $preserved = @()
    foreach ($file in @(Get-ChildItem -LiteralPath $source -Recurse -File -Force)) {
        $relative = $file.FullName.Substring($source.Length).TrimStart('\', '/')
        if (-not $relative) { continue }
        if ($preserve -contains ($relative -replace '/', '\') -and (Test-Path -LiteralPath (Join-Path $target $relative))) {
            $preserved += $relative
            continue
        }
        $destination = Join-Path $target $relative
        $parent = Split-Path -Parent $destination
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
        Copy-Item -LiteralPath $file.FullName -Destination $destination -Force
        $copied++
    }

    # 把新版本号写回 更新配置.json，这样重启后的检查才会显示“已是最新版本”。
    $configPath = Join-Path $target '更新配置.json'
    if (Test-Path -LiteralPath $configPath) {
        try {
            $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $property = $config.PSObject.Properties['当前版本']
            if ($property) { $property.Value = [string]$job.newVersion }
            else { $config | Add-Member -NotePropertyName '当前版本' -NotePropertyValue ([string]$job.newVersion) }
            $configJson = $config | ConvertTo-Json -Depth 20
            [System.IO.File]::WriteAllText($configPath, $configJson, (New-Object System.Text.UTF8Encoding($false)))
        } catch {}
    }

    # 重新启动工作站服务（新开一个可见的控制台窗口，与手动启动等效）。
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f (Join-Path $target 'server.ps1'))) -WorkingDirectory $target

    # 延迟清理本次更新的全部临时文件后退出。
    Start-Sleep -Seconds 6
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
} catch {
    # 更新失败：把错误留存在临时目录便于排查，并尽力把工作站服务拉起来。
    try {
        [System.IO.File]::WriteAllText((Join-Path $workDir 'update-error.txt'), ([string]$_), (New-Object System.Text.UTF8Encoding($true)))
    } catch {}
    try {
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f (Join-Path ([string]$job.targetDir) 'server.ps1'))) -WorkingDirectory ([string]$job.targetDir)
    } catch {}
}
