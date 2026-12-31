# ---------------------------------------------------------------------------
# 性能监控快照（后台常驻采集）
#
# 供性能面板实时订阅和按需查询，报告本机 CPU / 内存 /
# 显卡占用与显卡温度。三条设计约束：
#   1. **零第三方依赖**：只用 Windows 自带的性能计数器（PDH）与显卡驱动自带的
#      nvidia-smi.exe。CPU 温度/功耗 Windows 没有系统级直读口（需 LibreHardwareMonitor
#      等外部软件），不属于本面板范围。
#   2. **只读诊断，绝不阻断生成**：采集失败的字段置 null 并把原因收进 errors，
#      接口永远回 200 结构化结果（与环境自检同策略）；网页轮询失败也只是
#      停止刷新，不影响任何生成流程。
#   3. **不能拖慢主循环**：HTTP 主循环是单线程的，把采集放进去就会卡住 /api/progress
#      等所有请求。所以采集整体搬到**后台 runspace**，接口只读内存快照。
#
# 【采集成本实测（2026-10-12，本机 i9-13900KF + RTX 4090），选型依据全在这】
#   PerformanceCounter('Processor','% Processor Time','_Total')    0.68 ms/次
#   Win32_PerfFormattedData_PerfOS_Processor                        304 ms/次  ← 弃用
#   PerformanceCounter('Memory','Available Bytes')                  0.25 ms/次
#   nvidia-smi 一次性调用                                            293 ms/次
#   nvidia-smi -lms 500 常驻流（阻塞读下一行）                         0 ms/次
#   结论：CPU/内存改用**常驻 PDH 计数器**、GPU 改用**常驻 nvidia-smi -lms 流**，
#   一轮采集的实际开销约 1 毫秒。若沿用「每轮现场跑 WMI + 每轮新起一个 nvidia-smi」，
#   一轮就是 600 毫秒，常驻采集会持续吃掉可观资源，也就没法做秒级刷新。
#   —— 这两处是「能实时」的关键，改动前请先复测本表。
# ---------------------------------------------------------------------------
# 后台采集线程与 HTTP 线程之间只通过这一个**同步哈希表**交换数据：
#   latest —— 采集线程每次采完把 { json = 快照JSON; at = 写入时刻 } 整体换掉，HTTP 线程只读；
#   smiPid —— 采集线程拉起的常驻 nvidia-smi 进程号，服务退出时用于精确回收该子进程。
# 快照用 JSON 字符串而不是对象，是为了彻底避开跨 runspace 的对象类型问题。
$script:PerfShared = [hashtable]::Synchronized(@{
    latest = $null
    smiPid = 0
    streams = [System.Collections.Concurrent.ConcurrentDictionary[string,object]]::new()
})
$script:PerfCollector = $null          # [powershell] 实例（采集线程宿主）
$script:PerfCollectorAsync = $null     # BeginInvoke 返回的句柄
# 快照超过这个年龄就认定采集线程没在工作，接口改走按需采集兜底。
$script:PerfStaleSeconds = 10
# nvidia-smi 的查询参数只在这里写一份，一次性调用与常驻流共用，避免两处走样。
$script:PerfSmiArgs = '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits'

# nvidia-smi 路径探测缓存：$false 表示"本机没有"，避免每次轮询都去摸文件系统。
# 找不到的结果只缓存 5 分钟 —— 用户装好驱动后无需重启服务就能看到显卡数据。
$script:NvidiaSmiPath = $null
$script:NvidiaSmiProbedAt = [DateTime]::MinValue

function Find-NvidiaSmi {
    param([TimeSpan]$NegativeTtl)
    if ($null -ne $script:NvidiaSmiPath) { return $script:NvidiaSmiPath }
    if ((Get-Date) - $script:NvidiaSmiProbedAt -lt $NegativeTtl) { return $false }
    $script:NvidiaSmiProbedAt = Get-Date
    # 新版驱动把 nvidia-smi 装进 System32；旧版在 Program Files\NVIDIA Corporation\NVSMI。
    $candidates = @(
        (Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'),
        (Join-Path ${env:ProgramFiles} 'NVIDIA Corporation\NVSMI\nvidia-smi.exe')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate -PathType Leaf) {
            $script:NvidiaSmiPath = $candidate
            return $candidate
        }
    }
    $script:NvidiaSmiPath = $false
    return $false
}

