/* eslint-disable no-console */
import * as pulumi from '@pulumi/pulumi';
import type { GpuType, ImagePullPolicy } from './types';

const moduleDependencies: Record<string, string[]> = {
    data: ['cloudnative-pg', 'mariadb-operator'],
    monitoring: ['beszel', 'prometheus'],
    security: ['pocket'],
};

class Config {
    private configs: Record<string, pulumi.Config> = {};

    constructor() {
        this.processDeprecated();
    }

    private getConfig(name: string): pulumi.Config {
        return (this.configs[name] ??= new pulumi.Config(name));
    }

    public helmHistoryLimit = 5;

    public isEnabled(name: string): boolean {
        return this.getBoolean(name, 'enabled') ?? false;
    }

    public enableMonitoring() {
        const prometheusEnabled = this.getBoolean('prometheus', 'enabled') ?? false;
        const componentsEnabled =
            this.getBoolean('prometheus', 'enableComponentMonitoring') ?? false;
        return prometheusEnabled && componentsEnabled;
    }

    public requireEnabled(appName: string, dependencyName: string) {
        if (!this.isEnabled(dependencyName)) {
            throw new Error(`${appName}: missing dependency ${dependencyName}`);
        }
    }

    public get(appName: string, key: string): string | undefined {
        return this.getConfig(appName).get(key);
    }

    public getObject(appName: string, key: string): unknown {
        return this.getConfig(appName).getObject(key);
    }

    public requireObject(appName: string, key: string): unknown {
        return this.getConfig(appName).requireObject(key);
    }

    public getSecretObject<T>(
        appName: string,
        key: string,
    ): pulumi.Output<T> | undefined {
        return this.getConfig(appName).getSecretObject<T>(key);
    }

