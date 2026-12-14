# Mempool

|                 |                                                |
| --------------- | ---------------------------------------------- |
| Homepage        | https://mempool.space/                         |
| Source code     | https://github.com/mempool/mempool/tree/master |
| Releases        | https://github.com/mempool/mempool/releases    |
| Docker backend  | https://hub.docker.com/r/mempool/backend       |
| Docker frontend | https://hub.docker.com/r/mempool/frontend      |

Mempool provides a visualization of the Bitcoin blockchain and acts as a block explorer. This allows you to inspect transactions and your addresses privately.

## Prerequisites

Requires [`mariadb-operator`](../../../../components/data/mariadb-operator/mariadb-operator.md) enabled in the root stack.

```sh
pulumi config set mariadb-operator:enabled true
pulumi up
```

## Basic configuration

```sh
# Enable component
pulumi config set mempool:enabled true

# Optional configuration
pulumi config set mempool:backend/image mempool/backend:v3.3.2
pulumi config set mempool:frontend/image mempool/frontend:v3.3.2
pulumi config set mempool:frontend/hostname explorer # public frontend hostname
pulumi config set mempool:backend/hostname mempool-backend # cluster-internal backend hostname

pulumi up

# Store root password in Pulumi config to avoid having to reset it later on backup restore
./scripts/mariadb-password.sh <app>
```

This will deploy Mempool frontend and backend connected to your Bitcoin node and Electrs server.

You can access the frontend at https://mempool/

## Pocket ID Launcher

Mempool does not support OIDC, but it can appear in Pocket ID's App Dashboard as
a launcher restricted to `admin` and `mempool-users`
(`mempool:auth/allowedGroups`):

```sh
cd stacks/bitcoin
./components/mempool/pocket-mempool.sh
```

Do not apply the `mempool:auth` commands printed by the script; Mempool uses
the client only as a Pocket ID launcher and does not support OIDC login.
