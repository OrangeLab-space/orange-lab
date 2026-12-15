# Hermes Agent

|                   |                                                                     |
| ----------------- | ------------------------------------------------------------------- |
| Homepage          | https://hermes-agent.nousresearch.com/                              |
| Source code       | https://github.com/NousResearch/hermes-agent                        |
| Releases          | https://github.com/NousResearch/hermes-agent/releases               |
| Documentation     | https://hermes-agent.nousresearch.com/docs/                         |
| Configuration     | https://hermes-agent.nousresearch.com/docs/user-guide/configuration |
| Docker            | https://hermes-agent.nousresearch.com/docs/user-guide/docker        |
| Docker Image      | https://hub.docker.com/r/nousresearch/hermes-agent                  |
| Dockerfile        | https://github.com/NousResearch/hermes-agent/blob/main/Dockerfile   |
| Operational notes | [spec/hermes.md](../../spec/hermes.md)                              |
| Endpoints         | `https://hermes.<domain>/`                                          |

Self-improving agent with a web app, chat, sessions, memory and cron. The
default profile monitors your cluster and chats over White Noise, and uses
[agentgateway](./agentgateway.md) for models when one is configured.

- **`kubectl`**: read-only cluster access, Secrets excluded.
- **`gh`**: GitHub, after you set a token.

## Installation

```sh
cd stacks/ai
pulumi config set hermes:enabled true

# (Required) shared HMAC secret webhook senders sign with
SECRET=$(openssl rand -base64 32)
pulumi config set hermes:webhook/secret "$SECRET" --secret

# (Recommended) Run on a model agentgateway serves
pulumi config set agentgateway:clients open-webui,hermes
pulumi config set hermes:model model/default

# (Recommended) Pocket ID login instead of the generated admin password
./components/hermes/pocket-hermes.sh
# apply the two commands it prints:
pulumi config set hermes:auth pocket
pulumi config set hermes:auth/clientId <client-id>

# (Optional) GitHub CLI and git credentials for github.com
pulumi config set --secret hermes:github/GITHUB_TOKEN <token>
pulumi config set hermes:github/enabled true

pulumi up
```

## Post-Installation

1. Open `https://hermes.<domain>/` and sign in.
2. Adjust profiles on the **Profiles** page, or add more there. Profiles named in
   `hermes:profiles` are created automatically and remain editable in the dashboard;
   each has its own model, keys, skills, memory and sessions, and they all run in
   the one gateway.
3. White Noise is the main chat channel (below): the default profile owns the
   shared account and routes each chat to a named profile. Other platforms are
   added per profile from **Channels**.

## Configuration

### Model

`hermes:model` selects the model served by agentgateway. When set, the deploy
re-applies the whole model block to the launch profile and every profile in
`hermes:profiles` on each start; dashboard edits to that block are overwritten.
Without it, the model block stays dashboard-owned.

`hermes:modelReasoningEffort` (default `medium`) is re-applied as
`agent.reasoning_effort` to the launch profile and every profile on each start.
A local OpenAI-compatible route receives it as the top-level `reasoning_effort`.
Use a level the route's chat template accepts; an unsupported level is rejected
with a 400 and Hermes drops the field for the session.

Hermes reads the model's context window from agentgateway's `/v1/models`. For a
local or KubeAI model, put it in the catalog entry as `limits.context`; weighted
and conditional virtual models report their target's limits. Failover virtual
models do so from agentgateway v1.8.1; before that, Hermes falls back to 256k.

Context compression uses the main model. The deploy re-applies the `stt` block on
every start, so a Speaches STT model change reaches existing installs.

### Files

```sh
# config.yaml is seeded on first start, then owned by the dashboard/agent
# Override the base SOUL.md before the first deploy
pulumi config set hermes:soulFile <path>

# Re-copy the seeded config.yaml, discarding dashboard edits
pulumi config set hermes:recreateConfig true
```

The base `SOUL.md` is seeded on first start. Enabled addons append their
instructions inside a marked block on every start: cluster access adds the
read-only operator rules, and Speaches adds the voice-note rule. Edits outside
that block are preserved, and disabling an addon removes its own text on the next
deploy.

### Access

```sh
# Groups in hermes:auth/allowedGroups must already exist in Pocket ID
# hermes:trustedProxies overrides the proxy CIDRs on a non-k3s cluster

# Without Pocket ID, retrieve the generated admin password
pulumi stack output --show-secrets --json | jq -r '.apps.hermes.dashboardPassword'
```

Without `hermes:model`, pick a provider and model on the dashboard's **Models**
page; the deploy leaves that block alone.

