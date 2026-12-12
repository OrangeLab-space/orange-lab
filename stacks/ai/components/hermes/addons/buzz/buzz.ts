import { config, InitContainerSpec } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddonContext, HermesAddon } from '../../addon';

/**
 * Buzz workspace connector. Hermes' bundled platform plugin joins the relay as
 * its own account, so `BUZZ_*` env is the whole configuration; only the CLI the
 * adapter shells out to has to land on the volume.
 */
export class Buzz implements HermesAddon {
    private readonly bin: string;

    constructor(private readonly ctx: AddonContext) {
        this.bin = `${ctx.dataPath}/.local/bin/buzz`;
    }

    /** Copies the CLI out of the sprig image, which carries it as a symlink to `sprig`. */
    initContainers(): InitContainerSpec[] {
        const { appName, dataPath, runtimeUserId } = this.ctx;
        return [
            {
                name: 'install-buzz-cli',
                image: config.require(appName, 'buzz/cli/image'),
                command: [
                    'sh',
                    '-c',
                    readFileSync(join(__dirname, 'install-buzz-cli.sh'), 'utf8'),
                ],
                env: {
                    DATA_PATH: dataPath,
                    USER_ID: String(runtimeUserId),
                },
                // The image runs as its own user, which cannot write the profile volume.
                runAsUser: 0,
                volumeMounts: [{ mountPath: dataPath }],
            },
            {
                name: 'seed-buzz-profile',
                image: config.require(appName, 'buzz/cli/image'),
                command: [
                    'sh',
                    '-c',
                    readFileSync(join(__dirname, 'seed-profile.sh'), 'utf8'),
                ],
                env: {
                    BUZZ_CLI: this.bin,
                    BUZZ_RELAY_URL: config.require(appName, 'buzz/relayUrl'),
                    DATA_PATH: dataPath,
                    // The CLI keeps nothing of its own; keep it off the volume.
                    HOME: '/tmp',
                    PROFILE_ABOUT: config.require(appName, 'buzz/profileAbout'),
                    PROFILE_NAME: config.require(appName, 'buzz/profileName'),
                    PROFILE_PICTURE: config.require(appName, 'buzz/profilePicture'),
                },
                // The adapter fails closed without a kind-0 profile, so the deploy
                // publishes one before the gateway starts. The key must not sit in
                // the pod spec, hence a secret rather than a plain env value.
                envSecret: {
                    BUZZ_PRIVATE_KEY: config.requireSecret(appName, 'buzz/privateKey'),
                },
                // The profile volume is chowned after the init containers run.
                runAsUser: 0,
            },
        ];
    }

    /** Relay, allowlist and CLI path; the adapter enables itself once these are set. */
    env(): Record<string, pulumi.Input<string> | undefined> {
        const appName = this.ctx.appName;
        return {
            BUZZ_ALLOWED_USERS: config
                .requireStringList(appName, 'buzz/allowedUsers')
                .join(','),
            BUZZ_CLI_PATH: this.bin,
            BUZZ_RELAY_URL: config.require(appName, 'buzz/relayUrl'),
        };
    }

    /** The agent's own identity on the relay: the only secret the adapter needs. */
    envSecret(): Record<string, pulumi.Input<string>> {
        return {
            BUZZ_PRIVATE_KEY: config.requireSecret(this.ctx.appName, 'buzz/privateKey'),
        };
    }
}
