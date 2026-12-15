#!/usr/bin/env bash
set -euo pipefail

# Env:
#   DATA_PATH              writable launch profile volume (also profile root)
#   SEED_PATH              read-only seeded config volume
#   HERMES_BIN             Hermes CLI inside the image venv
#   MODEL_CONFIG           JSON model block the deploy re-applies on every start
#   PYTHON_BIN             Python interpreter inside the image venv
#   PROFILES               comma-separated profile names to create and seed
#   PROFILE_CONFIG         tab-separated `key<TAB>json` lines seeded on creation
#   PROFILE_ROUTES         JSON list of sender routes owned by this deploy
#   MODEL_REASONING_EFFORT agent.reasoning_effort re-applied on every start
#   STT_CONFIG             JSON stt block the deploy re-applies on every start
#   USER_ID                uid/gid that owns the created profile files
#   WEBAPP_CONFIG          JSON webapp block the deploy re-applies on every start

export HERMES_HOME="$DATA_PATH"
export HOME="$DATA_PATH"

# A model switch changes the window; re-detect it instead of trusting the cache.
rm -f "$DATA_PATH/context_length_cache.yaml"

hermes() {
    "$HERMES_BIN" "$@"
}

#
# Launch profile model
#

apply_model() {
    if [ -n "${MODEL_CONFIG:-}" ]; then
        hermes "$@" config set --force model "$MODEL_CONFIG"
    fi
}

# v0.23.6 does not list the key, but the runtime reads it; --force skips the notice.
apply_reasoning() {
    if [ -n "${MODEL_REASONING_EFFORT:-}" ]; then
        hermes "$@" config set --force agent.reasoning_effort "$MODEL_REASONING_EFFORT"
    fi
}

apply_stt() {
    if [ -n "${STT_CONFIG:-}" ]; then
        hermes "$@" config set --force stt "$STT_CONFIG"
    fi
}

clear_compression() {
    hermes "$@" config unset auxiliary.compression 2>/dev/null || true
}

apply_deploy_config() {
    apply_model "$@"
    apply_reasoning "$@"
    apply_stt "$@"
    clear_compression "$@"
}

apply_deploy_config

#
# Launch profile routing
#

current_routes=$(hermes config get --json --raw gateway.profile_routes 2>/dev/null || printf '[]')
merged_routes=$(printf '%s' "$current_routes" | "$PYTHON_BIN" "$SEED_PATH/merge-routes.py")
hermes config set gateway.multiplex_profiles true
hermes config set gateway.profile_routes "$merged_routes"
# The gateway serves the Webapp from the launch profile's config only.
hermes config set --force webapp "$WEBAPP_CONFIG"
chown "$USER_ID:$USER_ID" "$DATA_PATH/config.yaml"

#
# Named profiles
#

seed_profile_config() {
    local name=$1
    local dir="$DATA_PATH/profiles/$name"

    while IFS=$'\t' read -r key value; do
        [ -n "$key" ] || continue
        hermes -p "$name" config set "$key" "$value"
    done <<< "$PROFILE_CONFIG"

    mkdir -p "$dir/workspace"
    hermes -p "$name" config set terminal.cwd "$dir/workspace"

    chown "$USER_ID:$USER_ID" "$DATA_PATH/profiles"
    chown -R "$USER_ID:$USER_ID" "$dir"
}

seed_profile_env() {
    local name=$1
    local target="$DATA_PATH/profiles/$name/.env"
    local tmp="$target.tmp"

    if [ -f "$target" ]; then
        grep -v -E '^(OPENAI_API_KEY|API_SERVER_KEY)=' "$target" > "$tmp" || true
    else
        : > "$tmp"
    fi

    for seed_file in "$SEED_PATH/openai.env" "$SEED_PATH/api-server-$name.env"; do
        [ -s "$seed_file" ] || continue
        cat "$seed_file" >> "$tmp"
    done

    chmod 600 "$tmp"
    chown "$USER_ID:$USER_ID" "$tmp"
    mv "$tmp" "$target"
}

IFS=',' read -r -a profile_list <<< "${PROFILES:-}"
for name in "${profile_list[@]}"; do
    [ -n "$name" ] || continue
    if [ ! -d "$DATA_PATH/profiles/$name" ]; then
        hermes profile create "$name" --no-alias
        seed_profile_config "$name"
    fi
    rm -f "$DATA_PATH/profiles/$name/context_length_cache.yaml"
    apply_deploy_config -p "$name"
    chown "$USER_ID:$USER_ID" "$DATA_PATH/profiles/$name/config.yaml"
    seed_profile_env "$name"
done

# `hermes config set` writes backups beside each config as this root step; hand
# them to the runtime user or the gateway cannot rotate them later.
for dir in "$DATA_PATH/backups" "$DATA_PATH/profiles"; do
    if [ -d "$dir" ]; then
        chown -R "$USER_ID:$USER_ID" "$dir"
    fi
done
