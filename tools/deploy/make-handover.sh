#!/usr/bin/env bash
# Stage 7 handover — the GitHub-side settings, generated from what Azure and the workflow files
# actually say, written to the Desktop folder.
#
# This script used to write nine publish-profile XML files and a table of eleven secrets. That whole
# approach is gone, and the reason belongs here so nobody re-adds it: App Service would not hand out
# publishing credentials for these apps. With SCM basic auth off — the platform default, and the
# platform's way of saying long-lived deployment passwords are not the intended door — ARM's
# publishingcredentials/list answers `userName="REDACTED"`, so every generated profile was a file
# whose only use was to fail with 401 at Kudu.
#
# The credential is now a *federation*: an app registration in Azure (accofinder-deploy) whose only
# secret is a trust on this repository's OIDC tokens. Consequences worth stating out loud: nothing to
# paste into GitHub's Secrets tab, nothing that expires, nothing that can leak into a commit, and the
# three values GitHub does need are identifiers that appear in the run log by design.
# tools/deploy/setup-oidc.sh creates the identity; this script proves it exists and prints the boxes.
#
# Run from the repository root, in Git Bash, with the CLI on PATH:
#   export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
#   bash tools/deploy/make-handover.sh
set -uo pipefail

RG=AccoFinder
SUB=3d513ca9-eeab-4954-b1fc-dfe9bdbf8a9d
REPO="Jabulani637/AccoFinder-"
SP_NAME=accofinder-deploy
OUT="$USERPROFILE/Desktop/accofinder-azure"
VARS="$OUT/oidc-variables.txt"
SECRETS="$OUT/secrets.txt"
CHECKLIST="$OUT/github-checklist.md"

command -v az >/dev/null || { echo "az is not on PATH — export the CLI2 wbin directory first"; exit 1; }
[ -d "$OUT" ] || { echo "no $OUT — Stage 4's scripts create it"; exit 1; }

echo "=== 1. the publish-profile era, removed ==="
if [ -d "$OUT/publish-profiles" ]; then
  n=$(ls -1 "$OUT/publish-profiles" 2>/dev/null | wc -l | tr -d ' ')
  rm -rf "$OUT/publish-profiles"
  echo " deleted $OUT/publish-profiles ($n files). Every one said REDACTED: pasting a file like that"
  echo " into a GitHub secret produces a deploy that fails at Kudu with 401 and no hint why."
else
  echo " no publish-profiles directory (good)"
fi

echo
echo "=== 2. the deploy identity, read back from Azure rather than assumed ==="
[ -f "$VARS" ] || { echo " no $VARS — run: bash tools/deploy/setup-oidc.sh"; exit 1; }
CLIENT_ID="$(grep -m1 '^AZURE_CLIENT_ID=' "$VARS" | cut -d= -f2)"
TENANT_ID="$(grep -m1 '^AZURE_TENANT_ID=' "$VARS" | cut -d= -f2)"
echo " client id    $CLIENT_ID  -> GitHub variable AZURE_CLIENT_ID"
echo " tenant id    $TENANT_ID  -> GitHub variable AZURE_TENANT_ID"
echo " subscription $SUB  -> GitHub variable AZURE_SUBSCRIPTION_ID"

APP_OID="$(az ad app list --query "[?displayName=='$SP_NAME'].id | [0]" -o tsv 2>/dev/null)"
if [ -z "$APP_OID" ] || [ "$APP_OID" = "None" ]; then
  echo " CHECK ME: no app registration named $SP_NAME in this tenant — setup-oidc.sh did not run, or ran against another tenant"
  exit 1
fi
SP_ID="$(az ad sp show --id "$CLIENT_ID" --query id -o tsv 2>/dev/null)"
[ -n "$SP_ID" ] || { echo " CHECK ME: client id $CLIENT_ID has no service principal, so the roles below cannot be its"; exit 1; }

subjects="$(az ad app federated-credential list --id "$APP_OID" --query "[].subject" -o tsv 2>/dev/null | tr '\t' '\n')"
for subject in "repo:$REPO:environment:production" "repo:$REPO:ref:refs/heads/main"; do
  if printf '%s\n' "$subjects" | grep -Fxq "$subject"; then
    echo " trusts       $subject"
  else
    echo " CHECK ME: Azure does not trust $subject — a deploy run would get no token at all"
  fi
