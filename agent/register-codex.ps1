# Register a per-user, stdio-only copy. Run without -EnableSubmit to restore read-only mode.
param(
    [string]$Python = 'python.exe',
    [switch]$EnableSubmit,
    [ValidateRange(1,65535)][int]$WorkstationPort = 8000,
    [ValidateRange(1,65535)][int]$ComfyPort = 8188
)
$ErrorActionPreference = 'Stop'
$pythonPath = (Get-Command -Name $Python -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$codexPath = (Get-Command -Name 'codex.exe' -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$source = Join-Path $PSScriptRoot 'workstation_mcp.py'
$folder = Join-Path $env:LOCALAPPDATA 'MiniMaxH3Workstation\MCP'
$entry = Join-Path $folder 'workstation_mcp.py'
& $pythonPath -I -B -X utf8 $source --help | Out-Null
if ($LASTEXITCODE) { throw 'Check Python 3.10+ and install agent/requirements.txt using the same interpreter.' }
$previousEncoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $list = & $codexPath mcp list --json
    if ($LASTEXITCODE) { throw 'Cannot read Codex MCP configuration.' }
    $old = ($list -join [Environment]::NewLine | ConvertFrom-Json) | Where-Object { $_.name -eq 'minimax_h3' }
    if ($old -and $old.transport.args -notcontains $entry) {
        throw 'Another minimax_h3 server already exists. No configuration was changed.'
    }
    [void][IO.Directory]::CreateDirectory($folder)
    if ((Get-Item -LiteralPath $folder).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected installation directory link.' }
    if ((Test-Path -LiteralPath $entry) -and -not $old -and (Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $entry).Hash) {
        throw 'The installation path is occupied by a different file.'
    }
    $stage = Join-Path $folder ([Guid]::NewGuid().ToString('N')+'.tmp')
    try {
        [IO.File]::Copy($source, $stage)
        if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $stage).Hash) { throw 'Copy verification failed.' }
        if (Test-Path -LiteralPath $entry) {
            if ((Get-Item -LiteralPath $entry).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected installation file link.' }
            [IO.File]::Replace($stage, $entry, [System.Management.Automation.Language.NullString]::Value)
        } else { [IO.File]::Move($stage, $entry) }
    } finally {
        if (Test-Path -LiteralPath $stage -PathType Leaf) { Remove-Item -LiteralPath $stage }
    }
    $launchArgs = @('-I', '-B', '-X', 'utf8', $entry, '--workstation-port', [string]$WorkstationPort, '--comfy-port', [string]$ComfyPort)
    if ($EnableSubmit.IsPresent) { $launchArgs += '--enable-submit' }
    if (-not $old.enabled -or $old.transport.command -ne $pythonPath -or
        ($old.transport.args -join '|') -cne ($launchArgs -join '|')) {
        & $codexPath mcp add minimax_h3 -- $pythonPath @launchArgs
        if ($LASTEXITCODE) { throw 'Registration failed.' }
    }
    $registered = & $codexPath mcp get minimax_h3 --json
    if ($LASTEXITCODE) { throw 'Registration was not found.' }
    $info = $registered -join [Environment]::NewLine | ConvertFrom-Json
    if (-not $info.enabled -or $info.transport.type -ne 'stdio' -or $info.transport.command -ne $pythonPath -or
        ($info.transport.args -join '|') -cne ($launchArgs -join '|')) { throw 'Registered command does not match.' }
    Write-Host "Verified minimax_h3 (local stdio). Submit enabled: $($EnableSubmit.IsPresent). Restart the MCP client to reload."
} finally { [Console]::OutputEncoding = $previousEncoding }
