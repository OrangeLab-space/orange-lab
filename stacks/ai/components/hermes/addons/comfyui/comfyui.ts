import { InitContainerSpec } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ComfyUIConnection, toWorkflowJson } from '../../../comfyui/comfyui';
import { AddonContext, HermesAddon } from '../../addon';

const plugin = 'image_gen/comfyui';

/**
 * ComfyUI image generation: a vendored `image_gen` plugin, plus the config the
 * CLI writes because the backend has no env-var equivalent.
 */
export class ComfyUi implements HermesAddon {
    readonly name = 'comfyui';

    constructor(
        private readonly ctx: AddonContext,
        private readonly connection: ComfyUIConnection,
    ) {}

    initContainers(enabledPlugins: readonly string[]): InitContainerSpec[] {
        const { dataPath, image, runtimeUserId, seedPath } = this.ctx;
        return [
            {
                name: 'seed-image-gen',
                image,
                command: [
                    'sh',
                    '-c',
                    readFileSync(join(__dirname, 'seed-image-gen.sh'), 'utf8'),
                ],
                env: {
                    COMFYUI_URL: this.connection.url,
                    HERMES_BIN: '/opt/hermes/.venv/bin/hermes',
                    HERMES_HOME: dataPath,
                    PLUGINS: enabledPlugins.join(','),
                    SEED_PATH: seedPath,
                    USER_NAME: 'hermes',
                    USER_ID: String(runtimeUserId),
                },
                volumeMounts: [
                    { mountPath: dataPath },
                    { name: 'config', mountPath: seedPath, readOnly: true },
                ],
                // Four `hermes config set` calls; one CLI start peaks at ~73 MiB,
                // above the 64Mi default for init containers.
                resources: {
                    requests: { cpu: '10m', memory: '32Mi' },
                    limits: { cpu: '500m', memory: '128Mi' },
                },
            },
        ];
    }

    /** ConfigMap keys stay flat: a key cannot carry the `image_gen/comfyui/` path. */
    files(): Record<string, pulumi.Input<string>> {
        const read = (name: string) =>
            readFileSync(join(__dirname, 'plugin', name), 'utf8');
        return {
            'image_gen_comfyui.py': read('__init__.py'),
            'image_gen_comfyui.yaml': read('plugin.yaml'),
            ...(this.connection.model
                ? { 'image_gen_workflow.json': toWorkflowJson(this.connection.model) }
                : {}),
        };
    }

    plugins(): string[] {
        return [plugin];
    }

    profileConfig(): pulumi.Input<Record<string, unknown>> {
        return pulumi.output(this.connection.url).apply(url => ({
            image_gen: { comfyui: { base_url: url }, provider: 'comfyui' },
        }));
    }
}
