import { randomUUID } from 'node:crypto';
import type { FileEntry } from '@earendil-works/pi-coding-agent';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { config } from './config.js';
import { logger } from './logger.js';
import { getLuminaPool, logRuntimeFailure, LuminaRuntimeError, type AgentMetadata } from './lumina-metadata.js';

export interface RuntimeActor {
  agentId: string;
  tenantId: string;
  userId: string;
  tabs?: string[];
}

export interface RuntimeCheckpoint {
  runtime: 'pi';
  version: 1;
  entries: FileEntry[];
}

export interface RuntimeContext {
  conversationId: string;
  turnId: string;
  memories: string[];
  history: { role: 'user' | 'assistant'; content: string }[];
  checkpoint?: RuntimeCheckpoint;
}

export interface RuntimeResult {
  status: 'COMPLETED' | 'INTERRUPTED';
  answer: string;
  inputTokens?: number;
  outputTokens?: number;
  checkpoint?: RuntimeCheckpoint;
  toolUsages?: { name: string; success: boolean; durationMs: number; inputChars: number; resultChars: number }[];
}

interface ConversationRow extends RowDataPacket {
  id: string;
}
interface TurnRow extends RowDataPacket {
  turn_id: string;
  status: string;
  live: number;
  user_message: string;
  tool_names: string;
  checkpoint: RuntimeCheckpoint | string | null;
}
interface HistoryRow extends RowDataPacket {
  role: 'user' | 'assistant';
  content: string;
}
interface MemoryRow extends RowDataPacket {
  content: string;
}

function validateActor(actor: RuntimeActor) {
  if (!/^\d{1,19}$/.test(actor.tenantId) || !/^[1-9]\d{0,18}$/.test(actor.userId)
      || !/^[1-9]\d{0,18}$/.test(actor.agentId)) {
    throw new LuminaRuntimeError(403);
  }
}

async function inTransaction<T>(actor: RuntimeActor, operation: (connection: PoolConnection) => Promise<T>): Promise<T> {
  validateActor(actor);
  let connection: PoolConnection | undefined;
  try {
    connection = await getLuminaPool().getConnection();
    await connection.beginTransaction();
    const result = await operation(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection?.rollback().catch(() => connection?.destroy());
    logRuntimeFailure('turn.db', '会话轮次数据库操作失败', { tenantId: actor.tenantId, agentId: actor.agentId }, error);
    if (error instanceof LuminaRuntimeError) throw error;
    throw new LuminaRuntimeError(503);
  } finally {
    connection?.release();
  }
}

async function lockConversation(connection: PoolConnection, actor: RuntimeActor, uuid: string): Promise<string> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(uuid)) throw new LuminaRuntimeError(400);
  const [[row]] = await connection.execute<ConversationRow[]>(
    `SELECT CAST(conversation_id AS CHAR) id FROM lumina_conversation
     WHERE conversation_uuid = ? AND tenant_id = ? AND agent_id = CAST(? AS UNSIGNED) AND user_id = ?
       AND status = 1 AND deleted = 0 FOR UPDATE`,
    [uuid, actor.tenantId, actor.agentId, actor.userId],
  );
  if (!row) throw new LuminaRuntimeError(404);
  return row.id;
}

async function latestTurn(connection: PoolConnection, actor: RuntimeActor, id: string) {
  const [[turn]] = await connection.execute<TurnRow[]>(
    `SELECT turn_id, status, expires_at > CURRENT_TIMESTAMP AS live, checkpoint
     FROM lumina_pi_runtime_turn WHERE conversation_id = ? AND tenant_id = ? AND deleted = 0
     ORDER BY id DESC LIMIT 1 FOR UPDATE`,
    [id, actor.tenantId],
  );
  return turn;
}

function isOpen(status: string): boolean {
  return status === 'RUNNING' || status === 'CANCELLING';
}

function readCheckpoint(value: TurnRow['checkpoint'] | undefined): RuntimeCheckpoint | undefined {
  let state: RuntimeCheckpoint | undefined;
  try {
    state = typeof value === 'string' ? JSON.parse(value) : value ?? undefined;
  } catch {
    logger.warn('turn.db', '历史轮次 checkpoint 解析失败，按无快照处理');
    return undefined;
  }
  return state?.runtime === 'pi' && state.version === 1 && Array.isArray(state.entries) ? state : undefined;
}

