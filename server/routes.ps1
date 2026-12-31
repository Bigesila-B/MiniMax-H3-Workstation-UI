function Invoke-WorkstationRequest {
    param($ctx)
    $script:LoraResponseDetached = $false
    $perfDetached = $false
    $assistantDetached = $false
    $dependencyDetached = $false
    try {
        if ($script:AssistantWorkers.Count) { Clear-AssistantWorkers }
        if ($script:DependencyScans.Count -or $script:DependencyWorker) { Clear-DependencyWorkers }
        $path = $ctx.Request.Url.AbsolutePath
        $method = $ctx.Request.HttpMethod.ToUpperInvariant()

        if (Invoke-AiSettingsRoute $ctx $path $method) { }
        elseif ($path -eq '/api/dependencies' -and $method -eq 'GET') {
            $ctx.Response.Headers['Cache-Control'] = 'no-store'
            Start-DependencyScanRequest $ctx
            $dependencyDetached = $true
        }
        elseif (Invoke-DependencyRoute $ctx $path $method) { }
        elseif (Invoke-LoraLibraryRoute $ctx $path $method) { }
        elseif ($path -eq '/api/ai-config' -and $method -eq 'GET') {
            $ctx.Response.Headers['Cache-Control'] = 'no-store'
            $config = Get-AiPromptConfig
            $models = @(@($config.'模型') | Where-Object { $null -ne $_ } | ForEach-Object { [pscustomobject]@{ id = [string]$_.id; supportsImages = [bool]$_.supports_images } })
            $templates = @(@($config.'提示词模板') | Where-Object { $null -ne $_ } | ForEach-Object {
                $templateName = if ($_.name) { [string]$_.name } else { [string]$_.id }
                [pscustomobject]@{ id = [string]$_.id; name = $templateName }
            })
            Send-Json $ctx @{ models = $models; templates = $templates; defaultModel = [string]$config.'默认模型'; defaultTemplate = [string]$config.'默认模板'; assistant = Get-AssistantIdentity $config }
        }
        elseif ($path -eq '/api/assistant/cancel') {
            Stop-AssistantRequest $ctx
        }
        elseif ($path -in @('/api/assistant/chat','/api/assistant/director-plan')) {
            Start-AssistantRequest $ctx
            $assistantDetached = $true
        }
        elseif ($path -eq '/api/director/plan' -and $method -eq 'POST') {
            $ctx.Response.Headers['Cache-Control'] = 'no-store'
            Assert-SameOrigin $ctx.Request
            $bodyObject = Read-RequestJson $ctx.Request 256KB '分镜请求过大，请精简文字。'
            Send-Json $ctx (Invoke-HybridPlan $bodyObject)
        }
        elseif ($path -eq '/api/ai-prompt' -and $method -eq 'POST') {
            $ctx.Response.Headers['Cache-Control'] = 'no-store'
            Assert-SameOrigin $ctx.Request
            $bodyObject = Read-RequestJson $ctx.Request 50000000 'AI 提示词请求过大，请减少或压缩图片。' 'AI 提示词请求不是有效的 JSON。'
            $prompt = Invoke-AiPrompt $bodyObject
            Send-Json $ctx @{ prompt = $prompt }
        }
        elseif ($path -eq '/api/health' -and $method -eq 'GET') {
            $comfy = Get-ComfyUrl $ctx.Request
            $remote = Invoke-Comfy 'GET' "$comfy/system_stats"
            if (-not $remote.Success) { throw "ComfyUI 返回 HTTP $($remote.StatusCode)" }
            $stats = [Text.Encoding]::UTF8.GetString($remote.Bytes) | ConvertFrom-Json
            $deviceName = $stats.devices[0].name
            Send-Json $ctx @{ ok = $true; device = if ($deviceName) { $deviceName } else { 'ComfyUI 已连接' } }
        }
        elseif ($path -eq '/api/free' -and $method -eq 'POST') {
            # 只允许 POST：清理显存是状态变更操作。若同时允许 GET，任何网页只要放一个
            # <img src="http://127.0.0.1:8000/api/free"> 就能跨站把 ComfyUI 的模型卸载掉。
            Assert-SameOrigin $ctx.Request
            # soft=1：「自动清理显存」在任务结束后由网页调用。队列非空（还有任务在跑或排队）时
            # 静默跳过，等最后一个任务结束再清；不会打断任何生成。
            # 不带 soft：用户手动点「立即清理显存」。队列非空时直接拒绝并提示原因，避免手滑打断生成。
            $comfy = Get-ComfyUrl $ctx.Request
            $soft = ([string]$ctx.Request.QueryString['soft'] -eq '1')
            $queueState = Get-ComfyQueueState $comfy
            if (-not $queueState.Idle) {
                $busy = "执行中 $($queueState.Running) 个 / 排队中 $($queueState.Pending) 个"
                if ($soft) {
                    Send-Json $ctx @{ ok = $true; skipped = $true; message = "队列仍有任务（$busy），本次跳过清理。" }
                } else {
                    throw "ComfyUI 队列尚未空闲（$busy），此时清理会中断生成，请等任务完成后再试。"
                }
            } else {
                Clear-ComfyVram $comfy
                Write-Host "  [显存] ComfyUI 队列空闲，已卸载模型并释放显存。" -ForegroundColor DarkCyan
                Send-Json $ctx @{ ok = $true; message = '显存已清理：模型已从显存卸载。' }
            }
        }
        elseif ($path -eq '/api/cancel' -and $method -eq 'POST') {
            # 停止任务：把用户指定的一项已提交任务从 ComfyUI 侧真正停掉（排队中的移除、
            # 正在执行的立即中断）。与 /api/free 同一套闸门 —— 只允许 POST + 同源校验：
            # 若同时接受 GET，任何网页只要放一个 <img src="http://127.0.0.1:8000/api/cancel?promptId=…">
            # 就能跨站把用户正在跑的生成打断。
            Assert-SameOrigin $ctx.Request
            $bodyObject = Read-RequestJson $ctx.Request 64KB '停止任务请求过大。'
            $promptId = [string]$bodyObject.promptId
            # prompt_id 由 ComfyUI 生成为 UUID，只可能是字母数字与连字符。这条校验是硬护栏：
            # 它既挡住空值与超长垃圾，又保证下面拼进上游 URL / 请求体的是纯安全字符。
            if ($promptId -notmatch '^[0-9a-zA-Z_-]{1,64}$') { throw '任务编号不合法，无法停止。' }
            $comfy = Get-ComfyUrl $ctx.Request $bodyObject
            $job = $script:TeSpeedJobs["$comfy|$promptId"]
            # 若点击停止恰好与降级重试交错，停止同一任务的新编号。
            if ($job.Result) { $promptId = [string]$job.Result.prompt_id }
            else { $script:TeSpeedJobs.Remove("$comfy|$promptId") }
            $result = Stop-ComfyPrompt $comfy $promptId
            # stopped=false 不当作错误（任务可能刚好跑完），由网页决定后续如何显示；
            # 这里永远回 200 结构化结果，避免用户点一下停止却弹一个红叉。
            Send-Json $ctx @{ ok = $true; stopped = $result.Stopped; action = $result.Action; message = $result.Message }
        }
        elseif ($path -eq '/api/check-update' -and $method -eq 'GET') {
            $fresh = ([string]$ctx.Request.QueryString['fresh'] -eq '1')
            $info = Get-UpdateInfo -Fresh $fresh
            Send-Json $ctx $info
        }
        elseif ($path -eq '/api/apply-update' -and $method -eq 'POST') {
            if ($script:DependencyWorker) { Throw-HttpError '请先等待依赖管理任务结束。' 409 }
            # 仅接受 application/json 请求：跨站表单无法携带该 Content-Type，阻止其它网站诱导本机执行更新。
            if ($ctx.Request.ContentType -notmatch 'application/json') { throw '请通过页面内的一键更新按钮执行更新。' }
            Assert-SameOrigin $ctx.Request
            Invoke-ApplyUpdate $ctx
        }
        elseif ($path -eq '/api/object-info' -and $method -eq 'GET') {
            $comfy = Get-ComfyUrl $ctx.Request
            $remote = Invoke-Comfy 'GET' "$comfy/object_info"
            Send-Bytes $ctx $remote.Bytes $remote.ContentType $remote.StatusCode
        }
        elseif ($path -eq '/api/progress' -and $method -eq 'GET') {
            $comfy = Get-ComfyUrl $ctx.Request
            $id = [string]$ctx.Request.QueryString['promptId']
            Send-Json $ctx (Get-TaskProgress $comfy $id)
        }
        elseif ($path -eq '/api/model-list' -and $method -eq 'GET') {
            $comfy = Get-ComfyUrl $ctx.Request
            $modelType = $ctx.Request.QueryString['type']
            if ($modelType -notmatch '^[a-zA-Z0-9_-]+$') { throw '模型类型不合法。' }
            $remote = Invoke-Comfy 'GET' "$comfy/models/$modelType"
            Send-Bytes $ctx $remote.Bytes $remote.ContentType $remote.StatusCode
        }
        elseif ($path -eq '/api/seamless/upload' -and $method -eq 'POST') {
            Assert-SameOrigin $ctx.Request
            $comfy = Get-ComfyUrl $ctx.Request
            $body = Read-RequestBytes $ctx.Request $script:SeedHunterRequestLimit '续接原片单次上传上限是 200 MB。'
            Send-Json $ctx (Receive-SeedHunterVideo $comfy $body $ctx.Request.ContentType)
        }
        elseif ($path -eq '/api/upload' -and $method -eq 'POST') {
            Assert-SameOrigin $ctx.Request
            $comfy = Get-ComfyUrl $ctx.Request
            $body = Read-RequestBytes $ctx.Request 200MB '上传文件过大（单次不超过 200MB）。'
            $remote = Invoke-Comfy 'POST' "$comfy/upload/image" $body $ctx.Request.ContentType
            Send-Bytes $ctx $remote.Bytes $remote.ContentType $remote.StatusCode
        }
        elseif ($path -eq '/api/generate' -and $method -eq 'POST') {
            Assert-SameOrigin $ctx.Request
            $bodyObject = Read-RequestJson $ctx.Request 2MB '生成请求过大。'
            $comfy = Get-ComfyUrl $ctx.Request $bodyObject
            $workflow = Get-PreparedWorkflow $bodyObject.config $comfy
            if ($bodyObject.PSObject.Properties['expectedWorkflowFingerprint']) {
                $expected = [string]$bodyObject.expectedWorkflowFingerprint
                if ($expected -notmatch '^[A-Fa-f0-9]{64}$' -or $expected -ne (Get-WorkflowFingerprint $workflow)) {
                    throw '工作流与预检结果不一致，已取消提交。请重新预检。'
                }
            }
            if ($bodyObject.config.mode -notin @('qwen-t2i','qwen-edit')) {
                [void](Get-H3RenderInfo $workflow $bodyObject.config)
            }
            # 「自动清理显存」在任务边界执行：仅当 ComfyUI 队列完全空闲（没有正在执行、也没有
            # 排队等待的任务）时，才先卸载模型释放显存，再提交本次任务。此时清理永远落在
            # "上一个任务已结束、下一个任务还没开始"的安全间隙；队列里还有任务就自动跳过，
            # 避免像工作流内清理节点那样清掉排队中下一个任务刚加载的模型。
            # 清理属于优化动作，失败只提示、不阻断生成。
            $cleanVram = if ($null -eq $bodyObject.config.cleanVram) { $false } else { [bool]$bodyObject.config.cleanVram }
            if ($cleanVram) {
                try {
                    $queueState = Get-ComfyQueueState $comfy
                    if ($queueState.Idle) { Clear-ComfyVram $comfy }
                } catch {
                    Write-Host "  [提示] 提交前清理显存已跳过：$($_.Exception.Message)" -ForegroundColor DarkYellow
                }
            }
            $result = Submit-Workflow $workflow $comfy
            $result | Add-Member -NotePropertyName warnings -NotePropertyValue @($script:BuildWarnings) -Force
            Send-Json $ctx $result
        }
        elseif ($path -eq '/api/tespeed/reset' -and $method -eq 'POST') {
            Assert-SameOrigin $ctx.Request
            $comfy = Get-ComfyUrl $ctx.Request
            Set-TeSpeedRuntime $comfy 'unknown'
            Send-Json $ctx @{ ok = $true }
        }
        elseif ($path -match '^/api/tespeed/retry/([a-zA-Z0-9_-]{1,64})$' -and $method -eq 'POST') {
            $promptId = $Matches[1]
            Assert-SameOrigin $ctx.Request
            $comfy = Get-ComfyUrl $ctx.Request
            try {
                $result = Retry-WithoutTeSpeed $comfy $promptId
                Send-Json $ctx $result
            } catch { Send-Error $ctx $_.Exception.Message 409 }
        }
        elseif ($path -eq '/api/capabilities' -and $method -eq 'GET') {
            # 供网页判断哪些可选节点存在，从而禁用/提示不可用的开关（如 RTX 放大）。
            # fresh=1 强制重新探测（用户刚装完节点包时用）。
            $comfy = Get-ComfyUrl $ctx.Request
            $force = -not [string]::IsNullOrWhiteSpace([string]$ctx.Request.QueryString['fresh'])
            $capabilities = Get-ComfyCapabilities $comfy -Force:$force
            # TE-Speed 加速模式的候选列表照读节点声明，不写死在前端：上游节点包新增模式时
            # 网页下拉自动跟着变，不用改前端代码。多花一次 /object_info/<节点名>（自带缓存）。
            # 探测失败与「节点没有 mode」（3.5 以前）在这里同样处理：前端都是禁用该下拉并显示原因，
            # 区分它们对网页没有意义；下一次 /api/capabilities 会重新探测。
            $tespeedModes = @(Get-ComfyChoiceOptions $comfy 'TESpeedMiniMaxH3' 'mode')
            # 【为什么要复制一份】Get-ComfyCapabilities 返回的是 $script:CapabilityCache 里的**同一个对象引用**，
            # 直接 Add-Member / 改属性会把「本次请求的探测结果」写进缓存本体：下一次读缓存时，
            # 里面已经带着上一次算出来的 TEspeedModes，缓存对象的含义变得含混（谁写的、什么时候写的都说不清）。
            # 复制成一个新的有序字典再挂字段，缓存保持纯净。
            $payload = [ordered]@{}
            foreach ($property in $capabilities.PSObject.Properties) {
                $payload[$property.Name] = $property.Value
            }
            $payload['TEspeedModes'] = @($tespeedModes)
            $payload['SeedHunterSchedulers'] = @(Get-ComfyChoiceOptions $comfy 'BasicScheduler' 'scheduler')
            $payload['SeedHunterSla'] = $script:CapabilityCache[$comfy].Nodes.Contains('BlockSparseAttention')
            Send-Json $ctx $payload
        }
        elseif ($path -eq '/api/self-check' -and $method -eq 'GET') {
            # 只读环境自检：告诉用户哪个模式还能用、缺什么、要装哪个包。
            # 这里**刻意不抛 5xx** —— ComfyUI 没启动是很常见的状态，必须回一个结构化结果，
            # 让网页能把「连不上 ComfyUI」和「缺节点」分开显示（都报红的话用户会以为装崩了）。
            # fresh=1 强制重新探测，供用户刚装完节点包时点「重新检测」。
            $comfy = $null
            try {
                $comfy = Get-ComfyUrl $ctx.Request
                $force = -not [string]::IsNullOrWhiteSpace([string]$ctx.Request.QueryString['fresh'])
                $capabilities = Get-ComfyCapabilities $comfy -Force:$force
                $report = Get-SelfCheckReport $capabilities
                $report | Add-Member -NotePropertyName comfyUrl -NotePropertyValue $comfy -Force
                # 顺带探测 ComfyUI-Manager：装了它前端才能把「复制安装命令」升级成「一键安装」。
                $report | Add-Member -NotePropertyName manager -NotePropertyValue (Get-ComfyManagerInfo $comfy) -Force
                Send-Json $ctx $report
            } catch {
                Send-Json $ctx ([pscustomobject]@{
                    connected = $false
                    comfyUrl  = [string]$comfy
                    error     = $_.Exception.Message
                })
            }
        }
        elseif ($path -eq '/api/system-stats/stream' -and $method -eq 'GET') {
            $perfDetached = Open-PerfStream $ctx
            if (-not $perfDetached) { Send-Error $ctx '暂时无法订阅，改用快照查询。' 503 }
        }
        elseif ($path -eq '/api/system-stats' -and $method -eq 'GET') {
            $ctx.Response.Headers['Cache-Control'] = 'no-store'
            # 只读性能快照：本机 CPU / 内存 / 显卡占用与显卡温度，供网页「性能监控」面板轮询。
            # 刻意不抛 5xx（与环境自检同策略）：个别字段读不到就在 errors 里说明，其余照常返回。
            # 数据来自后台常驻采集线程，这里只是读内存快照，因此可以撑住秒级刷新；
            # 快照缺失或过期时函数内部会退回按需采集，接口永远有数据。
            Send-Json $ctx (Get-SystemPerformanceSnapshot)
        }
        elseif ($path -in @('/api/debug-workflow','/api/preflight') -and $method -eq 'POST') {
            Assert-SameOrigin $ctx.Request
            $bodyObject = Read-RequestJson $ctx.Request 2MB '预检请求过大。'
            $comfy = Get-ComfyUrl $ctx.Request $bodyObject
            $preflight = $path -eq '/api/preflight'
            $workflow = Get-PreparedWorkflow $bodyObject.config $comfy -DebugOnly:(-not $preflight)
            $summary = Get-WorkflowSummary $workflow $bodyObject.config $comfy $preflight
            if ($preflight -and $bodyObject.inspectInterrupted) {
                $summary.director.checkpoints = Find-HybridCheckpoints $workflow $comfy $bodyObject.inspectInterrupted $summary
            }
            Send-Json $ctx $summary
        }
        elseif ($path -match '^/api/history/([^/]+)$' -and $method -eq 'GET') {
            $comfy = Get-ComfyUrl $ctx.Request
            $promptId = [Uri]::EscapeDataString($Matches[1])
            $remote = Invoke-Comfy 'GET' "$comfy/history/$promptId"
            $taskKey = "$comfy|$promptId"
            if ($remote.Success -and ($script:TaskWatches.ContainsKey($taskKey) -or $script:TeSpeedJobs.Contains($taskKey))) {
                $historyData = [Text.Encoding]::UTF8.GetString($remote.Bytes) | ConvertFrom-Json
                $taskStatus = $historyData.$promptId.status
                if ($taskStatus.completed -or $taskStatus.status_str -in @('error','success','interrupted')) {
                    Close-TaskWatch $taskKey
                    $script:TaskQueues.Remove($comfy)
                }
                if ($script:TeSpeedJobs.Contains($taskKey) -and (Update-TeSpeedHistory $comfy $promptId $historyData.$promptId)) {
                    $historyData | Add-Member -NotePropertyName workstationTeSpeedRetry -NotePropertyValue $true -Force
                    Send-Json $ctx $historyData
                    return
                }
            }
            Send-Bytes $ctx $remote.Bytes $remote.ContentType $remote.StatusCode
        }
        elseif ($path -eq '/api/view' -and $method -eq 'GET') {
            $comfy = Get-ComfyUrl $ctx.Request
            $filename = [Uri]::EscapeDataString([string]$ctx.Request.QueryString['filename'])
            $subfolder = [Uri]::EscapeDataString([string]$ctx.Request.QueryString['subfolder'])
            $fileType = [Uri]::EscapeDataString([string]$ctx.Request.QueryString['type'])
            # 把浏览器的 Range 头透传给 ComfyUI，并回传 206 / Content-Range / Accept-Ranges：
            # 网页里的 <video> 拖动进度条依赖分段下载，不透传会导致每次都要整段读取且无法 seek。
            $forwardHeaders = @{}
            $rangeHeader = [string]$ctx.Request.Headers['Range']
            if (-not [string]::IsNullOrWhiteSpace($rangeHeader)) { $forwardHeaders['Range'] = $rangeHeader }
            $remote = Invoke-Comfy 'GET' "$comfy/view?filename=$filename&subfolder=$subfolder&type=$fileType" $null $null $forwardHeaders
            foreach ($headerName in @('Content-Range', 'Accept-Ranges', 'Content-Disposition')) {
                if ($remote.Headers -and $remote.Headers.ContainsKey($headerName)) {
                    try { $ctx.Response.Headers[$headerName] = $remote.Headers[$headerName] } catch {}
                }
            }
            Send-Bytes $ctx $remote.Bytes $remote.ContentType $remote.StatusCode
        }
        elseif ($path.StartsWith('/api/')) {
            Send-Error $ctx '未找到 API。' 404
        }
        else { Send-StaticFile $ctx $path }
    } catch {
        $status = if ($_.Exception.Data.Contains('HttpStatus')) { [int]$_.Exception.Data['HttpStatus'] } else { 500 }
        try { Send-Error $ctx $_.Exception.Message $status } catch {}
    } finally {
        # 助手对话、依赖检测、流式监控和 LoRA 下载把响应交给后台线程。
        if (!$script:LoraResponseDetached -and !$perfDetached -and !$assistantDetached -and !$dependencyDetached) { try { $ctx.Response.Close() } catch {} }
    }
}
