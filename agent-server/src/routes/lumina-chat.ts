import type { Request, Response } from 'express';
import { logRuntimeFailure, LuminaRuntimeError } from '../lumina-metadata.js';
import {
  beginTurn,
  cancelTurn,
  commitTurn,
  createManagedSession,
  isTurnCancelled,
  type RuntimeActor,
  type RuntimeResult,
} from '../lumina-runtime.js';
import { listPiConversations, listPiMessages } from '../lumina-turn-store.js';
import { logger } from '../logger.js';
import { encodeSse, PiEventConverter, type AgentSseEvent } from '../sse.js';

function actor(req: Request, agentId: string): RuntimeActor {
  return {
    agentId,
    tenantId: req.get('X-Tenant-Id') ?? '',
    userId: req.get('X-User-Id') ?? '',
    tabs: req.get('X-Wealth-Advisor-Tabs')?.split(',') ?? [],
  };
}

function runtimeError(res: Response, error: unknown, fields: Record<string, unknown>) {
  logRuntimeFailure('http', '投顾接口请求失败', fields, error);
  const status = error instanceof LuminaRuntimeError ? error.statusCode : 503;
  const detail = status === 409 ? '会话正在生成'
    : status === 400 ? '会话 ID 格式错误'
    : status === 404 ? '会话不存在，或投顾 Prompt 尚未发布'
    : status === 403 ? '投顾 Agent 不可用或没有访问权限' : 'Lumina 投顾服务暂不可用';
  res.status(status).json({ detail: error instanceof LuminaRuntimeError ? error.userMessage ?? detail : detail });
}

