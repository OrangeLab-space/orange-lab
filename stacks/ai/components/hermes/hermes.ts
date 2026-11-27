import {
    Application,
    config,
    createPassword,
    requireOutput,
    ServicePort,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { ComfyUIConnection, toWorkflowJson } from '../comfyui/comfyui';
import { ClusterAccess } from './cluster-access';
import { HermesInit } from './hermes-init';
import { Marmot } from './marmot';
import {
    getHermesProfiles,
    getMarmotProfileRoutes,
    MarmotProfileRoute,
} from './profiles';

const dataPath = '/opt/data';
const seedPath = '/opt/hermes-seed';
const imageGenPlugin = 'image_gen/comfyui';
const runtimeUserId = 10000;
/** OpenAI-compatible API for in-cluster clients; kept off the app's public hostname. */
const apiServerPort = 8642;
/** HMAC-signed event listener for scripts and forges; cluster-only like the API port. */
const webhookPort = 8644;
/** The one route seeded into the deployment: Forgejo issue and pull request comments. */
const webhookRoute = 'forgejo';

export interface SpeechSettings {
    /** OpenAI-compatible speech endpoint, including the `/v1` suffix. */
    url: pulumi.Input<string>;
    sttModel: string;
    ttsModel: string;
    ttsVoice: string;
}

export interface HermesArgs {
    /** Virtual key for the `hermes` agentgateway client. */
    agentgatewayApiKey?: pulumi.Input<string>;
    /** In-cluster OpenAI-compatible endpoint of agentgateway. */
    agentgatewayUrl?: pulumi.Input<string>;
    /**
     * Key the OpenAI-compatible API server requires, minted by agentgateway. The
     * server and its port exist only when this is set: every caller is one the
     * gateway authenticated, and a keyless listener is the one shape the agent's
     * own startup audit warns about.
     */
    apiServerKey?: pulumi.Input<string>;
    /**
     * Keys for the profiles served over the same listener as `/p/<profile>/v1`,
     * keyed by profile name. A profile reads its own `.env` only, so it cannot
     * authenticate with the default profile's key.
     */
    apiServerProfileKeys?: Record<string, pulumi.Input<string>>;
    /** Speech-to-text and text-to-speech models, from the `speaches` component. */
    speech?: SpeechSettings;
    /** ComfyUI endpoint and the bundle both it and Open WebUI run. */
    imageGeneration?: ComfyUIConnection;
}

export class Hermes extends pulumi.ComponentResource {
    public readonly app: Application;
    /** In-cluster endpoint of the API server, empty while that server is disabled. */
    public readonly apiUrl: pulumi.Output<string>;
    /** Key the API server requires, absent while that server is disabled. */
    public readonly apiServerKey?: pulumi.Input<string>;
    /** Dashboard password, set when the bundled username/password provider is used. */
    public readonly dashboardPassword?: pulumi.Output<string>;
    /** Session-signing secret; generated once so the env secret cannot drift. */
    private readonly sessionSecret?: pulumi.Output<string>;
    /** Profiles created at start, from `<app>:profiles`. */
    private readonly profiles: string[];
    /** Sender routes from `<app>:marmot/npubs`; empty while Marmot is disabled. */
    private readonly profileRoutes: MarmotProfileRoute[] = [];
    /** Shared HMAC secret for the webhook listener; every route falls back to it. */
    public readonly webhookSecret?: pulumi.Output<string>;

    constructor(
        private readonly name: string,
        private readonly args: HermesArgs = {},
        opts?: pulumi.ResourceOptions,
    ) {
        super('orangelab:ai:Hermes', name, args, opts);

        this.app = new Application(this, name, {
            oidc: { publicClient: true },
        }).addStorage();
        this.apiServerKey = args.apiServerKey;
        this.profiles = getHermesProfiles(name);
        if (this.app.storageOnly) {
            this.apiUrl = pulumi.output('');
            return;
        }

        const githubToken = config.getSecret(name, 'GITHUB_TOKEN');
        const forgejoToken = config.getSecret(name, 'FORGEJO_TOKEN');
        const marmot = this.getMarmot();
        const modelApiKey = this.getAgentgatewayApiKey();
        const init = this.getInit();
        // Ignored when Marmot is disabled so toggling marmot/enabled never breaks config.
        this.profileRoutes = marmot ? getMarmotProfileRoutes(name, this.profiles) : [];
        const clusterAccess = new ClusterAccess(
            name,
            { namespace: this.app.metadata.namespace },
            { parent: this },
        );
        this.sessionSecret = this.app.oidc ? undefined : this.getSessionSecret();
        this.dashboardPassword = this.app.oidc ? undefined : this.getDashboardPassword();
        this.webhookSecret =
            config.getSecret(name, 'webhook/secret') ??
            createPassword(this, `${this.name}-webhook-secret`, { length: 48 });

        this.app.addConfigVolume({
            files: {
                'SOUL.md': readFileSync(config.require(name, 'soulFile'), 'utf8'),
                'config.yaml': this.getConfigYaml(marmot),
                'forgejo.py': readFileSync(join(__dirname, 'init', 'forgejo.py'), 'utf8'),
                // Flat keys: a ConfigMap key cannot carry the `image_gen/comfyui/` path.
                'image_gen_comfyui.py': readFileSync(
                    join(__dirname, 'plugins', 'image_gen', 'comfyui', '__init__.py'),
                    'utf8',
                ),
                'image_gen_comfyui.yaml': readFileSync(
                    join(__dirname, 'plugins', 'image_gen', 'comfyui', 'plugin.yaml'),
                    'utf8',
                ),
                ...(this.args.imageGeneration?.model
                    ? {
                          'image_gen_workflow.json': toWorkflowJson(
                              this.args.imageGeneration.model,
                          ),
                      }
                    : {}),
                kubeconfig: clusterAccess.kubeconfig,
                // Same reason as the API server key: `.env` beats the pod env,
                // so a hand-edited senders or welcomer list there would otherwise
                // override the configured one and read as a broken allowlist.
                ...(marmot ? { 'marmot.env': marmot.seedEnv() } : {}),
                'merge-routes.py': readFileSync(
                    join(__dirname, 'init', 'merge-routes.py'),
                    'utf8',
                ),
                'seed-profiles.sh': readFileSync(
                    join(__dirname, 'init', 'seed-profiles.sh'),
                    'utf8',
                ),
                // Seeded so the exported URL answers on the first deploy; the
                // route carries no secret of its own and falls back to
                // WEBHOOK_SECRET, which keeps the value out of this ConfigMap.
                'webhook_subscriptions.json': this.getWebhookSubscriptions(marmot),
            },
            secretFiles: {
                ...(this.apiServerKey
                    ? {
                          // Hermes enables its OpenAI-compatible listener from a
                          // usable API_SERVER_KEY, and a key in `.env` beats the pod
                          // env, so the seeded value also replaces any stale one a
                          // hand edit left on the volume.
                          'api-server.env': pulumi.interpolate`API_SERVER_KEY=${this.apiServerKey}\n`,
                      }
                    : {}),
                ...(githubToken
                    ? {
                          'github.env': pulumi.interpolate`GITHUB_TOKEN=${githubToken}\n`,
                      }
                    : {}),
                ...(forgejoToken
                    ? {
                          'forgejo.env': pulumi.interpolate`FORGEJO_TOKEN=${forgejoToken}\n`,
                      }
                    : {}),
                // A named profile does not fall back to the pod env, so each one
                // needs the gateway's model key in its own `.env` (see `seed-profiles`).
                ...(modelApiKey
                    ? {
                          'openai.env': pulumi.interpolate`OPENAI_API_KEY=${modelApiKey}\n`,
                      }
                    : {}),
                ...this.getProfileKeyFiles(),
            },
        });
        if (marmot) this.app.addEmptyVolume({ name: marmot.mediaVolume });

        this.createDeployment({ clusterAccess, githubToken, init, marmot });

        // The API port is exported for in-cluster clients only (agentgateway's
        // `hermes` provider); it never joins the dashboard's public hostname.
        this.apiUrl = this.apiServerEnabled
            ? pulumi.interpolate`http://${this.name}.${this.app.metadata.namespace}:${String(apiServerPort)}/v1`
            : pulumi.output('');
        if (this.apiServerEnabled) {
            this.app.network.addClusterEndpoint(`${this.name}-api`, this.apiUrl);
        }
        // The full route URL, not the base: a sender pastes one value into its
        // webhook settings, and this is the one the seeded route answers on.
        this.app.network.addClusterEndpoint(
            `${this.name}-webhook`,
            pulumi.interpolate`http://${this.name}.${this.app.metadata.namespace}:${String(webhookPort)}/webhooks/${webhookRoute}`,
        );
    }

    private get apiServerEnabled(): boolean {
        return this.apiServerKey !== undefined;
    }

    /**
     * The forge account the agent posts as. Two places need the name and cannot
     * read it from a payload: the route filter drops the agent's own comments
     * (anti-loop), and `init/forgejo.py` accepts a thread it opened or a
     * comment that @-mentions it. `agent` is the default, not a requirement.
     */
    private get agentLogin(): string {
        return config.get(this.name, 'forgejo/agentLogin') ?? 'agent';
    }

    /**
     * The application's single connector, owned by the launch profile. Named
     * profiles share it through `gateway.profile_routes` rather than running
     * their own adapter.
     */
    private getMarmot(): Marmot | undefined {
        if (!config.requireBoolean(this.name, 'marmot/enabled')) return undefined;
        return new Marmot({
            appName: this.name,
            dataPath,
            image: config.require(this.name, 'image'),
            runtimeUserId,
        });
    }

    private getInit(): HermesInit {
        return new HermesInit({
            dataPath,
            ghVersion: config.require(this.name, 'ghVersion'),
            image: config.require(this.name, 'image'),
            kubectlVersion: config.require(this.name, 'kubectlVersion'),
            recreateConfig: config.requireBoolean(this.name, 'recreateConfig'),
            runtimeUserId,
            seedPath,
        });
    }

    private createDeployment(args: {
        clusterAccess: ClusterAccess;
        githubToken?: pulumi.Output<string>;
        init: HermesInit;
        marmot?: Marmot;
    }) {
        // `gateway run` keeps the default profile's gateway alive under s6; the
        // dashboard is a supervised service alongside it and manages every profile.
        const ports: ServicePort[] = [
            { name: 'http', port: 9119 },
            // Cluster-only: the Service carries it, no route or load balancer.
            // The listener keeps its default bind (all interfaces) so the
            // Service can reach it.
            { exposure: 'internal', name: 'webhook', port: webhookPort },
        ];
        // The API port only exists when a key was handed in, so a stack without
        // agentgateway keeps a single port as before.
        if (this.apiServerEnabled) {
            ports.push({ exposure: 'internal', name: 'api', port: apiServerPort });
        }
        this.app.addDeployment({
            commandArgs: ['gateway', 'run'],
            env: this.getEnv({
                gitCredentialHelper: args.githubToken !== undefined,
                marmot: args.marmot,
            }),
            envSecret: this.getEnvSecret(),
            healthCheck: { httpGet: { path: '/api/status' } },
            initContainers: [
                args.init.seed(),
                // After the copy step: it seeds the profiles' `.env` and copies
                // the image backend plugin from the launch home this step fills.
                args.init.seedProfiles({
                    profileConfig: this.getProfileConfig(),
                    profiles: this.profiles.join(','),
                    routes: JSON.stringify(this.profileRoutes),
                }),
                // After the copy step: it reads the seeded route file it leaves
                // behind, and merges into the volume copy rather than replacing it.
                args.init.seedRoutes(),
                ...(this.args.imageGeneration
                    ? [
                          args.init.imageGen({
                              url: this.args.imageGeneration.url,
                              plugins: this.getPlugins().join(','),
                          }),
                      ]
                    : []),
                args.init.kubectl(),
                args.init.gh(),
                // One install serves every profile: the binary is shared.
                ...(args.marmot ? [args.marmot.initContainer()] : []),
            ],
            ports,
            resources: {
                requests: { cpu: '100m', memory: '1Gi' },
                // Model loads (faster-whisper, Chromium) spike well past the
                // idle ~750Mi; 3Gi OOM-killed the gateway during an STT load.
                limits: { cpu: '2', memory: '6Gi' },
            },
            serviceAccountName: args.clusterAccess.serviceAccount.metadata.name,
            sidecars: args.marmot ? [args.marmot.sidecar()] : undefined,
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
                // The connector decrypts inbound media under its TMPDIR, so the
                // gateway must see the same emptyDir to pick the files up.
                ...(args.marmot
                    ? [
                          {
                              name: args.marmot.mediaVolume,
                              mountPath: args.marmot.mediaPath,
                          },
                      ]
                    : []),
            ],
            volumeOwnerUserId: runtimeUserId,
        });
    }

    private getEnv(args: {
        /** Only the helper name is set here; the token itself lives in .env. */
        gitCredentialHelper: boolean;
        marmot?: Marmot;
    }): Record<string, pulumi.Input<string> | undefined> {
        return {
            ...(this.apiServerEnabled
                ? {
                      // The listener switches on from a usable API_SERVER_KEY in
                      // `.env`; API_SERVER_ENABLED is documentation-only upstream.
                      API_SERVER_HOST: '0.0.0.0',
                      // No API_SERVER_MODEL_NAME: the advertised id is derived per
                      // route — the profile name, `hermes-agent` for the default
                      // profile — so list that under `agentgateway:providers.hermes`.
                      // models, and each /p/<profile>/ prefix advertises its own.
                      API_SERVER_PORT: String(apiServerPort),
                  }
                : {}),
            ...(args.gitCredentialHelper
                ? {
                      GIT_CONFIG_COUNT: '1',
                      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
                      GIT_CONFIG_VALUE_0: '!gh auth git-credential',
                  }
                : {}),
            // A route script runs in this process's env, so the forge account
            // `init/forgejo.py` matches against rides on the deployment.
            FORGEJO_AGENT_LOGIN: this.agentLogin,
            HERMES_DASHBOARD: '1',
            HERMES_DASHBOARD_BASIC_AUTH_USERNAME: this.app.oidc ? undefined : 'admin',
            HERMES_DASHBOARD_OIDC_CLIENT_ID: this.app.oidc?.clientId,
            HERMES_DASHBOARD_OIDC_ISSUER: this.app.oidc
                ? this.getOidcIssuer()
                : undefined,
            HERMES_DASHBOARD_PUBLIC_URL: this.app.network.getHttpEndpointInfo().url,
            KUBECONFIG: `${seedPath}/kubeconfig`,
            // The listener reads these two from the process env; the secret beside
            // them comes from getEnvSecret so it never lands in a ConfigMap.
            WEBHOOK_ENABLED: 'true',
            WEBHOOK_PORT: String(webhookPort),
            // The allowlists are read from the process env and seed beside the
            // key, so every chat is gated before a route picks the profile;
            // routing selects who answers, it does not widen intake.
            ...(args.marmot ? args.marmot.gatewayEnv() : {}),
        };
    }

    private getEnvSecret(): Record<string, pulumi.Input<string> | undefined> {
        return {
            HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: this.app.oidc
                ? undefined
                : this.dashboardPassword,
            HERMES_DASHBOARD_BASIC_AUTH_SECRET: this.sessionSecret,
            OPENAI_API_KEY: this.getAgentgatewayApiKey(),
            // One secret for the listener and for every route that does not set
            // its own: the sender signs with this value, so it must not rotate
            // per route.
            WEBHOOK_SECRET: this.webhookSecret,
        };
    }

    /**
     * Seeds the route the exported `hermes-webhook` endpoint answers on.
     *
     * Forgejo sends GitHub-compatible headers (`X-GitHub-Event`,
     * `X-Hub-Signature-256: sha256=…`), which is exactly what Hermes validates,
     * so no adapter sits between the hook and the route.
     *
     * The route names no secret on purpose: Hermes falls back to the global
     * `WEBHOOK_SECRET`, so the value never reaches this ConfigMap and the hook
     * only ever needs one value on both ends.
     *
     * Seeded by merge (see `seed-routes`), not copied: this object is the deploy's
     * definition of the route and lands on an existing install at the next start,
     * while routes added through the dashboard stay exactly as they are.
     */
    private getWebhookSubscriptions(marmot?: Marmot): string {
        const homeChannel = config.get(this.name, 'marmot/homeChannel');
        const deliverToChat = marmot !== undefined && homeChannel !== undefined;
        return JSON.stringify(
            {
                [webhookRoute]: {
                    description:
                        'Comment or review on a pull request or issue in a Forgejo repository that posts here',
                    events: [
                        'issue_comment',
                        'pull_request_comment',
                        'pull_request_review_comment',
                        'pull_request_review_approved',
                        'pull_request_review_rejected',
                    ],
                    profile: 'default',
                    // The reply the agent posts fires the same event; without this
                    // the route wakes itself with every answer it writes.
                    filters: [
                        { field: 'payload.sender.login', not_equals: this.agentLogin },
                    ],
                    script: 'forgejo.py',
                    // A webhook session runs the platform's `hermes-webhook`
                    // toolset — web search and vision, no shell — which cannot
                    // reach the internal git host or push a branch. This route
                    // does the repo workflow, so it gets the tools for it and
                    // nothing that outlives the turn: no cron, skills, memory,
                    // delegation or browser behind an untrusted payload.
                    toolsets: ['terminal', 'file', 'web'],
                    prompt: buildWebhookPrompt(),
                    deliver: deliverToChat ? 'marmot' : 'log',
                    ...(deliverToChat ? { deliver_extra: { chat_id: homeChannel } } : {}),
                },
            },
            null,
            2,
        );
    }

    /**
     * One seeded file per profile: the key serving it over `/p/<profile>/v1`.
     * A profile reads only its own `.env`, and the dashboard owns the rest of
     * that profile's settings, including any messaging channels it configures.
     */
    private getProfileKeyFiles(): Record<string, pulumi.Input<string>> {
        return Object.fromEntries(
            Object.entries(this.args.apiServerProfileKeys ?? {}).map(([profile, key]) => [
                `api-server-${profile}.env`,
                pulumi.interpolate`API_SERVER_KEY=${key}\n`,
            ]),
        );
    }

    private getDashboardPassword(): pulumi.Output<string> {
        return (
            config.getSecret(this.name, 'dashboard/password') ??
            createPassword(this, `${this.name}-dashboard-password`, { length: 24 })
        );
    }

    private getSessionSecret(): pulumi.Output<string> {
        return createPassword(this, `${this.name}-dashboard-session-secret`, {
            length: 48,
        });
    }

    private getOidcIssuer(): pulumi.Input<string> {
        return requireOutput(
            this.app.oidc?.providerBaseUrl,
            `${this.name}:auth pocket needs orangelab:coreStackRef pointing at a core stack with Pocket ID enabled.`,
        );
    }

    private getAgentgatewayApiKey(): pulumi.Input<string> | undefined {
        if (!config.get(this.name, 'model')) return undefined;
        return requireOutput(
            this.args.agentgatewayApiKey,
            `${this.name}:model needs agentgateway:enabled and 'hermes' in agentgateway:clients.`,
        );
    }

    private getAgentgatewayUrl(): pulumi.Input<string> {
        return requireOutput(
            this.args.agentgatewayUrl,
            `${this.name}:model needs agentgateway:enabled and 'hermes' in agentgateway:clients.`,
        );
    }

    /** `hermes:plugins` plus the image backend while a ComfyUI endpoint is wired. */
    private getPlugins(): string[] {
        const plugins = config.requireCommaSeparated(this.name, 'plugins');
        if (!this.args.imageGeneration || plugins.includes(imageGenPlugin))
            return plugins;
        return [...plugins, imageGenPlugin];
    }

    /**
     * Seeded once, then owned by the dashboard. `recreateConfig` restores the
     * model and trusted-proxy settings, discarding dashboard edits.
     */
    private getConfigYaml(marmot?: Marmot): pulumi.Input<string> {
        const settings: Record<string, unknown> = {
            dashboard: {
                trusted_proxies: config.requireCommaSeparated(
                    this.name,
                    'trustedProxies',
                ),
            },
            gateway: { multiplex_profiles: true },
            terminal: { backend: 'local', cwd: `${dataPath}/workspace` },
        };
        // The listener starts from WEBHOOK_ENABLED in the pod env, but the CLI and
        // the dashboard gate on this key: without it `hermes webhook` answers
        // "Webhook platform is not enabled" beside a listener that is already up.
        settings.platforms = {
            webhook: { enabled: true, port: webhookPort },
            ...(marmot ? { marmot: marmot.configBlock() } : {}),
        };
        // Hermes loads a plugin only when it is named here; an installed but
        // unlisted adapter answers every route with "Plugin not found".
        settings.plugins = {
            enabled: this.getPlugins(),
        };

        const fragments = this.getConfigFragments();
        if (fragments.length === 0) return stringify(settings);
        return pulumi
            .all(fragments)
            .apply(parts => stringify(Object.assign({}, settings, ...parts)));
    }

    /** Settings that depend on another component's endpoint, merged into config.yaml. */
    private getConfigFragments(): pulumi.Input<Record<string, unknown>>[] {
        const fragments: pulumi.Input<Record<string, unknown>>[] = [];
        const model = config.get(this.name, 'model');
        if (model) {
            fragments.push(
                pulumi.output(this.getAgentgatewayUrl()).apply(baseUrl => ({
                    model: {
                        api_mode: 'chat_completions',
                        base_url: baseUrl,
                        default: model,
                        key_env: 'OPENAI_API_KEY',
                        provider: 'custom',
                    },
                })),
            );
        }
        const speech = this.args.speech;
        if (speech) {
            // Without these blocks inbound voice notes arrive untranscribed and
            // replies are text-only; the gateway never learns the models exist.
            fragments.push(
                pulumi
                    .output(speech.url)
                    .apply(baseUrl => speechBlocks(speech, baseUrl)),
            );
        }
        return fragments;
    }

    /**
     * Config a named profile shares with the launch profile: the plugins it must
     * load and the endpoints it answers with. Seeded when the profile is created,
     * so a later dashboard edit (voice, model) is not overwritten on every start.
     */
    private getProfileConfig(): pulumi.Input<string> {
        const settings: pulumi.Input<Record<string, unknown>>[] = [
            { plugins: { enabled: this.getPlugins() } },
        ];
        const speech = this.args.speech;
        if (speech) {
            settings.push(
                pulumi
                    .output(speech.url)
                    .apply(baseUrl => speechBlocks(speech, baseUrl)),
            );
        }
        const imageGeneration = this.args.imageGeneration;
        if (imageGeneration) {
            settings.push(
                pulumi.output(imageGeneration.url).apply(url => ({
                    image_gen: { comfyui: { base_url: url }, provider: 'comfyui' },
                })),
            );
        }
        return pulumi.all(settings).apply(parts =>
            Object.entries(Object.assign({}, ...parts) as Record<string, unknown>)
                .map(([key, value]) => `${key}\t${JSON.stringify(value)}`)
                .join('\n'),
        );
    }
}