### GitHub

```sh
# Fine-grained token, limited to the repositories the agent needs
pulumi config set --secret hermes:github/GITHUB_TOKEN <token>
pulumi config set hermes:github/enabled true
```

The addon is off by default; `github/enabled` installs `gh` and the login step,
and the token is required when it is on.

- **Repository access** → **Only select repositories**
- **Permissions → Repository permissions**:

    - **Metadata**: Read (always required)
    - **Contents**: Read
    - **Issues**: Read and write — only if it should triage or comment
    - **Pull requests**: Read and write — only if it should open or review PRs

The deploy logs `gh` in from this token on every start and keeps its config on
the volume (`GH_CONFIG_DIR`), so `gh auth status` works in the agent's shell and
`git` pushes use the same login. Hermes strips `GITHUB_TOKEN` from tool shells by
design, so no skill or env passthrough is involved.

### Cluster watchdog

The cluster addon seeds a read-only `cluster-watch.py` and a Hermes cron job. It
reports nodes that are not Ready, pods that are not running or keep restarting,
PVCs that are stuck, failed Jobs, Longhorn volumes that are degraded, Longhorn
backups that failed or are stale, and certificate health. `cluster/enabled`
defaults to true; set it false to remove cluster access and pause the job. The
schedule is `cluster/cronSchedule` (`7 * * * *` by default). Reports go to the
Marmot home channel when that connector is enabled, otherwise to the local log;
silence is the normal outcome.

### Forgejo

```sh
# Token for the forge the agent pushes to
pulumi config set --secret hermes:forgejo/FORGEJO_TOKEN <token>
pulumi config set hermes:forgejo/enabled true
```

The addon is off by default; `forgejo/enabled` seeds the webhook route and
script, and the token is required when it is on.

Mint it under **Settings → Applications → Generate new token** with the
`write:repository` scope, from an account made for the agent rather than your own.

```sh
# Web origin of the forge; the seeded route names it and exports $FORGEJO_URL
pulumi config set hermes:forgejo/url https://git.example.com
```

### OpenAI-compatible API

Other in-cluster apps can reach the agent over an OpenAI-compatible API. The port
stays cluster-only and the gateway supplies the key.

```sh
pulumi config set --path 'agentgateway:providers.hermes.baseUrl' 'http://hermes.hermes:8642/v1'
pulumi config set --path 'agentgateway:providers.hermes.models[0]' 'hermes-agent'
pulumi up

# The agent's own URL and key, for a client that skips the gateway
pulumi stack output --show-secrets --json | jq -r '.apps.hermes.apiUrl,.apps.hermes.apiServerKey'
```

Clients then reach `hermes/hermes-agent` on `https://ai.<domain>/v1` with any
virtual key. The model id is the profile name (`hermes-agent` for the default),
and a mismatched bare id silently runs the gateway's default model instead.

Each request runs a full agent turn, so a key that can reach the agent is access
to the agent, not a chat model.

#### Profiles

`hermes:profiles` creates named profiles at pod start (no manual dashboard creation
required). Each new profile copies the launch profile's model, plugins, speech and
image-generation settings, keeps Hermes' default `SOUL.md`, and receives the same
addon fragments as the default profile. Profiles created in the dashboard keep the
stock persona and are not touched. They stay editable in the dashboard afterwards.

```sh
pulumi config set --path 'hermes:profiles[0]' alice
pulumi config set --path 'hermes:profiles[1]' bob
pulumi up
```

