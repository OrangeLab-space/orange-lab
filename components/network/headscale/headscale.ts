import {
    Application,
    config,
    OidcAuthConfig,
    OidcProviderSettings,
    requireOutput,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';

import { createHeadscaleConfig } from './headscale-config';

export interface HeadscaleArgs {
    oidc?: OidcProviderSettings;
}

/** Self-hosted Tailscale control plane, served as plain HTTP behind the routing provider. */
export class Headscale extends pulumi.ComponentResource {
    public readonly app: Application;
    private readonly oidc?: OidcAuthConfig;
    private readonly derp: {
        enabled: boolean;
        stunPort: number;
        regionId: number;
        regionCode: string;
        fallback: boolean;
        externalIp: string | undefined;
    };
    private readonly dns: {
        overrideLocalDns: boolean;
        nameservers?: string[];
    };

    constructor(
        private name: string,
        args: HeadscaleArgs = {},
        opts?: pulumi.ResourceOptions,
    ) {
        super('orangelab:network:Headscale', name, args, opts);
        config.requireEnabled(name, 'traefik');

        this.app = new Application(this, name, {
            oidc: args.oidc,
            // Traefik forwards True-Client-IP unchecked; Headscale reads it first.
            routeRequestHeaders: { 'True-Client-IP': '' },
        }).addStorage();
        const httpEndpointInfo = this.app.network.getHttpEndpointInfo();

        // No OIDC means Headscale's own local users, created with `headscale users create`.
        this.oidc = this.app.oidc;

        this.app.addConfigVolume({
            files: { 'config.yaml': this.createConfig(httpEndpointInfo.url) },
            // Headscale reads the OIDC secret from a file rather than from the
            // config document, which keeps it out of the ConfigMap.
            secretFiles: this.oidc
                ? { client_secret: this.oidc.clientSecret }
                : undefined,
        });

        const derpEnabled = config.requireBoolean(this.name, 'derp/enabled');

        this.derp = {
            enabled: derpEnabled,
            stunPort: config.requireNumber(this.name, 'derp/stunPort'),
            regionId: config.requireNumber(this.name, 'derp/regionId'),
            regionCode: config.require(this.name, 'derp/regionCode'),
            fallback: config.requireBoolean(this.name, 'derp/fallback'),
            // DERP regions need a public IP; a hostname alone is measured then declined.
            externalIp: derpEnabled
                ? config.require(this.name, 'derp/externalIp')
                : undefined,
        };

        // Headscale keeps the node's own resolver unless overrideLocalDns is
        // set, in which case it forces the nameservers below onto every client.
        this.dns = {
            overrideLocalDns: config.requireBoolean(this.name, 'overrideLocalDns'),
            nameservers: config.getCommaSeparated(this.name, 'nameservers'),
        };

        this.app.addDeployment({
            // Noise control handshakes need HTTP/1.1, not h2 framing, on the public route.
            ports: this.derp.enabled
                ? [
                      { name: 'http', port: 8080, exposure: 'public', forceHttp1: true },
                      // STUN is raw UDP: no proxy carries it, so it uses a LoadBalancer port.
                      {
                          name: 'stun',
                          port: this.derp.stunPort,
                          protocol: 'udp',
                          exposure: 'public',
                      },
                  ]
                : [{ name: 'http', port: 8080, exposure: 'public', forceHttp1: true }],
            // ServiceLB only opens hostPorts on labelled nodes; see spec/headscale.md.
            nodeSelector: this.derp.enabled
                ? { 'svccontroller.k3s.cattle.io/enablelb': 'true' }
                : undefined,
            // The image entrypoint is the headscale binary itself; `serve` is its
            // subcommand, so it belongs in args rather than in command.
            commandArgs: ['serve'],
            healthCheck: { httpGet: { path: '/health' } },
            volumeMounts: [
                { name: 'config', mountPath: '/etc/headscale' },
                { mountPath: '/var/lib/headscale' },
            ],
            resources: {
                requests: { cpu: '250m', memory: '128Mi' },
                limits: { cpu: '1', memory: '512Mi' },
            },
        });

        // Redirect legacy /admin links from the tailnet to Headplane.
        if (config.isEnabled('headplane')) {
            const headplaneUrl = pulumi
                .all([
                    config.require('orangelab', 'customDomain'),
                    config.get('headplane', 'hostname') ?? 'headplane',
                ])
                .apply(([domain, label]) => `https://${label}.${domain}/admin`);

            this.app.network.createHttpRedirect({
                path: '/admin',
                to: headplaneUrl,
                permanent: false,
            });
        }
    }

    /** Resolves OIDC Outputs before rendering so a missing issuer fails the deploy. */
    private createConfig(serverUrl: pulumi.Input<string>): pulumi.Output<string> {
        const render = (
            url: string,
            oidc?: { issuer: string; clientId: string },
        ): string =>
            createHeadscaleConfig({
                serverUrl: url,
                trustedProxyCidr: config.require('k3s', 'clusterCidr'),
                tailnetCidr: config.require('orangelab', 'tailnetCidr'),
                baseDomain: config.require(this.name, 'baseDomain'),
                logLevel: this.app.debug ? 'debug' : 'info',
                derp: this.derp,
                dns: this.dns,
                oidc,
            });

        if (!this.oidc) {
            return pulumi.output(serverUrl).apply(url => render(url));
        }

        const issuer = requireOutput(
            this.oidc.providerBaseUrl,
            `${this.name}: the OIDC issuer is unavailable. Deploy (or refresh) the security module with Pocket ID enabled before deploying ${this.name}.`,
        );

        return pulumi
            .all([serverUrl, issuer, this.oidc.clientId])
            .apply(([url, issuer, clientId]) => render(url, { issuer, clientId }));
    }
}
