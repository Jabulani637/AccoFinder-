<#
  Starts the AccoFinder mobile app so a phone on the same wifi can open it.

  The app is an Expo (React Native) project in apps\mobile. A phone runs it through the
  free "Expo Go" app, which loads the JavaScript from this PC over the network - so this
  script's job is to prove the three things Expo Go needs are actually true, instead of
  letting the phone sit on a spinner:

    1. the three backend services the app talks to are answering FROM THE PHONE'S SIDE
       (an address that only answers on 127.0.0.1 is useless to a phone);
    2. this PC has a LAN address the phone can reach;
    3. Windows is letting inbound traffic reach port 8081.

  The services it looks for are the platform's own (web 3020, account 8000, portal 3100) -
  the same processes a browser on this PC uses. The portal is the landlord side: without it
  the app's Landlord tools have nothing to read, and a phone finds that out by showing an
  error rather than by this script saying so first. Whatever ports it is given, it hands
  them to the app through EXPO_PUBLIC_CF_* before starting the dev server, so the app dials
  the deployment it was launched against instead of a hard-coded pair. That is what keeps
  the app one interface to one platform rather than a second copy of it.

  Nothing here publishes anything to the internet. Scope is the local subnet only, and
  the firewall change is a separate, explicitly-accepted step (-OpenFirewall), because it
  is a machine-level setting.

  .\tools\app-preview.ps1                 start the dev server and print the URL
  .\tools\app-preview.ps1 -CheckOnly      run the three checks, start nothing
  .\tools\app-preview.ps1 -WebPort 3021 -AccountPort 8001 -PortalPort 3101
                                          a LAN set started by tools\phone-preview.ps1
  .\tools\app-preview.ps1 -OpenFirewall   ask Windows once to open 8081 to this network
  .\tools\app-preview.ps1 -CloseFirewall  remove that rule
