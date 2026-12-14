# Technitium DNS

| Resource              | Link                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| Homepage              | https://technitium.com/dns/                                                                         |
| Source code           | https://github.com/TechnitiumSoftware/DnsServer                                                     |
| Releases              | https://github.com/TechnitiumSoftware/DnsServer/releases                                            |
| Documentation         | https://technitium.com/help/                                                                        |
|                       | https://pocket-id.org/docs/client-examples/technitium-dns                                           |
| Environment variables | https://raw.githubusercontent.com/TechnitiumSoftware/DnsServer/master/DockerEnvironmentVariables.md |
| Endpoint              | https://dns.<domain>                                                                                |

Technitium DNS Server is an open source authoritative as well as recursive DNS server that can be used for self hosting a DNS server for privacy & security.

## Features

- Authoritative and recursive DNS server
- Built-in ad blocking (similar to Pi-hole)
- DNS-over-TLS (DoT) and DNS-over-HTTPS (DoH) support
- Optional upstream DNS over Tor
- Web-based management interface
- Custom DNS zones and conditional forwarding

## Prerequisites

Before deploying Technitium:

1. **Configure systemd-resolved** to free up port 53:

```sh
sudo mkdir -p /etc/systemd/resolved.conf.d/
sudo tee /etc/systemd/resolved.conf.d/dns.conf <<EOF
[Resolve]
DNS=1.1.1.1 # default to CloudFlare DNS instead of ISP DNS assigned by DHCP
DNSStubListener=no # release DNS port
EOF
sudo systemctl restart systemd-resolved

# Verify port 53 is free (should not show 127.0.0.53:53)
ss -tlnp | grep ':53'
```

