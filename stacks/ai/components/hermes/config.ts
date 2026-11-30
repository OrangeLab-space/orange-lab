import { config, requireOutput } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { ComfyUIConnection, toWorkflowJson } from '../comfyui/comfyui';

const imageGenPlugin = 'image_gen/comfyui';

export interface SpeechSettings {
    /** OpenAI-compatible speech endpoint, including the `/v1` suffix. */
    url: pulumi.Input<string>;
    sttModel: string;
    ttsModel: string;
    ttsVoice: string;
}

export interface HermesConfigArgs {
    agentgatewayUrl?: pulumi.Input<string>;
    dataPath: string;
    imageGeneration?: ComfyUIConnection;
    speech?: SpeechSettings;
}

/** Launch `config.yaml` and shared per-profile seed config. */
export class HermesConfig {
    constructor(
        private readonly name: string,
        private readonly args: HermesConfigArgs,
    ) {}

    /** Static files copied into the config volume: SOUL, plugin, and init scripts. */
    staticFiles(): Record<string, pulumi.Input<string>> {
        const read = (...segments: string[]) =>
            readFileSync(join(__dirname, ...segments), 'utf8');
        return {
            'SOUL.md': readFileSync(config.require(this.name, 'soulFile'), 'utf8'),
            'forgejo.py': read('init', 'forgejo.py'),
            // Flat keys: a ConfigMap key cannot carry the `image_gen/comfyui/` path.
            'image_gen_comfyui.py': read(
                'plugins',
                'image_gen',
                'comfyui',
                '__init__.py',
            ),
            'image_gen_comfyui.yaml': read(
                'plugins',
                'image_gen',
                'comfyui',
                'plugin.yaml',
            ),
            ...(this.args.imageGeneration?.model
                ? {
                      'image_gen_workflow.json': toWorkflowJson(
                          this.args.imageGeneration.model,
                      ),
                  }
                : {}),
            'merge-routes.py': read('init', 'merge-routes.py'),
            'seed-profiles.sh': read('init', 'seed-profiles.sh'),
        };
    }

    /** `hermes:plugins` plus the image backend while a ComfyUI endpoint is wired. */
    plugins(): string[] {
        const plugins = config.requireCommaSeparated(this.name, 'plugins');
        if (!this.args.imageGeneration || plugins.includes(imageGenPlugin))
            return plugins;
        return [...plugins, imageGenPlugin];
    }

    /**
     * Seeded once, then owned by the dashboard. `recreateConfig` restores the
     * model and trusted-proxy settings, discarding dashboard edits.
     */
    configYaml(platforms: Record<string, unknown>): pulumi.Input<string> {
        const settings: Record<string, unknown> = {
            dashboard: {
                trusted_proxies: config.requireCommaSeparated(
                    this.name,
                    'trustedProxies',
                ),
            },
            gateway: { multiplex_profiles: true },
            terminal: { backend: 'local', cwd: `${this.args.dataPath}/workspace` },
            platforms,
            // Hermes loads a plugin only when it is named here; an installed but
            // unlisted adapter answers every route with "Plugin not found".
            plugins: { enabled: this.plugins() },
        };

        const fragments = this.configFragments();
        if (fragments.length === 0) return stringify(settings);
        return pulumi
            .all(fragments)
            .apply(parts => stringify(Object.assign({}, settings, ...parts)));
    }

    /**
     * Config a named profile shares with the launch profile: plugins, speech, and
     * image endpoints. Seeded at creation so later dashboard edits survive.
     */
    profileConfig(): pulumi.Input<string> {
        const settings: pulumi.Input<Record<string, unknown>>[] = [
            { plugins: { enabled: this.plugins() } },
        ];
        const speech = this.args.speech;
        if (speech) {
            settings.push(
                pulumi.output(speech.url).apply(baseUrl => speechBlocks(speech, baseUrl)),
            );
        }
        const imageGeneration = this.args.imageGeneration;
        if (imageGeneration) {
            settings.push(
                pulumi.output(imageGeneration.url).apply(url => ({
                    image_gen: { comfyui: { base_url: url }, provider: 'comfyui' },
                })),
            );
        }
        return pulumi.all(settings).apply(parts =>
            Object.entries(Object.assign({}, ...parts) as Record<string, unknown>)
                .map(([key, value]) => `${key}\t${JSON.stringify(value)}`)
                .join('\n'),
        );
    }

    private configFragments(): pulumi.Input<Record<string, unknown>>[] {
        const fragments: pulumi.Input<Record<string, unknown>>[] = [];
        const model = config.get(this.name, 'model');
        if (model) {
            const url = requireOutput(
                this.args.agentgatewayUrl,
                `${this.name}:model needs agentgateway:enabled and 'hermes' in agentgateway:clients.`,
            );
            fragments.push(
                pulumi.output(url).apply(baseUrl => ({
                    model: {
                        api_mode: 'chat_completions',
                        base_url: baseUrl,
                        default: model,
                        key_env: 'OPENAI_API_KEY',
                        provider: 'custom',
                    },
                })),
            );
        }
        const speech = this.args.speech;
        if (speech) {
            // Without these blocks inbound voice notes arrive untranscribed and replies are text-only.
            fragments.push(
                pulumi.output(speech.url).apply(baseUrl => speechBlocks(speech, baseUrl)),
            );
        }
        return fragments;
    }
}

/** The `stt`/`tts` blocks a profile needs for voice notes and spoken replies. */
function speechBlocks(speech: SpeechSettings, baseUrl: string): Record<string, unknown> {
    return {
        stt: {
            openai: { base_url: baseUrl, model: speech.sttModel },
            provider: 'openai',
        },
        tts: {
            openai: {
                base_url: baseUrl,
                model: speech.ttsModel,
                voice: speech.ttsVoice,
            },
            provider: 'openai',
        },
    };
}
