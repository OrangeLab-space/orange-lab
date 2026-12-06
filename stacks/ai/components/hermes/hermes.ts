import {
    Application,
    config,
    createPassword,
    requireOutput,
    ServicePort,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { ComfyUIConnection } from '../comfyui/comfyui';
import { Buzz } from './buzz';
import { ClusterAccess } from './cluster-access';
import { HermesConfig, SpeechSettings } from './config';
import { HermesInit } from './hermes-init';
import { Marmot } from './marmot';
import {
    getHermesProfiles,
    getMarmotProfileRoutes,
    MarmotProfileRoute,
} from './profiles';
import { HermesWebhook } from './webhook';

export type { SpeechSettings } from './config';

const dataPath = '/opt/data';
const seedPath = '/opt/hermes-seed';
const runtimeUserId = 10000;
/** OpenAI-compatible API for in-cluster clients; kept off the app's public hostname. */
const apiServerPort = 8642;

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
    /** Shared HMAC secret for the webhook listener; every route falls back to it. */
    public readonly webhookSecret?: pulumi.Output<string>;

    private readonly profiles: string[];
    private readonly profileRoutes: MarmotProfileRoute[] = [];
    private readonly sessionSecret?: pulumi.Output<string>;
    private readonly githubToken?: pulumi.Output<string>;
    private readonly marmot?: Marmot;
    private readonly buzz?: Buzz;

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

        this.githubToken = config.getSecret(name, 'GITHUB_TOKEN');
        this.marmot = this.getMarmot();
        this.buzz = this.getBuzz();
        const webhook = new HermesWebhook(name, this);
        const hermesConfig = new HermesConfig(name, {
            agentgatewayUrl: args.agentgatewayUrl,
            dataPath,
            imageGeneration: args.imageGeneration,
            speech: args.speech,
        });
        const clusterAccess = new ClusterAccess(
            name,
            { namespace: this.app.metadata.namespace },
            { parent: this },
        );
        // Ignored when Marmot is disabled so toggling marmot/enabled never breaks config.
        this.profileRoutes = this.marmot
            ? getMarmotProfileRoutes(name, this.profiles)
            : [];
        this.webhookSecret = webhook.secret;
        if (!this.app.oidc) {
            this.sessionSecret = createPassword(
                this,
                `${name}-dashboard-session-secret`,
                {
                    length: 48,
                },
            );
            this.dashboardPassword =
                config.getSecret(name, 'dashboard/password') ??
                createPassword(this, `${name}-dashboard-password`, { length: 24 });
        }

        this.addConfigVolume(hermesConfig, webhook, clusterAccess);
        if (this.marmot) this.app.addEmptyVolume({ name: this.marmot.mediaVolume });
        this.createDeployment(hermesConfig, webhook, clusterAccess);

        this.apiUrl = this.apiServerEnabled
            ? pulumi.interpolate`http://${name}.${this.app.metadata.namespace}:${String(apiServerPort)}/v1`
            : pulumi.output('');
        if (this.apiServerEnabled) {
            this.app.network.addClusterEndpoint(`${name}-api`, this.apiUrl);
        }
        this.app.network.addClusterEndpoint(
            `${name}-webhook`,
            webhook.endpointUrl(this.app.metadata.namespace),
        );
    }

    private get apiServerEnabled(): boolean {
        return this.apiServerKey !== undefined;
    }

    private getMarmot(): Marmot | undefined {
        if (!config.requireBoolean(this.name, 'marmot/enabled')) return undefined;
        return new Marmot({
            appName: this.name,
            dataPath,
            image: config.require(this.name, 'image'),
            runtimeUserId,
        });
    }

    private getBuzz(): Buzz | undefined {
        if (!config.requireBoolean(this.name, 'buzz/enabled')) return undefined;
        return new Buzz({ appName: this.name, dataPath, runtimeUserId });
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

    private getAgentgatewayApiKey(): pulumi.Input<string> | undefined {
        if (!config.get(this.name, 'model')) return undefined;
        return requireOutput(
            this.args.agentgatewayApiKey,
            `${this.name}:model needs agentgateway:enabled and 'hermes' in agentgateway:clients.`,
        );
    }

    private addConfigVolume(
        hermesConfig: HermesConfig,
        webhook: HermesWebhook,
        clusterAccess: ClusterAccess,
    ): void {
        const modelApiKey = this.getAgentgatewayApiKey();
        const platforms = {
            webhook: webhook.configBlock(),
            ...(this.marmot ? { marmot: this.marmot.configBlock() } : {}),
        };
        const profileKeys = Object.fromEntries(
            Object.entries(this.args.apiServerProfileKeys ?? {}).map(([profile, key]) => [
                `api-server-${profile}.env`,
                pulumi.interpolate`API_SERVER_KEY=${key}\n`,
            ]),
        );
        this.app.addConfigVolume({
            files: {
                ...hermesConfig.staticFiles(),
                'config.yaml': hermesConfig.configYaml(platforms),
                kubeconfig: clusterAccess.kubeconfig,
                // `.env` beats pod env, so seeded allowlists override any hand edits.
                ...(this.marmot ? { 'marmot.env': this.marmot.seedEnv() } : {}),
                'webhook_subscriptions.json': webhook.subscriptions(
                    this.marmot !== undefined,
                ),
            },
            secretFiles: {
                ...(this.apiServerKey
                    ? {
                          'api-server.env': pulumi.interpolate`API_SERVER_KEY=${this.apiServerKey}\n`,
                      }
                    : {}),
                ...(this.githubToken
                    ? {
                          'github.env': pulumi.interpolate`GITHUB_TOKEN=${this.githubToken}\n`,
                      }
                    : {}),
                // Named profiles do not fall back to pod env, so each gets its own `.env` copy.
                ...(modelApiKey
                    ? {
                          'openai.env': pulumi.interpolate`OPENAI_API_KEY=${modelApiKey}\n`,
                      }
                    : {}),
                ...webhook.secretFiles(),
                ...profileKeys,
            },
        });
    }

    private createDeployment(
        hermesConfig: HermesConfig,
        webhook: HermesWebhook,
        clusterAccess: ClusterAccess,
    ): void {
        const init = this.getInit();
        const ports: ServicePort[] = [
            { name: 'http', port: 9119 },
            { exposure: 'internal', name: 'webhook', port: webhook.port },
            ...(this.apiServerEnabled
                ? [{ exposure: 'internal' as const, name: 'api', port: apiServerPort }]
                : []),
        ];
        this.app.addDeployment({
            commandArgs: ['gateway', 'run'],
            env: this.getEnv(webhook),
            envSecret: {
                HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: this.app.oidc
                    ? undefined
                    : this.dashboardPassword,
                HERMES_DASHBOARD_BASIC_AUTH_SECRET: this.sessionSecret,
                OPENAI_API_KEY: this.getAgentgatewayApiKey(),
                ...(this.buzz ? this.buzz.envSecret() : {}),
                ...webhook.envSecret(),
            },
            healthCheck: { httpGet: { path: '/api/status' } },
            initContainers: [
                init.seed(),
                init.seedProfiles({
                    modelConfig: hermesConfig.modelConfig(),
                    profileConfig: hermesConfig.profileConfig(),
                    profiles: this.profiles.join(','),
                    routes: JSON.stringify(this.profileRoutes),
                    sttConfig: hermesConfig.sttConfig(),
                }),
                init.seedRoutes(),
                ...(this.args.imageGeneration
                    ? [
                          init.imageGen({
                              url: this.args.imageGeneration.url,
                              plugins: hermesConfig.plugins().join(','),
                          }),
                      ]
                    : []),
                init.kubectl(),
                init.gh(),
                ...(this.marmot ? [this.marmot.initContainer()] : []),
                ...(this.buzz ? [this.buzz.initContainer()] : []),
            ],
            ports,
            resources: {
                requests: { cpu: '100m', memory: '1Gi' },
                // Model loads (faster-whisper, Chromium) spike past idle ~750Mi; 3Gi OOM-killed during STT.
                limits: { cpu: '2', memory: '6Gi' },
            },
            serviceAccountName: clusterAccess.serviceAccount.metadata.name,
            sidecars: this.marmot ? [this.marmot.sidecar()] : undefined,
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
                // Connector decrypts inbound media under its TMPDIR; gateway shares the emptyDir.
                ...(this.marmot
                    ? [
                          {
                              name: this.marmot.mediaVolume,
                              mountPath: this.marmot.mediaPath,
                          },
                      ]
                    : []),
            ],
            volumeOwnerUserId: runtimeUserId,
        });
    }

    private getEnv(
        webhook: HermesWebhook,
    ): Record<string, pulumi.Input<string> | undefined> {
        const oidcIssuer = this.app.oidc
            ? requireOutput(
                  this.app.oidc.providerBaseUrl,
                  `${this.name}:auth pocket needs orangelab:coreStackRef pointing at a core stack with Pocket ID enabled.`,
              )
            : undefined;
        return {
            ...(this.apiServerEnabled
                ? { API_SERVER_HOST: '0.0.0.0', API_SERVER_PORT: String(apiServerPort) }
                : {}),
            ...(this.githubToken
                ? {
                      GIT_CONFIG_COUNT: '1',
                      GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
                      GIT_CONFIG_VALUE_0: '!gh auth git-credential',
                  }
                : {}),
            FORGEJO_AGENT_LOGIN: webhook.agentLogin,
            HERMES_DASHBOARD: '1',
            HERMES_DASHBOARD_BASIC_AUTH_USERNAME: this.app.oidc ? undefined : 'admin',
            HERMES_DASHBOARD_OIDC_CLIENT_ID: this.app.oidc?.clientId,
            HERMES_DASHBOARD_OIDC_ISSUER: oidcIssuer,
            HERMES_DASHBOARD_PUBLIC_URL: this.app.network.getHttpEndpointInfo().url,
            KUBECONFIG: `${seedPath}/kubeconfig`,
            ...webhook.env(),
            ...(this.marmot ? this.marmot.gatewayEnv() : {}),
            ...(this.buzz ? this.buzz.gatewayEnv() : {}),
        };
    }
}
