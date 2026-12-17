import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { config } from './config.js';

interface AgentRow extends RowDataPacket {
  external_config: string;
  tools: string | null;
}
interface ProviderRow extends RowDataPacket {
  default_model: string | null;
  base_url: string | null;
  default_params: string | null;
}
interface PromptRow extends RowDataPacket {
  id: string;
  version: number;
  content: string;
}

export interface AgentMetadata {
  providerId: string;
  model: string;
  baseUrl: string;
  parameters: Record<string, unknown>;
  prompt: string;
  promptVersion: string;
  allowedTools: Set<string>;
}

export class LuminaRuntimeError extends Error {
  constructor(readonly statusCode: number) {
    super('Lumina 运行时请求失败');
  }
}

let luminaPool: Pool | undefined;
export function getLuminaPool(): Pool {
  const { host, port, user, password, database, tls } = config.luminaDb;
  luminaPool ??= mysql.createPool({
    host, port, user, password, database,
    ssl: tls ? { rejectUnauthorized: true } : undefined,
    connectionLimit: 4,
    queueLimit: 20,
    connectTimeout: 5000,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  return luminaPool;
}

export async function closeLuminaPool(): Promise<void> {
  if (luminaPool) await luminaPool.end();
}

export async function checkLuminaDatabase(): Promise<boolean> {
  try {
    await getLuminaPool().query('SELECT agent_id FROM lumina_agent LIMIT 0');
    await getLuminaPool().query('SELECT base_url FROM lumina_llm_provider LIMIT 0');
    await getLuminaPool().query('SELECT content FROM lumina_prompt LIMIT 0');
    await getLuminaPool().query('SELECT memory_ready_at FROM lumina_pi_runtime_turn LIMIT 0');
    await getLuminaPool().query('SELECT content FROM lumina_long_term_memory LIMIT 0');
    return true;
  } catch {
    return false;
  }
}

function providerUrl(raw: string | null): string {
  if (!raw) throw new LuminaRuntimeError(503);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LuminaRuntimeError(503);
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new LuminaRuntimeError(503);
  }
  return url.href.replace(/\/+$/, '');
}

export async function loadMetadata(tenantId: string, pool = getLuminaPool()): Promise<AgentMetadata> {
  let connection: PoolConnection | undefined;
  try {
    connection = await pool.getConnection();
    // 三张表使用同一个快照，避免开轮时读到半套已发布的配置。
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const [[agent]] = await connection.execute<AgentRow[]>(
      `SELECT external_config, tools FROM lumina_agent
       WHERE agent_id = ? AND tenant_id = ? AND agent_type = 'External' AND status = 1 AND deleted = 0`,
      [config.luminaAgentId, tenantId],
    );
    if (!agent) throw new LuminaRuntimeError(403);

    // BIGINT 引用由接口序列化为字符串；拒绝 JavaScript 无法精确表示的数字。
    const binding = JSON.parse(agent.external_config ?? '{}') ?? {};
    const providerId = String(binding.runtimeProviderId ?? '');
    const promptName = binding.runtimePromptName;
    if (binding.protocol !== 'PI_RUNTIME' || !/^[1-9]\d{0,18}$/.test(providerId)
        || (typeof binding.runtimeProviderId === 'number' && !Number.isSafeInteger(binding.runtimeProviderId))
        || typeof promptName !== 'string' || !promptName.trim()) {
      throw new LuminaRuntimeError(503);
    }
    const [[provider]] = await connection.execute<ProviderRow[]>(
      `SELECT default_model, base_url, default_params FROM lumina_llm_provider
       WHERE id = ? AND tenant_id = ? AND status = 1 AND deleted = 0`,
      [providerId, tenantId],
    );
    if (!provider?.default_model?.trim()) throw new LuminaRuntimeError(503);

    const [[prompt]] = await connection.execute<PromptRow[]>(
      `SELECT CAST(id AS CHAR) id, version, content FROM lumina_prompt
       WHERE name = ? AND tenant_id IN (?, 0) AND status = 1 AND is_active = 1 AND is_deleted = 0
       ORDER BY CASE WHEN tenant_id = ? THEN 0 ELSE 1 END, version DESC, id DESC LIMIT 1`,
      [promptName, tenantId, tenantId],
    );
    if (!prompt?.content?.trim()) throw new LuminaRuntimeError(404);

    const parameters: unknown = JSON.parse(provider.default_params?.trim() || '{}');
    if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
      throw new LuminaRuntimeError(503);
    }
    const result = {
      providerId,
      model: provider.default_model,
      baseUrl: providerUrl(provider.base_url),
      parameters: parameters as Record<string, unknown>,
      prompt: prompt.content,
      promptVersion: `${prompt.id}:${prompt.version}`,
      allowedTools: new Set((agent.tools ?? '').split(',').map(name => name.trim()).filter(Boolean)),
    };
    await connection.commit();
    return result;
  } catch (err) {
    await connection?.rollback().catch(() => connection?.destroy());
    if (err instanceof LuminaRuntimeError) throw err;
    throw new LuminaRuntimeError(503);
  } finally {
    connection?.release();
  }
}

export function modelKey(providerId: string): string {
  const key = process.env[`LUMINA_PI_MODEL_KEY_${providerId}`]?.trim();
  if (!key) throw new LuminaRuntimeError(503);
  return key;
}
