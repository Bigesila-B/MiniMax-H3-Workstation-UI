# Both the editor and the runtime use the same protocol identifiers and effort allowlist.
$script:AiProtocols = @(
    [pscustomobject]@{
        id='openai-chat'; name='OpenAI Chat 兼容'; example='https://api.openai.com/v1'; path='/chat/completions'
        efforts=@('auto','none','minimal','low','medium','high','xhigh','max')
        tip='普通中转站选此项。指定强度时发送 reasoning_effort，并使用 max_completion_tokens。'
    }
    [pscustomobject]@{
        id='openai-responses'; name='OpenAI Responses'; example='https://api.openai.com/v1'; path='/responses'
        efforts=@('auto','none','minimal','low','medium','high','xhigh','max')
        tip='使用 reasoning.effort。对话上下文由工作站提供，发送 store=false。'
    }
    [pscustomobject]@{
        id='deepseek'; name='DeepSeek'; example='https://api.deepseek.com'; path='/chat/completions'
        efforts=@('auto','none','low','high','max')
        tip='支持思考模式的模型可选低、高或最大。选择关闭会显式禁用思考。'
    }
    [pscustomobject]@{
        id='anthropic'; name='Anthropic Messages'; example='https://api.anthropic.com'; path='/v1/messages'
        efforts=@('auto','none','low','medium','high','xhigh','max')
        tip='指定强度使用自适应思考和 output_config.effort。较旧的 Claude 模型请保留默认。'
    }
    [pscustomobject]@{
        id='gemini'; name='Google Gemini'; example='https://generativelanguage.googleapis.com/v1beta'; path='/models/{模型 ID}:generateContent'
        efforts=@('auto','minimal','low','medium','high','xhigh')
        tip='使用原生 generateContent。Gemini 2.5 按思考预算设置，较新模型按等级设置。'
    }
    [pscustomobject]@{
        id='ollama'; name='Ollama 本机 / 云端'; example='http://127.0.0.1:11434'; path='/api/chat'
        efforts=@('auto','none','enabled','low','medium','high')
        tip='本机服务可留空密钥。多数模型支持开启或关闭，支持等级的模型可选低、中、高。'
    }
)

function Get-AiProtocolId {
    param($Model)
    if ($Model.protocol) { return [string]$Model.protocol }
    # Legacy configurations used Chat Completions even for a direct DeepSeek connection.
    if ([string]$Model.url -match '^https?://api\.deepseek\.com(?::[0-9]+)?(?:/|$)') { return 'deepseek' }
    return 'openai-chat'
}

function Get-AiReasoningEffort {
    param($Model)
    if ($Model.reasoning_effort) { return [string]$Model.reasoning_effort }
    return 'auto'
}

function Assert-AiProtocol {
    param([string]$Protocol, [string]$Effort, [string]$ModelId)
    $definition = $script:AiProtocols | Where-Object { $_.id -ceq $Protocol } | Select-Object -First 1
    if (-not $definition) { Throw-HttpError '请选择受支持的 LLM 接口协议。' }
    $efforts = $definition.efforts
    if ($Protocol -eq 'gemini' -and $ModelId -match '^(?:models/)?gemini-2\.5(?:-|$)') {
        $efforts = @('auto','low','medium','high','xhigh')
        if ($ModelId -notmatch '2\.5-pro') { $efforts += 'none' }
    }
    if ($Effort -cnotin $efforts) { Throw-HttpError '所选协议或模型不支持此思考强度，请重新选择。' }
}

function Resolve-AiEndpoint {
    param([string]$Url, [string]$Key = '', [string]$Protocol = 'openai-chat', [string]$ModelId = '')
    # Compare exactly the destination that will receive the key, including model paths and query.
    $uri = $null
    if ($Url -notmatch '^https?://' -or $Url -match '[\x00-\x1f\x7f\\]' -or
        -not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri) -or
        -not $uri.Host -or $uri.UserInfo -or $uri.Fragment) { return $null }
    $query = [Uri]::UnescapeDataString($uri.Query)
    if ($query -match '(?:^\?|[&;])(?:api[-_]?key|x-api-key|x-goog-api-key|key|(?:access[-_]?)?token|secret|signature|authorization)(?:=|&|;|$)') { return $null }
    if ($Key.Length -ge 8 -and [Uri]::UnescapeDataString($Url).Contains($Key)) { return $null }
    $base = $uri.GetLeftPart([UriPartial]::Authority)
    $path = $uri.AbsolutePath.TrimEnd('/')
    $full = $path -match '/(?:chat/completions|responses|messages|api/chat|models/[^/]+:generateContent)$'
    switch -CaseSensitive ($Protocol) {
        { $_ -in @('openai-chat','deepseek') } {
            if ($path -notmatch '/chat/completions$') {
                if ($full) { return $null }
                $path += '/chat/completions'
            }
        }
        'openai-responses' {
            if ($path -notmatch '/responses$') {
                if ($full) { return $null }
                if (-not $path) { $path = '/v1' }
                $path += '/responses'
            }
        }
        'anthropic' {
            if ($path -notmatch '/messages$') {
                if ($full) { return $null }
                if ($path -notmatch '/v1$') { $path += '/v1' }
                $path += '/messages'
            }
        }
        'gemini' {
            $name = $ModelId -creplace '^models/', ''
            if ($name -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_.-]*$') { return $null }
            $suffix = '/models/' + $name + ':generateContent'
            if ($full) {
                if (-not $path.EndsWith($suffix,[StringComparison]::Ordinal)) { return $null }
            } else {
                $path = $path -replace '/models$', ''
                if ($path -notmatch '/v[0-9]+(?:beta|alpha)?$') { $path += '/v1beta' }
                $path += $suffix
            }
        }
        'ollama' {
            if ($path -notmatch '/api/chat$') {
                if ($full) { return $null }
                if ($path -notmatch '/api$') { $path += '/api' }
                $path += '/chat'
            }
        }
        default { return $null }
    }
    return $base + $path + $uri.Query
}

