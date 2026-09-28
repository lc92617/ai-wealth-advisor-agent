/**
 * SSE 事件契约与转换器
 *
 * 前端消费方式与现有聊天接口一致：逐行解析 `data: {json}`。
 * 事件用 `event` 字段判别：
 *   session        会话确认（含 session_id，前端持久化用于多轮）
 *   message_start  助手消息开始
 *   content_delta  文本增量（Markdown 流式渲染）
 *   tool_use       工具调用开始（前端渲染工具卡片）
 *   tool_result    工具调用结束（更新卡片状态与摘要）
 *   message_end    助手消息结束（含 stop_reason / usage）
 *   error          错误（可恢复，流不一定终止）
 *   done           整个请求完成（流的最后一个事件）
 */

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';

/** 发送给前端的 SSE 事件（JSON 序列化） */
export type AgentSseEvent =
  | { event: 'session'; session_id: string }
  | { event: 'message_start' }
  | { event: 'content_delta'; delta: string }
  | {
      event: 'tool_use';
      tool_call_id: string;
      name: string;
      label: string;
      args: Record<string, unknown>;
    }
  | {
      event: 'tool_result';
      tool_call_id: string;
      name: string;
      label: string;
      is_error: boolean;
      preview: string;
    }
  | {
      event: 'message_end';
      stop_reason: string;
      usage?: { input: number; output: number; total_tokens: number };
    }
  | { event: 'error'; error: string }
  | { event: 'done' };

/** 工具结果预览最大长度 */
const PREVIEW_CHARS = 300;

/** 从工具结果中提取文本预览 */
function extractPreview(result: unknown): string {
  if (result === null || result === undefined) return '';
  try {
    const r = result as { content?: Array<{ type?: string; text?: string }> };
    if (Array.isArray(r.content)) {
      const text = r.content
        .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('\n');
      if (text) return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
    }
    const s = JSON.stringify(result);
    return s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}…` : s;
  } catch {
    return '';
  }
}

/**
 * pi AgentSessionEvent → SSE 事件转换器
 *
 * 每个请求一个实例（跟踪当前 assistant 消息的已发送文本长度，
 * message_update 携带累积消息，通过 diff 提取增量）。
 *
 * @param toolLabels 该会话的工具名 → 中文标签映射（动态工具集，随会话创建时生成）
 */
export class PiEventConverter {
  /** 当前 assistant 消息已发送的文本长度 */
  private sentTextLen = 0;
  /** done 事件是否已发出 */
  private doneSent = false;

  constructor(private readonly toolLabels: Record<string, string> = {}) {}

  /** 工具名 → 展示标签（未注册时回退为工具名本身） */
  private labelOf(toolName: string): string {
    return this.toolLabels[toolName] ?? toolName;
  }

  /** 转换一个 pi 事件为零或多个 SSE 事件 */
  convert(event: AgentSessionEvent): AgentSseEvent[] {
    switch (event.type) {
      case 'message_start': {
        if (event.message.role === 'assistant') {
          this.sentTextLen = 0;
          return [{ event: 'message_start' }];
        }
        return [];
      }

      case 'message_update': {
        if (event.message.role !== 'assistant') return [];
        const fullText = this.accumulateText(event.message.content);
        if (fullText.length > this.sentTextLen) {
          const delta = fullText.slice(this.sentTextLen);
          this.sentTextLen = fullText.length;
          return [{ event: 'content_delta', delta }];
        }
        return [];
      }

      case 'message_end': {
        if (event.message.role !== 'assistant') return [];
        const msg = event.message;
        const out: AgentSseEvent[] = [];
        if (msg.stopReason === 'error') {
          out.push({ event: 'error', error: msg.errorMessage || '模型调用失败' });
        }
        out.push({
          event: 'message_end',
          stop_reason: msg.stopReason,
          usage: msg.usage
            ? {
                input: msg.usage.input,
                output: msg.usage.output,
                total_tokens: msg.usage.totalTokens,
              }
            : undefined,
        });
        return out;
      }

      case 'tool_execution_start': {
        return [
          {
            event: 'tool_use',
            tool_call_id: event.toolCallId,
            name: event.toolName,
            label: this.labelOf(event.toolName),
            args: (event.args ?? {}) as Record<string, unknown>,
          },
        ];
      }

      case 'tool_execution_end': {
        return [
          {
            event: 'tool_result',
            tool_call_id: event.toolCallId,
            name: event.toolName,
            label: this.labelOf(event.toolName),
            is_error: Boolean(event.isError),
            preview: extractPreview(event.result),
          },
        ];
      }

      case 'agent_end': {
        // willRetry=true 表示 pi 将自动重试（瞬时错误），此时不发 done，
        // 重试轮次的 message/tool 事件继续在流上输出
        if (event.willRetry) return [];
        if (!this.doneSent) {
          this.doneSent = true;
          return [{ event: 'done' }];
        }
        return [];
      }

      default:
        // turn_start / turn_end / tool_execution_update / agent_start 等不透出
        return [];
    }
  }

  /** 标记 done 已发送（外部补发时同步状态） */
  markDoneSent(): void {
    this.doneSent = true;
  }

  /** done 是否已发送 */
  get isDoneSent(): boolean {
    return this.doneSent;
  }

  /** 拼接消息内容中的全部文本块 */
  private accumulateText(content: unknown): string {
    if (!Array.isArray(content)) return '';
    let text = '';
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: string }).type === 'text' &&
        typeof (block as { text?: string }).text === 'string'
      ) {
        text += (block as { text: string }).text;
      }
    }
    return text;
  }
}

/** SSE 帧序列化（`data: {json}\n\n`） */
export function encodeSse(event: AgentSseEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}
