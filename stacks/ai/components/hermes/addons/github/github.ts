import { config, InitContainerSpec } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddonContext, HermesAddon } from '../../addon';

/**
 * `gh` and the git credential helper. The token reaches `.env` (see
 * `seed-profile.sh`), so `gh` and `git` authenticate without a login step.
 */
export class Github implements HermesAddon {
    private readonly token?: pulumi.Output<string>;

    constructor(private readonly ctx: AddonContext) {
        this.token = config.getSecret(ctx.appName, 'GITHUB_TOKEN');
    }

    /** Enabled only while a token is configured: without one, `gh` cannot log in. */
    initContainers(): InitContainerSpec[] {
        if (!this.token) return [];
        const { appName, dataPath, runtimeUserId } = this.ctx;
        return [
            {
                name: 'install-gh',
                image: 'alpine:3.24',
                command: [
                    'sh',
                    '-c',
                    readFileSync(join(__dirname, 'install-gh.sh'), 'utf8'),
                ],
                env: {
                    DATA_PATH: dataPath,
                    GH_VERSION: config.require(appName, 'github/version'),
                    USER_ID: String(runtimeUserId),
                },
                volumeMounts: [{ mountPath: dataPath }],
            },
        ];
    }

    env(): Record<string, pulumi.Input<string> | undefined> {
        if (!this.token) return {};
        return {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'credential.https://github.com.helper',
            GIT_CONFIG_VALUE_0: '!gh auth git-credential',
        };
    }

    secretFiles(): Record<string, pulumi.Input<string>> {
        const token = this.token;
        if (!token) return {};
        return { 'github.env': pulumi.interpolate`GITHUB_TOKEN=${token}\n` };
    }
}
