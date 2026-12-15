import {
    Application,
    config,
    createPassword,
    requireOutput,
    ServicePort,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { ComfyUIConnection } from '../comfyui/comfyui';
import { AddonContext, AddonValues, collectAddons } from './addon';
import { buildAddons } from './addons';
import { HermesConfig, renderSoulFragments, SpeechSettings } from './config';
import { HermesInit } from './hermes-init';
import { getHermesProfiles } from './profiles';
import { HermesWebhook } from './webhook';

export type { SpeechSettings } from './config';

const dataPath = '/opt/data';
const seedPath = '/opt/hermes-seed';
const runtimeUserId = 10000;
/** OpenAI-compatible API for in-cluster clients; kept off the app's public hostname. */
const apiServerPort = 8642;
/** The gateway's Webapp, which replaced the deprecated `hermes dashboard` on 9119. */
const webappPort = 9120;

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
    private readonly sessionSecret?: pulumi.Output<string>;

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

        const webhook = new HermesWebhook(name, this);
        const addons = buildAddons(this.addonContext(webhook), {
            imageGeneration: args.imageGeneration,
        });
        const hermesConfig = new HermesConfig(name, {
            agentgatewayUrl: args.agentgatewayUrl,
            dataPath,
            speech: args.speech,
        });
        const plugins = [...new Set(addons.flatMap(addon => addon.plugins?.() ?? []))];
        const addonValues = collectAddons(addons, plugins);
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

        this.addConfigVolume(hermesConfig, webhook, addonValues, plugins);
        for (const volume of addonValues.emptyVolumes) this.app.addEmptyVolume(volume);
        this.createDeployment(hermesConfig, webhook, addonValues, plugins);

        this.apiUrl = this.apiServerEnabled
            ? pulumi.interpolate`http://${name}.${this.app.metadata.namespace}:${String(apiServerPort)}/v1`
            : pulumi.output('');
        if (this.apiServerEnabled) {
            this.app.network.addClusterEndpoint(`${name}-api`, this.apiUrl);
        }
        for (const [endpoint, url] of Object.entries(addonValues.endpoints)) {
            this.app.network.addClusterEndpoint(endpoint, url);
        }
    }

    private get apiServerEnabled(): boolean {
        return this.apiServerKey !== undefined;
    }

    private addonContext(webhook: HermesWebhook): AddonContext {
        return {
            appName: this.name,
            dataPath,
            image: config.require(this.name, 'image'),
            namespace: this.app.metadata.namespace,
            parent: this,
            profiles: this.profiles,
            runtimeUserId,
            seedPath,
            webhookUrl: route => webhook.routeUrl(this.app.metadata.namespace, route),
        };
    }

    private getInit(): HermesInit {
        return new HermesInit({
            dataPath,
            image: config.require(this.name, 'image'),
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
        addons: AddonValues,
        plugins: string[],
    ): void {
        const modelApiKey = this.getAgentgatewayApiKey();
        const platforms = { webhook: webhook.configBlock(), ...addons.platforms };
        const voiceSoul = hermesConfig.soulFragment();
        const profileKeys = Object.fromEntries(
            Object.entries(this.args.apiServerProfileKeys ?? {}).map(([profile, key]) => [
                `api-server-${profile}.env`,
                pulumi.interpolate`API_SERVER_KEY=${key}\n`,
            ]),
        );
        this.app.addConfigVolume({
            files: {
                ...hermesConfig.staticFiles(),
                'config.yaml': hermesConfig.configYaml(platforms, plugins),
                ...addons.files,
                'soul-fragments.md': renderSoulFragments([
                    ...addons.soulFragments,
                    ...(voiceSoul ? [voiceSoul] : []),
                ]),
                'webhook_subscriptions.json': webhook.subscriptions(addons.webhookRoutes),
            },
            secretFiles: {
                ...(this.apiServerKey
                    ? {
                          'api-server.env': pulumi.interpolate`API_SERVER_KEY=${this.apiServerKey}\n`,
                      }
                    : {}),
                // Named profiles do not fall back to pod env, so each gets its own `.env` copy.
                ...(modelApiKey
                    ? {
                          'openai.env': pulumi.interpolate`OPENAI_API_KEY=${modelApiKey}\n`,
                      }
                    : {}),
                ...addons.secretFiles,
                ...profileKeys,
            },
        });
    }

    private createDeployment(
        hermesConfig: HermesConfig,
        webhook: HermesWebhook,
        addons: AddonValues,
        plugins: string[],
    ): void {
        const init = this.getInit();
        const envFiles = [
            ...(this.apiServerKey ? ['api-server.env'] : []),
            ...Object.keys(addons.files).filter(name => name.endsWith('.env')),
            ...Object.keys(addons.secretFiles).filter(name => name.endsWith('.env')),
        ];
        const ports: ServicePort[] = [
            { name: 'http', port: webappPort },
            { exposure: 'internal', name: 'webhook', port: webhook.port },
            ...(this.apiServerEnabled
                ? [{ exposure: 'internal' as const, name: 'api', port: apiServerPort }]
                : []),
        ];
        this.app.addDeployment({
            commandArgs: ['gateway', 'run'],
            env: this.getEnv(webhook, addons),
            envSecret: {
                HERMES_DASHBOARD_BASIC_AUTH_PASSWORD: this.app.oidc
                    ? undefined
                    : this.dashboardPassword,
                HERMES_DASHBOARD_BASIC_AUTH_SECRET: this.sessionSecret,
                OPENAI_API_KEY: this.getAgentgatewayApiKey(),
                ...webhook.envSecret(),
                ...addons.envSecret,
            },
            healthCheck: { httpGet: { path: '/api/status' } },
            initContainers: [
                init.seed(envFiles),
                init.seedProfiles({
                    modelConfig: hermesConfig.modelConfig(),
                    profileConfig: hermesConfig.profileConfig(
                        plugins,
                        addons.profileConfig,
                    ),
                    profiles: this.profiles.join(','),
                    modelReasoningEffort: hermesConfig.modelReasoningEffort(),
                    routes: JSON.stringify(addons.profileRoutes),
                    sttConfig: hermesConfig.sttConfig(),
                    webappConfig: this.webappConfig(),
                }),
                init.seedSoul(this.profiles.join(',')),
                init.seedRoutes(),
                ...addons.initContainers,
            ],
            ports,
            resources: {
                requests: { cpu: '100m', memory: '1Gi' },
                // Model loads (faster-whisper, Chromium) spike past idle ~750Mi; 3Gi OOM-killed during STT.
                limits: { cpu: '2', memory: '6Gi' },
            },
            serviceAccountName: addons.serviceAccountName,
            sidecars: addons.sidecars.length > 0 ? addons.sidecars : undefined,
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
                ...addons.volumeMounts,
            ],
            volumeOwnerUserId: runtimeUserId,
        });
    }

    /**
     * The Webapp listens on all interfaces behind the ingress; `public_url` sets the
     * sign-in callback base. Config-only (no env override), so it is re-applied on
     * every start.
     */
    private webappConfig(): pulumi.Output<string> {
        return pulumi
            .output(this.app.network.getHttpEndpointInfo().url)
            .apply(url =>
                JSON.stringify({
                    enabled: true,
                    host: '0.0.0.0',
                    port: webappPort,
                    public_url: url,
                }),
            );
    }

    private getEnv(
        webhook: HermesWebhook,
        addons: AddonValues,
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
            HERMES_DASHBOARD_BASIC_AUTH_USERNAME: this.app.oidc ? undefined : 'admin',
            HERMES_DASHBOARD_OIDC_CLIENT_ID: this.app.oidc?.clientId,
            HERMES_DASHBOARD_OIDC_ISSUER: oidcIssuer,
            ...webhook.env(),
            ...addons.env,
        };
    }
}
