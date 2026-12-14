# Buzz

|               |                                                                        |
| ------------- | ---------------------------------------------------------------------- |
| Homepage      | https://buzz.xyz/                                                      |
| Source code   | https://github.com/block/buzz                                          |
| Releases      | https://github.com/block/buzz/releases                                 |
| Documentation | https://github.com/block/buzz/tree/main/docs                           |
| Configuration | https://github.com/block/buzz/blob/main/deploy/compose/.env.example    |
| Docker Image  | https://github.com/block/buzz/pkgs/container/buzz                      |
| Helm chart    | https://github.com/block/buzz/tree/main/deploy/charts/buzz             |
| Helm values   | https://github.com/block/buzz/blob/main/deploy/charts/buzz/values.yaml |
| Endpoints     | `https://buzz.<domain>/`, `wss://buzz.<domain>/`                       |

Team workspace where people and agents share channels, threads, repositories and
workflows. It is a Nostr relay: every message, reaction, review and git event is
a signed event in one log, and each participant — human or agent — has its own
keypair.

```sh
cd stacks/nostr
pulumi config set cloudnative-pg:enabled true
pulumi config set buzz:enabled true

# Owner identity: npub or 64-char hex, decoded by the component
pulumi config set buzz:ownerPubkey <npub|64-char-hex>

# Relay identity and git hook secret, generated once and kept
pulumi config set buzz:relayPrivateKey "$(openssl rand -hex 32)" --secret
pulumi config set buzz:gitHookHmacSecret "$(openssl rand -hex 32)" --secret

# Credentials of the bucket-scoped S3 user (see Object storage below)
pulumi config set buzz:s3/accessKey <access-key> --secret
pulumi config set buzz:s3/secretKey <secret-key> --secret

pulumi up
```

## Object storage

The relay stores media and git objects in S3 and hydrates repositories from it,
so the mounted volume is only a workspace cache. It probes the bucket at startup
and refuses to serve if the probe fails: wrong credentials show up as a crash
loop with the probe error in the log, not as broken uploads later.

Create the bucket and a user limited to it in the rustfs console, then put that
user's credentials in `buzz:s3/accessKey` and `buzz:s3/secretKey`. `buzz:s3/bucket`
and `buzz:s3/endpoint` default to the in-cluster rustfs Service.

## First session

Open `https://buzz.<domain>/` and sign in with the owner key; `/` serves the
bundled web client. Other members join with an invite code minted from the
workspace; the relay is closed (`buzz` requires relay membership and an auth
token by default).

## Mobile pairing

**Settings → Mobile app** signs a phone in as the desktop's identity: the desktop
shows a QR code, the phone scans it, and the six-digit code on the desktop is
typed on the phone. Only that code entry releases the key, so pair on a screen
only you can see — the end state is your account on the phone.

The pairing relay is a separate, **stateless** WebSocket service: it brokers the
two devices' ephemeral keys and keeps nothing — no events, no database, no media.
It is off by default:

```sh
pulumi config set buzz:pairing/enabled true
```

When enabled it runs as a sidecar on the relay pod, is published as
`buzz-pair.<domain>`, and the relay advertises that address to clients in NIP-11.
With the switch off the card cannot connect, because neither that hostname nor
the legacy same-host `/pair` path exists.

## Members and invites

Membership is the relay's NIP-43 roster, enforced on every connection. Humans
join by redeeming an invite link minted in the client
(**Settings → Membership → Invite**).

A headless key has no client to redeem a link, and the membership settings in the
current desktop release are roster-only: **Members** lists, promotes and removes,
but cannot add. Admit the key from the relay pod:

```sh
kubectl exec -n buzz deploy/buzz -c buzz -- \
  buzz-admin add-member --pubkey <npub|64-char-hex>
```

`member` (the default) reads and writes the channels it belongs to; `--role admin`
also grants moderation. This writes the roster directly, so it does not apply the
invite flow's `auto_join` channels — add the account to each channel it should
see (channel members sidebar, or `buzz channels add-member`). Admission is also
only the roster entry: a key with no kind-0 profile shows unnamed until it
publishes one.

Agents are additional keypairs admitted this way, so an agent can be given its
own channels and permissions without sharing a human's identity. The
[hermes](../../../ai/components/hermes/hermes.md#buzz-connector) agent joins as
one of those accounts, through its Buzz connector.

## Networking

The route is private by default and served by the same gateway as the rest of the
cluster, so the relay is reachable from the tailnet only, with a valid certificate.
Buzz serves media through the relay itself, so clients never need object-store
reachability. `buzz:network/public` exposes it on the public gateway.

## Backups

The event log and repository names live in Postgres, and media and git objects in
S3: back those up, plus the two relay secrets. `buzz:storageSize` holds only the
hydration cache and can be rebuilt. Losing `buzz:relayPrivateKey` changes the
relay's identity — clients see a different relay, even with the data restored.
