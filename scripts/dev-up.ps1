# AccoFinder — start every service: gateway :80, account :8000, chat :4000, web :3020,
# portal :3100, staff :3200, provider :3300, notify :3400, payments :3500
$root = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $root "logs"; New-Item -ItemType Directory -Force -Path $logs | Out-Null

function Start-Svc($name, $exe, $args, $wd) {
  Write-Host ("starting {0} ..." -f $name) -ForegroundColor Cyan
  Start-Process -FilePath $exe -ArgumentList $args -WorkingDirectory $wd `
    -WindowStyle Minimized -RedirectStandardError (Join-Path $logs "$name.log")
}

Start-Svc "account" "C:\php-8.5\php.exe" "-S 127.0.0.1:8000 -t public src/Core/dev-router.php" (Join-Path $root "services\account")
Start-Svc "chat"    "python" "-m uvicorn app.main:app --host 127.0.0.1 --port 4000" (Join-Path $root "services\chat")
Start-Svc "web"     "node" "src/server.js" (Join-Path $root "services\web")
Start-Svc "portal"  "node" "src/server.js" (Join-Path $root "services\portal")
Start-Svc "staff"   "node" "src/server.js" (Join-Path $root "services\staff")
Start-Svc "provider" "node" "src/server.js" (Join-Path $root "services\provider")
Start-Svc "notify"   "node" "src/server.js" (Join-Path $root "services\notify")
Start-Svc "payments" "node" "src/server.js" (Join-Path $root "services\payments")
Start-Svc "gateway"  "node" "src/Gateway.js" (Join-Path $root "services\gateway")

Write-Host "`nAccoFinder is up: http://accofinder.localhost  (stop: scripts\dev-down.ps1)" -ForegroundColor Green
