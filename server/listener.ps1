function Start-WorkstationListener {
    param([int]$Port)
    $addresses = @()
    if ($env:WORKSTATION_LOCAL_ONLY -ne '1') {
        try {
            $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
                Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.*' } |
                Select-Object -ExpandProperty IPAddress)
        } catch {}
    }
    # 局域网需要 URL ACL。权限不足时只绑定本机，重启释放端口期间最多尝试三次。
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        if ($attempt -gt 1) { Start-Sleep -Seconds 2 }
        foreach ($lan in @($true, $false)) {
            if ($lan -and -not $addresses.Count) { continue }
            $candidate = [Net.HttpListener]::new()
            try {
                $candidate.Prefixes.Add("http://127.0.0.1:$Port/")
                $candidate.Prefixes.Add("http://localhost:$Port/")
                if ($lan) {
                    foreach ($address in $addresses) { $candidate.Prefixes.Add("http://$($address):$Port/") }
                }
                $candidate.Start()
                return $candidate
            } catch { $candidate.Close() }
        }
    }
    throw "启动失败，端口 $Port 被占用或无权限，请检查权限和端口。"
}
