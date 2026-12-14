# Bitcoin Core

|              |                                                                             |
| ------------ | --------------------------------------------------------------------------- |
| Homepage     | https://bitcoincore.org/                                                    |
| Releases     | https://github.com/bitcoin/bitcoin/releases                                 |
| Docker image | https://hub.docker.com/r/ruimarinho/bitcoin-core                            |
| Dockerfile   | https://github.com/ruimarinho/docker-bitcoin-core/blob/master/32/Dockerfile |

Bitcoin Core is the reference implementation of the Bitcoin protocol. The node uses persistent volume storage mounted at `/data`.

```sh
pulumi config set bitcoin-core:enabled true

# (Recommended) Lock version
pulumi config set bitcoin-core:image ruimarinho/bitcoin-core:32.1

# Optional configuration
pulumi config set bitcoin-core:commandArgs "-datadir=/data -maxuploadtarget=500"
# Required only with network/public=true. Port forwarding needs to be setup for port 8333.
pulumi config set bitcoin-core:externalip <public-ip>
# Increase number of peer connections (default 20)
pulumi config set bitcoin-core:maxconnections 50
# Note: Pruned nodes are incompatible with Electrs and Mempool
pulumi config set bitcoin-core:prune 1000  # Prune mode (MB), 0 for full node with txindex

# Rebuild the block index and chain state on the next deployment
pulumi config set bitcoin-core:commandArgs "-datadir=/data -reindex"

pulumi up
```

## P2P exposure

`listen=true` is the default: the node accepts inbound P2P. Electrs and Mempool
need it. Clearnet, Tor and I2P can be combined; the main cases are:

| Case                 | Settings                                                                                | Result                                               |
| -------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Clearnet private     | default                                                                                 | Clearnet sync; private P2P LB; no anonymity network. |
| Clearnet public      | `network/public=true`, `externalip=<public-ip>`                                         | Public P2P on `18333`; no anonymity network.         |
| Clearnet + Tor       | `network/public=true`, `network/tor=true`, `externalip=<public-ip>`                     | Public clearnet + onion.                             |
| Clearnet + I2P       | `network/public=true`, `network/i2p=true`, `externalip=<public-ip>`                     | Public clearnet + I2P.                               |
| Clearnet + Tor + I2P | `network/public=true`, `network/tor=true`, `network/i2p=true`, `externalip=<public-ip>` | Public clearnet + onion + I2P.                       |
| Tor-only             | `network/tor=true`, `runAsUser=<uid>`                                                   | Onion inbound/outbound; no P2P LB.                   |
| I2P-only             | `network/i2p=true`                                                                      | I2P inbound/outbound; no P2P LB.                     |
| Tor + I2P            | `network/tor=true`, `network/i2p=true`, `runAsUser=<uid>`                               | Onion + I2P inbound/outbound; no P2P LB.             |

All rows assume `listen=true`. Without `network/public=true`, automatic
outbound is restricted to the enabled anonymity networks; with neither
enabled, it remains clearnet.

`externalip` is required only with `network/public=true`, and must be a
clearnet IPv4/IPv6 address. It is ignored otherwise. The onion and I2P
addresses are added automatically; never set `externalip` to either.

