#!/bin/sh
set -eu

# Env:
#   COMFYUI_URL  endpoint of the ComfyUI the backend submits workflows to
#   HERMES_BIN   the gateway's own CLI
#   HERMES_HOME  the profile volume whose config.yaml is being written
#   PLUGINS      plugins.enabled, the same list the launch profile loads
#   SEED_PATH    read-only seeded config volume carrying the plugin files
#   USER_NAME    runtime user the gateway writes its config as
#   USER_ID      uid/gid of that user, for handing files back

[ -n "${COMFYUI_URL:-}" ] || exit 0

failed=0

# This step runs as root, but config.yaml has to stay writable by the runtime
# user. The init container's PATH does not include /command, so a bare
# `s6-setuidgid` lookup fails and every write is skipped — resolve the tool by
# absolute path, and when it is absent write as root and hand the file back.
as_runtime() {
    if [ "$(id -u)" != "0" ]; then
        "$@"
        return $?
    fi
    if [ -x /command/s6-setuidgid ]; then
        /command/s6-setuidgid "$USER_NAME" "$@"
        return $?
    fi
    "$@"
    status=$?
    if [ "$status" = "0" ] && [ -n "${USER_ID:-}" ] && [ -f "$HERMES_HOME/config.yaml" ]; then
        chown "$USER_ID:$USER_ID" "$HERMES_HOME/config.yaml"
    fi
    return "$status"
}

# A failed write means the backend stays unconfigured, so it has to be visible:
# the old form exited 0 after a failed write and the pod started without it.
set_config() {
    if ! as_runtime "$HERMES_BIN" "$@"; then
        echo "seed-image-gen: could not set $*" >&2
        failed=1
    fi
}

# Re-copied every start, so an image upgrade replaces the backend.
plugin="$HERMES_HOME/plugins/image_gen/comfyui"
mkdir -p "$plugin"
cp -f "$SEED_PATH/image_gen_comfyui.py" "$plugin/__init__.py"
cp -f "$SEED_PATH/image_gen_comfyui.yaml" "$plugin/plugin.yaml"
if [ -f "$SEED_PATH/image_gen_workflow.json" ]; then
    cp -f "$SEED_PATH/image_gen_workflow.json" "$plugin/workflow.json"
else
    rm -f "$plugin/workflow.json"
fi
chown -R "$USER_ID:$USER_ID" "$HERMES_HOME/plugins/image_gen"

set_config config set image_gen.provider comfyui
set_config config set image_gen.comfyui.base_url "$COMFYUI_URL"
if [ -f "$plugin/workflow.json" ]; then
    set_config config set image_gen.comfyui.workflow_file "$plugin/workflow.json"
fi
set_config config set plugins.enabled \
    "[\"$(printf '%s' "$PLUGINS" | sed 's/,/","/g')\"]"

# A named profile loads plugins from its own directory, so each gets a copy.
for profile_dir in "$HERMES_HOME"/profiles/*/; do
    [ -d "$profile_dir" ] || continue
    name=$(basename "$profile_dir")
    dest="$profile_dir/plugins/image_gen/comfyui"
    mkdir -p "$dest"
    cp -R "$plugin/." "$dest/"
    chown -R "$USER_ID:$USER_ID" "$dest"
    if [ -f "$dest/workflow.json" ]; then
        set_config -p "$name" config set image_gen.comfyui.workflow_file \
            "$dest/workflow.json"
    fi
    if [ -f "$profile_dir/config.yaml" ]; then
        chown "$USER_ID:$USER_ID" "$profile_dir/config.yaml"
    fi
done

# The root fallback above writes the config as root, so the backup is root-owned.
if [ -n "${USER_ID:-}" ] && [ -d "$HERMES_HOME/backups" ]; then
    chown -R "$USER_ID:$USER_ID" "$HERMES_HOME/backups"
fi

exit "$failed"
