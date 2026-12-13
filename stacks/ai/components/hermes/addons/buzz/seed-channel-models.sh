#!/usr/bin/env bash
set -euo pipefail

# Env:
#   CHANNEL_MODELS  JSON map of channel uuid to model id owned by this deploy
#   DATA_PATH       writable profile volume, also HERMES_HOME
#   HERMES_BIN      Hermes CLI inside the image venv
#   PYTHON_BIN      Python interpreter inside the image venv
#   SEED_PATH       read-only seeded config volume carrying merge-channel-models.py
#   USER_ID         uid/gid that owns the config file

export HERMES_HOME="$DATA_PATH"

marker="$DATA_PATH/.local/state/buzz-channel-models"
models="${CHANNEL_MODELS:-}"
[ -n "$models" ] || models='{}'
if [ "$models" = "{}" ] && [ ! -f "$marker" ]; then
    exit 0
fi

#
# Merge the deploy's overrides, keeping channels it does not own
#

mkdir -p "$(dirname "$marker")"
current=$("$HERMES_BIN" config get --json --raw platforms.buzz.channel_overrides 2>/dev/null || printf '{}')
merged=$(printf '%s' "$current" | CHANNEL_MODELS="$models" "$PYTHON_BIN" "$SEED_PATH/merge-channel-models.py" "$marker")
"$HERMES_BIN" config set platforms.buzz.channel_overrides "$merged"

chown "$USER_ID:$USER_ID" "$DATA_PATH/config.yaml"
chown "$USER_ID:$USER_ID" "$marker" 2>/dev/null || true
if [ -d "$DATA_PATH/backups" ]; then
    chown -R "$USER_ID:$USER_ID" "$DATA_PATH/backups"
fi
