import { config, InitContainerSpec } from '@orangelab/pulumi';
import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddonContext, HermesAddon } from '../../addon';

/**
 * Kubeconfig for the pod's own ServiceAccount. The projected token is re-read on
 * every request and rotated by the kubelet, so nothing secret is stored in Pulumi
 * state or in the ConfigMap.
 */
const kubeconfig = `apiVersion: v1
kind: Config
clusters:
  - name: in-cluster
    cluster:
      server: https://kubernetes.default.svc
      certificate-authority: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
users:
  - name: hermes
    user:
      tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token
contexts:
  - name: in-cluster
    context:
      cluster: in-cluster
      user: hermes
current-context: in-cluster
`;

const read = ['get', 'list', 'watch'];

/**
 * Appended to every managed profile's SOUL while the agent can reach the
 * cluster. The stock Hermes persona stays as the base; this adds the operator
 * posture and the limits of the deploy's read-only ServiceAccount.
 */
const soulFragment = readFileSync(join(__dirname, 'SOUL-fragment.md'), 'utf8');

/**
 * Read-only cluster visibility: enough to inspect and diagnose every workload
 * without being able to change anything. Secrets, exec and pod creation are
 * deliberately absent, so the agent can neither read credentials nor reach a
 * node. Widen this role when unattended changes are wanted.
 */
const rules: kubernetes.types.input.rbac.v1.PolicyRule[] = [
    {
        apiGroups: [''],
        resources: [
            'configmaps',
            'endpoints',
            'events',
            'limitranges',
            'namespaces',
            'nodes',
            'persistentvolumeclaims',
            'pods',
            'pods/log',
            'replicationcontrollers',
            'resourcequotas',
            'serviceaccounts',
            'services',
        ],
        verbs: read,
    },
    {
        apiGroups: ['apps'],
        resources: [
            'controllerrevisions',
            'daemonsets',
            'deployments',
            'replicasets',
            'statefulsets',
        ],
        verbs: read,
    },
    { apiGroups: ['batch'], resources: ['cronjobs', 'jobs'], verbs: read },
    {
        apiGroups: ['autoscaling'],
        resources: ['horizontalpodautoscalers'],
        verbs: read,
    },
    {
        apiGroups: ['networking.k8s.io'],
        resources: ['ingressclasses', 'ingresses', 'networkpolicies'],
        verbs: read,
    },
    {
        apiGroups: ['discovery.k8s.io'],
        resources: ['endpointslices'],
        verbs: read,
    },
    {
        apiGroups: ['gateway.networking.k8s.io'],
        resources: [
            'gatewayclasses',
            'gateways',
            'grpcroutes',
            'httproutes',
            'tlsroutes',
        ],
        verbs: read,
    },
    {
        apiGroups: ['storage.k8s.io'],
        resources: ['csidrivers', 'csinodes', 'storageclasses', 'volumeattachments'],
        verbs: read,
    },
    {
        apiGroups: ['apiextensions.k8s.io'],
        resources: ['customresourcedefinitions'],
        verbs: read,
    },
    {
        apiGroups: ['metrics.k8s.io'],
        resources: ['nodes', 'pods'],
        verbs: ['get', 'list'],
    },
    {
        apiGroups: ['kubeai.org'],
        resources: ['models'],
        verbs: read,
    },
    {
        apiGroups: ['longhorn.io'],
        resources: [
            'backups',
            'backupvolumes',
            'engines',
            'instancemanagers',
            'nodes',
            'replicas',
            'settings',
            'snapshots',
            'volumes',
        ],
        verbs: read,
    },
    {
        apiGroups: ['traefik.io'],
        resources: [
            'ingressroutes',
            'ingressroutetcps',
            'middlewares',
            'serverstransports',
            'tlsoptions',
            'tlsstores',
        ],
        verbs: read,
    },
    {
        apiGroups: ['cert-manager.io'],
        resources: [
            'certificaterequests',
            'certificates',
            'challenges',
            'clusterissuers',
            'issuers',
            'orders',
        ],
        verbs: read,
    },
    {
        apiGroups: ['policy'],
        resources: ['poddisruptionbudgets'],
        verbs: read,
    },
    {
        apiGroups: ['rbac.authorization.k8s.io'],
        resources: ['clusterrolebindings', 'clusterroles', 'rolebindings', 'roles'],
        verbs: read,
    },
];

export class ClusterAccess extends pulumi.ComponentResource implements HermesAddon {
    readonly name = 'cluster';

