# ComfyUI 地址白名单（防 SSRF）：默认只允许本机与私有网段，需要连接其它主机时显式放开，例如
#   set WORKSTATION_ALLOW_COMFY_HOSTS=comfy.example.com,10.0.0.9
$script:AllowedComfyHosts = @()
if ($env:WORKSTATION_ALLOW_COMFY_HOSTS) {
    $script:AllowedComfyHosts = @($env:WORKSTATION_ALLOW_COMFY_HOSTS.Split(',') |
        ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
}

function Test-ComfyHostAllowed {
    # 防 SSRF：服务端会带着用户传入的 comfy 地址去发请求，若不限制就等于一台内网请求跳板。
    # 默认只放行本机 / 私有网段 / 单标签局域网主机名；其它地址必须由
    # WORKSTATION_ALLOW_COMFY_HOSTS 显式放开。
    param([string]$HostName)
    $hostName = ([string]$HostName).ToLowerInvariant()
    if (-not $hostName) { return $false }
    if ($script:AllowedComfyHosts -contains $hostName) { return $true }
    if ($hostName -eq 'localhost' -or $hostName -eq '::1' -or $hostName -eq '0.0.0.0') { return $true }
    if ($hostName.EndsWith('.localhost') -or $hostName.EndsWith('.local')) { return $true }
    # 单标签主机名（如 comfy-box）视为局域网名称
    if ($hostName -notmatch '[.:]' -and $hostName -notmatch '^\d+$') { return $true }
    # IPv6：ULA(fc00::/7) 与链路本地(fe80::/10)
    if ($hostName -match '^(fc|fd)[0-9a-f]{2}:') { return $true }
    if ($hostName -match '^fe[89ab][0-9a-f]:') { return $true }
    $category = Get-IpCategory $hostName
    return @('loopback', 'lan', 'linklocal', 'virtual') -contains $category
}

function Get-ComfyUrl {
    param($Request, $BodyObject = $null)
    $value = $Request.QueryString['comfy']
    if (-not $value -and $BodyObject -and $BodyObject.comfyUrl) { $value = [string]$BodyObject.comfyUrl }
    if (-not $value) { $value = 'http://127.0.0.1:8188' }
    $value = $value.Trim().TrimEnd('/')
    if ($value -notmatch '^https?://') { throw 'ComfyUI 地址必须以 http:// 或 https:// 开头。' }
    $comfyUri = $null
    if (-not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$comfyUri)) { throw 'ComfyUI 地址无法解析。' }
    if (-not (Test-ComfyHostAllowed $comfyUri.DnsSafeHost)) {
        throw "出于安全考虑，工作站只允许连接本机与局域网内的 ComfyUI（当前为 $($comfyUri.DnsSafeHost)）。如需连接其它主机，请设置环境变量 WORKSTATION_ALLOW_COMFY_HOSTS 显式放开。"
    }
    return $value
}

function Invoke-Comfy {
    param(
        [string]$Method,
        [string]$Url,
        [byte[]]$Body = $null,
        [string]$ContentType = $null,
        [hashtable]$Headers = $null
    )
    $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::new($Method), $Url)
    # 允许调用方追加请求头；目前只有 /api/view 需要把浏览器的 Range 头透传给 ComfyUI。
    if ($Headers) {
        foreach ($name in $Headers.Keys) { $request.Headers.TryAddWithoutValidation($name, [string]$Headers[$name]) | Out-Null }
    }
    if ($null -ne $Body) {
        $content = New-Object System.Net.Http.ByteArrayContent(,$Body)
        if ($ContentType) { $content.Headers.TryAddWithoutValidation('Content-Type', $ContentType) | Out-Null }
        $request.Content = $content
    }
    $response = $null
    $timeout = $null
    try {
        # Keep progress polling from holding the workstation's single HTTP loop when ComfyUI is unavailable.
        if ($Method -eq 'GET' -and $Url -match '/(queue|history/[^/]+)$') {
            $timeout = [Threading.CancellationTokenSource]::new()
            $timeout.CancelAfter($(if ($Url.EndsWith('/queue')) { 4500 } else { 15000 }))
            $response = $http.SendAsync($request, $timeout.Token).GetAwaiter().GetResult()
        } else {
            $response = $http.SendAsync($request).GetAwaiter().GetResult()
        }
        $bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
        $responseType = if ($response.Content.Headers.ContentType) { $response.Content.Headers.ContentType.ToString() } else { 'application/octet-stream' }
        $responseHeaders = @{}
        foreach ($header in $response.Headers) { $responseHeaders[$header.Key] = ($header.Value -join ', ') }
        foreach ($header in $response.Content.Headers) { $responseHeaders[$header.Key] = ($header.Value -join ', ') }
        return @{
            StatusCode = [int]$response.StatusCode
            Bytes = $bytes
            ContentType = $responseType
            Success = $response.IsSuccessStatusCode
            Headers = $responseHeaders
        }
    } finally {
        if ($response) { $response.Dispose() }
        if ($timeout) { $timeout.Dispose() }
        $request.Dispose()
    }
}

function Resolve-ComfyModelType {
    param([string]$ModelType)
    switch ($ModelType) {
        'unet' { return 'diffusion_models' }
        'clip' { return 'text_encoders' }
        default { return $ModelType }
    }
}

function Get-ComfyModelNames {
    param([string]$ComfyUrl, [string]$ModelType)
    $comfyModelType = Resolve-ComfyModelType $ModelType
    $remote = Invoke-Comfy 'GET' "$ComfyUrl/models/$comfyModelType"
    if (-not $remote.Success) { throw "无法读取 ComfyUI 的 $ModelType 模型列表（HTTP $($remote.StatusCode)）。" }
    $data = [Text.Encoding]::UTF8.GetString($remote.Bytes) | ConvertFrom-Json
    # PowerShell 可能将只有一项的模型列表展开为字符串。
    if ($data -is [string]) { return $data }
    if ($data -is [System.Array]) { return @($data | ForEach-Object { [string]$_ }) }
    if ($data.files -is [System.Array]) { return @($data.files | ForEach-Object { [string]$_ }) }
    return @()
}
