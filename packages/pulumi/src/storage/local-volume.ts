import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import assert from 'node:assert';

export interface LocalVolumeArgs {
    appName: string;
    volumeName: string;
    hostPath: string;
    type?: 'Directory' | 'DirectoryOrCreate' | 'FileOrCreate';
    size?: string;
    /** Create a PV/PVC for the hostPath instead of mounting it directly. */
    claim?: boolean;
    namespace: pulumi.Input<string>;
    labels: Record<string, string>;
    affinity?: kubernetes.types.input.core.v1.VolumeNodeAffinity;
}

export class LocalVolume extends pulumi.ComponentResource {
    volumeClaimName?: pulumi.Output<string>;
    private volumeDefinition: kubernetes.types.input.core.v1.Volume;

    constructor(
        private name: string,
        private args: LocalVolumeArgs,
        opts?: pulumi.ComponentResourceOptions,
    ) {
        super('orangelab:LocalVolume', name, args, opts);

        this.volumeDefinition = this.args.claim
            ? this.createHostPathClaim()
            : this.createHostPathVolume();
    }

    getVolumeDefinition(): kubernetes.types.input.core.v1.Volume {
        return this.volumeDefinition;
    }

    private createHostPathVolume(): kubernetes.types.input.core.v1.Volume {
        return {
            name: this.args.volumeName,
            hostPath: { path: this.args.hostPath, type: this.args.type ?? 'Directory' },
        };
    }

    private createHostPathClaim(): kubernetes.types.input.core.v1.Volume {
        const { affinity, hostPath, size } = this.args;
        assert(size, 'size is required when using claim');
        assert(affinity, 'affinity is required when using claim');

        const pv = this.createPersistentVolume(hostPath, size, affinity);
        const pvc = this.createPersistentVolumeClaim(pv, size);
        this.volumeClaimName = pvc.metadata.name;

        return {
            name: this.args.volumeName,
            persistentVolumeClaim: { claimName: pvc.metadata.name },
        };
    }

    private createPersistentVolume(
        hostPath: string,
        size: string,
        affinity: kubernetes.types.input.core.v1.VolumeNodeAffinity,
    ): kubernetes.core.v1.PersistentVolume {
        return new kubernetes.core.v1.PersistentVolume(
            `${this.name}-pv`,
            {
                metadata: {
                    name: `${this.args.appName}-${this.args.volumeName}`,
                    labels: this.args.labels,
                },
                spec: {
                    capacity: { storage: size },
                    accessModes: ['ReadWriteOnce'],
                    persistentVolumeReclaimPolicy: 'Retain',
                    storageClassName: '',
                    volumeMode: 'Filesystem',
                    hostPath: { path: hostPath, type: this.args.type ?? 'Directory' },
                    nodeAffinity: affinity,
                },
            },
            { deleteBeforeReplace: true, parent: this },
        );
    }

    private createPersistentVolumeClaim(
        pv: kubernetes.core.v1.PersistentVolume,
        size: string,
    ): kubernetes.core.v1.PersistentVolumeClaim {
        return new kubernetes.core.v1.PersistentVolumeClaim(
            `${this.name}-pvc`,
            {
                metadata: {
                    name: `${this.args.appName}-${this.args.volumeName}`,
                    namespace: this.args.namespace,
                    labels: this.args.labels,
                },
                spec: {
                    accessModes: ['ReadWriteOnce'],
                    storageClassName: '',
                    volumeName: pv.metadata.name,
                    resources: { requests: { storage: size } },
                },
            },
            { deleteBeforeReplace: true, parent: this },
        );
    }
}
