import { Application, config, createPassword } from '@orangelab/pulumi';
import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import assert from 'node:assert';
import { ClientAuth } from './client-auth';
import { Dashboard } from './dashboard';
import { ModelCostCatalog } from './model-catalog';
import { ProviderModels } from './providers';
import { VirtualModels } from './virtual-models';

const chartRepo = 'oci://cr.agentgateway.dev/charts';
const gatewayName = 'agentgateway-proxy';

interface AgentgatewayLinks {
    analytics: pulumi.Output<string>;
    api: pulumi.Output<string>;
    dashboard: pulumi.Output<string>;
    logs: pulumi.Output<string>;
}

export interface AgentgatewayArgs {
    /**
     * Providers whose credential the gateway mints itself, for providers hosted by
     * another component in this stack. Names use the same key as
     * `agentgateway:providers`; a name that no provider declares is ignored, so a
     * stack can run that component without routing it through the gateway.
     */
    generatedProviderKeys?: string[];
}

export class Agentgateway extends pulumi.ComponentResource {
    public readonly apiKeys: Record<string, pulumi.Output<string>>;
    public readonly apiUrl: pulumi.Output<string>;
    public readonly app: Application;
    public readonly links: AgentgatewayLinks;
    /** Credentials minted for `generatedProviderKeys`, for the hosting component. */
    public readonly providerApiKeys: Record<string, pulumi.Input<string>>;

    constructor(
        private readonly name: string,
        args: AgentgatewayArgs = {},
        opts?: pulumi.ResourceOptions,
    ) {
        super('orangelab:ai:Agentgateway', name, {}, opts);

        this.assertTraefik();
        this.app = new Application(this, name, { oidc: { protectRoutes: true } });

        const namespace = this.app.metadata.namespace;
        const auth = new ClientAuth(name, namespace, gatewayName, this);
        this.apiKeys = auth.apiKeys;
        this.providerApiKeys = this.createProviderKeys(args.generatedProviderKeys ?? []);

        this.installCharts();
        const dashboard = new Dashboard(name, namespace, gatewayName, this);
        const providers = new ProviderModels(
            name,
            namespace,
            gatewayName,
            this,
            this.providerApiKeys,
        );
        const virtualModels = new VirtualModels(
            name,
            namespace,
            gatewayName,
            this,
            providers.specs,
        );
        const costCatalog = new ModelCostCatalog(name, namespace, this);

        const parametersName = this.createParameters(dashboard, costCatalog);
        const gateway = this.createGateway(parametersName);
        const modelResources = providers.createModels(gateway);
        virtualModels.createResources(gateway, modelResources);
        auth.attach(gateway);
        const ui = dashboard.createService(gateway);

        this.apiUrl = pulumi.interpolate`http://${gatewayName}.${namespace}.svc.cluster.local/v1`;
        this.links = this.createRoutes(ui, dashboard.port);
    }

    private assertTraefik(): void {
        const provider =
            config.get(this.name, 'routingProvider') ??
            config.get('orangelab', 'routingProvider');
        assert(
            provider === 'traefik',
            `${this.name}: requires orangelab:routingProvider traefik.`,
        );
    }

    private createProviderKeys(
        providers: string[],
    ): Record<string, pulumi.Input<string>> {
        return Object.fromEntries(
            providers.map(provider => [
                provider,
                createPassword(this, `${this.name}-${provider}-provider-key`, {
                    length: 48,
                }),
            ]),
        );
    }

    private installCharts(): void {
        this.app.addHelmChart(`${this.name}-crds`, {
            chart: 'agentgateway-crds',
            repo: chartRepo,
        });
        this.app.addHelmChart(
            this.name,
            {
                chart: 'agentgateway',
                repo: chartRepo,
                values: {
                    affinity: this.app.nodes.getAffinity(),
                    monitoring: config.enableMonitoring() ? { enabled: true } : undefined,
                },
            },
            { dependsOn: [...this.app.helmReleases] },
        );
    }

