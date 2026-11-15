# Installation - Proxmox VE node

Proxmox VE hosts Kubernetes nodes as virtual machines. This page creates a VM
from a Fedora Cloud Base image, prepares the guest, and joins it to K3s. The
node setup is the same for every node; only labels, data disks and GPU drivers
differ.

The guest steps shared with physical machines are in
[Installation - Node Configuration](./install-linux.md),
[Installation - Fedora Linux](./install-linux-fedora.md), and
[Installation - K3S cluster](./install-k3s.md).

Examples use an LVM-thin storage named `data`. Replace `<storage>` and the disk
sizes with your own.

## Prerequisites

- Proxmox VE 8 or 9 with root access to the host. See
  [Installation - Proxmox VE host](./proxmox-host.md) if the host is not
  installed yet.
- Storage with `images` content for VM disks and the cloud-init drive.
- A Fedora Cloud Base qcow2 image on the host. Download the current
  `Fedora-Cloud-Base-Generic-*-x86_64.qcow2` from
  <https://download.fedoraproject.org/pub/fedora/linux/releases/>.
- A public SSH key for the `root` account in the guest. Generate one on the
  management node if needed:

    ```sh
    ssh-keygen -t ed25519 -f ~/.ssh/<key> -C "<key-name>"
    scp ~/.ssh/<key>.pub root@<proxmox-host>:/root/cloud-init.pub
    ```

    Proxmox accepts one key per line and does not skip comment lines, so keep
    the file to key lines only.

- The node name, zone and role added to `orangelab:nodes` (step 2). The agent
  installer fails when the node is missing.
- A Headscale preauth key (step 6), unless this cluster uses Tailscale's
  coordination server.

## 1. Node labels and data disks

Every node installs the same packages, including the iSCSI initiator. The
differences are labels and data disks.

| Node             | `orangelab:nodes`                       | Data disk                               | Notes                                     |
| ---------------- | --------------------------------------- | --------------------------------------- | ----------------------------------------- |
| General          | none                                    | none                                    | Default; applications schedule normally   |
| Longhorn storage | `node-role.kubernetes.io/longhorn=true` | Disk mounted at `/mnt/<mount>/longhorn` | Only these nodes run Longhorn components  |
| NVIDIA/AMD GPU   | none (NFD labels the GPU automatically) | none                                    | Specialized; driver and passthrough later |

Longhorn's chart sets `global.nodeSelector: node-role.kubernetes.io/longhorn=true`,
so only labelled nodes run Longhorn components. Every node still gets
`iscsi-initiator-utils` and `iscsid`, so a node can become a Longhorn storage
node later without a reinstall.

NVIDIA and AMD GPU nodes are the only specialized node types. They need the
vendor driver and, for a VM, PCI passthrough; NFD labels the GPU automatically,
so do not add the label by hand. Passthrough and driver details are documented
separately.

## 2. Add the node to the core stack

Run these from the core stack. Add the entry **before** installing the agent.
The installer reads it through `scripts/node-config.sh` and applies the zone and
labels.

```yaml
orangelab:nodes:
    <node>:
        zone: <zone>
        # Longhorn only:
        labels:
            - node-role.kubernetes.io/longhorn=true
```

The equivalent commands:

```sh
pulumi config set --path 'orangelab:nodes["<node>"].zone' <zone>

# Longhorn only
pulumi config set --path 'orangelab:nodes["<node>"].labels[0]' \
    node-role.kubernetes.io/longhorn=true
```