export async function openConversationTurn(
  actor: RuntimeActor, message: string, metadata: AgentMetadata, tools: string[], conversationId?: string,
): Promise<RuntimeContext> {
  return inTransaction(actor, async connection => {
    const uuid = conversationId ?? randomUUID().replaceAll('-', '');
    if (!conversationId) {
      await connection.execute(
        'INSERT INTO lumina_conversation (conversation_uuid, tenant_id, agent_id, user_id, title) VALUES (?, ?, ?, ?, ?)',
        [uuid, actor.tenantId, actor.agentId, actor.userId, Array.from(message).slice(0, 80).join('')],
      );
    }
    const conversation = await lockConversation(connection, actor, uuid);
    const previous = await latestTurn(connection, actor, conversation);
    if (previous && isOpen(previous.status)) {
      if (previous.live) throw new LuminaRuntimeError(409);
      await connection.execute(
        "UPDATE lumina_pi_runtime_turn SET status = 'EXPIRED' WHERE turn_id = ? AND tenant_id = ?",
        [previous.turn_id, actor.tenantId],
      );
    }

    const turnId = randomUUID();
    await connection.execute(
      `INSERT INTO lumina_pi_runtime_turn
        (turn_id, tenant_id, conversation_id, status, user_message, provider_id, model_name, prompt_version, tool_names, expires_at)
       VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL 15 MINUTE))`,
      [turnId, actor.tenantId, conversation, message, metadata.providerId, metadata.model, metadata.promptVersion, tools.join(',')],
    );
    const [memories] = await connection.execute<MemoryRow[]>(
      `SELECT content FROM lumina_long_term_memory WHERE tenant_id = ? AND user_id = ?
       AND (agent_id = CAST(? AS UNSIGNED) OR agent_id IS NULL) ORDER BY importance DESC, create_time DESC, id DESC LIMIT ?`,
      [actor.tenantId, actor.userId, actor.agentId, config.luminaMemoryLimit],
    );
    const checkpoint = readCheckpoint(previous?.checkpoint);
    let history: RuntimeContext['history'] = [];
    if (!checkpoint) {
      const [messages] = await connection.execute<HistoryRow[]>(
        `SELECT role, content FROM lumina_message
         WHERE conversation_id = ? AND role IN ('user', 'assistant') AND content IS NOT NULL
         ORDER BY message_id DESC LIMIT 24`,
        [conversation],
      );
      history = messages.reverse();
    }
    return { conversationId: uuid, turnId, memories: memories.map(row => row.content), history, checkpoint };
  });
}

export async function commitTurn(actor: RuntimeActor, context: RuntimeContext, result: RuntimeResult): Promise<void> {
  await inTransaction(actor, async connection => {
    const conversation = await lockConversation(connection, actor, context.conversationId);
    const [[turn]] = await connection.execute<TurnRow[]>(
      `SELECT status, expires_at > CURRENT_TIMESTAMP AS live, user_message, tool_names FROM lumina_pi_runtime_turn
       WHERE turn_id = ? AND conversation_id = ? AND tenant_id = ? AND deleted = 0 FOR UPDATE`,
      [context.turnId, conversation, actor.tenantId],
    );
    if (!turn) throw new LuminaRuntimeError(404);
    if (turn.status === 'COMPLETED' || turn.status === 'INTERRUPTED') return;
    if (!isOpen(turn.status) || !turn.live) throw new LuminaRuntimeError(409);

    const status = turn.status === 'CANCELLING' ? 'INTERRUPTED' : result.status;
    await connection.execute(
      "INSERT INTO lumina_message (conversation_id, role, content, token_count) VALUES (?, 'user', ?, ?)",
      [conversation, turn.user_message, result.inputTokens ?? 0],
    );
    let memoryMessageId: string | null = null;
    const hasAnswer = Boolean(result.answer.trim());
    if (hasAnswer) {
      await connection.execute(
        "INSERT INTO lumina_message (conversation_id, role, content, token_count) VALUES (?, 'assistant', ?, ?)",
        [conversation, result.answer, result.outputTokens ?? 0],
      );
      if (status === 'COMPLETED') {
        const [[message]] = await connection.query<ConversationRow[]>('SELECT CAST(LAST_INSERT_ID() AS CHAR) id');
        memoryMessageId = message.id;
      }
    }
    const checkpoint = status === 'COMPLETED' && result.checkpoint ? JSON.stringify(result.checkpoint) : null;
    await connection.execute(
      `UPDATE lumina_pi_runtime_turn SET status = ?, input_tokens = ?, output_tokens = ?, checkpoint = ?,
       memory_message_id = ?, memory_ready_at = CASE WHEN ? IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END
       WHERE turn_id = ? AND tenant_id = ?`,
      [status, result.inputTokens ?? null, result.outputTokens ?? null, checkpoint,
        memoryMessageId, memoryMessageId, context.turnId, actor.tenantId],
    );
    await connection.execute(
      `UPDATE lumina_pi_runtime_turn SET checkpoint = NULL
       WHERE conversation_id = ? AND tenant_id = ? AND turn_id <> ? AND checkpoint IS NOT NULL`,
      [conversation, actor.tenantId, context.turnId],
    );
    await connection.execute(
      'UPDATE lumina_conversation SET message_count = message_count + ? WHERE conversation_id = ? AND tenant_id = ?',
      [hasAnswer ? 2 : 1, conversation, actor.tenantId],
    );

    const allowed = new Set(turn.tool_names.split(','));
    const usages = (result.toolUsages ?? []).filter(usage => allowed.has(usage.name));
    if (usages.length) {
      const placeholders = usages.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
      await connection.execute(
        `INSERT INTO lumina_tool_usage
         (agent_id, tenant_id, tool_name, success, duration_ms, input_chars, result_chars) VALUES ${placeholders}`,
        usages.flatMap(usage => [
          actor.agentId, actor.tenantId, usage.name, usage.success ? 1 : 0,
          usage.durationMs, usage.inputChars, usage.resultChars,
        ]),
      );
    }
  });
}

