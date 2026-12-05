# Hermes Agent — operating notes

Agent-facing detail for [`components/hermes/hermes.md`](../components/hermes/hermes.md).

## White Noise connector

- Two artefacts from one [upstream release](https://github.com/marmot-protocol/mdk/releases):
  the `wn-agent` binary (transport, run as a sidecar) and `hermes-marmot-plugin`
  (the gateway adapter). `init/install-wn-agent.sh` installs and checksum-verifies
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
  `marmot/profile/name` and `marmot/profile/picture` as the account's kind-0
  profile when the account has none, or when the config differs from the values
  recorded in `dev/profile-seed.json`. A change made elsewhere is kept across
  restarts; changing the config publishes again.
- `wn-agent bootstrap` creates the identity when missing and publishes the key
  package. Creating with `--no-publish-key-package` leaves invites failing with
  `there is no usable inbox relay for npub`; `scripts/wn-agent-npub.sh` bootstraps
  the connector home and prints its npub.
- `allowedUsers` and `welcomerAllowlist` are read from the gateway process
  environment and seeded into the launch profile's `.env`, so a hand edit there
  cannot override the configured list. Both gate intake before routing: a
  `profile_routes` entry selects the profile that answers, it does not authorize a
  sender.
- Match fields on one route combine with AND, and the most specific matching route
  wins (`user_id` 16, `thread_id` 8, `chat_id` 4, `guild_id` 2); an unmatched
  message stays with `default`. `marmot/homeChannel` belongs to the launch profile
  only, so outbound sends from a named shared-bot profile must name a chat routed
  to that profile.

## Webhook routes

- `forgejo` is seeded like `config.yaml`: written when the volume has none, and
  restored by `hermes:recreateConfig true`.
- `init/forgejo.py` drops everything that is not a comment or a review, on a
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
- Recreating the route by hand: `hermes webhook subscribe forgejo --secret <value>`.
  Without `--secret` it mints a per-route secret that the existing hook does not
  sign with. Test a route without a sender with `hermes webhook test forgejo`.

## Model and context

- `hermes:model` makes the deploy own the model block: `seed-profiles` replaces
  it on every start for the launch profile and every name in `hermes:profiles`,
  so dashboard edits to that block do not survive a restart. Without it, the
  block stays dashboard-owned.
- Hermes reads the context window from agentgateway's `/v1/models`; a catalog
  entry's `limits.context` is the source. Weighted and conditional virtual models
  report the target's limits; failover models do so from agentgateway v1.8.1.
  Do not pin `model.context_length` in the deploy.
- `seed-profiles` re-applies the `stt` block on every start, so a Speaches STT
  model change reaches existing installs instead of staying seeded once. It also
  removes `auxiliary.compression`, so compression uses the main model.

## API and profiles

- A profile is an independent agent home (config, `.env`, `SOUL.md`, memory,
  sessions, skills, cron) inside the single multiplexed gateway — not a security
  or tenant isolation boundary. Tenants needing separate data, credentials, or
  cluster/repo permissions require separate application instances.
- `init/seed-profiles.sh` runs from the mounted config volume after `seed-profile`
  on every start (calling `init/merge-routes.py` for the JSON route merge). It
  sets `gateway.multiplex_profiles: true` and reconciles `profile-<name>` entries
  in the launch profile's `gateway.profile_routes` from `hermes:marmot/npubs`
  (`profile=<npub>` list, ignored when `hermes:marmot/enabled` is false), keeping
  any operator-authored routes (such as `chat_id` group routes) intact.
- For each name in `hermes:profiles`, if `profiles/<name>/` does not exist yet it
  runs `hermes profile create <name> --no-alias` (which copies the launch profile's
  `model` block, stock `SOUL.md`, and bundled skills), copies the ComfyUI plugin
  when enabled, creates `workspace/`, and seeds `plugins.enabled`, `stt`, `tts`,
  `image_gen`, and `terminal.cwd`. Those config keys are seeded only at creation
  so dashboard edits survive restarts.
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
