import { SessionManager } from '@earendil-works/pi-coding-agent';
import { logger } from './logger.js';
import { buildLuminaTools } from './lumina-tools.js';
import { loadMetadata, modelKey } from './lumina-metadata.js';
import { createWealthAgentSession, resolveWealthModel } from './pi-session.js';
import { openConversationTurn, type RuntimeActor } from './lumina-turn-store.js';

export { LuminaRuntimeError } from './lumina-metadata.js';
export { cancelTurn, commitTurn, isTurnCancelled, type RuntimeActor, type RuntimeResult } from './lumina-turn-store.js';

export async function beginTurn(actor: RuntimeActor, message: string, conversationId?: string) {
  const metadata = await loadMetadata(actor.tenantId, actor.agentId);
  const apiKey = modelKey(metadata);
  const resolved = await resolveWealthModel({ ...metadata, apiKey });
  const toolUsage = { input: 0, output: 0 };
  const tools = buildLuminaTools(metadata.tools, metadata.toolPrompts, actor.tabs ?? [], async (systemPrompt, task, signal) => {
    const answer = await resolved.runtime.completeSimple(resolved.model, {
      systemPrompt, messages: [{ role: 'user', content: task, timestamp: Date.now() }],
    }, { signal });
    toolUsage.input += Math.max(answer.usage.input, answer.usage.totalTokens - answer.usage.output);
    toolUsage.output += answer.usage.output;
    if (answer.stopReason === 'error' || answer.stopReason === 'aborted') {
      logger.warn('tool.llm', '工具内模型调用失败', { stopReason: answer.stopReason, reason: answer.errorMessage });
      throw new Error('工具模型调用失败');
    }
    return answer.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  });
  const context = await openConversationTurn(actor, message, metadata, tools.toolNames, conversationId);
  return { context, metadata, resolved, toolUsage, tools };
}

type ManagedTurn = Awaited<ReturnType<typeof beginTurn>>;

const TIME_ZONE = 'Asia/Shanghai';

/** 生成当前时间锚点（精确到时分秒），避免模型在回答相对时间问题时凭记忆猜测。 */
export function currentTimeSection(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', weekday: 'long',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  const stamp = `${value('year')}-${value('month')}-${value('day')} ${value('hour')}:${value('minute')}:${value('second')}`;
  return `\n\n## 时间基准\n当前时间：${stamp}（${value('weekday')}，${TIME_ZONE} / UTC+8）。涉及「今天」「现在」「最新」「近期」等相对时间的问题，以此时间为准，不要凭记忆猜测。`;
}

export function createManagedSession({ context, metadata, resolved, tools }: ManagedTurn) {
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
    prompt: metadata.prompt + toolSection + memorySection + currentTimeSection(),
    resolved,
    tools,
  });
}
