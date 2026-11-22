#!/bin/sh
set -eu

# Env:
#   SEED_RATIO  stop seeding once uploaded/downloaded reaches this ratio

file=/config/settings.json

# A fresh config starts from the image's defaults: the daemon's service check
# reads rpc-port from this file, so it has to exist before the container starts.
[ -f "$file" ] || cp /defaults/settings.json "$file"

jq --argjson ratio "$SEED_RATIO" \
    '.["ratio-limit"] = $ratio | .["ratio-limit-enabled"] = true' \
    "$file" > "$file.tmp"
mv "$file.tmp" "$file"
