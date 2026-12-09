/**
 * agent-server 入口
 *
 * Express HTTP 服务：
 *   GET  /api/agent/health    健康检查（含 pi 运行时与后端连通状态）
 *   POST /api/agent/chat      SSE 流式对话（多轮，携带 session_id）
 *   POST /api/agent/chat/stop 停止指定会话的生成
 *   GET  /api/agent/sessions  会话池统计
 *   POST /api/agent/integrations/test          测试集成连接（MCP/HTTP）
 *   POST /api/agent/integrations/cache/refresh 清空集成清单缓存
 */

import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { getModelRuntime, resolveModel } from './pi-session.js';
import { SessionPool } from './session-pool.js';
import { createAgentRouter } from './routes/chat.js';
import { createIntegrationsRouter } from './routes/integrations.js';
import { mcpManager } from './integrations.js';
import { checkDbConnection, closePool, ensureTables } from './db.js';
import { checkRedisConnection, closeRedis } from './redis.js';

const app = express();
app.use((req, res, next) => {
  if (!config.proxyKey || (req.method === 'GET' && req.path === '/api/agent/health')) {
    next();
    return;
  }
  const expected = Buffer.from(config.proxyKey);
  const supplied = Buffer.from(req.get('X-Wealth-Advisor-Proxy-Key') ?? '');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)
      || !/^\d+$/.test(req.get('X-Tenant-Id') ?? '') || !/^[1-9]\d*$/.test(req.get('X-User-Id') ?? '')) {
    res.sendStatus(403);
    return;
  }
  next();
});
app.use(express.json({ limit: '1mb' }));

// CORS（与 Python 后端 CORS_ORIGINS 逻辑一致）
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (config.corsOrigins.length === 0 || config.corsOrigins.includes(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key');
  }
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

// ========== 健康检查 ==========

interface HealthStatus {
  status: 'ok' | 'degraded' | 'error';
  service: string;
  piRuntime: boolean;
  modelResolved: boolean;
  backendReachable: boolean;
  dbReachable: boolean;
  redisReachable: boolean;
  llmConfigured: boolean;
  timestamp: string;
}

app.get('/api/agent/health', async (_req, res) => {
  const status: HealthStatus = {
    status: 'error',
    service: 'agent-server',
    piRuntime: false,
    modelResolved: false,
    backendReachable: false,
    dbReachable: false,
    redisReachable: false,
    llmConfigured: Boolean(config.llmApiKey),
    timestamp: new Date().toISOString(),
  };

  // pi 运行时与模型解析
  try {
    await getModelRuntime();
    status.piRuntime = true;
    await resolveModel();
    status.modelResolved = true;
  } catch (err) {
    console.error('[health] pi 运行时初始化失败:', err instanceof Error ? err.message : err);
  }

  // 后端连通性（2 秒超时，不阻塞健康检查太久）
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res2 = await fetch(`${config.backendUrl}/`, { signal: controller.signal });
    clearTimeout(timer);
    status.backendReachable = res2.ok;
  } catch {
    // 后端不可达时降级标记
  }

  // 会话持久化数据库连通性（无状态架构强依赖：不可达 → error）
  status.dbReachable = await checkDbConnection();

  // Redis 连通性（热缓存与分布式锁强依赖：不可达 → error）
  status.redisReachable = await checkRedisConnection();

  // DB / Redis 任一不可达 = error（chat 将 503）；均可达但后端不可达 = degraded
  if (!status.dbReachable || !status.redisReachable) {
    status.status = 'error';
  } else if (status.piRuntime && status.modelResolved) {
    status.status = status.backendReachable ? 'ok' : 'degraded';
  } else {
    status.status = 'error';
  }

  res.status(status.status === 'error' ? 503 : 200).json(status);
});

// ========== Agent 对话路由（SSE / 停止 / 会话统计） ==========

const pool = new SessionPool();
app.use('/api/agent', createAgentRouter(pool));

// ========== 集成管理路由（连接测试 / 缓存刷新） ==========

app.use('/api/agent/integrations', createIntegrationsRouter());

// ========== 启动 ==========

async function main() {
  // 会话持久化数据库初始化（幂等建表；无状态架构强依赖，失败则退出）
  try {
    await ensureTables();
    console.log(
      `[agent-server] db: ${config.obHost}:${config.obPort}/${config.obDatabase}（表结构就绪）`,
    );
  } catch (err) {
    console.error(
      '[agent-server] 数据库初始化失败（无状态部署强依赖会话持久化，请检查 OB_* 配置）:',
      err instanceof Error ? err.message : err,
    );
    process.exit(1);
  }

  // Redis 探活（热缓存与分布式锁强依赖，失败则退出）
  if (!(await checkRedisConnection())) {
    console.error(
      '[agent-server] Redis 连接失败（会话热缓存与分布式锁强依赖，请检查 REDIS_URL 配置）:',
      config.redisUrl,
    );
    process.exit(1);
  }
  console.log(`[agent-server] redis: ${config.redisUrl}（热缓存与分布式锁就绪）`);

  const server = app.listen(config.port, () => {
    console.log(`[agent-server] listening on :${config.port}`);
    console.log(`[agent-server] backend: ${config.backendUrl}`);
    console.log(`[agent-server] model: ${config.llmModelName} @ ${config.llmBaseUrl}`);
    console.log(`[agent-server] node: ${config.nodeId}（跨节点锁归属）`);
    if (!config.llmApiKey) {
      console.warn('[agent-server] LLM_API_KEY 未配置，agent 将无法调用模型');
    }
  });

  // 优雅退出
  function shutdown() {
    console.log('[agent-server] shutting down...');
    pool.dispose();
    mcpManager.closeAll();
    server.close(() => {
      closePool()
        .finally(() => closeRedis())
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 5000).unref();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[agent-server] 启动失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
