import { config, createPassword } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';

/** HMAC-signed event listener for scripts and forges; cluster-only like the API port. */
const webhookPort = 8644;

/** Webhook listener and the shared HMAC secret every route falls back to. */
export class HermesWebhook {
    public readonly port = webhookPort;
    /** Shared HMAC secret for the webhook listener; every route falls back to it. */
    public readonly secret: pulumi.Output<string>;

    constructor(
        private readonly name: string,
        parent: pulumi.Resource,
    ) {
        this.secret =
            config.getSecret(name, 'webhook/secret') ??
            createPassword(parent, `${name}-webhook-secret`, { length: 48 });
    }

    /** `platforms.webhook` block in `config.yaml` so CLI and dashboard see it enabled. */
    configBlock() {
        return { enabled: true, port: webhookPort };
    }

    env(): Record<string, string> {
        return {
            // The listener reads these two from the process env; the secret stays in envSecret.
            WEBHOOK_ENABLED: 'true',
            WEBHOOK_PORT: String(webhookPort),
        };
    }

    envSecret(): Record<string, pulumi.Input<string>> {
        return {
            // One secret for the listener and every route without its own.
            WEBHOOK_SECRET: this.secret,
        };
    }

    /** Full URL of one route, as the sender configures it. */
    routeUrl(namespace: pulumi.Input<string>, route: string): pulumi.Output<string> {
        return pulumi.interpolate`http://${this.name}.${namespace}:${String(webhookPort)}/webhooks/${route}`;
    }

    /**
     * Seeded `webhook_subscriptions.json`, merged on every start by `seed-routes`
     * so dashboard-added routes survive.
     */
    subscriptions(routes: Record<string, unknown>): string {
        return JSON.stringify(routes, null, 2);
    }
}
