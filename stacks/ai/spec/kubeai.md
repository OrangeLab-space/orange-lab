# KubeAI — operating notes

Agent-facing detail for [`components/kubeai/kubeai.md`](../components/kubeai/kubeai.md).

## Model storage

- Each node's models live under `kubeai:modelStoragePath` (`/srv/kubeai-models`)
  on that node, exposed to model pods through a static hostPath PV/PVC.
  `kubeai:modelNodes.<node>.storageSize` is that PV's nominal capacity: it is not
  a quota, and a static PVC cannot be expanded in place. The node disk is the
  real limit; check it with `df`, not `kubectl get pvc`.
- The loader Job pulls every Ollama `source` defined for that node in one run.
  `minReplicas: 0` controls serving only, not downloading; a model definition is
  also a request to have its blobs on disk.
- The loader uses `kubeai:images.ollama.<gpu>`; the default is
  `ollama/ollama:latest` for both GPUs. The model server uses the same image
  unless a per-model `image` overrides it.
- Removing a `modelDefinition` deletes the Model resource but does not delete
  cached blobs. They stay under the node's hostPath until removed manually, and
  re-adding the definition reuses them.
- A failed pull resumes from Ollama's `-partial` blob parts on the next run; do
  not clear the volume to "retry". A 36 GB pull resumed from 91% and finished in
  minutes.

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

## Testing a model

- A cold load is not part of generation speed; warm up first. The 36 GB qwen4
  model took about 45 s to load on the iGPU.
- Reasoning models can stream only `delta.reasoning` while `delta.content` is
  `""`. Count both when measuring or parsing a stream.
- Measure TTFT and generation separately: `tokens / generation_seconds`, not
  total wall time including load.
