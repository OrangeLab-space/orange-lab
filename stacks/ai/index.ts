import { config, mergeEndpointExports } from '@orangelab/pulumi';
import { Agentgateway } from './components/agentgateway/agentgateway';
import { ComfyUI, ComfyUIConnection } from './components/comfyui/comfyui';
import { Hermes } from './components/hermes/hermes';
import { getHermesProfiles } from './components/hermes/profiles';
import { InvokeAi } from './components/invokeai/invokeai';
import { KubeAi } from './components/kubeai/kubeai';
import { N8n } from './components/n8n/n8n';
import { Ollama } from './components/ollama/ollama';
import { OpenWebUI } from './components/open-webui/open-webui';
import { Speaches } from './components/speaches/speaches';

const ollama = config.isEnabled('ollama') ? new Ollama('ollama') : undefined;

const speaches = config.isEnabled('speaches') ? new Speaches('speaches') : undefined;

const hermesProfiles = config.isEnabled('hermes') ? getHermesProfiles() : [];

const agentgateway = config.isEnabled('agentgateway')
    ? new Agentgateway('agentgateway', {
          // agentgateway is the only client of the agent's API server, so it mints
          // the credential both sides use and hands a copy to `hermes` below.
          generatedProviderKeys: config.isEnabled('hermes')
              ? ['hermes', ...hermesProfiles]
              : [],
      })
    : undefined;

const comfyui = config.isEnabled('comfyui') ? new ComfyUI('comfyui') : undefined;

function getImageGeneration(): ComfyUIConnection | undefined {
    if (!comfyui || comfyui.app.storageOnly) return undefined;
    return {
        model: comfyui.model,
        url: comfyui.app.network.clusterEndpoints.comfyui,
    };
}

function getSpeech() {
    if (!speaches || speaches.app.storageOnly) return undefined;
    return {
        sttModel: speaches.sttModel,
        ttsModel: speaches.ttsModel,
        ttsVoice: speaches.ttsVoice,
        url: speaches.apiUrl,
    };
}

const kubeAI = config.isEnabled('kubeai') ? new KubeAi('kubeai') : undefined;

const openWebUI = config.isEnabled('open-webui')
    ? new OpenWebUI(
          'open-webui',
          {
              agentgatewayApiKey: agentgateway?.apiKeys['open-webui'],
              agentgatewayUrl: agentgateway?.apiUrl,
              imageGeneration: getImageGeneration(),
              ollamaUrl: ollama?.serviceUrl,
              speech: getSpeech(),
          },
          {
              dependsOn: [agentgateway, ollama, speaches, comfyui].filter(
                  x => x !== undefined,
              ),
          },
      )
    : undefined;

const invokeAi = config.isEnabled('invokeai') ? new InvokeAi('invokeai') : undefined;

const n8n = config.isEnabled('n8n')
    ? new N8n('n8n', { ollamaUrl: ollama?.serviceUrl })
    : undefined;

const hermes = config.isEnabled('hermes')
    ? new Hermes(
          'hermes',
          {
              agentgatewayApiKey: agentgateway?.apiKeys.hermes,
              agentgatewayUrl: agentgateway?.apiUrl,
              apiServerKey: agentgateway?.providerApiKeys.hermes,
              apiServerProfileKeys: agentgateway
                  ? Object.fromEntries(
                        hermesProfiles.map(profile => [
                            profile,
                            agentgateway.providerApiKeys[profile],
                        ]),
                    )
                  : undefined,
              imageGeneration: getImageGeneration(),
              speech: getSpeech(),
          },
          {
              dependsOn: [agentgateway, speaches, comfyui].filter(x => x !== undefined),
          },
      )
    : undefined;

export const endpoints = mergeEndpointExports(
    agentgateway,
    comfyui,
    hermes,
    invokeAi,
    kubeAI,
    ollama,
    openWebUI,
    speaches,
    n8n,
);

export const apps = {
    agentgateway: agentgateway
        ? {
              ...agentgateway.links,
              apiKeys: agentgateway.apiKeys,
          }
        : undefined,
    'open-webui': openWebUI
        ? {
              secretKey: openWebUI.secretKey,
          }
        : undefined,
    n8n: n8n
        ? {
              encryptionKey: n8n.encryptionKey,
              db: n8n.postgresConfig,
          }
        : undefined,
    hermes: hermes
        ? {
              apiServerKey: hermes.apiServerKey,
              apiUrl: hermes.apiUrl,
              dashboardPassword: hermes.dashboardPassword,
              webhookSecret: hermes.webhookSecret,
          }
        : undefined,
    speaches: speaches
        ? {
              apiUrl: speaches.apiUrl,
              sttModel: speaches.sttModel,
              ttsModel: speaches.ttsModel,
              ttsVoice: speaches.ttsVoice,
          }
        : undefined,
};
