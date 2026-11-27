import { config, toHexPubkey } from '@orangelab/pulumi';

/** Profile ids Hermes accepts on disk: `hermes_constants.PROFILE_ID_RE`. */
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface MarmotProfileRoute {
    /** Route suffix; `seed-profiles.py` prefixes with `profile-` to mark ownership. */
    name: string;
    platform: 'marmot';
    /** Target Hermes profile id. */
    profile: string;
    /** Sender pubkey in lowercase 64-char hex. */
    user_id: string;
}

/**
 * Validated profile ids from `<app>:profiles` (comma-separated). Names are
 * validated here rather than at create time, so a typo fails the preview instead
 * of pod start.
 */
export function getHermesProfiles(appName = 'hermes'): string[] {
    const profiles: string[] = [];
    for (const name of config.getCommaSeparated(appName, 'profiles') ?? []) {
        if (!PROFILE_ID.test(name)) {
            throw new Error(
                `${appName}:profiles: '${name}' is not a profile id (lowercase letters, digits, '-' or '_', up to 64).`,
            );
        }
        if (name === 'default' || name === appName) {
            throw new Error(
                `${appName}:profiles: '${name}' is reserved for the launch profile and cannot be listed.`,
            );
        }
        if (profiles.includes(name)) {
            throw new Error(`${appName}:profiles lists '${name}' twice.`);
        }
        profiles.push(name);
    }
    return profiles;
}

/**
 * `<app>:marmot/npubs` entries (`profile=npub1…` or 64-char hex) translated into
 * `gateway.profile_routes` entries for the launch profile's shared connector.
 * Only called while Marmot is enabled, so disabling Marmot does not break config.
 */
export function getMarmotProfileRoutes(
    appName: string,
    profiles: readonly string[],
): MarmotProfileRoute[] {
    const raw = config.getObject(appName, 'marmot/npubs');
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
        throw new Error(
            `${appName}:marmot/npubs must be a list of 'profile=npub' entries.`,
        );
    }

    const routes: MarmotProfileRoute[] = [];
    const counts = new Map<string, number>();
    for (const entry of raw) {
        if (typeof entry !== 'string') {
            throw new Error(
                `${appName}:marmot/npubs entries must be 'profile=npub' strings.`,
            );
        }
        const separator = entry.indexOf('=');
        const profile = separator === -1 ? '' : entry.slice(0, separator).trim();
        const npub = separator === -1 ? '' : entry.slice(separator + 1).trim();
        if (!profile || !npub) {
            throw new Error(
                `${appName}:marmot/npubs '${entry}': expected 'profile=npub'.`,
            );
        }
        if (!profiles.includes(profile)) {
            throw new Error(
                `${appName}:marmot/npubs '${entry}': '${profile}' is not listed in ${appName}:profiles.`,
            );
        }
        const userId = toHexPubkey(npub, `${appName}:marmot/npubs ${profile}`);
        const duplicate = routes.find(route => route.user_id === userId);
        if (duplicate) {
            throw new Error(
                `${appName}:marmot/npubs: '${profile}' and '${duplicate.profile}' route the same sender.`,
            );
        }
        const count = (counts.get(profile) ?? 0) + 1;
        counts.set(profile, count);
        routes.push({
            name: count === 1 ? profile : `${profile}-${String(count)}`,
            platform: 'marmot',
            profile,
            user_id: userId,
        });
    }
    return routes;
}
