---
name: upgrade-apps
description: Use when the user asks to find, check, or bump app versions across the repository — pinned container images, pinned Helm chart versions, and other pinned release versions. Trigger on phrases like "upgrade apps", "upgrade versions", "bump images", "check for latest images", "update helm chart versions", or "check outdated images and charts". Not for npm dependencies (use update-npm) or git pulling a new OrangeLab release (use upgrade).
---

# Upgrade Apps (Images, Helm Charts & Pinned Versions)

Finds the latest upstream version of everything pinned in the `Pulumi.yaml` files, presents a table of available updates, asks which ones to upgrade, and updates the defaults in `Pulumi.yaml` and the component docs.

## Rules

- **Never read or modify `Pulumi.<stack>.yaml` files directly**: only edit `Pulumi.yaml`, `stacks/*/Pulumi.yaml`, component code and docs. Read active stack config with `pulumi config --cwd <dir>` (secrets redacted; never `--show-secrets`, never `pulumi config get` on a secret key).
- **Pinned only**: check images with a version tag or digest, Helm charts with `<app>:version`, and other pinned versions (CRD URLs, `<app>:<x>Version` keys for CLIs and integrations). Skip Helm charts without `<app>:version`: they float to the latest chart on every deploy and are generally safe. A preview may still show their chart moving; mention it, don't investigate.
- **Floating image tags** (`:latest`, `:stable`, `:main`, variant tags like `comfyui-boot:cpu`, major-only like `redis:8-alpine`): don't check them, only list them at the end so the user knows which they are.
- **Holds**: a `# Held at <version>: <reason>` comment above a key means the user upgrades it by hand (e.g. it needs someone on site). Show the latest version in the table as `Held` with the reason, never propose the bump, and suggest a patch within the held line when one exists.
- **Cluster-critical components**: a bad upgrade of these can take down routing, sign-in, the VPN or storage for the whole cluster, and may need someone on site to recover:
    - `traefik` (`traefik:version`, `traefik:gatewayApiCrdUrl`)
    - `headscale` (`headscale:image`)
    - `pocket` (`pocket:image`)
    - PostgreSQL (`cloudnative-pg:version`, any `<app>:db/image`)
    - `longhorn` (`longhorn:version`)

    Mark them `Cluster-critical` in the table, even for a patch. Never include them in a bulk selection ("all", "all non-major"): bump one only when the user names it explicitly, and deploy it on its own, after a separate confirmation.

- **Report everything else**: present every available update, including ones that look intentionally pinned, and let the user decide.
- **Paired versions** move together: an app image and its machine-learning image, a chart and its CRD URL. Note the pairing.

---

## Workflow

### 1. Discover pinned versions

1. **`Pulumi.yaml` and `stacks/*/Pulumi.yaml`**: grep for `image:` (including camelCase and nested keys such as `metricsExporter/image`, `mirrorSync/image`, `buzz/cli/image`), `version:` and `Version:`/`CrdUrl:` keys. Note `# Held at` and `# Releases:` comments above each key.
2. **Active overrides**: run `pulumi config --cwd <dir>` on each initialized stack. It lists the defaults too; only values that differ from `Pulumi.yaml` are overrides.
3. **Helm chart sources**: the `repo` and `chart` of each pinned chart are in the component's `addHelmChart` call (`components/**/*.ts`, `stacks/*/components/**/*.ts`).

### 2. Query upstream for the latest stable release

Run the lookups in parallel.

