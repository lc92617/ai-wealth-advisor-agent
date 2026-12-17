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
  port: number;
  backendUrl: string;
  gatewayUrl: string;
  proxyKey: string;
  luminaMemoryLimit: number;
  luminaAgentId: string;
  luminaDb: { host: string; port: number; user: string; password: string; database: string; tls: boolean };
  toolTimeoutMs: number;
  mcpConnectTimeoutMs: number;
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

export function loadConfig(): AgentServerConfig {
  const proxyKey = str('WEALTH_ADVISOR_PROXY_KEY', '');
  const gatewayUrl = str('WEALTH_ADVISOR_GATEWAY_URL', '').replace(/\/$/, '');
  if (!/^[\x21-\x7E]{32,}$/.test(proxyKey) || !/^https?:\/\/[^/@]+$/.test(gatewayUrl)) {
    throw new Error('Agent server requires WEALTH_ADVISOR_PROXY_KEY and WEALTH_ADVISOR_GATEWAY_URL');
  }

  const luminaMemoryLimit = num('LUMINA_PI_MEMORY_LIMIT', 20);
  const luminaAgentId = str('LUMINA_PI_RUNTIME_AGENT_ID', '');
  const luminaDb = {
    host: str('LUMINA_PI_DB_HOST', ''),
    port: num('LUMINA_PI_DB_PORT', 3306),
    user: str('LUMINA_PI_DB_USER', ''),
    password: process.env.LUMINA_PI_DB_PASSWORD ?? '',
    database: str('LUMINA_PI_DB_NAME', 'lumina'),
    tls: bool('LUMINA_PI_DB_TLS', false),
  };
  if (!/^[1-9]\d{0,18}$/.test(luminaAgentId) || !luminaDb.host || !luminaDb.user) {
    throw new Error('Agent server requires LUMINA_PI_RUNTIME_AGENT_ID and Lumina database configuration');
  }
  if (!Number.isInteger(luminaMemoryLimit) || luminaMemoryLimit < 0 || luminaMemoryLimit > 100) {
    throw new Error('LUMINA_PI_MEMORY_LIMIT must be an integer between 0 and 100');
  }

  return {
    proxyKey,
    gatewayUrl,
    luminaMemoryLimit,
    luminaAgentId,
    luminaDb,
    port: num('PORT', 8003),
    backendUrl: str('BACKEND_URL', 'http://localhost:8002'),
    toolTimeoutMs: num('TOOL_TIMEOUT_MS', 600_000),
    mcpConnectTimeoutMs: num('MCP_CONNECT_TIMEOUT_MS', 30_000),
  };
}

export const config = loadConfig();
