import { config, requireOutput } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';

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
    speech?: SpeechSettings;
}

/**
 * Appended while this deployment transcribes inbound audio itself. A profile
 * that receives text from a phone or a hosted recognizer needs no such rule.
 */
const voiceSoulFragment = readFileSync(join(__dirname, 'SOUL-fragment-voice.md'), 'utf8');

/** Fragments are collected by the core and written as one seed file. */
export function renderSoulFragments(fragments: readonly string[]): string {
    const blocks = fragments.map(fragment => fragment.trim()).filter(Boolean);
    return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`;
}

/**
 * Launch `config.yaml` and shared per-profile seed config. The model block is
 * re-applied on every start when `model` is set; other settings are seeded once.
 */
export class HermesConfig {
    constructor(
        private readonly name: string,
        private readonly args: HermesConfigArgs,
    ) {}

    /** Static files copied into the config volume: SOUL and the seed scripts. */
    staticFiles(): Record<string, pulumi.Input<string>> {
        const read = (...segments: string[]) =>
            readFileSync(join(__dirname, ...segments), 'utf8');
        return {
            'SOUL.md': readFileSync(config.require(this.name, 'soulFile'), 'utf8'),
            'merge-routes.py': read('init', 'merge-routes.py'),
            'seed-profiles.sh': read('init', 'seed-profiles.sh'),
        };
    }

    /**
     * Seeded once, then owned by the dashboard; the model block is re-applied on
     * every start when `model` is set, and `recreateConfig` restores the file.
     */
    configYaml(
        platforms: Record<string, unknown>,
        plugins: string[],
    ): pulumi.Input<string> {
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
            plugins: { enabled: plugins },
        };

        const fragments = this.configFragments();
        if (fragments.length === 0) return stringify(settings);
        return pulumi
            .all(fragments)
            .apply(parts => stringify(Object.assign({}, settings, ...parts)));
    }

    /**
     * Config a named profile shares with the launch profile: plugins, speech, and
     * addon endpoints. Seeded at creation so later dashboard edits survive.
     */
    profileConfig(
        plugins: string[],
        addonParts: pulumi.Input<Record<string, unknown>>[],
    ): pulumi.Input<string> {
        const settings: pulumi.Input<Record<string, unknown>>[] = [
            { plugins: { enabled: plugins } },
        ];
        const speech = this.args.speech;
        if (speech) {
            settings.push(
                pulumi.output(speech.url).apply(baseUrl => speechBlocks(speech, baseUrl)),
            );
        }
        settings.push(...addonParts);
        return pulumi.all(settings).apply(parts =>
            Object.entries(Object.assign({}, ...parts) as Record<string, unknown>)
                .map(([key, value]) => `${key}\t${JSON.stringify(value)}`)
                .join('\n'),
        );
    }

    /** Main-model thinking level, re-applied on every start. */
    modelReasoningEffort(): string {
        return config.require(this.name, 'modelReasoningEffort');
    }

    /** The voice-note rule, only while this deploy has a speech-to-text model. */
    soulFragment(): string | undefined {
        return this.args.speech ? voiceSoulFragment : undefined;
    }

    /** JSON `model` block for the init step that re-applies it on every start. */
    modelConfig(): pulumi.Input<string> | undefined {
        const model = this.modelBlock();
        return model
            ? pulumi.output(model).apply(block => JSON.stringify(block))
            : undefined;
    }

    /** JSON `stt` block for the init step that re-applies it on every start. */
    sttConfig(): pulumi.Input<string> | undefined {
        const speech = this.args.speech;
        if (!speech) return undefined;
        return pulumi.output(speech.url).apply(baseUrl =>
            JSON.stringify({
                openai: { base_url: baseUrl, model: speech.sttModel },
                provider: 'openai',
            }),
        );
    }

    private modelBlock(): pulumi.Input<Record<string, unknown>> | undefined {
        const model = config.get(this.name, 'model');
        if (!model) return undefined;
        const url = requireOutput(
            this.args.agentgatewayUrl,
            `${this.name}:model needs agentgateway:enabled and 'hermes' in agentgateway:clients.`,
        );
        return pulumi.output(url).apply(baseUrl => ({
            api_mode: 'chat_completions',
            base_url: baseUrl,
            default: model,
            key_env: 'OPENAI_API_KEY',
            provider: 'custom',
        }));
    }

    private configFragments(): pulumi.Input<Record<string, unknown>>[] {
        const fragments: pulumi.Input<Record<string, unknown>>[] = [];
        const model = this.modelBlock();
        if (model) {
            fragments.push(pulumi.output(model).apply(block => ({ model: block })));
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
