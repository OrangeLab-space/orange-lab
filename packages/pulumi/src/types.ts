import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import type { Metadata } from './metadata';
import type { EndpointExports } from './network/network';
import type { OidcAuthConfig } from './utils/auth';

export type GpuType = 'amd' | 'nvidia' | 'intel';

export type ImagePullPolicy = 'Always' | 'IfNotPresent';

export type VolumeAccessMode = 'ReadWriteOnce' | 'ReadWriteMany';

export interface ServicePort {
    /**
     * The name of the port. Used to generate endpoint keys and URLs.
     * Use 'http' for the primary HTTP port to get clean URLs (e.g., https://app.tailnet)
     * instead of https://app-http.tailnet. Also required for health checks.
     */
    name: string;
    port: number;
    hostname?: string;
    /**
     * The protocol for this port. Defaults to 'http'.
     * - 'http': Standard HTTP endpoint (default, no explicit protocol needed)
     * - 'tcp': TCP endpoint via LoadBalancer
     * - 'tls': TLS-encrypted TCP endpoint via TLSRoute
     * - 'udp': UDP endpoint via LoadBalancer
     */
    protocol?: 'http' | 'tcp' | 'tls' | 'udp';
    /**
     * The furthest place this port is reachable. Defaults to 'private'.
     * - 'internal': cluster only — a ClusterIP Service, no route or load balancer
     * - 'private': the tailnet or private gateway, plus a load balancer for
     *   tcp/udp ports
     * - 'public': as 'private', plus the public gateway, or a public load
     *   balancer at `<port> + 10000` for tcp/udp. Only takes effect together
     *   with the application's `network/public`, and tcp/udp needs the Traefik
     *   routing provider.
     */
    exposure?: 'internal' | 'private' | 'public';
    /** Pin the public route to HTTP/1.1 ALPN for handshakes needing a raw stream. */
    forceHttp1?: boolean;
}

export interface VolumeMount {
    mountPath: string;
    name?: string;
    subPath?: string;
    readOnly?: boolean;
}

export interface InitContainerSpec {
    name: string;
    /**
     * The Docker image to use for the init container.
     * Defaults to 'alpine:latest'.
     */
    image?: string;
    command?: pulumi.Input<string[]>;
    /** Plain environment variables; secrets belong in `envSecret`. */
    env?: Record<string, pulumi.Input<string>>;
    /**
     * Secret environment variables, rendered as a Kubernetes Secret the init
     * container reads with `envFrom`, never inline in the pod spec.
     */
    envSecret?: Record<string, pulumi.Input<string> | undefined>;
    /**
     * Optional volume mounts for the init container.
     * If not provided, it will use the main container's volume mounts.
     */
    volumeMounts?: VolumeMount[];
    /**
     * Overrides `INIT_CONTAINER_RESOURCES`. Needed by an init container that
     * runs more than shell builtins — a 64Mi limit is below the footprint of
     * anything that loads an application runtime.
     */
    resources?: ContainerResources;
    /**
     * Runs the container as this uid and gid. Needed by an image whose own user
     * cannot write the volume it copies into; `0` runs it as root.
     */
    runAsUser?: number;
}

/**
 * Represents the resource limits and requests for a container.
 */
export interface ContainerResources {
    limits?: {
        cpu?: string;
        memory?: string;
    };
    requests?: {
        cpu?: string;
        memory?: string;
    };
}

export interface HealthCheck {
    httpGet?: {
        path?: string;
        /** Container port name to probe. Defaults to `http`. */
        port?: string;
    };
    /** Readiness path when "up" and "able to serve" differ; liveness and startup keep
     * `httpGet.path`. Ignored without `httpGet`: an exec check has no path to swap. */
    readinessPath?: string;
    /** Startup failures tolerated before a restart. Defaults to 10 (100 s); raise it for
     * a container that legitimately takes minutes to answer on a cold start. */
    startupFailureThreshold?: number;
    /** Command that exits 0 while the container is healthy. */
    exec?: {
        command: string[];
    };
    failureThreshold?: number;
}

/**
 * Represents the specification for a container in a Kubernetes deployment.
 */
