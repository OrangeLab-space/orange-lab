import {
    EmptyVolumeSpec,
    InitContainerSpec,
    SidecarSpec,
    VolumeMount,
} from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';

/** A sender route the launch profile hands to a named profile. */
export interface ProfileRoute {
    /** Route suffix; `seed-profiles.sh` prefixes with `profile-` to mark ownership. */
    name: string;
    platform: string;
    /** Target Hermes profile id. */
    profile: string;
    /** Sender id in lowercase 64-char hex. */
    user_id: string;
}

/** Values the core gives every addon; an addon reads its own `config` by `appName`. */
export interface AddonContext {
    appName: string;
    dataPath: string;
    image: string;
    namespace: pulumi.Input<string>;
    parent: pulumi.Resource;
    profiles: readonly string[];
    runtimeUserId: number;
    seedPath: string;
    /** URL of a route on the core's webhook listener. */
    webhookUrl: (route: string) => pulumi.Output<string>;
}

/**
 * One optional capability of the pod: the binaries, sidecar, files, env and
 * Hermes-native seed config it needs. The core merges whatever an enabled addon
 * returns and never names an addon itself.
 */
export interface HermesAddon {
    /** Addon name, prefixed to its init container names so the pod groups them. */
    readonly name: string;
    /** Install or seed steps, given the final `plugins.enabled` list to write back. */
    initContainers?: (enabledPlugins: readonly string[]) => InitContainerSpec[];
    sidecars?: () => SidecarSpec[];
    emptyVolumes?: () => EmptyVolumeSpec[];
    volumeMounts?: () => VolumeMount[];
    env?: () => Record<string, pulumi.Input<string> | undefined>;
    envSecret?: () => Record<string, pulumi.Input<string>>;
    /**
     * Files for the read-only config volume, by ConfigMap key. A `*.env` name is
     * merged into the profile's `.env` by `seed-files.sh`.
     */
    files?: () => Record<string, pulumi.Input<string>>;
    /** Files for the same volume that carry a credential, by key. */
    secretFiles?: () => Record<string, pulumi.Input<string>>;
    platforms?: () => Record<string, unknown>;
    plugins?: () => string[];
    profileConfig?: () => pulumi.Input<Record<string, unknown>>;
    profileRoutes?: () => ProfileRoute[];
    webhookRoutes?: () => Record<string, Record<string, unknown>>;
    /** Cluster endpoints, keyed as they appear in `endpoints.cluster`. */
    endpoints?: () => Record<string, pulumi.Input<string>>;
    serviceAccountName?: () => pulumi.Input<string> | undefined;
    /** Standing instruction appended to each managed profile's `SOUL.md`. */
    soulFragment?: () => string | undefined;
}

/** Everything the enabled addons contribute, already merged by the core. */
export interface AddonValues {
    emptyVolumes: EmptyVolumeSpec[];
    endpoints: Record<string, pulumi.Input<string>>;
    env: Record<string, pulumi.Input<string> | undefined>;
    envSecret: Record<string, pulumi.Input<string>>;
    files: Record<string, pulumi.Input<string>>;
    initContainers: InitContainerSpec[];
    platforms: Record<string, unknown>;
    profileConfig: pulumi.Input<Record<string, unknown>>[];
    profileRoutes: ProfileRoute[];
    secretFiles: Record<string, pulumi.Input<string>>;
    serviceAccountName?: pulumi.Input<string>;
    sidecars: SidecarSpec[];
    soulFragments: string[];
    volumeMounts: VolumeMount[];
    webhookRoutes: Record<string, Record<string, unknown>>;
}

/** Merges every enabled addon's contributions; the core reads only this. */
export function collectAddons(
    addons: readonly HermesAddon[],
    enabledPlugins: readonly string[],
): AddonValues {
    const collect = <T>(get: (addon: HermesAddon) => T[]): T[] => addons.flatMap(get);
    const merge = <T>(parts: Record<string, T>[]): Record<string, T> =>
        Object.assign({}, ...parts) as Record<string, T>;

    return {
        emptyVolumes: collect(addon => addon.emptyVolumes?.() ?? []),
        endpoints: merge(addons.map(addon => addon.endpoints?.() ?? {})),
        env: merge(addons.map(addon => addon.env?.() ?? {})),
        envSecret: merge(addons.map(addon => addon.envSecret?.() ?? {})),
        files: merge(addons.map(addon => addon.files?.() ?? {})),
        initContainers: addons.flatMap(addon =>
            (addon.initContainers?.(enabledPlugins) ?? []).map(step => ({
                ...step,
                name: `${addon.name}-${step.name}`,
            })),
        ),
        platforms: merge(addons.map(addon => addon.platforms?.() ?? {})),
        profileConfig: collect(addon =>
            addon.profileConfig ? [addon.profileConfig()] : [],
        ),
        profileRoutes: collect(addon => addon.profileRoutes?.() ?? []),
        secretFiles: merge(addons.map(addon => addon.secretFiles?.() ?? {})),
        serviceAccountName: addons
            .find(addon => addon.serviceAccountName)
            ?.serviceAccountName?.(),
        sidecars: collect(addon => addon.sidecars?.() ?? []),
        soulFragments: collect(addon => {
            const fragment = addon.soulFragment?.();
            return fragment ? [fragment] : [];
        }),
        volumeMounts: collect(addon => addon.volumeMounts?.() ?? []),
        webhookRoutes: merge(addons.map(addon => addon.webhookRoutes?.() ?? {})),
    };
}
