# KubeAI

|                |                                                                |
| -------------- | -------------------------------------------------------------- |
| Homepage       | https://www.kubeai.org/                                        |
| Helm chart     | https://github.com/substratusai/kubeai/blob/main/charts/kubeai |
| vLLM arguments | https://docs.vllm.ai/en/stable/serving/engine_args.html        |
| Endpoint       | `https://kubeai.<domain>/`                                     |
|                | `https://kubeai.<domain>/openai/v1/models`                     |
|                | `https://kubeai.<domain>/openai/v1/audio/transcriptions`       |

KubeAI provides OpenAI-compatible API to Ollama, llama.cpp, and vLLM. It allows autoscalling and more control over the models and inference engines.

It's generally more useful for dedicated GPU clusters or when using an agent deployed with cloud providers. It supports the vLLM engine as an alternative to Ollama; it's faster but also uses more VRAM.

Models scale to zero when idle by default (KubeAI's `minReplicas: 0`); set `minReplicas: 1` to keep one loaded. Longhorn volumes are not used; per-node models live on the host path in `kubeai:modelStoragePath`. Operational notes (loader deadline, cached blobs, nominal `storageSize`) are in [`spec/kubeai.md`](../../spec/kubeai.md).

Make sure nothing else is loaded into GPU memory (`nvidia-smi`), otherwise the model pods will likely fail to start.

llama.cpp and vLLM models are downloaded from HuggingFace. You need to create a free account and access token with permission to `Read access to contents of all public gated repos you can access` at https://huggingface.co/settings/tokens. Ollama models are pulled from the Ollama registry instead.

```sh
pulumi config set kubeai:enabled true
pulumi config set --secret kubeai:huggingfaceToken <hf_token>
pulumi up
```

## Models

Declare each model host first. Every node needs its GPU type; it selects the node's resource profile and GPU resource. Each node also gets its own host-path volume, and its GPU environment is applied to the models on it:

```sh
pulumi config set --path 'kubeai:modelNodes.<node>.gpu' amd   # or nvidia
pulumi config set --path 'kubeai:modelNodes.<node>.storageSize' 50Gi
pulumi config set --path 'kubeai:modelNodes.<node>.env.HSA_OVERRIDE_GFX_VERSION' '11.0.0'
pulumi config set --path 'kubeai:modelNodes.<node>.env.HCC_AMDGPU_TARGETS' gfx1103
```

Then define the models. Ollama models are pulled into the node's volume before the model starts; llama.cpp and vLLM models download from `url` instead:

```sh
# pull Job deadline, default 2h; raise for large models on slow links
pulumi config set kubeai:modelLoaderDeadlineSeconds 21600
```

```sh
pulumi config set --path 'kubeai:modelDefinitions.<model>.node' <node>
pulumi config set --path 'kubeai:modelDefinitions.<model>.engine' OLlama
pulumi config set --path 'kubeai:modelDefinitions.<model>.source' '<ollama-model>'
```

On an iGPU the model's GTT is not charged to the pod's cgroup, so the scheduler cannot see it and the model pod is BestEffort. Set `memoryRequest` to the model's resident system RAM; it becomes a scheduling request and the pod becomes Burstable:

```sh
pulumi config set --path 'kubeai:modelDefinitions.<model>.memoryRequest' 40Gi
```

The model gets its own resource profile, so the request covers that model alone; models without one keep the node's shared profile. Size it from measured residency.

`engine` defaults to `OLlama`; use `LlamaCpp` or `VLLM` with `url`. A `modelDefinitions` entry requires a matching `kubeai:modelNodes` entry.

A GGUF already present in the node's model volume can be served by llama.cpp without downloading it again: `url` accepts `pvc://<claim>/<dir>?model=<file>`, with `engine: LlamaCpp`, a per-model `image` and `args`. Pin the image by digest when the build's architecture or speculative-decoding support matters; see [`spec/kubeai.md`](../../spec/kubeai.md).

The node `env` carries hardware settings such as `HSA_OVERRIDE_GFX_VERSION` and
`HCC_AMDGPU_TARGETS`. Model engine settings belong on the definition and override
the node value. KubeAI does not set a context length, so Ollama uses its 4096-token
default unless the definition sets one:

```sh
pulumi config set --path 'kubeai:modelDefinitions.<model>.env.OLLAMA_CONTEXT_LENGTH' 32768
pulumi config set --path 'kubeai:modelDefinitions.<model>.env.OLLAMA_FLASH_ATTENTION' true
pulumi config set --path 'kubeai:modelDefinitions.<model>.env.OLLAMA_KV_CACHE_TYPE' q8_0
pulumi config set --path 'kubeai:modelDefinitions.<model>.env.OLLAMA_IGPU_ENABLE' 1
```

`OLLAMA_IGPU_ENABLE` is only needed on an integrated GPU; it is not set by the
component. `OLLAMA_KV_CACHE_TYPE` requires Flash Attention to take effect.

Ollama treats these as server settings, not Modelfile parameters. KubeAI runs a
separate server per model, so a definition can tune them without affecting the
other models on the node.

`minReplicas` defaults to KubeAI's 0: the model scales to zero when idle and the
next request waits for it to load. Set it to 1 to keep one replica loaded:

```sh
pulumi config set --path 'kubeai:modelDefinitions.<model>.minReplicas' 1
```

## Scheduling

Model pods are pinned to their model node by hostname. On a tainted node, set
`kubeai:tolerations`; it is applied to the KubeAI controller, the model loader
Jobs and every model server profile:

```sh
pulumi config set kubeai:tolerations 'orangelab/dedicated=nvidia:NoSchedule'
```

The loader Job runs on the model node to pull models into the host-path volume,
so it needs the same toleration as the model server.

## Images

The default `kubeai:images` sets Ollama's AMD and NVIDIA images to
`ollama/ollama:latest` for both the model server and loader. Other engines use
the chart defaults; override `kubeai:images` when a model needs a pinned version.

```sh
pulumi config set --path 'kubeai:images.ollama.amd' ollama/ollama:<version>-rocm
pulumi config set --path 'kubeai:images.ollama.nvidia' ollama/ollama:<version>
pulumi config set --path 'kubeai:images.llamacpp.amd' ghcr.io/ggml-org/llama.cpp:<tag>
pulumi config set --path 'kubeai:images.vllm.amd' <image>
```

Set only the entries you need; the chart fills the rest. Set both Ollama entries
when you run on both GPU types; the loader requires the matching entry. LlamaCpp
and vLLM use the chart's CUDA images on NVIDIA. A
`kubeai:modelDefinitions.<model>.image` overrides one model without changing the
chart defaults. On GPUs where the chart's ROCm llama.cpp build does not work,
use a Vulkan build such as `ghcr.io/ggml-org/llama.cpp:server-vulkan-b10680`.
Test the model after changing an image. Pin a per-model image by digest when a
specific backend feature must stay available across builds.

## Upgrade from the catalog

`kubeai:models` and the upstream catalog chart were removed. A deploy fails if `kubeai:models` is still set:

```sh
pulumi config rm kubeai:models
```

Move catalog entries to `kubeai:modelDefinitions`, with their hosts under `kubeai:modelNodes`. The definition schema currently supports text generation with per-model `args` and `env`; embeddings, reranking, and speech-to-text are not available.

The per-engine image keys were replaced by `kubeai:images.<engine>.<gpu>`. A deploy fails if an old key is still set; remove each one that is configured:

```sh
pulumi config rm kubeai:ollama/image
pulumi config rm kubeai:llamacpp/image
pulumi config rm kubeai:vllm/image
```

## Monitoring

Prometheus monitoring and related Grafana dashboard for vLLM can be enabled with:

```sh
pulumi config set prometheus:enabled true
pulumi config set prometheus:enableComponentMonitoring true
```

Note that Prometheus has to be installed first before changing that switch.
