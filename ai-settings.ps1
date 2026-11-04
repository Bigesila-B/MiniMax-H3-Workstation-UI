# Browser editor for the existing AI configuration. Stored secrets are never returned.
function Throw-AiSettingsError {
    param([string]$Message, [int]$Status = 400)
    $failure = New-Object System.InvalidOperationException($Message)
    $failure.Data['AiSettingsStatus'] = $Status
    throw $failure
}

function Get-AiSettingsSnapshot {
    $path = Get-AiPromptConfigPath
    [byte[]]$bytes = @()
    if (Test-Path -LiteralPath $path -PathType Leaf) { $bytes = [IO.File]::ReadAllBytes($path) }
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $revision = ([BitConverter]::ToString($hasher.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() } finally { $hasher.Dispose() }
    if ($bytes.Length) {
        try { $config = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { Throw-AiSettingsError 'AI 配置文件不是有效的 JSON，请先修正文件后重新读取。' }
        if ($null -eq $config -or $config -isnot [pscustomobject]) { Throw-AiSettingsError 'AI 配置文件的根节点必须是对象。' }
    } else {
        $config = [pscustomobject]@{ '默认模型' = ''; '默认模板' = ''; '模型' = @(); '提示词模板' = @() }
    }
    return @{ path = $path; revision = $revision; config = $config }
}

function Get-AiSettingsView {
    param($Snapshot)
    $config = $Snapshot.config
    $models = @(foreach ($model in @($config.'模型')) {
        if ($null -eq $model) { continue }
        [pscustomobject]@{
            id = [string]$model.id; originalId = [string]$model.id; url = [string]$model.url
            hasApiKey = -not [string]::IsNullOrWhiteSpace([string]$model.api_key)
            supportsImages = [bool]$model.supports_images
            temperature = if ($null -ne $model.temperature) { $model.temperature } else { 0.7 }
            maxTokens = if ($model.max_tokens) { $model.max_tokens } else { 8192 }
            retryCount = if ($null -ne $model.retry_count) { $model.retry_count } else { 2 }
            textFallback = [bool]$model.fallback_to_text_on_image_error
        }
    })
    $templates = @(foreach ($template in @($config.'提示词模板')) {
        if ($null -eq $template) { continue }
        [pscustomobject]@{ id = [string]$template.id; originalId = [string]$template.id; name = if ($template.name) { [string]$template.name } else { [string]$template.id }; systemPrompt = [string]$template.system_prompt }
    })
    return @{ revision = $Snapshot.revision; models = $models; templates = $templates; defaultModel = [string]$config.'默认模型'; defaultTemplate = [string]$config.'默认模板' }
}

function Copy-AiSettingsRecord {
    param($Record)
    $copy = [pscustomobject]@{}
    if ($Record) { foreach ($property in $Record.PSObject.Properties) { $copy | Add-Member -NotePropertyName $property.Name -NotePropertyValue $property.Value } }
    return $copy
}

function Get-AiSettingsText {
    param($Value, [string]$Label, [int]$MaxLength, [bool]$Required = $false, [bool]$Trim = $true)
    if ($null -ne $Value -and $Value -isnot [string]) { Throw-AiSettingsError "$Label 必须是文字。" }
    $text = [string]$Value
    if ($Trim) { $text = $text.Trim() }
    if ($Required -and -not $text) { Throw-AiSettingsError "请填写$Label。" }
    if ($text.Length -gt $MaxLength) { Throw-AiSettingsError "$Label 过长。" }
    return $text
}

function Get-AiSettingsNumber {
    param($Value, [string]$Label, [double]$Min, [double]$Max, [bool]$Integer = $false)
    $number = 0.0
    if ($null -eq $Value -or $Value -is [bool] -or -not [double]::TryParse([string]$Value, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$number) -or [double]::IsNaN($number) -or [double]::IsInfinity($number) -or $number -lt $Min -or $number -gt $Max -or ($Integer -and $number -ne [Math]::Floor($number))) {
        Throw-AiSettingsError "$Label 必须在 $Min 至 $Max 之间$(if ($Integer) { '，并且是整数' })。"
    }
    return $number
}

function Save-AiSettings {
    param($Body)
    $snapshot = Get-AiSettingsSnapshot
    if ([string]$Body.revision -cne $snapshot.revision) { Throw-AiSettingsError '配置已在别处修改，请重新读取后再保存。当前草稿仍保留。' 409 }
    foreach ($field in @('models', 'templates')) {
        if ($Body.$field -isnot [array] -or @($Body.$field).Count -gt 100) { Throw-AiSettingsError '模型和模板必须是列表，每类最多 100 项。' }
    }
    $config = $snapshot.config
    $models = @(); $templates = @()
    $modelIds = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $templateIds = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $modelSources = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $templateSources = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($inputModel in $Body.models) {
        if ($inputModel -isnot [pscustomobject]) { Throw-AiSettingsError '模型配置格式不正确。' }
        $id = Get-AiSettingsText $inputModel.id '模型 ID' 200 $true
        if ($id -match '[\x00-\x1f]') { Throw-AiSettingsError '模型 ID 不能包含换行或控制字符。' }
        if (-not $modelIds.Add($id)) { Throw-AiSettingsError '模型 ID 不能重复。' }
        $sourceId = Get-AiSettingsText $inputModel.originalId '原模型 ID' 200
        $original = $null
        if ($sourceId) {
            if (-not $modelSources.Add($sourceId)) { Throw-AiSettingsError '同一个原模型不能重复引用。' }
            $original = @($config.'模型') | Where-Object { [string]$_.id -ieq $sourceId } | Select-Object -First 1
            if (-not $original) { Throw-AiSettingsError '原模型已不存在，请重新读取配置。' 409 }
        }
        $url = Get-AiSettingsText $inputModel.url '接口地址' 2048 $true
        $uri = $null
        if (-not [Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @('http', 'https') -or -not $uri.Host -or $uri.UserInfo) { Throw-AiSettingsError '接口地址必须是有效的 HTTP 或 HTTPS 地址，请把密钥填在 API Key 栏。' }
        foreach ($flag in @('supportsImages', 'textFallback')) { if ($inputModel.$flag -isnot [bool]) { Throw-AiSettingsError '模型开关值必须是 true 或 false。' } }
        if ($null -ne $inputModel.clearApiKey -and $inputModel.clearApiKey -isnot [bool]) { Throw-AiSettingsError '清除密钥开关格式不正确。' }
        $key = Get-AiSettingsText $inputModel.apiKey 'API Key' 8192
        if ($key -match '[\x00-\x1f\x7f]') { Throw-AiSettingsError 'API Key 不能包含换行或控制字符。' }
        if ($key -and $inputModel.clearApiKey) { Throw-AiSettingsError '填写新 Key 与清除 Key 不能同时选择。' }
        $record = Copy-AiSettingsRecord $original
        $values = @{
            id = $id; url = $url; supports_images = [bool]$inputModel.supportsImages
            temperature = Get-AiSettingsNumber $inputModel.temperature '温度' 0 2
            max_tokens = [int](Get-AiSettingsNumber $inputModel.maxTokens '最大输出 Token 数' 1 262144 $true)
            retry_count = [int](Get-AiSettingsNumber $inputModel.retryCount '重试次数' 0 5 $true)
            fallback_to_text_on_image_error = [bool]$inputModel.textFallback
            api_key = if ($key) { $key } elseif ($inputModel.clearApiKey) { '' } elseif ($original) { [string]$original.api_key } else { '' }
        }
        foreach ($field in $values.Keys) { $record | Add-Member -NotePropertyName $field -NotePropertyValue $values[$field] -Force }
        $models += $record
    }
    foreach ($inputTemplate in $Body.templates) {
        if ($inputTemplate -isnot [pscustomobject]) { Throw-AiSettingsError '模板配置格式不正确。' }
        $id = Get-AiSettingsText $inputTemplate.id '模板 ID' 200 $true
        if ($id -match '[\x00-\x1f]') { Throw-AiSettingsError '模板 ID 不能包含换行或控制字符。' }
        if (-not $templateIds.Add($id)) { Throw-AiSettingsError '模板 ID 不能重复。' }
        $sourceId = Get-AiSettingsText $inputTemplate.originalId '原模板 ID' 200
        $original = $null
        if ($sourceId) {
            if (-not $templateSources.Add($sourceId)) { Throw-AiSettingsError '同一个原模板不能重复引用。' }
            $original = @($config.'提示词模板') | Where-Object { [string]$_.id -ieq $sourceId } | Select-Object -First 1
            if (-not $original) { Throw-AiSettingsError '原模板已不存在，请重新读取配置。' 409 }
        }
        $record = Copy-AiSettingsRecord $original
        $record | Add-Member -NotePropertyName id -NotePropertyValue $id -Force
        $record | Add-Member -NotePropertyName name -NotePropertyValue (Get-AiSettingsText $inputTemplate.name '模板名称' 200 $true) -Force
        # An empty system prompt is intentional for a pass-through template.
        $record | Add-Member -NotePropertyName system_prompt -NotePropertyValue (Get-AiSettingsText $inputTemplate.systemPrompt '模板内容' 100000 $false $false) -Force
        $templates += $record
    }
    $defaultModel = Get-AiSettingsText $Body.defaultModel '默认模型' 200
    $defaultTemplate = Get-AiSettingsText $Body.defaultTemplate '默认模板' 200
    if ($defaultModel -and -not $modelIds.Contains($defaultModel)) { Throw-AiSettingsError '默认模型必须在模型列表中。' }
    if ($defaultTemplate -and -not $templateIds.Contains($defaultTemplate)) { Throw-AiSettingsError '默认模板必须在模板列表中。' }
    if (-not $defaultModel -and $models.Count) { $defaultModel = $models[0].id }
    if (-not $defaultTemplate -and $templates.Count) { $defaultTemplate = $templates[0].id }
    $config | Add-Member -NotePropertyName '模型' -NotePropertyValue $models -Force
    $config | Add-Member -NotePropertyName '提示词模板' -NotePropertyValue $templates -Force
    $config | Add-Member -NotePropertyName '默认模型' -NotePropertyValue $defaultModel -Force
    $config | Add-Member -NotePropertyName '默认模板' -NotePropertyValue $defaultTemplate -Force
    $temporary = $snapshot.path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        $json = ($config | ConvertTo-Json -Depth 100).Replace("`r`n", "`n").Replace("`n", "`r`n")
        [IO.File]::WriteAllText($temporary, $json + "`r`n", (New-Object Text.UTF8Encoding($true)))
        if ((Get-AiSettingsSnapshot).revision -cne $snapshot.revision) { Throw-AiSettingsError '配置已在别处修改，请重新读取后再保存。当前草稿仍保留。' 409 }
        if (Test-Path -LiteralPath $snapshot.path -PathType Leaf) { [IO.File]::Replace($temporary, $snapshot.path, $snapshot.path + '.bak') } else { [IO.File]::Move($temporary, $snapshot.path) }
    } catch {
        if ($_.Exception.Data.Contains('AiSettingsStatus')) { throw }
        Throw-AiSettingsError '保存失败，请检查配置文件的写入权限和剩余空间。' 500
    } finally {
        if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary -Force }
    }
    return Get-AiSettingsView (Get-AiSettingsSnapshot)
}

function Invoke-AiSettingsRoute {
    param($Context, [string]$Path, [string]$Method)
    if ($Path -ne '/api/ai-settings') { return $false }
    $Context.Response.Headers['Cache-Control'] = 'no-store'
    try {
        if ($Method -eq 'GET') { Send-Json $Context (Get-AiSettingsView (Get-AiSettingsSnapshot)) }
        elseif ($Method -eq 'POST') {
            $origin = [string]$Context.Request.Headers['Origin']
            if ($origin -and $origin.TrimEnd('/') -ine $Context.Request.Url.GetLeftPart([UriPartial]::Authority)) { Throw-AiSettingsError '拒绝来自其它站点的配置修改。' 403 }
            if ($Context.Request.Headers['X-H3UI-Config'] -ne '1') { Throw-AiSettingsError '缺少配置请求标识，请从工作站配置页保存。' 403 }
            if ([string]$Context.Request.ContentType -notmatch '^application/json(?:\s*;|$)') { Throw-AiSettingsError '配置请求必须使用 JSON。' 415 }
            $limit = 2097152
            if ($Context.Request.ContentLength64 -gt $limit) { Throw-AiSettingsError '配置内容超过 2 MB。' 413 }
            $memory = New-Object IO.MemoryStream
            try {
                $buffer = New-Object byte[] 8192
                while (($read = $Context.Request.InputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($memory.Length + $read -gt $limit) { Throw-AiSettingsError '配置内容超过 2 MB。' 413 }
                    $memory.Write($buffer, 0, $read)
                }
                try { $body = [Text.Encoding]::UTF8.GetString($memory.ToArray()) | ConvertFrom-Json } catch { Throw-AiSettingsError '请求内容不是有效的 JSON。' }
            } finally { $memory.Dispose() }
            if ($body -isnot [pscustomobject]) { Throw-AiSettingsError '配置内容必须是对象。' }
            Send-Json $Context (Save-AiSettings $body)
        } else { $Context.Response.Headers['Allow'] = 'GET, POST'; Throw-AiSettingsError '此接口只支持读取和保存配置。' 405 }
    } catch {
        $status = if ($_.Exception.Data.Contains('AiSettingsStatus')) { [int]$_.Exception.Data['AiSettingsStatus'] } else { 500 }
        $message = if ($status -lt 500) { $_.Exception.Message } else { 'AI 配置读写失败，请检查配置文件及写入权限。' }
        Send-Error $Context $message $status
    }
    return $true
}
