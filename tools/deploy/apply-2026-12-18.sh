#!/usr/bin/env bash
# Stage: put the three 2026-12-18 migrations onto a live database, in order, and prove the shape.
#
# This exists because the release on `main` is now half-deployed on purpose. Six desks went out
# (account, payments, ops, staff, maps, notify) because nothing in their SQL reads a column this
# release adds. Four did not (chat, provider, portal, web), because each of them does:
#
#   chat      `chat.conversation.kind`, plus `conversation_community_listing_idx` as an upsert target
#   provider  `maintenance.request_message`, `maintenance.request_attachment`
#   portal    `applications.application.confirmed_at`, in its own SELECT lists
#   web       all three
#
# Pointing new code at a database in the old shape fails on every read of those columns, which is a
# worse outcome than waiting. So the order is: run this script, then push the four desks one at a
# time (docs/deploy-azure.md §11R has the sequence).
#
# Same reasoning as apply-schema.sh for why this is a file rather than a command line: the admin
# login has to reach Node through the environment. A value typed in a command line lands in chat,
# in the shell history, and in any log of the run. Sourcing the Desktop secrets file inside the
# script keeps it out of all three, and nothing printed below is a secret — db-apply.js names the
# login and the server it is writing to, which is the confirmation worth having.
#
# Each file is one transaction (tools/db-apply.js, the --file path), and every statement inside is
# IF [NOT] EXISTS tolerant, so re-running after a partial failure repairs rather than duplicates.
# The grants at the end of the issue-thread file are re-run by db-apply.js after each apply anyway.
set -uo pipefail

export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
REPO="/c/Users/hp/Desktop/ACCOFINDER"
SECRETS="/c/Users/hp/Desktop/accofinder-azure/secrets.txt"
PGHOST_FQDN="${1:-acco-postgres.postgres.database.azure.com}"
DB_NAME="${2:-accofinder}"

cd "$REPO" || exit 1

if [ ! -f "$SECRETS" ]; then
  echo "refused: $SECRETS not found. This script reads the admin login from that file and nowhere else." >&2
  exit 1
fi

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

echo "target: $CF_MIGRATE_DB_USER@$CF_DB_HOST:$CF_DB_PORT/$DB_NAME"
echo "TLS mode: ${CF_DB_SSL:-verify-full (the remote default)}"
echo

for migration in 2026-12-18-acceptance-confirmed 2026-12-18-community-group 2026-12-18-issue-thread; do
  echo "--- db/migrations/$migration.sql"
  node tools/db-apply.js --allow-remote --file "db/migrations/$migration.sql"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo
    echo "STOPPED: $migration exited $rc. Nothing after it ran, and a failed file rolls back whole." >&2
    echo "The four desks on main that read these columns stay undeployed until this exits 0." >&2
    exit "$rc"
  fi
done

echo
echo "--- all three applied; re-checking the tracked schema against the live database"
node tools/db-apply.js --allow-remote --check \
  --schema account,listings,applications,chat,maintenance,staff,platform,payments,notify
rc=$?
echo
echo "table check exit=$rc — 0 means every TABLE named in db/schema.sql exists on this server."
echo "It stops there: tools/db-apply.js --check compares table names from information_schema.tables, so it"
echo "cannot see the two columns and five indexes this release adds. The next command reads those."
if [ "$rc" -ne 0 ]; then
  echo "STOPPED: the table-level check failed, so the shapes do not match. Do not push the four desks." >&2
  exit "$rc"
fi

node tools/deploy/verify-2026-12-18.mjs --azure --post
rc=$?
echo
echo "structure check exit=$rc — 0 means applications.application.confirmed_at, chat.conversation.kind,"
echo "the community partial-unique index, both maintenance tables with their identity sequences, the"
echo "CHECKs, the foreign keys and every acco_service grant are present and shaped as written."
echo "That is the gate the four desks wait on."
echo "Only now: push chat, then provider, then portal, then web (one push each, health check between)."
exit "$rc"
