import * as kubernetes from '@pulumi/kubernetes';
import * as pulumi from '@pulumi/pulumi';
import { Metadata } from '../metadata';

/**
 * `envSecret` as an immutable Secret plus the `envFrom` reference that reads it.
 * Shared by the application container, its sidecars and its init containers, so
 * no secret value is written inline into the pod spec.
 */
export function createEnvSecret(
    args: {
        metadata: Metadata;
        containerName?: string;
        secretData?: Record<string, pulumi.Input<string> | undefined>;
    },
    opts?: pulumi.ComponentResourceOptions,
) {
    if (!args.secretData) return undefined;
    const metadata = args.metadata.get({ component: args.containerName });
    const secret = new kubernetes.core.v1.Secret(
        `${metadata.name}-env`,
        {
            metadata: {
                ...metadata,
                name: `${metadata.name}-env`,
            },
            immutable: true,
            stringData: Object.fromEntries(
                Object.entries(args.secretData)
                    .filter(([, value]) => value !== undefined)
                    .map(([name, value]) => [name, pulumi.output(value).apply(String)]),
            ),
        },
        opts,
    );
    return [{ secretRef: { name: secret.metadata.name } }];
}
