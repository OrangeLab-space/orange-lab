# Hermes Agent — operating notes

Agent-facing detail for [`components/hermes/hermes.md`](../components/hermes/hermes.md).

## Addons

- `addons/` holds one folder per optional capability (`buzz`, `cluster`,
  `comfyui`, `forgejo`, `github`, `marmot`), each implementing `HermesAddon` in
  `addon.ts`. An addon contributes only what the pod itself needs — binaries,
  sidecars, RBAC, env, volumes — plus optional seed files; everything Hermes'
  own setup, dashboard or CLI writes stays Hermes-owned.
- The core (`hermes.ts`, `config.ts`, `hermes-init.ts`) never names an addon:
  `addons/index.ts` picks the enabled ones and `collectAddons` merges them.
  `cluster` is always on; `github`, `forgejo`, `marmot` and `buzz` are opt-in
  via `<name>/enabled`.
- Each addon keeps its scripts beside its TypeScript, read with
  `readFileSync(join(__dirname, …))`, and reads its own `config` keys by
  `appName`. ConfigMap keys stay flat (a key cannot carry a `/` path).
- An addon that owns files on the volume copies them in its own init step
  (`addons/forgejo/seed-forgejo.sh`, `addons/comfyui/seed-image-gen.sh`). A
  `*.env` file it contributes is merged into the launch profile's `.env` by
  `seed-files.sh`, which receives the names through `ENV_FILES`.
- `collectAddons` prefixes each addon's init containers with its `name`
  (`buzz-install-cli`, `cluster-seed-watch`); the core's own steps are `core-*`.
  An addon declares only the step (`install-cli`).
- `hermes:fixVolumePermissions` defaults to `-R`, so the library's
  `fix-volume-permissions` step, which runs after every addon step, chowns the
  whole volume. Steps that call the Hermes CLI run as root, and since v1 each call
  also writes plugin staging (`runtime/`), locks (`cache/`), `logs/` and `.bak`
  copies; root-owned, they stop the gateway staging provider plugins.
- Env from `addons` follows the core env in the pod, and `.env` files a deploy
  seeds win over pod env at load: one owner per setting.

## White Noise connector

