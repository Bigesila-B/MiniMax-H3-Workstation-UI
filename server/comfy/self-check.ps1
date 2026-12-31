# 侧栏自检和依赖中心共用清单。轻量自检只使用已探测的节点。
$script:DependencyManifest = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'dependencies.json')) | ConvertFrom-Json

function Get-DependencyKey([string]$Name) {
    $alias = $script:DependencyManifest.aliases.PSObject.Properties[$Name]
    if ($alias) { return $alias.Value }
    return $Name
}

function Initialize-DependencyDefinitions {
    $manifest = $script:DependencyManifest
    if ($manifest.schema -ne 1) { throw '依赖清单版本不支持。' }
    $script:SelfCheckNodeInfo = @{}
    foreach ($pkg in $manifest.packages) {
        foreach ($name in $pkg.nodes) {
            $key = Get-DependencyKey $name
            if ($script:SelfCheckNodeInfo.ContainsKey($key)) { throw "节点重复登记 $name" }
            $script:SelfCheckNodeInfo[$key] = @{
                Node = $name
                Label = if ($pkg.core) { $name } else { $pkg.label }
                Package = if ($pkg.core) { '' } else { $pkg.id }
                Url = if ($pkg.repo) { 'https://github.com/' + $pkg.repo } else { '' }
                IsCore = [bool]$pkg.core
                Impact = $pkg.description
            }
        }
    }
    $script:AllDependencyModes = @(foreach ($mode in $manifest.modes.PSObject.Properties) {
        $definition = @{ Mode = $mode.Name; Label = $mode.Value; Required = @(); Optional = @() }
        foreach ($group in $manifest.checks) {
            if ($mode.Name -notin $group.modes) { continue }
            foreach ($kind in 'required','optional') {
                foreach ($node in $group.$kind) {
                    $key = Get-DependencyKey $node
                    if (!$script:SelfCheckNodeInfo.ContainsKey($key)) { throw "缺少节点来源 $node" }
                    $definition[$kind] += $key
                }
            }
        }
        $definition
    })
    # 保留旧接口的 H3 六模式顺序和 Seed Hunter 构图校验。
    $script:SelfCheckModes = @($script:AllDependencyModes | Where-Object Mode -NotLike 'qwen-*')
    $script:SeedHunterNodes = @(($script:SelfCheckModes | Where-Object Mode -eq 'seamless').Required |
        ForEach-Object { $script:SelfCheckNodeInfo[$_].Node })
}
Initialize-DependencyDefinitions

function Get-SelfCheckNodeEntry {
    # 把 capabilities 的字段名翻译成给用户看的一条记录。
    # 登记表里没有的键不丢，退化成「只有类名」——新加探测项时不会因为漏登记而静默消失。
    param([string]$Key)
    $info = $script:SelfCheckNodeInfo[$Key]
    if (-not $info) {
        return [pscustomobject]@{
            key = $Key; node = $Key; label = $Key; package = ''; url = ''; isCore = $false
            impact = '未登记来源，请在 ComfyUI-Manager 中搜索该节点名'
        }
    }
    return [pscustomobject]@{
        key     = $Key
        node    = $info.Node
        label   = $info.Label
        package = $info.Package
        url     = $info.Url
        isCore  = [bool]$info.IsCore
        impact  = $info.Impact
    }
}

