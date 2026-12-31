# object_info 决定可用性，Manager 清单仅用于解释缺项、判断能否执行变更。
function Read-DependencyJson([string]$Url) {
    $result = Invoke-Comfy 'GET' $Url
    if (!$result.Success) { throw "ComfyUI 检测接口返回 HTTP $($result.StatusCode)。" }
    $data = [Text.Encoding]::UTF8.GetString($result.Bytes)
    # 外层对象让 Windows PowerShell 保留零个、一个元素的数组。
    $value = ('{"value":' + $data + '}' | ConvertFrom-Json -ErrorAction Stop).value
    return ,$value
}

function Get-DependencyInventory([string]$ComfyUrl, [switch]$Startup) {
    $path = if ($Startup) { '/customnode/installed?mode=imported' } else { '/customnode/installed' }
    try {
        $installed = Read-DependencyJson ($ComfyUrl + $path)
        if ($installed -isnot [pscustomobject] -or $installed.error) { return $null }
        $index = @{}
        foreach ($property in $installed.PSObject.Properties) {
            $item = $property.Value
            if (!$item -or $item.enabled -isnot [bool]) { return $null }
            $row = @{ name=$property.Name; enabled=$item.enabled; version=[string]$item.ver; registry=[string]$item.cnr_id; repo=[string]$item.aux_id }
            foreach ($key in $property.Name, $item.cnr_id, $item.aux_id) {
                if ($key -and (!$index[$key] -or $item.enabled)) { $index[$key] = $row }
            }
        }
        return $index
    } catch { return $null }
}

function Find-DependencyPackage($Index, $Package) {
    if ($null -eq $Index) { return $null }
    foreach ($name in $Package.repo, $Package.registry, $Package.id, ([string]$Package.repo).Split('/')[-1]) {
        if ($name -and $Index[$name]) { return $Index[$name] }
    }
}

