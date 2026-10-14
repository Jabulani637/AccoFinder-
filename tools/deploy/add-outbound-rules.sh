#!/usr/bin/env bash
# Stage 6.5 — the last Postgres firewall rule set: the App Service OUTBOUND pool.
#
# Why this is a script and not one command: a Linux App Service plan does not have a single outbound
# IP. It has a pool (measured: thirteen addresses on acco-basic), and the address chosen is per
# connection. A rule for "the outbound IP" — singular, as the portal field is labelled — lets some
# database connections through and silently refuses the rest, which looks like an intermittent
# outage rather than a firewall. So: read the pool from every app, take the union, one rule per
# address, and re-running this is safe because existing rules are matched by name.
#
# Run from the repository root, in Git Bash, with the CLI on PATH:
#   export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
#   bash tools/deploy/add-outbound-rules.sh
set -uo pipefail

RG=AccoFinder
SERVER=acco-postgres
APPS=(acco-account acco-web acco-portal acco-staff acco-provider acco-notify acco-pay acco-chat acco-maps)

command -v az >/dev/null || { echo "az is not on PATH — export the CLI2\\wbin directory first"; exit 1; }

echo "=== reading the outbound pool from each app ==="
declare -A seen=()
for app in "${APPS[@]}"; do
  raw="$(az webapp show -g "$RG" -n "$app" --query outboundIpAddresses -o tsv 2>/dev/null)"
  if [ -z "$raw" ]; then echo " $app: no answer (missing app?)"; continue; fi
  n=0
  IFS=',' read -ra ips <<< "$raw"
  for ip in "${ips[@]}"; do
    ip="$(echo "$ip" | tr -d '[:space:]')"
    [ -n "$ip" ] || continue
    n=$((n+1))
    seen[$ip]=1
  done
  echo " $app: $n address(es)"
done

mapfile -t UNIQUE < <(printf '%s\n' "${!seen[@]}" | sort -t. -k1,1n -k2,2n -k3,3n -k4,4n)
echo
echo "=== union: ${#UNIQUE[@]} distinct outbound address(es) ==="
printf ' %s\n' "${UNIQUE[@]}"

echo
echo "=== existing rules on $SERVER ==="
# The server is `--server-name/-s` here and the RULE is `--name`: `-n` is not the server in this
# command group, so passing `-n acco-postgres --rule-name x` puts the server name in the rule's slot
# and then complains that no server was given.
existing="$(az postgres flexible-server firewall-rule list -g "$RG" --server-name "$SERVER" \
              --query "[].name" -o tsv 2>/dev/null | tr '\t' '\n')"
echo "${existing:-none}"

echo
echo "=== applying ==="
added=0 skipped=0
for ip in "${UNIQUE[@]}"; do
  name="acco-apps-$(echo "$ip" | tr '.' '-')"
  if echo "$existing" | grep -qx "$name"; then
    skipped=$((skipped+1))
    continue
  fi
  # start == end: a single address, not a range. A range that happens to cover the pool also covers
  # addresses belonging to other tenants' apps, and there is no reason to accept those.
  if az postgres flexible-server firewall-rule create -g "$RG" --server-name "$SERVER" \
       --name "$name" --start-ip-address "$ip" --end-ip-address "$ip" --output none; then
    echo " + $name  ($ip)"
    added=$((added+1))
  else
    echo " ! $name FAILED for $ip"
  fi
done

echo
echo "added: $added   already present: $skipped   total in union: ${#UNIQUE[@]}"
echo "readback:"
az postgres flexible-server firewall-rule list -g "$RG" --server-name "$SERVER" \
  --query "[].{rule:name,range:[startIpAddress,endIpAddress]}" -o table

echo
echo "Caveat worth writing down: this pool belongs to the App Service *stamp*, not to your plan. It"
echo "changes if the plan is scaled out or moved, and Azure does not announce it. If the apps one day"
echo "start timing out on the database with no deploy in between, re-run this script before reading"
echo "the application logs — the rules are the first suspect, not the code."