export interface ContainerSpec {
    name?: string;
    /**
     * Docker image (e.g., "nginx:latest").
     * If not provided, `config.getImage()` selects the GPU-specific image
     * (`<app>:<gpu>/image`) when configured, falling back to `<app>:image`.
     * Named containers use `<app>:<name>/<gpu>/image` and `<app>:<name>/image`.
     */
    image?: string;
    ports?: ServicePort[];
    command?: pulumi.Input<string[]>;
    commandArgs?: pulumi.Input<string[]>;
    env?: Record<string, pulumi.Input<string> | undefined>;
    envSecret?: Record<string, pulumi.Input<string> | undefined>;
    externalTrafficPolicy?: 'Local' | 'Cluster';
    hostNetwork?: boolean;
    /**
     * If provided, the pod uses this existing ServiceAccount name
     * instead of creating a new one.
     */
    serviceAccountName?: pulumi.Input<string>;
    clusterIP?: string;
    initContainers?: InitContainerSpec[];
    volumeMounts?: VolumeMount[];
    healthCheck?: HealthCheck;
    /**
     * Node labels the pod must have. Unlike `nodeAffinity`, these are ANDed
     * with it rather than ORed, so use this to narrow placement to nodes
     * capable of serving something the pod depends on.
     */
    nodeSelector?: Record<string, pulumi.Input<string>>;
    resources?: ContainerResources;
    /**
     * Subdomain label to serve this deployment's HTTP ports at, resolved
     * against the custom domain (`nextcloud` becomes `nextcloud.example.com`).
     * Defaults to `<app>:hostname`.
     *
     * This is a *label*, not a domain. The only other name an app gets is the
     * bare custom domain, via `apexDomain`.
     */
    hostname?: string;
    /**
     * Also serve the bare custom domain (`example.com`), for applications that
     * own the apex rather than a subdomain of it — typically alongside a `www`
     * hostname. Requires Traefik, and HTTP only.
     */
    apexDomain?: boolean;
    runAsUser?: number;
    volumeOwnerUserId?: number;
    restartPolicy?: string;
    /**
     * Additional containers that share the pod's network namespace. They are
     * not given a Service, so they are only reachable from the main container
     * or from outside through a port they expose themselves.
     */
    sidecars?: SidecarSpec[];
}

/**
 * A container running alongside the application container in the same pod.
 * Use it for helpers that must reach the application over localhost, such as a
 * Tor client that terminates onion connections to the app.
 */
export interface SidecarSpec {
    name: string;
    image: pulumi.Input<string>;
    command?: pulumi.Input<string[]>;
    commandArgs?: pulumi.Input<string[]>;
    env?: Record<string, pulumi.Input<string> | undefined>;
    envSecret?: Record<string, pulumi.Input<string> | undefined>;
    volumeMounts?: VolumeMount[];
    resources?: ContainerResources;
    runAsUser?: number;
    runAsGroup?: number;
    /**
     * Startup and liveness probes for the sidecar. No readiness probe is added:
     * pod readiness stays with the main container, so a helper that is briefly
     * unavailable does not remove the pod from its Service. For the same reason
     * `readinessPath` is not accepted here — it would be silently ignored.
     */
    healthCheck?: Omit<HealthCheck, 'readinessPath'>;
}

/**
 * Represents a local volume using local-path provisioner or direct hostPath.
 * Use localPath for PV/PVC mode, or hostPath for direct hostPath mode.
 * Set claim when hostPath should be exposed through a PV/PVC.
 */
export interface LocalVolumeSpec {
    name: string;
    localPath?: string;
    hostPath?: string;
    /**
     * Node name for the PV's hostname affinity; requires `claim` or `localPath`.
     * Lets one app create a volume per node instead of pinning the whole app.
     */
    node?: string;
    size?: string;
    type?: 'Directory' | 'DirectoryOrCreate' | 'FileOrCreate' | 'CharDevice';
    claim?: boolean;
}

/**
 * Represents an emptyDir volume, optionally backed by memory.
 * Use `memory` for shared-memory or cache mounts (e.g. /dev/shm, /tmp/cache).
 */
export interface EmptyVolumeSpec {
    name: string;
    memory?: boolean;
    sizeLimit?: string;
}

/**
 * Represents a device mount (e.g., /dev/kfd, /dev/dri).
 * Used for GPU device access and similar hardware.
 */
export interface DeviceMountSpec {
    name: string;
    hostPath: string;
    type?: 'CharDevice' | 'Directory';
}

/**
 * Represents a persistent volume configuration for Longhorn.
 */

