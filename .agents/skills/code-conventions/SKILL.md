---
name: code-conventions
description: Use when creating or editing TypeScript code or shell scripts in the orange-lab repo — stacks, components (`stacks/<module>/components/`, `components/`), the `@orangelab/pulumi` library (`packages/pulumi/src/`), or `scripts/`. Covers code style, component patterns, shell script conventions, provider/control-plane behavior, Pulumi config conventions, and secrets handling. Not needed for markdown/documentation-only changes.
---

# Code Conventions

## Code Style

- TypeScript with strict type checking. `npm test` runs tsc + eslint; eslint enforces no-`any`, `??` over `||`, optional chaining, and `_` prefix for unused variables — don't restate these in code comments or reviews
- Prefer self-documenting code over comments; descriptive variable names and clear function signatures make most comments unnecessary. A comment earns its place only when the code cannot speak for itself: a necessary clarification, an external constraint, a workaround, a deliberate deviation, or a succinct description of a public field
- **Cap comments at 1–2 lines.** Don't write essays about each line or block; don't leave a comment dangling after the code it explained is removed. Put longer rationale, failure behaviour and background in the owning `spec/` or component `.md`, not in code. Comments describe the code as it is now, never the change that produced it — narrating history ("used to", "previously", "changed from") belongs in the commit message
- Keep code concise — omit default values unless useful to communicate intent
- Don't hoist a value into a module-level constant or a getter just to name it. Inline single-use values at the point of use and keep a constant near the code that reads it; indirection that sends the reader to another file is worse than a repeated literal
- Read config in the main component and pass a helper the values it needs — not through a shared constants module. Once a helper needs more than one or two settings, they form a group: pass `appName` and let the helper read them itself (`Marmot` reads `marmot/*`, `resolveTechnitiumTor` reads `network/tor`); one argument beats five
- Pass dependencies through args (providers, config, metadata) rather than accessing globals (except `config.ts`)
- camelCase for variables, functions, methods; PascalCase for classes, interfaces, type aliases
- Group imports external packages first, then internal modules; sort alphabetically within each group
- Use `assert` for validations that should never fail
- Prefer `variable?: Type` over `variable: Type | undefined`
- Keep methods around 20 lines or less; inline simple operations (single `.map()`, `.filter()`) rather than extracting private methods; orchestration methods coordinating multiple steps may be longer
- Treat ~200–300 lines as a soft ceiling for a file. When a change would push a file past it, or a method well past ~20 lines, flag the refactor before implementing. Propose moving the cohesive concern to a new module/class; an in-file extraction can add indirection without reducing responsibility.
- **A copy is fine to start with; hiding it is not.** If a feature needs an existing private helper, copying it to get the feature working is acceptable — but flag the duplicate in the report and offer to extract a shared helper once the feature is confirmed working. Don't build a shared abstraction before a real consumer proves its shape, and don't leave the copy unflagged.
- Prefer standard Kubernetes conventions unless there's a specific reason to deviate (e.g. node-role labels use `true` value to match k3s `control-plane` and `master` roles)
- Assign the `Application` straight to `this.app` and use `this.app` for the rest of the constructor. `addStorage()`, `addDeployment()` and the other chained calls return the app, so `const app = new Application(...); this.app = app;` buys nothing and splits one reference across two names. Helper functions outside the class keep `app` as a parameter — that's a different thing

## Dependencies

- Pin exact versions (`npm install --save-exact`). The repo emits CommonJS, so check that a new package ships a CJS build — an ESM-only package can fail at `require` on older Node 22 releases.

## Components

- Follow the established pattern for new modules and components
- **Name the component after the upstream app**, not the capability: `speaches`, `ollama`, not `speech`. The name is deployed — it becomes the namespace, Service, endpoint key and stack export — so renaming it later recreates resources. Decide before the first deploy.
- **App-managed node-local data** uses `addHostPath` (or `addHostPathClaim` when a chart or CRD needs a claim) with a hostPath under `/srv/<app>-<purpose>` (e.g. `/srv/kubeai-models`). Set `requiredNodeLabel` so the data follows the pod; when one app needs a volume per node, use `addHostPathClaim` with `node` instead. Document that moving the component loses or re-downloads the data.
- **Raw pods and Helm values need explicit scheduling/security settings.** `Application` applies `<app>:tolerations` to the containers it creates and `seLinuxOptions: { type: 'spc_t', level: 's0' }` to local-storage pods. Helm charts, custom resources and raw Jobs/Pods do not inherit them; pass tolerations and `spc_t` explicitly. See `spec/k3s.md`.
- **Component-internal installers** live in `components/<app>/init/*.sh`, not `scripts/` (user-facing). Read them with `readFileSync(join(__dirname, 'init', '<name>.sh'), 'utf8')` and pass values through `env` on `InitContainerSpec` — never build the script by interpolating values into a TS string array. Start each with an `# Env:` block after `set -eu` naming every variable it reads and what it is for, so its dependencies are visible without reading the body. Keep the trailing `chown`: `fix-volume-permissions` chowns only the mount point unless `<app>:fixVolumePermissions` sets `-R`.
- Match how sibling components handle the same cross-cutting concern. A component that adds a requirement where every sibling treats the concern as optional is a flag. Headscale was the only one that failed the deploy when OIDC was unset, while Zot, Caddy, Traefik and Technitium all did `if (app.oidc)`; that outlier is the only reason the bug was findable
- Use constructor parameter properties with access modifiers (e.g., `constructor(private readonly args: Args)`)
- Prefer composition over inheritance for component relationships
- Only export fields when needed for external use; keep sensitive values like auth keys internal when not required
- Share provider instances across components (pass via args) rather than creating duplicates

