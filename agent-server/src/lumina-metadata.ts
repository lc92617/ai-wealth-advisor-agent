import { createDecipheriv, createHash } from 'node:crypto';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { config } from './config.js';
import { logger } from './logger.js';
import type { ToolDefinition } from './lumina-tools.js';

interface AgentRow extends RowDataPacket {
  external_config: string;
  llm_config: string | null;
  api_key_enc: string | null;
  config_tenant_id: string;
  tools: string | null;
}
interface ProviderRow extends RowDataPacket {
  default_model: string | null;
  base_url: string | null;
  default_params: string | null;
  api_key_enc: string | null;
}
interface PromptRow extends RowDataPacket {
  id: string;
  version: number;
  content: string;
}

interface ToolRow extends RowDataPacket {
  name: string; label: string; description: string; kind: string; enabled: number;
  parameters: Record<string, unknown> | string;
  config: ToolDefinition['config'] | string;
}

export interface AgentMetadata {
  providerId: string;
  encryptedApiKey: string | null;
  model: string;
  baseUrl: string;
  parameters: Record<string, unknown>;
  prompt: string;
  promptVersion: string;
  tools: ToolDefinition[];
  toolPrompts: Map<string, string>;
}

export class LuminaRuntimeError extends Error {
  constructor(readonly statusCode: number, readonly userMessage?: string) {
    super('Lumina 运行时请求失败');
  }
}

/**
 * 记录运行时请求失败：非 LuminaRuntimeError 属于未预期异常（error），
 * LuminaRuntimeError 5xx 属于配置或上游故障（warn），4xx 为预期内的业务拒绝，不记录。
 */
export function logRuntimeFailure(scope: string, message: string, fields: Record<string, unknown>, error: unknown): void {
  if (error instanceof LuminaRuntimeError) {
    if (error.statusCode >= 500) {
      logger.warn(scope, message, { ...fields, status: error.statusCode, reason: error.userMessage ?? '上游暂不可用' });
    }
    return;
  }
  logger.error(scope, message, fields, error);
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
    await getLuminaPool().query('SELECT base_url, api_key_enc FROM lumina_llm_provider LIMIT 0');
    await getLuminaPool().query('SELECT content FROM lumina_prompt LIMIT 0');
    await getLuminaPool().query('SELECT id FROM lumina_tool_definition LIMIT 0');
    await getLuminaPool().query('SELECT runtime_key FROM lumina_agent LIMIT 0');
    await getLuminaPool().query('SELECT memory_ready_at FROM lumina_pi_runtime_turn LIMIT 0');
    await getLuminaPool().query('SELECT content FROM lumina_long_term_memory LIMIT 0');
    return true;
  } catch (error) {
    logger.warn('db', 'Lumina 数据库健康检查失败', {}, error);
    return false;
  }
}

function providerUrl(raw: string | null): string {
  // 仅记录原因，不输出地址本身，避免凭据类信息进入日志。
  if (!raw) throw new LuminaRuntimeError(503);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    logger.warn('metadata', '模型 base_url 配置无法解析');
    throw new LuminaRuntimeError(503);
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    logger.warn('metadata', '模型 base_url 配置无效', { protocol: url.protocol });
    throw new LuminaRuntimeError(503);
  }
  return url.href.replace(/\/+$/, '');
}

const wealthWorkspaceKey = 'wealth-workbench';
const activePiAgent = `agent_type = 'External' AND status = 1 AND deleted = 0
  AND JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(external_config), external_config, NULL), '$.protocol')) = 'PI_RUNTIME'`;

export async function getWorkspaceAgent(key: string, pool = getLuminaPool()) {
  if (key !== wealthWorkspaceKey) throw new LuminaRuntimeError(404);
  const [[agent]] = await pool.execute<(RowDataPacket & { id: string })[]>(
    `SELECT CAST(agent_id AS CHAR) id FROM lumina_agent
     WHERE tenant_id = 0 AND runtime_key = ? AND ${activePiAgent}`,
    [key],
  );
  if (!agent) throw new LuminaRuntimeError(404);
  return { id: agent.id };
}

