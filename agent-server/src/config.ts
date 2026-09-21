/**
 * agent-server 环境变量配置
 *
 * 与 Python 后端（settings.py）共享同一套环境变量约定：
 *   LLM_API_KEY / LLM_BASE_URL / LLM_MODEL_NAME / LLM_TEMPERATURE / LLM_TIMEOUT
 */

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
    sessionMaxCount: num('SESSION_MAX_COUNT', 50),
    sessionIdleTimeoutMs: num('SESSION_IDLE_TIMEOUT_MS', 30 * 60_000),
    corsOrigins,
    logLevel: str('LOG_LEVEL', 'info'),
  };
}

export const config = loadConfig();
