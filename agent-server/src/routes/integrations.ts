/**
 * 集成管理路由（agent-server 侧）
 *
 *   POST /api/agent/integrations/test   测试 MCP 连接（initialize + tools/list）
 *   POST /api/agent/integrations/cache/refresh  清空集成清单缓存（配置变更后新会话立即生效）
 *
 * 集成清单的 CRUD 在 Python 后端（/api/v1/integrations，agent_integrations 表），
 * agent-server 仅负责需要 MCP SDK 能力的操作（连接测试）与缓存管理。
 */

import { Router, type Request } from 'express';
import {
  testMcpConnection,
  invalidateIntegrationsCache,
  mcpManager,
  type IntegrationConfig,
} from '../integrations.js';
import { callBackend } from '../tools/index.js';
import { config } from '../config.js';
import { requireAgentAccess } from '../gateway-access.js';

/** 从请求提取认证头（透传给后端回写测试结果） */
function extractAuthHeader(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth) return auth;
  const key = req.headers['x-api-key'];
  if (typeof key === 'string' && key) return `X-API-Key: ${key}`;
  return undefined;
}

export function createIntegrationsRouter(): Router {
  const router = Router({ caseSensitive: !!config.proxyKey, strict: !!config.proxyKey });

  // ========== 测试连接 ==========

  router.post('/test', requireAgentAccess(true), async (req, res) => {
    const body = (req.body ?? {}) as {
      name?: unknown;
      type?: unknown;
      config?: unknown;
    };

    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const type = body.type === 'http' ? 'http' : body.type === 'mcp' ? 'mcp' : undefined;
    if (!type) {
      res.status(400).json({ detail: 'type 必须为 http 或 mcp' });
      return;
    }
    const config = (body.config ?? {}) as IntegrationConfig;

    if (type === 'mcp') {
      // MCP：连接 + tools/list
      const result = await testMcpConnection(config);
      // 回写测试结果到后端注册中心（name 存在时）
      if (name) {
        try {
          await callBackend(`/api/v1/integrations/${encodeURIComponent(name)}/test-result`, extractAuthHeader(req), {
            body: {
              status: result.ok ? 'ok' : 'error',
              message: result.ok
                ? `连接成功，发现 ${result.toolCount} 个工具`
                : result.error ?? '连接失败',
              tool_count: result.toolCount,
            },
            timeoutMs: 10_000,
          });
        } catch {
          // 回写失败不影响测试结果返回
        }
      }
      // 配置变更后清缓存 + 关闭旧连接，新会话立即生效
      if (name) {
        invalidateIntegrationsCache();
        if (!result.ok) mcpManager.close(name);
      }
      res.json(result);
      return;
    }

    // HTTP：探测后端端点可达性（HEAD/GET 轻量探测，不执行业务逻辑）
    const endpoint = String(config.endpoint ?? '');
    if (!endpoint.startsWith('/')) {
      res.status(400).json({ detail: 'http 集成必须配置以 / 开头的 endpoint' });
      return;
    }
    try {
      await callBackend(endpoint, extractAuthHeader(req), { method: 'GET', timeoutMs: 10_000 });
      const result = { ok: true, toolCount: 1, tools: [], error: undefined as string | undefined };
      if (name) {
        try {
          await callBackend(`/api/v1/integrations/${encodeURIComponent(name)}/test-result`, extractAuthHeader(req), {
            body: { status: 'ok', message: '后端端点可达', tool_count: 1 },
            timeoutMs: 10_000,
          });
        } catch {
          // 回写失败不影响测试结果返回
        }
      }
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (name) {
        try {
          await callBackend(`/api/v1/integrations/${encodeURIComponent(name)}/test-result`, extractAuthHeader(req), {
            body: { status: 'error', message: message.slice(0, 500), tool_count: 0 },
            timeoutMs: 10_000,
          });
        } catch {
          // 回写失败不影响测试结果返回
        }
      }
      res.json({ ok: false, toolCount: 0, tools: [], error: message });
    }
  });

  // ========== 清空集成清单缓存 ==========

  router.post('/cache/refresh', requireAgentAccess(true), (_req, res) => {
    invalidateIntegrationsCache();
    res.json({ ok: true });
  });

  return router;
}
