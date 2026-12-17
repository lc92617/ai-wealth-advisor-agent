import { SessionManager } from '@earendil-works/pi-coding-agent';
import { buildToolsFromIntegrations } from './integrations.js';
import { loadMetadata, modelKey } from './lumina-metadata.js';
import { createWealthAgentSession } from './pi-session.js';
import { openConversationTurn, type RuntimeActor } from './lumina-turn-store.js';

export { LuminaRuntimeError } from './lumina-metadata.js';
export { cancelTurn, commitTurn, isTurnCancelled, type RuntimeActor, type RuntimeResult } from './lumina-turn-store.js';

export async function beginTurn(actor: RuntimeActor, message: string, conversationId?: string) {
  const metadata = await loadMetadata(actor.tenantId);
  const apiKey = modelKey(metadata.providerId);
  const tools = await buildToolsFromIntegrations(() => actor.authorization, metadata.allowedTools);
  const context = await openConversationTurn(actor, message, metadata, tools.toolNames, conversationId);
  return { context, metadata, apiKey, tools };
}

type ManagedTurn = Awaited<ReturnType<typeof beginTurn>>;

export function createManagedSession({ context, metadata, apiKey, tools }: ManagedTurn) {
  const sessionManager = SessionManager.inMemory(process.cwd(), undefined, context.checkpoint?.entries);
  for (const item of context.history) {
    if (item.role === 'user') {
      sessionManager.appendMessage({ role: 'user', content: item.content, timestamp: Date.now() });
    } else if (item.content) {
      sessionManager.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: item.content }],
        api: 'openai-completions',
        provider: `lumina-${metadata.providerId}`,
        model: metadata.model,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      });
    }
  }
  const toolSection = tools.toolDescriptions.length ? '\n\n本轮可用工具：\n' + tools.toolDescriptions.join('\n') : '';
  const memorySection = context.memories.length ? '\n\n以下是历史偏好供参考：\n' + context.memories.join('\n') : '';
  return createWealthAgentSession({
    sessionManager,
    prompt: metadata.prompt + toolSection + memorySection,
    model: metadata.model,
    baseUrl: metadata.baseUrl,
    providerId: metadata.providerId,
    parameters: metadata.parameters,
    apiKey,
    tools,
  });
}
