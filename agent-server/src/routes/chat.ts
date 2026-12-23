import { Router } from 'express';
import { requireAgentAccess } from '../gateway-access.js';
import { getWorkspaceAgent, logRuntimeFailure, LuminaRuntimeError } from '../lumina-metadata.js';
import { readLuminaHistory, runLuminaChat, stopLuminaChat } from './lumina-chat.js';

const MAX_MESSAGE_CHARS = 32_000;

function readAgentId(value: unknown): string | undefined {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) ? id : undefined;
}

export function createAgentRouter(): Router {
  const router = Router({ caseSensitive: true, strict: true });

  router.get('/workspace-agent/:key', requireAgentAccess(), async (req, res) => {
    try {
      res.json(await getWorkspaceAgent(req.params.key));
    } catch (error) {
      logRuntimeFailure('http', '读取工作台 Agent 失败', { key: req.params.key }, error);
      const status = error instanceof LuminaRuntimeError ? error.statusCode : 503;
      res.status(status).json({ detail: status === 404 ? '财富工作台 Agent 未启用' : '暂时无法读取工作台 Agent' });
    }
  });

  router.get(
    ['/agents/:agentId/conversations', '/agents/:agentId/conversations/:conversationId'],
    requireAgentAccess(),
    async (req, res) => {
      const agentId = readAgentId(req.params.agentId);
      if (!agentId) {
        res.status(400).json({ detail: 'agent_id 格式错误' });
        return;
      }
      await readLuminaHistory(req, res, agentId,
        typeof req.params.conversationId === 'string' ? req.params.conversationId : undefined);
    },
  );

  router.post('/chat', requireAgentAccess(), async (req, res) => {
    const body = (req.body ?? {}) as { agent_id?: unknown; message?: unknown; session_id?: unknown };
    const agentId = readAgentId(body.agent_id);
    if (!agentId) {
      res.status(400).json({ detail: 'agent_id 须为有效的正整数字符串' });
      return;
    }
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
    await runLuminaChat(req, res, agentId, message, sessionId);
  });

  router.post('/chat/stop', requireAgentAccess(), async (req, res) => {
    const body = (req.body ?? {}) as { agent_id?: unknown; session_id?: unknown };
    const agentId = readAgentId(body.agent_id);
    if (!agentId) {
      res.status(400).json({ detail: 'agent_id 须为有效的正整数字符串' });
      return;
    }
    if (typeof body.session_id !== 'string' || !body.session_id.trim()) {
      res.status(400).json({ detail: 'session_id 不能为空' });
      return;
    }

    await stopLuminaChat(req, res, agentId, body.session_id.trim());
  });

  return router;
}
