#!/bin/sh
set -eu

# Env:
#   GH_BIN         installed gh binary
#   GH_CONFIG_DIR  gh config directory shared with the tool shells
#   SEED_PATH      read-only seeded config volume carrying github.env

token_file="$SEED_PATH/github.env"
[ -f "$token_file" ] || exit 0
token=$(sed -n 's/^GITHUB_TOKEN=//p' "$token_file" | head -1)
[ -n "$token" ] || exit 0

# Hermes scrubs the token from tool shells, so gh authenticates from its own
# file store. Re-running also refreshes a rotated token.
if printf '%s' "$token" | "$GH_BIN" auth login --with-token; then
    "$GH_BIN" auth status || true
else
    echo "gh: login with the configured token failed; tool shells stay unauthenticated" >&2
fi
