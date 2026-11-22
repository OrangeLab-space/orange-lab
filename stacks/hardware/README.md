# Hardware Stack

GPU operators and hardware feature detection for AI/ML and hardware-accelerated workloads.

**Prerequisite**: Core stack must be deployed first (`cert-manager` for AMD GPU operator).

## Components

- [Node Feature Discovery (NFD)](./components/nfd/nfd.md) — Automatic GPU detection and node labeling
- [NVIDIA GPU Operator](./components/nvidia-gpu-operator/nvidia-gpu-operator.md) — NVIDIA GPU support with time-slicing for workload sharing
- [AMD GPU Operator](./components/amd-gpu-operator/amd-gpu-operator.md) — AMD GPU support for ROCm workloads

## Configure Applications

### NVIDIA GPU

```sh
pulumi config set nfd:enabled true
pulumi config set nvidia-gpu-operator:enabled true
# (Optional) nfd:tolerations orangelab/dedicated:NoSchedule
# (Optional) nvidia-gpu-operator:tolerations orangelab/dedicated:NoSchedule
pulumi up
```

### AMD GPU

```sh
pulumi config set nfd:enabled true
pulumi config set amd-gpu-operator:enabled true
# (Optional) nfd:tolerations orangelab/dedicated:NoSchedule
pulumi up
```

## Migrate from Root Stack

If hardware components were previously deployed in the root stack, copy their settings (`nfd:*`, `nvidia-gpu-operator:*`, `amd-gpu-operator:*`, and `prometheus:*` if component monitoring is enabled) from `Pulumi.<stack>.yaml` to `stacks/hardware/Pulumi.<stack>.yaml`, then remove them from the root stack:

```sh
# In the root stack directory
pulumi config rm nfd:enabled
pulumi config rm nvidia-gpu-operator:enabled
pulumi config rm amd-gpu-operator:enabled
pulumi up
```

Then deploy the hardware stack:

```sh
cd stacks/hardware
pulumi stack init <stack>-hardware
# Copy nfd, nvidia-gpu-operator, amd-gpu-operator settings from root stack
pulumi up
```
