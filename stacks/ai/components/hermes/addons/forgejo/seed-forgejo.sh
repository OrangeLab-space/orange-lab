#!/bin/sh
set -eu

# Env:
#   DATA_PATH  writable profile volume
#   SEED_PATH  read-only seeded config volume carrying forgejo.py
#   USER_ID    uid/gid that owns the copied script

# The gateway resolves a route script against $DATA_PATH/scripts and refuses a
# path outside it, so the file is copied rather than read from the seed volume.
mkdir -p "$DATA_PATH/scripts"
cp -f "$SEED_PATH/forgejo.py" "$DATA_PATH/scripts/forgejo.py"
chmod 755 "$DATA_PATH/scripts/forgejo.py"
chown "$USER_ID:$USER_ID" "$DATA_PATH/scripts/forgejo.py"
