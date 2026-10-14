#!/usr/bin/env bash
# Stage 3.4 of docs/deploy-azure.md, executed: the schema, the two application roles, and the grants,
# against the live Azure Flexible Server.
#
# Why a script instead of one long command line: every credential here has to reach the Node process
# through the environment, and a value that appears in a command line appears in chat, in the shell
# history, and in any log of the run. Sourcing the Desktop file inside the script keeps them out of
# all three. Nothing this script prints is a secret — db-apply.js prints the login *name* and the
# server it is writing to, which is exactly the confirmation worth having.
#
# Idempotent in the direction that matters: db/schema.sql is written with CREATE TABLE IF NOT EXISTS
# and CREATE INDEX IF NOT EXISTS, and --bootstrap leaves an existing role completely alone, so a
# second run after a partial failure repairs rather than duplicates.
set -uo pipefail

export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
REPO="/c/Users/hp/Desktop/ACCOFINDER"
SECRETS="/c/Users/hp/Desktop/accofinder-azure/secrets.txt"
PGHOST_FQDN="${1:-acco-postgres.postgres.database.azure.com}"
# Second argument exists for one reason: proving db/schema.sql applies top-to-bottom in a single pass
# needs a database that is genuinely empty, and the real one is only empty once. Pass a scratch name
# (Stage 3.4 of docs/deploy-azure.md uses `cfclean`) to check the file without touching `accofinder`.
DB_NAME="${2:-accofinder}"

cd "$REPO" || exit 1

set -a
# shellcheck disable=SC1090
. "$SECRETS"
set +a

export CF_DB_HOST="$PGHOST_FQDN"
export CF_DB_PORT=5432
export CF_DB_NAME="$DB_NAME"
export CF_MIGRATE_DB_USER="$AZURE_PG_ADMIN"
export CF_MIGRATE_DB_PASSWORD="$AZURE_PG_ADMIN_PASSWORD"
export CF_OWNER_DB_PASSWORD="$CF_DB_OWNER_PASSWORD"
export CF_SERVICE_DB_PASSWORD="$CF_DB_SERVICE_PASSWORD"

SCHEMAS=account,listings,applications,chat,maintenance,staff,platform,payments,notify

echo "target: $CF_MIGRATE_DB_USER@$CF_DB_HOST:$CF_DB_PORT/$CF_DB_NAME"
echo "TLS mode: ${CF_DB_SSL:-verify-full (the remote default)}"
echo

node tools/db-apply.js --allow-remote --bootstrap --create-schemas --schema "$SCHEMAS"
rc=$?
echo
echo "db-apply exit=$rc"
exit $rc