function Get-DependencyPackageRow($Package, $Scan) {
    $nodes = $Package.nodes
    $missing = @($nodes | Where-Object { !$Scan.nodes.Contains($_) })
    $modes = @()
    $essential = @()
    $blocked = @()
    $affected = @()
    $byMode = @{}
    foreach ($mode in $Scan.check.modes) {
        $definition = $Scan.definitions[$mode.mode]
        $relevant = @($definition.all | Where-Object { $_ -in $nodes })
        if (!$relevant.Count) { continue }
        $byMode[$mode.mode] = $relevant
        $modes += $mode.mode
        if ($definition.required | Where-Object { $_ -in $nodes }) { $essential += $mode.mode }
        if ($mode.requiredMissing | Where-Object { $_.node -in $nodes }) { $blocked += $mode.mode }
        if (($definition.all | Where-Object { $_ -in $missing }) -or ($mode.optionalMissing | Where-Object { $_.node -in $nodes })) { $affected += $mode.mode }
    }

    $current = Find-DependencyPackage $Scan.inventory $Package
    if (!$current) { $current = Get-DependencyLocalPackage $Scan.runtime $Package }
    $startup = Find-DependencyPackage $Scan.startup $Package
    $version = [string]$current.version
    $projectVersion = ''
    $pythonIssues = @()
    $state = 'ok'
    $action = ''
    $target = [string]$Package.version
    $hint = ''
    $kind = if ($Package.core) { 'core' } elseif ($Package.bundled) { 'bundled' } elseif ($Package.git) { 'git' } else { 'registry' }
    $source = if ($Package.repo) { 'https://github.com/' + $Package.repo } elseif ($Package.core) { 'https://docs.comfy.org/installation/update_comfyui' } else { '' }
    $identified = $current -and $current.registry -and $current.registry -eq $Package.registry -and
        (!$current.repo -or $current.repo -eq $Package.repo) -and $version -match '^\d+\.\d+\.\d+$'
    if ($Package.core) { $version = [string]$Scan.system.comfyui_version }
    elseif ($Package.bundled -and !$missing.Count) { $version = '随附节点' }
    elseif ($current -and $current.enabled) {
        if (!$version -or $version -match '^[a-f0-9]{40}$') { $projectVersion = Get-DependencyProjectVersion $Scan.runtime $current.name }
        try { $pythonIssues = @(Get-DependencyPythonIssues $Scan.runtime $Scan.index $current.name) }
        catch { $pythonIssues = @('未能读取插件的 Python 依赖文件。') }
    }

    if ($missing.Count) {
        $state = 'missing'
        if ($Package.core) {
            $state = if ($missing.Count -lt $nodes.Count) { 'partial' } else { 'missing' }
            $hint = if ($blocked.Count) { '缺少必需内置节点。请先备份并通过原启动器更新 ComfyUI。' }
                else { '部分扩展功能需要其他内置节点。可继续使用基础功能。' }
        }
        elseif ($Package.bundled) {
            if (Get-DependencyDestination $Scan.runtime $Package) {
                $action = 'install'; $hint = '只把工作站随附的 h3_director_memory.py 复制到 custom_nodes。'
            } elseif ($Scan.runtime.directory -and [IO.File]::Exists((Join-Path $Scan.runtime.directory 'custom_nodes\h3_director_memory.py'))) {
                $state = 'unloaded'; $hint = '已有同名文件。请重启并检查加载日志，工作站不会覆盖它。'
            } else { $hint = '无法确认本机 custom_nodes 目录，请手动复制工作站随附的节点。' }
        }
        elseif ($current.localOnly) {
            $state = if ($current.enabled) { 'unloaded' } else { 'disabled' }
            $hint = '本机已有同名目录，Manager 未确认来源。请检查启用状态和加载日志，不会重复安装。'
        }
        elseif ($Package.manual) { $hint = $Package.manual; if ($current) { $state = 'unloaded' } }
        elseif (!$Scan.manager.available) { $hint = '未检测到 ComfyUI Manager。请先启用它，或打开作者仓库手动安装。' }
        elseif ($null -eq $Scan.inventory) { $state = 'unknown'; $hint = '无法核对已安装列表。请先在 Manager 内检查启用状态。' }
        elseif ($current -and (($current.repo -and $current.repo -ne $Package.repo) -or
                ($current.registry -and $Package.registry -and $current.registry -ne $Package.registry))) {
            $state = 'conflict'; $hint = '已有同名包，来源和清单不一致。为避免覆盖，请在 Manager 内核对。'
        }
        elseif ($current -and !$current.enabled) {
            $state = 'disabled'; $hint = '已安装但被禁用。'
            if ($identified) { $action = 'enable'; $target = $version }
            else { $hint += ' 请在 Manager 内启用现有版本。' }
        }
        elseif ($current -and $null -ne $Scan.startup -and (!$startup.enabled -or $startup.version -ne $version)) {
            $state = 'restart'; $hint = '本次启动后插件有变化。请重启 ComfyUI 再检测。'
        }
        elseif ($current -or $missing.Count -lt $nodes.Count) {
            $state = if ($missing.Count -lt $nodes.Count) { 'partial' } else { 'unloaded' }
            if ($pythonIssues -match 'torch|xformers|cuda|未能读取') {
                $state = 'conflict'; $hint = '无法安全处理插件的 Python 依赖，请在原启动器核对运行库。'
            } elseif ($identified -and $target -and (Test-DependencyVersion $version "<$target")) {
                $action = 'update'; $hint = "已安装版本缺少部分节点，可更新至清单版本 $target。"
            } elseif ($identified -and $version -eq $target -and $pythonIssues.Count) {
                $action = 'repair'; $hint = '检测到 Python 依赖异常。可让 Manager 重新处理该版本的安装依赖。'
            } else { $hint = '已有插件或部分同名节点。请重启后检查 ComfyUI 启动日志及插件版本，避免重复安装。' }
        }
        elseif ($Package.git -and $Scan.runtime.gitAllowed -eq $false) { $hint = '当前 Manager 不接受 Git 安装。请通过原启动器手动处理。' }
        elseif ($Package.git -or ($Package.registry -and $target)) { $action = 'install' }
        if ($Package.python -and (Test-DependencyVersion $Scan.python $Package.python) -eq $false) {
            $action = ''; $state = 'conflict'; $hint = "需要 Python $($Package.python)，请在原启动器确认版本。"
        }
        if ($Package.id -eq 'ComfyUI-Lora-Manager' -and !$hint -and $Scan.caps.LoraLoaderModelOnly -and $Scan.caps.LoraLoader) {
            $state = 'fallback'; $hint = '两个官方 LoRA 加载器均可用，现有模型与 CLIP 连线可保留。'
        }
    } elseif ($Package.id -eq 'TE-Speed-MiniMaxH3') {
        $hint = Get-TeSpeedBypassReason $Scan.caps.TEspeedStatus
        if ($hint) { $state = 'conflict'; $hint += '。生成会跳过加速，请核对作者版本。'; $affected = $modes }
        elseif ($Scan.caps.TEspeedStatus -eq 'verified') { $hint = '本次工作站运行期间已有成功执行记录。' }
        else { $hint = 'MODEL 接口正常。运行时兼容性需要实际采样验证。' }
    } elseif ($Package.id -eq 'ComfyUI-Lora-Manager' -and !$Scan.caps.LoraManager) {
        $state = 'conflict'; $hint = '动态 LoRA 接口不匹配。将按工作流检查对应的官方加载器。'; $affected=$modes
    } elseif ($Package.id -eq 'comfyui-minimax-h3-audio-T8') {
        $schema = Get-ComfyNodeSchema $Scan.url 'MiniMaxH3SafeAVSaveT8Advanced'
        if (!$schema) { $state = 'unknown'; $hint = '无法读取 T8 输入定义。' }
        elseif (@('output_mode','preserve_audio_length' | Where-Object { !$schema.input.required.$_ -and !$schema.input.optional.$_ }).Count) {
            $state = 'conflict'; $hint = '当前 T8 缺少分段保存接口。请先在导演台选用按帧合成。'; $affected=$modes
        }
    } elseif ($current -and !$current.enabled) {
        $state='restart'; $hint='节点仍在内存中，但 Manager 已将其禁用。下次启动可能不可用。'
    }
    if ($action -and $kind -ne 'bundled' -and !$Scan.manager.queue) { $action=''; $hint='Manager 队列接口不可用。请在 Manager 内处理。' }
    if (!$Scan.writable) { $action = '' }
    if (!$hint -and $kind -eq 'git' -and $action) { $hint = '由 Manager 从作者仓库获取当前版本，无法固定提交。' }
    if (!$hint -and $pythonIssues.Count) { $hint = '节点已加载。检测到 Python 包声明差异，请在详情核对。' }
    [pscustomobject]@{
        id=$Package.id; kind=$kind; label=$Package.label; description=$Package.description
        modes=$modes; essential=$essential; blocked=$blocked; affected=$affected
        state=$state; action=$action; hint=$hint; source=$source; version=$version
        target=$target; projectVersion=$projectVersion; nodes=$nodes; byMode=$byMode; missing=$missing; issues=$pythonIssues
    }
}

