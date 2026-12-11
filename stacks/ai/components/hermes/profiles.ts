import { config } from '@orangelab/pulumi';

/** Profile ids Hermes accepts on disk: `hermes_constants.PROFILE_ID_RE`. */
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
