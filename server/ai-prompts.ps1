function Get-AiPromptConfigPath {
    if ($env:WORKSTATION_AI_CONFIG) { return [IO.Path]::GetFullPath($env:WORKSTATION_AI_CONFIG) }
    return Join-Path $root 'AI提示词配置.json'
}

function Initialize-AiPromptConfig {
    # Only create a local copy on first launch; never overwrite personal settings.
    if ($env:WORKSTATION_AI_CONFIG) { return }
    $configPath = Get-AiPromptConfigPath
    $examplePath = Join-Path $root 'AI提示词配置.example.json'
    if ((Test-Path -LiteralPath $configPath) -or -not (Test-Path -LiteralPath $examplePath -PathType Leaf)) { return }
    try { [IO.File]::Copy($examplePath, $configPath, $false) }
    catch { if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { throw } }
}

function Get-AiPromptConfig {
    $configPath = Get-AiPromptConfigPath
    if (-not (Test-Path $configPath -PathType Leaf)) { throw '找不到 AI提示词配置.json。' }
    # PowerShell parser exceptions can contain the entire document, including API keys.
    try { return Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop }
    catch { throw 'AI 配置无法读取，请检查配置文件格式和读取权限。' }
}

function Repair-AiImageDataUrl {
    # Chromium 画布（视频抽帧、参考图缩放）导出的 JPEG 带有 ICC 配置段等编码特征，
    # base64 本身合法，但实测 agnes、部分中转站的图片解码器会报 "Non-base64 digit found"。
    # 这里统一用 GDI+ 解码后重编码为标准 JPEG 抹平编码器差异（GDI+ 输出实测被各服务接受），
    # 顺带前置校验 base64：坏数据直接报出具体是第几张，而不是等模型服务返回模糊错误。
    param([string]$DataUrl, [string]$Label)
    $marker = ';base64,'
    $index = $DataUrl.IndexOf($marker)
    if ($index -lt 0) { return $DataUrl }
    $base64 = $DataUrl.Substring($index + $marker.Length)
    if ([string]::IsNullOrWhiteSpace($base64)) { return $DataUrl }
    try {
        $bytes = [Convert]::FromBase64String($base64)
    } catch {
        throw "${Label}不是有效的 base64 数据（长度 $($base64.Length)），请刷新页面后重试。"
    }
    $inputStream = $null
    $bitmap = $null
    $outputStream = $null
    try {
        $inputStream = New-Object System.IO.MemoryStream(,$bytes)
        $bitmap = [System.Drawing.Image]::FromStream($inputStream)
        $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
            Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
        if (-not $codec) { return $DataUrl }
        $encoderParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $encoderParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]88)
        # 透明像素垫白底，避免直接编 JPEG 时透明区变黑。
        $width = [Math]::Max(1, $bitmap.Width)
        $height = [Math]::Max(1, $bitmap.Height)
        $flattened = New-Object System.Drawing.Bitmap($width, $height)
        $graphics = [System.Drawing.Graphics]::FromImage($flattened)
        $graphics.Clear([System.Drawing.Color]::White)
        $graphics.DrawImage($bitmap, 0, 0, $width, $height)
        $graphics.Dispose()
        $outputStream = New-Object System.IO.MemoryStream
        $flattened.Save($outputStream, $codec, $encoderParams)
        $flattened.Dispose()
        return 'data:image/jpeg;base64,' + [Convert]::ToBase64String($outputStream.ToArray())
    } catch {
        # 解码或重编码失败时保留原数据，由模型服务返回原始错误。
        return $DataUrl
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        if ($inputStream) { $inputStream.Dispose() }
        if ($outputStream) { $outputStream.Dispose() }
    }
}

