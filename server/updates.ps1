# 优先比较发行标签，未发布 Release 的仓库回退到分支提交。
$script:UpdateCheckCache = $null
$script:UpdateRestartPending = $false

function Initialize-UpdateClient {
    # 更新专用 HttpClient：禁用自动重定向，每个跳转目标都要重新过一遍域名白名单。
    $updateHandler = New-Object System.Net.Http.HttpClientHandler
    $updateHandler.AllowAutoRedirect = $false
    $script:UpdateHttpClient = New-Object System.Net.Http.HttpClient($updateHandler)
    $script:UpdateHttpClient.Timeout = [TimeSpan]::FromMinutes(6)
}

$updateRedirectStatuses = @(
    [System.Net.HttpStatusCode]::MovedPermanently, [System.Net.HttpStatusCode]::Found,
    [System.Net.HttpStatusCode]::SeeOther, [System.Net.HttpStatusCode]::TemporaryRedirect,
    [System.Net.HttpStatusCode]::PermanentRedirect
)

function Test-UpdateUrlAllowed {
    # 更新请求只允许访问 GitHub 官方域名（白名单比黑名单更严格：localhost、内网、
    # 保留地址乃至任意其它站点都被直接拒绝）。每个重定向目标都会重新过一遍白名单。
    param([string]$Url)
    $uri = $null
    if (-not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri)) { throw "更新服务返回了无法解析的地址：$Url" }
    if ($uri.Scheme -ine 'https') { throw '更新功能仅允许 https 地址。' }
    $targetHost = $uri.DnsSafeHost.ToLowerInvariant()
    $allowedHosts = @('api.github.com', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com')
    if ($allowedHosts -notcontains $targetHost -and -not $targetHost.EndsWith('.githubusercontent.com')) {
        throw "更新功能拒绝了非 GitHub 地址：$targetHost"
    }
    return $uri
}

function Invoke-UpdateRequest {
    # 禁用自动重定向，改为逐跳手动跟随并重新校验 host，防止被重定向到非 GitHub 地址。
    param([string]$Url, [string]$Accept = $null, [int]$TimeoutMs = 20000)
    $current = $Url
    for ($hop = 0; $hop -le 5; $hop++) {
        $uri = Test-UpdateUrlAllowed $current
        $message = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $uri)
        $message.Headers.TryAddWithoutValidation('User-Agent', 'MiniMaxH3-Workstation-Updater') | Out-Null
        if ($Accept) { $message.Headers.TryAddWithoutValidation('Accept', $Accept) | Out-Null }
        $cts = New-Object System.Threading.CancellationTokenSource
        $cts.CancelAfter($TimeoutMs)
        try {
            $response = $script:UpdateHttpClient.SendAsync($message, $cts.Token).GetAwaiter().GetResult()
        } catch {
            if ($_ -is [System.Threading.Tasks.TaskCanceledException] -or $_.Exception -is [System.Threading.Tasks.TaskCanceledException]) {
                throw '连接 GitHub 超时，请检查网络后重试。'
            }
            $detail = $_.Exception.Message
            if ($_.Exception.InnerException) { $detail = $_.Exception.InnerException.Message }
            throw "无法连接 GitHub：$detail"
        } finally {
            $message.Dispose()
            $cts.Dispose()
        }
        if ($updateRedirectStatuses -contains $response.StatusCode) {
            $location = $response.Headers.Location
            $response.Dispose()
            if (-not $location) { throw 'GitHub 返回了缺少跳转地址的重定向响应。' }
            $current = if ($location.IsAbsoluteUri) { $location.AbsoluteUri } else { ([System.Uri]::new($uri, $location)).AbsoluteUri }
            continue
        }
        return $response
    }
    throw 'GitHub 重定向次数过多，已中止更新请求。'
}