    private createParameters(
        dashboard: Dashboard,
        costCatalog: ModelCostCatalog,
    ): string {
        const parametersName = `${this.name}-parameters`;
        const dependsOn = [
            ...this.app.helmReleases,
            dashboard.configMap,
            costCatalog.configMap,
        ].filter((resource): resource is NonNullable<typeof resource> =>
            Boolean(resource),
        );

        new kubernetes.apiextensions.CustomResource(
            parametersName,
            {
                apiVersion: 'agentgateway.dev/v1alpha1',
                kind: 'AgentgatewayParameters',
                metadata: {
                    name: parametersName,
                    namespace: this.app.metadata.namespace,
                },
                spec: {
                    deployment: dashboard.deploymentOverlay(
                        this.app.nodes.getAffinity(),
                    ),
                    env: [{ name: 'UI_READ_ONLY', value: 'true' }],
                    ...(costCatalog.modelCatalog
                        ? { modelCatalog: costCatalog.modelCatalog }
                        : {}),
                    rawConfig: {
                        config: {
                            database: {
                                url: 'sqlite:////tmp/agentgateway.db?mode=rwc',
                            },
                        },
                        frontendPolicies: {
                            accessLog: { database: { llm: 'full' } },
                        },
                    },
                    service: { spec: { type: 'ClusterIP' } },
                },
            },
            { dependsOn, parent: this },
        );
        return parametersName;
    }

    private createGateway(
        parametersName: string,
    ): kubernetes.apiextensions.CustomResource {
        return new kubernetes.apiextensions.CustomResource(
            `${this.name}-gateway`,
            {
                apiVersion: 'gateway.networking.k8s.io/v1',
                kind: 'Gateway',
                metadata: { name: gatewayName, namespace: this.app.metadata.namespace },
                spec: {
                    gatewayClassName: 'agentgateway',
                    infrastructure: {
                        parametersRef: {
                            group: 'agentgateway.dev',
                            kind: 'AgentgatewayParameters',
                            name: parametersName,
                        },
                    },
                    listeners: [
                        {
                            allowedRoutes: {
                                kinds: [
                                    {
                                        group: 'gateway.networking.k8s.io',
                                        kind: 'HTTPRoute',
                                    },
                                    {
                                        group: 'agentgateway.dev',
                                        kind: 'AgentgatewayModel',
                                    },
                                ],
                                namespaces: { from: 'All' },
                            },
                            name: 'http',
                            port: 80,
                            protocol: 'HTTP',
                        },
                    ],
                },
            },
            { dependsOn: [...this.app.helmReleases], parent: this },
        );
    }

    private createRoutes(
        ui: kubernetes.core.v1.Service,
        uiPort: number,
    ): AgentgatewayLinks {
        const apiEndpoint = this.app.network.getHttpEndpointInfo(
            config.require(this.name, 'hostname-llm'),
        );
        const uiEndpoint = this.app.network.getHttpEndpointInfo();

        this.app.network.createHttpRoute({
            componentName: 'api',
            hostname: apiEndpoint.hostname,
            serviceName: gatewayName,
            servicePort: 80,
        });
        this.app.network.createHttpRoute({
            componentName: 'ui',
            hostname: uiEndpoint.hostname,
            middlewareName: this.app.network.routeMiddlewareName,
            serviceName: ui.metadata.name,
            servicePort: uiPort,
        });

        this.app.network.addEndpoint('ai', pulumi.interpolate`${apiEndpoint.url}/v1`);
        this.app.network.addEndpoint('agentgateway', uiEndpoint.url);
        this.app.network.addClusterEndpoint('ai', this.apiUrl);

        return {
            analytics: pulumi.interpolate`${uiEndpoint.url}/ui/llm/analytics`,
            api: pulumi.interpolate`${apiEndpoint.url}/v1`,
            dashboard: pulumi.output(uiEndpoint.url),
            logs: pulumi.interpolate`${uiEndpoint.url}/ui/llm/logs`,
        };
    }
}
