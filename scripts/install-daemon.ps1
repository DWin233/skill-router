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
$argumentList = @('src\index.ts', 'daemon', 'start')
if ($PSBoundParameters.ContainsKey('Config')) {
    $argumentList = @('src\index.ts', '--config', "`"$Config`"", 'daemon', 'start')
}
$arguments = $argumentList -join ' '

$action = New-ScheduledTaskAction `
    -Execute $NodePath `
    -Argument $arguments `
    -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn
$repeatHelper = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$trigger.Repetition = $repeatHelper.Repetition
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

# S4U (Service for User): runs the daemon launcher in the non-interactive session 0
# under the current user's identity, so no console window is ever shown and
# the task works whether the user is logged on or not. No password is stored.
$principal = New-ScheduledTaskPrincipal `
    -UserId (whoami) `
    -LogonType S4U `
    -RunLevel Limited

try {
    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description 'skill-router local HTTP MCP daemon' `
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
