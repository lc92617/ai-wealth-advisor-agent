import { Router } from 'express';
import { requireAgentAccess } from '../gateway-access.js';
import { runLuminaChat, stopLuminaChat } from './lumina-chat.js';

const MAX_MESSAGE_CHARS = 32_000;

export function createAgentRouter(): Router {
  const router = Router({ caseSensitive: true, strict: true });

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
    await runLuminaChat(req, res, message, sessionId);
  });

  router.post('/chat/stop', requireAgentAccess(), async (req, res) => {
    const body = (req.body ?? {}) as { session_id?: unknown };
    if (typeof body.session_id !== 'string' || !body.session_id.trim()) {
      res.status(400).json({ detail: 'session_id 不能为空' });
      return;
    }

    await stopLuminaChat(req, res, body.session_id.trim());
  });

  return router;
}