- **Where to look**: every image-based app has a `Releases` row (sidecar images get a suffixed row, e.g. `Releases (valkey)`) in the links table of its `<app>.md` (`components/**/` or `stacks/*/components/**/`). Shared images and sidecars with no app doc carry a `# Releases:` comment above the key in `Pulumi.yaml`. Start there. If a pinned image has no Releases link, find the release page and add it (row after `Source code`, see the `document-app` skill; comment otherwise) so the next run finds it.
- **GitHub releases**: `gh release list --repo <owner>/<repo> --limit 5 --exclude-pre-releases`. Match the tag prefix used in `Pulumi.yaml` (`v0.8.3` vs `0.8.3`).
- **Repackaged images**: when the image is published by someone other than the upstream project (e.g. `ruimarinho/bitcoin-core`, `getumbrel/electrs`, `ghcr.io/retropex/bitcoin`), the registry decides what can be pinned. Take the latest tag in the `Docker Image` row's registry and note the upstream version when the image lags.
- **Docker Hub tags**: `curl -s "https://hub.docker.com/v2/repositories/<namespace>/<repo>/tags?page_size=25&ordering=last_updated"`.
- **Confirm the tag exists** before proposing it: `skopeo inspect --raw docker://<image>:<tag> >/dev/null`. Avoid `skopeo list-tags` on repositories with thousands of tags (e.g. `open-webui`, `speaches`): it takes minutes.
- **Digests**: for `image:tag@sha256:...`, the new digest is the multi-arch index digest: `skopeo inspect --raw docker://<image>:<tag> | sha256sum`.
- **Helm charts**: read the repo's `index.yaml` (`curl -sL <repo>/index.yaml`), or `skopeo list-tags docker://<registry>/<chart>` for `oci://` repos. Also compare the chart's `appVersion`: a small chart bump can carry a major operator upgrade (e.g. cloudnative-pg chart 0.30.0 moves the operator 1.30 → 1.31).
- **Ignore pre-releases** (`-alpha`, `-beta`, `-rc`, `-dev`, `-preview`, nightly, canary) unless the current version already tracks one.

### 3. Read the release notes of every candidate

Before proposing a bump, read the release notes between the current and latest version (`gh release view <tag> --repo <owner>/<repo>`, chart and operator both). Look for new requirements on other components, data format changes, reindexing, CRD upgrades, changed defaults and removed config. Check them against how the component is deployed here. Example: electrs 0.12.0 looked like a minor bump but needs bitcoind `-rest=1`, Bitcoin Core 31+ and a full reindex, and crash-looped on deploy.

### 4. Present findings and ask

| App       | Key               | Current   | Latest    | Type  | Notes                                |
| :-------- | :---------------- | :-------- | :-------- | :---- | :----------------------------------- |
| `pocket`  | `pocket:image`    | `v2.18.0` | `v2.19.0` | Minor |                                      |
| `traefik` | `traefik:version` | `42.3.0`  | `43.3.0`  | Held  | CRD upgrade, on site; 42.4.3 in line |

- **Current**: the `Pulumi.yaml` default; add the override when a stack sets a different value (and include the row even if the default is up to date).
- **Type**: `Patch`, `Minor`, `Major`, or `Held`; add `Cluster-critical` for the components listed in the rules.
- **Notes**: requirements and breaking changes from step 3, pairings, and repackaged images lagging upstream.
- **Up to date**: list what was checked and is current.
- **Floating**: list the unpinned images, grouped by tag kind.

Ask which to upgrade (individual items, all non-major, all). Do **not** edit files until the user chooses.

### 5. Apply the selected bumps

1. Update the key in `Pulumi.yaml` / `stacks/<module>/Pulumi.yaml`, with any paired key and digest.
2. Grep `components/` and `stacks/` docs for the old version string and update the matches.
3. If a stack overrides the key, give the user `pulumi config rm <key>` or `pulumi config set <key> <value>`; the new default has no effect until then.
4. Run `npm test` only if a `.ts` file changed.

### 6. Preview, deploy, verify

1. `pulumi preview --diff` on each affected stack. List anything outside the selected bumps (unpinned charts moving, drift, a stack that would be recreated) and confirm before deploying.
2. Deploy only with the user's approval: core first, then module stacks, in the background.
3. After deploying, check the updated pods (`kubectl get pods -A | grep -v -E "Running|Completed"`, logs of each bumped app).
4. If an app fails, revert its key, add a `# Held at <version>: <reason>` comment above it, and redeploy that stack after the user approves.
