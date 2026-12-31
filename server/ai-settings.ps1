# Browser editor for the existing AI configuration. Stored secrets are never returned.
function Get-AiSettingsSnapshot {
    $path = Get-AiPromptConfigPath
    [byte[]]$bytes = @()
    if (Test-Path -LiteralPath $path -PathType Leaf) { $bytes = [IO.File]::ReadAllBytes($path) }
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $revision = ([BitConverter]::ToString($hasher.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() } finally { $hasher.Dispose() }
    if ($bytes.Length) {
        try { $config = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { Throw-HttpError 'AI 配置文件不是有效的 JSON，请先修正文件后重新读取。' }
        if ($null -eq $config -or $config -isnot [pscustomobject]) { Throw-HttpError 'AI 配置文件的根节点必须是对象。' }
    } else {
        $config = [pscustomobject]@{ '默认模型' = ''; '默认模板' = ''; '模型' = @(); '提示词模板' = @() }
    }
    return @{ path = $path; revision = $revision; config = $config }
}

function Test-AiKeyConfigured {
    param([string]$Key)
    return -not [string]::IsNullOrWhiteSpace($Key) -and $Key -notmatch '^(?:请在这里|\*+$)'
}

. (Join-Path $PSScriptRoot 'ai-protocols.ps1')

function Get-AssistantProfile {
    param($Config)
    $profile = $Config.'创作助手'
    return [ordered]@{
        name = if ([string]::IsNullOrWhiteSpace($profile.name)) { '小梦' } else { [string]$profile.name }
        modelId = [string]$profile.model_id
        systemPrompt = [string]$profile.system_prompt
    }
}

function Get-AiSettingsView {
    param($Snapshot)
    $config = $Snapshot.config
    $models = @(foreach ($model in @($config.'模型')) {
        if ($null -eq $model) { continue }
        $url = [string]$model.url
        $protocol = Get-AiProtocolId $model
        if (-not (Resolve-AiEndpoint $url ([string]$model.api_key) $protocol ([string]$model.id))) { $url = '' }
        [pscustomobject]@{
            id = [string]$model.id; originalId = [string]$model.id; url = $url
            protocol = $protocol; reasoningEffort = Get-AiReasoningEffort $model
            hasApiKey = Test-AiKeyConfigured ([string]$model.api_key)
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
    return @{ protocols = $script:AiProtocols; revision = $Snapshot.revision; models = $models; templates = $templates; defaultModel = [string]$config.'默认模型'; defaultTemplate = [string]$config.'默认模板'; assistant = Get-AssistantProfile $config }
}

function Copy-AiSettingsRecord {
    param($Record)
    $copy = [pscustomobject]@{}
    if ($Record) { foreach ($property in $Record.PSObject.Properties) { $copy | Add-Member -NotePropertyName $property.Name -NotePropertyValue $property.Value } }
    return $copy
}

function Get-AiSettingsText {
    param($Value, [string]$Label, [int]$MaxLength, [bool]$Required = $false, [bool]$Trim = $true)
    if ($null -ne $Value -and $Value -isnot [string]) { Throw-HttpError "$Label 必须是文字。" }
    $text = [string]$Value
    if ($Trim) { $text = $text.Trim() }
    if ($Required -and -not $text) { Throw-HttpError "请填写$Label。" }
    if ($text.Length -gt $MaxLength) { Throw-HttpError "$Label 过长。" }
    return $text
}

function Get-AiSettingsNumber {
    param($Value, [string]$Label, [double]$Min, [double]$Max, [bool]$Integer = $false)
    $number = 0.0
    if ($null -eq $Value -or $Value -is [bool] -or -not [double]::TryParse([string]$Value, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$number) -or [double]::IsNaN($number) -or [double]::IsInfinity($number) -or $number -lt $Min -or $number -gt $Max -or ($Integer -and $number -ne [Math]::Floor($number))) {
        Throw-HttpError "$Label 必须在 $Min 至 $Max 之间$(if ($Integer) { '，并且是整数' })。"
    }
    return $number
}

# JavaScript and Windows PowerShell must both round-trip the exact integer.
# The model provider decides its own output limit.
function Get-AiMaxTokens {
    param($Value)
    $tokens = 0L
    if ($Value -is [array] -or -not [long]::TryParse([string]$Value, [Globalization.NumberStyles]::None,
            [Globalization.CultureInfo]::InvariantCulture, [ref]$tokens) -or $tokens -lt 1) {
        Throw-HttpError '最大输出 Token 数必须是正整数。'
    }
    if ($tokens -gt 9007199254740991L) { Throw-HttpError '最大输出 Token 数超出浏览器能精确保存的整数范围。' }
    return $tokens
}

function Save-AiSettings {
    param($Body)
    $snapshot = Get-AiSettingsSnapshot
    if ([string]$Body.revision -cne $snapshot.revision) { Throw-HttpError '配置已在别处修改，请重新读取后再保存。当前草稿仍保留。' 409 }
    foreach ($field in @('models', 'templates')) {
        if ($Body.$field -isnot [array] -or @($Body.$field).Count -gt 100) { Throw-HttpError '模型和模板必须是列表，每类最多 100 项。' }
    }
    $config = $snapshot.config
    $models = @(); $templates = @()
    $modelIds = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $templateIds = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $modelSources = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $templateSources = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($inputModel in $Body.models) {
        if ($inputModel -isnot [pscustomobject]) { Throw-HttpError '模型配置格式不正确。' }
        $id = Get-AiSettingsText $inputModel.id '模型 ID' 200 $true
        if ($id -match '[\x00-\x1f]') { Throw-HttpError '模型 ID 不能包含换行或控制字符。' }
        if (-not $modelIds.Add($id)) { Throw-HttpError '模型 ID 不能重复。' }
        $sourceId = Get-AiSettingsText $inputModel.originalId '原模型 ID' 200
        $original = $null
        if ($sourceId) {
            if (-not $modelSources.Add($sourceId)) { Throw-HttpError '同一个原模型不能重复引用。' }
            $original = @($config.'模型') | Where-Object { [string]$_.id -ieq $sourceId } | Select-Object -First 1
            if (-not $original) { Throw-HttpError '原模型已不存在，请重新读取配置。' 409 }
        }
        $url = Get-AiSettingsText $inputModel.url '接口地址' 2048 $true
        foreach ($flag in @('supportsImages', 'textFallback')) { if ($inputModel.$flag -isnot [bool]) { Throw-HttpError '模型开关值必须是 true 或 false。' } }
        if ($null -ne $inputModel.clearApiKey -and $inputModel.clearApiKey -isnot [bool]) { Throw-HttpError '清除密钥开关格式不正确。' }
        $key = Get-AiSettingsText $inputModel.apiKey 'API Key' 8192
        if ($key -match '[\x00-\x1f\x7f]') { Throw-HttpError 'API Key 不能包含换行或控制字符。' }
        if ($key -and $inputModel.clearApiKey) { Throw-HttpError '填写新 Key 与清除 Key 不能同时选择。' }
        if ($key -match '^\*+$') { Throw-HttpError '星号只用于隐藏密钥。保留原密钥请留空。' }
        $oldKey = [string]$original.api_key
        # Preserve the saved protocol and effort when an older editor omits either field.
        $protocol = if ($inputModel.PSObject.Properties['protocol']) {
            Get-AiSettingsText $inputModel.protocol '接口协议' 32 $true
        } elseif ($original) { Get-AiProtocolId $original } else { Get-AiProtocolId $inputModel }
        $effort = if ($inputModel.PSObject.Properties['reasoningEffort']) {
            Get-AiSettingsText $inputModel.reasoningEffort '思考强度' 16 $true
        } else { Get-AiReasoningEffort $original }
        Assert-AiProtocol $protocol $effort $id
        $endpoint = Resolve-AiEndpoint $url $key $protocol $id
        if (-not $endpoint -or ($oldKey.Length -ge 8 -and [Uri]::UnescapeDataString($url).Contains($oldKey))) {
            Throw-HttpError '请填写有效的 HTTP 或 HTTPS 接口地址，密钥应填在单独的密钥栏。'
        }
        # An edit must never send an existing secret to a different endpoint.
        if (-not $key -and -not $inputModel.clearApiKey -and (Test-AiKeyConfigured $oldKey) -and
            $endpoint -cne (Resolve-AiEndpoint ([string]$original.url) $oldKey (Get-AiProtocolId $original) ([string]$original.id))) {
            Throw-HttpError '接口地址已更改，请重新填写密钥或勾选清除旧密钥。'
        }
        $record = Copy-AiSettingsRecord $original
        $values = @{
            protocol = $protocol; reasoning_effort = $effort
            id = $id; url = $url; supports_images = [bool]$inputModel.supportsImages
            temperature = Get-AiSettingsNumber $inputModel.temperature '温度' 0 2
            max_tokens = Get-AiMaxTokens $inputModel.maxTokens
            retry_count = [int](Get-AiSettingsNumber $inputModel.retryCount '重试次数' 0 5 $true)
            fallback_to_text_on_image_error = [bool]$inputModel.textFallback
            api_key = if ($key) { $key } elseif ($inputModel.clearApiKey) { '' } else { $oldKey }
        }
        foreach ($field in $values.Keys) { $record | Add-Member -NotePropertyName $field -NotePropertyValue $values[$field] -Force }
        $models += $record
    }
    foreach ($inputTemplate in $Body.templates) {
        if ($inputTemplate -isnot [pscustomobject]) { Throw-HttpError '模板配置格式不正确。' }
        $id = Get-AiSettingsText $inputTemplate.id '模板 ID' 200 $true
        if ($id -match '[\x00-\x1f]') { Throw-HttpError '模板 ID 不能包含换行或控制字符。' }
        if (-not $templateIds.Add($id)) { Throw-HttpError '模板 ID 不能重复。' }
        $sourceId = Get-AiSettingsText $inputTemplate.originalId '原模板 ID' 200
        $original = $null
        if ($sourceId) {
            if (-not $templateSources.Add($sourceId)) { Throw-HttpError '同一个原模板不能重复引用。' }
            $original = @($config.'提示词模板') | Where-Object { [string]$_.id -ieq $sourceId } | Select-Object -First 1
            if (-not $original) { Throw-HttpError '原模板已不存在，请重新读取配置。' 409 }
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
    if ($defaultModel -and -not $modelIds.Contains($defaultModel)) { Throw-HttpError '默认模型必须在模型列表中。' }
    if ($defaultTemplate -and -not $templateIds.Contains($defaultTemplate)) { Throw-HttpError '默认模板必须在模板列表中。' }
    if (-not $defaultModel -and $models.Count) { $defaultModel = $models[0].id }
    if (-not $defaultTemplate -and $templates.Count) { $defaultTemplate = $templates[0].id }
    # Older settings clients omit this optional section. Keep their existing profile intact.
    if ($Body.PSObject.Properties['assistant']) {
        $profile = $Body.assistant
        if ($profile -isnot [pscustomobject]) { Throw-HttpError '创作助手配置格式不正确。' }
        $agentName = Get-AiSettingsText $profile.name '助手名称' 24 $true
        if ($agentName -match '[\x00-\x1f\x7f]') { Throw-HttpError '助手名称请使用单行文字。' }
        $agentModel = Get-AiSettingsText $profile.modelId '对话模型' 200
        if ($agentModel -and -not $modelIds.Contains($agentModel)) { Throw-HttpError '请为创作助手选择有效的对话模型。' }
        $agentPrompt = Get-AiSettingsText $profile.systemPrompt '助手系统提示词' 16000 $false $false
        $config | Add-Member -NotePropertyName '创作助手' -NotePropertyValue ([ordered]@{
            name = $agentName; model_id = $agentModel; system_prompt = $agentPrompt
        }) -Force
    }
    $config | Add-Member -NotePropertyName '模型' -NotePropertyValue $models -Force
    $config | Add-Member -NotePropertyName '提示词模板' -NotePropertyValue $templates -Force
    $config | Add-Member -NotePropertyName '默认模型' -NotePropertyValue $defaultModel -Force
    $config | Add-Member -NotePropertyName '默认模板' -NotePropertyValue $defaultTemplate -Force
    $temporary = $snapshot.path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        $json = ($config | ConvertTo-Json -Depth 100).Replace("`r`n", "`n").Replace("`n", "`r`n")
        [IO.File]::WriteAllText($temporary, $json + "`r`n", (New-Object Text.UTF8Encoding($true)))
        if ((Get-AiSettingsSnapshot).revision -cne $snapshot.revision) { Throw-HttpError '配置已在别处修改，请重新读取后再保存。当前草稿仍保留。' 409 }
        if (Test-Path -LiteralPath $snapshot.path -PathType Leaf) { [IO.File]::Replace($temporary, $snapshot.path, $snapshot.path + '.bak') } else { [IO.File]::Move($temporary, $snapshot.path) }
    } catch {
        if ($_.Exception.Data.Contains('HttpStatus')) { throw }
        Throw-HttpError '保存失败，请检查配置文件的写入权限和剩余空间。' 500
    } finally {
        if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary -Force }
    }
    return Get-AiSettingsView (Get-AiSettingsSnapshot)
}

function Send-McpClientExample {
    param($Context)
    $request = $Context.Request
    $Context.Response.Headers['Cache-Control'] = 'no-store'
    # The example contains local paths. Do not expose them to LAN or cross-site requests.
    if ($request.HttpMethod -ne 'GET' -or $request.Headers['X-H3UI-Config'] -cne '1' -or
        -not [Net.IPAddress]::IsLoopback($request.RemoteEndPoint.Address) -or -not $request.Url.IsLoopback -or
        ($request.Headers['Origin'] -and $request.Headers['Origin'] -ine $request.Url.GetLeftPart([UriPartial]::Authority))) {
        Throw-HttpError '请在本机通过 127.0.0.1 或 localhost 打开工作站查看 MCP 配置。' 403
    }
    $python = Get-Command -Name 'python.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $source = Join-Path $root 'agent\workstation_mcp.py'
    $copy = Join-Path $env:LOCALAPPDATA 'MiniMaxH3Workstation\MCP\workstation_mcp.py'
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { Throw-HttpError '未找到工作站的 agent/workstation_mcp.py，请检查启动包。' 404 }
    if ((Test-Path -LiteralPath $copy -PathType Leaf) -and
        (Get-Item -LiteralPath $copy).Length -eq (Get-Item -LiteralPath $source).Length -and
        [IO.File]::ReadAllText($source) -ceq [IO.File]::ReadAllText($copy)) {
        $source = $copy
    }
    $client = [ordered]@{
        command = if ($python) { $python.Source } else { 'python.exe' }
        args = @('-I','-B','-X','utf8',$source,'--workstation-port',[string]$request.Url.Port,'--comfy-port','8188')
    }
    Send-Json $Context @{ mcpServers = @{ minimax_h3 = $client } }
}

function Invoke-AiSettingsRoute {
    param($Context, [string]$Path, [string]$Method)
    if ($Path -eq '/api/ai-settings/mcp') { Send-McpClientExample $Context; return $true }
    if ($Path -ne '/api/ai-settings') { return $false }
    $Context.Response.Headers['Cache-Control'] = 'no-store'
    try {
        if ($Method -eq 'GET') { Send-Json $Context (Get-AiSettingsView (Get-AiSettingsSnapshot)) }
        elseif ($Method -eq 'POST') {
            $origin = [string]$Context.Request.Headers['Origin']
            if ($origin -and $origin.TrimEnd('/') -ine $Context.Request.Url.GetLeftPart([UriPartial]::Authority)) { Throw-HttpError '拒绝来自其它站点的配置修改。' 403 }
            if ($Context.Request.Headers['X-H3UI-Config'] -ne '1') { Throw-HttpError '缺少配置请求标识，请从工作站配置页保存。' 403 }
            if ([string]$Context.Request.ContentType -notmatch '^application/json(?:\s*;|$)') { Throw-HttpError '配置请求必须使用 JSON。' 415 }
            $body = Read-RequestJson $Context.Request 2MB '配置内容超过 2 MB。'
            if ($body -isnot [pscustomobject]) { Throw-HttpError '配置内容必须是对象。' }
            Send-Json $Context (Save-AiSettings $body)
        } else { $Context.Response.Headers['Allow'] = 'GET, POST'; Throw-HttpError '此接口只支持读取和保存配置。' 405 }
    } catch {
        $status = if ($_.Exception.Data.Contains('HttpStatus')) { [int]$_.Exception.Data['HttpStatus'] } else { 500 }
        $message = if ($status -lt 500) { $_.Exception.Message } else { 'AI 配置读写失败，请检查配置文件及写入权限。' }
        Send-Error $Context $message $status
    }
    return $true
}
