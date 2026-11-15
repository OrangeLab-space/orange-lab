# Installation - Proxmox VE host

Proxmox VE runs the cluster's virtual machines. This page installs Proxmox VE
on a physical host, prepares local storage, and joins the host to the tailnet
for management. It does not create a Kubernetes node; see
[Installation - Proxmox VE node](./proxmox-node.md) for the Fedora VM and the
K3s agent.

Examples use `<proxmox-host>`, `<domain>`, `<management-ip>`, `<storage>` and
`<admin>` placeholders.

## Prerequisites

- A physical host with virtualization enabled in the firmware (VT-x/AMD-V). If
  the VMs need GPU passthrough, enable IOMMU too.
- The current Proxmox VE 8 or 9 ISO.
- Access to the host's BMC/IPMI virtual media or a USB stick to boot the ISO.
- A static management address (`<management-ip>/<prefix>`, `<gateway>`, `<dns>`)
  and a hostname/FQDN (`<proxmox-host>.<domain>`).
- A boot disk for Proxmox VE and, optionally, separate data disks for VM
  storage. The installer wipes the selected disk.
- A tailnet preauth key if the host should be managed over the tailnet
  (step 5).

## 1. Install Proxmox VE

1. Mount the ISO in the BMC virtual media or write it to a USB stick, then boot
   the host.
2. Choose **Install Proxmox VE (Graphical)** and accept the EULA.
3. Select the boot disk. Do not select the data disks; Proxmox can add them
   after the first boot.
4. Choose the country, time zone and keyboard.
5. Set the root password and a root email address. The address is used for
   local notifications; no mail relay is required.
6. Set the management interface, hostname/FQDN, IP/CIDR, gateway and DNS. The
   installer creates the `vmbr0` bridge on the selected interface.
7. Review the summary, install, reboot, and remove the ISO from the virtual
   media.

After the first boot:

```sh
hostname --fqdn
pveversion
ip -br a
```

The web UI is `https://<management-ip>:8006`; log in as `root`. The hostname
must be an FQDN and resolve to the management address. If it does not, set the
`/etc/hosts` entry before continuing.

## 2. Update Proxmox VE

The enterprise repository is enabled by default and requires a subscription.
For a lab host, disable it and enable `pve-no-subscription`:

```sh
sed -i 's/^deb /# deb /' /etc/apt/sources.list.d/pve-enterprise.list

echo "deb http://download.proxmox.com/debian/pve $(. /etc/os-release && echo "$VERSION_CODENAME") pve-no-subscription" \
    > /etc/apt/sources.list.d/pve-no-subscription.list

apt update
apt full-upgrade -y
```

Proxmox VE 9 may ship the enterprise entry as a `.sources` file. Disable that
entry the same way and add the matching `pve-no-subscription` source. Then
reboot if the kernel or `pve-manager` was updated:

```sh
reboot
pveversion
timedatectl
```

Accurate time is required for cluster and certificate operations; check the NTP
source after the reboot.

## 3. Prepare storage

The installer creates `local` (ISO images, templates, backups) and `local-lvm`
(VM disks) on the boot disk. Add the data disks as separate storage and make
sure it has `images` content for VM disks and cloud-init drives.

Use the UI: **Datacenter → Storage → Add**, then choose LVM-Thin, ZFS or
Directory. The [Proxmox VE node](./proxmox-node.md) examples use an LVM-thin
storage named `data`.

From the shell:

```sh
lsblk -o NAME,SIZE,MODEL,SERIAL
pvesm status
```

A simple LVM-thin pool on an empty data disk:

```sh
wipefs -a /dev/disk/by-id/<data-disk>
pvcreate /dev/disk/by-id/<data-disk>
vgcreate data /dev/disk/by-id/<data-disk>
lvcreate -l 100%FREE --thinpool data data
pvesm add lvmthin data --vgname data --thinpool data --content images,rootdir
```

Replace `<data-disk>` with the by-id path from `lsblk`. This wipes the disk.
Keep `local` for `iso,vztmpl,backup`; give the VM storage `images,rootdir`.

## 4. Check the network bridge

The installer puts the management address on `vmbr0`, bridged to the physical
NIC. VMs use the same bridge.

```sh
ip -br a
cat /etc/network/interfaces
```

Expected:

```text
auto vmbr0
iface vmbr0 inet static
    address <management-ip>/<prefix>
    gateway <gateway>
    bridge-ports <management-nic>
    bridge-stp off
    bridge-fd 0
```

If the host has more than one NIC, use the management NIC for `vmbr0`. Other
NICs can be separate bridges, bonds or VLANs later. Verify:

```sh
ping -c 3 <gateway>
curl -kfsS https://<proxmox-host>:8006 -o /dev/null && echo proxmox-ui-ok
```

## 5. Join the host to the tailnet

The Proxmox host is infrastructure, not a K3s node. Join it to the same tailnet
as the cluster so the web UI and SSH work without a LAN or VPN route.

### Choose a tag