function Invoke-AiPrompt {
    param($RequestData, [string]$SystemPrompt, [array]$Conversation = @(), $Config = $null, [switch]$Assistant,
        [Threading.CancellationToken]$CancellationToken = [Threading.CancellationToken]::None)
    if (-not $Config) { $Config = Get-AiPromptConfig }
    $model = @($config.'模型') | Where-Object { [string]$_.id -eq [string]$RequestData.modelId } | Select-Object -First 1
    if (-not $model) { throw '配置文件中不存在所选 AI 模型 ID。' }
    if (-not $SystemPrompt) {
        $template = @($config.'提示词模板') | Where-Object { [string]$_.id -eq [string]$RequestData.templateId } | Select-Object -First 1
        if (-not $template) { throw '配置文件中不存在所选提示词模板。' }
        $SystemPrompt = [string]$template.system_prompt
    }
    $apiKey = [string]$model.api_key
    $protocol = Get-AiProtocolId $model
    $effort = Get-AiReasoningEffort $model
    Assert-AiProtocol $protocol $effort ([string]$model.id)
    $url = Resolve-AiEndpoint ([string]$model.url) $apiKey $protocol ([string]$model.id)
    if (-not $url) { Throw-HttpError '请在「AI 设置」中检查接口协议、地址和模型 ID，密钥应填在单独的密钥栏。' }
    $withKey = Test-AiKeyConfigured $apiKey
    if (-not $withKey -and -not ([uri]$url).IsLoopback) { throw '请在顶部「AI 设置」中为所选模型填写 API 密钥并保存。' }

    $question = [string]$RequestData.question
    if ([string]::IsNullOrWhiteSpace($question)) { throw '请输入用于生成提示词的创意或要求。' }

    $images = Get-RequestArray $RequestData 'images'
    $supportsImages = [bool]$model.supports_images
    if (-not $supportsImages) { $images = @() }
    foreach ($image in $images) {
        $imageUrl = [string]$image
        if ($imageUrl -notmatch '^data:image/(png|jpeg|webp);base64,') { throw '图片数据格式不受支持。' }
        if ($imageUrl.Length -gt 12000000) { throw '单张图片数据过大，请压缩后重试。' }
    }
    # 规范化浏览器产出的图片编码（canvas JPEG 带 ICC 等特征会被部分服务拒绝），详见函数说明。
    if ($images.Count -gt 0) {
        $images = @(for ($i = 0; $i -lt $images.Count; $i++) { Repair-AiImageDataUrl $images[$i] "第 $($i + 1) 张图片" })
    }

    $maxTokens = if ($model.max_tokens) { Get-AiMaxTokens $model.max_tokens } else { 8192 }
    $retryCount = if ($null -ne $model.retry_count) { [Math]::Max(0, [Math]::Min(5, [int]$model.retry_count)) } else { 2 }
    $allowTextFallback = $images.Count -gt 0 -and [bool]$model.fallback_to_text_on_image_error
    $attemptModes = @($true)
    if ($allowTextFallback) { $attemptModes += $false }
    $lastError = '未知错误'

    foreach ($useImages in $attemptModes) {
        $activeImages = @()
        if ($useImages) { $activeImages = @($images) }
        $body = New-AiProviderRequest $model $protocol $effort $SystemPrompt $Conversation $question $activeImages $maxTokens
        $payload = $body | ConvertTo-Json -Depth 20 -Compress
        for ($retry = 0; $retry -le $retryCount; $retry++) {
            $CancellationToken.ThrowIfCancellationRequested()
            $response = $null
            $message = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $url)
            Add-AiProviderHeaders $message $protocol $apiKey
            $message.Headers.TryAddWithoutValidation('Accept', 'application/json') | Out-Null
            $message.Content = New-Object System.Net.Http.StringContent($payload, [Text.Encoding]::UTF8, 'application/json')

            try {
                $response = $aiHttp.SendAsync($message, $CancellationToken).GetAwaiter().GetResult()
                $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                if ($response.IsSuccessStatusCode) {
                    $result = $text | ConvertFrom-Json -ErrorAction Stop
                    $content = Get-AiProviderText $protocol $result
                    if ($Assistant -and $RequestData.PSObject.Properties['reasoningTokens']) {
                        $RequestData.reasoningTokens = Get-AiReasoningTokens $protocol $result
                    }
                    if ($withKey) { $content = $content.Replace($apiKey, '***') }
                    if ($Assistant -and $images.Count -gt 0 -and -not $useImages) { $RequestData.imageFallback = $true }
                    return $content.Trim()
                }

                $statusCode = [int]$response.StatusCode
                # Providers may echo credentials in arbitrary error bodies. Return local guidance only.
                $detail = switch ($statusCode) {
                    400 { '请检查接口协议、模型 ID、思考强度和生成参数。' }
                    422 { '请检查模型是否支持所选思考强度、图片和输出长度。' }
                    401 { '密钥认证失败，请在「AI 设置」中重新填写密钥。' }
                    403 { '请检查密钥权限和模型访问权限。' }
                    404 { '请检查接口地址和模型 ID。' }
                    429 { '请检查调用额度或稍后重试。' }
                    default { '请检查模型服务是否可用。' }
                }
                $lastError = "AI 服务返回 HTTP $statusCode。$detail"
                if ($statusCode -in @(301,302,303,307,308,401,403,404)) { Throw-HttpError $lastError 502 }
                $retryable = $statusCode -in @(408, 429, 500, 502, 503, 504)
                if (-not $retryable -or $retry -ge $retryCount) { break }
            } catch {
                $CancellationToken.ThrowIfCancellationRequested()
                if ($_.Exception.Data.Contains('HttpStatus')) { throw }
                $lastError = if ($response) { 'AI 服务返回的数据无效或没有提示词内容。' } else { '无法连接 AI 服务，请检查接口地址和网络。' }
                if ($retry -ge $retryCount) { break }
            } finally {
                if ($response) { $response.Dispose() }
                $message.Dispose()
            }

            $delay = [int][Math]::Min(3000, 500 * [Math]::Pow(2, $retry))
            if ($CancellationToken.CanBeCanceled) { [void]$CancellationToken.WaitHandle.WaitOne($delay) }
            else { Start-Sleep -Milliseconds $delay }
        }
    }

    if ($allowTextFallback) {
        Throw-HttpError "$lastError 图片和纯文字请求均失败，可直接填写提示词继续创作。" 502
    }
    Throw-HttpError "$lastError 可直接填写提示词继续创作。" 502
}
