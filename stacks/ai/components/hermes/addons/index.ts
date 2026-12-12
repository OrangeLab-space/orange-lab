import { config } from '@orangelab/pulumi';
import { ComfyUIConnection } from '../../comfyui/comfyui';
import { AddonContext, HermesAddon } from '../addon';
import { Buzz } from './buzz/buzz';
import { ClusterAccess } from './cluster/cluster';
import { ComfyUi } from './comfyui/comfyui';
import { Forgejo } from './forgejo/forgejo';
import { Github } from './github/github';
import { Marmot } from './marmot/marmot';

export interface AddonArgs {
    /** ComfyUI endpoint from the `comfyui` stack; absent leaves the backend out. */
    imageGeneration?: ComfyUIConnection;
}

/**
 * The enabled addons, in the order their values reach the pod. Cluster access is
 * on by default (`cluster/enabled`); the rest are opt-in via `<name>/enabled`.
 */
export function buildAddons(ctx: AddonContext, args: AddonArgs): HermesAddon[] {
    return [
        new ClusterAccess(ctx),
        ...(config.requireBoolean(ctx.appName, 'github/enabled')
            ? [new Github(ctx)]
            : []),
        ...(config.requireBoolean(ctx.appName, 'forgejo/enabled')
            ? [new Forgejo(ctx)]
            : []),
        ...(config.requireBoolean(ctx.appName, 'marmot/enabled')
            ? [new Marmot(ctx)]
            : []),
        ...(config.requireBoolean(ctx.appName, 'buzz/enabled') ? [new Buzz(ctx)] : []),
        ...(args.imageGeneration ? [new ComfyUi(ctx, args.imageGeneration)] : []),
    ];
}
