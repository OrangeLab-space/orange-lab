# Headscale — operating notes

Agent-facing reference for the `headscale` component and its companions. For
user-facing setup and configuration, see
[`components/network/headscale/headscale.md`](../components/network/headscale/headscale.md).
For moving an existing cluster, see
[`docs/headscale-migration.md`](../docs/headscale-migration.md).

Everything here is written to be true across installations. It contains no
site-specific addresses, hostnames, or topology — read those from `pulumi config`
and the cluster, not from this file.

## What Headscale is, and is not

A **control plane** for a Tailscale-compatible mesh. It hands out node
addresses, keys, and policy, and it brokers connections. It is *not* a data
path and *not* a routing provider — no traffic is forwarded through it.

**It has no service-exposure equivalent.** Tailscale's `serve` and `funnel` are
provided by the Tailscale operator's `Proxy` CRs. Headscale has no operator and
no such CR. Confirm before assuming a Headscale deployment can serve anything
itself: check whether the deployment's routing provider actually needs one
(`routingProvider: tailscale` does; `traefik` does not). Several third-party
Headscale operators exist and none of them add service exposure — they cover
control-plane lifecycle only.

## Invariants

Things that will fail loudly and non-obviously if changed.

**`headscale:baseDomain` is required and must not contain the server URL.**
Headscale refuses to start otherwise:

```
configuration error: server_url cannot be part of base_domain in a way that
could make the DERP and headscale server unreachable
```

The rule (`isSafeServerURL`) is that the server hostname must not be a *suffix*
of `base_domain`; it compares labels right-aligned, so a bare apex fails. A
dedicated subdomain of the apex is the shape that works.

This is a **`configtest` failure, not a runtime one** — it would otherwise
surface as a crashloop on first deploy. Always validate generated config with
the vendor's own validator before deploying:

```sh
kubectl exec -n headscale deploy/headscale -- headscale configtest -c /etc/headscale/config.yaml
```

**`headscale:network/public` must be `true`.** Clients completing an OIDC
redirect leave the LAN. An unreachable issuer produces a login button that
cannot work while the control plane itself answers, so this failure looks like
the app being broken rather than the provider being unreachable.

**`override_local_dns` must stay `false`.** Overriding it points cluster nodes
at public resolvers and breaks internal name resolution cluster-wide.

**`trusted_proxies` must cover the cluster CIDR**, or every client is logged
with the proxy's address rather than its own. Traefik's pods are ephemeral, so
the pod network is the only stable range to name; trusting it is broader than
trusting the proxy alone, which is acceptable because the resolved address only
feeds request logs. Traefik sanitizes `X-Real-IP` and `X-Forwarded-For` from
untrusted peers but forwards `True-Client-IP` untouched, and Headscale reads
that header first — the application route removes it so the address can only
come from a header the proxy controls. A public proxy in front of Traefik is
still logged as the client; HAProxy passes TCP through and cannot add an
address header, as described in [`public-proxy.md`](public-proxy.md).

**The volume is irreplaceable.** Two files on it cannot be regenerated:
the noise key (its loss forces every node to re-authenticate) and the database
(loss of all users, nodes, and pre-auth keys). Treat it like any other
application volume and include it in backups.

**Access is tag-based and the policy is global.** `policy.mode` is `database`,
so the policy is stored in the volume-backed SQLite database and applied with
`set-policy.sh`; there is no mounted policy file. Cluster nodes carry
`tag:cluster`, ServiceLB nodes also `tag:lb`, exit nodes add `tag:exit`,
Proxmox VE hosts `tag:proxmox`, and the proxy `tag:proxy`; phones and laptops
stay untagged. A tagged node is never covered by
`autogroup:member`, and a policy without member → cluster and cluster → cluster
grants cuts off private apps or the cluster's own node-to-node traffic
(Flannel over `tailscale0`, kubelet, API, Longhorn). The proxy grant is
port-scoped to `tcp:10443`, the public `+10000` offsets, and 53 for the
Technitium resolver, so a new public TCP port must be added to the policy as
well as to HAProxy, or it times out. The `tag:proxmox` grant is port-scoped to
`tcp:22` and `tcp:8006`, and the host can reach the resolver on `udp:53`/
`tcp:53`; it has no cluster access.