function Get-UpdateConfigData {
    $configPath = Join-Path $root '更新配置.json'
    if (-not (Test-Path $configPath -PathType Leaf)) { return $null }
    try { return Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Get-UpdateInfo {
    param([bool]$Fresh = $false)
    if (-not $Fresh -and $script:UpdateCheckCache -and ((Get-Date) - $script:UpdateCheckCache.At).TotalMinutes -lt 30) {
        return $script:UpdateCheckCache.Data
    }
    $config = Get-UpdateConfigData
    if (-not $config -or [string]::IsNullOrWhiteSpace([string]$config.'GitHub仓库')) {
        return @{ configured = $false; reason = '尚未配置更新源：请在更新配置.json 的「GitHub仓库」里填写 用户名/仓库名。' }
    }
    $repo = ([string]$config.'GitHub仓库').Trim()
    if ($repo -match '^https?://github\.com/([^/\s]+)/([^/\s]+?)(\.git)?/?$') { $repo = "$($Matches[1])/$($Matches[2])" }
    if ($repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
        return @{ configured = $false; reason = '「GitHub仓库」格式不正确，应为 用户名/仓库名。' }
    }
    $branch = if ([string]$config.'分支') { [string]$config.'分支' } else { 'main' }
    if ($branch -notmatch '^[A-Za-z0-9._\-/]+$') { return @{ configured = $false; reason = '「分支」名称不合法。' } }

    $current = [string]$config.'当前版本'

    # ---- 优先按 Release tag 判断（根治「回填锚点」导致的永久误报）----
    # 锚点写在 更新配置.json 里，而“回填锚点”这个动作本身又会产生一个新提交：用 commit SHA
    # 比较的话，发布者的锚点永远比仓库 HEAD 少一个提交，检查更新必然误报（本项目真实踩坑：
    # 本地锚点 5a23acc vs 远端 HEAD bdbdea3，远端那个只是回填版本号的元提交）。
    # 改成比较 Release tag 后：锚点存 tag 名（如 v20260922），发布时打同名 tag，两者相等即
    # 「已是最新」，彻底打破自引用。仓库没有 Release（或查询失败）时退回旧的 commit 模式，
    # 兼容老仓库。zipball 接口对 tag 同样有效，下载逻辑无需改动。
    $releaseInfo = $null
    try {
        $relResponse = Invoke-UpdateRequest "https://api.github.com/repos/$repo/releases/latest" 'application/vnd.github+json' 20000
        if ($relResponse.IsSuccessStatusCode) {
            $relText = $relResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            $relData = $relText | ConvertFrom-Json
            if ([string]$relData.tag_name) {
                $releaseInfo = @{
                    tag       = [string]$relData.tag_name
                    name      = [string]$relData.name
                    url       = [string]$relData.html_url
                    published = [string]$relData.published_at
                }
            }
        }
        $relResponse.Dispose()
    } catch { $releaseInfo = $null }

    if ($releaseInfo) {
        $tag = $releaseInfo.tag
        $result = @{
            configured     = $true
            channel        = 'release'
            repo           = $repo
            branch         = $branch
            currentVersion = $current
            currentShort   = $current
            latestVersion  = $tag
            latestShort    = $tag
            latestDate     = $releaseInfo.published
            commitMessage  = $releaseInfo.name
            commitUrl      = $releaseInfo.url
            unversioned    = [string]::IsNullOrWhiteSpace($current)
            hasUpdate      = ($current -and ($tag -ine $current))
        }
        # 结果缓存 30 分钟，避免每次刷新页面都请求 GitHub（匿名额度 60 次/小时）。
        $script:UpdateCheckCache = @{ At = Get-Date; Data = $result }
        return $result
    }

    try {
        $response = Invoke-UpdateRequest "https://api.github.com/repos/$repo/commits/$([Uri]::EscapeDataString($branch))" 'application/vnd.github+json' 20000
        $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $succeeded = $response.IsSuccessStatusCode
        $response.Dispose()
        if (-not $succeeded) {
            if ([int]$response.StatusCode -eq 404) { throw "GitHub 上找不到仓库 $repo（分支 $branch）。" }
            throw "GitHub API 返回 HTTP $([int]$response.StatusCode)。"
        }
        $data = $text | ConvertFrom-Json
        $latestSha = [string]$data.sha
        if (-not $latestSha) {
            if ($data.message) { throw "GitHub API：$($data.message)" }
            throw 'GitHub 未返回最新提交信息。'
        }
        $commitDate = [string]$data.commit.committer.date
        if (-not $commitDate) { $commitDate = [string]$data.commit.author.date }
        $commitMessage = ([string]$data.commit.message -split "`r?`n")[0].Trim()
        $result = @{
            configured = $true
            channel = 'commit'
            repo = $repo
            branch = $branch
            currentVersion = $current
            currentShort = if ($current.Length -ge 7) { $current.Substring(0, 7) } else { $current }
            latestVersion = $latestSha
            latestShort = $latestSha.Substring(0, [Math]::Min(7, $latestSha.Length))
            latestDate = $commitDate
            commitMessage = $commitMessage
            commitUrl = "https://github.com/$repo/commit/$latestSha"
            unversioned = [string]::IsNullOrWhiteSpace($current)
            hasUpdate = ($current -and $latestSha -ine $current)
        }
        # 结果缓存 30 分钟，避免每次刷新页面都请求 GitHub（匿名额度 60 次/小时）。
        $script:UpdateCheckCache = @{ At = Get-Date; Data = $result }
        return $result
    } catch {
        # 检查失败不缓存：网络恢复后下一次检查应立即重试。
        return @{ configured = $true; error = $_.Exception.Message }
    }
}

function Invoke-ApplyUpdate {
    param($ctx)
    # 下载 main 分支 zipball → 解压到临时目录 → 写入独立更新助手脚本（参数走 JSON，
    # 规避中文路径的命令行转义问题）→ 响应页面 → 退出服务，由助手完成文件替换并重启。
    $info = Get-UpdateInfo -Fresh $true
    if ($info.error) { throw $info.error }
    if (-not $info.configured) { throw $info.reason }
    if (-not $info.hasUpdate) { throw '当前已经是最新版本，无需更新。' }

    $tempRoot = [System.IO.Path]::GetTempPath()
    $stamp = 'MiniMaxH3-update-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
    $workDir = Join-Path $tempRoot $stamp
    $zipPath = Join-Path $workDir 'update.zip'
    $extractRoot = Join-Path $workDir 'payload'
    New-Item -ItemType Directory -Path $workDir -Force | Out-Null

    Write-Host "  正在下载更新包（$($info.latestShort)）..." -ForegroundColor Cyan
    $response = Invoke-UpdateRequest "https://api.github.com/repos/$($info.repo)/zipball/$($info.latestVersion)" $null 300000
    if (-not $response.IsSuccessStatusCode) {
        throw "下载更新包失败（HTTP $([int]$response.StatusCode)）。"
    }
    $contentStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $fileStream = [System.IO.File]::Create($zipPath)
    try { $contentStream.CopyTo($fileStream) } finally {
        $fileStream.Dispose(); $contentStream.Dispose(); $response.Dispose()
    }
    if ((Get-Item -LiteralPath $zipPath).Length -lt 10240) { throw '下载的更新包不完整，已中止更新。' }

    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractRoot -Force
    # zipball 解压后所有内容都在“仓库名-提交”单层根目录里，先定位真实内容目录。
    $children = @(Get-ChildItem -LiteralPath $extractRoot -Force)
    $contentDir = if ($children.Count -eq 1 -and $children[0].PSIsContainer) { $children[0].FullName } else { $extractRoot }

    $config = Get-UpdateConfigData
    $preserve = @(@($config.'更新时保留的文件') | Where-Object { $_ } | ForEach-Object { ([string]$_) })
    $job = @{
        serverPid = $PID
        targetDir = $root
        extractDir = $contentDir
        newVersion = [string]$info.latestVersion
        preserve = $preserve
    } | ConvertTo-Json -Depth 5
    [System.IO.File]::WriteAllText((Join-Path $workDir 'update-job.json'), $job, (New-Object System.Text.UTF8Encoding($false)))

    $helperPath = Join-Path $workDir 'update-helper.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'update-helper.ps1') -Destination $helperPath
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $helperPath)) -WindowStyle Hidden

    $script:UpdateRestartPending = $true
    Write-Host "  更新包已就绪，服务即将退出，由更新助手替换文件后自动重启。" -ForegroundColor Yellow
    Send-Json $ctx @{ ok = $true; message = "更新包下载完成，服务将自动重启并升级到 $($info.latestShort)，页面随后会自动刷新。" }
}