done

roles="$(az rest --method get \
  --url "/subscriptions/$SUB/providers/Microsoft.Authorization/roleAssignments?\$filter=principalId%20eq%20'$SP_ID'&api-version=2022-04-01" 2>/dev/null \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{
      const d={Contributor:'b24988ac-6180-42a0-ab88-20f7382dd24c',AcrPush:'8311e382-0749-4cb8-b61a-304f252e45ec',Owner:'8e3af657-a8ff-443c-a75c-2fe8c4bcb635'};
      for(const v of (JSON.parse(s).value||[])){const rd=v.properties.roleDefinitionId;
        const hit=Object.entries(d).find(([,id])=>rd.includes(id));
        console.log((hit?hit[0]:('unknown-role-'+rd.slice(-8)))+' '+v.properties.scope);}
    }catch(e){console.log('UNREADABLE '+e.message);}});")"
# Two roles, for two different planes: Contributor is what lets a run redeploy a web app, and AcrPush
# is what lets the same run push an image. Contributor on a registry does not imply the second.
for want in Contributor AcrPush; do
  line="$(printf '%s\n' "$roles" | grep "^$want " | head -1)"
  if [ -n "$line" ]; then
    echo " role         $want at ${line##* }"
  else
    echo " CHECK ME: no $want on the service principal — $( [ "$want" = Contributor ] && echo 'every zip deploy will be denied' || echo 'acco-account cannot push its image' )"
  fi
done
printf '%s\n' "$roles" | grep -q '^Owner ' && echo " NOTE: this identity also holds Owner. It should not — a build that can assign roles can grant itself any."

echo
echo "=== 3. what is still a real secret, and where it belongs ==="
# The third-party keys (Brevo, Paystack, Mapbox, Google) and the generated shared tokens live in App
# Service as app settings. None of them goes to GitHub: CI does not read them, and the running app
# already has its own copy. That is the difference between this section and the one it replaces.
if [ -f "$SECRETS" ]; then
  filled=0; blank=0
  while IFS='=' read -r key value; do
    case "$key" in ''|'#'*) continue ;; esac
    if [ -n "$value" ]; then filled=$((filled+1)); else blank=$((blank+1)); fi
  done < "$SECRETS"
  echo " $SECRETS: $filled lines have values, $blank are still empty"
  [ "$blank" -gt 0 ] && echo "   the empty ones are the provider keys only you can type; after typing them, re-run Desktop/accofinder-azure/apply-settings.sh"
  echo " nothing from this file goes to GitHub."
  # The registry's admin keys are still what acco-account pulls with (DOCKER_REGISTRY_SERVER_*), so
  # they stay in this file even though CI stopped needing them — worth saying, because "the pipelines
  # have no secrets" reads like the admin key can be rotated freely. It cannot, not without a second
  # call to update those three app settings.
  grep -q '^AZURE_ACR_USERNAME=' "$SECRETS" && echo " AZURE_ACR_USERNAME/PASSWORD: still the app's pull credential, no longer CI's push credential"
else
  echo " no $SECRETS — Stage 4's make-secrets.sh writes it"
fi

echo
echo "=== 4. the checklist, generated from the workflow files ==="
# The variable list is grepped out of .github rather than typed from memory, which catches a workflow
# added last week and refuses to tell you to set something no workflow reads any more.
all_vars="$(grep -rhoE 'vars\.[A-Z_]+|deploy_flag: [A-Z_]+' .github/workflows/*.yml \
             | sed 's/vars\.//; s/deploy_flag: //' | grep -E '_DEPLOY$' | sort -u)"
