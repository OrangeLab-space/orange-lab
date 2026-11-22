import { config } from '@orangelab/pulumi';
import { AmdGPUOperator } from './components/amd-gpu-operator/amd-gpu-operator';
import { NodeFeatureDiscovery } from './components/nfd/nfd';
import { NvidiaGPUOperator } from './components/nvidia-gpu-operator/nvidia-gpu-operator';

const nfd = config.isEnabled('nfd') ? new NodeFeatureDiscovery('nfd') : undefined;

if (config.isEnabled('nvidia-gpu-operator')) {
    new NvidiaGPUOperator('nvidia-gpu-operator', {}, { dependsOn: nfd });
}

if (config.isEnabled('amd-gpu-operator')) {
    new AmdGPUOperator('amd-gpu-operator', { dependsOn: nfd ? [nfd] : [] });
}
