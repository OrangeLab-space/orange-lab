import { config, toHexPubkey } from '@orangelab/pulumi';
import { ProfileRoute } from '../../addon';

/**
 * `<app>:marmot/npubs` maps a named profile to the sender npub (or 64-char hex)
 * that profile answers. Translated into `gateway.profile_routes` entries for the
 * launch profile's shared connector. Only called while Marmot is enabled, so
 * disabling Marmot does not break config.
 */
export function getMarmotProfileRoutes(
    appName: string,
    profiles: readonly string[],
): ProfileRoute[] {
    const raw = config.getObject(appName, 'marmot/npubs');
    if (raw === undefined) return [];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error(`${appName}:marmot/npubs must be a map of profile: npub.`);
    }

    const routes: ProfileRoute[] = [];
    const routed = new Map<string, string>();
    for (const [profile, value] of Object.entries(raw)) {
        if (!profiles.includes(profile)) {
            throw new Error(
                `${appName}:marmot/npubs '${profile}' is not listed in ${appName}:profiles.`,
            );
        }
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error(
                `${appName}:marmot/npubs.${profile} must be an npub or 64-char hex string.`,
            );
        }
        const userId = toHexPubkey(value.trim(), `${appName}:marmot/npubs.${profile}`);
        const duplicate = routed.get(userId);
        if (duplicate) {
            throw new Error(
                `${appName}:marmot/npubs: '${profile}' and '${duplicate}' route the same sender.`,
            );
        }
        routed.set(userId, profile);
        routes.push({ name: profile, platform: 'marmot', profile, user_id: userId });
    }
    return routes;
}