export async function loadMetadata(tenantId: string, agentId: string, pool = getLuminaPool()): Promise<AgentMetadata> {
  let connection: PoolConnection | undefined;
  try {
    connection = await pool.getConnection();
    // 在同一个快照下读取本轮配置。
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const [[agent]] = await connection.execute<AgentRow[]>(
      `SELECT external_config, llm_config, api_key_enc, tools, CAST(tenant_id AS CHAR) config_tenant_id FROM lumina_agent
       WHERE agent_id = CAST(? AS UNSIGNED) AND ${activePiAgent}
         AND (tenant_id = ? OR (tenant_id = 0 AND runtime_key = ?))`,
      [agentId, tenantId, wealthWorkspaceKey],
    );
    if (!agent) throw new LuminaRuntimeError(403);

    const configTenantId = agent.config_tenant_id;
    // BIGINT 引用由接口序列化为字符串；拒绝 JavaScript 无法精确表示的数字。
    const binding = JSON.parse(agent.external_config ?? '{}') ?? {};
    const promptName = binding.runtimePromptName;
    if (binding.protocol !== 'PI_RUNTIME' || typeof promptName !== 'string' || !promptName.trim()) {
      throw new LuminaRuntimeError(503, '请联系管理员发布此 Agent 的提示词');
    }

    const model = await loadPiModel(connection, agent, binding.runtimeProviderId, configTenantId);
    const [[prompt]] = await connection.execute<PromptRow[]>(
      `SELECT CAST(id AS CHAR) id, version, content FROM lumina_prompt
       WHERE name = ? AND tenant_id IN (?, 0) AND status = 1 AND is_active = 1 AND is_deleted = 0
       ORDER BY CASE WHEN tenant_id = ? THEN 0 ELSE 1 END, version DESC, id DESC LIMIT 1`,
      [promptName, configTenantId, configTenantId],
    );
    if (!prompt?.content?.trim()) throw new LuminaRuntimeError(404);

    const allowed = new Set((agent.tools ?? '').split(',').map(name => name.trim()).filter(Boolean));
    const [rows] = await connection.execute<ToolRow[]>(
      `SELECT name,label,description,kind,enabled,parameters,config FROM lumina_tool_definition
       WHERE tenant_id IN (?, 0) AND deleted=0
       ORDER BY CASE WHEN tenant_id = ? THEN 0 ELSE 1 END, id DESC`,
      [configTenantId, configTenantId],
    );
    const tools: ToolDefinition[] = [];
    const seen = new Set<string>();
    const promptNames = new Set<string>();
    for (const row of rows) {
      if (!allowed.has(row.name) || seen.has(row.name)) continue;
      seen.add(row.name);
      if (!row.enabled) continue;
      const tool: ToolDefinition = {
        ...row,
        parameters: typeof row.parameters === 'string' ? JSON.parse(row.parameters) : row.parameters,
        config: typeof row.config === 'string' ? JSON.parse(row.config) : row.config,
      };
      tools.push(tool);
      if (tool.config.prompt) promptNames.add(tool.config.prompt);
      for (const step of tool.config.steps ?? []) promptNames.add(step.prompt);
    }
    const toolPrompts = new Map<string, string>();
    if (promptNames.size) {
      const placeholders = [...promptNames].map(() => '?').join(', ');
      const [versions] = await connection.execute<(PromptRow & { name: string })[]>(
        `SELECT name, content FROM lumina_prompt WHERE name IN (${placeholders})
         AND tenant_id IN (?, 0) AND status = 1 AND is_active = 1 AND is_deleted = 0
         ORDER BY CASE WHEN tenant_id = ? THEN 0 ELSE 1 END, version DESC, id DESC`,
        [...promptNames, configTenantId, configTenantId],
      );
      for (const version of versions) if (!toolPrompts.has(version.name)) toolPrompts.set(version.name, version.content);
    }
    const result = {
      ...model,
      prompt: prompt.content,
      promptVersion: `${prompt.id}:${prompt.version}`,
      tools,
      toolPrompts,
    };
    await connection.commit();
    return result;
  } catch (err) {
    await connection?.rollback().catch(() => connection?.destroy());
    logRuntimeFailure('metadata', '读取 Agent 运行配置失败', { tenantId, agentId }, err);
    if (err instanceof LuminaRuntimeError) throw err;
    throw new LuminaRuntimeError(503);
  } finally {
    connection?.release();
  }
}