azure_vars="$(grep -rhoE 'vars\.AZURE_[A-Z_]+' .github/workflows/*.yml | sed 's/vars\.//' | sort -u)"
{
  echo '# GitHub repository settings for AccoFinder'
  echo
  echo "Generated $(date -u +%Y-%m-%dT%H:%MZ) by \`tools/deploy/make-handover.sh\` — from the workflow files in"
  echo 'this repository and from Azure itself, not from a list someone remembered.'
  echo
  echo '**Everything on this page is a *Variable*, not a Secret.** On GitHub that is'
  echo 'Settings → Secrets and variables → Actions → the **Variables** tab. There is no Secrets-tab work'
  echo 'in this deployment at all, and that is the point: the deployment credential is a trust recorded'
  echo "in Azure (app registration \`$SP_NAME\`), so nothing here expires, leaks into a commit, or needs"
  echo 'rotating.'
  echo
  echo '## 1. The three that make the identity work'
  echo
  echo '| Name | Value | Read by |'
  echo '|---|---|---|'
  for v in $azure_vars; do
    case "$v" in
      AZURE_CLIENT_ID) val="$CLIENT_ID" ;;
      AZURE_TENANT_ID) val="$TENANT_ID" ;;
      AZURE_SUBSCRIPTION_ID) val="$SUB" ;;
      *) val="(see oidc-variables.txt)" ;;
    esac
    echo "| \`$v\` | \`$val\` | \`.github/actions/azure-oidc-login\`, used by every deploy job |"
  done
  echo
  echo 'These are identifiers, not credentials, which is why they are safe in the tab whose contents'
  echo 'GitHub shows in plain text. Copy them out of `oidc-variables.txt`, in this same folder; that'
  echo 'file has the same three lines, generated from Azure by the script that made the identity.'
  # Single-quoted on purpose. A backtick inside a double-quoted string is a command substitution, so
  # the first version of that line tried to *execute* the file name and printed an empty path — the
  # same trap that makes `\`` necessary everywhere above and impossible here.
  echo
  echo '## 2. The nine switches, all initially absent'
  echo
  echo 'A service deploys only when its variable exists and reads exactly `true`. Until you add one, a'
  echo 'push still runs that service’s tests and still builds its artefact, and simply does not deploy.'
  echo 'Add them one at a time, in the order at the bottom of this file.'
  echo
  echo '| Name | Value | Which workflow reads it |'
  echo '|---|---|---|'
  for v in $all_vars; do
    wf="$(grep -rlE "(vars\.$v|deploy_flag: $v)" .github/workflows/*.yml \
           | xargs -n1 basename | paste -sd ', ' -)"
    echo "| \`$v\` | \`true\` | \`$wf\` |"
  done
  echo
  echo '## 3. Secrets — none, and what replaced them'
  echo
  echo 'This section used to list eleven entries: nine `*_PUBLISH_PROFILE` XML blobs and two registry'
  echo 'keys. They are gone because Azure will not issue publishing credentials for these apps while SCM'
  echo 'basic auth is off, which is the platform default — the files generated for all nine literally'
  echo 'read `REDACTED`, and a deploy with one fails at Kudu with 401. Instead every deploy job runs'
  echo '`azure/login` with the three variables above, which trades the run’s GitHub OIDC token for an'
  echo 'Azure access token; `acco-account` then pushes its image with `az acr login`, from the same'
  echo 'token, so the registry password left the list too.'
  echo
  echo 'If a workflow ever asks for a secret again, re-run `bash tools/deploy/make-handover.sh`: it'
  echo 'reads `.github/workflows/` and prints whatever is wanted, so this page cannot go stale quietly.'
  echo
  echo '## 4. The order that is safe'
  echo
  echo 'One service at a time: add its variable, watch its run finish, only then do the next one.'
  echo '`ACCOUNT_DEPLOY` first — nothing signs in without `acco-account`, its artefact is the image, and'
  echo 'that run is the first time anything has ever built that Dockerfile on a Linux engine'
  echo '(`az acr build` is refused on this subscription, and a build on this PC proves only that this'
  echo 'PC can build it). Then `MAPS_DEPLOY`, `NOTIFY_DEPLOY`, `PAYMENTS_DEPLOY`, `STAFF_DEPLOY`,'
  echo '`PROVIDER_DEPLOY`, `CHAT_DEPLOY`, `PORTAL_DEPLOY`, and `WEB_DEPLOY` last, because the apex site'
  echo 'is what you will be staring at while it happens.'
} > "$CHECKLIST"
echo " wrote $CHECKLIST"
echo
echo "Next: open $CHECKLIST and fill in the Variables tab. Nothing here sends anything to GitHub."