To also expose a profile to Open WebUI and other [agentgateway](./agentgateway.md)
clients, the profile must be listed in `hermes:profiles` and declared under
`agentgateway:providers` with the same name (the gateway mints and seeds the
profile's API key automatically; no `<profile>/apiKey` secret needed):

```yaml
agentgateway:providers:
    alice:
        baseUrl: http://hermes.hermes:8642/p/alice/v1
        clientPrefix: hermes
        models:
            - alice
    bob:
        baseUrl: http://hermes.hermes:8642/p/bob/v1
        clientPrefix: hermes
        models:
            - bob
```

Or via the CLI:

```sh
pulumi config set --path 'agentgateway:providers.alice.baseUrl' 'http://hermes.hermes:8642/p/alice/v1'
pulumi config set --path 'agentgateway:providers.alice.clientPrefix' 'hermes'
pulumi config set --path 'agentgateway:providers.alice.models[0]' 'alice'
pulumi up
```

- The model id is the profile name; `clientPrefix: hermes` groups the catalog as
  `hermes/alice` and `hermes/bob`.
- Exposing a profile in `agentgateway:providers` is optional: profiles without an
  entry still work from the dashboard and White Noise.
- Removing a name from `hermes:profiles` leaves the profile directory on disk. You
  can also create unmanaged profiles directly in the dashboard.

### Speech

Voice works through [speaches](./speaches.md) when it is enabled, with nothing to
configure here. Without it, voice notes arrive untranscribed and replies are
text-only.

```sh
pulumi config set speaches:enabled true
```

## Webhooks

An event can start an agent turn without a chat. The seeded route `forgejo`
wakes the agent for a comment or a review on a pull request or a plain issue; on
an issue it answers in the thread and proposes code as a new pull request.

It wakes on a thread the agent opened, or on a comment that mentions `@agent`.
Anything else the hook delivers is dropped before a turn starts: each repository
carries its own hook, so a mention is what carries a request across.

`agent` is only the default: the forge account the agent posts as is
`hermes:forgejo/agentLogin`, and the anti-loop filter and the mention both follow
it.

```sh
# Only when the agent posts as a login other than `agent`
pulumi config set hermes:forgejo/agentLogin <forgejo-login>
```

The route belongs to the deploy and is merged into the profile on every start,
so a change here reaches an existing install on `pulumi up`. Routes you add
through the dashboard are left alone.

The route name is part of the payload URL. A hook added under an older route
name has to be repointed; the deploy only seeds and merges the route it declares.

```sh
# The full payload URL; also exported as the cluster endpoint `hermes-webhook`
pulumi stack output --json | jq -r '.endpoints.cluster["hermes-webhook"]'

# The shared HMAC secret the sender signs with
pulumi config get hermes:webhook/secret
```

The secret is `hermes:webhook/secret`, set at installation. Keep both ends on that
value.

Add the hook on the repository under **Settings → Webhooks → Add webhook**:

- payload URL: the exported value above
- content type: `application/json`
- secret: the exported secret above
- events: _Issue Comment_, _Pull Request Comment_, _Pull Request Review_

Each repository needs its own hook; the route serves all of them.

- The port is cluster-only, so the sender must reach the cluster network. The
  `forgejo` component here does; a public forge such as `github.com` does not
  without a route to the service.
- The agent's own comments never wake it, so its replies cannot start a loop, and
  on a thread it did not open a comment has to mention the agent (default
  `@agent`, see `hermes:forgejo/agentLogin`) to wake it.

## White Noise connector

```sh
# Adds the application's one connector
pulumi config set hermes:marmot/enabled true
# Who may message it, as a YAML list; the same accounts may invite it
pulumi config set --path 'hermes:marmot/allowedUsers[0]' <npub>
pulumi config set --path 'hermes:marmot/allowedUsers[1]' <npub>
# Public Nostr profile published for the account; the defaults live in Pulumi.yaml
# pulumi config set hermes:marmot/profileName '<name>'
# pulumi config set hermes:marmot/profilePicture '<url>'
pulumi up
```

One account serves the whole application and is owned by the `default` profile.
The connector generates its keypair in the volume on first start; a fresh volume
gets a new npub, and group memberships are MLS state on the volume, so both need
a re-invite. Invite it to every group that should reach the agent; the script
prints its npub:

```sh
./scripts/wn-agent-npub.sh
```

- `allowedUsers`: who may message it; the same accounts may invite it into
  groups. Required; there is no allow-all mode.
- The list gates every chat before routing; a route cannot widen it.

A named profile does not get its own npub or connector. Route a sender's messages
to a profile listed in `hermes:profiles` via `hermes:marmot/npubs` (a map of
profile to npub or 64-char hex; ignored while `hermes:marmot/enabled` is false):

```yaml
hermes:marmot/npubs:
    alice: npub1...
    bob: npub1...
```

Or via the CLI:

```sh
pulumi config set --path 'hermes:marmot/npubs.alice' 'npub1...'
pulumi up
```

For a group chat that has no single sender npub, add a `chat_id` route directly in
the default profile's `config.yaml`:

```yaml
gateway:
    multiplex_profiles: true
    profile_routes:
        - name: alice-group
          platform: marmot
          chat_id: '<marmot-group-id-hex>'
          profile: alice
```

Routes declared through `hermes:marmot/npubs` are named `profile-<name>` and updated
on every start; any other entry in `gateway.profile_routes` is left untouched.
Messages that match no route use `default`, and replies come from the shared
account.

After the first invite, save the group as the home channel, where cron and agent
messages deliver:

```sh
./scripts/wn-agent-groups.sh
pulumi config set hermes:marmot/homeChannel <group-id>
pulumi up
```

`homeChannel` belongs to the launch profile. A named profile's outbound sends,
cron jobs and webhook delivery must target a chat routed to that profile. A
recreated group gets a new id; update `hermes:marmot/homeChannel` and every route
that names it.

Enabling the connector on an existing install needs `hermes:recreateConfig true`,
which re-copies the seeded `config.yaml`.

## Buzz connector

Buzz is one more messaging platform: the gateway joins a relay as its own account
and keeps this agent's memory, tools and cron. Configure the key, then admit it.

```sh
pulumi config set hermes:buzz/relayUrl https://buzz.example.com
pulumi config set --secret hermes:buzz/privateKey <nsec>
# Who may talk to it, as a YAML list; required
pulumi config set --path 'hermes:buzz/allowedUsers[0]' <npub>
pulumi config set hermes:buzz/enabled true
pulumi up
```

The relay UI cannot add a headless key, and the adapter needs membership before it
starts. The relay pod carries `buzz-admin`; the hermes pod already has the key in
its environment:

```sh
kubectl exec -n buzz deploy/buzz -c buzz -- \
  buzz-admin add-member --pubkey <npub|64-char-hex>
kubectl exec -n hermes deploy/hermes -c hermes -- \
  /opt/data/.local/bin/buzz channels join --channel <channel-uuid>
```

The account's kind-0 profile is published by the deploy: `buzz/profileName`,
`buzz/profilePicture` and `buzz/profileAbout` (defaults in `Pulumi.yaml`) are
written when the relay has none or when they differ from what the deploy wrote
last, so an edit made in Buzz survives a restart.

`add-member` bypasses the invite flow's `auto_join`, so join each channel it
should watch; `buzz channels list` prints the UUIDs. Membership, profile and
channels live in the relay's database: recreating its volume resets all three,
and the adapter logs `restricted: not a relay member` until the key is re-admitted.
See [buzz.md](../../../nostr/components/buzz/buzz.md#members-and-invites).

### Models per channel

The deploy owns the model each channel runs, so a chat-heavy channel can stay on
the local model while development uses a hosted one:

```sh
pulumi config set \
  --path 'hermes:buzz/channelModels.<channel-uuid>.name' development
pulumi config set \
  --path 'hermes:buzz/channelModels.<channel-uuid>.model' model/coding
pulumi up
```

The key is the channel UUID and `name` is only a label. Each start merges the
entries into `platforms.buzz.channel_overrides`, so a removed entry removes its
override and other channels keep what they had. A model-only entry keeps the
global provider and endpoint: `hermes:model` remains the default, and the value
is any id `agentgateway` serves, virtual names included.

- The agent watches every channel it belongs to and answers only when mentioned;
  DMs always dispatch.
- `allowedUsers` gates senders and inbound files; required, with no allow-all
  mode.
- Slow channels down to final answers on the dashboard:
  `display.platforms.buzz.interim_assistant_messages: false` and
  `tool_progress: off`.
- `hermes:buzz/cli/image` is the sprig image carrying the `buzz` CLI the adapter
  shells out to; pin it by digest.
- Cron and `hermes send` need a target: run `/sethome` in the channel that should
  receive them. Until then those deliveries have nowhere to go. The choice lives
  on the profile volume and only affects delivery, not replies.
- Only the launch profile joins Buzz. Named profiles stay disconnected.

## Image generation

`image_generate` runs on the cluster's own [ComfyUI](./comfyui.md): no API key,
and prompts and images never leave the cluster — every backend Hermes bundles
is a hosted service that needs an account and a key.

```sh
pulumi config set comfyui:enabled true
pulumi up
```

An existing install picks the backend up on its next `pulumi up`, no
`recreateConfig`. Without ComfyUI the tool reports itself unavailable. Open
WebUI runs the same model file, so `comfyui:modelFile` is the one switch; a new
model is downloaded and loaded on the next generation. A server whose model was
imported by hand rather than from `comfyui:modelFile` needs
`image_gen.comfyui.workflow_file` pointing at its API workflow.

## Plugins

Enable plugins from the dashboard or with `hermes plugins enable <name>`; the
`plugins.enabled` list in `config.yaml` is the only switch. An addon that ships
a plugin (`marmot`, `image_gen/comfyui`) adds itself on deploy.

## Uninstall

- Setting `hermes:enabled false` and running `pulumi up` removes the deployment.
- Delete the repository webhook you added for `forgejo`.
- Remove the `agentgateway:providers.*` entries that point at the agent.
