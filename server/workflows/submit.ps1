function Get-WorkflowFingerprint {
    # 对最终 API 图做摘要。预检之后若插件、模板或降级路径改变，应重新预检。
    param($Workflow)
    $content = ConvertTo-Json -InputObject $Workflow -Depth 100 -Compress
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($content))).Replace('-', '')
    } finally { $sha.Dispose() }
}

function Submit-Workflow {
    param($Workflow, [string]$ComfyUrl)
    if ($script:DependencyWorker.signal.exclusive -and $script:DependencyWorker.url -eq $ComfyUrl) {
        Throw-HttpError '正在安装节点或重启 ComfyUI，请等待依赖复检结束再提交。' 409
    }
    Assert-WorkflowLinks $Workflow
    $payload = @{ prompt = $Workflow; client_id = 'h3ws-' + [guid]::NewGuid().ToString('N') } | ConvertTo-Json -Depth 100 -Compress
    $remote = Invoke-Comfy 'POST' "$ComfyUrl/prompt" ([Text.Encoding]::UTF8.GetBytes($payload)) 'application/json; charset=utf-8'
    $detail = [Text.Encoding]::UTF8.GetString($remote.Bytes)
    if (-not $remote.Success) { throw "ComfyUI 拒绝工作流（HTTP $($remote.StatusCode)）：$detail" }
    $result = $detail | ConvertFrom-Json
    if (-not $result.prompt_id) { throw 'ComfyUI 未返回任务编号，请检查队列。' }

    # 只允许重试本站提交过且携带 TE-Speed 的原图，不从浏览器或历史记录反序列化待执行的图。
    # 历史里的 loras 可能已被 ComfyUI 解包成数组，重用还会丢失 __value__。
    $speed = $Workflow.PSObject.Properties | Where-Object { $_.Value.class_type -eq 'TESpeedMiniMaxH3' } | Select-Object -First 1
    if (Get-Variable TaskQueues -Scope Script -ErrorAction SilentlyContinue) { $script:TaskQueues.Remove($ComfyUrl) }
    $result | Add-Member -NotePropertyName teEnabled -NotePropertyValue ([bool]$speed) -Force
    if ($speed) {
        foreach ($key in @($script:TeSpeedJobs.Keys)) {
            if (((Get-Date) - $script:TeSpeedJobs[$key].At).TotalHours -gt 12) { $script:TeSpeedJobs.Remove($key) }
        }
        while ($script:TeSpeedJobs.Count -ge 64) { $script:TeSpeedJobs.RemoveAt(0) }
        $script:TeSpeedJobs["$ComfyUrl|$($result.prompt_id)"] = @{
            At = Get-Date; Workflow = $Workflow; SpeedId = $speed.Name; Confirmed = $false
        }
    }
    return $result
}
