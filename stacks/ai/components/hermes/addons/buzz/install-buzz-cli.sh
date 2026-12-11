#!/bin/sh
set -eu

# Env:
#   DATA_PATH  writable profile volume
#   USER_ID    uid/gid that owns the installed binary

bin="$DATA_PATH/.local/bin/buzz"

mkdir -p "$DATA_PATH/.local/bin"
# sprig is a multi-call binary: the `buzz` symlink in its image selects the CLI.
cp /usr/local/bin/sprig "$bin"
chmod 0755 "$bin"
chown "$USER_ID:$USER_ID" "$bin"