function Get-DependencyModels($Scan) {
    $catalog = @{}
    foreach ($model in $script:DependencyManifest.models) {
        $category, $filename = $model.path.Split('/')
        if (!$catalog.ContainsKey($category)) {
            try {
                $list = Read-DependencyJson "$($Scan.url)/models/$category"
                if ($list.files -is [array]) { $list = $list.files }
                if ($list -isnot [array] -or @($list | Where-Object { $_ -isnot [string] }).Count) { throw '无法识别的模型列表' }
                $catalog[$category] = @($list | ForEach-Object { [IO.Path]::GetFileName($_) })
            } catch { $catalog[$category] = $null }
        }
        $names = $catalog[$category]
        $found = ''
        $action = ''
        $blocked = @()
        if ($null -eq $names) {
            $state='unknown'; $hint='无法读取这个模型目录，请检查连接。'
        } elseif ($names -contains $filename) {
            $state='ok'; $hint='已在 ComfyUI 模型列表中识别同名文件。'; $found=$filename
        } elseif (($found = $names | Where-Object { $_ -match $model.match } | Select-Object -First 1)) {
            $state='alternative'; $hint='发现同系列文件。请在工作台确认精度和具体模型。'
        } else {
            $state='missing'
            if (!$model.optional) { $blocked=$model.modes }
            $hint = if ($model.optional) { '可选加速，不影响基础采样。' } else { '未找到默认模型或同系列文件。自定义名称需在工作台核对。' }
            if ($Scan.writable -and (Get-DependencyDestination $Scan.runtime $model)) { $action='download' }
            elseif ($Scan.writable) { $hint += ' 未确认可写的默认目录或已有同名文件，请手动检查。' }
        }
        [pscustomobject]@{
            id=$model.id; label=$model.label; kind='model'; path=$model.path; size=$model.size; sha256=$model.sha256
            modes=$model.modes; essential=@($model.modes | Where-Object { !$model.optional }); blocked=$blocked
            state=$state; action=$action; hint=$hint; found=[string]$found
            source="https://huggingface.co/$($model.repo)/blob/$($model.revision)/$($model.path)"
        }
    }
}

