# 每个工作站任务有唯一的 ComfyUI client_id。只订阅本工作站正在运行的任务，
# 浏览器无需直连 GPU 机器，刷新页面后也能通过 /queue 找回订阅。
$script:TaskWatches = @{}
$script:TaskQueues = @{}

function Get-TaskIndex {
    param([string]$ComfyUrl)
    $now = [DateTime]::UtcNow
    $cached = $script:TaskQueues[$ComfyUrl]
    if ($cached -and ($now - $cached.At).TotalMilliseconds -lt 750) { return $cached }
    $remote = Invoke-Comfy 'GET' "$ComfyUrl/queue"
    if (!$remote.Success) { throw "ComfyUI 队列不可用（HTTP $($remote.StatusCode)）。" }
    $q = [Text.Encoding]::UTF8.GetString($remote.Bytes) | ConvertFrom-Json
    $index = @{At=$now; Jobs=@{}; Running=0; Pending=0}
    foreach ($group in 'running','pending') {
        foreach ($row in $q."queue_$group") {
            if ($row.Count -lt 2) { continue }
            $index[$group]++
            $entry = @{State='queued'; Position=$index[$group]}
            if ($group -eq 'running') {
                $entry.State = 'running'
                $entry.Position = 0
                $entry.Classes = @{}
                if ($row.Count -gt 3) { $entry.Client = [string]$row[3].client_id }
                if ($row.Count -gt 2) {
                    foreach ($node in $row[2].PSObject.Properties) {
                        $entry.Classes[$node.Name] = [string]$node.Value.class_type
                    }
                }
            }
            $index.Jobs[[string]$row[1]] = $entry
        }
    }
    # 不缓存工作流正文、提示词、文件名或图片。
    if ($script:TaskQueues.Count -ge 16) { $script:TaskQueues.Clear() }
    $script:TaskQueues[$ComfyUrl] = $index
    return $index
}

# 在独立 runspace 中处理 WebSocket 帧。只保留最后一个节点快照，丢弃二进制预览。
$script:TaskReceiver = {
    param($shared, $url, $jobId)
    $ErrorActionPreference = 'Stop'
    $buffer = New-Object byte[] 16384
    $segment = [ArraySegment[byte]]::new($buffer)
    $cancel = $shared.Cancel.Token
    while (!$cancel.IsCancellationRequested -and [DateTime]::UtcNow -lt $shared.Expires) {
        $ws = [Net.WebSockets.ClientWebSocket]::new()
        $stream = [IO.MemoryStream]::new()
        $connect = [Threading.CancellationTokenSource]::CreateLinkedTokenSource($cancel, [Threading.CancellationToken]::None)
        try {
            $connect.CancelAfter(4000)
            $ws.Options.Proxy = $null
            [void]$ws.ConnectAsync([uri]$url, $connect.Token).GetAwaiter().GetResult()
            $shared.Connected = $true
            $shared.Frame = $null
            while (!$cancel.IsCancellationRequested -and [DateTime]::UtcNow -lt $shared.Expires) {
                $stream.SetLength(0)
                $skip = $false
                do {
                    $read = $ws.ReceiveAsync($segment, $cancel)
                    while (!$read.Wait(400)) {
                        if ([DateTime]::UtcNow -ge $shared.Expires) { return }
                    }
                    $fragment = $read.GetAwaiter().GetResult()
                    if ($fragment.MessageType -eq 'Close') { throw 'ComfyUI disconnected' }
                    if ($fragment.MessageType -ne 'Text' -or $stream.Length + $fragment.Count -gt 1048576) { $skip = $true }
                    if (!$skip) { $stream.Write($buffer, 0, $fragment.Count) }
                } until ($fragment.EndOfMessage)
                if ($skip) { continue }
                try { $eventData = [Text.Encoding]::UTF8.GetString($stream.ToArray()) | ConvertFrom-Json } catch { continue }
                $d = $eventData.data
                # 接入已在执行的 client_id 时，ComfyUI 首帧只给出节点号。
                if ($d.prompt_id -and $d.prompt_id -cne $jobId) { continue }
                if (!$d.prompt_id -and $eventData.type -ne 'executing') { continue }
                $node = [string]$d.node
                $value = $null
                $max = $null
                switch ($eventData.type) {
                    'progress_state' {
                        $running = @($d.nodes.PSObject.Properties | Where-Object { $_.Value.state -eq 'running' })
                        if ($running.Count) {
                            $item = $running[-1]
                            $node = $item.Name
                            $value = $item.Value.value
                            $max = $item.Value.max
                        }
                    }
                    'progress' { $value = $d.value; $max = $d.max }
                    'executing' { }
                    'execution_start' { $shared.StartedAt = $d.timestamp }
                    { $_ -in 'execution_success','execution_error','execution_interrupted' } {
                        $shared.Done = $true
                        return
                    }
                    default { $node = '' }
                }
                if ($node) {
                    $shared.Frame = @{Node=$node; Value=$value; Max=$max}
                }
            }
        } catch {
            # 断流期间由主线程提供 /queue 状态，短暂退避后重新订阅同一个 client_id。
        } finally {
            $shared.Connected = $false
            $ws.Dispose()
            $stream.Dispose()
            $connect.Dispose()
        }
        [void]$cancel.WaitHandle.WaitOne(2000)
    }
}

