#!/usr/bin/env bash
# The core-journey Maestro flows (P-0973, TRX-748; feeding MOD-19-QA-02), run by hand against a
# local stack. Not wired into CI (owner-reserved).
#
#   bash apps/mobile/.maestro/run-journeys.sh <env file> [journey …]
#
# FAIL_SHOTS=<dir> saves a screenshot of the device for each failed journey.
# `a11y` (P-1387, GAP-STD04-02), after b-suspended: the welcome, sign-in,
# D1, tab, D17, D9, D6 and P5 controls found and tapped by their accessible names, at the normal
# text size and again at the largest (Android font scale 2.0, iOS accessibility XXXL). It leaves the
# device signed in, at the normal size (also reset on every exit).
# `a11y-tabs` (P-1403), after a11y: a new active member with nothing unread (member:dev-seed), so
# no tab has a badge, and every tab is tapped by its whole name (iOS read an unlabelled tab as
# ", , Groups").
# Journeys, in this order by default: signup onboarding smoke tab-shell d4-report-block d1-react
# d7-match pm-edit restart offline-banner offline-banner-retry offline-relaunch offline-start
# offline-start-settings. P-0974: the airplane-mode flows run on an Android emulator only, and are
# reported SKIP on iOS, whose simulator network Maestro cannot cut. The last three start the app
# offline, which a development build cannot do (it loads its JS from Metro), so they need a local
# release build: ANDROID_RELEASE_APK=<path> (made with APP_ENV=local and EXPO_PUBLIC_API_URL
# http://10.0.2.2:<API_PORT>, which airplane mode cuts, unlike `adb reverse`; signed with the
# local debug key, never committed). The runner installs it before them, so the device has the
# release build afterwards; without it they are reported SKIP. They are a clean install, signed
# out, so they come last. `signup` is A1 to D1 through the e-mail code (P-0977 wired its sender);
# `onboarding` is E3 to D1 for a member seeded at the name step (member:dev-seed --status
# onboarding). Needs, already running: Metro for a development build made with APP_ENV=local, and a
# booted iOS simulator (DEVICE=<udid>, else the one booted simulator) or an Android emulator
# (DEVICE=emulator-<port>, with `adb reverse` for the API and Metro ports; P-0948). <env file> is a
# local env made from .env.example names with local values (APP_ENV=local, no mail vendor key);
# never a copy of a developer's .env file. The local API and worker must NOT be running: this
# script starts both, so it can read the sign-up code from the worker's console mail sink (the API
# writes the code e-mail to the outbox; notifications.deliver sends it, every minute).
#
# Sign-up (rulings, api-coordinator 24 and 25 Dec 2026): the API's and the worker's output go to a
# temporary file that is deleted on every exit, failures included; only the line block for this
# run's own address is read, for its 6-digit code, which is held in a variable and passed to
# Maestro alone (never printed). The code is sealed in the outbox with FIELD_ENCRYPTION_KEY: each
# run makes a random local key in a temporary copy of the env file (also deleted on exit), never
# a real one. Signed-in journeys: dev-fixtures writes this run's candidates, a member who liked the
# member, and three photos; the device is signed in by the session link (never printed); after
# each flow dev-journey-check reads what a screen cannot show (rows written, the main photo).
# P-0997 (TRX-772), the b-* journeys: each first writes its state with dev-fixtures (a grace
# period, a trial, a Gold member's received states, a live intro, an article and an open group, a
# restricted or suspended account), and `dev-fixtures --clean` undoes it after the flow and on
# every exit, so no state outlives its journey. b-suspended signs the member in by password.
# P-1433, account-delete: a member of this run's own (never the shared fixture member) sets its
# deletion on AS2–AS4, signs in again by password to AS5 and keeps the account.
set -euo pipefail