async function loadPiModel(connection: PoolConnection, agent: AgentRow, providerRef: unknown,
  tenantId: string): Promise<Pick<AgentMetadata, 'providerId' | 'encryptedApiKey' | 'model' | 'baseUrl' | 'parameters'>> {
  const llmConfig = agent.llm_config ? JSON.parse(agent.llm_config) : null;
  if (typeof llmConfig?.modelName === 'string' && llmConfig.modelName.trim()) {
    const { temperature, maxTokens, topP, presencePenalty, frequencyPenalty } = llmConfig;
    return {
      providerId: '0',
      encryptedApiKey: agent.api_key_enc,
      model: llmConfig.modelName,
      baseUrl: providerUrl(llmConfig.baseUrl),
      parameters: { temperature, maxTokens, topP, presencePenalty, frequencyPenalty },
    };
  }

  // 兼容以旧版供应商 ID 保存模型的 Pi Agent。
  const providerId = String(providerRef ?? '');
  if (!/^[1-9]\d{0,18}$/.test(providerId)
      || (typeof providerRef === 'number' && !Number.isSafeInteger(providerRef))) {
    throw new LuminaRuntimeError(503, '请在 Lumina Agent 管理中配置模型');
  }
  const [[provider]] = await connection.execute<ProviderRow[]>(
    `SELECT default_model, base_url, default_params, api_key_enc FROM lumina_llm_provider
     WHERE id = CAST(? AS UNSIGNED) AND tenant_id = ? AND status = 1 AND deleted = 0`,
    [providerId, tenantId],
  );
  if (!provider?.default_model?.trim()) throw new LuminaRuntimeError(503, '请在 Lumina Agent 管理中配置模型');
  const parameters: unknown = JSON.parse(provider.default_params?.trim() || '{}');
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new LuminaRuntimeError(503);
  }
  return {
    providerId,
    encryptedApiKey: provider.api_key_enc,
    model: provider.default_model,
    baseUrl: providerUrl(provider.base_url),
    parameters: parameters as Record<string, unknown>,
  };
}

export function modelKey({ encryptedApiKey }: AgentMetadata): string {
  if (!encryptedApiKey) {
    throw new LuminaRuntimeError(503, '请联系管理员在 Lumina Agent 的 LLM 配置中填写 API Key');
  }
  // 与 Lumina CryptoUtil 兼容。Base64 内容依次为 12 字节 IV、密文、16 字节认证标签。
  const configuredKey = process.env.LUMINA_CRYPTO_KEY;
  const key = createHash('sha256').update(configuredKey?.trim() ? configuredKey
    : 'lumina-dev-default-key-do-not-use-in-production', 'utf8').digest();
  try {
    const encrypted = Buffer.from(encryptedApiKey, 'base64');
    if (encrypted.length <= 28) throw new Error('凭据长度无效');
    const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
    decipher.setAuthTag(encrypted.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]).toString('utf8');
    if (plaintext.trim()) return plaintext;
  } catch (error) {
    logger.warn('metadata', '模型凭据解密失败，请检查 Lumina 与 agent-server 的加密密钥', {}, error);
    throw new LuminaRuntimeError(503, '模型凭据解密失败，请检查 Lumina 与 agent-server 的加密密钥');
  }
  throw new LuminaRuntimeError(503, '模型凭据为空');
}