Exit-node use is a separate grant, and a `via`-only grant is not enough for a
tagged client: it admits the traffic but does not surface the exit node, so the
client reports that it has none (headscale#3408). Add a plain
`{ "src": ["tag:cluster"], "dst": ["autogroup:internet"], "ip": ["*"] }` as well
as the member grant, which lists `via: [tag:proxy, tag:exit]`. Without `via` the
plain grant admits any approved exit node, which is the cost of the workaround
when there is more than one.

**An exit-node approval is always dual-stack.** `nodes approve-routes` expands
`0.0.0.0/0` to `0.0.0.0/0` and `::/0` (headscale v0.29 `grpcv1.go`: "The client
expect both to annotate the node as an exit node"), and the client refuses to
advertise `0.0.0.0/0` without `::/0`. There is therefore no IPv4-only exit node
in Headscale: approving the route on a node whose network has no IPv6 makes
clients route IPv6 there, where it fails immediately and happy-eyeballs falls
back to IPv4. Check the node's network first (`ip -6 route show default`,
`curl -6`) and, if it has no public IPv6, expect that limitation rather than
trying to unapprove `::/0`.

**Exit-node tags are additive.** A home node stays a cluster node and gains
`tag:exit`, for example `nodes tag -i <id> -t tag:cluster,tag:lb,tag:exit`; the
member grant surfaces it only after its route is approved.

**A node's tag comes from its preauth key.** `preauthkeys create --tags
tag:cluster` keeps the node tagged; a `--user` key makes it personal, so it
falls under `autogroup:member` and outside the proxy policy. "Convert from
personal to tagged" with `nodes tag` is for existing nodes only, and tagged
nodes never expire — a deliberate trade for servers, not for people's devices.
`nodes tag` accepts only tags declared in `tagOwners`, so a fresh install applies
a tags-only allow-all policy first (`{"tagOwners":{...}}`), tags the nodes, then
applies the real policy.

**Pin the control plane with `headscale:requiredNodeLabel`.** The component
takes a node selector, and the volume follows the pod. Without a pin the pod
lands wherever the scheduler puts it, which may be a node you are about to take
offline. Note the trade: pinning means the control plane cannot be recovered
from the node it is pinned to, so make sure that node is the most stable one
available.

**Control must not depend on the tailnet, and not on the node that serves it.**
Every netmap arrives over the control hostname. Behind the public proxy that name
resolves to the VPS, HAProxy forwards it to Traefik on the control-plane node,
and Traefik reaches the pod. On the control-plane node this is circular:
`tailscaled` needs a netmap before its interface exists, and the VPS path needs
that interface. The `headscale` and `login` A records should point at the VPS in
steady state, so the home IP is never published, but each role needs a bootstrap
that does not use the tailnet:

- **Control-plane node:** marked `/etc/hosts` lines pinning both
  `headscale.<domain>` and `login.<domain>` to its own LAN IPv4. It needs no DNS,
  router forward, VPS, or tailnet. Both are needed: Headscale fetches the OIDC
  discovery document from `login.<domain>` at startup, so pinning only the
  control hostname still crashloops on a cold start. DHCP-reserve that address: a
  lease change makes the pin stale, and a stale pin is the next restart's outage.
  Replace the lines rather than appending duplicates.
- **Public proxy:** a marked `/etc/hosts` line pinning the control hostname to
  the home WAN IPv4 (see [`public-proxy.md`](public-proxy.md)); the VPS cannot
  reach itself over the tailnet it is part of.
- **Other cluster nodes:** no pin. Public DNS → VPS is correct, because they do
  not serve the control plane and their upstream is alive when they restart.

Without a working pin on the control-plane node, move the `headscale` and `login`
A records home for the restart window, wait out the TTL, and verify before
touching the service — see
[Restarting the control plane's host](#restarting-the-control-planes-host). That
fallback needs the home `443` forward, so keep it.

**K3s must be able to start without a netmap.** Nodes run k3s with `--node-ip` on
the mesh interface, but tailscaled only assigns that address after Headscale
answers — and Headscale runs in the cluster k3s starts.
`scripts/k3s-node-ip-guard-install.sh k3s` installs a systemd drop-in that
supplies the address before every k3s start; use `k3s-agent` on the other nodes.
The base installers do not, because a cluster using Tailscale's coordination
server gets its address back on its own. See [Boot order](#boot-order), including
the second startup dependency that hides behind it.

## Configuration that shapes generated config

```yaml
headscale:enabled: false
headscale:image: headscale/headscale:<version>
headscale:hostname: headscale
headscale:baseDomain: vpn.internal      # default, see below
headscale:storageSize: 1Gi
headscale:network/public: true
headscale:requiredNodeLabel: kubernetes.io/hostname=<node>
headscale:auth: pocket                   # optional
headscale:auth/allowedGroups: admin,vpn-users
```

**`headscale:auth/allowedGroups` defaults to `admin,vpn-users`.** `config.get`
falls back to `Pulumi.yaml`, so `pocket-headscale.sh` restricts the OIDC client
to `admin` and `vpn-users` by default. Both groups must exist in Pocket ID before
running the script.

**`baseDomain` defaults to `vpn.internal`, and must stay outside
`customDomain`.** The mesh namespace and the app namespace have to be disjoint.
When `baseDomain` sits *inside* the app domain — `vpn.<domain>` under a
`*.<domain>` wildcard — that one wildcard answers for every node name and
every pod DNS lookup, because kubelet resolves short names against the search
domain first (`options ndots:5`). Symptoms are silent: `ssh` lands on the
address the wildcard returns, and pods resolve public names to an internal
load balancer. `vpn.internal` is reserved for private use by RFC 8375, is never
delegated in public DNS, and so cannot collide with any wildcard.

## Operating

The gRPC admin API is deliberately not exposed outside the cluster. Use the
wrapper, which execs into the pod:

```sh
./components/network/headscale/exec-headscale.sh nodes list
./components/network/headscale/exec-headscale.sh users list
./components/network/headscale/exec-headscale.sh preauthkeys create --user <id> --reusable
```

**The image is distroless.** No `sh`, `ls`, or `wget`. Invoke the binary
directly. Any helper that pipes through a shell will fail.

**`preauthkeys create --user` takes a numeric ID, not a username**, and fails
with a strconv parse error that explains neither the cause nor the fix. Users
are created only on first OIDC login, so *someone must have signed in through a
browser* before any key can be minted. A fresh deployment cannot mint a key.

**`preauthkeys expire` takes `--id`**, not `--prefix`, despite the key listing
displaying prefixes.

**The image entrypoint is the binary itself**, so `serve` is an *argument*
(`commandArgs`), not a command. Setting `command` overwrites the entrypoint and
yields `executable file not found`.

**API keys** (`headscale apikeys create`) are what an admin UI needs, not nodes.
They are separate from pre-auth keys.

## Boot order

The control-plane node's k3s unit pins `--node-ip` to the node's mesh address
and `--flannel-iface` to `tailscale0`. Kubelet refuses to register a node whose
IP is not on a host interface, and tailscaled only assigns that address once it
has a netmap — which Headscale serves from inside the cluster k3s is starting.
Nothing in that loop can move first, so the reboot never converges:

```
failed to validate nodeIP: node IP: "<mesh address>" not found in the host's network interfaces
```

`systemctl status k3s` shows a restart loop, `tailscale status` reports `NoState`
with `fetch control key ... connection refused`, and `journalctl -u tailscaled`
contains `load netmap from cache: netmap cache is not available`. That last line
separates "no cached map" from "no identity".

**Do not re-authenticate.** A node that lost its netmap still has its node key,
and gets its address back as soon as Headscale answers. Confirm before touching
anything:

```sh
tailscale debug prefs                 # "LoggedOut": false, ControlURL set
ls -l /var/lib/tailscale/tailscaled.state   # non-empty
```

Only the interface is missing, so supply it for one boot:

```sh
ip addr add <mesh address>/32 dev tailscale0
systemctl restart k3s
```

Tailscaled adopts the same address when the netmap arrives, leaving one address
on the interface rather than two. `scripts/k3s-node-ip-guard-install.sh k3s`
installs a systemd drop-in that does this before every k3s start (`k3s-agent` on
the other nodes); the base installers deliberately do not, because only a
self-hosted control plane blocks its own boot. A node without the drop-in needs
it added after the recovery above.

**A second startup dependency hides behind the first.** With `headscale:auth`
configured, Headscale reads the issuer's discovery document before it serves
(`only_start_if_oidc_is_available`). If the identity provider's pod sits on a
node that is not Ready — likely, since that node is waiting for the mesh too —
the fetch returns 503 and Headscale crashloops even after k3s is up:

```
creating OIDC provider from issuer config: 503 Service Unavailable: no available server
```

`kubectl get endpointslice -n <provider namespace>` shows the endpoint with
`ready: false`; `kubectl get endpoints` reports none at all, because it lists
ready addresses only. Start Headscale once with the flag false through a live
ConfigMap patch, then restore the flag and restart the pod: the mesh heals, the
node becomes Ready, and the provider serves again. Deleting the provider pod
instead moves its storage, which is the wrong trade during an outage.

## Restarting the control plane's host

A `tailscaled` restart, a Tailscale upgrade, or a reboot of the node that runs
Headscale needs the control hostname to resolve without that node's tailnet
interface. In steady state it resolves to the VPS, and that path terminates on
the same node, so the client cannot fetch its control key and every node's netmap
freezes. With a working local pin the restart is safe; without one, move control
DNS home for the window.

1. **Pre-flight on the host.** `getent hosts headscale.<domain>` and
   `getent hosts login.<domain>` must not return the VPS address, which is the
   circular path. Pinned LAN addresses, or the home WAN addresses after step 2,
   are working paths.
2. **No pin — switch DNS.** Point the `headscale` and `login` A records at the
   home WAN IPv4. The home `443` forward to the cluster must exist. Wait out the
   record TTL, and flush caches if `getent` still returns the old address:
   `resolvectl flush-caches`, plus the Technitium cache when it is the resolver.
3. **Verify the path before touching the service.**

    ```sh
    curl -sS -o /dev/null -w '%{http_code}\n' \
      --resolve headscale.<domain>:443:<home-wan-ip> https://headscale.<domain>/health
    ```

    Expect `200`. A connection error means the home forward is missing; `503`
    means Traefik has no ready Headscale endpoint yet.

4. **Restart one node at a time, control plane last.** Restarting the agents
   first keeps the control plane up for their reconnect.
5. **Verify.** `/health` returns `200` from outside, `tailscale status` shows
   every node `active`, `tailscale status --json | jq .Health` is empty, and
   `kubectl get nodes` answers immediately.
6. **Move DNS back** to the VPS, then check resolution and `/health` again.

The signature while this is wrong is

```
fetch control key: Get "https://headscale.<domain>/key?v=...": ... no route to host
```

followed by `Tailscale hasn't received a network map ...` and, once the session
clears, `You are logged out`. The node is not logged out: its key is intact and
it recovers as soon as control answers. **Do not re-authenticate.**

A **cold reboot with no pin** hits the same wall, and DNS cannot be moved before
the host is up: the boot guard gets k3s running, then the host still cannot reach
its own control path. Recovery needs a local pin or a device on the same LAN.
Plan the pin, not the DNS switch, for anything unplanned.

## Identity

**OIDC users are created by the provider on first sign-in.** There is no
provisioning step and no sync. Tailnet membership is therefore exactly the
provider's membership — which is why `<app>:auth/allowedGroups` is the only
control over who may join.

**Local users exist nowhere else** in a deployment and are not group-filtered.
They live only in the database, so they are lost with it.

**Users are keyed on `iss` + `sub`.** Switching identity providers locks
existing users out until `provider_identifier` is corrected in the database.
Treat an identity-provider change as a migration.

**The client secret is read from a file, not the config document** (`client_secret_path`),
which keeps it in a Secret rather than a ConfigMap. The library's
`addConfigVolume` projects regular and secret files into one directory, so this
needs no library support.

**WebFinger.** Providers that verify domain ownership by fetching WebFinger at
the apex need an apex that answers `/.well-known/webfinger` with an issuer that
matches the provider's discovery document *exactly*. The apex component derives
that issuer from the security stack's exported provider base URL rather than
taking it as configuration, so the two cannot drift.

## An admin UI

A web UI for this API is a separate component. Two constraints are worth knowing
before adding one:

- **It needs a Headscale API key**, minted out of band and stored as a secret.
  The key is long-lived and is an input, not something the component manages.
- **It must be mesh-only.** It can re-issue node credentials and read keys.

**Give it its own hostname, and serve it under a path prefix.** Served under
another component's hostname it inherits that name's reachability — and names
carrying an explicit WAN-IP record are reached through the public gateway *even
from inside the mesh*, because the name points outward. Being on the mesh does
not make a publicly-resolved name private.

Where the upstream app supports only one prefix, that prefix is not negotiable
and the generated `base_url` must match the route exactly, or the OIDC redirect
mismatch appears only at sign-in.

## Relaying

The embedded DERP relay is **off by default** (`derp/enabled`). It needs no port
of its own: the relay is mounted at `/derp` on the same listener as the control
plane, and it advertises this instance's own hostname and port, so clients reach
it through the routing provider like any other app. `derp.server.ipv4`/`ipv6` are
*additive* addresses for when DNS is broken, not the primary target — so a busy
`443/tcp` does not block it.

The one thing it does need is `3478/udp` forwarded to the node, because STUN is
raw UDP that no reverse proxy carries. The port opts into public exposure, so the
public LoadBalancer publishes it on `<stunPort> + 10000` — forward WAN `3478/udp`
to the node's `13478`. Headscale still advertises `3478`, which is why the WAN port
must match `stun_listen_addr`. It refuses to start without `stun_listen_addr`
whenever the relay is enabled, so the component always emits it alongside
`enabled: true`.

The relay admits only node keys registered with this control plane. The
generated config sets `verify_clients: true` explicitly rather than relying on
Headscale's default, and verification fails closed, so an image bump that
changed the default cannot silently turn the relay into an open one.

Two things worth being precise about: the relay carries only opaque,
end-to-end-encrypted WireGuard packets between two of your own nodes, so
authentication and policy never leave the cluster — what is exposed is node
addresses and topology, as connection metadata. And it has no redundancy, so
enabling it trades a third-party dependency for a single point of failure. The
public map stays loaded as a fallback for exactly that reason; do not clear
`derp.urls` at the same time.

The embedded server cannot serve the captive-portal check; it has no
`/generate_204` on port 80.

### Diagnosing a relay that is measured but never used

Work outside-in; each step rules out a layer. Clients report the symptom
precisely — the relay appears in `netcheck` with a good latency and is still
never selected.

1. **`tailscale debug derp-map`** — is `RegionID` non-zero? `0` means "no region"
   and is the single most common cause. Clients then report
   `Nearest DERP: [none]` while still listing the region's latency, which reads
   like a network fault but is not one.
2. **`tailscale netcheck`** — is `UDP: true`? If false, no UDP reaches the client
   at all and region choice is irrelevant.
3. **`kubectl get pod -n kube-system -o wide | grep svclb-headscale`** — the
   ServiceLB pod holds the STUN `hostPort` and only runs on nodes labelled
   `svccontroller.k3s.cattle.io/enablelb=true`. If the router forward targets a
   different node, the forward lands on nothing. Check the label on the node the
   forward points at, not just that the label exists somewhere.
4. Only then look at the router.

Two traps, both of which cost real time here:

- **A generic STUN probe proves nothing.** Headscale's embedded STUN server only
  answers requests carrying Tailscale's `SOFTWARE` and `FINGERPRINT` attributes;
  everything else is dropped without a reply. A hand-rolled probe times out
  against a perfectly healthy relay. Use `tailscale netcheck`, or a probe that
  signs itself as Tailscale.
- **`stun server started` is not evidence the listener works.** It logs at bind
  time, before any request is served. Never conclude the listener is dead from
  log absence, and never conclude it is alive from that line alone.

`3478/tcp` returning *refused* while `3478/udp` times out is the expected
signature of a correct forward with no UDP listener behind it — the TCP RST is
active rejection, so the packet is arriving. It is not evidence the forward is
missing.

## Migration constraints

A node belongs to exactly one control plane and the two overlays do not bridge.
Moving a node is a destructive cutover, not a trial, and the full procedure plus
its ordering constraints are in
[`docs/headscale-migration.md`](../docs/headscale-migration.md). The constraints
that most often shape planning:

- **The control plane moves first**, because every agent's `--server` points at
  it.
- **Addresses are not preserved.** There is no pre-assignment; the allocator is
  sequential. Repoint DNS instead of planning around address preservation.
- **DNS is the last step**, once every node has moved. A node still on the old
  control plane cannot reach the new address.
- **MagicDNS resolves host names only.** It never resolved service hostnames, so
  it is not a fallback for them.

## Failure modes seen in practice

**A stale node address breaks the cluster, not just the node.** With a
`--node-ip` that no longer resolves, the networking layer stops programming the
node, so pod-to-ClusterIP traffic times out and storage cannot attach volumes.
Workloads that depend on the control plane then cannot start — including the
control plane itself, which the node needs in order to rejoin. The service
manager reports the process as active throughout. **Verify with `kubectl get
nodes` and a real pod request, never with a process check.**

**A node joined with a personal key is outside the cluster ACL.** It registers
and looks healthy, but pods cannot resolve DNS or reach ClusterIPs:
`journalctl -u tailscaled` shows Flannel and kubelet traffic being dropped with
`no rules matched` (`UDP{...:8472}`, `TCP{...:10250}`), even when the host
firewall allows those ports. `tailscale status` lists the node under a user
instead of `tagged-devices`. Tag the existing node; do not re-register it:

```sh
./components/network/headscale/exec-headscale.sh nodes tag -i <id> -t tag:cluster --force
```

Verify `tailscale status --json | jq .Self.Tags` is non-null and
`nodes list -o json` shows `tag:cluster`. A pod already crash-looping on DNS may
need a restart to pick up the working resolver.

**The control plane can be its own recovery problem.** If it is pinned to a node
that has gone away, bringing it back means bringing that node back, not
debugging the control plane.

**A node's LAN address cannot be discovered from inside the cluster.** Kubelet
reports the mesh address as `InternalIP`, host-network pods inherit the same,
and the storage layer has no address field. If a node is unreachable, its LAN
address has to come from the machine itself or from a DHCP lease list, captured
*in advance*.

**A wildcard DNS record is a single point of silent failure.** If it points at a
node's address, every hostname under it fails at once when that address changes,
with no obvious cause and no useful error.

**In-cluster registries can depend on names that resolve outside the cluster.**
Where a registry mirror is addressed by a public name, image pulls break the
moment that name stops resolving to a live address — a hidden dependency created
by DNS rather than by the network.

**Substring matching on node state is unsafe.** A filter matching `Ready` also
matches `NotReady`. Match the exact value.

**An empty query result with a zero exit code is not evidence of absence.** It
usually means the object did not exist at the moment you asked. Establish the
control case before believing an empty result.