function Invoke-NvidiaSmi {
    # 带超时看门狗地调用 nvidia-smi。ReadToEndAsync 必须在 WaitForExit 之前发起，
    # 否则输出缓冲区写满时子进程会被管道背压卡死，WaitForExit 永远等不到退出。
    param([string]$ExePath, [int]$TimeoutMs = 3000)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    # 固定参数、无任何用户输入，不存在注入面。
    # 参数文本与后台采集线程共用 $script:PerfSmiArgs（在下面作为实参传进采集脚本），
    # 两处一旦走样，就会出现"接口显示的列和采集线程解析的列不一致"这种极难排查的问题。
    $psi.Arguments = $script:PerfSmiArgs
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::Start($psi)
    try {
        $readTask = $process.StandardOutput.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutMs)) {
            try { $process.Kill() } catch {}
            throw 'nvidia-smi 响应超时（显卡驱动可能正忙）。'
        }
        return $readTask.Result
    } finally {
        $process.Dispose()
    }
}

function Get-GpuSnapshot {
    # 返回 @{ gpus = [...]; error = $null | '...' }，普通 PowerShell 对象数组，调用方负责拼快照。
    $gpus = @()
    $smiPath = Find-NvidiaSmi -NegativeTtl ([TimeSpan]::FromMinutes(5))
    if ($smiPath) {
        try {
            $text = Invoke-NvidiaSmi -ExePath $smiPath
            foreach ($line in ($text -split "`r?`n" | Where-Object { $_.Trim() })) {
                $cols = $line.Split(',') | ForEach-Object { $_.Trim() }
                # CSV 列：index, name, util%, memUsed(MB), memTotal(MB), temp(C), power(W)
                if ($cols.Count -lt 7) { continue }
                $parse = { param($v) $n = 0.0; if ($v -match '^[0-9]+(\.[0-9]+)?$' -and [double]::TryParse($v, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { [Math]::Round($n, 1) } else { $null } }
                $gpus += [ordered]@{
                    source              = 'nvidia-smi'
                    name                = [string]$cols[1]
                    utilizationPercent  = & $parse $cols[2]
                    memoryUsedMb        = & $parse $cols[3]
                    memoryTotalMb       = & $parse $cols[4]
                    temperatureC        = & $parse $cols[5]
                    powerW              = & $parse $cols[6]
                }
            }
        } catch {
            return @{ gpus = $gpus; error = "NVIDIA 显卡数据读取失败：$($_.Exception.Message)" }
        }
        if ($gpus.Count) { return @{ gpus = $gpus; error = $null } }
    }
    # 没有 nvidia-smi（非 NVIDIA 显卡 / 未装驱动）时的兜底：只报显卡型号，
    # 不冒充占用数据 —— Win32_VideoController 给不出利用率与温度，宁可留空。
    try {
        foreach ($adapter in (Get-CimInstance -ClassName Win32_VideoController -ErrorAction Stop)) {
            if (-not $adapter.Name) { continue }
            $gpus += [ordered]@{
                source              = 'wmi'
                name                = [string]$adapter.Name
                utilizationPercent  = $null
                memoryUsedMb        = $null
                memoryTotalMb       = $null
                temperatureC        = $null
                powerW              = $null
            }
        }
    } catch {
        return @{ gpus = $gpus; error = "显卡信息读取失败：$($_.Exception.Message)" }
    }
    return @{ gpus = $gpus; error = $null }
}

# ---------------------------------------------------------------------------
# 后台采集线程本体
#
# 【为什么长这样】这段脚本在**独立 runspace** 里跑，拿不到本文件的任何函数与变量
# （Find-NvidiaSmi / Invoke-NvidiaSmi / Get-GpuSnapshot 全都用不了），所以 nvidia-smi
# 的路径与参数由调用方以实参传进来，采集逻辑必须自包含。
# 节奏由常驻 nvidia-smi 的输出行驱动（约 500ms 一行，阻塞读即可），
# 没有 nvidia-smi 时退化为定时 sleep —— 两种情况下**一轮的实际开销都是毫秒级**。
# ---------------------------------------------------------------------------
$script:PerfCollectorBody = {
    param($shared, $smiPath, $smiArgs)

    $ErrorActionPreference = 'Continue'
    $intervalMs = 500

    # ---- 静态信息：只读一次（WMI 查询约 0.3~1 秒，不能放进每轮循环）----
    $cpuName = ''
    $logicalCores = [Environment]::ProcessorCount
    $totalKb = 0.0
    $staticErrors = @()
    try {
        $procs = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop)
        if ($procs.Count -gt 0) {
            $cpuName = [string]$procs[0].Name
            $coreSum = ($procs | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
            if ($coreSum) { $logicalCores = [int]$coreSum }
        }
    } catch {
        $staticErrors += "CPU 信息读取失败：$($_.Exception.Message)"
    }
    try {
        $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
        $totalKb = [double]$os.TotalVisibleMemorySize
    } catch {
        $staticErrors += "内存总量读取失败：$($_.Exception.Message)"
    }

    # ---- 常驻性能计数器：一次创建，之后每轮只读一个值（0.2~0.7 毫秒）----
    $cpuCounter = $null
    $memCounter = $null
    try {
        $cpuCounter = New-Object System.Diagnostics.PerformanceCounter('Processor', '% Processor Time', '_Total')
        # 计数器首值不可信（没有上一帧可比较），先读一次建立基线再丢弃。
        $null = $cpuCounter.NextValue()
    } catch {
        $staticErrors += "CPU 计数器初始化失败：$($_.Exception.Message)"
        $cpuCounter = $null
    }
    try {
        $memCounter = New-Object System.Diagnostics.PerformanceCounter('Memory', 'Available Bytes')
        $null = $memCounter.NextValue()
    } catch {
        $staticErrors += "内存计数器初始化失败：$($_.Exception.Message)"
        $memCounter = $null
    }

    $parseNumber = {
        param($value)
        $n = 0.0
        if ($value -match '^[0-9]+(\.[0-9]+)?$' -and [double]::TryParse($value, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) {
            return [Math]::Round($n, 1)
        }
        return $null
    }

    # ---- 没有 nvidia-smi 时的显卡兜底：只报型号，也只在启动时查一次 ----
    $lastGpus = @()
    if (-not $smiPath) {
        try {
            foreach ($adapter in (Get-CimInstance -ClassName Win32_VideoController -ErrorAction Stop)) {
                if (-not $adapter.Name) { continue }
                $lastGpus += [ordered]@{
                    source             = 'wmi'
                    name               = [string]$adapter.Name
                    utilizationPercent = $null
                    memoryUsedMb       = $null
                    memoryTotalMb      = $null
                    temperatureC       = $null
                    powerW             = $null
                }
            }
        } catch {
            $staticErrors += "显卡信息读取失败：$($_.Exception.Message)"
        }
    }

    $gpuByIndex = @{}
    $smiProcess = $null
    $smiFailures = 0
    $streamBroken = -not $smiPath
    $streamNote = '未检测到 NVIDIA 显卡工具（nvidia-smi），显卡只报型号。'
    if ($smiPath) { $streamNote = '' }

    while ($true) {
        $gpuLine = $null

        if ($streamBroken) {
            Start-Sleep -Milliseconds $intervalMs
        } else {
            if ($null -eq $smiProcess) {
                try {
                    $psi = New-Object System.Diagnostics.ProcessStartInfo
                    $psi.FileName = $smiPath
                    $psi.Arguments = "$smiArgs -lms $intervalMs"
                    $psi.UseShellExecute = $false
                    $psi.CreateNoWindow = $true
                    $psi.RedirectStandardOutput = $true
                    $psi.RedirectStandardError = $true
                    $smiProcess = [System.Diagnostics.Process]::Start($psi)
                    # 把进程号记到共享状态里：nvidia-smi 是**子进程**，不会随本服务退出而消失，
                    # Stop-PerfCollector 需要靠这个"精确的号码"在关服务时把它收掉
                    # （绝不按进程名批量杀 —— 那会误伤用户自己执行的 nvidia-smi 查询）。
                    $shared.smiPid = $smiProcess.Id
                } catch {
                    $smiProcess = $null
                    $streamBroken = $true
                    $streamNote = "nvidia-smi 常驻进程启动失败，已退化为定时采集：$($_.Exception.Message)"
                }
            }
            if ($null -ne $smiProcess) {
                try {
                    $readTask = $smiProcess.StandardOutput.ReadLineAsync()
                    # 3 秒看门狗：显卡驱动忙等时 ReadLine 会一直堵着，不能让采集线程无声停摆。
                    if ($readTask.Wait(3000)) { $gpuLine = $readTask.Result }
                } catch {
                    $gpuLine = $null
                }
                if ([string]::IsNullOrWhiteSpace($gpuLine)) {
                    # 进程退出或读取超时：销毁它，下一轮重新拉起；连续三次就彻底放弃流模式。
                    try { $smiProcess.Kill() } catch {}
                    try { $smiProcess.Dispose() } catch {}
                    $smiProcess = $null
                    $shared.smiPid = 0
                    $smiFailures++
                    if ($smiFailures -ge 3) {
                        $streamBroken = $true
                        $streamNote = 'nvidia-smi 流式读取连续失败，已退化为定时采集。'
                    }
                    Start-Sleep -Milliseconds 200
                }
            }
        }

        # ---- 一轮采样 ----
        $errors = @($staticErrors)

        $cpuPercent = $null
        if ($cpuCounter) {
            try { $cpuPercent = [Math]::Round([double]$cpuCounter.NextValue(), 0) }
            catch { $errors += "CPU 占用读取失败：$($_.Exception.Message)"; $cpuCounter = $null }
        }

        $totalGb = $null
        $usedGb = $null
        $usedPercent = $null
        if ($totalKb -gt 0) {
            $totalGb = [Math]::Round($totalKb / 1MB, 1)
            $availableKb = $null
            if ($memCounter) {
                try { $availableKb = [double]$memCounter.NextValue() / 1KB }
                catch { $errors += "内存占用读取失败：$($_.Exception.Message)"; $memCounter = $null }
            }
            if ($null -ne $availableKb) {
                $usedKb = [Math]::Max(0, $totalKb - $availableKb)
                $usedGb = [Math]::Round($usedKb / 1MB, 1)
                $usedPercent = [Math]::Round($usedKb / $totalKb * 100, 1)
            }
        }

        $sampleTime = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $gpus = $lastGpus
        if ($null -ne $gpuLine) {
            # CSV 列：index, name, util%, memUsed(MB), memTotal(MB), temp(C), power(W)
            $cols = @($gpuLine.Split(',') | ForEach-Object { $_.Trim() })
            if ($cols.Count -ge 7 -and $cols[0] -match '^\d+$') {
                $smiFailures = 0
                $gpuByIndex[[int]$cols[0]] = [ordered]@{
                    index              = [int]$cols[0]
                    sampleTimeMs       = $sampleTime
                    source             = 'nvidia-smi'
                    name               = [string]$cols[1]
                    utilizationPercent = & $parseNumber $cols[2]
                    memoryUsedMb       = & $parseNumber $cols[3]
                    memoryTotalMb      = & $parseNumber $cols[4]
                    temperatureC       = & $parseNumber $cols[5]
                    powerW             = & $parseNumber $cols[6]
                }
            }
        }
        # 多卡按 index 合并同一轮的多行输出。过期读数不反复当作新样本发送。
        if ($smiPath) {
            $gpus = @(foreach ($index in ($gpuByIndex.Keys | Sort-Object)) {
                if ($sampleTime - $gpuByIndex[$index].sampleTimeMs -lt 3500) { $gpuByIndex[$index] }
            })
        }

        $mode = 'timer'
        if (-not $streamBroken) { $mode = 'stream' }

        $snapshot = [ordered]@{
            timestamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
            sampleTimeMs = $sampleTime
            cpu       = [ordered]@{ name = $cpuName; loadPercent = $cpuPercent; logicalCores = $logicalCores }
            memory    = [ordered]@{ totalGb = $totalGb; usedGb = $usedGb; usedPercent = $usedPercent }
            gpus      = @($gpus)
            errors    = @($errors)
            collector = [ordered]@{ mode = $mode; fresh = $true; note = $streamNote }
        }

        # 把「数据 + 时刻 + 状态」作为**一个对象**整体发布：HTTP 线程读到的永远是自洽的一份，
        # 不会出现"新数据配旧时刻"这种半新半旧的中间态（分两次写就会有这个缝）。
        $json = $snapshot | ConvertTo-Json -Depth 6 -Compress
        $shared.latest = @{
            json = $json
            at   = (Get-Date)
        }

        # 每个订阅者最多一笔未完成写入。慢连接跳过新帧，不能堵住采集或生成接口。
        if ($shared.streams.IsEmpty) { continue }
        $frame = [Text.Encoding]::UTF8.GetBytes("data: $json`n`n")
        foreach ($client in $shared.streams.Values) {
            try {
                if ($client.pending) {
                    if (-not $client.pending.IsCompleted) {
                        if ($sampleTime - $client.started -lt 5000) { continue }
                        throw '写入超时'
                    }
                    $null = $client.pending.GetAwaiter().GetResult()
                }
                $client.started = $sampleTime
                $client.pending = $client.response.OutputStream.WriteAsync($frame, 0, $frame.Length)
            } catch {
                $removed = $null
                $null = $shared.streams.TryRemove($client.id, [ref]$removed)
                try { $client.response.Abort() } catch {}
            }
        }
    }
}

function Open-PerfStream {
    param($Context)
    $shared = $script:PerfShared
    $latest = $shared.latest
    if (-not $script:PerfCollectorAsync -or $script:PerfCollectorAsync.IsCompleted -or
        $shared.streams.Count -ge 16 -or
        ($latest -and ((Get-Date) - $latest.at).TotalSeconds -ge $script:PerfStaleSeconds)) {
        return $false
    }
    $response = $Context.Response
    $response.ContentType = 'text/event-stream; charset=utf-8'
    $response.SendChunked = $true
    $response.Headers['Cache-Control'] = 'no-store, no-transform'
    $response.Headers['X-Accel-Buffering'] = 'no'
    $id = [guid]::NewGuid().ToString('N')
    $shared.streams[$id] = @{ id = $id; response = $response; pending = $null }
    return $true
}

function Start-PerfCollector {
    # 启动常驻采集线程。失败不影响服务：Get-SystemPerformanceSnapshot 会退回按需采集。
    if ($script:PerfCollector) { return }
    $smiPath = Find-NvidiaSmi -NegativeTtl ([TimeSpan]::FromMinutes(5))
    if (-not $smiPath) { $smiPath = $null }
    try {
        # 显式建一个**独占 runspace**：不这么做，BeginInvoke 每次调用会自己开临时 runspace，
        # 这个无限循环就会把临时 runspace 永远占住，行为难以预料。
        $runspace = [runspacefactory]::CreateRunspace()
        $runspace.Open()
        $shell = [powershell]::Create()
        $shell.Runspace = $runspace
        $null = $shell.AddScript($script:PerfCollectorBody.ToString())
        $null = $shell.AddArgument($script:PerfShared)
        $null = $shell.AddArgument($smiPath)
        $null = $shell.AddArgument($script:PerfSmiArgs)
        $script:PerfCollector = $shell
        # 无限循环的脚本永远不会"跑完"，BeginInvoke 只是把它丢到后台线程上。
        $script:PerfCollectorAsync = $shell.BeginInvoke()
        Write-Host "  [性能监控] 后台采集线程已启动（CPU/内存走常驻计数器，显卡走 nvidia-smi 常驻流）。" -ForegroundColor DarkCyan
    } catch {
        $script:PerfCollector = $null
        $script:PerfCollectorAsync = $null
        Write-Host "  [提示] 性能监控后台采集线程启动失败，已退化为按需采集：$($_.Exception.Message)" -ForegroundColor DarkYellow
    }
}

function Stop-PerfCollector {
    $shell = $script:PerfCollector
    if ($shell) {
        try { $shell.Stop() } catch {}
        try { if ($shell.Runspace) { $shell.Runspace.Dispose() } } catch {}
        try { $shell.Dispose() } catch {}
    }
    $script:PerfCollector = $null
    $script:PerfCollectorAsync = $null
    foreach ($client in $script:PerfShared.streams.Values) {
        try { $client.response.Abort() } catch {}
    }
    $script:PerfShared.streams.Clear()
    # 收掉采集线程拉起的常驻 nvidia-smi。它跑在别的 runspace 里、我们又没法直接拿到它的
    # 进程对象，所以靠采集线程写下的进程号精确地杀 —— 并且核对进程名，
    # 避免号码被系统回收后被我们误杀成别的进程。
    $smiPid = 0
    try { $smiPid = [int]$script:PerfShared.smiPid } catch {}
    if ($smiPid -gt 0) {
        try {
            $child = Get-Process -Id $smiPid -ErrorAction Stop
            if ($child.ProcessName -eq 'nvidia-smi') { $child.Kill() }
        } catch {}
        $script:PerfShared.smiPid = 0
    }
}

function Get-SystemPerformanceOnDemandJson {
    # 兜底路径：现场采集（约 0.6 秒，而且跑在单线程 HTTP 主循环里）。
    # 只有后台采集线程没产出第一份数据、或快照已明显过期时才会走到这里。
    $now = Get-Date
    $errors = @()
    # ---- CPU（占用）----
    $cpu = [ordered]@{ name = ''; loadPercent = $null; logicalCores = $null }
    try {
        $processors = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop)
        if ($processors.Count) {
            $cpu.name = [string]$processors[0].Name
            # LoadPercentage 每颗 CPU 一个值，多路平台取平均。
            $loads = @($processors | ForEach-Object { if ($null -ne $_.LoadPercentage) { [double]$_.LoadPercentage } })
            if ($loads.Count) { $cpu.loadPercent = [Math]::Round(($loads | Measure-Object -Average).Average, 0) }
            $cpu.logicalCores = ($processors | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
        }
    } catch {
        $errors += "CPU 信息读取失败：$($_.Exception.Message)"
    }
    # ---- 内存 ----
    $memory = [ordered]@{ totalGb = $null; usedGb = $null; usedPercent = $null }
    try {
        $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
        $totalKb = [double]$os.TotalVisibleMemorySize
        $freeKb = [double]$os.FreePhysicalMemory
        if ($totalKb -gt 0) {
            $memory.totalGb = [Math]::Round($totalKb / 1MB, 1)
            $memory.usedGb = [Math]::Round(($totalKb - $freeKb) / 1MB, 1)
            $memory.usedPercent = [Math]::Round(($totalKb - $freeKb) / $totalKb * 100, 1)
        }
    } catch {
        $errors += "内存信息读取失败：$($_.Exception.Message)"
    }
    # ---- 显卡 ----
    $gpuResult = Get-GpuSnapshot
    if ($gpuResult.error) { $errors += $gpuResult.error }

    $snapshot = [ordered]@{
        timestamp = $now.ToString('yyyy-MM-dd HH:mm:ss')
        sampleTimeMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        cpu       = $cpu
        memory    = $memory
        gpus      = @($gpuResult.gpus)
        errors    = @($errors)
        # fresh=$false 让网页把"采集线程没在工作"如实告诉用户，而不是让人以为面板坏了。
        collector = [ordered]@{ mode = 'ondemand'; fresh = $false; note = '后台采集线程未在运行，本次为按需采集，刷新会明显变慢。' }
    }
    return ($snapshot | ConvertTo-Json -Depth 6 -Compress)
}

function Get-SystemPerformanceSnapshot {
    # HTTP 线程的唯一入口：优先返回后台采集线程发布的那份快照（微秒级）。
    # 只有快照缺失或已明显过期时才现场采集兜底 —— 宁可这一次慢一点，
    # 也不要让面板空着或永远停在旧数据上（与"绝不阻断"同策略）。
    $latest = $script:PerfShared.latest
    if ($latest -and ((Get-Date) - $latest.at).TotalSeconds -lt $script:PerfStaleSeconds) {
        return $latest.json
    }
    return (Get-SystemPerformanceOnDemandJson)
}
