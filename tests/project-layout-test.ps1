# 完全离线。加载正式模块，验证路径、服务边界、模板及请求读取行为。
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
function Assert-Result($Value, $Message) {
    if (-not $Value) { throw "FAIL $Message" }
}
function Assert-Rejected([scriptblock]$Action, [int]$Code = 0) {
    try { & $Action | Out-Null } catch {
        if ($Code -and $_.Exception.Data['HttpStatus'] -ne $Code) { throw }
        if (-not $Code -and $_.Exception.Message -notmatch '不允许使用指定的工作流文件') { throw }
        return
    }
    throw 'Expected rejection'
}

$loaded = . (Join-Path $project 'server\load.ps1')
Assert-Result ($root -eq $project -and -not $loaded) 'module loading leaked output or changed root'
Assert-Result (-not $listener -and -not $script:PerfCollector -and -not $http) 'unexpected server startup'
foreach ($mode in $script:WorkflowTemplates.Keys) {
    $template = $script:WorkflowTemplates[$mode]
    $graph = Read-WorkflowTemplate $mode $template
    Assert-Result ($graph.PSObject.Properties.Name.Count -gt 1) "template $mode"
    Assert-Result (-not (Test-Path -LiteralPath (Join-Path $root $template))) "duplicate root template $mode"
}
Assert-Result ($script:WorkflowTemplates.Count -eq 7) 'missing workflow'
Assert-Rejected { Read-WorkflowTemplate 't2v' '../AI提示词配置.json' }
Assert-Rejected { Read-WorkflowTemplate 'i2v' $script:WorkflowTemplates.t2v }
Assert-Rejected { Read-WorkflowTemplate 'missing' }

$index = Join-Path $root 'web\index.html'
Assert-Result ((Get-StaticFile '/') -eq $index) 'home page'
foreach ($path in @('/server.ps1','/server/load.ps1','/agent/workstation_mcp.py','/AI提示词配置.json',
    '/AI提示词配置.json.bak','/workflows/qwen-image-2.1.json','/../docs/images/desktop-workstation-preview.png',
    '/assets/../../web/favicon.svg','/assets\..\favicon.svg','/assets/nonexistent.js','/index.html:stream.js')) {
    Assert-Result ((Get-StaticFile $path) -eq $index) "nonpublic path $path"
}
foreach ($page in @('index.html', 'ai-settings.html')) {
    $file = Get-StaticFile "/$page"
    Assert-Result ((Split-Path -Leaf $file) -eq $page) "page $page"
    $html = Get-Content -Raw -LiteralPath $file -Encoding UTF8
    foreach ($link in [regex]::Matches($html, '(?:href|src)="(/[^"?]+)')) {
        $url = $link.Groups[1].Value
        Assert-Result ((Get-StaticFile $url) -ne $index) "asset $url"
    }
}
foreach ($item in Get-ChildItem -LiteralPath (Join-Path $root 'web\assets') -File) {
    Assert-Result ((Get-StaticFile ("/assets/" + $item.Name)) -eq $item.FullName) "public file $($item.Name)"
    if ($item.Extension -ne '.js') { continue }
    $js = Get-Content -LiteralPath $item.FullName -Encoding UTF8 -Raw
    foreach ($link in [regex]::Matches($js,'from\s+["'']\./([^"''?]+)')) {
        $url = '/assets/' + $link.Groups[1].Value
        Assert-Result ((Get-StaticFile $url) -ne $index) "module $url"
    }
}
foreach ($entry in @('index.html','assets','ai-settings.html','seed-hunter.ps1','hybrid-director.ps1','task-progress.ps1','lora-library.ps1','ai-settings.ps1')) {
    Assert-Result (-not (Test-Path -LiteralPath (Join-Path $project $entry))) "obsolete copy $entry"
}
# HTTP 分块上传也必须遵守同样的限制，禁止把大文件逐字节展开成对象数组。
$source = [byte[]]::new(65540)
$source[65539] = 7
$request = @{ ContentLength64 = -1; InputStream = [IO.MemoryStream]::new($source) }
try {
    $bytes = Read-RequestBytes $request $source.Length 'excess'
    Assert-Result ($bytes -is [byte[]] -and $bytes.Length -eq $source.Length -and $bytes[-1] -eq 7) 'binary upload'
    $request.InputStream.Position = 0
    Assert-Rejected { Read-RequestBytes $request 65537 'excess' } 413
    $request.ContentLength64 = $source.Length
    $request.InputStream.Position = 0
    Assert-Rejected { Read-RequestBytes $request 10 'excess' } 413
    Assert-Result ($request.InputStream.Position -eq 0) 'length guard must run before reading'
} finally { $request.InputStream.Dispose() }
$request = @{ ContentLength64 = 1; InputStream = [IO.MemoryStream]::new([byte[]]@(123)) }
try { Assert-Rejected { Read-RequestJson $request 10 'excess' } 400 } finally { $request.InputStream.Dispose() }

Write-Output 'PASS module loading, 7 templates, public assets, root layout, private paths and bounded request handling'