function Get-DependencyReport {
    param([string]$ComfyUrl, [bool]$Writable=$false, [switch]$Force, $Runtime=$null)
    $writable = $Writable -and (Test-LocalComfyUrl $ComfyUrl)
    $caps = Get-ComfyCapabilities $ComfyUrl -Force:$Force
    $nodes = $script:CapabilityCache[$ComfyUrl].Nodes
    if (!$nodes.Count -or !($script:DependencyManifest.packages[0].nodes | Where-Object { $nodes.Contains($_) })) {
        throw 'ComfyUI 未返回可用的节点列表，请等待启动完成再检测。'
    }
    $system = (Read-DependencyJson "$ComfyUrl/system_stats").system
    if (!$system) { throw '无法识别 ComfyUI 运行环境。' }
    $manager = Get-ComfyManagerInfo $ComfyUrl
    $queue = $false
    $inventory = $null
    $startup = $null
    if ($manager.available) {
        $inventory = Get-DependencyInventory $ComfyUrl
        $startup = Get-DependencyInventory $ComfyUrl -Startup
        try { $queue = $null -ne (Get-DependencyManagerQueue $ComfyUrl) } catch { }
    }
    $manager | Add-Member -NotePropertyName queue -NotePropertyValue $queue
    if (!$writable) { $Runtime = $null }
    $index = Get-DependencyPythonIndex $Runtime
    $check = Get-SelfCheckReport $caps $script:AllDependencyModes
    $definitions = @{}
    foreach ($mode in $script:AllDependencyModes) {
        $definitions[$mode.Mode] = @{
            all=@(($mode.Required + $mode.Optional) | ForEach-Object { $script:SelfCheckNodeInfo[$_].Node })
            required=@($mode.Required | ForEach-Object { $script:SelfCheckNodeInfo[$_].Node })
        }
    }
    $scan = @{
        url=$ComfyUrl; writable=$writable; caps=$caps; nodes=$nodes; check=$check; definitions=$definitions
        manager=$manager; inventory=$inventory; startup=$startup; system=$system; python=([string]$system.python_version -split ' ')[0]
        runtime=$Runtime; index=$index
    }
    $packages = @(foreach ($package in $script:DependencyManifest.packages) { Get-DependencyPackageRow $package $scan })
    $models = @(Get-DependencyModels $scan)
    [pscustomobject]@{
        connected=$true; writable=$writable; manager=$manager; layout=[string]$Runtime.layout
        checkedAt=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        modes=@($check.modes | Select-Object mode,label,status)
        packages=$packages; models=$models
        environment=@(Get-DependencyEnvironment $system $Runtime $index $manager)
    }
}

function Get-DependencyManagerQueue([string]$ComfyUrl) {
    $state = Read-DependencyJson "$ComfyUrl/manager/queue/status"
    if ($state.is_processing -isnot [bool] -or [string]$state.total_count -notmatch '^\d+$' -or
        [string]$state.done_count -notmatch '^\d+$' -or [string]$state.in_progress_count -notmatch '^\d+$' -or
        $state.total_count -lt $state.done_count) { throw '无法核对 Manager 队列。' }
    return @{ busy=($state.is_processing -or $state.in_progress_count -gt 0); pending=($state.total_count - $state.done_count) }
}
