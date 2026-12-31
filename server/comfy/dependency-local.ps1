# 本地探测仅从监听端口定位 Python，不执行环境中的脚本，也不接受网页提供的目录。
function Test-LocalComfyUrl([string]$ComfyUrl) {
    return $ComfyUrl -match '^https?://(localhost|127\.0\.0\.1|\[::1\])(:[1-9]\d{0,4})?$' -and
        [uri]::IsWellFormedUriString($ComfyUrl,[UriKind]::Absolute)
}

function Get-DependencyRuntime([string]$ComfyUrl) {
    if (!(Test-LocalComfyUrl $ComfyUrl)) { return $null }
    try {
        $port = ([uri]$ComfyUrl).Port
        $owners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "LocalPort=$port AND State=2" -ErrorAction Stop |
            Where-Object { $_.LocalAddress -in '127.0.0.1','0.0.0.0','::1','::' } | Select-Object -ExpandProperty OwningProcess -Unique)
        if ($owners.Count -ne 1) { return $null }
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($owners[0])" -ErrorAction Stop
        $exe = [string]$process.ExecutablePath
        $cmdLine = [string]$process.CommandLine
        if ($exe -notmatch '^[a-z]:\\.+\\pythonw?\.exe$' -or $cmdLine -notmatch '(?:^|\s)(?:"([^"]*?\bmain\.py)"|([^\s"]*\bmain\.py))(?=\s|$)') { return $null }
        $main = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
        $bin = [IO.Path]::GetDirectoryName($exe)
        $prefix = if ([IO.Path]::GetFileName($bin) -eq 'Scripts') { Split-Path -Parent $bin } else { $bin }
        $parent = Split-Path -Parent $prefix
        # 绘世一般传绝对路径。便携包和项目内 venv 可用标准相对路径。
        if ($main -match '^[a-z]:[\\/]') { $dir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($main)) }
        elseif ($main -match '^(?:\.[\\/])?ComfyUI[\\/]main\.py$' -and $prefix -match '\\python_embed(?:d)?ed$') { $dir = Join-Path $parent 'ComfyUI' }
        elseif ($main -match '^(?:\.[\\/])?main\.py$' -and (Test-Path -LiteralPath (Join-Path $prefix 'pyvenv.cfg'))) { $dir = $parent }
        else { return $null }
        foreach ($leaf in 'main.py','folder_paths.py','custom_nodes') {
            if (!(Test-Path -LiteralPath (Join-Path $dir $leaf))) { return $null }
        }
        $layout = if ($exe -match 'python_embed(?:d)?ed') { '便携版' }
            elseif ($exe -match 'aki-|qiu-ye') { '绘世' }
            elseif (Test-Path -LiteralPath (Join-Path $prefix 'pyvenv.cfg')) { '虚拟环境' } else { '本地 Python' }
        $gitAllowed = $null
        $ini = Join-Path $dir 'user\__manager\config.ini'
        if ([IO.File]::Exists($ini) -and $cmdLine -notmatch '--user-directory') {
            $line = [IO.File]::ReadAllLines($ini) | Where-Object { $_ -match '^\s*allow_git_url_install\s*=' } | Select-Object -First 1
            if ($line) { $gitAllowed = $line -match '=\s*true\s*$' }
        }
        $direct = $cmdLine -notmatch '--(base-directory|disable-all-custom-nodes|whitelist-custom-nodes)\b'
        return @{
            directory = if ($direct) { $dir } else { '' }
            instance = "$($process.ProcessId)-$($process.CreationDate.Ticks)"
            site = Join-Path $prefix 'Lib\site-packages'
            layout = $layout
            gitAllowed = $gitAllowed
        }
    } catch { return $null }
}

