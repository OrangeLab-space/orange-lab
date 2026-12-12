import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import { config } from '../config';
import { Metadata } from '../metadata';
import { INIT_CONTAINER_RESOURCES } from '../resources';
import { resolveVolumeName, Storage } from '../storage/storage';
import { ContainerSpec, InitContainerSpec, VolumeMount } from '../types';

export class InitContainers {
    constructor(
        private appName: string,
        private args: {
            metadata: Metadata;
            storage?: Storage;
        },
        private opts?: pulumi.ComponentResourceOptions,
    ) {}

    public create(
        spec: ContainerSpec,
    ): pulumi.Input<pulumi.Input<kubernetes.types.input.core.v1.Container>[]> {
        const initContainers = spec.initContainers ?? [];

        const mountPaths = this.getLocalVolumeMounts(spec.volumeMounts);
        if (spec.volumeOwnerUserId && mountPaths.length > 0) {
            initContainers.push(
                this.createPermissionsContainer(spec.volumeOwnerUserId, mountPaths),
            );
        }

        return initContainers.map(initContainer => ({
            name: initContainer.name,
            image: initContainer.image ?? 'busybox:latest',
            command: initContainer.command,
            env: initContainer.env
                ? Object.entries(initContainer.env).map(([name, value]) => ({
                      name,
                      value,
                  }))
                : undefined,
            envFrom: this.createEnvSecret(initContainer),
            // Utility images come from the node cache: a start should not
            // depend on a registry round-trip.
            imagePullPolicy: 'IfNotPresent',
            resources: initContainer.resources ?? INIT_CONTAINER_RESOURCES,
            securityContext: this.createSecurityContext(initContainer.runAsUser),
            volumeMounts: this.createVolumeMounts(
                initContainer.volumeMounts ?? spec.volumeMounts,
            ),
        }));
    }

    /**
     * Volume names referenced by init containers, so the pod can declare
     * volumes that only an init container mounts.
     */
    public getVolumeNames(spec: ContainerSpec): string[] {
        const names = new Set<string>();
        for (const initContainer of spec.initContainers ?? []) {
            for (const mount of initContainer.volumeMounts ?? spec.volumeMounts ?? []) {
                names.add(resolveVolumeName(this.appName, mount.name));
            }
        }
        return [...names];
    }

    private createEnvSecret(initContainer: InitContainerSpec) {
        const secretData = initContainer.envSecret;
        if (!secretData) return undefined;
        const metadata = this.args.metadata.get({ component: initContainer.name });
        const secret = new kubernetes.core.v1.Secret(
            `${metadata.name}-env`,
            {
                metadata: {
                    ...metadata,
                    name: `${metadata.name}-env`,
                },
                immutable: true,
                stringData: Object.fromEntries(
                    Object.entries(secretData)
                        .filter(([, value]) => value !== undefined)
                        .map(([name, value]) => [
                            name,
                            pulumi.output(value).apply(String),
                        ]),
                ),
            },
            this.opts,
        );
        return [{ secretRef: { name: secret.metadata.name } }];
    }

    private createPermissionsContainer(
        runAsUser: number,
        mountPaths: string[],
    ): InitContainerSpec {
        const userId = String(runAsUser);
        const paths = mountPaths.join(' ');
        const options = config.get(this.appName, 'fixVolumePermissions') ?? '';
        const args = [options, `${userId}:${userId}`, paths].filter(Boolean).join(' ');
        return {
            name: 'fix-volume-permissions',
            command: ['sh', '-c', `chown ${args}`],
        };
    }

    private getLocalVolumeMounts(volumeMounts?: VolumeMount[]): string[] {
        const volumeNames = this.args.storage?.getVolumeNames() ?? [this.appName];
        return (volumeMounts ?? [])
            .filter(
                mount =>
                    !mount.readOnly &&
                    volumeNames.includes(resolveVolumeName(this.appName, mount.name)),
            )
            .map(mount => mount.mountPath);
    }

    private createSecurityContext(
        runAsUser?: number,
    ): kubernetes.types.input.core.v1.SecurityContext | undefined {
        const context: kubernetes.types.input.core.v1.SecurityContext | undefined =
            this.args.storage?.hasLocal() ? { privileged: true } : undefined;
        if (runAsUser === undefined) return context;
        return { ...context, runAsUser, runAsGroup: runAsUser };
    }

    private createVolumeMounts(
        volumeMounts?: VolumeMount[],
    ): kubernetes.types.input.core.v1.VolumeMount[] | undefined {
        const mounts = (volumeMounts ?? []).map(volumeMount => ({
            ...volumeMount,
            ...{ name: resolveVolumeName(this.appName, volumeMount.name) },
        }));
        return mounts;
    }
}
