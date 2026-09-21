# AccoFinder — stop every service by port
foreach ($p in 80, 8000, 4000, 3020, 3100, 3200, 3300, 3400, 3500) {
  $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -in @('node','php','python','Python')) {
      Write-Host ("stopping {0} (pid {1}, port {2})" -f $proc.ProcessName, $proc.Id, $p)
      Stop-Process -Id $proc.Id -Force
    }
  }
}
Write-Host "done." -ForegroundColor Green
