/**
 * agent-server 环境变量配置
 *
 * 与 Python 后端（settings.py）共享同一套环境变量约定：
 *   LLM_API_KEY / LLM_BASE_URL / LLM_MODEL_NAME / LLM_TEMPERATURE / LLM_TIMEOUT
 */

import { existsSync, readFileSync } from 'node:fs';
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

export function loadConfig(): AgentServerConfig {
  const corsRaw = process.env.CORS_ORIGINS || '';
  const corsOrigins = corsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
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
  };
}

export const config = loadConfig();