    public readonly serviceAccount?: kubernetes.core.v1.ServiceAccount;
    private readonly enabled: boolean;

    constructor(private readonly ctx: AddonContext) {
        super(
            'orangelab:ai:HermesClusterAccess',
            ctx.appName,
            {},
            { parent: ctx.parent },
        );

        this.enabled = config.requireBoolean(ctx.appName, 'cluster/enabled');
        if (!this.enabled) return;

        const roleName = `${ctx.appName}-agent`;
        this.serviceAccount = new kubernetes.core.v1.ServiceAccount(
            `${ctx.appName}-sa`,
            { metadata: { name: ctx.appName, namespace: ctx.namespace } },
            { parent: this },
        );
        const role = new kubernetes.rbac.v1.ClusterRole(
            roleName,
            { metadata: { name: roleName }, rules },
            { parent: this },
        );
        new kubernetes.rbac.v1.ClusterRoleBinding(
            roleName,
            {
                metadata: { name: roleName },
                roleRef: {
                    apiGroup: 'rbac.authorization.k8s.io',
                    kind: 'ClusterRole',
                    name: role.metadata.name,
                },
                subjects: [
                    {
                        kind: 'ServiceAccount',
                        name: ctx.appName,
                        namespace: ctx.namespace,
                    },
                ],
            },
            { parent: this },
        );
    }

    /** `kubectl` is not in the image; it lands in the profile's bin directory on PATH. */
    initContainers(): InitContainerSpec[] {
        return this.enabled
            ? [this.installKubectl(), this.seedWatch()]
            : [this.seedWatch()];
    }

    private installKubectl(): InitContainerSpec {
        const { appName, dataPath, runtimeUserId } = this.ctx;
        return {
            name: 'install-kubectl',
            image: 'alpine:3.24',
            command: [
                'sh',
                '-c',
                readFileSync(join(__dirname, 'install-kubectl.sh'), 'utf8'),
            ],
            env: {
                DATA_PATH: dataPath,
                KUBECTL_VERSION: config.require(appName, 'cluster/kubectlVersion'),
                USER_ID: String(runtimeUserId),
            },
            volumeMounts: [{ mountPath: dataPath }],
        };
    }

    /**
     * Seeds the read-only watchdog script and one cron job. The job is owned by
     * the deploy: its schedule and prompt follow the stack config, while run
     * history stays on the volume. Delivery follows Marmot when it is enabled.
     */
    private seedWatch(): InitContainerSpec {
        const { appName, dataPath, image, runtimeUserId, seedPath } = this.ctx;
        const homeChannel = config.get(appName, 'marmot/homeChannel');
        const deliver =
            config.getBoolean(appName, 'marmot/enabled') && homeChannel
                ? `marmot:${homeChannel}`
                : 'local';
        return {
            name: 'seed-watch',
            image,
            command: [
                '/opt/hermes/.venv/bin/python3',
                '-c',
                readFileSync(join(__dirname, 'seed-cluster-watch.py'), 'utf8'),
            ],
            env: {
                DATA_PATH: dataPath,
                HERMES_BIN: '/opt/hermes/.venv/bin/hermes',
                SEED_PATH: seedPath,
                USER_ID: String(runtimeUserId),
                WATCH_DELIVER: deliver,
                WATCH_ENABLED: String(this.enabled),
                WATCH_SCHEDULE: config.require(appName, 'cluster/cronSchedule'),
            },
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
            ],
            resources: {
                requests: { cpu: '10m', memory: '64Mi' },
                limits: { cpu: '500m', memory: '256Mi' },
            },
        };
    }

    /** The projected token is re-read per request, so no credential lands in state. */
    files(): Record<string, pulumi.Input<string>> {
        if (!this.enabled) return {};
        return {
            kubeconfig,
            'cluster-watch.py': readFileSync(join(__dirname, 'cluster-watch.py'), 'utf8'),
            'cluster-watch-prompt.txt': readFileSync(
                join(__dirname, 'cluster-watch-prompt.txt'),
                'utf8',
            ),
        };
    }

    env(): Record<string, pulumi.Input<string> | undefined> {
        if (!this.enabled) return {};
        return { KUBECONFIG: `${this.ctx.seedPath}/kubeconfig` };
    }

    serviceAccountName(): pulumi.Input<string> | undefined {
        return this.enabled ? this.ctx.appName : undefined;
    }

    soulFragment(): string | undefined {
        return this.enabled ? soulFragment : undefined;
    }
}