export async function runLuminaChat(req: Request, res: Response, agentId: string, message: string, conversationId?: string) {
  const identity = actor(req, agentId);
  let turn;
  try {
    turn = await beginTurn(identity, message, conversationId);
  } catch (error) {
    runtimeError(res, error, { agentId, conversationId });
    return;
  }

  const { context } = turn;
  const turnFields = {
    tenantId: identity.tenantId, userId: identity.userId, agentId, conversationId: context.conversationId, turnId: context.turnId,
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });

  function write(event: AgentSseEvent) {
    if (!res.destroyed && !res.writableEnded) res.write(encodeSse(event));
  }
  write({ event: 'session', session_id: context.conversationId });

  const toolUsages: NonNullable<RuntimeResult['toolUsages']> = [];
  const result: RuntimeResult = { status: 'INTERRUPTED', answer: '', toolUsages };
  const pendingTools = new Map<string, { startedAt: number; inputChars: number }>();
  let session: Awaited<ReturnType<typeof createManagedSession>>['session'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let cancelled = res.destroyed;
  let finished = false;
  let polling = false;
  let lastStopReason: string | undefined;

  function abort() {
    if (finished || cancelled) return;
    cancelled = true;
    void session?.abort().catch((error: unknown) => {
      logger.warn('chat', '中止会话失败', { turnId: context.turnId }, error);
    });
  }
  res.on('close', abort);
  const interval = setInterval(async () => {
    if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
    if (polling || cancelled || finished) return;
    polling = true;
    try {
      if (await isTurnCancelled(identity, context)) abort();
    } catch (error) {
      if (error instanceof LuminaRuntimeError && [403, 404].includes(error.statusCode)) abort();
      // 短暂网络失败时，下次轮询继续检查远端状态。
    } finally {
      polling = false;
    }
  }, 4000);

  try {
    const built = await createManagedSession(turn);
    session = built.session;
    const converter = new PiEventConverter(built.built.toolLabels);
    unsubscribe = session.subscribe(event => {
      if (event.type === 'tool_execution_start') {
        pendingTools.set(event.toolCallId, {
          startedAt: performance.now(),
          inputChars: JSON.stringify(event.args ?? {}).length,
        });
      } else if (event.type === 'tool_execution_end') {
        const start = pendingTools.get(event.toolCallId);
        pendingTools.delete(event.toolCallId);
        if (start && toolUsages.length < 100) {
          toolUsages.push({
            name: event.toolName,
            success: !event.isError,
            durationMs: Math.min(900_000, Math.round(performance.now() - start.startedAt)),
            inputChars: start.inputChars,
            resultChars: JSON.stringify(event.result ?? '').length,
          });
        }
      }
      for (const frame of converter.convert(event)) {
        if (frame.event === 'tool_result' && frame.is_error) {
          logger.warn('chat.tool', '工具执行失败', { turnId: context.turnId, tool: frame.name, toolCallId: frame.tool_call_id, preview: frame.preview });
        }
        if (frame.event === 'error') {
          logger.warn('chat', '模型调用返回错误', { turnId: context.turnId, reason: frame.error });
        }
        if (frame.event === 'done') continue;
        if (frame.event === 'content_delta') result.answer += frame.delta;
        if (frame.event === 'message_end') {
          lastStopReason = frame.stop_reason;
          if (frame.usage && (frame.usage.total_tokens > 0 || frame.usage.input > 0 || frame.usage.output > 0)) {
            const input = Math.max(frame.usage.input, frame.usage.total_tokens - frame.usage.output);
            result.inputTokens = (result.inputTokens ?? 0) + input;
            result.outputTokens = (result.outputTokens ?? 0) + frame.usage.output;
          }
        }
        write(frame);
      }
    });
    if (!cancelled) await session.prompt(message);
    if (!cancelled && lastStopReason !== 'stop') {
      // 模型返回 error / aborted / length 等非正常结束时记录，便于排查"无回答"问题。
      logger.warn('chat', '本轮未正常结束', { ...turnFields, stopReason: lastStopReason ?? 'none' });
    }
    if (!cancelled && lastStopReason === 'stop') {
      result.status = 'COMPLETED';
      const checkpoint = { runtime: 'pi', version: 1, entries: session.sessionManager.getEntries() } as const;
      if (Buffer.byteLength(JSON.stringify(checkpoint)) <= 4 * 1024 * 1024) {
        result.checkpoint = checkpoint;
      }
    }
  } catch (error) {
    // 客户端断开后主动 abort 会令 prompt 以拒绝结束，不属于服务异常。
    if (cancelled) logger.info('chat', '客户端已断开，本轮中止', turnFields);
    else logger.error('chat', '投顾执行失败', { ...turnFields, model: turn.metadata.model }, error);
    write({ event: 'error', error: '投顾执行失败' });
  } finally {
    finished = true;
    clearInterval(interval);
    res.off('close', abort);
    unsubscribe?.();
    session?.dispose();
    if (turn.toolUsage.input || turn.toolUsage.output) {
      result.inputTokens = (result.inputTokens ?? 0) + turn.toolUsage.input;
      result.outputTokens = (result.outputTokens ?? 0) + turn.toolUsage.output;
    }
    try {
      await commitTurn(identity, context, result).catch((error: unknown) => {
        // 接收方可能已提交成功，请求重试沿用同一 turnId。
        if (!(error instanceof LuminaRuntimeError) || error.statusCode < 500) throw error;
        return commitTurn(identity, context, result);
      });
    } catch (error) {
      logger.error('chat', '本轮结果保存失败', turnFields, error);
      write({ event: 'error', error: '本轮结果保存失败' });
    }
    write({ event: 'done' });
    res.end();
  }
}

export async function stopLuminaChat(req: Request, res: Response, agentId: string, conversationId: string) {
  try {
    const stopped = await cancelTurn(actor(req, agentId), conversationId);
    res.json({ stopped });
  } catch (error) {
    runtimeError(res, error, { agentId, conversationId });
  }
}

export async function readLuminaHistory(req: Request, res: Response, agentId: string, conversationId?: string) {
  try {
    const identity = actor(req, agentId);
    res.json(conversationId
      ? await listPiMessages(identity, conversationId)
      : await listPiConversations(identity));
  } catch (error) {
    runtimeError(res, error, { agentId, conversationId });
  }
}
