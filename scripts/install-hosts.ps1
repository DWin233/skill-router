# Renders the thin host templates in hosts/ into a local, point-and-use copy.
# Templates run the repository source directly: `node <repo>/src/index.ts mcp`.
# This script never edits a host's own config; it only writes rendered files.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-hosts.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-hosts.ps1 -Host codex
#
# Works on Windows PowerShell 5.1 and PowerShell 7+.
[CmdletBinding()]
param(
    [string]$RepoRoot = '',
    [string]$Config = (Join-Path $HOME '.config\skill-router\config.jsonc'),
    [string]$OutDir = (Join-Path $env:LOCALAPPDATA 'skill-router\hosts'),
    [ValidateSet('codex', 'agy', 'opencode', 'all')]
    [Alias('Host')]
    [string]$HostId = 'all'
)

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function ConvertTo-PosixPath {
    param([Parameter(Mandatory)][string]$Path)
    return $Path.Replace('\', '/')
}

function Write-TextFile {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Text
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Text, $Utf8NoBom)
}

function Copy-DirectoryContents {
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Target
    )
    New-Item -ItemType Directory -Path $Target -Force | Out-Null
    foreach ($item in Get-ChildItem -LiteralPath $Source -Force) {
        Copy-Item -LiteralPath $item.FullName -Destination $Target -Recurse -Force
    }
}

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    # Windows PowerShell 5.1 leaves $PSScriptRoot empty in param defaults.
    $RepoRoot = Split-Path -Parent $PSScriptRoot
}

if (-not (Test-Path -LiteralPath $RepoRoot -PathType Container)) {
    throw "RepoRoot not found: $RepoRoot"
}
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).ProviderPath
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'src/index.ts') -PathType Leaf)) {
    throw "RepoRoot does not look like the skill-router repo (missing src/index.ts): $RepoRoot"
}

if (-not (Test-Path -LiteralPath $Config -PathType Leaf)) {
    throw ("Config file not found: {0}`nCopy shared/config.template.jsonc to that path, or pass -Config <path>." -f $Config)
}
$Config = (Resolve-Path -LiteralPath $Config).ProviderPath
$OutDir = [System.IO.Path]::GetFullPath($OutDir)

$repoPath = ConvertTo-PosixPath $RepoRoot
$configPath = ConvertTo-PosixPath $Config
$importPath = ConvertTo-PosixPath (Join-Path $repoPath 'src/hosts/opencode.ts')
$importUri = ([System.Uri]::new($importPath)).AbsoluteUri

$hostNames = @('codex', 'agy', 'opencode')
if ($HostId -ne 'all') {
    $hostNames = @($HostId)
}

$templateRoot = Join-Path $RepoRoot 'hosts'

foreach ($name in $hostNames) {
    $source = Join-Path $templateRoot $name
    if (-not (Test-Path -LiteralPath $source -PathType Container)) {
        throw "Host template missing: $source"
    }

    $target = Join-Path $OutDir $name
    if (Test-Path -LiteralPath $target) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
    if (-not (Test-Path -LiteralPath $OutDir)) {
        New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    }
    Copy-Item -LiteralPath $source -Destination $OutDir -Recurse -Force

    $files = Get-ChildItem -LiteralPath $target -Recurse -File | Where-Object {
        $_.Extension -eq '.json' -or $_.Extension -eq '.jsonc' -or $_.Extension -eq '.js'
    }
    foreach ($file in $files) {
        $text = [System.IO.File]::ReadAllText($file.FullName, [System.Text.Encoding]::UTF8)
        if ($text.IndexOf('{{SKILL_ROUTER_', [System.StringComparison]::Ordinal) -lt 0) {
            continue
        }
        $text = $text.Replace('{{SKILL_ROUTER_REPO}}', $repoPath)
        $text = $text.Replace('{{SKILL_ROUTER_CONFIG}}', $configPath)
        $text = $text.Replace('{{SKILL_ROUTER_IMPORT}}', $importUri)
        Write-TextFile -Path $file.FullName -Text $text
    }

    Write-Host ("rendered {0} -> {1}" -f $name, $target)
}

if ($hostNames -contains 'codex') {
    $marketplaceRoot = Join-Path $OutDir 'codex-marketplace'
    $pluginTarget = Join-Path $marketplaceRoot 'plugins/skill-router'
    if (Test-Path -LiteralPath $pluginTarget) {
        Remove-Item -LiteralPath $pluginTarget -Recurse -Force
    }
    Copy-DirectoryContents -Source (Join-Path $OutDir 'codex') -Target $pluginTarget

    $marketplaceJson = @'
{
  "name": "skill-router-local",
  "interface": {
    "displayName": "Skill Router Local"
  },
  "plugins": [
    {
      "name": "skill-router",
      "source": {
        "source": "local",
        "path": "./plugins/skill-router"
      },
      "policy": {
        "installation": "AVAILABLE",
        "authentication": "ON_INSTALL"
      },
      "category": "Productivity"
    }
  ]
}
'@
    Write-TextFile -Path (Join-Path $marketplaceRoot '.agents/plugins/marketplace.json') -Text ($marketplaceJson + "`n")
    Write-Host ("rendered codex marketplace -> {0}" -f $marketplaceRoot)
}

Write-Host ''
Write-Host ("Thin host templates rendered under {0}" -f $OutDir)
Write-Host 'Host config files were not modified. Point each host at its rendered files:'
if ($hostNames -contains 'codex') {
    Write-Host ("  Codex    : add the marketplace {0}" -f (Join-Path $OutDir 'codex-marketplace'))
    Write-Host ("             or copy {0} into the Codex plugins directory" -f (Join-Path $OutDir 'codex'))
}
if ($hostNames -contains 'agy') {
    Write-Host ("  Agy      : merge {0} and hooks.json into the host plugin dir" -f (Join-Path $OutDir 'agy'))
}
if ($hostNames -contains 'opencode') {
    Write-Host ("  OpenCode : add {0} to the OpenCode plugin list" -f (Join-Path $OutDir 'opencode'))
}
Write-Host ''
Write-Host ("Config used: {0}" -f $configPath)
Write-Host ("Repo used  : {0}" -f $repoPath)