### Object keys

`sort-keys` is enabled with `minKeys: 10`, so an object with fewer than ten keys is never checked — and may already be in a non-alphabetical order. Adding the tenth key activates the rule and the whole object then has to be sorted. This bites Helm `values` objects, which are long and mostly ordered by convention rather than by lint. When the rule fires, reorder the object rather than working around the lint error.

### Initialization Order

When a value from `Application` (like `this.app.debug`) is needed during chained initialization, create the Application instance first: `this.app = new Application(...);`, then continue with chained methods: `this.app.addStorage().addConfigVolume(...)`.

## Shell Scripts & Tooling

- Scripts under `scripts/` are generic tools driven entirely by explicit arguments. They must not read app-specific Pulumi config or infer app-specific names.
- App-specific knowledge (stack outputs, `auth/*` values, group/client names) stays in the per-app wrapper that calls the shared script, which passes explicit parameters. Example: `pocket-<app>.sh` reads its `<app>:auth/allowedGroups` (unset = unrestricted) and passes them as `--restrict-access "<groups>"`; `scripts/pocket-client.sh` only acts on the arguments it is given.
- An existing group is reused, never modified, so members are not dropped.
- If a shared tool needs something from another component's config to work, pass it as a parameter instead of reading it — and raise the new coupling for discussion first (see AGENTS.md).
- Use `set -euo pipefail` at the top.
- For scripts with distinct phases, use block section comments:

    ```sh
    #
    # Validation
    #
    ```

- After editing, run `shellcheck -x` on every changed script and `bash -n` for syntax; `npm test` does not cover shell.
- **Generator scripts**: when a script prints a script for another host, single-quote `$(...)` meant for the target and add `# shellcheck disable=SC2016 # evaluated on the target node`. Pass host-specific values as arguments; don't evaluate them on the management node.
- **Bootstrap generators**: a generator can exit 0 while emitting a command the target rejects. The `scripts/k3s-*.sh` installers rewrite a node's systemd unit and restart k3s, so run them for every node in `orangelab:nodes` and inspect the flags before rollout.
- **Previously inert config**: when a config key that was never consumed starts feeding a generated command or manifest, exercise it with the real stack values, not an empty/default map. Old values may be invalid for the new consumer.
- **Kubelet reserved labels**: never pass `node-role.kubernetes.io/*` to `--node-label`; kubelet rejects the `kubernetes.io` namespace. Use `scripts/node-config.sh` / `k3s-label-node.sh` to split installer args from role labels. See `spec/k3s.md`.
- When a shared script supports multiple providers or control planes, branch user-facing output. Never print Headscale approval commands for a Tailscale deployment; detect the control plane or print both paths.

## Providers & Control Planes

- Keep one shared implementation or guide with provider-specific sections instead of duplicating the whole thing.
- Verify flags, tags, auth keys and approval steps against the current provider docs; do not infer one provider's behavior from the other.
- Use **tailnet** as the generic term; reserve "mesh" for Headscale-specific prose.

## Configuration

