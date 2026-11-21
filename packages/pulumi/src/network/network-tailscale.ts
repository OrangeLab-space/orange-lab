import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import assert from 'node:assert';
import { config } from '../config';
import { coreStack, resolveInherited } from '../core-stack';
import {
    HttpEndpointInfo,
    HttpRedirectSpec,
    HttpRouteSpec,
    PublicTcpServiceConfig,
    RoutingProvider,
    RoutingProviderArgs,
    ServicePort,
} from '../types';

export class TailscaleNetwork implements RoutingProvider {
    privateEndpoints: Record<string, pulumi.Input<string>> = {};
    publicEndpoints: Record<string, pulumi.Input<string>> = {};
    tailnetDomain: pulumi.Input<string>;

    constructor(
        private appName: string,
        private args: RoutingProviderArgs,
        private opts?: pulumi.ComponentResourceOptions,
    ) {
        if (args.oidc !== undefined && !args.storageOnly) {
            throw new Error(
                `${this.appName}: OIDC-protected routes are not implemented by the Tailscale routing provider.`,
            );
        }
        if (
            args.routeRequestHeaders !== undefined &&
            Object.keys(args.routeRequestHeaders).length > 0 &&
            !args.storageOnly
        ) {
            throw new Error(
                `${this.appName}: route request headers are not implemented by the Tailscale routing provider.`,
            );
        }
        this.tailnetDomain = this.resolveTailnet();
    }

    /**
     * The tailnet this cluster is registered with. Resolved from the core stack
     * when unset locally, so module stacks can use the Tailscale routing
     * provider without repeating it — the same way `customDomain` resolves.
     */
    private resolveTailnet(): pulumi.Input<string> {
        const local = config.get('tailscale', 'tailnet');
        if (local !== undefined) return local;

        if (!coreStack.outputs.config) {
            throw new Error(
                `${this.appName}: tailscale:tailnet is unset and there is no core stack to inherit it from. Set orangelab:coreStackRef, or set tailscale:tailnet directly.`,
            );
        }

        return resolveInherited({
            settingName: 'tailnet',
            coreValue: coreStack.outputs.config.apply(coreConfig => coreConfig?.tailnet),
        });
    }

    getHttpEndpointInfo(hostname: string): HttpEndpointInfo {
        return {
            className: 'tailscale',
            host: hostname,
            hostname,
            url: pulumi.interpolate`https://${hostname}.${this.tailnetDomain}`,
            tls: true,
            domain: this.tailnetDomain,
        };
    }

    getPublicTcpService(params: { hostname: string }): PublicTcpServiceConfig {
        return {
            type: 'LoadBalancer',
            loadBalancerClass: 'tailscale',
            annotations: { 'tailscale.com/hostname': params.hostname },
        };
    }

    createHttpRoute(
        _spec: HttpRouteSpec,
        _opts?: pulumi.CustomResourceOptions,
    ): void {
        assert(
            false,
            `${this.appName}: OIDC-protected routes are not implemented by the Tailscale routing provider.`,
        );
    }

    createHttpRedirect(
        _spec: HttpRedirectSpec,
        _opts?: pulumi.CustomResourceOptions,
    ): void {
        assert(
            false,
            `${this.appName}: redirects are not implemented by the Tailscale routing provider.`,
        );
    }

    createHttpEndpoints(params: {
        serviceName: pulumi.Input<string>;
        httpPorts: ServicePort[];
        component?: string;
        hostname: string;
        middlewareName?: string;
        /** Also expose this endpoint to the public internet via Funnel. */
        public?: boolean;
        apexDomain?: boolean;
    }): void {
        assert(
            !params.apexDomain,
            `${this.appName}: apexDomain is not implemented by the Tailscale routing provider — the tailnet apex is not the same concept.`,
        );
        params.httpPorts.forEach(httpPort => {
            const httpEndpointInfo = this.getHttpEndpointInfo(
                httpPort.hostname ?? params.hostname,
            );
            const componentName = [params.component, httpPort.name]
                .filter(Boolean)
                .join('-');

            this.createIngress({
                componentName,
                httpEndpointInfo,
                serviceName: params.serviceName,
                servicePort: httpPort,
                public: params.public && httpPort.exposure === 'public',
            });
        });
        this.exportHttpEndpoints(params);
    }