function Get-DependencyDestination($Runtime, $Entry) {
    # 所有相对路径来自内置清单。拒绝重解析点、已存在的文件及特殊目录。
    if (!$Runtime.directory) { return $null }
    $base = $Runtime.directory
    if ($Entry.bundled -and $Entry.id -eq 'h3-director-memory') {
        $relative = 'custom_nodes\h3_director_memory.py'
    } elseif ($Entry.path -cmatch '^(diffusion_models|text_encoders|vae|loras)/[a-zA-Z0-9_.-]+\.safetensors$') {
        $relative = 'models\' + $Entry.path.Replace('/','\')
    } else { return $null }
    $destination = Join-Path $base $relative
    $parent = [IO.Path]::GetDirectoryName($destination)
    $container = if ($Entry.bundled) { $parent } else { [IO.Path]::GetDirectoryName($parent) }
    if (![IO.Directory]::Exists($container) -or [IO.File]::Exists($parent) -or
        !(Test-LoraContained $destination $base) -or (Test-Path -LiteralPath $destination)) { return $null }
    return $destination
}

function Get-DependencyLocalPackage($Runtime, $Package) {
    # 损坏或手工复制的目录不一定出现在 Manager 的已安装列表中。
    if (!$Runtime.directory -or $Package.core -or $Package.bundled) { return $null }
    $base = Join-Path $Runtime.directory 'custom_nodes'
    $names = @($Package.id, $Package.registry, ([string]$Package.repo).Split('/')[-1]) |
        Where-Object { $_ -match '^[a-z0-9_-][a-z0-9_.-]*$' } | Select-Object -Unique
    foreach ($name in $names) {
        foreach ($candidate in $name, "$name.disabled", ".disabled\$name") {
            if ([IO.Directory]::Exists((Join-Path $base $candidate))) {
                return @{name=$name; enabled=($candidate -eq $name); localOnly=$true}
            }
        }
    }
    return $null
}

function Get-DependencyProjectVersion($Runtime, [string]$Directory) {
    if (!$Runtime.directory -or $Directory -notmatch '^[a-z0-9_-][a-z0-9_.-]*$') { return '' }
    # Manager 为 Git 包提供提交号，同时保留插件自身声明的版本供人核对。
    $file = Join-Path $Runtime.directory "custom_nodes\$Directory\pyproject.toml"
    try {
        if (![IO.File]::Exists($file) -or !(Test-LoraContained $file $Runtime.directory) -or [IO.FileInfo]::new($file).Length -gt 1MB) { return '' }
        $project = $false
        foreach ($line in [IO.File]::ReadAllLines($file)) {
            if ($line -match '^\s*\[([^\]]+)\]') { $project = $Matches[1] -eq 'project' }
            elseif ($project -and $line -match '^\s*version\s*=\s*["'']([0-9][a-z0-9._+-]{0,48})["'']') { return $Matches[1] }
        }
    } catch {}
    return ''
}

function Get-DependencyPythonIndex($Runtime) {
    $index = @{}
    if (!$Runtime.site -or ![IO.Directory]::Exists($Runtime.site)) { return $index }
    try { $folders = [IO.Directory]::GetDirectories($Runtime.site,'*.dist-info') } catch { return $index }
    foreach ($folder in $folders) {
        if ([IO.Path]::GetFileName($folder) -match '^(.+?)-([0-9].*)\.dist-info$') {
            $index[($Matches[1] -replace '[-_.]+','-')] = $Matches[2]
        }
    }
    return $index
}

function Test-DependencyVersion([string]$Version, [string]$Constraint) {
    # 仅对标准数字版本与单个简单比较给出结论，未知表达式由原包管理器处理。
    if ($Version -notmatch '^(\d+(?:\.\d+){0,3})(?:\+[\w.]+)?$') { return $null }
    $actual = $Matches[1]
    if ($Constraint -notmatch '^(==|<=|>=|>|<|!=)\s*(\d+(?:\.\d+){0,3})$') { return $null }
    $operator = $Matches[1]
    # Python 版本比较会补零。直接用 .NET Version 会将 2.9 误判为低于 2.9.0。
    try {
        $left = [version](($actual.Split('.') + @('0','0','0'))[0..3] -join '.')
        $right = [version](($Matches[2].Split('.') + @('0','0','0'))[0..3] -join '.')
    } catch { return $null }
    switch ($operator) {
        '==' { return $left -eq $right }
        '!=' { return $left -ne $right }
        '>=' { return $left -ge $right }
        '<=' { return $left -le $right }
        '>'  { return $left -gt $right }
        '<'  { return $left -lt $right }
    }
}

