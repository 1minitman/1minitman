#!/usr/bin/env bash
# The signed-in Maestro flows (P-0928, TRX-703), run by hand against a local stack. Not wired
# into CI (owner-reserved).
#
#   bash apps/mobile/.maestro/run-signed-in.sh <env file> [flow …]
#
# Needs, already running: the local API on the same database and Redis as <env file>, and a
# booted iOS simulator (DEVICE=<udid>, else the one booted simulator) or an Android emulator
# (DEVICE=emulator-<port>, with `adb reverse` for the API and Metro ports; P-0948) with a
# development build of the app made with APP_ENV=local (only such a build takes the session link). <env file> is a local env made from .env.example names with
# local values (APP_ENV=local); never a copy of a developer's .env file.
#
# It writes the fixtures (apps/api/src/cli/dev-fixtures.ts), signs the simulator in by opening
# the session link (held in a variable only: never printed, written or passed to Maestro), runs
# the flows with the fixtures' ids, and sends the partner's live reply (dev-send) while the
# chat-receive flow waits for it.
set -euo pipefail

ENV_FILE=${1:?usage: run-signed-in.sh <env file> [flow …]}
shift
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
MAESTRO_DIR="$ROOT/apps/mobile/.maestro"
APP_ID=${APP_ID:-dev.local.oneminitman}
DEVICE=${DEVICE:-booted}
# The XCTest driver can take a while to start on a loaded machine (P-0931's first run timed out).
export MAESTRO_DRIVER_STARTUP_TIMEOUT=${MAESTRO_DRIVER_STARTUP_TIMEOUT:-180000}
FLOWS=("$@")
if [ ${#FLOWS[@]} -eq 0 ]; then
  FLOWS=(chat-thread chat-receive group-room support-chat billing-hub billing-lapse upgrade-lifestyle upgrade-career gd2-empty upgrade-media)
fi

grep -q '^APP_ENV=local$' "$ENV_FILE" || { echo "refused: $ENV_FILE is not APP_ENV=local" >&2; exit 1; }

RUN=$(date +%H%M%S)
SEND_TEXT="Maestro sent ${RUN}"
LIVE_TEXT="Partner replied ${RUN}"
GROUP_TEXT="Maestro posted ${RUN}"
SUPPORT_TEXT="Maestro asks support ${RUN}"
# Letters only: P2's fields pass the contact-detail filter, which refuses a run of digits.
JOB_TEXT="Maestro job $(printf %s "$RUN" | tr 0-9 a-j)"

cd "$ROOT/apps/api"
IDS=$(mktemp)
trap 'rm -f "$IDS"' EXIT
LINK=$(bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --pending-media 2>"$IDS" | grep '^oneminitman://dev-session?rt=' || true)
[ -n "$LINK" ] || { cat "$IDS" >&2; exit 1; }
CONVERSATION_ID=$(sed -nE 's/.*conversation ([0-9a-f-]{36}).*/\1/p' "$IDS")
GROUP_ID=$(sed -nE 's/.*group ([0-9a-f-]{36}).*/\1/p' "$IDS")
[ -n "$CONVERSATION_ID" ] && [ -n "$GROUP_ID" ] || { cat "$IDS" >&2; exit 1; }
echo "fixtures: conversation $CONVERSATION_ID, group $GROUP_ID"

# Sign the device in; the app takes the link only in a local development build.
case "$DEVICE" in
  emulator-*)
    # A cold start loads the bundle from Metro first; a link sent before the app is up is lost,
    # so the app starts, the bundle loads, then the link goes (P-0948).
    adb -s "$DEVICE" shell am start -W -n "$APP_ID/.MainActivity" >/dev/null
    sleep "${ANDROID_WARM_S:-30}"
    # The link's characters are URL-safe; quoted for the device's shell all the same.
    adb -s "$DEVICE" shell am start -W -a android.intent.action.VIEW -d "'$LINK'" "$APP_ID" \
      >/dev/null
    sleep 5
    ;;
  *)
    xcrun simctl openurl "$DEVICE" "$LINK"
    sleep 2
    # P-1249: iOS 26 asks "Open in …?" on every link (P-1196's helper; no-op when it does not
    # show).
    device_flag=()
    [ "$DEVICE" = booted ] || device_flag=(--device "$DEVICE")
    maestro ${device_flag[@]+"${device_flag[@]}"} test -e APP_ID="$APP_ID" \
      "$MAESTRO_DIR/flows/onboarding/accept-open-link.yaml" >/dev/null || true
    ;;
esac
unset LINK
sleep 5

status=0
for flow in "${FLOWS[@]}"; do
  case "$flow" in
    # The billing flows set their own billing state first (the session in the app stays).
    billing-hub) bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --billing active >/dev/null 2>&1 ;;
    billing-lapse) bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --billing cancelled >/dev/null 2>&1 ;;
  esac
  if [ "$flow" = chat-receive ]; then
    # The partner's reply goes once the flow has the thread open.
    ( sleep 30 && bun --env-file="$ENV_FILE" src/cli/dev-send.ts --body "$LIVE_TEXT" >/dev/null ) &
    sender=$!
  fi
  device_flag=()
  [ "$DEVICE" = booted ] || device_flag=(--device "$DEVICE")
  if maestro ${device_flag[@]+"${device_flag[@]}"} test \
    -e APP_ID="$APP_ID" \
    -e CONVERSATION_ID="$CONVERSATION_ID" -e GROUP_ID="$GROUP_ID" \
    -e SEND_TEXT="$SEND_TEXT" -e LIVE_TEXT="$LIVE_TEXT" \
    -e GROUP_TEXT="$GROUP_TEXT" -e SUPPORT_TEXT="$SUPPORT_TEXT" -e JOB_TEXT="$JOB_TEXT" \
    "$MAESTRO_DIR/flows/signed-in/$flow.yaml"; then
    echo "PASS $flow"
  else
    echo "FAIL $flow"
    status=1
  fi
  if [ "$flow" = chat-receive ]; then wait "$sender" || true; fi
done
exit $status
