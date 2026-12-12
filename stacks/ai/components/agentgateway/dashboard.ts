import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import { createHash } from 'node:crypto';

const uiPort = 15001;
const caddyfile = `{
    admin off
}
:${String(uiPort)} {
    @ui path /ui /ui/*
    handle @ui {
        reverse_proxy 127.0.0.1:15000
    }
    @api path /api /api/*
    handle @api {
        reverse_proxy 127.0.0.1:15000
    }
    @configDump path /config_dump
    handle @configDump {
        reverse_proxy 127.0.0.1:15000
    }
    redir / /ui/ 302
    respond 404
}`;
const caddyfileHash = createHash('sha256').update(caddyfile).digest('hex');

/** Read-only dashboard proxy sidecar, ConfigMap, and ClusterIP Service. */
export class Dashboard {
    public readonly configMap: kubernetes.core.v1.ConfigMap;
    public readonly port = uiPort;

    constructor(
        private readonly appName: string,
        private readonly namespace: pulumi.Input<string>,
        private readonly gatewayName: string,
        private readonly parent: pulumi.Resource,
    ) {
        const name = `${appName}-ui-proxy-${caddyfileHash.slice(0, 8)}`;
        this.configMap = new kubernetes.core.v1.ConfigMap(
            name,
            {
                data: { Caddyfile: caddyfile },
                metadata: { name, namespace },
            },
            { parent },
        );
    }

    /** Deployment overlay injected into `AgentgatewayParameters`. */
    deploymentOverlay(affinity?: kubernetes.types.input.core.v1.Affinity) {
        return {
            spec: {
                template: {
                    metadata: {
                        annotations: {
                            'orangelab/checksum-ui-proxy': caddyfileHash,
                        },
                    },
                    spec: {
                        ...(affinity ? { affinity } : {}),
                        containers: [this.proxyContainer()],
                        volumes: [
                            {
                                configMap: { name: this.configMap.metadata.name },
                                name: 'ui-proxy-config',
                            },
                            { emptyDir: {}, name: 'ui-proxy-data' },
                            { emptyDir: {}, name: 'ui-proxy-config-dir' },
                            { emptyDir: {}, name: 'ui-proxy-tmp' },
                        ],
                    },
                },
            },
        };
    }

    createService(gateway: pulumi.Resource): kubernetes.core.v1.Service {
        return new kubernetes.core.v1.Service(
            `${this.appName}-ui`,
            {
                metadata: {
                    name: `${this.appName}-ui`,
                    namespace: this.namespace,
                },
                spec: {
                    ports: [{ name: 'ui', port: uiPort, targetPort: uiPort }],
                    selector: {
                        'gateway.networking.k8s.io/gateway-name': this.gatewayName,
                    },
                },
            },
            { dependsOn: [gateway], parent: this.parent },
        );
    }

    private proxyContainer() {
        return {
            env: [
                { name: 'XDG_CONFIG_HOME', value: '/config' },
                { name: 'XDG_DATA_HOME', value: '/data' },
            ],
            image: 'caddy:2-alpine',
            name: 'ui-proxy',
            ports: [{ containerPort: uiPort, name: 'ui' }],
            resources: {
                limits: { memory: '64Mi' },
                requests: { cpu: '10m', memory: '16Mi' },
            },
            securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] },
                readOnlyRootFilesystem: true,
            },
            volumeMounts: [
                { mountPath: '/etc/caddy', name: 'ui-proxy-config', readOnly: true },
                { mountPath: '/data', name: 'ui-proxy-data' },
                { mountPath: '/config', name: 'ui-proxy-config-dir' },
                { mountPath: '/tmp', name: 'ui-proxy-tmp' },
            ],
        };
    }
}
