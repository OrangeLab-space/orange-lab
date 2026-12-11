import { config, InitContainerSpec } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AddonContext, HermesAddon } from '../../addon';

/** The one route the deployment seeds: Forgejo issue and pull request comments. */
const route = 'forgejo';

/**
 * Forgejo comments reach the agent through the core's webhook listener. The
 * token and the account it posts as are the whole configuration; the route
 * delivers its reply to Marmot's home channel while that connector is enabled.
 */
export class Forgejo implements HermesAddon {
    private readonly token?: pulumi.Output<string>;
    private readonly agentLogin: string;

    constructor(private readonly ctx: AddonContext) {
        this.token = config.getSecret(ctx.appName, 'FORGEJO_TOKEN');
        this.agentLogin = config.get(ctx.appName, 'forgejo/agentLogin') ?? 'agent';
    }

    /** The gateway resolves a route script from the volume, so seed it there. */
    initContainers(): InitContainerSpec[] {
        if (!this.token) return [];
        const { dataPath, runtimeUserId, seedPath } = this.ctx;
        return [
            {
                name: 'seed-forgejo',
                image: 'alpine:3.24',
                command: [
                    'sh',
                    '-c',
                    readFileSync(join(__dirname, 'seed-forgejo.sh'), 'utf8'),
                ],
                env: {
                    DATA_PATH: dataPath,
                    SEED_PATH: seedPath,
                    USER_ID: String(runtimeUserId),
                },
                volumeMounts: [
                    { mountPath: dataPath },
                    { name: 'config', mountPath: seedPath, readOnly: true },
                ],
            },
        ];
    }

    /** Enabled only while a token is configured: without one, a reply cannot post. */
    env(): Record<string, pulumi.Input<string> | undefined> {
        return this.token ? { FORGEJO_AGENT_LOGIN: this.agentLogin } : {};
    }

    secretFiles(): Record<string, pulumi.Input<string>> {
        const token = this.token;
        if (!token) return {};
        return { 'forgejo.env': pulumi.interpolate`FORGEJO_TOKEN=${token}\n` };
    }

    files(): Record<string, pulumi.Input<string>> {
        if (!this.token) return {};
        return { 'forgejo.py': readFileSync(join(__dirname, 'forgejo.py'), 'utf8') };
    }

    /**
     * Seeded route, merged on every start by `seed-routes` so dashboard-added
     * routes survive. Names no secret so Hermes falls back to `WEBHOOK_SECRET`.
     */
    webhookRoutes(): Record<string, Record<string, unknown>> {
        if (!this.token) return {};
        const homeChannel = config.get(this.ctx.appName, 'marmot/homeChannel');
        const deliverToChat =
            config.requireBoolean(this.ctx.appName, 'marmot/enabled') &&
            homeChannel !== undefined;
        return {
            [route]: {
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
                filters: [{ field: 'payload.sender.login', not_equals: this.agentLogin }],
                script: 'forgejo.py',
                // Repo workflow tools only; nothing that outlives the turn behind an untrusted payload.
                toolsets: ['terminal', 'file', 'web'],
                prompt: buildWebhookPrompt(),
                deliver: deliverToChat ? 'marmot' : 'log',
                ...(deliverToChat ? { deliver_extra: { chat_id: homeChannel } } : {}),
            },
        };
    }

    /** Full route URL for Forgejo's webhook settings. */
    endpoints(): Record<string, pulumi.Input<string>> {
        if (!this.token) return {};
        return { [`${this.ctx.appName}-webhook`]: this.ctx.webhookUrl(route) };
    }
}

/**
 * Prompt for the `forgejo` route. Fields come from `forgejo.py`, which flattens
 * every comment event into one shape; braces are Hermes template references, so
 * the text carries no literal ones.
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
