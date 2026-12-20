#!/usr/bin/env bash
# Stage: answer "did the SQL migrations land on production?" with a read of the live catalogue.
#
# Why a script rather than a command line, exactly as apply-2026-12-18.sh argues: the admin login has to
# reach Node through the environment, and a value typed on a command line lands in chat, in the shell
# history, and in any log of the run. Sourcing the Desktop secrets file *inside* this file keeps it out of
# all three. Nothing printed below is a credential — the verifier names the database and the role it
# connected as, which is the confirmation worth having, and it prints object names when something is
# absent, which is the finding.
#
# Why this exists at all. `db/migrations/` has no ledger table, so there is nothing in the database that
# records that a file was played. The only honest answer is to compare the catalogue with the DDL the
# repository says should be there, which is what tools/verify-production-schema.mjs does. It opens one
# READ ONLY transaction and issues no statement that can write, so unlike db-apply.js this needs no
# --allow-remote and cannot alter anything. It also cannot be run by the assistant on this machine: the
# same file this script sources is unreadable here by policy, which is the correct outcome for a
# production administrator login.
#
# Reading the result:
#   exit 0  every expected object is present in the schema the DDL names       -> migrations landed
#   exit 1  objects are absent, listed by file                                 -> the gap to fix, by name
#   exit 2  the tool could not read at all (login, TLS, firewall)              -> NOT a missing migration
# The third one is separate on purpose. A failed read looks exactly like an empty database from the
# outside, and this estate has both a firewall rule per client IP and an Enforce-password toggle, so a
# refused connection is the common case rather than the exotic one.
#
# Run it from anywhere:
#   bash tools/deploy/verify-schema-2026-12-20.sh
#   bash tools/deploy/verify-schema-2026-12-20.sh acco-postgres.postgres.database.azure.com accofinder
set -uo pipefail

REPO="/c/Users/hp/Desktop/ACCOFINDER"
SECRETS="/c/Users/hp/Desktop/accofinder-azure/secrets.txt"
PGHOST_FQDN="${1:-acco-postgres.postgres.database.azure.com}"
DB_NAME="${2:-accofinder}"

cd "$REPO" || exit 2

if [ ! -f "$SECRETS" ]; then
  echo "refused: $SECRETS not found. This script reads the admin login from that file and nowhere else." >&2
  exit 2
fi

set -a
# shellcheck disable=SC1090
. "$SECRETS"
set +a

export CF_DB_HOST="$PGHOST_FQDN"
export CF_DB_PORT=5432
export CF_DB_NAME="$DB_NAME"
export CF_MIGRATE_DB_USER="${AZURE_PG_ADMIN:-acco_admin}"
export CF_MIGRATE_DB_PASSWORD="$AZURE_PG_ADMIN_PASSWORD"

echo "target: $CF_MIGRATE_DB_USER@$CF_DB_HOST:$CF_DB_PORT/$DB_NAME"
echo "TLS mode: verify-full (the remote default; a loopback host is the only one read without TLS)"
echo "scope:  read-only catalogue comparison, 20 committed forward migrations plus db/schema.sql"
echo

node tools/verify-production-schema.mjs --show-sql
rc=$?
echo
case "$rc" in
  0) echo "exit 0 — every object the committed DDL creates is present on this server, in the schema the DDL names." ;;
  1) echo "exit 1 — the objects listed above are absent. Fix them by name; do not re-push code to answer a schema question." ;;
  2) echo "exit 2 — nothing was concluded: the read itself failed. Check the login, then this machine's address against the server's firewall rules (docs/deploy-azure.md)." ;;
  *) echo "exit $rc — unexpected." ;;
esac
exit "$rc"