ENV_FILE=${1:?usage: run-journeys.sh <env file> [journey …]}
shift
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
MAESTRO_DIR="$ROOT/apps/mobile/.maestro"
APP_ID=${APP_ID:-dev.local.oneminitman}
DEVICE=${DEVICE:-booted}
export MAESTRO_DRIVER_STARTUP_TIMEOUT=${MAESTRO_DRIVER_STARTUP_TIMEOUT:-180000}
JOURNEYS=("$@")
if [ ${#JOURNEYS[@]} -eq 0 ]; then
  JOURNEYS=(signup onboarding smoke tab-shell d4-report-block d1-react d7-match pm-edit
    chat-details group-info discovery-settings profile-more security help states-by-link
    b-grace b-trial b-received b-intro b-article-group b-restricted direct-spec request-accept
    intro-decide es1-empty as6-capped chat-replay chat-unmatch b-suspended
    a11y a11y-tabs age-blocked as1-warning age-check account-delete auth-sign-in auth-reset auth-locked restart offline-banner
    offline-banner-retry offline-relaunch offline-start offline-start-settings)
fi

grep -q '^APP_ENV=local$' "$ENV_FILE" || { echo "refused: $ENV_FILE is not APP_ENV=local" >&2; exit 1; }
if grep -qE '^RESEND_API_KEY=.+' "$ENV_FILE"; then
  echo "refused: $ENV_FILE sets RESEND_API_KEY; the sign-up code must stay in the local sink" >&2
  exit 1
fi
if ! grep -qE '^JWT_PRIVATE_KEY=.+' "$ENV_FILE" || ! grep -qE '^JWT_PUBLIC_KEY=.+' "$ENV_FILE"; then
  echo "refused: $ENV_FILE has no JWT key pair; generate a local one (.env.example, section 3)" >&2
  exit 1
fi
API_PORT=$(sed -nE 's/^API_PORT=([0-9]+)$/\1/p' "$ENV_FILE")
[ -n "$API_PORT" ] || { echo "refused: $ENV_FILE has no API_PORT" >&2; exit 1; }

RUN=$(date +%H%M%S)
TAG="j${RUN}"
MEMBER="journey.member@example.test"
PARTNER="journey.partner@example.test"
SIGNUP_EMAIL="signup.${TAG}@example.test"
ONBOARD_EMAIL="onboard.${TAG}@example.test"
AGE_EMAIL="age.${TAG}@example.test"
NEW_PASSWORD="Maestro-${TAG}-Next9"
SIGNUP_PASSWORD="Maestro-${TAG}-Pass9"
# P-0997: the fixture member's password, for b-suspended's sign-in (made up, this run's only).
MEMBER_PASSWORD="Maestro-${TAG}-Member9"
# Letters only: the bio passes the contact-detail filter, which refuses a run of digits (as
# run-signed-in.sh's JOB_TEXT).
BIO_TEXT="Maestro bio $(printf %s "$TAG" | tr 0-9 a-j)"
# Letters only too (the same filters): a PM8 answer and H1 feedback.
PROMPT_TEXT="Maestro answer $(printf %s "$TAG" | tr 0-9 a-j)"
FEEDBACK_TEXT="Maestro feedback $(printf %s "$TAG" | tr 0-9 a-j)"
# P-1196: a D6 intro message and a D11 note, letters only for the same filters.
INTRO_TEXT="Maestro intro $(printf %s "$TAG" | tr 0-9 a-j)"
NOTE_TEXT="Maestro note $(printf %s "$TAG" | tr 0-9 a-j)"
# P-1229: chat-replay's three texts share this run's marker, which dev-journey-check reads back.
REPLAY_TEXT="Maestro replay $(printf %s "$TAG" | tr 0-9 a-j)"

API_LOG=$(mktemp)
IDS=$(mktemp)
RUN_ENV=$(mktemp)
API_PID=""
WORKER_PID=""
B_STATES=0
# P-0997: every b-* state undone (the shared rows only if this tool changed them).
clean_states() {
  (cd "$ROOT/apps/api" && bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "$MEMBER" \
    --partner "$PARTNER" --clean >/dev/null 2>&1)
}
cleanup() {
  [ "${SCALED:-0}" = 0 ] || text_size normal || true
  [ "$B_STATES" = 0 ] || clean_states || echo "dev-fixtures --clean failed: run it by hand" >&2
  [ -z "$API_PID" ] || kill "$API_PID" 2>/dev/null || true
  [ -z "$WORKER_PID" ] || kill "$WORKER_PID" 2>/dev/null || true
  rm -f "$API_LOG" "$IDS" "$RUN_ENV"
}
trap cleanup EXIT
chmod 600 "$RUN_ENV"
# The env file, with this run's own random field key (32 bytes, base64) in place of any other.
{
  grep -v '^FIELD_ENCRYPTION_KEY=' "$ENV_FILE"
  printf 'FIELD_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)"
} >"$RUN_ENV"

cd "$ROOT/apps/api"
check() { bun --env-file="$ENV_FILE" src/cli/dev-journey-check.ts --member "$1" "${@:2}"; }
field() { jq -r "$1"; }

# The API and the worker, their output (with the console mail sink) in the temporary file only.
bun --env-file="$RUN_ENV" src/main.ts >"$API_LOG" 2>&1 &
API_PID=$!
(cd "$ROOT/apps/worker" && exec bun --env-file="$RUN_ENV" src/main.ts) >>"$API_LOG" 2>&1 &
WORKER_PID=$!
for _ in $(seq 1 60); do
  curl -fsS "http://localhost:${API_PORT}/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://localhost:${API_PORT}/health" >/dev/null || { echo "the API did not start" >&2; exit 1; }

# P-1387: the device's text size, normal or the largest (reset on exit when changed).
text_size() { # normal | large
  case "$DEVICE" in
    emulator-*)
      adb -s "$DEVICE" shell settings put system font_scale "$([ "$1" = large ] && echo 2.0 || echo 1.0)"
      ;;
    *)
      xcrun simctl ui "$DEVICE" content_size \
        "$([ "$1" = large ] && echo accessibility-extra-extra-extra-large || echo large)"
      ;;
  esac
  SCALED=$([ "$1" = large ] && echo 1 || echo 0)
  sleep 2
}

