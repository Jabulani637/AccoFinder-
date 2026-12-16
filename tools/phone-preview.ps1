<#
  phone-preview.ps1 - run AccoFinder on this PC and open it on a phone.

  Every service in this repo normally talks to its neighbours through
  <name>.accofinder.test, which only exists because of entries in this PC's hosts
  file (create them once with tools\dev-hosts.ps1 -Install; see docs\CONVENTIONS.md).
  A phone on the same wifi has no such entries, so this script re-points the whole
  cluster at this PC's LAN address instead: one host, one port per service, so a browser
  anywhere on the network can reach it. It changes no files and no database - the new
  addresses live in this process's environment only, and the normal accofinder.test
  setup comes back the moment this window closes.

  Usage (from a terminal):
      powershell -ExecutionPolicy Bypass -File tools\phone-preview.ps1
  Or double-click tools\phone-preview.cmd

  What a phone gets: the responsive site (Find, listings, apply, profile) signed in as a
  real member, the landlord portal and the provider desk - all four services started here, so
  what a phone reads is this code rather than whatever was left running on those ports. What is
  still NOT started here: chat (:4000), notify (:3400) and staff review (:3200). Those three are
  pointed at and left dangling, which is the same defect this script used to have on the portal;
  starting them is a bigger change than a provider lane, so it stays reported rather than fixed.
  What a phone also does not
  get: "Add to Home screen". A service worker only installs on a trusted origin, and
  http://192.168.x.x is not one - that needs a real certificate, which is a separate step,
  not a missing file.

  ASCII only on purpose: Windows PowerShell 5.1 reads a file without a byte-order mark as
  ANSI, so a typed dash in a comment arrives as a quote character and the script will not
  parse.
#>

