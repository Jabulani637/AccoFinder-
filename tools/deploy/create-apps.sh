#!/usr/bin/env bash
# Stage 6.1 of docs/deploy-azure.md, executed: the nine App Service apps on the one B1 plan, plus the
# platform-level toggles that are not app settings — HTTPS-only, TLS 1.2 floor, FTP off, health check,
# Always On, and the one startup command the Python service needs.
#
# Written as a script rather than nine typed commands for one reason: acco-account's registry password
# has to sit on a command line somewhere, and a line I type is a line that appears in chat. The value
# is read from the Desktop secrets file inside this script and is never echoed.
#
# Re-running is safe: every app is checked for existence before it is created, and each `config set`
# below is a replace rather than an append. So this file doubles as the record of what the nine apps
# are supposed to look like — which is what a rebuild after a deletion needs.
set -uo pipefail

export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"

RG=AccoFinder
PLAN=acco-basic
REGISTRY=accoacr
IMAGE="$REGISTRY.azurecr.io/acco-account:latest"
SECRETS="/c/Users/hp/Desktop/accofinder-azure/secrets.txt"
LOG="/c/Users/hp/Desktop/accofinder-azure/create-apps.log"

HEALTH='{"healthCheckPath":"/api/health"}'
HEALTH_WS='{"healthCheckPath":"/api/health","webSocketsEnabled":true}'

# The eight zip apps. Node 24 rather than the "Node 20" §6.1's table still says: this CLI's own
# `az webapp list-runtimes --os-type linux` returns 20 as not offered and 24-lts as Active, and the
# local dev box is on Node 24. Chat is the one service that needs a startup command, because the
# Python image has no runner that guesses — see its README (`python -m uvicorn app.main:app`).
ZIP_APPS=(acco-web acco-portal acco-staff acco-provider acco-notify acco-pay acco-maps acco-chat)

# Always On is only paid for where a cold start is a user waiting (§2.3's B1 arithmetic: nine warm
# containers against 1.75 GiB). The other five are set to false explicitly so the choice is visible
# in the app's configuration instead of implied by a default.
always_on_for() {
  case "$1" in
    acco-web | acco-account | acco-portal | acco-provider) echo true ;;
    *) echo false ;;
  esac
}

runtime_for() {
  case "$1" in
    acco-chat) echo 'PYTHON|3.12' ;;
    *) echo 'NODE|24-lts' ;;
  esac
}

# `az webapp exists` is not a command in this CLI (2.91 answers "'exists' is misspelled or not
# recognized"), so existence is a `show` whose failure is expected and swallowed.
app_exists() { az webapp show -g "$RG" -n "$1" --query state -o tsv 2>/dev/null | grep -q . ; }