maestro_run() { # <flow path> [-e KEY=VALUE …]
  local flow=$1
  shift
  local device_flag=()
  [ "$DEVICE" = booted ] || device_flag=(--device "$DEVICE")
  maestro ${device_flag[@]+"${device_flag[@]}"} test -e APP_ID="$APP_ID" "$@" "$MAESTRO_DIR/flows/$flow.yaml"
}

status=0
pass() { echo "PASS $1"; }
skip() { echo "SKIP $1 ($2)"; }
android() { case "$DEVICE" in emulator-*) return 0 ;; *) return 1 ;; esac; }
# FAIL_SHOTS=<dir>: a screenshot of the device as each failed journey left it (for debugging).
shot() { # <name>
  [ -n "${FAIL_SHOTS:-}" ] || return 0
  mkdir -p "$FAIL_SHOTS"
  case "$DEVICE" in
    emulator-*) adb -s "$DEVICE" exec-out screencap -p >"$FAIL_SHOTS/$1.png" 2>/dev/null || true ;;
    *) xcrun simctl io "$DEVICE" screenshot "$FAIL_SHOTS/$1.png" >/dev/null 2>&1 || true ;;
  esac
}
fail() {
  echo "FAIL $1${2:+ ($2)}"
  status=1
  shot "$1"
}

open_link() { # <session link>: signs the device in (a development build with APP_ENV=local)
  case "$DEVICE" in
    emulator-*)
      adb -s "$DEVICE" shell am start -W -n "$APP_ID/.MainActivity" >/dev/null
      sleep "${ANDROID_WARM_S:-30}"
      adb -s "$DEVICE" shell am start -W -a android.intent.action.VIEW -d "'$1'" "$APP_ID" >/dev/null
      sleep 5
      ;;
    *)
      xcrun simctl openurl "$DEVICE" "$1"
      sleep 2
      # iOS 26 asks "Open in …?" on every link: accept it (no-op when it does not show).
      maestro_run onboarding/accept-open-link >/dev/null || true
      ;;
  esac
  sleep 5
}

