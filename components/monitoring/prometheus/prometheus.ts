import {
    Application,
    Nodes,
    config,
    OidcProviderSettings,
    requireOutput,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import assert from 'node:assert';
import { createAlertmanagerEmail } from './alertmanager-email';

export interface PrometheusArgs {
    oidc?: OidcProviderSettings;
}

export class Prometheus extends pulumi.ComponentResource {
    public readonly grafanaPassword: pulumi.Output<string>;

    private readonly nodes: Nodes;
    public readonly app: Application;

    constructor(name: string, args: PrometheusArgs = {}, opts?: pulumi.ResourceOptions) {
        super('orangelab:monitoring:Prometheus', name, args, opts);

        this.nodes = new Nodes({ appName: name });
        this.app = new Application(this, name, {
            oidc: args.oidc,
        })
            .addStorage({
                createStorageClass: true,
                overrideFullname: `prometheus-${name}-db-prometheus-${name}-0`,
            })
            .addStorage({ name: 'grafana' })
            .addStorage({
                createStorageClass: true,
                name: 'alertmanager',
                overrideFullname: `alertmanager-${name}-db-alertmanager-${name}-0`,
            });
        this.grafanaPassword = config.requireSecret(name, 'grafana/password');
        const prometheusHostname = config.require(name, 'hostname');
        const alertManagerHostname = config.require(name, 'alertmanager/hostname');
        const grafanaHostname = config.require(name, 'grafana/hostname');
        if (this.app.storageOnly) return;
        const grafanaHttpEndpoint = this.app.network.getHttpEndpointInfo(grafanaHostname);
        const prometheusHttpEndpoint =
            this.app.network.getHttpEndpointInfo(prometheusHostname);
        const alertManagerHttpEndpoint =
            this.app.network.getHttpEndpointInfo(alertManagerHostname);
        const oidcIssuer = this.app.oidc
            ? requireOutput(
                  this.app.oidc.providerBaseUrl,
                  `${name}: OIDC enabled (${name}:auth) but the OIDC provider base URL is unavailable. Set orangelab:coreStackRef to a deployed core stack with the auth provider enabled.`,
              )
            : undefined;
        this.app.addHelmChart(
            name,
            {
                chart: 'kube-prometheus-stack',
                repo: 'https://prometheus-community.github.io/helm-charts',
                values: {
                    alertmanager: {
                        enabled: true,
                        alertmanagerSpec: {
                            // Otherwise the operator scopes AlertmanagerConfig
                            // routes to their namespace, so the catch-all email
                            // route would miss cluster-wide alerts.
                            alertmanagerConfigMatcherStrategy: { type: 'None' },
                            affinity: this.nodes.getAffinity(),
                            resources: {
                                requests: { cpu: '50m', memory: '128Mi' },
                                limits: { cpu: '500m', memory: '256Mi' },
                            },
                            storage: {
                                volumeClaimTemplate:
                                    this.createVolumeClaimTemplate('alertmanager'),
                            },
                            tolerations: this.nodes.getTolerations(),
                        },
                        ingress: {
                            enabled: true,
                            hosts: [alertManagerHttpEndpoint.hostname],
                            ingressClassName: alertManagerHttpEndpoint.className,
                            tls: [{ hosts: [alertManagerHttpEndpoint.hostname] }],
                        },
                        replicas: 1,
                    },
                    cleanPrometheusOperatorObjectNames: true,
                    coreDns: { enabled: true },
                    defaultRules: { rules: { etcd: false } },
                    fullnameOverride: name,
                    grafana: {
                        adminPassword: this.grafanaPassword,
                        affinity: this.nodes.getAffinity(),
                        // The Grafana volume is ReadWriteOnce, so a rolling update
                        // deadlocks: the new pod cannot attach it while the old pod holds it.
                        deploymentStrategy: { type: 'Recreate' },
                        enabled: true,
                        ...(this.app.oidc
                            ? {
                                  envRenderSecret: {
                                      GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET:
                                          this.app.oidc.clientSecret,
                                  },
                              }
                            : {}),
                        'grafana.ini': {
                            server: {
                                root_url: pulumi.interpolate`${grafanaHttpEndpoint.url}/`,
                            },
                            ...(this.app.oidc
                                ? {
                                      auth: {
                                          oauth_allow_insecure_email_lookup: 'true',
                                      },
                                      'auth.generic_oauth': {
                                          allow_sign_up: 'true',
                                          api_url: pulumi.interpolate`${oidcIssuer}/api/oidc/userinfo`,
                                          auth_url: pulumi.interpolate`${oidcIssuer}/authorize`,
                                          client_id: this.app.oidc.clientId,
                                          client_secret:
                                              '$__env{GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET}',
                                          email_attribute_name: 'email:primary',
                                          enabled: 'true',
                                          name: 'Pocket ID',
                                          // The global admin group and the
                                          // app-specific admin group both grant
                                          // Grafana's Admin role.
                                          role_attribute_path: pulumi
                                              .output(this.app.oidc.adminGroup)
                                              .apply(
                                                  adminGroup =>
                                                      `(contains(groups[*], 'admin') || contains(groups[*], '${adminGroup}')) && 'Admin' || 'Viewer'`,
                                              ),
                                          scopes: 'openid email profile groups',
                                          skip_org_role_sync: 'false',
                                          token_url: pulumi.interpolate`${oidcIssuer}/api/oidc/token`,
                                          use_pkce: 'true',
                                      },
                                  }
                                : {}),
                        },
                        ingress: {
                            enabled: true,
                            hosts: [grafanaHttpEndpoint.hostname],
                            ingressClassName: grafanaHttpEndpoint.className,
                            tls: [{ hosts: [grafanaHttpEndpoint.hostname] }],
                        },
                        persistence: {
                            enabled: true,
                            existingClaim: this.app.storage?.getClaimName('grafana'),
                        },
                        resources: {
                            requests: { cpu: '100m', memory: '256Mi' },
                            limits: { cpu: '1', memory: '512Mi' },
                        },
                        tolerations: this.nodes.getTolerations(),
                    },
                    'kube-state-metrics': {
                        affinity: this.nodes.getAffinity(),
                        resources: {
                            requests: { cpu: '50m', memory: '128Mi' },
                            limits: { cpu: '500m', memory: '256Mi' },
                        },
                        tolerations: this.nodes.getTolerations(),
                    },
                    kubeApiServer: { enabled: true },
                    // k3s runs the control plane in-process and binds these
                    // metrics to localhost, so the scrape targets never exist.
                    kubeControllerManager: { enabled: false },
                    kubeDns: { enabled: false },
                    kubeEtcd: { enabled: false },
                    kubeProxy: { enabled: false },
                    kubeScheduler: { enabled: false },
                    kubeStateMetrics: { enabled: true },
                    kubelet: {
                        enabled: true,
                        serviceMonitor: { https: true, insecureSkipVerify: true },
                    },
                    nodeExporter: { enabled: true },
                    prometheus: {
                        enabled: true,
                        ingress: {
                            enabled: true,
                            hosts: [prometheusHttpEndpoint.hostname],
                            ingressClassName: prometheusHttpEndpoint.className,
                            tls: [{ hosts: [prometheusHttpEndpoint.hostname] }],
                        },
                        prometheusSpec: {
                            affinity: this.nodes.getAffinity(),
                            // WAL replay after an outage outlives the 15-min default
                            maximumStartupDurationSeconds: 3600,
                            podMonitorSelectorNilUsesHelmValues: false,
                            probeSelectorNilUsesHelmValues: false,
                            ruleSelectorNilUsesHelmValues: false,
                            serviceMonitorSelectorNilUsesHelmValues: false,
                            storageSpec: {
                                volumeClaimTemplate: this.createVolumeClaimTemplate(),
                            },
                            resources: {
                                requests: { cpu: '500m', memory: '2Gi' },
                                limits: { cpu: '2', memory: '4Gi' },
                            },
                            tolerations: this.nodes.getTolerations(),
                        },
                    },
                    'prometheus-node-exporter': {
                        affinity: this.nodes.getAffinity('node-exporter'),
                        resources: {
                            requests: { cpu: '10m', memory: '64Mi' },
                            limits: { cpu: '500m', memory: '128Mi' },
                        },
                        tolerations: this.nodes.getTolerations('node-exporter'),
                    },
                    prometheusOperator: {
                        enabled: true,
                        affinity: this.nodes.getAffinity(),
                        resources: {
                            requests: { cpu: '50m', memory: '128Mi' },
                            limits: { cpu: '500m', memory: '256Mi' },
                        },
                        tls: { enabled: false },
                        tolerations: this.nodes.getTolerations(),
                    },
                },
            },
            { dependsOn: this.app.storage },
        );

        if (config.getBoolean(name, 'smtp/enabled') ?? false) {
            const smtp = this.app.smtp.getSettings();
            assert(smtp.enabled);
            createAlertmanagerEmail({
                name,
                namespace: this.app.metadata.namespace,
                parent: this,
                smtp,
            });
        }

        // The chart brings its own Ingress objects, so the automatic port
        // handling never sees these three hostnames.
        this.app.network.addEndpoint('alertmanager', alertManagerHttpEndpoint.url);
        this.app.network.addEndpoint('grafana', grafanaHttpEndpoint.url);
        this.app.network.addEndpoint('prometheus', prometheusHttpEndpoint.url);
    }

    // https://github.com/prometheus-operator/prometheus-operator/blob/main/Documentation/platform/storage.md
    private createVolumeClaimTemplate(componentName?: string) {
        const storage = this.app.storage;
        assert(storage, 'Storage not initialized');
        const isDynamic = storage.isDynamic(componentName);
        return {
            spec: {
                storageClassName: storage.getStorageClass(componentName),
                resources: {
                    requests: { storage: storage.getStorageSize(componentName) },
                },
                ...(!isDynamic
                    ? {
                          selector: {
                              matchLabels: {
                                  'app.kubernetes.io/name': 'prometheus',
                                  'app.kubernetes.io/component':
                                      componentName ?? 'default',
                              },
                          },
                      }
                    : {}),
            },
        };
    }
}
