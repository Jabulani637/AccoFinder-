#!/usr/bin/env bash
# Stage 7, OIDC path — give GitHub Actions a way to deploy that involves no secret at all.
#
# Why this file exists instead of publish profiles: App Service would not hand them out.
# `publishingcredentials/list` returns userName="REDACTED" for all nine apps and the Kudu endpoint
# answers 401, because `ftp=false` and the `scmApi` policy does not exist on these apps — the
# platform's modern default, which is a statement that long-lived deployment passwords are not the
# intended way in. Turning that default back on to make nine permanent secrets is the option I would
# not pick for you, so this creates the alternative:
#
#   an app registration whose only credential is a *trust* on GitHub's OIDC token.
#
# What that buys, concretely: nothing to paste into GitHub's Secrets tab, nothing that expires or
# gets committed by accident, and the trust is narrowed to runs from this repository's `production`
# environment — a fork or another repo of yours cannot use it.
#
# The three values this prints (client id, tenant id, subscription id) are identifiers, not
# secrets; they go in GitHub's *Variables* tab and appear in the workflow logs by design.
#
#   export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
#   bash tools/deploy/setup-oidc.sh
set -uo pipefail

RG=AccoFinder
# Read, never written down. This line used to carry a literal subscription id from an earlier project,
# and every scope, role definition and `AZURE_SUBSCRIPTION_ID` line below is built from it: run as it was,
# the script creates a real app registration and a real federation in the tenant (both tenant-level, so
# nothing complains) and then grants roles against a subscription the estate does not live in. Measured
# 2026-12-15: no `acco*` app registration exists in this tenant and the only role assignment at the
# subscription, the resource group, `acco-web-588`, `acco-account-588` and `accoacr588` is one human Owner
# — which is the whole reason a pipeline run would authenticate and then be able to do nothing.
SUB="$(az account show --query id -o tsv)"
[ -n "$SUB" ] || { echo "az has no active subscription — run 'az account set' first"; exit 1; }
REPO="Jabulani637/AccoFinder-"          # the remote in `git remote -v`, exactly
# The two numbers GitHub puts into every OIDC subject for this repository. They are not secrets and
# they are not configurable: `GET /repos/Jabulani637/AccoFinder-` answers `.id` for the second one and
# `GET /users/Jabulani637` answers `.id` for the first. Stage 7.5's incident note says why the script
# needs them rather than only the names.
OWNER_ID="${OWNER_ID:-261686475}"
REPO_ID="${REPO_ID:-1417730331}"
OUT="$USERPROFILE/Desktop/accofinder-azure"
SP_NAME=accofinder-deploy

command -v az >/dev/null || { echo "az is not on PATH"; exit 1; }
mkdir -p "$OUT"

echo "=== 1. app registration: $SP_NAME ==="
# Both identifiers are read by name rather than taken from a positional field: on this CLI the app
# object's object id lives in `id` while the client id lives in `appId`, and there is no `objectId`
# key at all (an earlier draft of this line queried `objectId` and got `None`, which then would have
# been sent to the federation call as an app that does not exist). Projecting an *object* keeps both
# values on one tab-separated line; projecting an array prints one per line and shuffles them.
existing="$(az ad app list --query "[?displayName=='$SP_NAME'].{o:id,a:appId}" -o tsv 2>/dev/null)"
if [ -n "$existing" ]; then
  APP_OBJECT_ID="$(printf '%s' "$existing" | cut -f1)"
  APP_ID="$(printf '%s' "$existing" | cut -f2)"
  echo " already registered — appId …${APP_ID: -8}"
else
  created="$(az ad app create --display-name "$SP_NAME" --query "{o:id,a:appId}" -o tsv 2>&1)"
  case "$created" in
    *$'\t'*) APP_OBJECT_ID="$(printf '%s' "$created" | cut -f1)"; APP_ID="$(printf '%s' "$created" | cut -f2)";
             echo " created — appId …${APP_ID: -8}";;
    *) echo " az ad app create failed:"; printf '%s\n' "$created" | head -5; exit 1;;
  esac