The shipped Headscale policy
([`headscale-policy.hujson`](../components/network/headscale/headscale-policy.hujson))
defines `tag:cluster` for K3s nodes, `tag:lb` for ServiceLB nodes, and
`tag:proxmox` for Proxmox VE hosts. Do not use `tag:cluster` for the Proxmox
host; it is not a Kubernetes node.

Join the host as `tag:proxmox`, or as an untagged member device. The shipped
policy grants members `tcp:22` and `tcp:8006` to `tag:proxmox`, and lets
`tag:proxmox` reach the resolver on `udp:53`/`tcp:53` for MagicDNS. The host
only needs SSH and the Proxmox UI; it does not need cluster-to-cluster access.

With Tailscale SaaS, define `tag:proxmox` in `tagOwners` and add the same grants
in the admin console. Reapply policy changes with
[`set-policy.sh`](../components/network/headscale/set-policy.sh) when using
Headscale.

### Mint a preauth key

On the management node, with Headscale:

```sh
umask 077
./components/network/headscale/exec-headscale.sh preauthkeys create \
    --tags tag:proxmox --reusable --expiration 1h -o json \
    | jq -r .key > /tmp/proxmox-authkey
```

Copy the key to the host with `scp`, remove it from the management node, and do
not paste it into the shell history or chat. See
[Migrating nodes to Headscale](./headscale-migration.md#1-mint-a-preauth-key)
for the full key procedure.

### Install Tailscale

On the Proxmox host:

```sh
curl -fsSL https://tailscale.com/install.sh | sh
systemctl enable --now tailscaled

tailscale up \
    --login-server https://headscale.<domain> \
    --authkey file:/tmp/proxmox-authkey \
    --hostname <proxmox-host>

rm -f /tmp/proxmox-authkey
tailscale status
tailscale ip -4
```

Use the control URL for the deployment. With Tailscale SaaS, omit
`--login-server` and use the auth key from the admin console. Keep
`--accept-dns=true` (the default) unless the host's DNS must stay local. Add
`--accept-routes` only if the tailnet advertises routes the host needs.

The node must appear under `tagged-devices`. A node that lands under a user is a
personal device and falls outside the tagged policy. Check with `tailscale
status` and `nodes list` on the management node.

### Firewall

Proxmox's firewall is separate from the guest firewalls. If you enable it at
the datacenter or node level, allow the tailnet to the host's SSH port and
`8006/tcp`; otherwise the tailnet cannot reach the UI or SSH:

```sh
pve-firewall status
```

The tailnet interface is `tailscale0`; the tailnet source is `100.64.0.0/10`.
Keep the Proxmox firewall disabled until the tailnet path is verified, or add
the rules before enabling it. The VMs use `vmbr0`; their firewalls are
configured inside the guest
([Installation - Node Configuration](./install-linux.md)).

## 6. Verify

The host uses normal SSH over the tailnet; see
[SSH connection](./install-ssh.md) for key-based access.

From an admin device on the tailnet:

```sh
tailscale status | grep <proxmox-host>
ssh <admin>@<proxmox-host> 'pveversion; pvesm status; qm list'
curl -kfsS https://<proxmox-host>:8006 -o /dev/null && echo proxmox-ui-ok
```

The host should be reachable by its tailnet name, the UI should load, and
`pvesm status` should show the VM storage active. `qm list` is empty until the
first VM is created.

## 7. Join an existing Proxmox cluster (optional)

The installer creates a standalone node. If a Proxmox VE cluster already
exists, join after the first boot and updates:

```sh
pvecm add <existing-node>
pvecm status
```

The joining host needs a unique hostname and management IP, the same Proxmox VE
release, and no VMs or containers yet. A two-node cluster has no quorum when
either node is down; add a QDevice or a third node before relying on HA. A
standalone host is fine when the VMs do not need live migration.

## 8. Next: create the K3s VM

The Proxmox host is not a Kubernetes node. Create a Fedora Cloud VM and join it
to the cluster with [Installation - Proxmox VE node](./proxmox-node.md). Use the
`data` storage (or `<storage>`) for the VM disk and cloud-init drive; the node
page covers the image import, `orangelab:nodes` entry, tailnet key and
`k3s-agent.sh`.

## Troubleshooting

| Symptom                          | Check                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| Web UI does not load             | `systemctl status pveproxy pvedaemon`; `https://<management-ip>:8006`; the Proxmox firewall |
| `pveversion` fails after install | `apt update`; the `pve-no-subscription` repository; `pve-manager` installed                 |
| VM storage not listed            | `pvesm status`; the storage has `images` content; the LVM-thin/ZFS pool is active           |
| Tailscale does not come up       | `systemctl status tailscaled`; the control URL; the key is unused and not expired           |
| Tailnet name does not resolve    | `tailscale status`; `--accept-dns`; MagicDNS in Headscale/Tailscale                         |
| UI or SSH blocked over tailnet   | `pve-firewall status`; allow `tailscale0`/`100.64.0.0/10` to `8006/tcp` and SSH             |
| Hostname/FQDN warning            | `hostname --fqdn`; the `/etc/hosts` entry for `<management-ip>`                             |
| Node not under `tagged-devices`  | Re-register with the tagged key; `tag:proxmox` in `tagOwners`                               |
