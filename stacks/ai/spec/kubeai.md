# KubeAI — operating notes

Agent-facing detail for [`components/kubeai/kubeai.md`](../components/kubeai/kubeai.md).

## Model storage

- Each node's models live under `kubeai:modelStoragePath` (`/srv/kubeai-models`)
  on that node, exposed to model pods through a static hostPath PV/PVC created
  per node by the app's local storage (`node` names the model node, so the PV
  affinity and the loader's node selector agree).
  `kubeai:modelNodes.<node>.storageSize` is that PV's nominal capacity: it is not
  a quota, and a static PVC cannot be expanded in place. The node disk is the
  real limit; check it with `df`, not `kubectl get pvc`.
- The loader Job pulls every Ollama `source` defined for that node in one run.
  `minReplicas: 0` controls serving only, not downloading; a model definition is
  also a request to have its blobs on disk.
- The loader uses `kubeai:images.ollama.<gpu>`; the default is
  `ollama/ollama:latest` for both GPUs. The model server uses the same image
  unless a per-model `image` overrides it.
- A non-Ollama model with an explicit `url` is used verbatim, so it must name
  the node's claim (`pvc://kubeai-model-cache-<node>/...`). Renaming a claim
  requires updating those definitions.
- Removing a `modelDefinition` deletes the Model resource but does not delete
  cached blobs. They stay under the node's hostPath until removed manually, and
  re-adding the definition reuses them.
- A failed pull resumes from Ollama's `-partial` blob parts on the next run; do
  not clear the volume to "retry". A 36 GB pull resumed from 91% and finished in
  minutes.

## Memory and scheduling

- KubeAI has no per-Model resources: `Model.spec.resourceProfile` names a
  ResourceProfile, and requests, limits, node selector and tolerations live
  there. `modelDefinitions.<model>.memoryRequest` therefore generates a profile
  named `<gpu>-<node>-<model>` for that model; models without one keep the
  shared `<gpu>-<node>` profile.
- The iGPU's GTT is not charged to the model pod's cgroup. Without a memory
  request the scheduler sees only `amd.com/gpu`, the pod is BestEffort, and
  kubelet evicts it first under pressure.
- Set `memoryRequest` to the model's resident GPU footprint plus its CPU-side
  tables. It becomes a scheduling request and a Burstable QoS class; it does not
  limit the pod. Size it from measured residency: too small leaves the node
  overcommitted, too large blocks scheduling. Changing it rolls that model's
  pod: the chart restarts the controller on the profile ConfigMap change, and
  the pod hash covers the resolved requests.

## Loader deadline

- The loader Job's `activeDeadlineSeconds` is
  `kubeai:modelLoaderDeadlineSeconds` (default 7200, in `Pulumi.yaml`). A large
  model on a slow link can exceed it; the update that hits the deadline fails.
- A terminal failed Job is replaced on the next `pulumi up`
  (`pulumi.com/replaceUnready`), resuming from the partial blobs. A refresh alone
  still reports it as unhealthy.
- Raise it with a stack override, then remove the override when the download is
  done:

```sh
pulumi config set kubeai:modelLoaderDeadlineSeconds 21600
# ... pulumi up, download completes ...
pulumi config rm kubeai:modelLoaderDeadlineSeconds
```

- Pulumi waits for the Job to complete, so the update blocks for the duration of
  the pull; run it in the background.

## llama.cpp and MTP

- The `LlamaCpp` engine can serve a GGUF already in the model volume:
  `url: pvc://<claim>/<dir>?model=<file>`. Pin the image per model by digest
  when a llama.cpp feature must stay available across builds.
- A multimodal GGUF needs its projector too: pass the `mmproj` blob from the
  same volume as `--mmproj <blob>` in `args`. Without it llama.cpp rejects image
  input with `500 image input is not supported - hint: ... provide the mmproj`.
- If the GGUF carries an MTP head, `--spec-type draft-mtp` with
  `--spec-draft-n-max 2` enables speculative decoding. Acceptance depends on the
  model and prompt; measure it before keeping the flag.
- `-ot per_layer_token_embd=CPU` keeps a large lookup table in host RAM instead
  of GPU memory. On a shared-memory iGPU, check `MemAvailable`; metrics-server
  omits device memory.
- Flash Attention may be disabled when a tensor is placed on the CPU; that is
  expected, not a failure.

## Testing a model

- A cold load is not part of generation speed; warm up first.
- Measure prefill and decode separately: `tokens / generation_seconds`,
  excluding load. Context length mainly affects prefill and KV size, not
  per-token decode.
- Reasoning models can stream only `delta.reasoning` while `delta.content` is
  `""`. Count both when measuring or parsing a stream.
