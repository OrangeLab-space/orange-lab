#!/usr/bin/env bash
set -euo pipefail

usage() {
    cat <<EOF
Usage: $0 [options]

Print the npub of the application's wn-agent connector. One account serves the
whole application; named profiles are reached through gateway.profile_routes,
not through npubs of their own.

Optional parameters (defaults match the AI stack):
  --namespace <ns>        Kubernetes namespace (default: hermes)
  --deployment <name>     Deployment whose pod runs the connector (default: hermes)
  --home <path>           Connector home (default: /opt/data/marmot-agents/hermes)
  --container <name>      Container holding the wn-agent binary (default: hermes)
  --binary <path>         wn-agent binary (default: wn-agent, resolved from PATH)
  -h, --help              Show this help

The first run on a fresh profile creates the identity and publishes its key
package, so the printed npub can be invited straight away. Later runs reuse the
account and repair the published key package.

The control socket only accepts its owning account, so the request drops to the
socket owner (wn-agent refuses root).
EOF
}

namespace='hermes'
deployment='hermes'
container='hermes'
home='/opt/data/marmot-agents/hermes'
binary='wn-agent'

while (($# > 0)); do
    case "$1" in
        --namespace) namespace="$2"; shift 2 ;;
        --deployment) deployment="$2"; shift 2 ;;
        --container) container="$2"; shift 2 ;;
        --home) home="$2"; shift 2 ;;
        --binary) binary="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *)
            printf 'Unknown argument: %s\n\n' "$1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

exec_args=(exec "deploy/$deployment")
if [[ -n $container ]]; then
    exec_args+=(-c "$container")
fi

socket="$home/dev/wn-agent.sock"

#
# wn-agent rejects root and the socket only accepts its owner, so read the
# socket's uid inside the container and re-exec the bootstrap request as it.
#
# shellcheck disable=SC2016 # $1/$@ expand inside the container, not here
output=$(kubectl -n "$namespace" "${exec_args[@]}" -- sh -c '
    uid=$(stat -c %u "$1"); shift
    exec setpriv --reuid="$uid" --regid="$uid" --clear-groups "$@"
' sh "$socket" "$binary" bootstrap --home "$home" --socket "$socket" --json)

if ! jq -er '.npub' <<< "$output"; then
    printf 'no npub in bootstrap output\n' >&2
    exit 1
fi
