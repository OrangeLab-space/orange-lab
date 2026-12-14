import { Application, config, InitContainerSpec, VolumeMount } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMediaStorage } from '../media-storage';

export class Transmission extends pulumi.ComponentResource {
    public readonly app: Application;

    constructor(
        private name: string,
        opts?: pulumi.ComponentResourceOptions,
    ) {
        super('orangelab:media:Transmission', name, {}, opts);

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
            { mountPath: '/downloads', name: 'media', subPath: 'downloads' },
        ];

        const initVolumeContainer: InitContainerSpec = {
            name: 'init-downloads-dir',
            command: [
                'sh',
                '-c',
                'mkdir -p /media/downloads/complete /media/downloads/incomplete && chown -R 1000:1000 /media/downloads',
            ],
            volumeMounts: [{ mountPath: '/media', name: 'media' }],
        };

        this.app.addDeployment({
            ports: [
                { name: 'http', port: 9091 },
                { name: 'p2p-tcp', port: 51413, protocol: 'tcp' },
                { name: 'p2p-udp', port: 51413, protocol: 'udp' },
            ],
            volumeMounts,
            env: {
                PUID: '1000',
                PGID: '1000',
            },
            initContainers: [initVolumeContainer, this.createSeedRatioInitContainer()],
            // Transmission idles at ~30Mi but bursts past 256Mi while hashing
            // pieces on active torrents, which got it OOMKilled repeatedly.
            resources: {
                requests: { cpu: '50m', memory: '128Mi' },
                limits: { cpu: '1', memory: '1Gi' },
            },
        });
    }

    /** No env hook for session settings: seed-ratio.sh writes them before the daemon starts. */
    private createSeedRatioInitContainer(): InitContainerSpec {
        return {
            name: 'init-seed-ratio',
            image: config.getImage(this.name),
            env: { SEED_RATIO: String(config.requireNumber(this.name, 'seedRatio')) },
            command: [
                'sh',
                '-c',
                readFileSync(join(__dirname, 'init', 'seed-ratio.sh'), 'utf8'),
            ],
        };
    }
}