fi
[ -n "${APP_ID:-}" ] || { echo "no appId came back — stopping before any role is assigned"; exit 1; }
if [ -z "${APP_OBJECT_ID:-}" ] || [ "$APP_OBJECT_ID" = "None" ]; then
  APP_OBJECT_ID="$(az ad app show --id "$APP_ID" --query id -o tsv 2>/dev/null)"
fi
echo " objectId …${APP_OBJECT_ID: -8} (the federation attaches here)"

echo
echo "=== 2. service principal (the identity roles attach to) ==="
# `az ad sp create` is NOT idempotent on this CLI: re-running it for an app that already has a
# service principal fails with "The service principal cannot be created, updated, or restored because
# the service principal name <appId> is already in use." So the existing one is looked up instead —
# and looked up by *appId*, which is what `--id` accepts here (by object id it would need `az ad sp
# list --query`), and whose returned `id` is the principalId that roles must be granted to.
sp="$(az ad sp show --id "$APP_ID" --query id -o tsv 2>/dev/null)"
if [ -z "$sp" ] || [ "$sp" = "None" ]; then
  sp="$(az ad sp create --id "$APP_ID" --query id -o tsv 2>&1)"
fi
if printf '%s' "$sp" | grep -Eq '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'; then
  echo " service principal …${sp: -8}"
else
  echo " no service principal id. az said:"; printf '%s\n' "$sp" | head -3; exit 1
fi

echo
echo "=== 3. the federation: only this repo's production environment ==="
# One subject per workflow family rather than `repo:…:*`, so a pull request from a stranger cannot
# mint a token that reaches Azure. `environment:production` is the name every deploy job declares;
# the `refs/heads/main` one covers jobs that have not been given an environment yet.
#
# The names on their own stopped being enough. Since 15 July 2026 GitHub signs the OIDC token of any
# repository created, renamed or transferred on or after that date with an *immutable* subject: the
# same string, with the numeric owner id and repository id appended after an `@`. A credential that
# trusts only the name-based form then never matches, and Entra answers the login attempt with
#
#   AADSTS700213: No matching federated identity record found for presented assertion subject
#   'repo:Jabulani637@261686475/AccoFinder-@1417730331:environment:production'
#
# which is exactly what the first run that ever reached a deploy job said, at 10:42Z on 2026-10-14 —
# four minutes after the three Variables went in. That error line is the reason this script takes the
# ids: it is the repository's own subject read off the wire rather than a format guessed at, and the
# ids survive a rename, which is the point of the format. If OWNER_ID or REPO_ID is blank this falls
# back to the name-based subject, which older repositories still present.
#
# The existing check matches on the *subject*, not on a derived name, because the name is only what the
# portal lists: this CLI accepted a 44-character one, so an earlier note here claiming a 40-character
# cap was a measurement I never actually made.
IMMUTABLE=""
if [ -n "${OWNER_ID:-}" ] && [ -n "${REPO_ID:-}" ]; then
  IMMUTABLE="${REPO%%/*}@${OWNER_ID}/${REPO#*/}@${REPO_ID}"
fi
ALSO_NAME_BASED=1
[ -n "$IMMUTABLE" ] || { IMMUTABLE="$REPO"; echo " (name-based subject: OWNER_ID/REPO_ID were not supplied)"; }
already="$(az ad app federated-credential list --id "$APP_OBJECT_ID" --query "[].subject" -o tsv 2>/dev/null | tr '\t' '\n')"
idx=0
for subject in "repo:$IMMUTABLE:environment:production" "repo:$IMMUTABLE:ref:refs/heads/main"; do
  idx=$((idx+1))
  name="github-deploy-$([ "$idx" = 1 ] && echo prod || echo main)-imm"
  if printf '%s\n' "$already" | grep -Fxq "$subject"; then
    echo " $subject  already trusted ($name)"
  else
    out="$(az ad app federated-credential create --id "$APP_OBJECT_ID" --parameters \
      "{\"name\":\"$name\",\"issuer\":\"https://token.actions.githubusercontent.com\",\"subject\":\"$subject\",\"description\":\"GitHub Actions OIDC for AccoFinder\",\"audiences\":[\"api://AzureADTokenExchange\"]}" 2>&1)"
    case "$out" in
      *'"subject"'*|*"$name"*) echo " $subject  trusted ($name)";;
      *) echo " $subject  FAILED — az said: $(printf '%s' "$out" | head -3)";;
    esac
  fi
