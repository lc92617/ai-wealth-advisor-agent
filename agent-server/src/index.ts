import express from 'express';
import { internalHealthOnly, verifyGatewayIdentity } from './gateway-access.js';
import { config } from './config.js';
import { getModelRuntime } from './pi-session.js';
import { checkLuminaDatabase, closeLuminaPool } from './lumina-metadata.js';
import { createAgentRouter } from './routes/chat.js';

const app = express();
app.use(verifyGatewayIdentity);
app.use(express.json({ limit: '1mb' }));

app.get('/api/agent/health', internalHealthOnly, async (_req, res) => {
  const [piRuntime, dbReachable] = await Promise.all([
    getModelRuntime().then(() => true).catch(() => false),
    checkLuminaDatabase(),
  ]);
  const status = piRuntime && dbReachable ? 'ok' : 'error';
  res.status(status === 'error' ? 503 : 200).json({
    status, service: 'agent-server', piRuntime, dbReachable, timestamp: new Date().toISOString(),
  });
});

app.use('/api/agent', createAgentRouter());

const server = app.listen(config.port, () => {
  console.log(`[agent-server] listening on :${config.port}, Lumina agent: ${config.luminaAgentId}`);
});

function shutdown() {
  console.log('[agent-server] shutting down...');
  server.close(async () => {
    try {
      await closeLuminaPool();
      process.exit(0);
    } catch (error) {
      console.error('[agent-server] failed to close database pool:', error);
      process.exit(1);
    }
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