# D1 serves a member once a day (the served set), and every cold start reads the deck: each D1
# flow gets candidates of its own, written just before it (the session link is not used).
# The e-mails the local mail sink has written to <address> so far.
mails_to() { grep -cF "to: $1" "$API_LOG" || true; }

# A one-time code e-mailed to <address> by the local mail sink, from an e-mail newer than the
# first <seen> (one sign-up, sign-in and reset address gets several): only this address's blocks
# are read; notifications.deliver starts every minute, then polls every 2 s. Empty if none came.
code_for() { # <address> [seen]
  local code="" seen=${2:-0}
  for _ in $(seq 1 90); do
    if [ "$(mails_to "$1")" -gt "$seen" ]; then
      # A double tap on Send code mails a second code, which replaces the first: the newest is
      # read once the sink has been quiet for a few seconds (two delivery polls).
      sleep 6
      code=$(grep -F -A6 "to: $1" "$API_LOG" | grep -oE '(^|[^0-9])[0-9]{6}([^0-9]|$)' |
        grep -oE '[0-9]{6}' | tail -1 || true)
      [ -n "$code" ] && break
    fi
    sleep 1
  done
  printf '%s' "$code"
}

# The fixtures again for one journey's data (the session link is not used).
more_fixtures() { # <tag suffix> [dev-fixtures options …]
  local suffix=$1
  shift
  bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "$MEMBER" --partner "$PARTNER" \
    --tag "${TAG}${suffix}" "$@" >/dev/null 2>"$IDS" || { cat "$IDS" >&2; exit 1; }
}

more_candidates() { # <tag suffix> <count>
  bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "$MEMBER" --partner "$PARTNER" \
    --tag "${TAG}$1" --candidates "$2" >/dev/null 2>"$IDS" || { cat "$IDS" >&2; exit 1; }
}