done

# The name-based pair is left in place only for a repository whose tokens still use it. Where the
# immutable subject is known, the old credential is dead weight — a trust that cannot be reached is
# not dangerous, but it is the first thing a reader of the portal will misread as the working one, so
# it is named here rather than silently kept or silently removed (removing it is the last step of
# https://learn.microsoft.com/entra/workload-id/workload-identities-github-immutable-subjects, and it
# is deliberately not done by a script that might run while a deploy is in flight):
if [ -n "$IMMUTABLE" ] && [ "$IMMUTABLE" != "$REPO" ]; then
  echo
  echo " note: the tokens this repository presents are immutable, so any credential whose subject is"
  echo "       one of these two can never match and is safe to delete by id:"
  printf '         repo:%s:environment:production\n' "$REPO"
  printf '         repo:%s:ref:refs/heads/main\n' "$REPO"
  echo "       az ad app federated-credential list --id \$APP_OBJECT_ID  -> the ids; then"
  echo "       az ad app federated-credential delete --id \$APP_OBJECT_ID --federated-credential-id <id>"
fi

echo
echo "=== 4. roles ==="
# Ids resolved from `az role definition list` on this very subscription, not from memory: Contributor
# is b24988ac-6180-42a0-ab88-20f7382dd24c, and the registry data-plane role this CLI names `AcrPush`
# is 8311e382-0749-4cb8-b61a-304f252e45ec. The uuid is passed rather than a friendly string because
# the portal's "ACR Power User" is not a `roleName` the CLI matches, and a failure here would only
# surface months later as a denied image push in a CI log neither of us is reading.
#
# `az role assignment create` does not work on this CLI/subscription pair: it answers
#   ERROR: (MissingSubscription) The request did not have a subscription or a valid tenant level
#   resource provider.
# with the subscription already active AND with `--subscription` passed explicitly, for both scopes.
# The same write through `az rest` (ARM PUT, api-version 2022-04-01) succeeds, so that is what runs
# here. Same difference it makes to GitHub: nothing.
#
# principalId is the *service principal* object id (…$sp-tail), not the client id — assigning to the
# app registration instead creates an assignment that no token can ever use.
ID_CONTRIBUTOR=b24988ac-6180-42a0-ab88-20f7382dd24c
ID_ACR_PUSH=8311e382-0749-4cb8-b61a-304f252e45ec
RG_SCOPE="/subscriptions/$SUB/resourceGroups/$RG"
ACR_SCOPE="$RG_SCOPE/providers/Microsoft.ContainerRegistry/registries/accoacr"
granted="$(az rest --method get --url "/subscriptions/$SUB/providers/Microsoft.Authorization/roleAssignments?\$filter=principalId%20eq%20'$sp'&api-version=2022-04-01" 2>/dev/null \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{for(const v of (JSON.parse(s).value||[]))console.log(v.properties.roleDefinitionId+' '+v.properties.scope);}catch(e){}});")"
for pair in "Contributor|$ID_CONTRIBUTOR|$RG_SCOPE" "AcrPush|$ID_ACR_PUSH|$ACR_SCOPE"; do
  label="${pair%%|*}"; rest="${pair#*|}"; uuid="${rest%%|*}"; scope="${rest#*|}"
  if printf '%s\n' "$granted" | grep -Fq "$uuid $scope"; then
    echo " $label already granted at ${scope##*/}"; continue
  fi
  newid="$(node -e "console.log(require('crypto').randomUUID())")"
  out="$(az rest --method put \
    --url "$scope/providers/Microsoft.Authorization/roleAssignments/$newid?api-version=2022-04-01" \
    --body "{\"properties\":{\"roleDefinitionId\":\"/subscriptions/$SUB/providers/Microsoft.Authorization/roleDefinitions/$uuid\",\"principalId\":\"$sp\"}}" 2>&1)"
  case "$out" in
    *"$uuid"*) echo " $label granted at ${scope##*/}";;
    *) echo " $label FAILED — ARM said: $(printf '%s' "$out" | head -3)";;
  esac
