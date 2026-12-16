<#
.SYNOPSIS
  Points the AccoFinder development host names (*.accofinder.test) at this PC.

.DESCRIPTION
  The platform signs a member in with one cookie shared by every service subdomain. Browsers
  refuse to share a cookie across *.localhost names, so the development domain is
  *.accofinder.test: an ordinary registrable name whose cookie behaves exactly like
  .accofinder.co.za on the deployed site.

  Windows hosts files have no wildcard, so this script writes one managed block listing each
  host. It needs administrator rights to edit
  C:\Windows\System32\drivers\etc\hosts and asks for them itself.

  The block is delimited, so -Install can replace an older copy and -Remove takes away only
  what this script wrote. A backup is copied to %TEMP%\hosts.accofinder.bak before each write.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\dev-hosts.ps1 -Status

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\dev-hosts.ps1 -Install

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\dev-hosts.ps1 -Remove
#>
[CmdletBinding()]
param(
    [switch] $Install,
    [switch] $Remove,
    [switch] $Status
)

$ErrorActionPreference = 'Stop'

$HostsPath = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
$Begin = '# >>> accofinder.test dev hosts (managed by tools/dev-hosts.ps1) >>>'
$End = '# <<< accofinder.test dev hosts (managed by tools/dev-hosts.ps1) <<<'
$Names = @(
    'accofinder.test',
    'www.accofinder.test',
    'account.accofinder.test',
    'chat.accofinder.test',
    'portal.accofinder.test',
    'staff.accofinder.test',
    'provider.accofinder.test',
    'notify.accofinder.test',
    'pay.accofinder.test',
    'maps.accofinder.test',
    'ops.accofinder.test'
)

function Write-Say([string] $text, [string] $colour = 'Gray') {
    Write-Host $text -ForegroundColor $colour
}

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Read-HostsText {
    if (-not (Test-Path -LiteralPath $HostsPath)) {
        throw "hosts file not found: $HostsPath"
    }
    return [System.IO.File]::ReadAllText($HostsPath)
}

function Remove-ManagedBlock([string] $text) {
    $pattern = '(?ms)^' + [regex]::Escape($Begin) + '.*?^' + [regex]::Escape($End) + '\r?\n?'
    return [regex]::Replace($text, $pattern, '')
}

function Show-Status {
    $text = Read-HostsText
    $missing = @()
    foreach ($name in $Names) {
        if ($text -match ('(?m)^\s*\S+\s+' + [regex]::Escape($name) + '\s*$')) {
            Write-Say ("  OK      {0}" -f $name) 'Green'
        } else {
            Write-Say ("  MISSING {0}" -f $name) 'Yellow'
            $missing += $name
        }
    }

    foreach ($name in $Names) {
        try {
            $addresses = [System.Net.Dns]::GetHostAddresses($name) | ForEach-Object { $_.IPAddressToString }
            Write-Say ("  resolves {0} -> {1}" -f $name, ($addresses -join ', ')) 'DarkGray'
        } catch {
            Write-Say ("  does not resolve {0}" -f $name) 'DarkGray'
        }
    }

    if ($missing.Count -eq 0) {
        Write-Say 'All dev host names are present.' 'Green'
        return 0
    }
    Write-Say ("{0} host name(s) missing. Run: powershell -ExecutionPolicy Bypass -File tools\dev-hosts.ps1 -Install" -f $missing.Count) 'Yellow'
    return 1
}

function Install-Block {
    $text = Read-HostsText
    $clean = Remove-ManagedBlock($text)

    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add($Begin)
    foreach ($name in $Names) {
        $padding = ' ' * [Math]::Max(1, 24 - $name.Length)
        $lines.Add('127.0.0.1' + $padding + $name)
    }
    $lines.Add($End)
    $block = ($lines -join "`r`n")

    if (-not $clean.EndsWith("`n")) { $clean += "`r`n" }
    $updated = $clean + $block + "`r`n"

    Copy-Item -LiteralPath $HostsPath -Destination (Join-Path $env:TEMP 'hosts.accofinder.bak') -Force
    [System.IO.File]::WriteAllText($HostsPath, $updated, (New-Object System.Text.ASCIIEncoding))
    Write-Say ("Wrote {0} host names to {1}" -f $Names.Count, $HostsPath) 'Green'
    Write-Say ("Previous file saved to {0}" -f (Join-Path $env:TEMP 'hosts.accofinder.bak')) 'DarkGray'
}

function Remove-Block {
    $text = Read-HostsText
    $clean = Remove-ManagedBlock($text)
    if ($clean -eq $text) {
        Write-Say 'No managed block was present; nothing to remove.' 'Yellow'
        return
    }
    Copy-Item -LiteralPath $HostsPath -Destination (Join-Path $env:TEMP 'hosts.accofinder.bak') -Force
    [System.IO.File]::WriteAllText($HostsPath, $clean, (New-Object System.Text.ASCIIEncoding))
    Write-Say 'Removed the accofinder.test block.' 'Green'
}

if (-not ($Install -or $Remove -or $Status)) {
    Write-Say 'Usage: tools\dev-hosts.ps1 -Status | -Install | -Remove' 'Yellow'
    exit 2
}

if (($Install -or $Remove) -and -not (Test-Administrator)) {
    Write-Say 'Administrator rights are needed to edit the hosts file; opening an elevated window...' 'Yellow'
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath))
    if ($Install) { $arguments += '-Install' }
    if ($Remove) { $arguments += '-Remove' }
    Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments
    exit 0
}

if ($Status) {
    exit (Show-Status)
}

if ($Install) {
    Install-Block
    ipconfig /flushdns | Out-Null
    Write-Say 'DNS cache flushed. If a browser tab still shows the old address, close and reopen it.' 'Gray'
    exit 0
}

if ($Remove) {
    Remove-Block
    ipconfig /flushdns | Out-Null
    exit 0
}
