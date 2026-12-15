import {
    Application,
    config,
    GrafanaDashboard,
    HttpEndpointInfo,
    OidcProviderSettings,
    S3Provisioner,
} from '@orangelab/pulumi';
import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import dashboardJson from './longhorn-dashboard.json';
import { LonghornBackupStore, LonghornJobs } from './longhorn-jobs';

export interface LonghornArgs {
    s3Provisioner?: S3Provisioner;
    oidc?: OidcProviderSettings;
}

export class Longhorn extends pulumi.ComponentResource {
    public readonly app: Application;

    constructor(
        private name: string,
        private args: LonghornArgs,
        opts?: pulumi.ResourceOptions,
    ) {
        super('orangelab:storage:Longhorn', name, args, opts);

        this.app = new Application(this, name, {
            namespace: `${name}-system`,
            oidc: args.oidc ? { ...args.oidc, protectRoutes: true } : undefined,
        });
        const httpEndpointInfo = this.app.network.getHttpEndpointInfo();
        const routeProtected = this.app.network.routeProtected;
        const jobs = new LonghornJobs({
            name,
            app: this.app,
            parent: this,
            s3Provisioner: args.s3Provisioner,
        });

        this.createHelmRelease({
            httpEndpointInfo,
            routeProtected,
            defaultBackupStore: jobs.defaultBackupStore,
        });

        this.createStorageClasses();
        jobs.createRecurringJobs([...this.app.helmReleases]);
        if (config.enableMonitoring()) {
            new GrafanaDashboard(name, { configJson: dashboardJson }, { parent: this });
        }

        this.app.network.addEndpoint(name, httpEndpointInfo.url);
    }

    private createHelmRelease({
        httpEndpointInfo,
        routeProtected,
        defaultBackupStore,
    }: {
        httpEndpointInfo: HttpEndpointInfo;
        routeProtected: boolean;
        defaultBackupStore: LonghornBackupStore;
    }) {
        this.app.addHelmChart(this.name, {
            chart: 'longhorn',
            repo: 'https://charts.longhorn.io',
            values: {
                csi: {
                    allowControllerSecretAccess: false,
                    attacherReplicaCount: 1,
                    provisionerReplicaCount: 1,
                    resizerReplicaCount: 1,
                    snapshotterReplicaCount: 1,
                },
                defaultBackupStore,
                defaultSettings: {
                    allowEmptyDiskSelectorVolume: 'true',
                    allowEmptyNodeSelectorVolume: 'true',
                    autoCleanupRecurringJobBackupSnapshot: 'true',
                    autoCleanupSnapshotAfterOnDemandBackupCompleted: 'true',
                    autoCleanupSnapshotWhenDeleteBackup: 'true',
                    autoCleanupSystemGeneratedSnapshot: 'true',
                    backupConcurrentLimit: '2',
                    backupExecutionTimeout: config.require(
                        this.name,
                        'backupExecutionTimeout',
                    ),
                    concurrentAutomaticEngineUpgradePerNodeLimit: config.require(
                        'longhorn',
                        'concurrentAutomaticEngineUpgradePerNodeLimit',
                    ),
                    concurrentReplicaRebuildPerNodeLimit: config.require(
                        'longhorn',
                        'concurrentReplicaRebuildPerNodeLimit',
                    ),
                    defaultDataLocality: config.require('longhorn', 'dataLocality'),
                    defaultReplicaCount: config.require('longhorn', 'replicaCount'),
                    deletingConfirmationFlag: 'false',
                    detachManuallyAttachedVolumesWhenCordoned: 'true',
                    fastReplicaRebuildEnabled: 'true',
                    nodeDownPodDeletionPolicy:
                        'delete-both-statefulset-and-deployment-pod',
                    nodeDrainPolicy: 'always-allow',
                    offlineRelicaRebuilding: 'false',
                    orphanResourceAutoDeletion: config.require(
                        'longhorn',
                        'orphanResourceAutoDeletion',
                    ),
                    recurringJobMaxRetention: '20',
                    removeSnapshotsDuringFilesystemTrim: 'true',
                    replicaAutoBalance: config.require('longhorn', 'replicaAutoBalance'),
                    replicaDiskSoftAntiAffinity: 'true',
                    replicaReplenishmentWaitInterval: '900',
                    replicaSoftAntiAffinity: 'true',
                    replicaZoneSoftAntiAffinity: 'true',
                    snapshotMaxCount: '10',
                    storageMinimalAvailablePercentage: '10',
                    storageOverProvisioningPercentage: '100',
                    storageReservedPercentageForDefaultDisk: '30',
                    systemManagedCSIComponentsResourceLimits: JSON.stringify({
                        'csi-attacher': {
                            requests: { cpu: '10m', memory: '64Mi' },
                            limits: { cpu: '500m', memory: '128Mi' },
                        },
                        'csi-provisioner': {
                            requests: { cpu: '10m', memory: '64Mi' },
                            limits: { cpu: '500m', memory: '128Mi' },
                        },
                        'csi-resizer': {
                            requests: { cpu: '10m', memory: '32Mi' },
                            limits: { cpu: '500m', memory: '64Mi' },
                        },
                        'csi-snapshotter': {
                            requests: { cpu: '10m', memory: '32Mi' },
                            limits: { cpu: '500m', memory: '64Mi' },
                        },
                        'longhorn-csi-plugin': {
                            requests: { cpu: '10m', memory: '64Mi' },
                            limits: { cpu: '500m', memory: '128Mi' },
                        },
                        'longhorn-liveness-probe': {
                            requests: { cpu: '10m', memory: '32Mi' },
                            limits: { cpu: '500m', memory: '64Mi' },
                        },
                        'node-driver-registrar': {
                            requests: { cpu: '10m', memory: '32Mi' },
                            limits: { cpu: '500m', memory: '64Mi' },
                        },
                    }),
                    systemManagedComponentsNodeSelector:
                        'node-role.kubernetes.io/longhorn=true',
                    taintToleration: config
                        .get(this.name, 'tolerations')
                        ?.split(',')
                        .join(';'),
                    // The CSI components are created by the Longhorn manager, not
                    // by a chart template, so their sizing is a manager Setting.
                    // Changing it restarts the CSI components.
                },
                global: {
                    nodeSelector: {
                        'node-role.kubernetes.io/longhorn': 'true',
                    },
                },
                // Unauthenticated chart routing is disabled when OIDC auth
                // protects the UI (the shared route helper adds the route).
                ...(routeProtected
                    ? {}
                    : httpEndpointInfo.gatewayRef
                      ? {
                            httproute: {
                                enabled: true,
                                hostnames: [httpEndpointInfo.hostname],
                                parentRefs: [httpEndpointInfo.gatewayRef],
                            },
                        }
                      : {
                            ingress: {
                                enabled: true,
                                host: httpEndpointInfo.hostname,
                                ingressClassName: httpEndpointInfo.className,
                                tls: httpEndpointInfo.tls,
                            },
                        }),
                longhornGlobalManager: {
                    resources: {
                        requests: { cpu: '50m', memory: '128Mi' },
                        limits: { cpu: '500m', memory: '256Mi' },
                    },
                },
                longhornManager: {
                    resources: {
                        requests: { cpu: '100m', memory: '1Gi' },
                        limits: { cpu: '1', memory: '2Gi' },
                    },
                    tolerations: this.app.nodes.getTolerations(),
                },
                longhornUI: {
                    replicas: 1,
                },
                metrics: config.enableMonitoring()
                    ? { serviceMonitor: { enabled: true } }
                    : undefined,
                networkPolicies: config.enableMonitoring()
                    ? {
                          metricsScrapeSources: [
                              {
                                  namespaceSelector: {
                                      matchLabels: {
                                          'kubernetes.io/metadata.name': 'prometheus',
                                      },
                                  },
                                  podSelector: {
                                      matchLabels: {
                                          'app.kubernetes.io/name': 'prometheus',
                                      },
                                  },
                              },
                          ],
                      }
                    : undefined,
                persistence: {
                    defaultClassReplicaCount: config.requireNumber(
                        'longhorn',
                        'replicaCount',
                    ),
                    defaultDataLocality: config.require('longhorn', 'dataLocality'),
                },
            },
            httpRoute: routeProtected
                ? {
                      componentName: this.name,
                      serviceName: 'longhorn-frontend',
                      servicePort: 80,
                  }
                : undefined,
        });
    }

