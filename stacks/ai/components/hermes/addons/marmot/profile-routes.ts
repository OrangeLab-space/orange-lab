import { config, toHexPubkey } from '@orangelab/pulumi';
import { ProfileRoute } from '../../addon';

/**
 * `<app>:marmot/npubs` entries (`profile=npub1…` or 64-char hex) translated into
 * `gateway.profile_routes` entries for the launch profile's shared connector.
 * Only called while Marmot is enabled, so disabling Marmot does not break config.
 */
export function getMarmotProfileRoutes(
    appName: string,
    profiles: readonly string[],
): ProfileRoute[] {
    const raw = config.getObject(appName, 'marmot/npubs');
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
        throw new Error(
            `${appName}:marmot/npubs must be a list of 'profile=npub' entries.`,
        );
    }

    const routes: ProfileRoute[] = [];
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