- Two artefacts from one [upstream release](https://github.com/marmot-protocol/mdk/releases):
  the `wn-agent` binary (transport, run as a sidecar) and `hermes-marmot-plugin`
  (the gateway adapter). `addons/marmot/install-wn-agent.sh` installs and checksum-verifies
  both on every start. Installing only the binary leaves `platforms.marmot`
  configured but unregistered, so messages never arrive.
- One connector serves the whole application. It belongs to the launch profile:
  home `/opt/data/marmot-agents/<app>`, socket `<home>/dev/wn-agent.sock`, and
  one `marmot-media` emptyDir shared with the gateway. The home keeps the app name
  because its keypair is the shared account already invited into groups.
- Named profiles get no connector and no `platforms.marmot` block. Their
  White Noise turns arrive through the launch profile's
  `gateway.profile_routes`; a second adapter on the same account or socket would
  answer every message twice.
- The sidecar creates `<home>/dev/outbound-media` before starting the connector. A
  missing allowed root aborts startup with `io_error NotFound`.
- After the control socket appears, the sidecar publishes the configured
  `marmot/profileName` and `marmot/profilePicture` as the account's kind-0
  profile when the account has none, or when the config differs from the values
  recorded in `dev/profile-seed.json`. A change made elsewhere is kept across
  restarts; changing the config publishes again. The same name is passed to the
  gateway as `MARMOT_AGENT_NAME`, so the display name is also a mention trigger in
  multi-party groups; explicit mentions and DMs use the account and group metadata.
- The sidecar runs `wn-agent bootstrap` once the control socket is up, so the
  account exists and its key package is published. The connector generates its
  keypair in the home on first start; a fresh volume gets a new npub, and group
  memberships are MLS state that need a re-invite. Creating with
  `--no-publish-key-package` leaves invites failing with
  `there is no usable inbox relay for npub`; `scripts/wn-agent-npub.sh` prints the
  host-side npub.
- `marmot/allowedUsers` is a YAML list read from config, converted to hex, and
  seeded into the launch profile's `.env`; the same list is mirrored into
  `wn-agent`'s welcomer allowlist, so message senders may also invite it. The
  list gates intake before routing: a `profile_routes` entry selects the profile
  that answers, it does not authorize a sender.
- Match fields on one route combine with AND, and the most specific matching route
  wins (`user_id` 16, `thread_id` 8, `chat_id` 4, `guild_id` 2); an unmatched
  message stays with `default`. `marmot/homeChannel` belongs to the launch profile
  only, so outbound sends from a named shared-bot profile must name a chat routed
  to that profile.

## Buzz connector

- The bundled `buzz` platform plugin configures itself from `BUZZ_*` env; no
  `platforms.buzz` block is seeded, so enabling it does not need
  `hermes:recreateConfig`. `BUZZ_PRIVATE_KEY` comes through `envSecret`, never a
  seeded `.env`.
- Only the launch profile holds the identity. Under multiplexing a named profile
  reads its own scoped env and config, so it fails closed instead of borrowing
  the default profile's relay, key or allowlist. The adapter also takes a lock on
  the relay+pubkey pair, so a second process on the same identity refuses to
  start.
- `buzz/relayUrl` must be the HTTPS origin. Inbound files are fetched only over
  HTTPS from the relay's own origin (or an `attachment_hosts` entry), so the
  in-cluster HTTP address cannot deliver attachments.
- The identity needs relay membership, a profile, and channel membership. The
  adapter's `connect()` calls `buzz users get` and fails closed when the pubkey
  has no kind-0 profile, so a key admitted with `buzz-admin add-member` must also
  publish one (`buzz users set-profile`). `add-member` bypasses the claim flow
  that folds members into `auto_join` channels, so join each channel explicitly
  (`buzz channels join`, or an admin adds it in the channel sidebar) — a
  non-member channel is skipped with `restricted: not a channel member`.
- The deploy publishes that profile itself: a `buzz-publish-nostr-profile` init step runs
  after the CLI install and before the gateway, writing `buzz/profileName`,
  `buzz/profilePicture` and `buzz/profileAbout` when the relay has no profile or
  when they differ from the marker it wrote last
  (`<data>/.local/state/buzz-profile`). An edit made in Buzz therefore survives a
  restart, and a publish that fails (key not admitted yet) is logged instead of
  blocking the pod. The init container reads the key through `envSecret`, never a
  plain pod env value.
- Cursors and the watch list persist on the profile volume. After a relay rebuild
  the adapter prunes the old channel IDs at connect (same `restricted` warning);
  it self-heals, but those log lines are expected after a reset.
- `buzz/channelModels` maps a channel UUID to a model id and is merged into
  `platforms.buzz.channel_overrides` on every start by `seed-channel-models`,
  which records the channel ids it owns in `<data>/.local/state/buzz-channel-models`
  so an entry removed from config also removes its override. Other channels keep
  what they had, including overrides set in the dashboard. A model-only entry
  keeps the global provider and endpoint (`gateway/run_turn_prepare.py` resolves
  the channel model before the provider), so `model` is any id agentgateway
  serves. The merge adds a `platforms.buzz` block to `config.yaml`, which env
  config overrides field by field.
- Buzz is the first platform here that needs the gateway's per-identity token
  lock. If `/opt/data/.local/state/hermes/gateway-locks` is not writable by the
  gateway uid, every locked platform stays down even though the gateway reports
  healthy; chown that tree to the runtime uid.
- `BUZZ_AUTH_TAG` (NIP-OA owner attestation) is optional on a relay that allows
  it; a member admitted by `buzz-admin add-member` needs none.
- The CLI comes from the pinned sprig image, which carries `buzz` as a symlink to
  its multi-call `sprig` binary. That image runs as its own user, which cannot
  write the uid-10000 profile volume, so the init container runs as root
  (`runAsUser` on `InitContainerSpec`) and chowns the copy.

## Webhook routes

- With `forgejo/enabled`, `forgejo` is seeded like `config.yaml`: written when
  the volume has none, and restored by `hermes:recreateConfig true`.
- `addons/forgejo/forgejo.py` drops everything that is not a comment or a review, on a
  pull request or a plain issue, and flattens the payload into `repo`, `number`,
  `title`, `author`, `url` and `body`, which is what the route prompt reads.
- It also drops a comment unless the thread's opener is the agent
  (`issue.user` or `pull_request.user` is `hermes:forgejo/agentLogin`, default
  `agent`) or the comment mentions `@<that login>` (case-insensitive), so a hook on
  some other repository costs nothing until someone names the agent. The value
  reaches the script as `FORGEJO_AGENT_LOGIN` in the gateway's env.
- A comment whose author is the agent (`sender.login` equals the same login, in the
  route filter) never wakes it, so its own replies cannot start a loop.
- Both forges sign the raw body into `X-Hub-Signature-256` (`sha256=<hex>` HMAC) and
  name the event in `X-GitHub-Event`, so a GitHub-shaped hook works unchanged
  against Forgejo.
- `forgejo/url` names the instance in the seeded prompt and exports
  `FORGEJO_URL`; without it the prompt relies on the thread URL.
- Recreating the route by hand: `hermes webhook subscribe forgejo --secret <value>`.
  Without `--secret` it mints a per-route secret that the existing hook does not
  sign with. Test a route without a sender with `hermes webhook test forgejo`.

## GitHub

- With `github/enabled`, `gh` is installed into the volume and logged in on every
  start from the seeded `github.env` (`gh auth login --with-token`). Hermes strips
  `GH_TOKEN` and `GITHUB_TOKEN` from tool shells by design (GHSA-rhgp-j443-p4rf),
  and `terminal.env_passthrough` refuses them, so the file store is the only path.
- `GH_CONFIG_DIR` points the gateway and every profile's shell at one
  `hosts.yml`; `GIT_CONFIG_*` makes git use `gh auth git-credential` once the
  login exists. The bundled github skill's `gh-env.sh` curl fallback is not
  needed, and its paths are stale.

## Model and context

- `hermes:model` makes the deploy own the model block: `seed-profiles` replaces
  it on every start for the launch profile and every name in `hermes:profiles`,
  so dashboard edits to that block do not survive a restart. Without it, the
  block stays dashboard-owned.
- Hermes reads the context window from agentgateway's `/v1/models`; a catalog
  entry's `limits.context` is the source. Weighted and conditional virtual models
  report the target's limits; failover models do so from agentgateway v1.8.1.
  Do not pin `model.context_length` in the deploy.
- `hermes:modelReasoningEffort` (default `medium`) is deploy-owned: `seed-profiles`
  re-applies `agent.reasoning_effort` on every start for the launch profile and
  every named profile. Local OpenAI-compatible endpoints receive it as the
  top-level `reasoning_effort`; use a level the route's chat template accepts,
  because an unsupported level is rejected with a 400 and dropped for the
  session.
- The dashboard memory banner reads the host's `MemAvailable`. On a GPU node
  that shares system RAM with the model, device memory can put available memory
  under the critical threshold while the hermes container uses little. The
  banner describes the node, not the agent; free host memory before raising the
  model context.
- `Context compression deferred` is the 10 s gateway turn-hold: a local summary
  takes longer, so the turn proceeds uncompressed while the summary finishes in
  the background.
- `seed-profiles` re-applies the `stt` block on every start, so a Speaches STT
  model change reaches existing installs instead of staying seeded once. It also
  removes `auxiliary.compression`, so compression uses the main model.

## API and profiles

- A profile is an independent agent home (config, `.env`, `SOUL.md`, memory,
  sessions, skills, cron) inside the single multiplexed gateway — not a security
  or tenant isolation boundary. Tenants needing separate data, credentials, or
  cluster/repo permissions require separate application instances.
- `init/seed-profiles.sh` runs from the mounted config volume after `seed-files`
  on every start (calling `init/merge-routes.py` for the JSON route merge). It
  sets `gateway.multiplex_profiles: true` and reconciles `profile-<name>` entries
  in the launch profile's `gateway.profile_routes` from `hermes:marmot/npubs`
  (`profile: npub` map, ignored when `hermes:marmot/enabled` is false), keeping
  any operator-authored routes (such as `chat_id` group routes) intact.
- For each name in `hermes:profiles`, if `profiles/<name>/` does not exist yet it
  runs `hermes profile create <name> --no-alias` (which copies the launch profile's
  `model` block, stock `SOUL.md`, and bundled skills), creates `workspace/`, and
  seeds `plugins.enabled`, `stt`, `tts`, `image_gen`, and `terminal.cwd`. Those
  config keys are seeded only at creation so dashboard edits survive restarts.
- `init/seed-soul.py` seeds `SOUL.md` when missing and rewrites the enabled addons'
  fragments into the launch profile and every profile in `hermes:profiles` on each
  start, between `<!-- orangelab:addons:start -->` markers. Edits outside the block
  survive; disabling cluster access or Speaches removes that addon's text. Profiles
  created in the dashboard are not touched. An earlier deploy-owned SOUL that still
  has the `# OrangeLab cluster operator` heading and no markers is replaced once
  with the stock base. The prose lives in `addons/cluster/SOUL-fragment.md` and
  `SOUL-fragment-voice.md`; the core renders the enabled fragments into
  `soul-fragments.md`.
- Each listed profile's `.env` is updated on every start with `OPENAI_API_KEY`
  (named profiles do not fall back to the pod env under multiplex) and, when
  agentgateway is enabled, `API_SERVER_KEY` (for `/p/<name>/v1`), keeping other
  lines intact. Removing a name from `hermes:profiles` does not delete its
  directory.
- Exposing a profile to agentgateway is explicit and optional: declare a matching
  `agentgateway:providers.<name>` entry (the gateway mints a key for every name in
  `hermes:profiles` and ignores names without a provider entry). Provider name and
  model id are both the profile name (`hermes-agent` for the default profile);
  `clientPrefix` groups the catalog only.
- The API port and the webhook listener stay cluster-only; only agentgateway (API)
  and in-cluster senders (webhooks) reach them.

## Web UI

- The pod serves the gateway's Webapp on 9120. The legacy dashboard
  (`HERMES_DASHBOARD=1`, port 9119) is deprecated upstream and not started.
- The `webapp` block (`enabled`, `host: 0.0.0.0`, `port`, `public_url`) has no env
  override, so `core-seed-profiles` re-applies it on every start. `public_url` sets
  the sign-in callback base, `<public_url>/auth/callback`, the same path the Pocket
  ID client already registers.
- Sign-in settings are shared with the old dashboard: the `HERMES_DASHBOARD_OIDC_*`
  and `HERMES_DASHBOARD_BASIC_AUTH_*` env, and `dashboard.trusted_proxies`.
- Don't use `hermes gateway migrate --backends`: it cannot move the image's s6
  dashboard service and only prints these steps.