/** The `stt`/`tts` blocks a profile needs for voice notes and spoken replies. */
function speechBlocks(
    speech: SpeechSettings,
    baseUrl: string,
): Record<string, unknown> {
    return {
        stt: {
            openai: { base_url: baseUrl, model: speech.sttModel },
            provider: 'openai',
        },
        tts: {
            openai: {
                base_url: baseUrl,
                model: speech.ttsModel,
                voice: speech.ttsVoice,
            },
            provider: 'openai',
        },
    };
}

/**
 * Prompt for the `forgejo` route. Fields come from `init/forgejo.py`,
 * which flattens every comment event into one shape; braces are Hermes template
 * references, so the text carries no literal ones.
 */
function buildWebhookPrompt(): string {
    return [
        'A {kind} landed on {repo}#{number} — {title}',
        '',
        'From: {author}',
        'Thread: {url}',
        '',
        '{body}',
        '',
        'You are the cluster operator agent. Read before you answer:',
        '- Pull the description, the thread and any diff over the API of the',
        '  instance in Thread (token in $FORGEJO_TOKEN).',
        '- If the comment asks for a change, make it on the pull request branch and',
        '  push; on a plain issue, open a branch and a pull request, link it in the',
        '  reply, and say what you changed and what you verified.',
        '- Reply in the thread: POST /api/v1/repos/{repo}/issues/{number}/comments',
        '  with a JSON body of "body". Never push to a branch the comment did not',
        '  ask about, and never merge.',
        '- End with one or two lines on what you did; that text is what reaches the chat.',
    ].join('\n');
}
