# AccoFinder — one-time database provisioning against local PostgreSQL (port 5433, user postgres)
# Requires: C:\Program Files\PostgreSQL\18\bin\psql.exe (auto-detected), postgres password "postgres".
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$psql = "C:\Program Files\PostgreSQL\18\bin\psql.exe"
if (-not (Test-Path $psql)) { $psql = (Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\psql.exe" | Select-Object -First 1).FullName }
$env:PGPASSWORD = "postgres"
$common = @("-h","127.0.0.1","-p","5433","-U","postgres","-v","ON_ERROR_STOP=1")

Write-Host "== creating database accofinder"
& $psql @common -d postgres -c "CREATE DATABASE accofinder" 2>$null
if ($LASTEXITCODE -ne 0) { Write-Host "   (already exists)" }

Write-Host "== creating app roles"
& $psql @common -d postgres -c "DO `$`$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='acco_owner') THEN CREATE ROLE acco_owner LOGIN PASSWORD 'acco_owner_dev'; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='acco_service') THEN CREATE ROLE acco_service LOGIN PASSWORD 'acco_service_dev'; END IF; END `$`$"

Write-Host "== applying schema"
& $psql @common -d accofinder -f (Join-Path $root "db\schema.sql")

Write-Host "== seeding taxonomy"
python (Join-Path $root "scripts\gen-taxonomy-sql.py")
& $psql @common -d accofinder -f (Join-Path $root "db\seeds\taxonomy.sql")

Write-Host "== granting per-service permissions (independent schemas, shared read-only identity)"
$grants = @"
GRANT USAGE, CREATE ON SCHEMA account, listings, applications, chat, maintenance, staff, platform TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA account, listings, applications, chat, maintenance, staff, platform TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA account, listings, applications, chat, maintenance, staff, platform TO acco_owner;
GRANT USAGE ON SCHEMA account, listings, applications, chat, maintenance, staff, platform TO acco_service;
GRANT SELECT ON ALL TABLES IN SCHEMA account TO acco_service;
GRANT DELETE ON account.sessions TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA listings, applications, chat, maintenance, staff, platform TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA listings, applications, chat, maintenance, staff, platform TO acco_service;
-- A tenant's identity record is readable by services/account and by nobody else:
-- created after the blanket SELECT above, so acco_service holds no right on them.
GRANT ALL PRIVILEGES ON account.tenant_profiles, account.profile_shares TO acco_owner;
REVOKE ALL ON account.tenant_profiles, account.profile_shares FROM acco_service;
"@
$grants | & $psql @common -d accofinder

Write-Host "`nDatabase ready." -ForegroundColor Green
