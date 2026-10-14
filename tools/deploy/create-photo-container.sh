#!/usr/bin/env bash
# Stage 4.1 and 4.2 of docs/deploy-azure.md, executed: the photo container, its stored access
# policy, and the container SAS.
#
# Secrets rule that shapes this script: the SAS is a credential, so it is never printed. The
# account connection string is captured into the environment by command substitution (the shell
# does not echo substitutions), and the SAS is appended straight to the Desktop secrets file. The
# log this script writes therefore says only that things happened, plus lengths — never values.
#
# Re-running is safe: the container and policy creation are idempotent-ish (a second create returns
# "already exists" and the script keeps going), and the SAS step is skipped when the file already
# has a CF_AZURE_BLOB_SAS line, so a rerun cannot silently replace a live credential.
set -uo pipefail

export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"

RG=AccoFinder
ACCT=accofinderstore
CONT=accophotos
POLICY=accofinder-rw
SECRETS="/c/Users/hp/Desktop/accofinder-azure/secrets.txt"
LOG="/c/Users/hp/Desktop/accofinder-azure/create-container.log"

{
  echo "--- loading account key from Azure (value not printed)"
  CS="$(az storage account show-connection-string -g "$RG" -n "$ACCT" -o tsv)"
  if [ -z "$CS" ]; then echo "FATAL: no connection string"; exit 1; fi
  export AZURE_STORAGE_CONNECTION_STRING="$CS"

  echo "--- container $CONT, public read for blobs"
  az storage container create -n "$CONT" --public-access blob --output table || \
    az storage container exists -n "$CONT" --query "exists" -o tsv

  echo "--- stored access policy $POLICY (rcwd, 2 years) — this is what makes the SAS revocable"
  START="$(date -u -d '-1 hour' +%Y-%m-%dT%H:%MZ)"
  EXPIRY="$(date -u -d '+2 years' +%Y-%m-%dT%H:%MZ)"
  echo "policy window: $START .. $EXPIRY"
  az storage container policy create --container-name "$CONT" --name "$POLICY" \
    --start "$START" --expiry "$EXPIRY" --permissions rcwd --output table

  echo "--- container SAS"
  if grep -q '^CF_AZURE_BLOB_SAS=' "$SECRETS"; then
    echo "SKIPPED: CF_AZURE_BLOB_SAS is already in the secrets file. Delete that line to reissue."
  else
# The command is `generate-sas`, not the `sas create` that docs/deploy-azure.md stage 4.2 shows: in
# az 2.91 the latter does not exist ("'sas' is misspelled or not recognized"), and the real command
# takes no --services/--resource-types at all — a container SAS is always sr=c. --expiry/--start are
# deliberately absent: the referenced policy supplies the window, and the CLI warns that passing both
# is wrong. --https-only pins spr=https, which is the only scheme the public base URL uses anyway.
    SAS="$(az storage container generate-sas --name "$CONT" --permissions rcwd \
             --policy-name "$POLICY" --https-only --auth-mode key --output tsv)"
    if [ -z "$SAS" ]; then echo "FATAL: empty SAS"; exit 1; fi
    # Quoted on purpose, and unlike every other line in that file. A SAS is a query string, so its
    # value is full of `&`, and an unquoted `KEY=sv=…&sp=rcwd&…` line makes bash *background* the
    # assignment instead of setting it: the variable never reaches the sourcing shell, and the apply
    # script dies on `CF_AZURE_BLOB_SAS: unbound variable` — a message that describes nothing about the
    # real cause. Single quotes are safe here because a signature is base64, which has no apostrophe.
    echo "CF_AZURE_BLOB_SAS='$SAS'" >> "$SECRETS"
    echo "written: $SECRETS (length ${#SAS})"
    # Shape check only. The app reads exactly two things out of this string, and both are verifiable
    # without revealing it.
    case "$SAS" in *sp=rcwd*) echo "shape: sp=rcwd yes";; *) echo "shape: sp=rcwd NO";; esac
    case "$SAS" in *sr=c*)   echo "shape: sr=c yes";;   *) echo "shape: sr=c NO";;   esac
    case "$SAS" in *si=accofinder-rw*) echo "shape: bound to the policy yes";; *) echo "shape: NOT bound to the policy";; esac
  fi

  echo "--- verification"
  az storage container show -n "$CONT" --query "properties.publicAccess" -o tsv
  az storage container policy list -n "$CONT" --query "[].id" -o tsv
  echo "--- done"
} >> "$LOG" 2>&1

echo "exit=$? (log: $LOG)"
