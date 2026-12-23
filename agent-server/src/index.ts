import express, { type NextFunction, type Request, type Response } from 'express';
import { internalHealthOnly, verifyGatewayIdentity } from './gateway-access.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { getModelRuntime } from './pi-session.js';
import { checkLuminaDatabase, closeLuminaPool } from './lumina-metadata.js';
import { createAgentRouter } from './routes/chat.js';

const app = express();
app.use(verifyGatewayIdentity);
app.use(express.json({ limit: '1mb' }));

let lastHealth: 'ok' | 'error' | undefined;
app.get('/api/agent/health', internalHealthOnly, async (_req, res) => {
  const [piRuntime, dbReachable] = await Promise.all([
    getModelRuntime().then(() => true).catch((error: unknown) => {
      logger.warn('health', 'Pi 模型运行时初始化失败', {}, error);
      return false;
    }),
    checkLuminaDatabase(),
  ]);
  const status = piRuntime && dbReachable ? 'ok' : 'error';
  // 健康检查由容器周期性探测，仅在状态发生变化时记录，避免刷屏。
  if (status !== lastHealth) {
    lastHealth = status;
    if (status === 'error') logger.warn('health', '健康检查失败', { piRuntime, dbReachable });
    else logger.info('health', '健康检查正常', { piRuntime, dbReachable });
  }
  res.status(status === 'error' ? 503 : 200).json({
    status, service: 'agent-server', piRuntime, dbReachable, timestamp: new Date().toISOString(),
  });
});

app.use('/api/agent', createAgentRouter());

// 未匹配到任何路由的请求（网关转发路径配置错误时可见）
app.use((req: Request, res: Response) => {
  logger.warn('http', '路由未匹配', { method: req.method, path: req.path });
  res.sendStatus(404);
});

// 兜底错误处理：请求体解析失败（400 / 413）以及处理器中未捕获的异常（500）
app.use((error: Error & { status?: number }, req: Request, res: Response, _next: NextFunction) => {
  const status = error.status ?? 500;
  const fields = { method: req.method, path: req.path };
  if (status >= 500) logger.error('http', '请求处理异常', fields, error);
  else logger.warn('http', '请求无效', { ...fields, reason: error.message });
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.status(status).json({ detail: status >= 500 ? '服务内部错误' : '请求格式错误' });
});

const server = app.listen(config.port, () => {
  logger.info('server', `listening on :${config.port}`);
});
server.on('error', (error) => {
  logger.error('server', 'HTTP 服务监听失败，进程退出', { port: config.port }, error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.error('process', '未处理的 Promise 拒绝，进程退出', {}, reason instanceof Error ? reason : new Error(String(reason)));
  process.exit(1);
});
process.on('uncaughtException', (error) => {
  logger.error('process', '未捕获的异常，进程退出', {}, error);
  process.exit(1);
});

function shutdown(signal: string) {
  logger.info('server', `received ${signal}, shutting down...`);
  server.close(async () => {
    try {
      await closeLuminaPool();
      logger.info('server', 'shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error('server', 'failed to close database pool', {}, error);
      process.exit(1);
    }
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