2. **Label the node** that will run Technitium DNS through ServiceLB: add `svccontroller.k3s.cattle.io/enablelb=true` to the node in `orangelab:nodes` (see [Node topology, labels and taints](../../../docs/configuration.md#node-topology-labels-and-taints)).

This is required to ensure Technitium runs on a specific node with port 53 available. Without this label, the deployment may fail on any node where port 53 is already in use.

## Quick start

```sh
# Required
pulumi config set technitium:enabled true

# (Optional) Hostname for web UI access (default: dns)
pulumi config set technitium:hostname dns

# (Optional) Storage size for configuration (default: 5Gi)
pulumi config set technitium:storageSize 5Gi

pulumi up

# (Recommended) Set admin password for web console (auto-generated if not set)
export ADMIN_PASSWORD=$(pulumi stack output --json --show-secrets | jq -r '.network.apps.technitium.users.admin')
pulumi config set technitium:adminPassword $ADMIN_PASSWORD --secret
```

## Configuration

**Environment Variables vs. Web UI:**
Once Technitium has initialized and saved its configuration to the persistent volume, subsequent environment variable changes are ignored. The application prioritizes the stored configuration over env vars to prevent accidental configuration drift on pod restarts. To change settings like forwarders or domain, use the web UI at `https://dns.<domain>` or delete the persistent volume to re-initialize from scratch.

```sh
# (Optional) DNS forwarders - comma-separated list of IP:port
# More info https://blog.technitium.com/2018/06/configuring-dns-server-for-privacy.html
# Examples:
#   "1.1.1.1,8.8.8.8" - CloudFlare and Google via UDP (with protocol=Udp)
#   "1.1.1.1:853,9.9.9.9:853" - CloudFlare and Quad9 via TLS (with protocol=Tls)
#   "<nextdns_id>.dns.nextdns.io" - NextDNS (requires account)
#   "" - Set to empty to use root DNS servers recursion
pulumi config set technitium:DNS_SERVER_FORWARDERS "<hostname>-<nextdns_id>.dns.nextdns.io"

# (Optional) Forwarder protocol - Udp, Tcp, Tls, Https, HttpsJson (default: Tls)
# Only applies when DNS_SERVER_FORWARDERS is set
pulumi config set technitium:DNS_SERVER_FORWARDER_PROTOCOL Tls
```

Settings in the UI (use after initial deployment):

- Settings -> Proxy & Forwarders -> Forwarders (same as `DNS_SERVER_FORWARDERS`)
- Settings -> Proxy & Forwarders -> Forwarder protocol (same as `DNS_SERVER_FORWARDER_PROTOCOL`)
- Logging -> Enable Logging To -> Both File and Console (output logs to Kubernetes as well, check with `./scripts/logs.sh technitium`)
- Settings -> General -> Enable DNSSEC validation (disable when errors show up in the logs)
- Administration -> SSO Providers (same as [SSO](#sso) below)

## Tor DNS

`technitium:network/tor` sends Technitium's upstream DNS through a Tor DNS resolver. Clients still query Technitium normally, so local zones, caching, and blocking keep working.

The resolver and protocol are configurable and default to Cloudflare's [hidden resolver](https://developers.cloudflare.com/1.1.1.1/additional-options/dns-over-tor/) over DNS-over-HTTPS. DNS-over-TLS is not usable for the onion address because Cloudflare's DoT certificate does not cover the `.onion` name.

```sh
pulumi config set technitium:network/tor true
# Defaults; change these only when using another onion resolver.
pulumi config set technitium:torResolver https://dns4torpnlfs2ifuz2s2yf3fc7rdmsbhm6rw75euj35pac6ap25zgqad.onion/dns-query
pulumi config set technitium:torResolverProtocol Https
pulumi up
```

Technitium reaches the resolver through its global SOCKS5 proxy. The proxy is stored in Technitium's config and has no Pulumi setting, so configure it once in **Settings -> Proxy & Forwarders**:

```text
Proxy Type:      Socks5
Proxy Address:   127.0.0.1
Proxy Port:      9050
Forwarders:      https://dns4torpnlfs2ifuz2s2yf3fc7rdmsbhm6rw75euj35pac6ap25zgqad.onion/dns-query
Protocol:        Https
```

On a fresh volume, the forwarder and protocol come from the environment; upstream DNS fails until the proxy is set. On an existing volume, environment variables are ignored: set the proxy and forwarder in the UI. When disabling Tor, clear the proxy, remove the fallback, and restore the previous forwarder.

### Clearnet fallback

To keep DNS working when Tor fails, add a clearnet fallback after the onion:

```text
Forwarders:
  1. https://dns4torpnlfs2ifuz2s2yf3fc7rdmsbhm6rw75euj35pac6ap25zgqad.onion/dns-query
  2. https://dns.nextdns.io/<nextdns_id>

Protocol:                     Https
Enable Concurrent Forwarding: off
Client Timeout:               10000 ms
Forwarder Timeout:            5000 ms
Forwarder Retries:            1
Proxy Bypass:                 dns.nextdns.io
```

Keep the onion first. With concurrent forwarding off, the fallback is queried only when the onion fails. Bypassing the fallback makes it leave Tor, so the fallback provider sees the client IP and queries when used; without the bypass it also stays on Tor but cannot help when Tor itself is down. Add only the fallback hostname to the bypass list, not the onion.

Client Timeout lives in **Settings -> General -> Advanced Options**. The default 2000 ms is shorter than a cold Tor/DoH lookup, so clients can receive SERVFAIL before the first answer is cached. Keep Client Timeout above Forwarder Timeout, and lower Forwarder Retries so the fallback can answer within the client timeout.

The fallback URL uses the NextDNS profile ID, not the DoT hostname. For example, a DoT endpoint of `<prefix>-<nextdns_id>.dns.nextdns.io` uses `https://dns.nextdns.io/<nextdns_id>` for DoH.

The fallback, bypass, and forwarding options live in Technitium's config and are set in the UI; Pulumi sets only the primary resolver and protocol on a fresh volume.

The proxy is global. Blocklist downloads and SSO metadata/token requests also go through Tor unless their hosts are in the bypass list. For SSO, add `login.<domain>` if needed.

Unset `technitium:podNameservers` for strict Tor DNS. Those resolvers are a clearnet fallback that CoreDNS uses when Technitium is unavailable. Without a resolver fallback or `podNameservers`, DNS fails when Tor is unavailable.

When pod DNS is forwarded through Technitium, CoreDNS also answers `*.vpn.internal` locally with NXDOMAIN. Worker nodes running Tailscale MagicDNS put that search domain into every pod, and `ndots:5` makes each short name try it before the real name; without the local answer those lookups would go over Tor. Host MagicDNS is unchanged because hosts do not use CoreDNS.

Cloudflare's hidden resolver is experimental and adds latency.

The Tor image defaults to `orangelab:tor/image`; override it for this app with:

```sh
pulumi config set technitium:tor/image docker.io/dockurr/tor:0.4.9.18
```

Check the Tor client with:

```sh
kubectl -n technitium logs deploy/technitium -c tor
```

## SSO

Technitium supports Single Sign-On via OpenID Connect using [Pocket ID](../../security/pocket/pocket.md), documented in the [Technitium example](https://pocket-id.org/docs/client-examples/technitium-dns). Requires Technitium DNS Server 15.2+ and the [security module](../../security/pocket/pocket.md) (Pocket ID) enabled in this stack.

1. Follow the [Pocket ID](../../security/pocket/pocket.md) instructions, then from the repository root (where the core stack lives) run the Technitium Pocket ID setup script to create the OIDC client:

```sh
./components/network/technitium/pocket-technitium.sh

# Configure the printed values
pulumi config set technitium:auth pocket
pulumi config set technitium:auth/clientId <client-id>
pulumi config set technitium:auth/clientSecret <client-secret> --secret
pulumi up
```

2. The client is restricted to `admin` and `technitium-admin`; both must already exist in Pocket ID (see [Pocket ID](../../security/pocket/pocket.md)). Sign-in is further limited to users in a mapped group below. Re-running the script resets the sign-in groups to exactly `admin,technitium-admin`.

The default map grants the shared groups the Technitium `Administrators` role:

| Pocket ID group    | Technitium role  |
| ------------------ | ---------------- |
| `admin`            | `Administrators` |
| `technitium-admin` | `Administrators` |

Add more groups to grant narrower roles, and comment out the roles you don't use.

> **Note:** use each Pocket ID group's **Name** (the case-sensitive machine name), not its friendly/display name. For a group shown as `Admins` with the name `admin`, use `admin`.

The group map can be customized (e.g. to reuse existing role groups) with a JSON
object mapping the Technitium role to Pocket ID groups:

```sh
pulumi config set technitium:auth/groupMap '{"Administrators":["admin","technitium-admin"]}'
```

In `Pulumi.yaml` the same value is written as YAML under `value:` (the defaults
live in the core stack's `Pulumi.yaml`); with `pulumi config set` it must be a
JSON object string, since Pulumi parses the value as JSON:

```yaml
technitium:auth/groupMap:
    value:
        Administrators:
            - admin
            - technitium-admin
```

Failed logins with "Access denied" mean the Pocket ID user is not a member of any group in `technitium:auth/groupMap`. The signup error "SSO authentication succeeded but new user sign up is restricted only to members of mapped groups" additionally appears when the **Scopes** field is missing `groups` - without it the token carries no group information at all and every user is rejected regardless of membership.

Like the other bootstrap environment variables, SSO is only applied when Technitium initialises from scratch (no config on the volume). Existing installations must configure it instead in the web UI as follows.

### Web UI configuration (Administration -> SSO Providers)

Get the client secret from the stack config first - it is only stored in Pulumi, not readable from the cluster:

```sh
pulumi config get technitium:auth/clientSecret --show-secrets
```

Then enable SSO and fill in these exact fields:

| Field                              | Value                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| Enable SSO                         | on                                                                                              |
| Authority                          | `https://login.<domain>`                                                                        |
| Client ID                          | from `pulumi config get technitium:auth/clientId`                                               |
| Client Secret                      | from the command above                                                                          |
| Metadata Address                   | `https://login.<domain>/.well-known/openid-configuration`                                       |
| Scopes                             | `openid profile email groups` (includes `groups` for the group map)                             |
| Allow Signup                       | on (auto-provisions accounts on first SSO login)                                                |
| Allow Signup Only for Mapped Users | on (only users in a mapped group can log in)                                                    |
| Group Map                          | `admin:Administrators,technitium-admin:Administrators` (or matching `technitium:auth/groupMap`) |

Saving restarts the web service; a **Login with SSO** button then appears on the login page.

## Tailscale DNS Configuration

To use Technitium for all DNS queries across your Tailnet:

1. Open [Tailscale Admin Console](https://login.tailscale.com/admin/dns)
2. Navigate to **Nameservers** section
3. Click **Add nameserver** → **Custom**
4. Enter your node's IP address (e.g., `100.x.x.x` - Tailscale IP of host running Technitium)
5. Enable **"Use with Exit node"** option
6. Enable **"Override local DNS"** to use Technitium for all queries, even outside Tailnet
