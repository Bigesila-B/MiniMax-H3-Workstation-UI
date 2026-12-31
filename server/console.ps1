function Get-IpOctets {
    param([string]$Ip)
    $parts = $Ip.Split('.')
    if ($parts.Count -ne 4) { return $null }
    $octets = @()
    foreach ($part in $parts) {
        $value = 0
        if (-not [int]::TryParse($part, [ref]$value) -or $value -lt 0 -or $value -gt 255) { return $null }
        $octets += $value
    }
    return $octets
}

function Get-IpCategory {
    # 区分真实局域网地址与虚拟网卡地址：Radmin/Hamachi(25/26 段)、Tailscale 等 CGNAT(100.64/10)、
    # Clash 等代理 TUN fake-ip(198.18/15)。虚拟地址即使绑定成功，手机/其它设备通常也无法访问。
    param([string]$Ip)
    $octets = Get-IpOctets $Ip
    if (-not $octets) { return 'invalid' }
    if ($octets[0] -eq 127) { return 'loopback' }
    if ($octets[0] -eq 169 -and $octets[1] -eq 254) { return 'linklocal' }
    if ($octets[0] -eq 10) { return 'lan' }
    if ($octets[0] -eq 192 -and $octets[1] -eq 168) { return 'lan' }
    if ($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31) { return 'lan' }
    if ($octets[0] -eq 198 -and $octets[1] -ge 18 -and $octets[1] -le 19) { return 'virtual' }
    if ($octets[0] -eq 100 -and $octets[1] -ge 64 -and $octets[1] -le 127) { return 'virtual' }
    if ($octets[0] -eq 26 -or $octets[0] -eq 25) { return 'virtual' }
    return 'other'
}

function Write-ConsoleLink {
    param([string]$Label, [string]$Url, [string]$Note, [string]$Hotkey = '')
    $suffix = if ($Note) { "  $Note" } else { '' }
    $keyPart = if ($Hotkey) { "[$Hotkey] " } else { '' }
    if ($vtEnabled) {
        $esc = [char]27
        $link = "$esc]8;;${Url}$esc\${Url}$esc]8;;$esc\"
        Write-Host "$Label $keyPart$link$suffix" -ForegroundColor Green
    } else {
        Write-Host "$Label $keyPart$Url$suffix" -ForegroundColor Green
    }
}

# 让控制台窗口始终有固定标题，更新助手重启服务后标题保持一致，方便用户按说明关闭服务。
try { $Host.UI.RawUI.WindowTitle = 'MiniMax H3 工作站服务' } catch {}

Write-Host "================================================" -ForegroundColor Cyan
Write-Host "  MiniMax H3 视频工作站 · 服务运行中" -ForegroundColor Cyan
Write-Host "================================================" -ForegroundColor Cyan

# 让控制台里的地址可以直接点击打开浏览器：启用 VT 序列并输出 OSC 8 超链接。
# 老式终端不支持时超链接序列会被忽略或自动降级为普通文本，不会出现乱码。
$vtEnabled = $false
try {
    $consoleApi = Add-Type -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern IntPtr GetStdHandle(int nStdHandle);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool GetConsoleMode(IntPtr hConsoleHandle, out int lpMode);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool SetConsoleMode(IntPtr hConsoleHandle, int dwMode);
'@ -Name 'WorkstationConsoleApi' -Namespace 'MiniMaxH3' -PassThru
    $stdOutput = $consoleApi::GetStdHandle(-11)
    $consoleMode = 0
    if ($consoleApi::GetConsoleMode($stdOutput, [ref]$consoleMode)) {
        $vtEnabled = $consoleApi::SetConsoleMode($stdOutput, $consoleMode -bor 0x0004)
    }
} catch { $vtEnabled = $false }

# 收集地址并显示；数字编号供后台键盘监听使用。
$linkTargets = @()
Write-ConsoleLink '本机访问:' "http://127.0.0.1:$port/" '' '1'
$linkTargets += [pscustomobject]@{ Key = '1'; Url = "http://127.0.0.1:$port/" }
if ($isLan) {
    # 默认路由所在网卡通常是唯一真实接入局域网的物理网卡，其地址排第一并标注推荐。
    $defaultRouteIp = $null
    try {
        $defaultRoute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop |
            Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1
        if ($defaultRoute) {
            $defaultRouteIp = Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $defaultRoute.InterfaceIndex -ErrorAction SilentlyContinue |
                Where-Object { $_.IPAddress -notlike '169.*' } |
                Select-Object -First 1 -ExpandProperty IPAddress
        }
    } catch { $defaultRouteIp = $null }

    $lanIps = @()
    try {
        $lanIps = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
            Where-Object { (Get-IpCategory ([string]$_.IPAddress)) -eq 'lan' } |
            Select-Object -ExpandProperty IPAddress)
    } catch {}

    $orderedLanIps = @()
    if ($defaultRouteIp -and $lanIps -contains $defaultRouteIp) { $orderedLanIps += $defaultRouteIp }
    foreach ($ip in $lanIps) { if ($orderedLanIps -notcontains $ip) { $orderedLanIps += $ip } }
    $lanKey = 2
    foreach ($ip in $orderedLanIps) {
        $note = if ($orderedLanIps.Count -gt 1 -and $ip -eq $orderedLanIps[0]) { '（推荐，本机所在网络）' } else { '（手机/其它电脑可用）' }
        Write-ConsoleLink '局域网访问:' "http://${ip}:$port/" $note "$lanKey"
        $linkTargets += [pscustomobject]@{ Key = "$lanKey"; Url = "http://${ip}:$port/" }
        $lanKey++
    }
    if ($orderedLanIps.Count -eq 0) {
        Write-Host "  未发现可直连的局域网地址；请让手机与本机连接同一 Wi-Fi/路由器网络。" -ForegroundColor Yellow
    }
} else {
    Write-Host "  提示: 当前仅本机可访问。若需局域网访问，请右键以管理员身份运行启动脚本。" -ForegroundColor Yellow
}
if ($linkTargets.Count -gt 1) {
    Write-Host "  提示: 按键盘数字键 1~$($linkTargets.Count) 可直接在浏览器打开对应地址。" -ForegroundColor DarkGray
} else {
    Write-Host "  提示: 按键盘数字键 1 可直接在浏览器打开地址。" -ForegroundColor DarkGray
}

# 经典控制台不支持可点击链接，改用后台线程监听键盘：按数字键即用默认浏览器打开地址，
# 不干扰主 HTTP 循环；无控制台输入（如被重定向）时 ReadKey 会抛错并静默退出。
try {
    $keyListenerScript = {
        param([object[]]$Targets)
        try {
            while ($true) {
                $keyInfo = [Console]::ReadKey($true)
                foreach ($target in $Targets) {
                    if ($target.Key -eq [string]$keyInfo.KeyChar) {
                        Start-Process -FilePath $target.Url
                        break
                    }
                }
            }
        } catch {}
    }
    $keyRunspace = [runspacefactory]::CreateRunspace()
    $keyRunspace.Open()
    $keyPipeline = [powershell]::Create()
    $keyPipeline.Runspace = $keyRunspace
    $keyPipeline.AddScript($keyListenerScript).AddArgument($linkTargets) | Out-Null
    $keyPipeline.BeginInvoke() | Out-Null
} catch {}
Write-Host ""
Write-Host "  ComfyUI 请求由本服务代理，手机端无需直接访问 8188 端口。" -ForegroundColor DarkGray
Write-Host "  关闭本窗口即停止服务。" -ForegroundColor DarkGray
Write-Host "================================================" -ForegroundColor Cyan