Role labels (`node-role.kubernetes.io/*`) are applied after the node is Ready by
`scripts/k3s-label-node.sh`; kubelet refuses them on `--node-label`. Taints for
dedicated nodes are covered in
[Node topology, labels and taints](./configuration.md#node-topology-labels-and-taints).

## 3. Create the VM

### Manual (Proxmox UI)

1. Copy the qcow2 to the Proxmox host with `scp` or `wget`. The UI has no action
   for importing a cloud image.
2. **Datacenter → `<proxmox-host>` → Create VM**:
    - **General**: name `<node>`, VM ID `<vmid>`.
    - **OS**: **Do not use any media**; the imported image becomes the boot disk.
    - **System**: SCSI controller **VirtIO SCSI single**; enable **Qemu Agent**.
    - **Disks**: after creation, remove the disk the wizard created (Hardware
      → select the disk → **Remove**); the imported cloud image becomes `scsi0`.
    - **CPU**: 2 cores, type `x86-64-v2-AES`.
    - **Memory**: 8192 MiB.
    - **Network**: bridge `vmbr0`, model **VirtIO**, **Firewall** enabled.
3. On the Proxmox host shell, import the image and attach it (commands below).
4. Hardware → **Add → CloudInit Drive**, storage `<storage>`.
5. **Cloud-Init** tab: user `root`, paste the public key, IP configuration
   **DHCP** (or a static address).
6. **Options → Boot Order**: `scsi0`.
7. Data disk (Longhorn storage node): Hardware → **Add → Hard Disk**, 2048 GiB
   on `<storage>`, bus SCSI.
8. **Start** the VM.

### CLI (same result)

```sh
# On the Proxmox host, with the image and public key in place
qm create <vmid> --name <node> --memory 8192 --cores 2 \
    --cpu x86-64-v2-AES --net0 virtio,bridge=vmbr0,firewall=1 \
    --scsihw virtio-scsi-single --ostype l26 --agent enabled=1

qm importdisk <vmid> /var/lib/vz/template/iso/<image>.qcow2 <storage>
# Use the volume name printed by importdisk (usually <storage>:vm-<vmid>-disk-0)
qm set <vmid> --scsi0 <storage>:vm-<vmid>-disk-0
qm resize <vmid> scsi0 32G

qm set <vmid> --ide2 <storage>:cloudinit
qm set <vmid> --boot order=scsi0
qm set <vmid> --ciuser root --sshkeys /root/cloud-init.pub \
    --ipconfig0 ip=dhcp

# Data disk (Longhorn storage node)
qm set <vmid> --scsi1 <storage>:2048

qm start <vmid>
qm config <vmid>
```

`<storage>:2048` is a thin 2 TiB volume: it only consumes space when written.
The first boot may take a few minutes because cloud-init upgrades packages
(`ciupgrade=1`). Add `qm set <vmid> --ciupgrade 0` before starting to skip it.

## 4. First boot and SSH

The VM gets a DHCP address. Find it in the router's lease table, or on the
Proxmox host:

```sh
ip neigh show dev vmbr0
```

Then log in with the cloud-init key:

```sh
ssh -i ~/.ssh/<key> root@<vm-ip>
hostnamectl set-hostname <node>
cloud-init status --wait
df -h /
```

`cloud-init` may report `degraded done` because Proxmox writes the deprecated
`user:` field; that warning is expected. If the root filesystem did not grow to
the disk size, grow the partition and resize the filesystem (`xfs_growfs /` or
`resize2fs`) before proceeding.

If the image refuses root key login, pass a cloud-init snippet that sets
`PermitRootLogin prohibit-password` and adds the key. `ciuser root` makes
Proxmox pass `disable_root: false`, so Fedora Cloud Base normally accepts root
keys.

## 5. Prepare the guest

```sh
dnf install -y tailscale firewalld qemu-guest-agent iscsi-initiator-utils
systemctl enable --now tailscaled firewalld qemu-guest-agent \
    iscsid.socket iscsid.service

swapoff -a
systemctl mask dev-zram0.swap
```

Longhorn storage nodes also load the kernel modules Longhorn checks for:

```sh
cat >/etc/modules-load.d/longhorn.conf <<'EOF'
dm_crypt
iscsi_tcp
EOF
modprobe dm_crypt iscsi_tcp
```

See [Installation - Fedora Linux](./install-linux-fedora.md) for the Fedora
package notes.

## 6. Join the mesh

Mint a short-lived `tag:cluster` preauth key and keep it out of the shell
history and chat. The full procedure is in
[Migrating nodes to Headscale](./headscale-migration.md#1-mint-a-preauth-key).
Use the deployment's control URL — the `headscale` hostname under the custom
domain, not the `vpn.internal` base domain. An existing node's
`tailscale debug prefs` shows it as `ControlURL`.

```sh
umask 077
./components/network/headscale/exec-headscale.sh preauthkeys create \
    --tags tag:cluster --reusable --expiration 1h -o json \
    | jq -r .key > /tmp/node-authkey
scp /tmp/node-authkey root@<vm-ip>:/tmp/node-authkey
rm -f /tmp/node-authkey

ssh root@<vm-ip> 'chmod 600 /tmp/node-authkey
    tailscale up --login-server https://headscale.<domain> \
        --authkey file:/tmp/node-authkey --hostname <node>
    rm -f /tmp/node-authkey'
```

Verify the address and the tag. Run `tailscale status` on the management node
and `tailscale ip -4` on the new node:

```sh
tailscale status | grep <node>          # must show tagged-devices
ssh root@<vm-ip> 'tailscale ip -4'
```

A node that lands under a user instead of `tagged-devices` falls outside the
cluster access policy.

## 7. Firewall

Run the Fedora firewall generator on the management node after the mesh join,
so `tailscale0` exists. It reads `k3s:clusterCidr` and `k3s:serviceCidr` from
Pulumi and prints the commands; pipe them to the node:

```sh
./scripts/firewall-fedora.sh | ssh root@<vm-ip> 'bash -s'
ssh root@<vm-ip> 'firewall-cmd --list-all'
```

The zone must contain both cluster CIDRs, `tailscale0`, `6443/tcp`,
`10250/tcp`, `41641/udp` and **`8472/udp`**. Without `8472/udp` the node
registers and reports `Ready`, but cross-node pod traffic and ClusterIPs time
out. See [Firewall](./install-linux.md#firewall).

If `iptables-save` fails with `Parsing nftables rule failed`, force Tailscale to
iptables mode:

```sh
ssh root@<vm-ip> 'mkdir -p /etc/systemd/system/tailscaled.service.d
    cat >/etc/systemd/system/tailscaled.service.d/10-firewall-mode.conf <<EOF
[Service]
Environment="TS_DEBUG_FIREWALL_MODE=iptables"
EOF
    systemctl daemon-reload
    systemctl restart tailscaled'
```

## 8. Install the K3s agent

Run on the management node. The node must already be in `orangelab:nodes`; pipe
the generated script so the agent token is not printed or saved.

```sh
pulumi stack select <stack>
./scripts/k3s-agent.sh <node> | ssh root@<vm-ip> 'bash -s'
```

Install the Headscale boot guard before the first reboot. It supplies the
tailnet address before k3s starts; without it a reboot can leave the agent
waiting for Headscale.

```sh
./scripts/k3s-node-ip-guard-install.sh k3s-agent | ssh root@<vm-ip> 'bash -s'
```

Apply the role labels and verify:

```sh
./scripts/k3s-label-node.sh <node>
kubectl get node <node> -o wide
```

With Tailscale's coordination server the boot guard is not needed: the address
is back before k3s starts.

## Longhorn data disk

A Longhorn storage node keeps replicas on a dedicated disk, mounted under
`/mnt`. Create the VM with the data disk from step 3, then format and mount it:

```sh
lsblk -o NAME,SIZE,MODEL

mkfs.ext4 -L <label> /dev/<device>
mkdir -p /mnt/<mount>
echo 'LABEL=<label> /mnt/<mount> ext4 defaults,nofail 0 2' >> /etc/fstab
mount -a
mkdir -p /mnt/<mount>/longhorn
df -h /mnt/<mount>
```

Keep the mount in `/etc/fstab`: Longhorn starts at boot and collects the disk
once the mount is ready. Then open the Longhorn UI → **Node** → **Edit Disks** →
**Add Disk**, set **Path** to `/mnt/<mount>/longhorn`, enable **Scheduling**,
and save. Disable **Scheduling** on the default `/var/lib/longhorn` disk so
replicas land on the data disk instead of the root filesystem. See
[Using Extra Disks](../components/storage/longhorn/longhorn.md#using-extra-disks).

> **Thin pool warning**: a data disk on the same LVM-thin pool as the other VMs
> is fine while the pool has free space. A full pool affects every VM on it; use
> a dedicated disk or pool for large replica sets.

## Verify

```sh
kubectl get nodes -o wide \
    -L topology.kubernetes.io/zone,node-role.kubernetes.io/longhorn

kubectl run netcheck --rm -i --restart=Never --image=busybox:1.36 \
    --overrides='{"spec":{"nodeName":"<node>"}}' -- \
    nslookup kubernetes.default.svc.cluster.local
```

Reboot once and confirm the node returns:

```sh
ssh root@<vm-ip> systemctl reboot
kubectl get node <node> -o wide
```

## Troubleshooting

| Symptom                                      | Check                                                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| No DHCP address                              | Router lease table, `ip neigh show dev vmbr0`; use a static `--ipconfig0` if the network has no DHCP |
| `ssh root` refused                           | Image sets `PermitRootLogin no`; add a cloud-init snippet that allows root keys                      |
| Cloud-init did not run                       | `cloud-init status --long`; confirm the CloudInit drive and `qm cloudinit dump <vmid> user`          |
| Node `Ready` but ClusterIPs time out         | `8472/udp` open, `tailscale0` in the firewalld zone; force Tailscale to iptables mode                |
| `NotReady` after reboot                      | Boot guard installed, `tailscale ip -4` matches `--node-ip`                                          |
| Longhorn pods missing on a non-Longhorn node | Expected: the `node-role.kubernetes.io/longhorn=true` label is absent                                |
| Longhorn disk missing                        | UI → Node → Edit Disks: path `/mnt/<mount>/longhorn`, Scheduling enabled; `df -h /mnt/<mount>`       |
| Data disk not mounted                        | `nofail` hides a mount failure at boot; run `mount -a`, check `journalctl -b`                        |