function New-AiHttpClient {
    # Redirects can leak custom authentication headers to a different destination.
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(150)
    $client.MaxResponseContentBufferSize = 8MB
    return $client
}

function New-AiProviderRequest {
    param($Model,[string]$Protocol,[string]$Effort,[string]$SystemPrompt,[array]$Conversation,
          [string]$Question,[array]$Images,[long]$MaxTokens)
    $id = [string]$Model.id
    $temperature = if ($null -ne $Model.temperature) { [double]$Model.temperature } else { 0.7 }
    $custom = $Effort -ne 'auto'
    $system = @()
    if ($SystemPrompt) { $system += @{role='system'; content=$SystemPrompt} }
    $imagesData = @(foreach ($item in $Images) {
        if ($item -cnotmatch '^data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$') {
            Throw-HttpError '图片数据格式不受支持，请重新添加参考图。'
        }
        @{ mime=$Matches[1]; data=$Matches[2]; url=$item }
    })
    $body = [ordered]@{ model=$id; stream=$false }
    switch ($Protocol) {
        'openai-responses' {
            $parts = @(@{type='input_text'; text=$Question})
            foreach ($img in $imagesData) { $parts += @{type='input_image'; image_url=$img.url} }
            $body.store = $false
            if ($SystemPrompt) { $body.instructions = $SystemPrompt }
            $body.input = @($Conversation) + @(@{role='user'; content=$parts})
            $body.max_output_tokens = $MaxTokens
            if ($custom) { $body.reasoning = @{effort=$Effort} }
            elseif ($id -notmatch '^(o[1-9]|gpt-[5-9])') { $body.temperature = $temperature }
        }
        'anthropic' {
            $parts = @(foreach ($img in $imagesData) {
                @{type='image'; source=@{type='base64'; media_type=$img.mime; data=$img.data}}
            })
            $parts += @{type='text'; text=$Question}
            if ($SystemPrompt) { $body.system = $SystemPrompt }
            $body.messages = @($Conversation) + @(@{role='user';content=$parts})
            $body.max_tokens = $MaxTokens
            if ($Effort -eq 'none') { $body.thinking = @{type='disabled'} }
            elseif ($custom) {
                $body.thinking = @{type='adaptive'}
                $body.output_config = @{effort=$Effort}
            } elseif ($id -match '^claude-(?:3-|(?:haiku|sonnet|opus)-4-[0156](?:-|$))') {
                $body.temperature = [Math]::Min(1.0,$temperature)
            }
        }
        'gemini' {
            $parts = @(@{text=$Question})
            foreach ($img in $imagesData) { $parts += @{inlineData=@{mimeType=$img.mime; data=$img.data}} }
            $contents = @(foreach ($line in $Conversation) {
                $role = if ($line.role -eq 'assistant') { 'model' } else { 'user' }
                @{role=$role;parts=@(@{text=$line.content})}
            })
            $contents += @{role='user';parts=$parts}
            $options = @{maxOutputTokens=$MaxTokens;temperature=$temperature}
            if ($custom) {
                if ($id -match '^(?:models/)?gemini-2\.5(?:-|$)') {
                    $budgets = @{none=0;low=1024;medium=4096;high=8192;xhigh=16384}
                    $options.thinkingConfig = @{thinkingBudget=$budgets[$Effort]}
                } else { $options.thinkingConfig = @{thinkingLevel=$Effort.ToUpperInvariant()} }
            }
            $body = [ordered]@{contents=$contents;generationConfig=$options}
            if ($SystemPrompt) { $body.systemInstruction = @{parts=@(@{text=$SystemPrompt})} }
        }
        'ollama' {
            $user = @{role='user'; content=$Question}
            if ($imagesData.Count) { $user.images = @($imagesData | ForEach-Object { $_.data }) }
            $body.messages = $system + $Conversation + @($user)
            $body.options = @{num_predict=$MaxTokens;temperature=$temperature}
            if ($Effort -eq 'none') { $body.think = $false }
            elseif ($Effort -eq 'enabled') { $body.think = $true }
            elseif ($custom) { $body.think = $Effort }
        }
        default {
            $user = @{role='user';content=$Question}
            if ($imagesData.Count) {
                $user.content = @(@{type='text';text=$Question})
                foreach ($img in $imagesData) { $user.content += @{type='image_url';image_url=@{url=$img.url}} }
            }
            $body.messages = $system + $Conversation + @($user)
            if ($Protocol -eq 'deepseek') {
                $body.max_tokens = $MaxTokens
                if ($Effort -eq 'none') { $body.thinking = @{type='disabled'} }
                elseif ($custom) { $body.thinking = @{type='enabled'}; $body.reasoning_effort = $Effort }
                if (-not $custom -or $Effort -eq 'none') { $body.temperature = $temperature }
            } elseif ($custom -or $id -match '^(o[1-9]|gpt-[5-9])') {
                $body.max_completion_tokens = $MaxTokens
                if ($custom) { $body.reasoning_effort = $Effort }
            } else {
                $body.temperature = $temperature
                $body.max_tokens = $MaxTokens
            }
        }
    }
    return $body
}

