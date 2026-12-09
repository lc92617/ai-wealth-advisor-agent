/**
 * agent-server 环境变量配置
 *
 * 与 Python 后端（settings.py）共享同一套环境变量约定：
 *   LLM_API_KEY / LLM_BASE_URL / LLM_MODEL_NAME / LLM_TEMPERATURE / LLM_TIMEOUT
 */

import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

// ========== 加载 .env（本地开发 / 容器挂载场景） ==========
// 优先级：非空环境变量（docker-compose 注入） > .env 文件 > 代码默认值
// 注意：compose 的 ${VAR:-} 会向容器注入空字符串环境变量，而
// process.loadEnvFile 不覆盖已存在（含空值）的变量，会压制挂载的 .env，
// 因此这里用 util.parseEnv 手动解析，仅对"未设置或为空"的变量兜底。
// 可通过 ENV_FILE 环境变量指定自定义 .env 路径（非标准挂载点场景）。
const here = dirname(fileURLToPath(import.meta.url));
const envCandidates = process.env.ENV_FILE
  ? [process.env.ENV_FILE]
  : [join(here, '../.env'), join(here, '../../.env')];
for (const envPath of envCandidates) {
  if (!existsSync(envPath)) continue;
  try {
    const parsed = parseEnv(readFileSync(envPath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (!process.env[key]) process.env[key] = value;
    }
  } catch {
    // .env 解析失败时忽略，沿用环境变量
  }
}

export interface AgentServerConfig {
  /** HTTP 监听端口 */
  port: number;
  /** Python FastAPI 后端地址（容器内为 http://backend:8002） */
  backendUrl: string;
  gatewayUrl: string;
  proxyKey: string;
  /** LLM API Key（OpenAI 兼容） */
  llmApiKey: string;
  /** LLM Base URL（OpenAI 兼容端点，如 dashscope compatible-mode） */
  llmBaseUrl: string;
  /** 模型名称 */
  llmModelName: string;
  /** 采样温度 */
  llmTemperature: number;
  /** 工具调用后端的 HTTP 超时（毫秒） */
  toolTimeoutMs: number;
  /** MCP server 连接/握手超时（毫秒） */
  mcpConnectTimeoutMs: number;
  /** 最大并发会话数（LRU 上限） */
  sessionMaxCount: number;
  /** 会话空闲回收时间（毫秒） */
  sessionIdleTimeoutMs: number;
  /** 允许的 CORS 来源（逗号分隔） */
  corsOrigins: string[];
  /** 日志级别 */
  logLevel: string;
  // ===== OceanBase / MySQL 持久层（复用后端 OB_* 环境变量约定） =====
  /** OceanBase OBProxy 地址 */
  obHost: string;
  /** OceanBase OBProxy 端口 */
  obPort: number;
  /** 数据库用户名（形如 user@tenant#cluster） */
  obUser: string;
  /** 数据库密码 */
  obPassword: string;
  /** 目标库名 */
  obDatabase: string;
  /** mysql2 连接池大小 */
  dbPoolSize: number;
  /** 节点唯一标识（跨节点会话锁归属；默认 主机名-随机短ID） */
  nodeId: string;
  /** 跨节点会话锁 TTL（毫秒，须覆盖最长单轮生成时间） */
  sessionLockTtlMs: number;
  /** 触发后台摘要的会话条目数阈值 */
  sessionSummarizeThreshold: number;
  /** 摘要后保留的近期条目数（compaction firstKeptEntryId 取第 N 条） */
  sessionSummarizeKeep: number;
  /** 用户偏好注入 system prompt 的最大字符数 */
  memoryInjectMaxChars: number;
  /** 是否启用用户偏好长期记忆（anonymous 身份始终豁免） */
  userMemoryEnabled: boolean;
  // ===== Redis 热缓存 / 分布式会话锁（连接现有实例） =====
  /** Redis 连接 URL（redis://[password@]host:port/db） */
  redisUrl: string;
  /** 会话条目缓存滑动过期时间（毫秒） */
  sessionCacheTtlMs: number;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

function str(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw && raw.trim() ? raw.trim() : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

/** 节点唯一标识：AGENT_NODE_ID 显式指定，否则 主机名-随机短ID（进程重启后变化，锁 TTL 自然过期） */
function defaultNodeId(): string {
  return `${os.hostname()}-${randomUUID().slice(0, 8)}`;
}

export function loadConfig(): AgentServerConfig {
  const corsRaw = process.env.CORS_ORIGINS || '';
  const corsOrigins = corsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const proxyKey = str('WEALTH_ADVISOR_PROXY_KEY', '').trim();
  const gatewayUrl = str('WEALTH_ADVISOR_GATEWAY_URL', '').replace(/\/$/, '');
  if (proxyKey && (!/^[\x21-\x7E]{32,}$/.test(proxyKey) || !/^https?:\/\/[^/]+$/.test(gatewayUrl))) {
    throw new Error('Managed mode requires WEALTH_ADVISOR_PROXY_KEY and WEALTH_ADVISOR_GATEWAY_URL');
  }

  return {
    proxyKey,
    gatewayUrl,
    port: num('PORT', 8003),
    backendUrl: str('BACKEND_URL', 'http://localhost:8002'),
    llmApiKey: str('LLM_API_KEY', process.env.DASHSCOPE_API_KEY || ''),
    llmBaseUrl: str('LLM_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
    llmModelName: str('LLM_MODEL_NAME', 'Qwen-Turbo-2025-04-28'),
    llmTemperature: num('LLM_TEMPERATURE', 0.3),
    toolTimeoutMs: num('TOOL_TIMEOUT_MS', 600_000),
    mcpConnectTimeoutMs: num('MCP_CONNECT_TIMEOUT_MS', 30_000),
    sessionMaxCount: num('SESSION_MAX_COUNT', 50),
    sessionIdleTimeoutMs: num('SESSION_IDLE_TIMEOUT_MS', 30 * 60_000),
    corsOrigins,
    logLevel: str('LOG_LEVEL', 'info'),
    // OceanBase / MySQL 持久层（默认值与 Python 后端 db.py 约定一致）
    obHost: str('OB_HOST', '127.0.0.1'),
    obPort: num('OB_PORT', 2883),
    obUser: str('OB_USER', ''),
    obPassword: str('OB_PASSWORD', ''),
    obDatabase: str('OB_DATABASE', 'wealth_advisor'),
    dbPoolSize: num('AGENT_DB_POOL_SIZE', 8),
    nodeId: str('AGENT_NODE_ID', defaultNodeId()),
    sessionLockTtlMs: num('SESSION_LOCK_TTL_MS', 15 * 60_000),
    sessionSummarizeThreshold: num('SESSION_SUMMARIZE_THRESHOLD', 120),
    sessionSummarizeKeep: num('SESSION_SUMMARIZE_KEEP', 40),
    memoryInjectMaxChars: num('MEMORY_INJECT_MAX_CHARS', 2000),
    userMemoryEnabled: bool('USER_MEMORY_ENABLED', true),
    // Redis 热缓存 / 分布式锁（现有实例经 REDIS_URL 连接）
    redisUrl: str('REDIS_URL', 'redis://127.0.0.1:6379'),
    sessionCacheTtlMs: num('SESSION_CACHE_TTL_MS', 7 * 24 * 60 * 60_000),
  };
}

export const config = loadConfig();
