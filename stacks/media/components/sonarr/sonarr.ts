import { Application, InitContainerSpec, VolumeMount } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { getMediaStorage } from '../media-storage';

export class Sonarr extends pulumi.ComponentResource {
    public readonly app: Application;

    constructor(
        private name: string,
        opts?: pulumi.ComponentResourceOptions,
    ) {
        super('orangelab:media:Sonarr', name, {}, opts);

        const mediaStorage = getMediaStorage(this.name);

        this.app = new Application(this, name).addStorage();

        if (mediaStorage.fromVolume) {
            this.app.addStorage({
                name: 'media',
                fromVolume: mediaStorage.fromVolume,
                size: mediaStorage.storageSize,
                accessMode: 'ReadWriteMany',
            });
        } else if (mediaStorage.hostPath) {
            this.app.addHostPath({
                name: 'media',
                hostPath: mediaStorage.hostPath,
            });
        }

        this.createDeployment();
    }

    private createDeployment() {
        const volumeMounts: VolumeMount[] = [
            { mountPath: '/config' },
            { mountPath: '/media', name: 'media' },
        ];

        const initDownloadsDir: InitContainerSpec = {
            name: 'init-downloads-dir',
            command: [
                'sh',
                '-c',
                'mkdir -p /media/downloads/complete/tv-sonarr && chown -R 1000:1000 /media/downloads/complete/tv-sonarr',
            ],
            volumeMounts,
        };

        this.app.addDeployment({
            ports: [{ name: 'http', port: 8989 }],
            volumeMounts,
            initContainers: [initDownloadsDir],
            env: {
                PUID: '1000',
                PGID: '1000',
            },
            resources: {
                requests: { cpu: '50m', memory: '256Mi' },
                limits: { cpu: '1', memory: '512Mi' },
            },
        });
    }
}