#>
[CmdletBinding()]
param(
    [int]$ExpoPort = 8081,
    [int]$WebPort = 3020,
    [int]$AccountPort = 8000,
    [int]$PortalPort = 3100,
    [switch]$CheckOnly,
    [switch]$OpenFirewall,
    [switch]$CloseFirewall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$appDir = Join-Path $root 'apps\mobile'
$ruleName = 'AccoFinder app preview'

function Say([string]$m, $c = 'White') { Write-Host $m -ForegroundColor $c }
function Step([string]$m) { Write-Host "  $m" -ForegroundColor DarkGray }

function Get-LanInterface {
    # The address on the default route is the one a phone can reach. Picking the first
    # IPv4 instead hands out a Docker or VPN adapter address on machines that have one.
    $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Sort-Object RouteMetric | Select-Object -First 1
    $candidates = Get-NetIPAddress -AddressFamily IPv4 | Where-Object {
        $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*'
    }
    $pick = $null
    if ($route) { $pick = $candidates | Where-Object { $_.ifIndex -eq $route.ifIndex } | Select-Object -First 1 }
    if (-not $pick) { $pick = $candidates | Select-Object -First 1 }
    if (-not $pick) { throw 'This PC has no LAN address. Join it to the same wifi as the phone first.' }
    $pick
}

function Test-Service([string]$name, [int]$port, [string]$lanIp) {
    # Two different questions, and only the second one matters to a phone:
    #   is a service running here        - a PC can answer that;
    #   can the phone reach it          - only if it bound this machine's LAN address.
    # A dev instance started by hand on 127.0.0.1 passes the first and fails the second,
    # which is exactly the case that leaves a phone browsing but never signing in.
    $answering = $false
    try {
        $response = Invoke-WebRequest -Uri ("http://127.0.0.1:$port/api/health") -UseBasicParsing -TimeoutSec 2
        $answering = $response.StatusCode -lt 300
    } catch { }
    if (-not $answering) {
        Say ("    {0,-8} port {1}  ->  nothing running here" -f $name, $port) Yellow
        return 'off'
    }
    try {
        $phone = Invoke-WebRequest -Uri ("http://${lanIp}:$port/api/health") -UseBasicParsing -TimeoutSec 2
        if ($phone.StatusCode -lt 300) {
            Say ("    {0,-8} http://{1}:{2}  ->  answering, and reachable from the wifi" -f $name, $lanIp, $port) Green
            return 'lan'
        }
    } catch { }
    Say ("    {0,-8} port {1} is running but bound to 127.0.0.1 only, so a phone cannot reach it" -f $name, $port) Yellow
    'loopback'
}

function Test-FirewallRuleOpen([int[]]$ports) {
    try {
        $rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction Stop | Select-Object -First 1
        if (-not $rule -or $rule.Enabled -ne 'True' -or $rule.Action -ne 'Allow') { return $false }
        $allowed = @()
        foreach ($filter in (Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue)) {
            $allowed += $filter.LocalPort
        }
        foreach ($port in $ports) { if ($allowed -notcontains [string] $port) { return $false } }
        return $true
    } catch { return $false }
}

function Set-FirewallRule([int[]]$ports, [switch]$Remove) {
    # LocalSubnet, not Any: the phone is on the wifi, and this must not expose the port
    # to the internet. Needs Administrator, which is why it is its own accepted step.
    if ($Remove) {
        $inner = "Remove-NetFirewallRule -DisplayName '$ruleName' -ErrorAction SilentlyContinue"
    } else {
        $portList = ($ports -join ',')
        $inner = "New-NetFirewallRule -DisplayName '$ruleName' -Direction Inbound -Action Allow " +
                 "-Protocol TCP -LocalPort $portList -RemoteAddress LocalSubnet -Profile Any"
    }
    try {
        Start-Process powershell -Verb RunAs -Wait -ArgumentList @('-NoProfile', '-Command', $inner)
        return $true
    } catch {
        return $false
    }
}

# ------------------------------------------------------------------ firewall modes

# The phone loads its JavaScript from the dev server and then dials the services itself, so
# the rule has to cover every port the app reaches - not just 8081. LocalSubnet still bounds
# it to devices already on this wifi.
$dialPorts = @($ExpoPort, $WebPort, $AccountPort, $PortalPort)

if ($CloseFirewall) {
    Say '  Removing the firewall rule "AccoFinder app preview"...' Yellow
    [void] (Set-FirewallRule $dialPorts -Remove)
    Say '  Done. The phone can no longer reach the dev server or the services.' Green
    return
}
if ($OpenFirewall) {
    Say "  A blue User Account Control box will ask for permission once." Yellow
    [void] (Set-FirewallRule $dialPorts)
    if (Test-FirewallRuleOpen $dialPorts) {
        Say ("  Ports {0} are now open to devices on this network." -f ($dialPorts -join ', ')) Green
    } else {
        Say  '  Still closed. If you pressed No on the prompt, run this again and accept it.' Red
    }
    return
}

# ----------------------------------------------------------------------- checks

Say ''
Say '  AccoFinder - mobile app preview' Cyan
Say '  ===============================' DarkGray
Say ''

if (-not (Test-Path (Join-Path $appDir 'package.json'))) {
    throw "The app is not at $appDir. Run this script from the repository."
}

Say '  1. This PC on the network' White
$lan = Get-LanInterface
Say ("    {0}  ({1})" -f $lan.IPAddress, $lan.InterfaceAlias) Green
$category = 'Unknown'
try {
    $profile = Get-NetConnectionProfile -InterfaceIndex $lan.ifIndex -ErrorAction SilentlyContinue
    if ($profile) { $category = [string] $profile.NetworkCategory }
} catch { }
if ($category -eq 'Public') {
    # A Public profile drops every inbound port, so the phone fails while this PC is fine
    # and no test from this PC can detect it.
    Say "    This network is set to Public, so Windows blocks inbound connections." Yellow
    Say  '    Set it to Private: Settings > Network & internet > (this network) > Private network' Yellow
}

Say '  2. Backend services the app reads' White
Step ('the platform listens on ' + $WebPort + ' (web), ' + $AccountPort + ' (account), ' + $PortalPort + ' (portal)')
$webState = Test-Service 'web' $WebPort $lan.IPAddress
$accountState = Test-Service 'account' $AccountPort $lan.IPAddress
$portalState = Test-Service 'portal' $PortalPort $lan.IPAddress
if ($webState -eq 'off') {
    Step 'No listings without it. Start the site with: tools\phone-preview.cmd'
}
if ($accountState -ne 'lan') {
    Step 'Without it reachable from the wifi you can browse but not sign in or apply.'
    Step 'tools\phone-preview.cmd starts a set bound to the LAN, then pass its ports here:'
    Step ('  .\tools\app-preview.ps1 -WebPort <port> -AccountPort <port> -PortalPort <port>')
}
if ($portalState -ne 'lan') {
    Step 'Landlord tools (portfolio, unit dates, applications) read the portal. Without it the'
    Step 'app shows its offline strip instead of a portfolio.'
} else {
    # /api/health only says "a portal process is answering". A portal started before the
    # landlord routes existed answers it perfectly while every landlord call 404s, so the
    # phone would fail with no explanation. 401 is the good answer: the route is there and
    # the portal is refusing an anonymous caller, which is the one session rule it has.
    $gate = 0
    try {
        $probe = Invoke-WebRequest -Uri ("http://127.0.0.1:$PortalPort/api/dashboard") -UseBasicParsing -TimeoutSec 2 -Headers @{ Accept = 'application/json'; 'X-Requested-With' = 'fetch' } -ErrorAction Stop
        $gate = $probe.StatusCode
    } catch {
        if ($_.Exception.Response) { $gate = [int] $_.Exception.Response.StatusCode }
    }
    if ($gate -eq 401 -or $gate -eq 200) {
        Step ('portal knows the landlord routes (an anonymous /api/dashboard answers ' + $gate + ')')
    } else {
        Say ("    portal on port $PortalPort answers /api/dashboard with $gate, not 401") Yellow
        Say  '    That process is older than the landlord screens, so the app cannot read a' Yellow
        Say  '    portfolio from it. tools\phone-preview.cmd starts one from this code.' Yellow
    }
}

Say '  3. Windows firewall for the ports the app dials' White
$open = Test-FirewallRuleOpen $dialPorts
if ($open) {
    Say ("    Ports {0} are open to this network." -f ($dialPorts -join ', ')) Green
} else {
    Say ("    At least one of {0} is closed to the phone." -f ($dialPorts -join ', ')) Yellow
    Say  '    Open them with:' Yellow
    Say  "      powershell -ExecutionPolicy Bypass -File tools\app-preview.ps1 -OpenFirewall" DarkGray
    Say  '    (or double-click tools\app-preview-firewall.cmd)' DarkGray
}

if ($CheckOnly) {
    Say ''
    Say '  Checks only - nothing was started.' Cyan
    return
}

# ------------------------------------------------------------------------ start

Say '  Telling the app which deployment to dial' Cyan
# The app's own defaults are the platform's ports (web 3020, account 8000). This is where a
# launch says otherwise, so the numbers live in one place - here - rather than in the app's
# source, where a second pair once made the phone a second deployment of its own.
$env:EXPO_PUBLIC_CF_WEB_PORT = "$WebPort"
$env:EXPO_PUBLIC_CF_ACCOUNT_PORT = "$AccountPort"
$env:EXPO_PUBLIC_CF_PORTAL_PORT = "$PortalPort"
# A listing link the app shares should be the same URL the website calls canonical for that
# listing. On a LAN preview that is this address; a hosted deployment passes its own domain
# here and the app changes nothing.
$env:EXPO_PUBLIC_CF_PUBLIC_URL = 'http://' + $lan.IPAddress + ':' + $WebPort
Say ("    web :{0}   account :{1}   portal :{2}   links -> {3}" -f $WebPort, $AccountPort, $PortalPort, $env:EXPO_PUBLIC_CF_PUBLIC_URL) DarkGray
Say ''
Say ("  Starting the Expo dev server on port {0}. Press Ctrl+C to stop." -f $ExpoPort) Cyan
Say ("  On the phone: install the free app Expo Go, then open {0}" -f ("http://{0}:{1}" -f $lan.IPAddress, $ExpoPort)) White
Say '  If Expo Go shows a QR code instead, scan it with the phone camera.' DarkGray
Say ''

Push-Location $appDir
try {
    & npx expo start --port $ExpoPort --lan
} finally {
    Pop-Location
}