done
# Contributor on the resource group is enough for the deploy action and for reading app settings; it
# is deliberately not Owner. AcrPush is separate and necessary: Contributor on a registry does not
# let an identity push an image, and `acco-account` is an image.

echo
echo "=== 5. read back what was actually granted ==="
# Subscription-wide rather than the resource-group URL: the registry assignment lives under a nested
# scope, and a group-level listing does not reliably show it, which is exactly the kind of gap that
# makes a script report "granted" for something the platform never recorded.
az rest --method get --url "/subscriptions/$SUB/providers/Microsoft.Authorization/roleAssignments?\$filter=principalId%20eq%20'$sp'&api-version=2022-04-01" \
  2>/dev/null | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
  try {
    const j=JSON.parse(s);
    const defs={Contributor:'b24988ac-6180-42a0-ab88-20f7382dd24c',AcrPush:'8311e382-0749-4cb8-b61a-304f252e45ec',
                AcrPull:'7f951dda-4ed3-4680-a7ca-43fe172d538d',Owner:'8e3af657-a8ff-443c-a75c-2fe8c4bcb635'};
    for (const v of (j.value||[])) {
      const rd=v.properties.roleDefinitionId;
      const hit=Object.entries(defs).find(([,id])=>rd.endsWith(id));
      console.log('  ', hit?hit[0]:('role …'+rd.slice(-8)), 'at', (v.properties.scope.split('/providers/').pop() || v.properties.scope));
    }
    if (!(j.value||[]).length) console.log('   NONE — the assignments did not land');
  } catch (e) { console.log('   could not read assignments back:', e.message); }
});"

echo
echo "=== 6. the three Variables GitHub needs (identifiers, not secrets) ==="
TENANT="$(az account show --query tenantId -o tsv)"
{
  echo "# GitHub Actions -> Azure, by federation. The three AZURE_* lines below go in GitHub's"
  echo "# Settings -> Secrets and variables -> Actions -> *Variables* tab, one each. Nothing here is"
  echo "# a secret: the credential is the trust recorded in Azure, which is why there is nothing to"
  echo "# rotate and nothing that can leak from a repository."
  echo "#"
  echo "# app registration : $SP_NAME"
  echo "# objectId         : $APP_OBJECT_ID   (Azure-side only; not needed by GitHub)"
  echo "# service principal: $sp   (the identity the two roles are granted to)"
  echo "# trusted subjects : repo:$IMMUTABLE:environment:production"
  echo "#                    repo:$IMMUTABLE:ref:refs/heads/main"
  echo "#                    (the ids are GitHub's, not Azure's: owner $OWNER_ID, repository $REPO_ID)"
  echo "# roles            : Contributor on resource group $RG, AcrPush on accoacr"
  echo "AZURE_CLIENT_ID=$APP_ID"
  echo "AZURE_TENANT_ID=$TENANT"
  echo "AZURE_SUBSCRIPTION_ID=$SUB"
} > "$OUT/oidc-variables.txt"
grep -v '^#' "$OUT/oidc-variables.txt"
echo
echo " written to $OUT/oidc-variables.txt — the three AZURE_* lines go in GitHub's *Variables* tab."
echo " Nothing in that file is a secret; the credential is the federation, not a value."