function Get-DependencyPythonIssues($Runtime, $Index, $Directory) {
    if (!$Runtime.directory -or !$Index.Count -or $Directory -notmatch '^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$') { return }
    $file = Join-Path $Runtime.directory "custom_nodes\$Directory\requirements.txt"
    if (![IO.File]::Exists($file) -or !(Test-LoraContained $file $Runtime.directory)) { return }
    foreach ($line in [IO.File]::ReadAllLines($file)) {
        if ($line -notmatch '^\s*([a-z0-9_.-]+)\s*((?:==|<=|>=|>|<|!=)\s*[0-9.]+)?\s*(?:#.*)?$') { continue }
        $name = $Matches[1] -replace '[-_.]+','-'
        $constraint = $Matches[2]
        $actual = $Index[$name]
        if (!$actual -and $name -match '^opencv-(?:contrib-)?python(?:-headless)?$') { $actual = $Index['opencv-python-headless']; if (!$actual) { $actual = $Index['opencv-python'] } }
        if (!$actual -and $name -eq 'onnxruntime') { $actual = $Index['onnxruntime-gpu'] }
        if (!$actual) { "未发现 $name$constraint" }
        elseif ($constraint -and (Test-DependencyVersion $actual $constraint) -eq $false) { "$name $actual 与要求 $constraint 不符" }
    }
}

function Get-DependencyEnvironment($System, $Runtime, $Index, $Manager) {
    $python = ([string]$System.python_version -split ' ')[0]
    $torch = [string]$System.pytorch_version
    $cuda = if ($torch -match '\+cu(\d{2})(\d+)') { "$($Matches[1]).$($Matches[2])" } else { '' }
    $xformers = $Index['xformers']
    $xfState = 'unknown'
    $xfHint = '未定位当前 Python 的安装信息。可选优化，不阻止生成。'
    if ($Index.Count -and !$xformers) { $xfState = 'optional'; $xfHint = '未安装。使用 PyTorch 原生注意力时可忽略。' }
    if ($xformers) {
        $xfHint = '已找到包，未验证二进制加载。'
        $metadata = Join-Path $Runtime.site "xformers-$xformers.dist-info\METADATA"
        if ([IO.File]::Exists($metadata)) {
            try { $lines = [IO.File]::ReadAllLines($metadata) } catch { $lines = @() }
            foreach ($line in $lines) {
                if ($line -match '^Requires-Dist:\s*torch\s*\(?\s*(==\s*[\d.]+)\s*\)?\s*$') {
                    $constraint = $Matches[1]
                    $match = Test-DependencyVersion $torch $constraint
                    if ($null -ne $match) {
                        $xfState = if ($match) { 'ok' } else { 'conflict' }
                        $xfHint = if ($match) { "声明要求 torch$constraint，版本相符。未调用 GPU。" }
                            else { "要求 torch$constraint。请使用原启动器选择匹配版本，不要单独升级 PyTorch。" }
                    }
                    break
                }
            }
        }
    }
    @(
        @{ label='ComfyUI'; version=[string]$System.comfyui_version; state=if ($System.comfyui_version) {'ok'} else {'unknown'}; hint='通过原启动器管理核心版本。' }
        @{ label='ComfyUI Manager'; version=$Manager.version; state=if ($Manager.available) {'ok'} else {'missing'}; hint=if ($Manager.available) { '安装节点和 Python 依赖时遵守 Manager 的权限设置。' } else { '启用 Manager 后重新检测。仍可查看节点来源和缺失项。' } }
        @{ label='Python'; version=$python; state=if ($python) {'ok'} else {'unknown'}; hint=if ($Index.Count) {"$($Runtime.layout) · 已核对已安装插件的简单版本约束。"} else {'读取 ComfyUI 返回的版本，未读取本地包清单。'} }
        @{ label='PyTorch'; version=$torch; state=if ($torch) {'ok'} else {'unknown'}; hint='仅检测。请通过原启动器维护 PyTorch 及驱动。' }
        @{ label='CUDA'; version=$cuda; state=if ($cuda) {'ok'} else {'unknown'}; hint='根据 PyTorch 的构建版本识别，系统工具包和驱动可能不同。' }
        @{ label='xFormers'; version=$xformers; state=$xfState; hint=$xfHint }
    )
}