signed_in=0
sign_in() {
  local link
  link=$(bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "$MEMBER" --partner "$PARTNER" \
    --tag "$TAG" --incoming-like --photos 3 2>"$IDS" |
    grep '^oneminitman://dev-session?rt=' || true)
  [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
  CONVERSATION_ID=$(sed -nE 's/.*conversation ([0-9a-f-]{36}).*/\1/p' "$IDS")
  GROUP_ID=$(sed -nE 's/.*group ([0-9a-f-]{36}).*/\1/p' "$IDS")
  open_link "$link"
  unset link
  signed_in=1
}
CONVERSATION_ID=""
GROUP_ID=""
signed_up=0

for journey in "${JOURNEYS[@]}"; do
  case "$journey" in
    signup)
      city=$(check "$SIGNUP_EMAIL" | field .liveCityId)
      if ! maestro_run signed-out/signup-email-start -e EMAIL="$SIGNUP_EMAIL"; then
        fail signup "up to the code"
        continue
      fi
      # This run's address only: the sink's `to:` line, then the first 6-digit run after it.
      otp=$(code_for "$SIGNUP_EMAIL")
      if [ -z "$otp" ]; then
        fail signup "no code for this run's address in the local sink"
        continue
      fi
      if maestro_run signed-out/signup-email-finish -e OTP="$otp" -e PASSWORD="$SIGNUP_PASSWORD" \
        -e CITY_ID="$city"; then
        state=$(check "$SIGNUP_EMAIL" | field .status)
        if [ "$state" = active ]; then
          pass signup
          signed_up=1
        else
          fail signup "member is ${state}"
        fi
      else
        fail signup
      fi
      unset otp
      ;;
    onboarding)
      city=$(check "$ONBOARD_EMAIL" | field .liveCityId)
      link=$(bun --env-file="$ENV_FILE" src/cli/dev-member-seed.ts --email "$ONBOARD_EMAIL" \
        --status onboarding --step 3 2>"$IDS" | grep '^oneminitman://dev-session?rt=' || true)
      [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
      open_link "$link"
      unset link
      # The device is now this member's; the signed-in journeys sign their own member in.
      signed_in=0
      if maestro_run signed-in/onboarding-from-name -e PASSWORD="$SIGNUP_PASSWORD" \
        -e CITY_ID="$city"; then
        state=$(check "$ONBOARD_EMAIL" | field .status)
        [ "$state" = active ] && pass onboarding || fail onboarding "member is ${state}"
      else
        fail onboarding
      fi
      ;;
    offline-relaunch | offline-start | offline-start-settings)
      if ! android; then
        skip "$journey" "Android only: Maestro cannot cut an iOS simulator's network"
        continue
      fi
      if [ -z "${ANDROID_RELEASE_APK:-}" ] || [ ! -f "$ANDROID_RELEASE_APK" ]; then
        skip "$journey" "needs ANDROID_RELEASE_APK, a local release build: a debug build cannot start offline"
        continue
      fi
      if [ "${release_installed:-0}" != 1 ]; then
        adb -s "$DEVICE" install -r "$ANDROID_RELEASE_APK" >/dev/null || { fail "$journey" "release build not installed"; continue; }
        release_installed=1
      fi
      # A clean install (clearState), signed out: the device is signed out afterwards.
      signed_in=0
      if maestro_run "signed-out/$journey"; then pass "$journey"; else fail "$journey"; fi
      ;;
    chat-replay)
      # P-1229 (TRX-1003): ES6 and the outbox replay. Android only, as the offline flows.
      if ! android; then
        skip "$journey" "Android only: Maestro cannot cut an iOS simulator's network"
        continue
      fi
      [ $signed_in = 1 ] || sign_in
      if ! maestro_run "signed-in/$journey" -e CONVERSATION_ID="$CONVERSATION_ID" \
        -e TEXT_A="$REPLAY_TEXT first" -e TEXT_B="$REPLAY_TEXT second" \
        -e TEXT_C="$REPLAY_TEXT third"; then
        fail "$journey"
        continue
      fi
      # The server's rows: the two sent in order, once each, and never the deleted one.
      sent=$(check "$MEMBER" --text-prefix "$REPLAY_TEXT" | jq -c .sentTexts)
      if [ "$sent" = "$(jq -nc --arg t "$REPLAY_TEXT" '[$t + " first", $t + " second"]')" ]; then
        pass "$journey"
      else
        fail "$journey" "database check: $sent"
      fi
      ;;
    offline-banner | offline-banner-retry)
      if ! android; then
        skip "$journey" "Android only: Maestro cannot cut an iOS simulator's network"
        continue
      fi
      [ $signed_in = 1 ] || sign_in
      if maestro_run "signed-in/$journey"; then pass "$journey"; else fail "$journey"; fi
      ;;
    smoke | tab-shell | restart)
      [ $signed_in = 1 ] || sign_in
      if maestro_run "signed-in/$journey"; then pass "$journey"; else fail "$journey"; fi
      ;;
    d4-report-block | d1-react | d7-match | pm-edit)
      [ $signed_in = 1 ] || sign_in
      case "$journey" in
        d4-report-block) more_candidates r 2 ;;
        d1-react) more_candidates d 3 ;;
      esac
      before=$(check "$MEMBER")
      if ! maestro_run "signed-in/$journey" -e BIO_TEXT="$BIO_TEXT"; then
        fail "$journey"
        continue
      fi
      after=$(check "$MEMBER")
      # What the flow must have written, read from the database.
      case "$journey" in
        d4-report-block) expect='(.reports - $b.reports) >= 1 and (.blocks - $b.blocks) >= 1' ;;
        d1-react)
          expect='((.reactions.like // 0) - ($b.reactions.like // 0)) >= 1
            and ((.reactions.somewhat // 0) - ($b.reactions.somewhat // 0)) >= 1
            and ((.reactions.pass // 0) - ($b.reactions.pass // 0)) >= 1'
          ;;
        d7-match) expect='((.reactions.like // 0) - ($b.reactions.like // 0)) >= 1' ;;
        pm-edit) expect=".bio == \"${BIO_TEXT}\"" ;;
      esac
      if [ "$(jq -n --argjson a "$after" --argjson b "$before" "\$a | $expect")" = true ]; then
        pass "$journey"
      else
        fail "$journey" "database check"
      fi
      ;;
    chat-details | group-info | discovery-settings | profile-more | security | help | \
      states-by-link | chat-unmatch)
      [ $signed_in = 1 ] || sign_in
      case "$journey" in
        # D7F filters a received list: d7-match liked the first one back.
        discovery-settings) more_fixtures k --incoming-like ;;
        # BL4: a plan set to end.
        states-by-link) more_fixtures b --billing cancelled ;;
      esac
      if maestro_run "signed-in/$journey" -e CONVERSATION_ID="$CONVERSATION_ID" \
        -e GROUP_ID="$GROUP_ID" -e PROMPT_TEXT="$PROMPT_TEXT" -e FEEDBACK_TEXT="$FEEDBACK_TEXT"; then
        pass "$journey"
      else
        fail "$journey"
      fi
      # The match is gone: the next sign-in writes a new one.
      [ "$journey" = chat-unmatch ] && signed_in=0
      ;;
    intro-decide | direct-spec | request-accept | es1-empty | as6-capped)
      # P-1196 (TRX-970): D6 to MF3, D11 and H8; P-1228 (TRX-1002): ES1 and AS6. Each on its own
      # fixtures, undone afterwards. intro-decide runs after direct-spec, which starts from a D1
      # card: after an intro-decide that failed mid-intro, D1 showed no card.
      [ $signed_in = 1 ] || sign_in
      B_STATES=1
      case "$journey" in
        intro-decide) more_fixtures n --intro ;;
        direct-spec) more_fixtures e --plan gold --candidates 1 ;;
        request-accept) more_fixtures q --request ;;
        es1-empty) more_fixtures y --no-scarcity ;;
        as6-capped) more_fixtures c --capped ;;
      esac
      MATCH_ID=$(sed -nE 's/.*intro [0-9a-f-]{36} match ([0-9a-f-]{36}).*/\1/p' "$IDS")
      reply_pid=""
      if [ "$journey" = intro-decide ]; then
        # P-1228: the other member's message, once the member has started the intro (the fixture
        # refuses until it is live); best effort, for up to 2 minutes.
        (for _ in $(seq 1 60); do
          bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "$MEMBER" --partner "$PARTNER" \
            --tag "${TAG}n" --intro-reply >/dev/null 2>&1 && exit 0
          sleep 2
        done) &
        reply_pid=$!
      fi
      if maestro_run "signed-in/$journey" -e MATCH_ID="$MATCH_ID" -e INTRO_TEXT="$INTRO_TEXT" \
        -e NOTE_TEXT="$NOTE_TEXT"; then
        pass "$journey"
      else
        fail "$journey"
      fi
      [ -z "$reply_pid" ] || kill "$reply_pid" 2>/dev/null || true
      clean_states
      ;;
    b-grace | b-trial | b-received | b-intro | b-article-group | b-restricted)
      [ $signed_in = 1 ] || sign_in
      B_STATES=1
      case "$journey" in
        b-grace) more_fixtures g --billing grace ;;
        b-trial) more_fixtures t --billing trialing ;;
        b-received)
          more_fixtures r --plan gold --incoming-somewhat --request --spotlight --international
          ;;
        b-intro) more_fixtures i --intro ;;
        b-article-group) more_fixtures a --help-article --open-group ;;
        b-restricted) more_fixtures x --standing restricted ;;
      esac
      MATCH_ID=$(sed -nE 's/.*intro [0-9a-f-]{36} match ([0-9a-f-]{36}).*/\1/p' "$IDS")
      OPEN_GROUP_ID=$(sed -nE 's/.*open group ([0-9a-f-]{36}).*/\1/p' "$IDS")
      if maestro_run "signed-in/$journey" -e MATCH_ID="$MATCH_ID" -e OPEN_GROUP_ID="$OPEN_GROUP_ID"; then
        pass "$journey"
      else
        fail "$journey"
      fi
      clean_states
      ;;
    a11y)
      # P-1387: the signed-out screens (a clean install), then signed in with an unstarted intro,
      # each at both text sizes. Fails on the first size that fails, and puts the size back.
      a11y_ok=1
      signed_in=0
      for scale in normal large; do
        text_size "$scale"
        maestro_run signed-out/a11y-signed-out -e SCALE="$scale" || { a11y_ok=0; break; }
      done
      text_size normal
      if [ $a11y_ok = 1 ]; then
        sign_in
        B_STATES=1
        more_fixtures w --intro
        MATCH_ID=$(sed -nE 's/.*intro [0-9a-f-]{36} match ([0-9a-f-]{36}).*/\1/p' "$IDS")
        for scale in normal large; do
          text_size "$scale"
          maestro_run signed-in/a11y -e SCALE="$scale" -e CONVERSATION_ID="$CONVERSATION_ID" \
            -e MATCH_ID="$MATCH_ID" || { a11y_ok=0; break; }
        done
        text_size normal
        clean_states
      fi
      if [ $a11y_ok = 1 ]; then pass a11y; else fail a11y "at the ${scale} text size"; fi
      ;;
    a11y-tabs)
      # P-1403: a new active member, nothing unread, so no tab has a badge.
      link=$(bun --env-file="$ENV_FILE" src/cli/dev-member-seed.ts --email "tabs.${TAG}@example.test" \
        --status active 2>"$IDS" | grep '^oneminitman://dev-session?rt=' || true)
      [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
      open_link "$link"
      unset link
      # The device is now this member's; the signed-in journeys sign their own member in.
      signed_in=0
      if maestro_run signed-in/a11y-tabs; then pass "$journey"; else fail "$journey"; fi
      ;;
    b-suspended)
      # Suspended (fixture only, not the sanction path): signed out everywhere, so the member
      # signs in by password on a clean install, gets a code by e-mail, and lands on H6.
      B_STATES=1
      more_fixtures s --password "$MEMBER_PASSWORD" --standing suspended
      signed_in=0
      seen=$(mails_to "$MEMBER")
      if ! maestro_run signed-out/auth-sign-in-start -e EMAIL="$MEMBER" \
        -e PASSWORD="$MEMBER_PASSWORD"; then
        fail b-suspended "up to the code"
        clean_states
        continue
      fi
      otp=$(code_for "$MEMBER" "$seen")
      if [ -z "$otp" ]; then
        fail b-suspended "no new code for the member in the local sink"
      elif maestro_run signed-out/auth-sign-in-finish -e OTP="$otp" -e LANDING_ID=screen.H6; then
        pass b-suspended
      else
        fail b-suspended
      fi
      unset otp
      clean_states
      ;;
    age-blocked)
      link=$(bun --env-file="$ENV_FILE" src/cli/dev-member-seed.ts --email "$AGE_EMAIL" \
        --status onboarding --step 5 2>"$IDS" | grep '^oneminitman://dev-session?rt=' || true)
      [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
      open_link "$link"
      unset link
      signed_in=0
      if maestro_run signed-in/age-blocked; then pass age-blocked; else fail age-blocked; fi
      ;;
    as1-warning)
      # P-1437: a member of this run's own with a warning (the ledger is append-only, so never the
      # shared fixture member), signed in by the session link.
      link=$(bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "warn.${TAG}@example.test" \
        --partner "warn.partner.${TAG}@example.test" --tag "${TAG}w" --warning 2>"$IDS" |
        grep '^oneminitman://dev-session?rt=' || true)
      [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
      open_link "$link"
      unset link
      signed_in=0
      if maestro_run signed-in/as1-warning; then pass as1-warning; else fail as1-warning; fi
      ;;
    age-check)
      # P-1438: a member of this run's own with an open age check, signed in by the session link.
      link=$(bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "age.${TAG}@example.test" \
        --partner "age.partner.${TAG}@example.test" --tag "${TAG}a" --age-check 2>"$IDS" |
        grep '^oneminitman://dev-session?rt=' || true)
      [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
      open_link "$link"
      unset link
      signed_in=0
      if maestro_run signed-in/age-check; then pass age-check; else fail age-check; fi
      ;;
    account-delete)
      # P-1433: a member of this run's own (never the shared fixture member), with a password, so
      # a failed step never leaves a deletion set on an account other journeys use. Signed in by
      # the session link; AS2–AS4 set the deletion; signed in again by password, AS5 keeps it.
      delete_email="delete.${TAG}@example.test"
      link=$(bun --env-file="$ENV_FILE" src/cli/dev-fixtures.ts --member "$delete_email" \
        --partner "delete.partner.${TAG}@example.test" --tag "${TAG}x" \
        --password "$MEMBER_PASSWORD" 2>"$IDS" | grep '^oneminitman://dev-session?rt=' || true)
      [ -n "$link" ] || { cat "$IDS" >&2; exit 1; }
      open_link "$link"
      unset link
      signed_in=0
      if ! maestro_run signed-in/account-delete -e PASSWORD="$MEMBER_PASSWORD"; then
        fail account-delete "AS2 to AS4"
        continue
      fi
      state=$(check "$delete_email" | field .status)
      if [ "$state" != deletion_pending ]; then
        fail account-delete "after AS3 the member is ${state}"
        continue
      fi
      seen=$(mails_to "$delete_email")
      if ! maestro_run signed-out/auth-sign-in-start -e EMAIL="$delete_email" \
        -e PASSWORD="$MEMBER_PASSWORD"; then
        fail account-delete "signing in again, up to the code"
        continue
      fi
      otp=$(code_for "$delete_email" "$seen")
      if [ -z "$otp" ] ||
        ! maestro_run signed-out/auth-sign-in-finish -e OTP="$otp" -e LANDING_ID=screen.AS5; then
        fail account-delete "signing in again to AS5"
        continue
      fi
      unset otp
      if maestro_run signed-in/account-keep; then
        state=$(check "$delete_email" | field .status)
        if [ "$state" = active ]; then pass account-delete; else fail account-delete "kept, but ${state}"; fi
      else
        fail account-delete "AS5 Keep"
      fi
      ;;
    auth-sign-in | auth-reset | auth-locked)
      # The sign-up journey's account: the only one here with a password.
      if [ $signed_up != 1 ]; then
        skip "$journey" "needs this run's sign-up account: run signup first"
        continue
      fi
      signed_in=0
      case "$journey" in
        auth-locked)
          if maestro_run signed-out/auth-locked -e EMAIL="$SIGNUP_EMAIL"; then
            pass auth-locked
          else
            fail auth-locked
          fi
          ;;
        *)
          step=${journey#auth-}
          seen=$(mails_to "$SIGNUP_EMAIL")
          if ! maestro_run "signed-out/auth-${step}-start" -e EMAIL="$SIGNUP_EMAIL" \
            -e PASSWORD="$SIGNUP_PASSWORD"; then
            fail "$journey" "up to the code"
            continue
          fi
          otp=$(code_for "$SIGNUP_EMAIL" "$seen")
          if [ -z "$otp" ]; then
            fail "$journey" "no new code for this run's address in the local sink"
            continue
          fi
          if maestro_run "signed-out/auth-${step}-finish" -e OTP="$otp" \
            -e NEW_PASSWORD="$NEW_PASSWORD"; then
            pass "$journey"
          else
            fail "$journey"
          fi
          unset otp
          ;;
      esac
      ;;
    *) fail "$journey" "unknown journey" ;;
  esac
done
exit $status