    public getStringList(appName: string, key: string): string[] | undefined {
        const value = this.getObject(appName, key);
        if (value === undefined) return undefined;
        if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
            throw new Error(`${appName}:${key} must be a YAML list of strings.`);
        }
        return (value as string[]).map(item => item.trim()).filter(Boolean);
    }

    public requireStringList(appName: string, key: string): string[] {
        const values = this.getStringList(appName, key);
        if (!values || values.length === 0) {
            throw new Error(`${appName}:${key} must contain at least one value.`);
        }
        return values;
    }

    public getCommaSeparated(appName: string, key: string): string[] | undefined {
        const value = this.get(appName, key);
        return value === undefined ? undefined : this.parseCommaSeparated(value);
    }

    public requireCommaSeparated(appName: string, key: string): string[] {
        const strings = this.parseCommaSeparated(this.require(appName, key));
        if (strings.length === 0) {
            throw new Error(`${appName}:${key} must contain at least one value.`);
        }
        return strings;
    }

    private parseCommaSeparated(value: string): string[] {
        return value
            .split(',')
            .map(item => item.trim())
            .filter(Boolean);
    }

    public require(appName: string, key: string): string {
        return this.getConfig(appName).require(key);
    }

    /**
     * The app image for the configured GPU, falling back to the default image.
     * `<app>:<gpu>/image` overrides `<app>:image` when it is configured.
     */
    public getImage(appName: string, gpu?: GpuType, component?: string): string {
        const prefix = component ? `${component}/` : '';
        const gpuImage = gpu ? this.get(appName, `${prefix}${gpu}/image`) : undefined;
        return gpuImage ?? this.require(appName, `${prefix}image`);
    }

    /**
     * Pull policy for the app's containers. Unset keeps the Kubernetes
     * default: `Always` for `latest`, `IfNotPresent` for any other tag — which
     * is wrong for a moving tag such as `main`, `stable` or `rocm`.
     */
    public getImagePullPolicy(appName: string): ImagePullPolicy | undefined {
        const policy = this.get(appName, 'imagePullPolicy');
        if (policy === undefined) return undefined;
        if (policy !== 'Always' && policy !== 'IfNotPresent') {
            throw new Error(
                `${appName}:imagePullPolicy has invalid value '${policy}'. Use Always or IfNotPresent.`,
            );
        }
        return policy;
    }

    public getSecret(appName: string, key: string): pulumi.Output<string> | undefined {
        return this.getConfig(appName).getSecret(key);
    }

    public requireSecret(appName: string, key: string): pulumi.Output<string> {
        return this.getConfig(appName).requireSecret(key);
    }

    public getNumber(appName: string, key: string): number | undefined {
        return this.getConfig(appName).getNumber(key);
    }

    public requireNumber(appName: string, key: string): number {
        return this.getConfig(appName).requireNumber(key);
    }

    public requireEnum<T extends string>(
        appName: string,
        key: string,
        allowed: readonly T[],
    ): T {
        const value = this.require(appName, key);
        if (!allowed.includes(value as T)) {
            throw new Error(
                `${appName}:${key} has invalid value '${value}'. Use one of: ${allowed.join(', ')}.`,
            );
        }
        return value as T;
    }

    public getBoolean(appName: string, key: string): boolean | undefined {
        return this.getConfig(appName).getBoolean(key);
    }

    public requireBoolean(appName: string, key: string): boolean {
        return this.getConfig(appName).requireBoolean(key);
    }

    public assertNotConfigured(appName: string, key: string, message: string) {
        if (this.get(appName, key) !== undefined) {
            throw new Error(message);
        }
    }

    private processDeprecated() {
        if (this.get('longhorn', 'backupAccessKeyId')) {
            console.warn('longhorn:backupAccessKeyId is deprecated.');
        }
        if (this.get('longhorn', 'backupAccessKeySecret')) {
            console.warn('longhorn:backupAccessKeySecret is deprecated.');
        }
        this.assertNotConfigured(
            'longhorn',
            'backupBucket',
            'longhorn:backupBucket is no longer supported. Use longhorn:backupTarget instead, e.g. pulumi config set longhorn:backupTarget s3://backup-longhorn@lab/.',
        );
        if (this.get('longhorn', 'backupBucketCreate')) {
            console.warn('longhorn:backupBucketCreate is deprecated.');
        }
        if (this.get('grafana', 'url')) {
            console.warn('grafana:url is not used anymore');
        }
        if (this.get('grafana', 'auth')) {
            console.warn('grafana:auth is not used anymore');
        }
        if (this.get('orangelab', 'storageClass-gpu')) {
            console.warn(
                'orangelab:storageClass-gpu is deprecated. Use per-app <app>:storageClass if needed.',
            );
        }
        if (this.get('orangelab', 'storageClass-large')) {
            console.warn(
                'orangelab:storageClass-large is deprecated. Use per-app <app>:storageClass if needed.',
            );
        }
        if (this.get('orangelab', 'storageClass-database')) {
            console.warn(
                'orangelab:storageClass-database is deprecated. Use per-app <app>:storageClass if needed.',
            );
        }
        if (this.get('mempool', 'db/maintenance')) {
            console.warn(
                'mempool:db/maintenance is deprecated. Use mempool:db/disableAuth instead.',
            );
        }
        this.assertNotConfigured(
            'traefik',
            'additionalCertificateDomains',
            'traefik:additionalCertificateDomains is no longer supported. Remove it: pulumi config rm traefik:additionalCertificateDomains',
        );
        if (this.get('tailscale', 'apiKey')) {
            console.warn('tailscale:apiKey is deprecated. Use tailscale OAuth instead.');
        }
        if (this.get('tailscale-operator', 'oauthClientId')) {
            console.warn(
                'tailscale-operator:oauthClientId is deprecated. Use tailscale:oauthClientId.',
            );
        }
        if (this.get('tailscale-operator', 'oauthClientSecret')) {
            console.warn(
                'tailscale-operator:oauthClientSecret is deprecated. Use tailscale:oauthClientSecret.',
            );
        }
        for (const app of [
            'bitcoin-core',
            'bitcoin-knots',
            'electrs',
            'mempool',
            'n8n',
            'rustfs',
            'beszel',
            'invokeai',
        ]) {
            if (this.get(app, 'version')) {
                console.warn(`${app}:version is deprecated. Use ${app}:image instead.`);
            }
        }
        if (this.get('n8n', 'db/imageVersion')) {
            console.warn('n8n:db/imageVersion is deprecated. Use n8n:db/image instead.');
        }
        if (this.getBoolean('automatic1111', 'enabled') !== undefined) {
            console.warn(
                'automatic1111:enabled is deprecated. automatic1111 was removed; use comfyui instead.',
            );
        }
        if (this.getBoolean('sdnext', 'enabled') !== undefined) {
            console.warn('sdnext:enabled is deprecated. sdnext was removed; use comfyui instead.');
        }
    }

    /**
     * Returns true if any component in the given module is enabled.
     */
    public isModuleEnabled(module: string): boolean {
        const deps = moduleDependencies[module];
        return deps.some(dep => this.isEnabled(dep));
    }
}

export const config = new Config();