function Add-AiProviderHeaders {
    param($Message,[string]$Protocol,[string]$Key)
    if ($Protocol -eq 'anthropic') {
        [void]$Message.Headers.TryAddWithoutValidation('anthropic-version','2023-06-01')
    }
    if (-not (Test-AiKeyConfigured $Key)) { return }
    if ($Key -match '[\x00-\x1f\x7f]') { Throw-HttpError '请检查 API 密钥格式。' }
    switch ($Protocol) {
        'anthropic' { [void]$Message.Headers.TryAddWithoutValidation('x-api-key',$Key) }
        'gemini' { [void]$Message.Headers.TryAddWithoutValidation('x-goog-api-key',$Key) }
        default { [void]$Message.Headers.TryAddWithoutValidation('Authorization',('Bearer '+$Key)) }
    }
}

# Some providers expose only a combined token total. Do not infer an effort
# score from latency, message length, or a total that includes ordinary text.
function Get-AiReasoningTokens {
    param([string]$Protocol,$Reply)
    $value = switch ($Protocol) {
        'openai-responses' { $Reply.usage.output_tokens_details.reasoning_tokens }
        'gemini' { $Reply.usageMetadata.thoughtsTokenCount }
        'openai-chat' { $Reply.usage.completion_tokens_details.reasoning_tokens }
        'deepseek' { $Reply.usage.completion_tokens_details.reasoning_tokens }
    }
    if (($value -is [int] -or $value -is [long]) -and $value -ge 0 -and $value -le 9007199254740991L) { return $value }
}

# Only final assistant text can become a prompt or an action. Ignore thoughts,
# reasoning summaries, signatures, tool calls and any other response blocks.
function Get-AiProviderText {
    param([string]$Protocol,$Reply)
    $truncated = $false
    $parts = @(switch ($Protocol) {
        'openai-responses' {
            $truncated = $Reply.status -eq 'incomplete'
            if ($Reply.status -in @('failed','cancelled')) { Throw-HttpError '模型未完成回复，请检查服务和模型的可用性。' 502 }
            foreach ($line in $Reply.output) {
                if ($line.type -ne 'message' -or ($line.role -and $line.role -ne 'assistant')) { continue }
                foreach ($block in $line.content) { if ($block.type -eq 'output_text') { $block.text } }
            }
            if (-not $Reply.output -and $Reply.output_text -is [string]) { $Reply.output_text }
        }
        'anthropic' {
            $truncated = $Reply.stop_reason -eq 'max_tokens'
            foreach ($block in $Reply.content) { if ($block.type -eq 'text') { $block.text } }
        }
        'gemini' {
            $candidate = @($Reply.candidates)[0]
            $truncated = $candidate.finishReason -eq 'MAX_TOKENS'
            foreach ($block in $candidate.content.parts) { if (-not $block.thought -and $block.text -is [string]) { $block.text } }
        }
        'ollama' {
            $truncated = $Reply.done_reason -eq 'length'
            $Reply.message.content
        }
        default {
            $choice = @($Reply.choices)[0]
            $truncated = $choice.finish_reason -eq 'length'
            if ($choice.message.content -is [string]) { $choice.message.content }
            else { foreach ($block in $choice.message.content) { if ($block.type -eq 'text') { $block.text } } }
        }
    })
    if ($truncated) { Throw-HttpError '模型回复被截断，请增加最大输出 Token 数或降低思考强度后重试。' 502 }
    $content = (($parts | Where-Object { $_ -is [string] }) -join '').Trim()
    if (-not $content) { Throw-HttpError '模型没有返回可用的正文，请检查接口协议、模型与输出长度。' 502 }
    return $content
}
