/**
 * Agent 对话路由
 *
 *   POST /api/agent/chat        SSE 流式对话（多轮：携带 session_id）
 *   POST /api/agent/chat/stop   停止指定会话的生成
 *   GET  /api/agent/sessions    会话池统计
 */

import { Router, type Request } from 'express';
import {
  SessionPool,
  InvalidSessionIdError,
  SessionBusyError,
  SessionForbiddenError,
  DatabaseUnavailableError,
  type PoolEntry,
} from '../session-pool.js';
import { config } from '../config.js';
import { requireAgentAccess, standaloneOnly } from '../gateway-access.js';
import { isAbortRequested, CacheUnavailableError } from '../redis.js';
import { PiEventConverter, encodeSse } from '../sse.js';

/** 单条消息长度上限 */
const MAX_MESSAGE_CHARS = 32_000;

/** 从请求提取认证头（统一内部表示：`Bearer <jwt>` 或 `X-API-Key: <key>`） */
function extractAuthHeader(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth) return auth;
  const key = req.headers['x-api-key'];
  if (typeof key === 'string' && key) return `X-API-Key: ${key}`;
  return undefined;
}

function managedIdentity(req: Request): string | undefined {
  return config.proxyKey ? `lumina:${req.get('X-Tenant-Id')}:${req.get('X-User-Id')}` : undefined;
}

export function createAgentRouter(pool: SessionPool): Router {
  const router = Router({ caseSensitive: !!config.proxyKey, strict: !!config.proxyKey });

  // ========== SSE 流式对话 ==========

  router.post('/chat', requireAgentAccess(), async (req, res) => {
    const body = (req.body ?? {}) as { message?: unknown; session_id?: unknown };
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      res.status(400).json({ detail: 'message 不能为空' });
      return;
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      res.status(400).json({ detail: `message 过长（上限 ${MAX_MESSAGE_CHARS} 字符）` });
      return;
    }
    const sessionId = typeof body.session_id === 'string' && body.session_id ? body.session_id : undefined;
    const authHeader = extractAuthHeader(req);

    // 获取/创建会话（SSE 开始前完成校验，错误以 JSON 返回）
    let entry: PoolEntry;
    try {
      entry = await pool.acquire(sessionId, authHeader, managedIdentity(req));
    } catch (err) {
      if (err instanceof SessionBusyError) {
        res.status(409).json({ detail: err.message });
        return;
      }
      if (err instanceof SessionForbiddenError) {
        res.status(403).json({ detail: err.message });
        return;
      }
      if (err instanceof InvalidSessionIdError) {
        res.status(400).json({ detail: err.message });
        return;
      }
      if (err instanceof DatabaseUnavailableError) {
        // 无状态架构强依赖会话持久化数据库
        res.status(503).json({ detail: err.message });
        return;
      }
      if (err instanceof CacheUnavailableError) {
        // 无状态架构强依赖 Redis（热缓存与分布式锁）
        res.status(503).json({ detail: err.message });
        return;
      }
      console.error('[chat] 会话获取失败:', err instanceof Error ? err.message : err);
      res.status(500).json({ detail: '会话创建失败，请检查 agent-server 配置' });
      return;
    }

    // SSE 响应头（X-Accel-Buffering 禁用 nginx 缓冲）
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const write = (data: string): boolean => {
      if (res.writableEnded || res.destroyed) return false;
      res.write(data);
      return true;
    };

    // 首个事件：会话确认（前端持久化 session_id 用于后续多轮）
    write(encodeSse({ event: 'session', session_id: entry.sessionId }));

    const converter = new PiEventConverter(entry.toolLabels);
    const unsubscribe = entry.session.subscribe((ev) => {
      for (const sse of converter.convert(ev)) {
        write(encodeSse(sse));
      }
    });

    // SSE 保活注释行（长工具调用期间防代理超时；前端按行解析时自动忽略）；
    // 同时轮询跨节点中止标志（其他节点的 stop 请求置位后 15 秒内生效）
    const keepAlive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
      if (!finished) {
        isAbortRequested(entry.sessionId)
          .then((requested) => {
            if (requested && !finished) {
              entry.session.abort().catch(() => {});
            }
          })
          .catch(() => {
            // DB 异常时跳过本次轮询，保活不受影响
          });
      }
    }, 15_000);

    let finished = false;

    // 客户端断开连接 → 中断当前生成
    req.on('close', () => {
      if (!finished) {
        entry.session.abort().catch(() => {});
      }
    });

    const startedAt = Date.now();
    try {
      await entry.session.prompt(message);
    } catch (err) {
      write(encodeSse({ event: 'error', error: err instanceof Error ? err.message : String(err) }));
    } finally {
      finished = true;
      clearInterval(keepAlive);
      unsubscribe();
      // agent_end 未触发（prompt 异常）时补发 done，保证流完整闭合
      if (!converter.isDoneSent) {
        converter.markDoneSent();
        write(encodeSse({ event: 'done' }));
      }
      pool.release(entry.sessionId).catch(() => {});
      console.log(
        `[chat] session=${entry.sessionId} 耗时=${Date.now() - startedAt}ms 第${entry.promptCount}轮`,
      );
      res.end();
    }
  });

  // ========== 停止生成 ==========

  router.post('/chat/stop', requireAgentAccess(), async (req, res) => {
    const body = (req.body ?? {}) as { session_id?: unknown };
    if (typeof body.session_id !== 'string' || !body.session_id.trim()) {
      res.status(400).json({ detail: 'session_id 不能为空' });
      return;
    }
    const stopped = await pool.abort(body.session_id.trim(), managedIdentity(req));
    res.json({ stopped });
  });

  // ========== 会话统计 ==========

  router.get('/sessions', standaloneOnly, (_req, res) => {
    res.json(pool.stats());
  });

  return router;
}
