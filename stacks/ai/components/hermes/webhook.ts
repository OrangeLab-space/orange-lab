import { config, createPassword } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';

/** HMAC-signed event listener for scripts and forges; cluster-only like the API port. */
const webhookPort = 8644;
/** The one route seeded into the deployment: Forgejo issue and pull request comments. */
const webhookRoute = 'forgejo';

/** Webhook listener, shared HMAC secret, and seeded Forgejo comment route. */
export class HermesWebhook {
    public readonly port = webhookPort;
    /** Shared HMAC secret for the webhook listener; every route falls back to it. */
    public readonly secret: pulumi.Output<string>;
    /**
     * The forge account the agent posts as: the route filter drops its own
     * comments (anti-loop) and `init/forgejo.py` matches threads or `@<login>`.
     */
    public readonly agentLogin: string;
    private readonly forgejoToken?: pulumi.Output<string>;

    constructor(
        private readonly name: string,
        parent: pulumi.Resource,
    ) {
        this.agentLogin = config.get(name, 'forgejo/agentLogin') ?? 'agent';
        this.forgejoToken = config.getSecret(name, 'FORGEJO_TOKEN');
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

    secretFiles(): Record<string, pulumi.Input<string>> {
        return this.forgejoToken
            ? {
                  'forgejo.env': pulumi.interpolate`FORGEJO_TOKEN=${this.forgejoToken}\n`,
              }
            : {};
    }

    /** Full route URL for Forgejo's webhook settings. */
    endpointUrl(namespace: pulumi.Input<string>): pulumi.Output<string> {
        return pulumi.interpolate`http://${this.name}.${namespace}:${String(webhookPort)}/webhooks/${webhookRoute}`;
    }

    /**
     * Seeded `webhook_subscriptions.json`, merged on every start by `seed-routes`
     * so dashboard-added routes survive. Names no secret so Hermes falls back to
     * `WEBHOOK_SECRET` and the value never lands in the ConfigMap.
     */
    subscriptions(hasMarmot: boolean): string {
        const homeChannel = config.get(this.name, 'marmot/homeChannel');
        const deliverToChat = hasMarmot && homeChannel !== undefined;
        return JSON.stringify(
            {
                [webhookRoute]: {
                    description:
                        'Comment or review on a pull request or issue in a Forgejo repository that posts here',
                    events: [
                        'issue_comment',
                        'pull_request_comment',
                        'pull_request_review_comment',
                        'pull_request_review_approved',
                        'pull_request_review_rejected',
                    ],
                    profile: 'default',
                    // The reply the agent posts fires the same event; drop it to prevent loops.
                    filters: [
                        { field: 'payload.sender.login', not_equals: this.agentLogin },
                    ],
                    script: 'forgejo.py',
                    // Repo workflow tools only; nothing that outlives the turn behind an untrusted payload.
                    toolsets: ['terminal', 'file', 'web'],
                    prompt: buildWebhookPrompt(),
                    deliver: deliverToChat ? 'marmot' : 'log',
                    ...(deliverToChat ? { deliver_extra: { chat_id: homeChannel } } : {}),
                },
            },
            null,
            2,
        );
    }
}

/**
 * Prompt for the `forgejo` route. Fields come from `init/forgejo.py`,
 * which flattens every comment event into one shape; braces are Hermes template
 * references, so the text carries no literal ones.
 */
function buildWebhookPrompt(): string {
    return [
        'A {kind} landed on {repo}#{number} — {title}',
        '',
        'From: {author}',
        'Thread: {url}',
        '',
        '{body}',
        '',
        'You are the cluster operator agent. Read before you answer:',
        '- Pull the description, the thread and any diff over the API of the',
        '  instance in Thread (token in $FORGEJO_TOKEN).',
        '- If the comment asks for a change, make it on the pull request branch and',
        '  push; on a plain issue, open a branch and a pull request, link it in the',
        '  reply, and say what you changed and what you verified.',
        '- Reply in the thread: POST /api/v1/repos/{repo}/issues/{number}/comments',
        '  with a JSON body of "body". Never push to a branch the comment did not',
        '  ask about, and never merge.',
        '- End with one or two lines on what you did; that text is what reaches the chat.',
    ].join('\n');
}
