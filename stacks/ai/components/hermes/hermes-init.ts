import { InitContainerSpec } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface HermesInitArgs {
    dataPath: string;
    /** The app image: the only interpreter here that can parse the route file. */
    image: string;
    recreateConfig: boolean;
    runtimeUserId: number;
    seedPath: string;
}

/**
 * Init containers for the Hermes pod: seed the writable profile files and
 * install the pinned command-line tools into the data volume. The scripts live
 * in `init/` beside this one — shell for the `alpine` steps, Python where a step
 * has to parse JSON — and values reach them as environment variables.
 */
export class HermesInit {
    constructor(private readonly args: HermesInitArgs) {}

    /**
     * Copies the seeded profile files into the writable volume when they are
     * missing, so upgrades never overwrite what the agent or the dashboard wrote.
     * `envFiles` are the `*.env` files merged into the launch profile's `.env`.
     */
    seed(envFiles: readonly string[]): InitContainerSpec {
        const { dataPath, recreateConfig, runtimeUserId, seedPath } = this.args;
        return {
            name: 'core-seed-files',
            image: 'alpine:3.24',
            command: ['sh', '-c', readScript('seed-files.sh')],
            env: {
                DATA_PATH: dataPath,
                ENV_FILES: envFiles.join(','),
                RECREATE_CONFIG: String(recreateConfig),
                SEED_PATH: seedPath,
                USER_ID: String(runtimeUserId),
            },
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
            ],
        };
    }

    /**
     * Creates the profiles `hermes:profiles` declares and seeds what a fresh
     * profile needs to answer in this deployment: the gateway key in its `.env`,
     * the plugins and speech/image endpoints. It also re-applies the launch
     * profile's routing on every start, because `config.yaml` is copied once and
     * a route added later would otherwise never reach an existing install.
     */
    seedProfiles(args: {
        /** JSON model block re-applied on every start; absent leaves dashboard edits. */
        modelConfig?: pulumi.Input<string>;
        /** Tab-separated `key<TAB>json` lines every named profile shares. */
        profileConfig: pulumi.Input<string>;
        /** Comma-separated profile names; empty leaves named profiles alone. */
        profiles: string;
        /** Main-model thinking level re-applied on every start. */
        modelReasoningEffort: string;
        /** JSON list for the launch profile's `gateway.profile_routes`. */
        routes: string;
        /** JSON `stt` block re-applied on every start. */
        sttConfig?: pulumi.Input<string>;
        /** JSON `webapp` block re-applied on every start. */
        webappConfig: pulumi.Input<string>;
    }): InitContainerSpec {
        const { dataPath, image, runtimeUserId, seedPath } = this.args;
        return {
            name: 'core-seed-profiles',
            image,
            command: ['bash', `${seedPath}/seed-profiles.sh`],
            env: {
                DATA_PATH: dataPath,
                // The venv entry point, not `/opt/hermes/bin/hermes`: the wrapper
                // drops to the runtime user, which cannot create a profile in a
                // volume the permissions step has not chowned yet.
                HERMES_BIN: '/opt/hermes/.venv/bin/hermes',
                ...(args.modelConfig ? { MODEL_CONFIG: args.modelConfig } : {}),
                MODEL_REASONING_EFFORT: args.modelReasoningEffort,
                PROFILES: args.profiles,
                PROFILE_CONFIG: args.profileConfig,
                PROFILE_ROUTES: args.routes,
                PYTHON_BIN: '/opt/hermes/.venv/bin/python3',
                SEED_PATH: seedPath,
                ...(args.sttConfig ? { STT_CONFIG: args.sttConfig } : {}),
                USER_ID: String(runtimeUserId),
                WEBAPP_CONFIG: args.webappConfig,
            },
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
            ],
            // Each `hermes` call loads the agent runtime (~73 MiB); a new profile
            // takes several of them, and a start with none takes two.
            resources: {
                requests: { cpu: '50m', memory: '96Mi' },
                limits: { cpu: '1', memory: '512Mi' },
            },
        };
    }

    /**
     * Merges the deploy's SOUL fragments into the launch profile and every
     * profile named in `hermes:profiles`. The base and the user's edits are
     * kept; only the marked block is rewritten, so an addon that turns off
     * removes its own instructions on the next start.
     */
    seedSoul(profiles: string): InitContainerSpec {
        const { dataPath, image, runtimeUserId, seedPath } = this.args;
        return {
            name: 'core-seed-soul',
            image,
            command: ['/opt/hermes/.venv/bin/python3', '-c', readScript('seed-soul.py')],
            env: {
                DATA_PATH: dataPath,
                PROFILES: profiles,
                SEED_PATH: seedPath,
                USER_ID: String(runtimeUserId),
            },
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
            ],
            resources: {
                requests: { cpu: '10m', memory: '32Mi' },
                limits: { cpu: '200m', memory: '128Mi' },
            },
        };
    }

    /**
     * Merges the seeded webhook routes into the volume. A route is the deploy's
     * to declare, so it has to reach an existing install on a plain `pulumi up` —
     * copying the file only when it is missing leaves an old route answering
     * forever. Routes the seed does not name survive untouched, and an unreadable
     * file is kept beside the seeded one. `alpine` has no JSON parser, so this
     * step runs in the app image.
     */
    seedRoutes(): InitContainerSpec {
        const { dataPath, image, recreateConfig, runtimeUserId, seedPath } = this.args;
        return {
            name: 'core-seed-routes',
            image,
            command: [
                '/opt/hermes/.venv/bin/python3',
                '-c',
                readScript('seed-routes.py'),
            ],
            env: {
                DATA_PATH: dataPath,
                RECREATE_CONFIG: String(recreateConfig),
                SEED_PATH: seedPath,
                USER_ID: String(runtimeUserId),
            },
            volumeMounts: [
                { mountPath: dataPath },
                { name: 'config', mountPath: seedPath, readOnly: true },
            ],
        };
    }
}

/** Scripts sit in `init/` beside the TypeScript source, so `pulumi up` runs from here. */
function readScript(name: string): string {
    return readFileSync(join(__dirname, 'init', name), 'utf8');
}
