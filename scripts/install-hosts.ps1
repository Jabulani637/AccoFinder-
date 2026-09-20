# AccoFinder — one-time hosts file setup (RUN AS ADMINISTRATOR)
# Maps the platform subdomains to this PC so http://accofinder.localhost works in the browser.
$entries = @(
  "127.0.0.1 accofinder.localhost www.accofinder.localhost account.accofinder.localhost chat.accofinder.localhost portal.accofinder.localhost staff.accofinder.localhost # ACCOFINDER"
)
$path = "$env:SystemRoot\System32\drivers\etc\hosts"
$cur = Get-Content $path -Raw
if ($cur -match "# ACCOFINDER") { Write-Host "AccoFinder hosts entries already present - nothing to do."; pause; exit }
Add-Content -Path $path -Value "`r`n$entries"
Write-Host "Added AccoFinder subdomains to hosts file."
ipconfig /flushdns | Out-Null
pause