    private createStorageClasses() {
        new kubernetes.storage.v1.StorageClass(
            `${this.name}-node-local-storage`,
            {
                metadata: {
                    name: `${this.name}-node-local`,
                    namespace: this.app.metadata.namespace,
                },
                allowVolumeExpansion: true,
                provisioner: 'driver.longhorn.io',
                volumeBindingMode: 'WaitForFirstConsumer',
                reclaimPolicy: 'Delete',
                parameters: {
                    numberOfReplicas: '1',
                    dataLocality: 'strict-local',
                    staleReplicaTimeout: (48 * 60).toString(),
                },
            },
            {
                dependsOn: [...this.app.helmReleases],
                parent: this,
                replaceOnChanges: ['*'],
                deleteBeforeReplace: true,
            },
        );
        new kubernetes.storage.v1.StorageClass(
            `${this.name}-single-replica-storage`,
            {
                metadata: {
                    name: `${this.name}-single-replica`,
                    namespace: this.app.metadata.namespace,
                },
                allowVolumeExpansion: true,
                provisioner: 'driver.longhorn.io',
                volumeBindingMode: 'WaitForFirstConsumer',
                reclaimPolicy: 'Delete',
                parameters: {
                    // Large volumes: fewer backup blocks, fixed at volume creation
                    backupBlockSize: '16Mi',
                    numberOfReplicas: '1',
                    dataLocality: config.require(this.name, 'dataLocality'),
                    staleReplicaTimeout: (48 * 60).toString(),
                },
            },
            {
                dependsOn: [...this.app.helmReleases],
                parent: this,
                replaceOnChanges: ['*'],
                deleteBeforeReplace: true,
            },
        );
    }
}
