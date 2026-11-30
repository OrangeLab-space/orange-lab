import { config, createPassword } from '@orangelab/pulumi';
import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import { createHash } from 'node:crypto';

/** Client virtual API keys, key ConfigMap, and gateway auth/header policy. */
export class ClientAuth {
    public readonly apiKeys: Record<string, pulumi.Output<string>>;
    private readonly clients: string[];
    private readonly requestHeaders: Record<string, string>;

    constructor(
        private readonly appName: string,
        private readonly namespace: pulumi.Input<string>,
        private readonly gatewayName: string,
        private readonly parent: pulumi.Resource,
    ) {
        this.clients = config.requireCommaSeparated(appName, 'clients');
        this.apiKeys = Object.fromEntries(
            this.clients.map(client => [
                client,
                createPassword(parent, `${appName}-${client}-key`, { length: 40 }),
            ]),
        );
        this.requestHeaders = this.parseRequestHeaders();
    }

    attach(gateway: pulumi.Resource): void {
        this.createApiKeyConfigMap(gateway);
        this.createPolicy(gateway);
    }

    /**
     * Upstream request headers applied when the client does not send one. Some
     * providers require a header for routing; OpenCode Go needs
     * `x-opencode-session`, which agents send but plain chat clients do not.
     */
    private parseRequestHeaders(): Record<string, string> {
        const raw = config.getObject(this.appName, 'requestHeaders');
        if (raw === undefined) return {};
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            throw new Error(
                `${this.appName}:requestHeaders must map header names to values.`,
            );
        }
        return Object.fromEntries(
            Object.entries(raw as Record<string, unknown>).map(([header, value]) => {
                if (!/^[a-z0-9-]+$/i.test(header)) {
                    throw new Error(
                        `${this.appName}:requestHeaders has invalid header name '${header}'.`,
                    );
                }
                if (typeof value !== 'string' || !value) {
                    throw new Error(
                        `${this.appName}:requestHeaders.${header} must be a non-empty string.`,
                    );
                }
                return [header, value];
            }),
        );
    }

    private createApiKeyConfigMap(gateway: pulumi.Resource): void {
        const data = pulumi
            .all(this.clients.map(client => this.apiKeys[client]))
            .apply(values =>
                Object.fromEntries(
                    values.map((value, index) => [
                        this.clients[index],
                        JSON.stringify({
                            keyHash: `sha256:${createHash('sha256').update(value).digest('hex')}`,
                            metadata: { user_id: this.clients[index] },
                        }),
                    ]),
                ),
            );

        new kubernetes.core.v1.ConfigMap(
            `${this.appName}-api-keys`,
            {
                data,
                metadata: {
                    labels: { 'agentgateway.dev/apikey': 'true' },
                    name: `${this.appName}-api-keys`,
                    namespace: this.namespace,
                },
            },
            { dependsOn: [gateway], parent: this.parent },
        );
    }

    private createPolicy(gateway: pulumi.Resource): void {
        const headers = Object.entries(this.requestHeaders).map(([name, value]) => ({
            name,
            value: `default(request.headers["${name}"], ${celString(value)})`,
        }));
        new kubernetes.apiextensions.CustomResource(
            `${this.appName}-policy`,
            {
                apiVersion: 'agentgateway.dev/v1alpha1',
                kind: 'AgentgatewayPolicy',
                metadata: {
                    name: `${this.appName}-api`,
                    namespace: this.namespace,
                },
                spec: {
                    targetRefs: [
                        {
                            group: 'gateway.networking.k8s.io',
                            kind: 'Gateway',
                            name: this.gatewayName,
                        },
                    ],
                    traffic: {
                        apiKeyAuthentication: {
                            configMapSelector: {
                                matchLabels: { 'agentgateway.dev/apikey': 'true' },
                            },
                            mode: 'Strict',
                        },
                        ...(headers.length > 0
                            ? { transformation: { request: { set: headers } } }
                            : {}),
                    },
                },
            },
            { dependsOn: [gateway], parent: this.parent },
        );
    }
}

/** Quotes a value for use as a CEL string literal. */
function celString(value: string): string {
    return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}
