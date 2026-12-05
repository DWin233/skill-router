[CmdletBinding()]
param(
    # skill-router config handed to the daemon. Defaults to the standard user path.
    [string]$Config = (Join-Path $HOME '.config\skill-router\config.jsonc'),

    # Optional explicit node.exe path; defaults to the one on PATH.
    [string]$NodePath
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $repoRoot 'src\index.ts'

if (-not (Test-Path -LiteralPath $entry)) {
    throw "Cannot find the daemon entry point: $entry"
}
if (-not (Test-Path -LiteralPath $Config)) {
    Write-Warning "Config not found: $Config. The scheduled task will fail until it exists."
}

if (-not $NodePath) {
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) {
        throw 'node.exe was not found on PATH. Install Node.js 26+ or pass -NodePath.'
    }
    $NodePath = $node.Source
}

$taskName = 'skill-router-daemon'
$arguments = @(
    "`"$entry`""
    'serve'
    '--config'
    "`"$Config`""
    '--host'
    '127.0.0.1'
    '--port'
    '47321'
) -join ' '

$action = New-ScheduledTaskAction `
    -Execute $NodePath `
    -Argument $arguments `
    -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

try {
    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Description 'skill-router local HTTP MCP daemon' `
        -RunLevel Limited `
        -Force `
        -ErrorAction Stop | Out-Null
} catch {
    throw "Failed to register scheduled task '$taskName': $($_.Exception.Message). Creating an ONLOGON task requires an elevated (Administrator) PowerShell on this machine; re-run this script from one."
}

if (-not (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) {
    throw "Register-ScheduledTask reported no error, but task '$taskName' is missing."
}

Write-Host "Registered scheduled task: $taskName"
Write-Host "Remove with: Unregister-ScheduledTask -TaskName '$taskName' -Confirm:`$false"