function Close-TaskWatch {
    param([string]$Key)
    $watch = $script:TaskWatches[$Key]
    if (!$watch) { return }
    $script:TaskWatches.Remove($Key)
    $watch.Shared.Cancel.Cancel()
    try { [void]$watch.Worker.EndInvoke($watch.Handle) } catch {}
    $watch.Worker.Dispose()
    $watch.Shared.Cancel.Dispose()
}

function Get-TaskProgress {
    param([string]$ComfyUrl, [string]$PromptId)
    if ($PromptId -and $PromptId -notmatch '^[a-zA-Z0-9_-]{1,128}$') { throw '任务编号不合法。' }
    $index = Get-TaskIndex $ComfyUrl
    foreach ($key in @($script:TaskWatches.Keys)) {
        $watch = $script:TaskWatches[$key]
        if ($watch.Handle.IsCompleted -or ($watch.Url -eq $ComfyUrl -and $index.Jobs[$watch.Id].State -ne 'running')) {
            Close-TaskWatch $key
        }
    }
    $result = [ordered]@{promptId=$PromptId; status='unknown'; source='queue'; running=$index.Running; pending=$index.Pending}
    if (!$PromptId) { return $result }
    $entry = $index.Jobs[$PromptId]
    if (!$entry) { return $result }
    $result.status = $entry.State
    $result.position = $entry.Position
    if ($entry.State -ne 'running' -or $entry.Client -cnotmatch '^h3ws-[0-9a-f]{32}$') { return $result }
    $key = "$ComfyUrl|$PromptId"
    if (!$script:TaskWatches[$key]) {
        if ($script:TaskWatches.Count -ge 8) { return $result }
        $wsBase = $ComfyUrl -replace '^http', 'ws'
        $endpoint = "$wsBase/ws?clientId=$($entry.Client)"
        $shared = [hashtable]::Synchronized(@{
            Cancel=[Threading.CancellationTokenSource]::new()
            Expires=[DateTime]::UtcNow.AddSeconds(30); Connected=$false; Frame=$null
        })
        $worker = [powershell]::Create()
        try {
            [void]$worker.AddScript($script:TaskReceiver.ToString()).AddArgument($shared).AddArgument($endpoint).AddArgument($PromptId)
            $handle = $worker.BeginInvoke()
            $script:TaskWatches[$key] = @{Url=$ComfyUrl; Id=$PromptId; Worker=$worker; Handle=$handle; Shared=$shared}
        } catch {
            $worker.Dispose()
            $shared.Cancel.Dispose()
            return $result
        }
    }
    $shared = $script:TaskWatches[$key].Shared
    $shared.Expires = [DateTime]::UtcNow.AddSeconds(30)
    if ($shared.StartedAt) { $result.startedAt = $shared.StartedAt }
    if ($shared.Connected) {
        $result.source = 'websocket'
        $frame = $shared.Frame
        if ($frame -and $entry.Classes.ContainsKey($frame.Node)) {
            $result.node = $frame.Node
            $result.nodeType = $entry.Classes[$frame.Node]
            if ($null -ne $frame.Value -and $frame.Max -gt 0) {
                $result.value = $frame.Value
                $result.max = $frame.Max
            }
        }
    }
    return $result
}