    private createIngress(params: {
        componentName: string;
        httpEndpointInfo: HttpEndpointInfo;
        serviceName: pulumi.Input<string>;
        servicePort: ServicePort;
        public?: boolean;
    }): void {
        const metadata = this.args.metadata.get({ component: params.componentName });
        new kubernetes.networking.v1.Ingress(
            `${metadata.name}-ingress`,
            {
                metadata: {
                    ...metadata,
                    // Funnel extends the existing ts.net name to the public
                    // internet rather than replacing it — the tailnet hostname
                    // is what Funnel publishes, so the service stays reachable
                    // both inside and outside the tailnet.
                    ...(params.public
                        ? { annotations: { 'tailscale.com/funnel': 'true' } }
                        : {}),
                },
                spec: {
                    ingressClassName: params.httpEndpointInfo.className,
                    tls: [
                        {
                            hosts: [params.httpEndpointInfo.hostname],
                        },
                    ],
                    rules: [
                        {
                            host: params.httpEndpointInfo.hostname,
                            http: {
                                paths: [
                                    {
                                        path: '/',
                                        pathType: 'Prefix',
                                        backend: {
                                            service: {
                                                name: params.serviceName,
                                                port: { number: params.servicePort.port },
                                            },
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                },
            },
            {
                ...this.opts,
                aliases: [
                    { name: `${metadata.name}-ingress` },
                    { name: `${metadata.name}-traefik-ingress` },
                ],
            },
        );
    }

    createTcpEndpoints(params: {
        serviceName: pulumi.Input<string>;
        tcpPorts: ServicePort[];
        component?: string;
        hostname: string;
        externalTrafficPolicy?: 'Local' | 'Cluster';
        public?: boolean;
    }): kubernetes.core.v1.Service | undefined {
        if (params.tcpPorts.length === 0) return undefined;

        assert(
            !params.public || !params.tcpPorts.some(p => p.exposure === 'public'),
            `${this.appName}: public TCP ports are not supported by the tailscale routing provider.`,
        );

        const loadBalancer = this.createTcpLoadBalancer({
            component: params.component,
            tcpPorts: params.tcpPorts,
            hostname: params.hostname,
            externalTrafficPolicy: params.externalTrafficPolicy,
        });

        this.exportTcpEndpoints({
            component: params.component,
            tcpPorts: params.tcpPorts,
            hostname: params.hostname,
        });

        return loadBalancer;
    }

    private createTcpLoadBalancer(params: {
        component?: string;
        tcpPorts: ServicePort[];
        hostname: string;
        externalTrafficPolicy?: 'Local' | 'Cluster';
    }): kubernetes.core.v1.Service {
        const metadata = this.args.metadata.get({ component: params.component });
        return new kubernetes.core.v1.Service(
            `${metadata.name}-ts-lb`,
            {
                metadata: {
                    ...metadata,
                    annotations: { 'tailscale.com/hostname': params.hostname },
                },
                spec: {
                    type: 'LoadBalancer',
                    loadBalancerClass: 'tailscale',
                    externalTrafficPolicy: params.externalTrafficPolicy,
                    ports: params.tcpPorts.map(p => ({
                        name: p.name,
                        protocol: p.protocol === 'udp' ? 'UDP' : 'TCP',
                        port: p.port,
                        targetPort: p.port,
                    })),
                    selector: this.args.metadata.getSelectorLabels(params.component),
                },
            },
            {
                ...this.opts,
                aliases: [{ name: `${metadata.name}-lb` }],
            },
        );
    }

    private exportHttpEndpoints(params: {
        component?: string;
        httpPorts: ServicePort[];
        hostname: string;
        serviceName: pulumi.Input<string>;
        public?: boolean;
    }): void {
        params.httpPorts.forEach(port => {
            const portHostname = port.hostname ?? params.hostname;
            const httpEndpointInfo = this.getHttpEndpointInfo(portHostname);
            const key = this.getEndpointKey({
                component: params.component,
                portName: port.name,
            });
            // `hostname` is only the subdomain label here — the operator appends
            // the tailnet domain itself. The full name comes from `url`.
            const bucket =
                params.public && port.exposure === 'public'
                    ? this.publicEndpoints
                    : this.privateEndpoints;
            bucket[key] = httpEndpointInfo.url;
        });
    }

    private exportTcpEndpoints(params: {
        component?: string;
        tcpPorts: ServicePort[];
        hostname: string;
    }): void {
        params.tcpPorts.forEach(port => {
            const key = this.getEndpointKey({
                component: params.component,
                portName: port.name,
            });
            this.privateEndpoints[key] =
                pulumi.interpolate`${params.hostname}:${port.port}`;
        });
    }

    private getEndpointKey(params: { component?: string; portName: string }): string {
        return [
            this.appName,
            params.component,
            params.portName === 'http' ? undefined : params.portName,
        ]
            .filter(Boolean)
            .join('-');
    }
}
