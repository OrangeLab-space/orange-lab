import {
    config,
    EmptyVolumeSpec,
    InitContainerSpec,
    SidecarSpec,
    toHexPubkey,
    VolumeMount,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddonContext, HermesAddon, ProfileRoute } from '../../addon';
import { getMarmotProfileRoutes } from './profile-routes';

/**
 * The marmot gateway compares raw hex, so the configured npubs become a
 * comma-separated hex list. The same accounts may invite the agent: the inviter
 * allowlist mirrors the sender allowlist.
 */
function allowedUsersHex(appName: string): string {
    return config
        .requireStringList(appName, 'marmot/allowedUsers')
        .map(entry => toHexPubkey(entry, `${appName}:marmot/allowedUsers`))
        .join(',');
}

/**
 * White Noise (Marmot/Nostr) connector. It runs as a sidecar beside the gateway
 * instead of inside it, so a gateway crash or OOM leaves the relay connection
 * alone. The binary is installed into the data volume, so a fresh volume needs
 * no manual step.
 *
 * One connector serves the whole application and belongs to the launch profile;
 * messages reach named profiles through `gateway.profile_routes`. The socket
 * path must stay in step with `platforms.marmot` in config.yaml, and inbound
 * media is handed over through a shared emptyDir.
 */
export class Marmot implements HermesAddon {
    readonly name = 'marmot';

    readonly home: string;
    readonly socket: string;
    readonly bin: string;
    readonly sidecarName = 'wn-agent';
    readonly mediaVolume = 'marmot-media';
    /** Where the connector keeps decrypted media, shared with the gateway. */
    readonly mediaPath = '/opt/marmot-media';

    constructor(private readonly ctx: AddonContext) {
        // The home keeps the app name: its keypair is the shared account.
        this.home = `${ctx.dataPath}/marmot-agents/${ctx.appName}`;
        this.socket = `${this.home}/dev/wn-agent.sock`;
        this.bin = `${ctx.dataPath}/.local/bin/wn-agent`;
    }

    /**
     * Installs the pinned connector next to `kubectl`, verifying the tarball
     * against the release's published `.sha256`, as upstream documents.
     */
    initContainers(): InitContainerSpec[] {
        const { dataPath, runtimeUserId } = this.ctx;
        return [
            {
                name: 'install-wn-agent',
                image: 'alpine:3.24',
                command: [
                    'sh',
                    '-c',
                    readFileSync(join(__dirname, 'install-wn-agent.sh'), 'utf8'),
                ],
                env: {
                    DATA_PATH: dataPath,
                    USER_ID: String(runtimeUserId),
                    WN_AGENT_VERSION: config.require(this.ctx.appName, 'marmot/version'),
                },
                volumeMounts: [{ mountPath: dataPath }],
            },
        ];
    }

    /** The connector itself, running as the runtime user beside the gateway. */
    sidecars(): SidecarSpec[] {
        return [this.sidecar()];
    }

    emptyVolumes(): EmptyVolumeSpec[] {
        return [{ name: this.mediaVolume }];
    }

    volumeMounts(): VolumeMount[] {
        return [{ name: this.mediaVolume, mountPath: this.mediaPath }];
    }

    /**
     * Allowlist, home channel and the connector's location, read by the gateway
     * from its own env. `gateway setup` judges the platform by env alone.
     */
    env(): Record<string, pulumi.Input<string> | undefined> {
        const appName = this.ctx.appName;
        const allowedUsers = allowedUsersHex(appName);
        return {
            MARMOT_AGENT_SOCKET: this.socket,
            MARMOT_HOME: this.home,
            MARMOT_AGENT_NAME: config.get(appName, 'marmot/profileName'),
            MARMOT_ALLOWED_USERS: allowedUsers,
            MARMOT_HOME_CHANNEL: config.get(appName, 'marmot/homeChannel'),
            MARMOT_WELCOMER_ALLOWLIST: allowedUsers,
        };
    }

    /**
     * The gateway env as the `marmot.env` file. A `.env` line wins over the pod
     * env at load, so seeding the same values replaces a hand edit on the volume.
     */
    files(): Record<string, pulumi.Input<string>> {
        return { 'marmot.env': this.seedEnv() };
    }

    /**
     * The `platforms.marmot` block the launch profile's config needs: the shared
     * connector's socket and media roots.
     */
    platforms(): Record<string, unknown> {
        return {
            marmot: {
                enabled: true,
                extra: {
                    home: this.home,
                    // Outbound files (TTS audio, documents) are refused unless their
                    // directory is listed here.
                    media_local_roots: [
                        `${this.ctx.dataPath}/audio_cache`,
                        `${this.ctx.dataPath}/cache/documents`,
                        `${this.home}/dev/inbound-media`,
                    ],
                    socket_path: this.socket,
                },
            },
        };
    }

    /** Hermes loads the adapter only when it is named in `plugins.enabled`. */
    plugins(): string[] {
        return ['marmot'];
    }

    profileRoutes(): ProfileRoute[] {
        return getMarmotProfileRoutes(this.ctx.appName, this.ctx.profiles);
    }

    private sidecar(): SidecarSpec {
        const { dataPath, image, runtimeUserId } = this.ctx;
        return {
            command: ['/bin/sh', '-c'],
            commandArgs: [readFileSync(join(__dirname, 'run-wn-agent.sh'), 'utf8')],
            env: {
                HOME: dataPath,
                MARMOT_HOME: this.home,
                MARMOT_SOCKET: this.socket,
                PLUGIN_PATH: `${dataPath}/plugins`,
                PROFILE_NAME: config.get(this.ctx.appName, 'marmot/profileName'),
                PROFILE_PICTURE: config.get(this.ctx.appName, 'marmot/profilePicture'),
                TMPDIR: this.mediaPath,
                WN_AGENT_BIN: this.bin,
            },
            healthCheck: {
                exec: {
                    command: [
                        '/opt/hermes/.venv/bin/python3',
                        '-c',
                        [
                            'import socket',
                            's = socket.socket(socket.AF_UNIX)',
                            's.settimeout(2)',
                            `s.connect('${this.socket}')`,
                        ].join(';'),
                    ],
                },
            },
            image,
            name: this.sidecarName,
            resources: {
                limits: { cpu: '250m', memory: '384Mi' },
                requests: { cpu: '25m', memory: '64Mi' },
            },
            runAsGroup: runtimeUserId,
            runAsUser: runtimeUserId,
            volumeMounts: [
                { mountPath: dataPath },
                { name: this.mediaVolume, mountPath: this.mediaPath },
            ],
        };
    }

    private seedEnv(): pulumi.Input<string> {
        return pulumi
            .all(
                Object.entries(this.env()).map(([key, value]) =>
                    pulumi.output(value).apply(v => (v ? `${key}=${v}\n` : '')),
                ),
            )
            .apply(lines => lines.join(''));
    }
}