{
  echo "=== registry credentials for the container app ==="
  if ! grep -q '^AZURE_ACR_PASSWORD=' "$SECRETS"; then
    ACR_USER="$(az acr credential show -n "$REGISTRY" --query username -o tsv)"
    ACR_PASS="$(az acr credential show -n "$REGISTRY" --query 'passwords[0].value' -o tsv)"
    if [ -z "${ACR_PASS:-}" ]; then
      echo "FATAL: the registry returned no admin password. Stage 3.6's --admin-enabled true is the fix."; exit 1
    fi
    {
      echo ""
      echo "# Registry credentials: what App Service pulls acco-account with, and what the CI job logs in as."
      echo "# These are the ACR admin keys (enabled when the registry was created), not Entra identities."
      echo "AZURE_ACR_USERNAME=$ACR_USER"
      echo "AZURE_ACR_PASSWORD=$ACR_PASS"
    } >> "$SECRETS"
    echo "written into $SECRETS as AZURE_ACR_USERNAME / AZURE_ACR_PASSWORD (values not printed)"
  else
    echo "already in $SECRETS, left alone"
  fi
  set -a
  # shellcheck disable=SC1090
  . "$SECRETS"
  set +a
  echo "login server $REGISTRY.azurecr.io; admin username captured: $([ -n "${AZURE_ACR_USERNAME:-}" ] && echo yes || echo no)"

  echo
  echo "=== the eight zip apps ==="
  for app in "${ZIP_APPS[@]}"; do
    rt="$(runtime_for "$app")"
    on="$(always_on_for "$app")"
    if app_exists "$app"; then
      echo " $app already exists"
    else
      extra=()
      [ "$app" = "acco-chat" ] && extra=(--startup-file 'python -m uvicorn app.main:app --host 0.0.0.0 --port $PORT')
      if az webapp create -g "$RG" -p "$PLAN" -n "$app" -r "$rt" \
           --https-only --min-tls-version 1.2 "${extra[@]}" --output none; then
        echo " $app created  runtime=$rt  https-only  TLS1.2"
      else
        echo " $app CREATE FAILED"
      fi
    fi

    # One config set per app: the health probe, the FTP lockdown (`--ftps-state` is a *config* flag,
    # not a create flag — passing it to `az webapp create` is rejected), and Always On.
    gc="$HEALTH"
    [ "$app" = "acco-chat" ] && gc="$HEALTH_WS"
    az webapp config set -g "$RG" -n "$app" --generic-configurations "$gc" \
      --ftps-state FtpsOnly --always-on "$on" --output none \
      && echo "   health /api/health$([ "$app" = "acco-chat" ] && echo ' + WebSockets')  ftps-only  AlwaysOn=$on"

    # Oryx installs the dependencies at deploy: the CI zip deliberately carries none (they would be
    # the wrong platform and the wrong size). Without this, a zip deploy is a zip of source with no
    # node_modules and the app dies on its first `require`. It is a platform knob rather than a value
    # the services read, which is why it is set here and not in the audited settings map. And the
    # command is `az webapp config appsettings set` — `az webapp appsettings` does not exist here.
    az webapp config appsettings set -g "$RG" -n "$app" --settings SCM_DO_BUILD_DURING_DEPLOYMENT=true \
      --output none && echo "   SCM_DO_BUILD_DURING_DEPLOYMENT=true"
  done

  echo
  echo "=== acco-account: publish type Container, and that is a one-way door ==="
  if app_exists acco-account; then
    echo " acco-account already exists"
  else
    az webapp create -g "$RG" -p "$PLAN" -n acco-account \
      --container-image-name "$IMAGE" \
      --container-registry-url "https://$REGISTRY.azurecr.io" \
      --container-registry-user "$AZURE_ACR_USERNAME" \
      --container-registry-password "$AZURE_ACR_PASSWORD" \
      --https-only --min-tls-version 1.2 --output none \
      && echo " acco-account created, image $IMAGE" || echo " acco-account CREATE FAILED"
  fi
  # Asserted on every run, not only on create, because `az webapp create` mangles this value: with the
  # registry URL *and* a fully-qualified image name it stored
  # DOCKER|accoacr.azurecr.io/accoacr.azurecr.io/acco-account:latest — a host written twice, which is
  # an image that does not exist and a pull that fails forever. `config container set` takes the same
  # name and gets it right, so it is the last word here, and the readback below is what proves it.
  az webapp config container set -g "$RG" -n acco-account \
    --container-image-name "$IMAGE" \
    --container-registry-url "https://$REGISTRY.azurecr.io" \
    --container-registry-user "$AZURE_ACR_USERNAME" \
    --container-registry-password "$AZURE_ACR_PASSWORD" --output none
  fx="$(az webapp config show -g "$RG" -n acco-account --query linuxFxVersion -o tsv)"
  case "$fx" in
    *"azurecr.io/accoacr.azurecr.io"*) echo " WRONG: the image name has the host twice -> $fx";;
    *"|$IMAGE") echo "   linuxFxVersion = $fx";;
    *) echo "   CHECK ME: linuxFxVersion = $fx (expected |$IMAGE)";;
  esac
  # Deliberately no SCM_DO_BUILD_DURING_DEPLOYMENT: inside an image that is already built it is wasted
  # minutes at best and an npm install into a filesystem the app never reads at worst.
  on="$(always_on_for acco-account)"
  az webapp config set -g "$RG" -n acco-account --generic-configurations "$HEALTH" \
    --ftps-state Disabled --always-on "$on" --output none \
    && echo "   health /api/health  ftp disabled entirely (an image is not a docroot to drop files into)  AlwaysOn=$on"
  echo " note: the tag does not exist in the registry yet, so its first start reports a pull failure."
  echo "       Stage 6.7 of the doc calls that expected; the build comes after this script."

  echo
  echo "=== final state ==="
  az webapp list -g "$RG" --query "[].{name:name, state:state, kind:kind, https:httpsOnly}" -o table
  echo "--- done ---"
} >> "$LOG" 2>&1

rc=$?
echo "create-apps exit=$rc"
tail -40 "$LOG"
