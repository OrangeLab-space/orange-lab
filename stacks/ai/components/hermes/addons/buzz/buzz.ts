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
        const { dataPath, runtimeUserId } = this.ctx;
        return [
            {
                name: 'install-buzz-cli',
                image: config.require(this.ctx.appName, 'buzz/cli/image'),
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
        ];
    }

    /** Relay, allowlist and CLI path; the adapter enables itself once these are set. */
    env(): Record<string, pulumi.Input<string> | undefined> {
        const appName = this.ctx.appName;
        return {
            BUZZ_ALLOW_ALL_USERS: String(
                config.requireBoolean(appName, 'buzz/allowAllUsers'),
            ),
            BUZZ_ALLOWED_USERS: config
                .getCommaSeparated(appName, 'buzz/allowedUsers')
                ?.join(','),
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
