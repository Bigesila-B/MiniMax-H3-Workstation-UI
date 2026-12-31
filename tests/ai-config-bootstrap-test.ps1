# Exercise first-run privacy without reading or writing the personal configuration.
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $projectRoot 'server\ai-prompts.ps1')
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('h3-ai-bootstrap-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($fixture)
$root = $fixture
$configPath = Join-Path $root 'AI提示词配置.json'
$examplePath = Join-Path $root 'AI提示词配置.example.json'
$previousOverride = $env:WORKSTATION_AI_CONFIG
function Assert-Check($Name, $Condition) {
    if (-not $Condition) { throw "FAIL: $Name" }
    Write-Output "PASS: $Name"
}
try {
    $env:WORKSTATION_AI_CONFIG = $null
    [IO.File]::Copy((Join-Path $projectRoot 'AI提示词配置.example.json'), $examplePath)
    Initialize-AiPromptConfig
    Assert-Check 'First run creates the exact public example locally' ((Get-FileHash -LiteralPath $configPath).Hash -eq (Get-FileHash -LiteralPath $examplePath).Hash)
    $sample = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-Check 'Example uses only placeholder URLs and empty keys' (@($sample.'模型' | Where-Object { $_.api_key -or $_.url -ne 'https://api.example.com/v1' }).Count -eq 0)
    [IO.File]::WriteAllText($configPath, '{"personal":"fixture-preserved-key"}')
    $before = (Get-FileHash -LiteralPath $configPath).Hash
    Initialize-AiPromptConfig
    Assert-Check 'Existing personal configuration is never overwritten' ((Get-FileHash -LiteralPath $configPath).Hash -eq $before)
    $root = Join-Path $fixture 'override'
    [void][IO.Directory]::CreateDirectory($root)
    [IO.File]::Copy($examplePath, (Join-Path $root 'AI提示词配置.example.json'))
    $env:WORKSTATION_AI_CONFIG = Join-Path $root 'custom.json'
    Initialize-AiPromptConfig
    Assert-Check 'Explicit config override creates no unexpected files' (-not (Test-Path -LiteralPath (Join-Path $root 'AI提示词配置.json')) -and -not (Test-Path -LiteralPath $env:WORKSTATION_AI_CONFIG))
    $env:WORKSTATION_AI_CONFIG = $null
    $root = Join-Path $fixture 'no-example'
    [void][IO.Directory]::CreateDirectory($root)
    Initialize-AiPromptConfig
    Assert-Check 'A missing example leaves configuration creation to the editor' (-not (Test-Path -LiteralPath (Join-Path $root 'AI提示词配置.json')))
} finally {
    $env:WORKSTATION_AI_CONFIG = $previousOverride
    # Delete only the three fixture files we created. All directory cleanup is nonrecursive.
    foreach ($relative in @('AI提示词配置.json', 'AI提示词配置.example.json', 'override/AI提示词配置.example.json')) {
        [IO.File]::Delete((Join-Path $fixture $relative))
    }
    foreach ($folder in @((Join-Path $fixture 'override'), (Join-Path $fixture 'no-example'), $fixture)) {
        if ([IO.Directory]::Exists($folder)) { [IO.Directory]::Delete($folder, $false) }
    }
}
