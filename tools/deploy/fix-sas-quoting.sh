#!/usr/bin/env bash
# Repairs one line of the Desktop secrets file, and proves why it needed repairing.
#
# The container SAS is written as `KEY=value`. That is correct for every other line here, and wrong
# for this one: a SAS is a query string, so its value is full of `&`, and bash does not treat an
# unquoted `&` as text — `CF_AZURE_BLOB_SAS=sv=2021-06-08&ss=b&sp=rcwd` parses as "assign
# CF_AZURE_BLOB_SAS=sv=2021-06-08", then background it, then run `ss=b`, then background that. The
# assignment happens in a subshell, so the parent shell never sees the variable at all, and every
# script that sources this file then dies on `CF_AZURE_BLOB_SAS: unbound variable` — which is a
# misleading message for "the value needed quoting".
#
# Nothing here prints the value. Length and the two substrings the portal reads are enough to know the
# line is intact.
set -uo pipefail
SECRETS="/c/Users/hp/Desktop/accofinder-azure/secrets.txt"

before="$(grep -c "^CF_AZURE_BLOB_SAS='" "$SECRETS")"
if [ "$before" -eq 1 ]; then
  echo "already quoted"
else
  # Only rewrite an unquoted line; never touch a value that is already quoted or absent.
  if grep -q "^CF_AZURE_BLOB_SAS=[^']" "$SECRETS"; then
    sed -i "s/^\(CF_AZURE_BLOB_SAS=\)\(.*\)$/\1'\2'/" "$SECRETS"
    echo "quoted the CF_AZURE_BLOB_SAS line in place"
  else
    echo "no unquoted CF_AZURE_BLOB_SAS line found — nothing to do"
    exit 1
  fi
fi

echo "--- proof, by sourcing it the way the apply script does ---"
(
  set -a; . "$SECRETS"; set +a
  v="${CF_AZURE_BLOB_SAS-<UNSET>}"
  echo "length: ${#v}"
  case "$v" in *'&'*) echo "contains the ampersands a query string needs: yes";; *) echo "NO ampersands — the line is still broken";; esac
  case "$v" in *sp=rcwd*) echo "sp=rcwd: yes";; *) echo "sp=rcwd: no";; esac
  case "$v" in *sr=c*)   echo "sr=c: yes";; *) echo "sr=c: no";; esac
  case "$v" in *si=accofinder-rw*) echo "bound to the stored policy: yes";; *) echo "not bound to the policy";; esac
  case "$v" in *"'"*) echo "WARNING: a quote character inside the value";; esac
)
