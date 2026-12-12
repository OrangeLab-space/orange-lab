#!/bin/sh
set -eu

# Env:
#   BUZZ_CLI         installed CLI (the one the adapter shells out to)
#   BUZZ_RELAY_URL   relay the key belongs to
#   DATA_PATH        writable profile volume
#   PROFILE_NAME / PROFILE_PICTURE / PROFILE_ABOUT   wanted kind-0 fields
#   BUZZ_PRIVATE_KEY arrives from the pod secret via envFrom

state="$DATA_PATH/.local/state/buzz-profile"
wanted="$(printf '%s\n%s\n%s' "$PROFILE_NAME" "$PROFILE_PICTURE" "$PROFILE_ABOUT")"

# A relay rebuilt without its database loses the kind-0, so republish whenever
# the relay holds none; the marker only stops a restart from reverting an edit
# made in the app.
existing="$("$BUZZ_CLI" users get 2>/dev/null || true)"
case "$existing" in
    *'"pubkey"'*) has_profile=1 ;;
    *) has_profile=0 ;;
esac

if [ "$has_profile" = 1 ] && [ -f "$state" ] && [ "$(cat "$state")" = "$wanted" ]; then
    exit 0
fi

if "$BUZZ_CLI" users set-profile \
    --name "$PROFILE_NAME" \
    --avatar "$PROFILE_PICTURE" \
    --about "$PROFILE_ABOUT" >/dev/null 2>&1; then
    mkdir -p "$(dirname "$state")"
    printf '%s' "$wanted" > "$state"
else
    # Best effort: an unadmitted key must not block the rest of the pod. The
    # adapter stays down with "returned no profile" until the key is admitted.
    echo "buzz: profile not seeded (is the key a relay member?)" >&2
fi