export async function cancelTurn(actor: RuntimeActor, conversationId: string): Promise<boolean> {
  return inTransaction(actor, async connection => {
    const conversation = await lockConversation(connection, actor, conversationId);
    const turn = await latestTurn(connection, actor, conversation);
    if (!turn || !isOpen(turn.status) || !turn.live) return false;
    if (turn.status === 'RUNNING') {
      await connection.execute("UPDATE lumina_pi_runtime_turn SET status = 'CANCELLING' WHERE turn_id = ? AND tenant_id = ?",
        [turn.turn_id, actor.tenantId]);
    }
    return true;
  });
}

export async function isTurnCancelled(actor: RuntimeActor, context: RuntimeContext): Promise<boolean> {
  validateActor(actor);
  try {
    const [[turn]] = await getLuminaPool().execute<TurnRow[]>(
      `SELECT t.status, t.expires_at > CURRENT_TIMESTAMP AS live FROM lumina_pi_runtime_turn t
       JOIN lumina_conversation c ON t.conversation_id = c.conversation_id AND t.tenant_id = c.tenant_id
       WHERE t.turn_id = ? AND c.conversation_uuid = ? AND c.tenant_id = ? AND c.agent_id = CAST(? AS UNSIGNED) AND c.user_id = ?
       AND c.status = 1 AND c.deleted = 0 AND t.deleted = 0`,
      [context.turnId, context.conversationId, actor.tenantId, actor.agentId, actor.userId],
    );
    if (!turn) throw new LuminaRuntimeError(404);
    return turn.status !== 'RUNNING' || !turn.live;
  } catch (error) {
    logRuntimeFailure('turn.db', '查询轮次取消状态失败', { turnId: context.turnId }, error);
    if (error instanceof LuminaRuntimeError) throw error;
    throw new LuminaRuntimeError(503);
  }
}

export async function listPiConversations(actor: RuntimeActor) {
  validateActor(actor);
  const [rows] = await getLuminaPool().execute<RowDataPacket[]>(
    `SELECT conversation_uuid AS id, title, update_time AS updatedAt, message_count AS messageCount
     FROM lumina_conversation
     WHERE tenant_id = ? AND agent_id = CAST(? AS UNSIGNED) AND user_id = ? AND status = 1 AND deleted = 0
       AND EXISTS (SELECT 1 FROM lumina_pi_runtime_turn t
         WHERE t.conversation_id = lumina_conversation.conversation_id
           AND t.tenant_id = lumina_conversation.tenant_id AND t.deleted = 0)
     ORDER BY update_time DESC, conversation_id DESC LIMIT 50`,
    [actor.tenantId, actor.agentId, actor.userId],
  );
  return rows;
}

export async function listPiMessages(actor: RuntimeActor, uuid: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(uuid)) throw new LuminaRuntimeError(400);
  validateActor(actor);
  const [[conversation]] = await getLuminaPool().execute<ConversationRow[]>(
    `SELECT CAST(conversation_id AS CHAR) id FROM lumina_conversation
     WHERE conversation_uuid = ? AND tenant_id = ? AND agent_id = CAST(? AS UNSIGNED) AND user_id = ?
       AND status = 1 AND deleted = 0
       AND EXISTS (SELECT 1 FROM lumina_pi_runtime_turn t
         WHERE t.conversation_id = lumina_conversation.conversation_id
           AND t.tenant_id = lumina_conversation.tenant_id AND t.deleted = 0)`,
    [uuid, actor.tenantId, actor.agentId, actor.userId],
  );
  if (!conversation) throw new LuminaRuntimeError(404);
  const [messages] = await getLuminaPool().execute<HistoryRow[]>(
    `SELECT role, content FROM lumina_message
     WHERE conversation_id = ? AND role IN ('user', 'assistant') AND content IS NOT NULL
     ORDER BY message_id DESC LIMIT 200`,
    [conversation.id],
  );
  return messages.reverse();
}
