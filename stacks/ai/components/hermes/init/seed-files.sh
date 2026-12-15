#!/bin/sh
set -eu

# Env:
#   DATA_PATH        writable profile volume
#   SEED_PATH        read-only seeded config volume
#   USER_ID          uid/gid that owns the seeded files
#   RECREATE_CONFIG  "true" overwrites config.yaml, otherwise only when missing
#   ENV_FILES        comma-separated `*.env` files merged into the launch profile's .env

mkdir -p "$DATA_PATH/workspace" "$DATA_PATH/scripts"

if [ "$RECREATE_CONFIG" = "true" ]; then
    cp -f "$SEED_PATH/config.yaml" "$DATA_PATH/config.yaml"
elif [ ! -s "$DATA_PATH/config.yaml" ]; then
    cp "$SEED_PATH/config.yaml" "$DATA_PATH/config.yaml"
fi

# Routes are not copied here: `webhook_subscriptions.json` is a map the dashboard
# also writes, so the `seed-routes` step merges the deploy's routes into the
# volume copy instead (this image has no JSON parser).

# `SOUL.md` is seeded and merged by `seed-soul`, which runs in the app image and
# only rewrites the addon block. The rest of the persona stays user-owned.

# Hermes strips credentials from tool subprocesses, so each token also lives in
# .env, where the bundled skill for that host reads it. A key that comes from a
# Secret replaces whatever the agent wrote there.
seed_env_into() {
    env_file=$1
    target=$2
    [ -f "$env_file" ] || return 0
    keys=$(cut -d= -f1 "$env_file" | paste -sd'|' -)
    touch "$target"
    grep -v -E "^(${keys})=" "$target" > "$target.tmp" || true
    cat "$env_file" >> "$target.tmp"
    mv "$target.tmp" "$target"
    chown "$USER_ID:$USER_ID" "$target"
}

printf '%s\n' "${ENV_FILES:-}" | tr ',' '\n' | while IFS= read -r name; do
    if [ -n "$name" ]; then
        seed_env_into "$SEED_PATH/$name" "$DATA_PATH/.env"
    fi
done

# Named profiles are seeded by `seed-profiles`, which also creates them: their
# `.env` belongs to that step so a profile created during this start gets its key
# in the same run.

chown -R "$USER_ID:$USER_ID" "$DATA_PATH/workspace" "$DATA_PATH/config.yaml"