[CmdletBinding()]
param(
    [int]$WebPort = 3020,
    [int]$AccountPort = 8000,
    [int]$PortalPort = 3100,
    [int]$ProviderPort = 3300,
    [switch]$OpenFirewall,
    [switch]$CloseFirewall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ruleName = 'AccoFinder phone preview'

function Write-Step([string]$m) { Write-Host "  $m" -ForegroundColor DarkGray }
function Say([string]$m, $c = 'White') { Write-Host $m -ForegroundColor $c }

# ---------------------------------------------------------------- prerequisites

function Get-LanInterface {
    # The address on the default route is the one a phone can actually reach; a machine
    # with virtual adapters (Docker, VPN) otherwise picks the wrong interface.
    $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue |
        Sort-Object RouteMetric | Select-Object -First 1
    $candidates = Get-NetIPAddress -AddressFamily IPv4 | Where-Object {
        $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*'
    }
    $pick = $null
    if ($route) { $pick = $candidates | Where-Object { $_.ifIndex -eq $route.ifIndex } | Select-Object -First 1 }
    if (-not $pick) { $pick = $candidates | Select-Object -First 1 }
    if (-not $pick) { throw 'No LAN network address on this PC. Connect it to the wifi or LAN the phone is on, then run this again.' }
    $pick
}

function Get-LanNetworkCategory([int]$ifIndex) {
    # Windows treats a network you have not declared as your own as Public, and a Public
    # network silently drops every inbound port. That is the one thing that makes a phone
    # say "site can't be reached" while the same address works fine on this PC - so it has
    # to be checked here, because testing the port from this PC cannot detect it.
    try {
        $profile = Get-NetConnectionProfile -InterfaceIndex $ifIndex -ErrorAction SilentlyContinue
        if ($profile) { return [string] $profile.NetworkCategory }
    } catch { }
    return 'Unknown'
}

function Test-FirewallRuleOpen([int[]]$ports) {
    # Reading firewall rules needs Administrator, so a plain run gets $null back here -
    # "cannot tell", not "closed". The messages say which of the two it is.
    try {
        $rule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction Stop | Select-Object -First 1
    } catch { return $null }
    if (-not $rule) { return $false }
    if ("$($rule.Enabled)" -ne 'True' -or "$($rule.Action)" -ne 'Allow') { return $false }
    $open = @()
    foreach ($filter in (Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue)) {
        $open += ($filter.LocalPort -split ',')
    }
    foreach ($port in $ports) {
        if ($open -notcontains "$port" -and $open -notcontains 'Any') { return $false }
    }
    return $true
}

function Set-FirewallRule([int[]]$ports, [switch]$Remove) {
    # Scoped to LocalSubnet on purpose: this opens the port to the wifi network the phone is
    # already on, not to the internet. Removing the rule puts the PC back exactly as it was.
    if ($Remove) {
        $inner = "Remove-NetFirewallRule -DisplayName '$ruleName' -ErrorAction SilentlyContinue"
    } else {
        $portList = ($ports -join ',')
        $inner = "New-NetFirewallRule -DisplayName '$ruleName' -Direction Inbound -Action Allow " +
                 "-Protocol TCP -LocalPort $portList -RemoteAddress LocalSubnet -Profile Any"
    }
    $p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -PassThru -Wait `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $inner)
    if ($p.ExitCode -ne 0 -and -not $Remove) {
        Say '  The firewall prompt was cancelled or failed, so the port is still closed.' Yellow
        return $false
    }
    return $true
}

function Test-PortBusy([int]$port) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $c.Connect('127.0.0.1', $port)
        $c.Close()
        return $true
    } catch { return $false }
}

function Select-Port([int]$preferred, [string]$label) {
    if (-not (Test-PortBusy $preferred)) { return $preferred }
    for ($p = $preferred + 1; $p -lt $preferred + 20; $p++) {
        if (-not (Test-PortBusy $p)) {
            Say "  $label cannot use port $preferred - something else already holds it - so $p is used instead." Yellow
            return $p
        }
    }
    throw "No free port near $preferred for $label."
}

function Test-TcpAlive([string]$server, [int]$port, [int]$ms = 900) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient
        $r = $c.BeginConnect($server, $port, $null, $null)
        if (-not $r.AsyncWaitHandle.WaitOne($ms)) { $c.Close(); return $false }
        $c.EndConnect($r)
        $c.Close()
        return $true
    } catch { return $false }
}

Say ''
Say '  AccoFinder - phone preview' Cyan
Say '  --------------------------' DarkCyan

$lanIf = Get-LanInterface
$lanIp = $lanIf.IPAddress
Write-Step ("This PC's network address: " + $lanIp)

if (-not (Test-TcpAlive '127.0.0.1' 5433)) {
    throw 'Postgres is not listening on 127.0.0.1:5433. Start the AccoFinder database cluster first - the site cannot render a page without it.'
}
Write-Step 'Postgres: up on 127.0.0.1:5433'

$php = Get-Command php.exe -ErrorAction SilentlyContinue
if (-not $php) {
    throw 'php.exe is not on PATH, so the account service (login and sessions) cannot start.'
}
$phpExe = $php.Source
$extDir = (Split-Path -Parent $phpExe) -replace '\\', '/'
Write-Step ("PHP: " + $phpExe)

$webPort = Select-Port $WebPort 'the web service'
$acctPort = Select-Port $AccountPort 'the account service'
$portalPort = Select-Port $PortalPort 'the landlord portal'
$providerPort = Select-Port $ProviderPort 'the provider desk'
$ports = @($webPort, $acctPort, $portalPort, $providerPort)

# The firewall switches come after the ports are chosen, because a rule is written for
# those numbers. -CloseFirewall starts nothing: it only undoes.
if ($CloseFirewall) {
    Say ''
    Say ('  Removing the firewall rule "' + $ruleName + '"...') Yellow
    [void] (Set-FirewallRule $ports -Remove)
    Say '  Done. This PC no longer accepts those ports from the network.' Green
    return
}

$netCategory = Get-LanNetworkCategory $lanIf.ifIndex
$ruleOpen = Test-FirewallRuleOpen $ports
$ruleWord = 'could not be checked from a normal window'
if ($ruleOpen -eq $true) { $ruleWord = 'yes' }
elseif ($ruleOpen -eq $false) { $ruleWord = 'no' }
Write-Step ('Network profile: ' + $netCategory + '; these ports open to the network: ' + $ruleWord)

if (-not $ruleOpen) {
    Say ''
    Say ('  This PC is on a "' + $netCategory + '" network, and Windows blocks inbound ports on') Yellow
    Say  '  those unless told otherwise. If so, a phone will say "site can''t be reached" while' Yellow
    Say  '  every address below works perfectly on this PC.' Yellow
    Say  '  One command opens just these ports, only to devices already on this wifi:' Yellow
    Say  '      powershell -ExecutionPolicy Bypass -File tools\phone-preview.ps1 -OpenFirewall' Yellow
    Say  ''
    if ($OpenFirewall) {
        Say  '  A Windows permission prompt is about to appear - accept it.' Yellow
        [void] (Set-FirewallRule $ports)
        $ruleOpen = Test-FirewallRuleOpen $ports
        if ($ruleOpen) {
            Say  '  Ports are now open to this network.' Green
        } else {
            Say  '  Cannot confirm the rule from here, so if the phone still will not connect,' Yellow
            Say  '  run the -OpenFirewall line above from an Administrator window.' Yellow
        }
        Say ''
    } else {
        Say  '-CloseFirewall takes the rule away again. Starting anyway so you can test here.' DarkGray
        Say ''
    }
}

# ---------------------------------------------------------------- the LAN overlay
# Both services read CF_* from the real environment in preference to their .env file, so
# setting these here rewrites only where this PC points. The .env on disk is not touched,
# and the next ordinary run gets accofinder.test back.
#
# CF_PUBLIC_URL means "this site" to the web service and "this login page" to the account
# service, so it cannot be one value for both: it is set again immediately before each
# child starts, and Start-Process snapshots the environment at that moment.
$webUrl = 'http://' + $lanIp + ':' + $webPort
$acctUrl = 'http://' + $lanIp + ':' + $acctPort
$portalUrl = 'http://' + $lanIp + ':' + $portalPort
$providerUrl = 'http://' + $lanIp + ':' + $providerPort

$env:CF_HOST = '0.0.0.0'
$env:CF_COOKIE_DOMAIN = $lanIp
$env:CF_PLATFORM_URL = $webUrl
$env:CF_ACCOUNT = $acctUrl
$env:CF_CHAT_PUBLIC = 'http://' + $lanIp + ':4000'
# The portal used to be pointed at a hard-coded 3100 while nothing here started it, so a
# phone got a landlord side that was whatever happened to be running - or nothing. It is now
# a child of this script, on the port selected above. Its own keys are set just before it
# starts, because CF_SELF_URL means "this service" and belongs to whichever child reads it.
$env:CF_PORTAL = $portalUrl
$env:CF_STAFF = 'http://' + $lanIp + ':3200'
# The provider desk had the same defect the portal fix above describes, on 3300: pointed at
# and never started. It is a child now too, so CF_PROVIDER names the process this window owns.
# CF_PROVIDER_INTERNAL is the web service's server-side route to that same child. It has to
# follow the selected port: its default is 127.0.0.1:3300, and if Select-Port moved the desk,
# a web page calling the provider would dial a port nothing listens on.
$env:CF_PROVIDER = $providerUrl
$env:CF_PROVIDER_INTERNAL = 'http://127.0.0.1:' + $providerPort
$env:CF_NOTIFY_PUBLIC = 'http://' + $lanIp + ':3400'

$children = @()

# Child output goes here. Without a file to look at, a service that dies on launch just
# leaves a silent hidden window, and "the site did not start" tells you nothing.
$logDir = Join-Path $env:TEMP 'accofinder-phone-preview'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

try {
    # Each argument is built into its own variable first. Inside an array literal a comma
    # binds tighter than a plus, so writing '-d', 'extension_dir=' + $extDir + '/ext', '-S'
    # hands PHP 'extension_dir=' and '/ext' and '-S' as three separate arguments - the
    # server then dies at once on "Could not open input file".
    $env:CF_PORT = "$acctPort"
    $env:CF_PUBLIC_URL = $acctUrl
    $extDirArg = 'extension_dir=' + $extDir + '/ext'
    $acctBind = '0.0.0.0:' + $acctPort
    $acctArgs = @(
        '-d', $extDirArg,
        '-d', 'extension=php_pdo_pgsql.dll',
        '-d', 'extension=php_pgsql.dll',
        '-d', 'extension=php_openssl.dll',
        '-S', $acctBind,
        '-t', 'public',
        'src/Core/dev-router.php'
    )
    $acct = Start-Process -FilePath $phpExe -ArgumentList $acctArgs `
        -WorkingDirectory ($root + '\services\account') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput ($logDir + '\account.out') -RedirectStandardError ($logDir + '\account.err')
    $children += $acct
    Write-Step ('account service : pid ' + $acct.Id + ' on ' + $acctPort)

    # ---- web service (Node)
    $env:CF_PORT = "$webPort"
    $env:CF_PUBLIC_URL = $webUrl
    $web = Start-Process -FilePath 'node' -ArgumentList 'src/server.js' `
        -WorkingDirectory ($root + '\services\web') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput ($logDir + '\web.out') -RedirectStandardError ($logDir + '\web.err')
    $children += $web
    Write-Step ('web service     : pid ' + $web.Id + ' on ' + $webPort)

    $ready = $false
    for ($i = 0; $i -lt 40 -and -not $ready; $i++) {
        Start-Sleep -Milliseconds 250
        $ready = Test-TcpAlive '127.0.0.1' $webPort 400
    }
    if (-not $ready) {
        throw ('The web service did not start on port ' + $webPort + '. Its own words are in ' + ($logDir + '\web.err'))
    }
    # The login half has to be up too, or every sign-in on the phone dead-ends. Checked
    # after the web so the common failure (port taken, php missing) reads first.
    Start-Sleep -Seconds 1
    if ($acct.HasExited) {
        throw ('The account service (login and sessions) stopped straight away. Its own words are in ' + ($logDir + '\account.err'))
    }
    if (-not (Test-TcpAlive '127.0.0.1' $acctPort 900)) {
        throw ('The account service is not answering on port ' + $acctPort + ', so login would dead-end. Its own words are in ' + ($logDir + '\account.err'))
    }
    Write-Step 'account service : answering'

    # ---- landlord portal (Node)
    # The app's Landlord tools and the site's portal links both dial this process, so it
    # starts here rather than being something the developer happens to have left running:
    # a stale instance answers /api/health perfectly while every landlord route 404s.
    $env:CF_PORT = "$portalPort"
    $env:CF_SELF_URL = $portalUrl
    $env:CF_WEB = $webUrl
    $env:CF_ACCOUNT_WEB_URL = $acctUrl
    $env:CF_ACCOUNT_API = 'http://127.0.0.1:' + $acctPort
    $portal = Start-Process -FilePath 'node' -ArgumentList 'src/server.js' `
        -WorkingDirectory ($root + '\services\portal') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput ($logDir + '\portal.out') -RedirectStandardError ($logDir + '\portal.err')
    $children += $portal
    Write-Step ('portal service  : pid ' + $portal.Id + ' on ' + $portalPort)

    $portalReady = $false
    for ($i = 0; $i -lt 40 -and -not $portalReady; $i++) {
        Start-Sleep -Milliseconds 250
        $portalReady = Test-TcpAlive '127.0.0.1' $portalPort 400
    }
    if (-not $portalReady) {
        throw ('The landlord portal did not start on port ' + $portalPort + '. Its own words are in ' + ($logDir + '\portal.err'))
    }
    Write-Step 'portal service  : answering'

    # ---- provider desk (Node)
    # Same rule as the portal above: this is the process the CF_PROVIDER pointer means now, so
    # a phone tapping "Provider tools" lands on code in this repo rather than on a dead port.
    #
    # CF_INTERNAL_SECRET is deliberately NOT set here. The desk and the account service each read
    # it from their own .env, and the two files already agree; putting the value in a launcher would
    # create a third copy of it that can drift on its own.
    $env:CF_PORT = "$providerPort"
    $env:CF_PROVIDER_PUBLIC = $providerUrl
    $env:CF_ACCOUNT_INTERNAL = 'http://127.0.0.1:' + $acctPort
    # The desk learns a job's property over HTTP from the portal, never from listings SQL, so it
    # has to be pointed at the portal child started above rather than at its 127.0.0.1:3100 default.
    $env:CF_MARKET = 'http://127.0.0.1:' + $portalPort
    $env:CF_WEB_INTERNAL = 'http://127.0.0.1:' + $webPort
    $env:CF_NOTIFY = 'http://127.0.0.1:3400'
    $env:CF_CHAT = 'http://127.0.0.1:4000'
    $env:CF_ACCOUNT = $acctUrl
    $env:CF_WEB = $webUrl
    $env:CF_PORTAL = $portalUrl
    $provider = Start-Process -FilePath 'node' -ArgumentList 'src/server.js' `
        -WorkingDirectory ($root + '\services\provider') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput ($logDir + '\provider.out') -RedirectStandardError ($logDir + '\provider.err')
    $children += $provider
    Write-Step ('provider desk   : pid ' + $provider.Id + ' on ' + $providerPort)

    # /api/ready, not just an open port: the desk answers 503 there until its pool and its identity
    # client are both working, which is the difference between "started" and "usable".
    $providerReady = $false
    for ($i = 0; $i -lt 40 -and -not $providerReady; $i++) {
        Start-Sleep -Milliseconds 250
        if (Test-TcpAlive '127.0.0.1' $providerPort 400) {
            try {
                $probe = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $providerPort + '/api/ready') -UseBasicParsing -TimeoutSec 2
                $providerReady = ($probe.StatusCode -eq 200)
            } catch { $providerReady = $false }
        }
    }
    if (-not $providerReady) {
        throw ('The provider desk is not ready on port ' + $providerPort + '. Its own words are in ' + ($logDir + '\provider.err'))
    }
    Write-Step 'provider desk   : /api/ready answered'

    # The app reads its backend ports from this environment too. It has no provider screens yet -
    # apps/mobile/src/api/client.js throws on a fourth service - so this is the port for whoever
    # builds that lane next, not something the running app dials today.
    $env:EXPO_PUBLIC_CF_PROVIDER_PORT = "$providerPort"

    Say ''
    Say '  Open this on the phone (same wifi as this PC):' Green
    Say ('      http://' + $lanIp + ':' + $webPort) Green
    Say ''
    Say ('  On this PC:            http://localhost:' + $webPort) DarkGray
    Say ('  Login lives at:        http://' + $lanIp + ':' + $acctPort + '/login') DarkGray
    Say ('  Landlord portal:       http://' + $lanIp + ':' + $portalPort + '  (sign in as a landlord)') DarkGray
    Say ('  Provider desk:         http://' + $lanIp + ':' + $providerPort + '  (sign in as provider@accofinder.local)') DarkGray
    Say ''
    Say '  The first page may take a few seconds. Everything that needs a service still' DarkGray
    Say '  missing here (messages, notifications, staff review) answers "not' DarkGray
    Say '  reachable right now". That is the app behaving on its own, not a broken page.' DarkGray
    Say ''
    Say '  Press Ctrl+C to stop the four services.' Yellow
    Say ('  If a page misbehaves, the services own words are in: ' + $logDir) DarkGray
    Say ''

    $reachable = Test-TcpAlive $lanIp $webPort 1200
    if (-not $reachable -or -not (Test-FirewallRuleOpen $ports)) {
        Say '  If the phone cannot load it, Windows is the reason, not the app: this PC is on' Yellow
        Say  ('  a "' + $netCategory + '" network, which blocks inbound ports. One command fixes') Yellow
        Say  '  it for these ports only:' Yellow
        Say  '      powershell -ExecutionPolicy Bypass -File tools\phone-preview.ps1 -OpenFirewall' Yellow
        Say  ''
    }
    Say '  Sign-out goes to the login page on this PC''s address and port, because the bar now' DarkGray
    Say  '  reads the sign-in URL from the page that mounts it (shared/ui/navbar.js). If a desk' DarkGray
    Say  '  is missing from this window, its own pages still send you somewhere that answers.' DarkGray
    Say ''

    Wait-Process -Id $web.Id
} finally {
    foreach ($p in $children) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            Write-Step ('stopped pid ' + $p.Id)
        }
    }
    Say '  Phone preview stopped. Nothing on disk was changed.' DarkCyan
}