For the public cases, publish the P2P port and set `externalip` to the address
peers use. See
[Public services](../../../../docs/public-services.md#tcp-and-udp-ports) for
router and VPS forwarding.

### Tor-only

Tor-only assumes the node already synced on clearnet and has onion peers in
`peers.dat`. With `onlynet=onion`, Bitcoin disables DNS seeding because the
built-in seeds are clearnet, so a fresh node cannot bootstrap in Tor-only mode.

Recommended sequence:

1. Sync on clearnet (the default private case).
2. Switch to Tor-only:

```sh
pulumi config set bitcoin-core:listen true
pulumi config set bitcoin-core:network/public false
pulumi config set bitcoin-core:network/tor true
pulumi up
```

The default config already runs `bitcoind` directly as UID 101
(`command: bitcoind`, `runAsUser: 101`, `volumeOwnerUserId: 101`), so the Tor
sidecar shares that UID and can write the control cookie `bitcoind` reads.
Nothing else needs to change when enabling Tor.

With `network/tor=true`, the node creates an onion service for P2P
(`listenonion=1`), sends outbound traffic through `proxy=127.0.0.1:9050`, and
restricts automatic outbound connections to `.onion` peers with
`onlynet=onion`. The P2P port stays on the ClusterIP for Electrs, without a
LoadBalancer.

Read the onion address after the first Tor deployment:

```sh
cd stacks/bitcoin
./scripts/bitcoin-cli.sh getnetworkinfo
```

The address is in `localaddresses`. Bitcoin stores the private key in
`/data/onion_v3_private_key`; back up `/data` to keep the same address.

`runAsUser` is required with `network/tor=true`: Bitcoin and the Tor sidecar
must share the UID so Bitcoin can read the Tor control cookie. Use the same UID
as `volumeOwnerUserId`. If `/data` is already owned by another UID, use that
UID or set `fixVolumePermissions: '-R'` for the first deployment so the volume
is chowned recursively.

`listen=false` is an advanced outbound-only override. It cannot be combined
with `network/tor=true` and is incompatible with Electrs/Mempool.

### I2P

Bitcoin's I2P support uses the `i2pd` sidecar and SAM:

```sh
pulumi config set bitcoin-core:network/i2p true
pulumi up
```

With `network/i2p=true`, the node connects to `i2psam=127.0.0.1:7656`.
`listen=true` enables inbound I2P (`i2pacceptincoming=1`). When
`network/public=false`, automatic outbound is restricted to I2P
(`onlynet=i2p`) and the P2P port stays on the ClusterIP for Electrs; with
`network/public=true`, clearnet and I2P are both used.

Read the I2P address after the first deployment:

```sh
cd stacks/bitcoin
./scripts/bitcoin-cli.sh getnetworkinfo
```

The address is in `localaddresses`, ends in `.b32.i2p`, and uses port `0`.
Bitcoin stores the persistent key in `/data/i2p_private_key`; back up `/data`
to keep the same address. I2P has no DNS seeds, so a fresh I2P-only node needs
known I2P peers or a clearnet sync first.

`listen=false` disables inbound I2P (`i2pacceptincoming=0`) and uses a
transient I2P address; it is incompatible with Electrs/Mempool. `runAsUser` is
not required for I2P; it is required only when Tor is also enabled.

i2pd participates in I2P transit traffic by default. See the
[i2pd configuration docs](https://docs.i2pd.website/en/latest/user-guide/configuration/)
to limit bandwidth or transit tunnels.

To run Tor and I2P together, set both toggles. Bitcoin then uses
`onlynet=onion` and `onlynet=i2p` when clearnet is private.

### Tor image

The sidecar uses `orangelab:tor/image` from `Pulumi.yaml`. Override it for the
stack, or per node:

```sh
pulumi config set orangelab:tor/image docker.io/dockurr/tor:0.4.9.18
# or
pulumi config set bitcoin-core:tor/image docker.io/dockurr/tor:0.4.9.18
```

### I2P image

The sidecar uses `orangelab:i2p/image` from `Pulumi.yaml`. Override it for the
stack, or per node:

```sh
pulumi config set orangelab:i2p/image docker.io/purplei2p/i2pd:release-3.0.0.1
# or
pulumi config set bitcoin-core:i2p/image docker.io/purplei2p/i2pd:release-3.0.0.1
```

## Custom images

By default `ruimarinho/bitcoin-core` images are used. You can use custom docker images as well.

The default config overrides the image entrypoint (`command: bitcoind`) and runs
it as UID 101, the image's `bitcoin` user. Tor needs this: the sidecar and
`bitcoind` must share a non-root UID to read the control cookie. If a custom
image uses a different user, set `runAsUser` and `volumeOwnerUserId` to that UID.
`volumeOwnerUserId` chowns `/data` before start; set `fixVolumePermissions` to
`-R` (or `-Rv` for verbose output) when reusing data owned by another UID.

### bitcoin/bitcoin

`bitcoin/bitcoin` also runs as UID 101, so the defaults work unchanged:

```sh
# set custom image location
pulumi config set bitcoin-core:image bitcoin/bitcoin:32.1
```