export interface PersistentVolumeSpec {
    /**
     * The optional name suffix for the volume.
     * If provided, the full volume name will be `${appName}-${name}`.
     * If not provided, the `appName` will be used as the volume name.
     * This name also acts as a prefix for configuration lookups (e.g., `<name>/storageSize`).
     */
    name?: string;
    /**
     * The desired size of the persistent volume (e.g., "10Gi", "100Mi").
     * If not provided, the value will be sourced from the Pulumi config key
     * `${name}/storageSize` or `storageSize` if `name` is not set.
     */
    size?: string;
    /**
     * Access mode for the volume. Defaults to 'ReadWriteOnce'.
     * Use 'ReadWriteMany' to share one Longhorn volume between multiple apps
     * (mounted via Longhorn share manager).
     */
    accessMode?: VolumeAccessMode;
    /**
     * Specifies an existing volume name to potentially restore data from.
     * This is typically used in conjunction with backup/restore mechanisms.
     * If not provided, the value might be sourced from the Pulumi config key
     * `${name}/fromVolume` or `fromVolume` if `name` is not set.
     */
    fromVolume?: string;
    /**
     * Allows explicitly setting the full name of the resulting PersistentVolumeClaim resource.
     * This is particularly useful for integration with StatefulSets using volume claim templates,
     * where Kubernetes automatically generates PVC names like `<volumeClaimTemplate.name>-<statefulSet.name>-<ordinalIndex>`.
     * If not provided, the name defaults to `${appName}-${name}` or just `appName`.
     * More info at https://longhorn.io/docs/1.8.1/snapshots-and-backups/backup-and-restore/restore-statefulset/
     */
    overrideFullname?: string;
    /**
     * Labels to apply to the PVC
     */
    labels?: Record<string, string>;
    /**
     * Annotations to apply to the PVC
     */
    annotations?: Record<string, string>;
    /**
     * Create a Kubernetes StorageClass matching the static Longhorn volume.
     * Kubernetes generally matches PV and PVC by StorageClass name
     * but some Helm charts (f.e. prometheus) need the StorageClass to exist.
     */
    createStorageClass?: boolean;
}

/**
 * Represents a volume that contains configuration files mounted in the same folder.
 * Either `files` or `secretFiles` must be provided, or both.
 */
export interface ConfigVolumeSpec {
    /**
     * The name of the config volume.
     * If not provided, defaults to 'config'.
     */
    name?: string;
    /**
     * A map of configuration files to their contents.
     * The keys are the file names, and the values are the file contents.
     * These are stored in a ConfigMap.
     */
    files?: Record<string, pulumi.Input<string>>;
    /**
     * A map of sensitive configuration files to their contents.
     * The keys are the file names, and the values are the file contents.
     * These are stored in a Secret for better security.
     */
    secretFiles?: Record<string, pulumi.Input<string>>;
}

/**
 * Represents the configuration needed to connect to a database instance.
 */
export interface DatabaseConfig {
    name: string;
    hostname: pulumi.Input<string>;
    database: pulumi.Input<string>;
    username: pulumi.Input<string>;
    password: pulumi.Input<string>;
    port: pulumi.Input<number>;
    /** Full connection URL, with credentials URL-encoded. */
    connectionString: pulumi.Output<string>;
}

/**
 * Interface for S3 provisioner implementations (MinIO, RustFS, etc.)
 */
export interface S3Provisioner {
    create: (args: { username: string; bucket: string }) => {
        s3EndpointUrl: pulumi.Output<string>;
        accessKey: pulumi.Output<string>;
        secretKey: pulumi.Output<string>;
    };
    instanceName: string;
}

/**
 * Represents HTTP endpoint information for network routing.
 */
export interface HttpEndpointInfo {
    className: string;
    host: string;
    hostname: pulumi.Input<string>;
    url: pulumi.Input<string>;
    tls: boolean;
    domain: pulumi.Input<string>;
    gatewayRef?: {
        name: string;
        namespace: string;
        sectionName: string;
    };
}

/**
 * Redirects a request instead of proxying it.
 *
 * Separate from `HttpRouteSpec` because there is no backend: a redirect has no
 * Service to point at. For an application that serves only under a fixed path,
 * this is what keeps the bare hostname from being a dead end.
 */
export interface HttpRedirectSpec {
    /**
     * Names the Kubernetes objects this redirect creates. Defaults to the
     * application's own name.
     */
    componentName?: string;
    /** Defaults to the application's own hostname. */
    hostname?: pulumi.Input<string>;
    /** Exact request path to match. Use `/` for the bare hostname. */
    path: pulumi.Input<string>;
    /** Absolute target URL, e.g. `https://headplane.example.com/admin`. */
    to: pulumi.Input<string>;
    /**
     * `301` by default. Pass `false` when the target can change underneath a
     * cached response, such as a redirect that exists only while another
     * component is enabled.
     */
    permanent?: boolean;
    /**
     * Attach to the public gateway as well. Needed when the source hostname
     * resolves to a WAN address, in which case a private-only route is
     * unreachable even from inside the mesh.
     */
    public?: boolean;
}

