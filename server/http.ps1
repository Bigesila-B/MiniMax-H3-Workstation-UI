function Send-Bytes {
    param($Context, [byte[]]$Bytes, [string]$ContentType, [int]$StatusCode = 200)
    $Context.Response.StatusCode = $StatusCode
    if ($ContentType) { $Context.Response.ContentType = $ContentType }
    $Context.Response.ContentLength64 = $Bytes.Length
    $Context.Response.OutputStream.Write($Bytes, 0, $Bytes.Length)
}

function Send-Json {
    param($Context, $Data, [int]$StatusCode = 200)
    $json = if ($Data -is [string]) { $Data } else { $Data | ConvertTo-Json -Depth 100 -Compress }
    Send-Bytes $Context ([Text.Encoding]::UTF8.GetBytes($json)) 'application/json; charset=utf-8' $StatusCode
}

function Send-Error {
    param($Context, [string]$Message, [int]$StatusCode = 500)
    Send-Json $Context @{ error = $Message } $StatusCode
}

function Get-RequestArray {
    # 请求体缺少字段或值为 null 时统一返回空数组，避免 @($null) 产生单个 null 元素。
    # 注意末尾的逗号运算符：函数输出管道会把单元素数组拆包成裸字符串，导致后续
    # $images[0] 取到第一个字符而不是第一张图（实测单张参考图+视频时必现），必须保住数组结构。
    param($Data, [string]$Name)
    $property = $Data.PSObject.Properties[$Name]
    if (-not $property -or $null -eq $property.Value) { return ,@() }
    return ,@($property.Value | Where-Object { $_ })
}

function Assert-SameOrigin {
    # 防御跨站写请求：浏览器发起的跨站请求一定会带 Origin，且与服务自身地址不一致。
    # 只在"带了 Origin 且主机名不匹配"时拒绝，因此 curl / 脚本（不带 Origin）不受影响，
    # 与 ComfyUI 自身的 origin_only_middleware 策略保持一致。
    param($Request)
    $origin = [string]$Request.Headers['Origin']
    if ([string]::IsNullOrWhiteSpace($origin)) { return }
    $hostHeader = [string]$Request.Headers['Host']
    if ([string]::IsNullOrWhiteSpace($hostHeader)) { return }
    $originUri = $null
    if (-not [Uri]::TryCreate($origin, [UriKind]::Absolute, [ref]$originUri)) { throw '请求来源无法解析，已拒绝。' }
    $originHost = $originUri.Host.ToLowerInvariant()
    $requestHost = ($hostHeader -split ':')[0].Trim('[', ']').ToLowerInvariant()
    if ($originHost -ine $requestHost) { throw '拒绝来自其它站点的请求。' }
}

function Throw-HttpError {
    param([string]$Message, [int]$Status = 400)
    $failure = [InvalidOperationException]::new($Message)
    $failure.Data['HttpStatus'] = $Status
    throw $failure
}

function Read-RequestBytes {
    param($Request, [long]$MaxBytes, [string]$Message)
    # 对 Content-Length 和分块传输使用同一个上限。逗号防止 PowerShell 逐字节展开大文件。
    if ($Request.ContentLength64 -gt $MaxBytes) { Throw-HttpError $Message 413 }
    $stream = [IO.MemoryStream]::new()
    try {
        $buffer = [byte[]]::new(65536)
        while (($size = $Request.InputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            if ($stream.Length + $size -gt $MaxBytes) { Throw-HttpError $Message 413 }
            $stream.Write($buffer, 0, $size)
        }
        return ,$stream.ToArray()
    } finally { $stream.Dispose() }
}

function Read-RequestJson {
    param($Request, [long]$MaxBytes, [string]$Message, [string]$Invalid = '请求内容不是有效的 JSON。')
    $bytes = Read-RequestBytes $Request $MaxBytes $Message
    try { return [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json -ErrorAction Stop }
    catch { Throw-HttpError $Invalid }
}

# 只托管 web 下的公开资源。未匹配的地址沿用原有的首页回退行为。
$script:WebRoot = Join-Path $root 'web'
$script:StaticTypes = @{
    '.html'='text/html; charset=utf-8'; '.js'='text/javascript; charset=utf-8'; '.css'='text/css; charset=utf-8'
    '.svg'='image/svg+xml'; '.png'='image/png'; '.jpg'='image/jpeg'; '.jpeg'='image/jpeg'
    '.webp'='image/webp'; '.gif'='image/gif'; '.ico'='image/x-icon'; '.woff2'='font/woff2'; '.woff'='font/woff'
}

function Get-StaticFile {
    param([string]$Path)
    if ($Path -match '^/(?:[a-z0-9_-]+/)*[a-z0-9_-]+\.[a-z0-9]+$' -and
        $script:StaticTypes.ContainsKey([IO.Path]::GetExtension($Path))) {
        $file = Join-Path $script:WebRoot $Path.Substring(1)
        if (Test-Path -LiteralPath $file -PathType Leaf) { return $file }
    }
    return Join-Path $script:WebRoot 'index.html'
}

function Send-StaticFile {
    param($Context, [string]$Path)
    $file = Get-StaticFile $Path
    $ext = [IO.Path]::GetExtension($file)
    if ($ext -eq '.html') { $Context.Response.Headers['Cache-Control'] = 'no-store' }
    Send-Bytes $Context ([IO.File]::ReadAllBytes($file)) $script:StaticTypes[$ext]
}