- **Pulumi stack files**: Never modify or read `Pulumi.*.yaml` files directly — they may contain secrets. Use `pulumi config set/get` (`--secret` for sensitive values). Note that `pulumi config get <key>` always returns the decrypted value (it has no `--show-secrets` flag), whereas `pulumi config` (full list) and `pulumi stack output` redact secrets unless `--show-secrets` is passed. Never run `pulumi config get` on a secret key or pass `--show-secrets` from an agent — give those commands to the user to run in their terminal.
- **Compatibility shims are for released keys.** Rename or remove a config key outright while the change is unmerged; only a key already on `main` earns a `config.assertNotConfigured` guard with a migration message. A shim for unreleased work is noise that outlives the change.
- **Multi-value settings are YAML lists**, not comma-separated strings: `pulumi config set --path '<key>[0]' ...` in the stack, and `config.getStringList`/`requireStringList` in code. Join to a comma-separated value only when an external interface requires it.
- Use `config.require()` instead of `config.get()` when a default value exists in `Pulumi.yaml`; don't use optional accessors (`?.`, `??`) for such settings. This prevents typos and simplifies processing logic
- **A default lives in exactly one place: `Pulumi.yaml`.** When a setting has a real default there, read it with the `require*` accessor — `config.getBoolean(x, 'k') ?? false` duplicates the default in code and lets the two drift, so changing one silently leaves the other behind. `??` is for settings with no default anywhere; a default that only exists in code is a smell, since `Pulumi.yaml` is the published contract. Required accessors resolve `Pulumi.yaml` defaults, so `requireBoolean` works for a key that is present with a value. Corollary: a commented-out key has no default, so it must use the optional accessor and stay genuinely absent when unset
- **A setting is configurable only when a deployment would actually set it differently.** Name that deployment before adding the key. A value that is the same for every install — a protocol requirement, a host allow-list, a probe path — is a constant in the component: a key turns one correct value into a menu that includes the broken ones, and each entry costs docs, validation and a migration when it changes. `ALLOWED_HOST_LIST` is the shape of it: the only correct value here is the one the component writes, so a key would only ever be set to break webhook delivery. A knob nobody turns is not flexibility, it is a second way to be wrong.
- **Prefer object values for complex config.** Stack config takes them directly; project config (`Pulumi.yaml`) needs a `value:` wrapper for objects. A stack override replaces the whole default — there is no deep merge. See `spec/pulumi.md`.
- **Image tags are defaults too**: `<app>:image` is the default image and `<app>:<gpu>/image` overrides it for a GPU type (`nvidia`, `amd`, `intel`); named components use `<app>:<component>/<gpu>/image`. Deployments leave `image` unset and `config.getImage()` selects the key from the configured `gpu`, falling back to the default. Never hardcode image tags as constants in the component.
- **Helpers share the runtime image key**: a loader, init or upgrade container that runs the same program as the app uses the same image key; don't add a `<purpose>/image` key just because it is a separate container.
- **Per-entity collections are maps keyed by name**: nodes, models, providers. Don't add `<entity>Foo` scalar keys such as `<node>StorageSize`; they put installation names in `Pulumi.yaml` and cannot be validated as one collection. Keep a name→scalar map flat (`app:map.<name>`); nest an entry only when it genuinely has several fields.
- **Feature-gated validation**: When a feature is conditionally enabled (e.g., `smtp/enabled`), validate its required settings only when enabled. `Pulumi.yaml` can then carry defaults for optional features without forcing users to set them
- **Conditional requirements**: When a feature is enabled, all its related settings should typically be required — the `enabled` flag acts as the conditional gate
- **No installation-specific values as defaults**: `Pulumi.yaml` is published to every user, so a default must be meaningful for anyone. Never put a real domain, hostname, node name, IP, account or group name in it — the developer's own values are not the generic case. Comment the key out with a `#` example value and say whether it is required; it then belongs in the user's `Pulumi.<stack>.yaml`. Required settings use `config.require()` so the deploy fails with a clear message rather than silently substituting the author's environment. Optional ones use `config.get()` and leave the feature genuinely absent when unset — do not invent a fallback URL or redirect that only makes sense for the author (e.g. `caddy:rootRedirect`). Note `pulumi config get` resolves `Pulumi.yaml` defaults, so a default left in place is active, not inert.
- **Minimal config generation**: Only generate config files (ConfigMaps/Secrets) when a feature requiring them is enabled
- **Derive don't duplicate**: Values that can be derived from existing resources (like URLs from `HttpEndpointInfo`) should be derived, not manually configured
- **Naming**: Settings that map to container environment variables use the exact env var name (e.g. `DNS_SERVER_FORWARDERS` instead of `forwarders`). Exception: settings that are standardized across apps (shared semantics regardless of the app's env var name) use a generic namespace and the component maps them to the app-specific env var — e.g. `auth/clientId`, `auth/clientSecret`, `auth/providerUrl`, `auth/providerName` map to `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OPENID_PROVIDER_URL`, `OAUTH_PROVIDER_NAME` in Open WebUI (and the equivalent vars in other apps). Use this only for genuinely cross-app settings, not for one-off app-specific knobs.

### Pulumi.yaml Layout

These apply to `Pulumi.yaml` in the core stack and to every module's `Pulumi.yaml`:

- **One blank line between apps.** Each app's settings form a contiguous block; the next app starts after a blank line. Core also groups them under `### SECTION ###` headers (Network, Storage, Hardware, ...), with a blank line after each header.
- **A commented-out key is a disabled setting, not a comment.** Treat it as part of the settings list — it needs no blank line around it, and it never counts toward the comment length limit.
- **Separate a commented-out setting from the next setting's description with a bare `#` line.** When a commented-out setting is followed by a new setting, commented or active, put a lone `#` before that setting's description so the grey block does not merge into it. Do not separate a setting's own description from its key, do not separate keys that belong to one setting, and do not put the separator after an active setting. A single setting needs none. Show one commented-out form per key; if a setting takes several shapes, describe the variants in prose instead of commenting the key out twice.
- **Setting comments are 1–3 lines, and only when the name is not self-explanatory.** Say what the setting is and when it is required. Show a commented-out example when the key has no default, or when a tested alternative is useful but not the default; give the alternative a short reason. Rationale and migration notes belong in the component's `<app>.md`.
- **A commented-out key is a placeholder, not a disabled default.** Show the shape (`# caddy:rootRedirect: https://example.com`) so users know what to type, and use generic example values.

## Stack Outputs

Every module and stack exports the same two keys, so a caller learns one shape:

- **`endpoints`** — addresses grouped by reach, via `mergeEndpointExports(...apps)`:
    - `public` — reachable from the internet: HTTP endpoints when the app sets `network/public: true` (Traefik public gateway or Tailscale Funnel), and TCP endpoints whose port sets `public: true` alongside it
    - `private` — the tailnet gateway only; every endpoint not explicitly opted in, including a publicly-exposed app's TCP ports
    - `cluster` — in-cluster Service DNS, for app-to-app wiring
- **`apps`** — app-specific values that are not addresses: `users`, passwords, tokens, `db`, and resolver addresses like Technitium's `resolverIp`

Rules:

- **HTTP endpoints classify by `network/public`; TCP endpoints by their own reach.** An opted-in app's HTTP endpoints get a second route on the public gateway but serve one URL, so the flag decides where that URL goes. A TCP port lands in `public` only when a public publication was actually built — `public: true` on the port plus the app's `network/public` under Traefik — so a tailnet-only TCP port stays in `private` even for a publicly-exposed app.
- **Never hand-list an endpoint in `getExports()`.** The library registers them; a hand-written list is what this shape replaced. If a URL is missing, the component never registered it — call `app.network.addEndpoint(name, url)` (or `addClusterEndpoint` for a Service address) where the component derives it.
- **Helm-served apps must register their own endpoint.** Automatic port handling only sees `addDeployment`; an app brought up by `addHelmChart` or by a chart's own Ingress registers nothing and would silently vanish from the outputs.
- **Store `app` as `public readonly`** on any component whose endpoints a module merges, so the module can read `component.app.network`.
- **Drop single-URL fields like `endpointUrl` and `serviceUrl` from components** once the URL is in `endpoints`. A duplicate in two places drifts.
- **The old flat `clusterEndpoints`, `clusterUrls` and `<app>Users` keys are gone.** Scripts and docs read `.endpoints.private.<app>`, `.endpoints.cluster.<app>` and `.apps.<app>.users.<user>`.

## Secrets

- Use the `envSecret` field on `ContainerSpec`, `SidecarSpec` or `InitContainerSpec` for sensitive data instead of command args — the Application class automatically creates Kubernetes Secrets and configures envFrom
- Never put a secret in plain `env`: it is visible to every process in the container and via `/proc/<pid>/environ`. Use `envSecret` or a mounted secret file
- Environment variable names should be UPPERCASE
- Never expose passwords or sensitive data in command line arguments

### Restore-critical Secrets

If a secret protects data at rest (encryption keys, credentials stored in the app's database/volume), read it with `config.requireSecret()` - a missing value must fail the deploy instead of silently breaking volume restores. Document it in the component docs:

1. Generation + `pulumi config set --secret` in the deployment block (before first `pulumi up`)
2. Why it must stay stable across restores

Example: n8n, open-webui, nextcloud adminPassword, rustfs rootPassword, prometheus grafana/password

### Rotation-safe Secrets

Login passwords or external credentials that don't protect restored data may keep an auto-generated fallback (`config.getSecret(...) ?? createPassword(...)`). Docs should instruct retrieving from stack outputs and persisting with `--secret` for stability, but rotation is acceptable.

Example: slskd, technitium, immich JWT_SECRET, vaultwarden adminToken

Never read secret config values with `config.get()` - it returns undefined for `--secret` entries; use `config.getSecret()`/`requireSecret()`.