export interface HttpRouteSpec {
    /**
     * Names the Kubernetes objects this route creates. Defaults to the
     * application's own name, so a route on the app's own hostname needs no
     * argument. Set it only for a secondary route belonging to another
     * component.
     */
    componentName?: string;
    /** Defaults to the application's own hostname. */
    hostname?: pulumi.Input<string>;
    /** Defaults to the application's ClusterIP Service. */
    serviceName?: pulumi.Input<string>;
    servicePort?: number;
    serviceKind?: string;
    middlewareName?: string;
    /**
     * Serve only requests whose path starts with this prefix.
     *
     * The prefix is *not* stripped — the backend receives the path as sent. Use
     * for applications that serve themselves under a sub-path (Headplane under
     * `/admin`, which is the only prefix it supports).
     */
    pathPrefix?: string;
}

/**
 * Shape of the outputs exported by the core (orangelab) stack, consumed by
 * module stacks via StackReference. Add fields as new cross-stack values are
 * exported.
 */
export interface CoreStackExports {
    config?: {
        customDomain?: string;
        tailnet?: string;
        longhorn?: {
            backupAllVolumes?: boolean;
            backupCron?: string;
            backupEnabled?: boolean;
            backupFullInterval?: string;
            backupRetain?: number;
            snapshotCron?: string;
            snapshotEnabled?: boolean;
            snapshotRetain?: number;
        };
    };
    security?: {
        endpoints?: EndpointExports;
        apps?: {
            pocket?: {
                oidcProviderBaseUrl?: string;
                oidcProviderUrl?: string;
            };
        };
    };
}

export const SmtpSecurity = ['none', 'starttls', 'smtps'] as const;
export type SmtpSecurity = (typeof SmtpSecurity)[number];

export interface SmtpSettingsEnabled {
    enabled: true;
    from: string;
    host: string;
    port: number;
    secure: SmtpSecurity;
    username: string;
    password: pulumi.Output<string>;
}

export interface SmtpSettingsDisabled {
    enabled: false;
}

export type SmtpSettings = SmtpSettingsEnabled | SmtpSettingsDisabled;

/**
 * Service settings needed to publicly expose a TCP port owned by an existing
 * Service (e.g. one created by a Helm chart).
 */
export interface PublicTcpServiceConfig {
    type?: 'LoadBalancer';
    loadBalancerClass?: string;
    externalTrafficPolicy?: 'Local' | 'Cluster';
    annotations?: Record<string, pulumi.Input<string>>;
}

/**
 * Constructor arguments shared by the routing providers and `Network`: the
 * settings a provider acts on, alongside the metadata it creates objects in.
 */
export interface RoutingProviderArgs {
    metadata: Metadata;
    /** Route protection requested for the application's own routes. */
    oidc?: OidcAuthConfig;
    pluginSecret?: pulumi.Input<string>;
    /** Request headers the application's routes set, or remove when empty. */
    routeRequestHeaders?: Record<string, string>;
    /** The application only keeps its storage; no routes or middleware are created. */
    storageOnly?: boolean;
}

/**
 * Represents a routing provider that creates HTTP and TCP endpoints.
 */
export interface RoutingProvider {
    getPublicTcpService: (params: { hostname: string }) => PublicTcpServiceConfig;
    /** Endpoints reachable only within the tailnet. */
    privateEndpoints: Record<string, pulumi.Input<string>>;
    /** Endpoints reachable from the public internet. */
    publicEndpoints: Record<string, pulumi.Input<string>>;
    getHttpEndpointInfo: (hostname: string) => HttpEndpointInfo;
    /** Middleware the application's own routes attach, if the provider has one. */
    readonly routeMiddlewareName?: string;
    createHttpRoute: (spec: HttpRouteSpec, opts?: pulumi.CustomResourceOptions) => void;
    createHttpRedirect: (
        spec: HttpRedirectSpec,
        opts?: pulumi.CustomResourceOptions,
    ) => void;
    createHttpEndpoints: (params: {
        serviceName: pulumi.Input<string>;
        httpPorts: ServicePort[];
        component?: string;
        hostname: string;
        middlewareName?: string;
        /** Also create a route on the public gateway. */
        public?: boolean;
        /** Serve the public route over HTTP/1.1 only (ALPN pinned). */
        forceHttp1?: boolean;
        /** Also serve the bare custom domain alongside `hostname`. */
        apexDomain?: boolean;
    }) => void;
    createTcpEndpoints: (params: {
        serviceName: pulumi.Input<string>;
        tcpPorts: ServicePort[];
        component?: string;
        hostname: string;
        externalTrafficPolicy?: 'Local' | 'Cluster';
        /** The application is publicly exposed; publish its `public` ports. */
        public?: boolean;
    }) => kubernetes.core.v1.Service | undefined;
}