function Get-SelfCheckReport {
    # 把 capabilities 组装成「按模式分组的缺失清单 + 待安装包汇总」。
    # 只读：不修改任何状态，也不会因为「有缺失」而影响后续请求。
    param($Capabilities, $Definitions = $script:SelfCheckModes)

    $teWarning = Get-TeSpeedBypassReason $Capabilities.TEspeedStatus
    if ($Capabilities.TEspeedStatus -eq 'missing') { $teWarning = '' } # 缺包另列；不兼容时不建议重复安装。
    $modeReports = @()
    $missingKeys = @()
    $available = 0
    $degraded = 0
    $unavailable = 0

    foreach ($definition in $Definitions) {
        $requiredMissing = @()
        foreach ($key in $definition.Required) {
            if ($definition.Mode -eq 'director' -and $key -eq 'MiniMaxH3FiniteSegmentSampler' -and $Capabilities.MiniMaxH3TimelineEncoder) { continue }
            if ($Capabilities.$key -eq $false) { $requiredMissing += $key }
        }
        $optionalMissing = @()
        if ($definition.Mode -eq 'director' -and $Capabilities.MiniMaxH3TimelineEncoder -and
            !$Capabilities.MiniMaxH3FiniteSegmentSampler) { $optionalMissing += 'MiniMaxH3FiniteSegmentSampler' }
        foreach ($key in $definition.Optional) {
            if ($key -eq 'TEspeed' -and $Capabilities.TEspeedStatus -ne 'missing') { continue }
            if ($key -eq 'LoraManager') {
                $fallback = if ($definition.Mode -in @('director','qwen-t2i','qwen-edit')) { $Capabilities.LoraLoader } else { $Capabilities.LoraLoaderModelOnly }
                if ($fallback) { continue }
            }
            if ($Capabilities.$key -eq $false) { $optionalMissing += $key }
        }
        if ($requiredMissing.Count -gt 0) { $status = 'unavailable'; $unavailable++ }
        elseif ($optionalMissing.Count -gt 0 -or ($teWarning -and $definition.Optional -contains 'TEspeed')) { $status = 'degraded'; $degraded++ }
        else { $status = 'ok'; $available++ }

        $modeReports += [pscustomobject]@{
            mode            = $definition.Mode
            label           = $definition.Label
            status          = $status
            requiredMissing = @($requiredMissing | ForEach-Object { Get-SelfCheckNodeEntry $_ })
            optionalMissing = @($optionalMissing | ForEach-Object { Get-SelfCheckNodeEntry $_ })
        }
        $missingKeys += $requiredMissing
        $missingKeys += $optionalMissing
    }

    # 待安装包汇总：按节点包合并（KJNodes 的三个节点会并成一条）。
    $entries = @()
    foreach ($key in ($missingKeys | Select-Object -Unique)) { $entries += Get-SelfCheckNodeEntry $key }

    $packages = @()
    foreach ($group in @($entries | Where-Object { $_.package } | Group-Object { $_.package })) {
        $head = $group.Group[0]
        $packages += [pscustomobject]@{
            package = $head.package
            url     = $head.url
            isCore  = [bool]$head.isCore
            nodes   = @($group.Group | ForEach-Object { $_.node } | Select-Object -Unique)
        }
    }
    # 内置节点单独成条，前端据此提示「升级 ComfyUI」而不是「装包」。
    $coreNodes = @($entries | Where-Object { $_.isCore } | ForEach-Object { $_.node } | Select-Object -Unique)
    if ($coreNodes.Count -gt 0) {
        $packages += [pscustomobject]@{
            package = 'comfy-core'
            url     = ''
            isCore  = $true
            nodes   = $coreNodes
        }
    }

    return [pscustomobject]@{
        connected = $true
        teWarning = $teWarning
        summary   = [pscustomobject]@{
            modes           = $Definitions.Count
            available       = $available
            degraded        = $degraded
            unavailable     = $unavailable
            missingPackages = $packages.Count
        }
        modes    = @($modeReports)
        packages = @($packages)
        # 未登记来源的节点（package 为空且非内置）：单独列出来，让用户知道"还有这些缺，
        # 但本站不知道它属于哪个包"，而不是假装没这回事。
        unknownNodes = @($entries | Where-Object { -not $_.package -and -not $_.isCore } | ForEach-Object { $_.node } | Select-Object -Unique)
    }
}

function Get-ComfyManagerInfo {
    # 探测 ComfyUI-Manager 是否可用 —— 它提供「一键安装自定义节点」的接口。
    #
    # 用 GET /manager/version 做存在性探针：这是 Manager 最轻量的公开路由，返回纯文本版本号。
    # （接口清单取自节点包源码 glob/manager_server.py，非推断。）
    #
    # 探测失败一律返回 available = false 而不是抛错：**没装 Manager 是完全正常的状态**，
    # 依赖中心仍可列出受影响的模式和来源。
    param([string]$ComfyUrl)
    try {
        $remote = Invoke-Comfy 'GET' "$ComfyUrl/manager/version"
        if (-not $remote.Success) { return [pscustomobject]@{ available = $false; version = '' } }
        $version = ([Text.Encoding]::UTF8.GetString($remote.Bytes)).Trim()
        # 防误判：ComfyUI 对未知路径正常返回 404，但万一有反向代理回了个 HTML 页，
        # 这里按「长度异常 / 含标签」把它挡掉，避免把网页当成版本号。
        if (-not $version -or $version.Length -gt 64 -or $version.Contains('<')) {
            return [pscustomobject]@{ available = $false; version = '' }
        }
        return [pscustomobject]@{ available = $true; version = $version }
    } catch {
        return [pscustomobject]@{ available = $false; version = '' }
    }
}
