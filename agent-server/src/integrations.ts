/**
 * 集成注册中心客户端
 *
 * 职责：
 * 1. 从 Python 后端拉取启用的集成清单（带 TTL 缓存；后端不可达时降级到内置默认工具集）
 * 2. MCP 连接管理器：进程级连接池（按集成名缓存，配置变更自动重建，Streamable HTTP → SSE 自动回退）
 * 3. 动态构建工具集：HTTP 工具（声明式配置）+ MCP 工具（tools/list 实时发现）
 * 4. 测试连接（配置界面"测试"按钮调用）
 *
 * 工具定义不落盘：每次会话创建时按最新集成清单实时构建，新会话立即生效。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool as McpToolDef, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { defineTool } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import { config } from './config.js';
import { callBackend, truncateResult, type AuthHeaderGetter } from './tools/index.js';

/** defineTool 返回的通用工具定义类型（任意参数 schema） */
type AnyTool = ReturnType<typeof defineTool>;

// ========== 类型定义 ==========

/** 集成配置（http 与 mcp 字段并集，按 type 取用） */
export interface IntegrationConfig {
  /** http：后端 API 路径（如 /api/v1/fund-qa） */
  endpoint?: string;
  /** http：HTTP 方法（默认 POST） */
  method?: string;
  /** http：参数 JSON Schema（type: object） */
  parameters?: Record<string, unknown>;
  /** http：参数默认值（合并进请求体） */
  defaults?: Record<string, unknown>;
  /** mcp：HTTP/SSE 端点 */
  url?: string;
  /** mcp：自定义请求头（如 Authorization） */
  headers?: Record<string, string>;
  /** mcp：stdio 启动命令 */
  command?: string;
  /** mcp：stdio 命令参数 */
  args?: string[];
  /** mcp：stdio 子进程环境变量 */
  env?: Record<string, string>;
}

/** 集成条目（后端 agent_integrations 表的精简视图） */
export interface IntegrationEntry {
  name: string;
  type: 'http' | 'mcp';
  label: string;
  description: string | null;
  enabled: boolean;
  config: IntegrationConfig;
}

/** MCP 工具信息（tools/list 结果的精简视图） */
export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** 动态构建的工具集（会话创建时生成） */
export interface BuiltTools {
  /** pi customTools（含 HTTP 工具与 MCP 工具） */
  tools: AnyTool[];
  /** pi tools 白名单（仅自定义工具） */
  toolNames: string[];
  /** 工具名 → 中文标签（SSE 事件契约，前端工具卡片展示） */
  toolLabels: Record<string, string>;
  /** 工具说明行（系统提示词"你的能力"部分，每工具一行） */
  toolDescriptions: string[];
  /** 构建警告（MCP 连接失败等，不阻断会话创建） */
  warnings: string[];
}

// ========== 内置默认集成（后端不可达时的降级配置，与后端种子数据一致） ==========

const DEFAULT_INTEGRATIONS: IntegrationEntry[] = [
  {
    name: 'fund_qa',
    type: 'http',
    label: '基金规则问答',
    description:
      '私募基金运作指引问答：合规规则、监管规定、募集设立、信息披露、投资范围、费用结构、退出清算等。输入用户关于私募基金的问题，返回权威解答。',
    enabled: true,
    config: {
      endpoint: '/api/v1/fund-qa',
      method: 'POST',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '用户关于私募基金的问题' } },
        required: ['query'],
      },
    },
  },
  {
    name: 'research',
    type: 'http',
    label: '投研分析',
    description:
      '深度投研分析：行业研究、投资报告生成、策略分析。五阶段流程（感知→建模→推理→决策→报告），耗时较长（10-25秒），适合需要深度分析的场景。',
    enabled: true,
    config: {
      endpoint: '/api/v1/research',
      method: 'POST',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: '研究主题' },
          industry: { type: 'string', description: '行业焦点（可选）' },
          horizon: { type: 'string', description: '投资时间范围：短期/中期/长期（可选）' },
        },
        required: ['topic'],
      },
      defaults: { industry: '综合', horizon: '中期' },
    },
  },
  {
    name: 'wealth_advisor',
    type: 'http',
    label: '财富顾问',
    description:
      '财富顾问：投资规划、组合调整建议、个性化财富管理咨询。支持多轮对话上下文。',
    enabled: true,
    config: {
      endpoint: '/api/v1/wealth-advisor',
      method: 'POST',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '用户的财富管理咨询问题' },
          customer_id: { type: 'string', description: '客户画像ID，默认 customer1（可选）' },
        },
        required: ['query'],
      },
      defaults: { customer_id: 'customer1' },
    },
  },
  {
    name: 'wealth_kb',
    type: 'http',
    label: '财富知识库',
    description:
      '财富知识库检索：金融概念解释、产品知识、百科式问答（ETF、基金类型、投资策略等）。',
    enabled: true,
    config: {
      endpoint: '/api/v1/wealth-kb',
      method: 'POST',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '要检索的金融概念或知识问题' } },
        required: ['query'],
      },
    },
  },
  {
    name: 'finance_data',
    type: 'http',
    label: '金融数据',
    description:
      '实时金融数据查询：股票行情、指数、财务指标（市盈率/ROE等）、宏观指标（GDP/CPI/利率）、最新资讯。任何涉及具体数据的问题都应先调用此工具。',
    enabled: true,
    config: {
      endpoint: '/api/v1/finance-data',
      method: 'POST',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '数据查询请求，如"上证指数最新行情"' },
        },
        required: ['query'],
      },
    },
  },
];

// ========== 集成清单拉取（TTL 缓存 + 并发去重 + 降级） ==========

const INTEGRATIONS_CACHE_TTL_MS = 30_000;

let integrationsCache: { at: number; data: IntegrationEntry[] } | null = null;
let integrationsInflight: Promise<IntegrationEntry[]> | null = null;

/**
 * 拉取启用的集成清单（30s 缓存）。
 * 后端不可达/认证失败时降级返回内置默认工具集，保证 agent-server 独立可用。
 */
export async function fetchIntegrations(authHeader?: string): Promise<IntegrationEntry[]> {
  if (integrationsCache && Date.now() - integrationsCache.at < INTEGRATIONS_CACHE_TTL_MS) {
    return integrationsCache.data;
  }
  if (integrationsInflight) return integrationsInflight;

  integrationsInflight = (async () => {
    try {
      let parsed: IntegrationEntry[];
      if (config.proxyKey) {
        const response = await fetch(`${config.backendUrl}/internal/agent-integrations`, {
          headers: { 'X-Wealth-Advisor-Proxy-Key': config.proxyKey },
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        parsed = await response.json() as IntegrationEntry[];
      } else {
        const text = await callBackend('/api/v1/integrations?enabled_only=true', authHeader, {
          method: 'GET',
          timeoutMs: 10_000,
        });
        parsed = JSON.parse(text) as IntegrationEntry[];
      }
      if (!Array.isArray(parsed)) throw new Error('响应不是数组');
      const data = parsed.filter(
        (it) => it && typeof it.name === 'string' && (it.type === 'http' || it.type === 'mcp'),
      );
      integrationsCache = { at: Date.now(), data };
      return data;
    } catch (err) {
      // 降级：使用内置默认集成（HTTP 工具仍指向后端，后端恢复后自然可用）
      console.warn(
        `[integrations] 拉取集成清单失败，降级使用内置默认工具集: ${err instanceof Error ? err.message : String(err)}`,
      );
      integrationsCache = { at: Date.now(), data: DEFAULT_INTEGRATIONS };
      return DEFAULT_INTEGRATIONS;
    } finally {
      integrationsInflight = null;
    }
  })();

  return integrationsInflight;
}

/** 清空集成清单缓存（配置变更后立即生效） */
export function invalidateIntegrationsCache(): void {
  integrationsCache = null;
}

// ========== MCP 连接管理器（进程级连接池） ==========

/** MCP 工具清单缓存 TTL（连接级，超时后下次调用重新 listTools） */
const MCP_TOOLS_TTL_MS = 60_000;

interface McpConnection {
  client: Client;
  /** 创建连接时的配置指纹（配置变更检测） */
  configHash: string;
  /** 上次 tools/list 结果 */
  tools: McpToolInfo[];
  toolsAt: number;
}

function configHash(cfg: IntegrationConfig): string {
  return JSON.stringify(cfg ?? {});
}

/** MCP 客户端连接（Streamable HTTP 优先，失败回退旧版 SSE） */
async function connectMcpClient(cfg: IntegrationConfig): Promise<Client> {
  const clientInfo = { name: 'agent-server', version: '1.0.0' };

  if (cfg.url) {
    const url = new URL(cfg.url);
    const requestInit: RequestInit = {
      headers: { ...(cfg.headers ?? {}) },
    };
    // 优先 Streamable HTTP（MCP 2025-03-26 规范）
    try {
      const client = new Client(clientInfo, { capabilities: {} });
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
      return client;
    } catch {
      // 回退旧版 SSE transport（2024-11-05 规范的服务器）
      const sseClient = new Client(clientInfo, { capabilities: {} });
      await sseClient.connect(new SSEClientTransport(url, { requestInit }));
      return sseClient;
    }
  }

  if (cfg.command) {
    const client = new Client(clientInfo, { capabilities: {} });
    await client.connect(
      new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) },
      }),
    );
    return client;
  }

  throw new Error('MCP 集成缺少 url 或 command 配置');
}

class McpConnectionManager {
  private connections = new Map<string, McpConnection>();
  private connecting = new Map<string, Promise<McpConnection>>();

  /** 获取集成的工具清单（连接级缓存 60s；配置变更自动重建连接） */
  async getTools(integration: IntegrationEntry): Promise<McpToolInfo[]> {
    const conn = await this.ensureConnection(integration);
    if (Date.now() - conn.toolsAt < MCP_TOOLS_TTL_MS) return conn.tools;
    const { tools } = await conn.client.listTools(undefined, {
      timeout: config.mcpConnectTimeoutMs,
    });
    conn.tools = (tools ?? []).map((t: McpToolDef) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
    }));
    conn.toolsAt = Date.now();
    return conn.tools;
  }

  /** 调用 MCP 工具（连接断开时自动重连一次） */
  async callTool(
    integration: IntegrationEntry,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult | Record<string, unknown>> {
    let conn = await this.ensureConnection(integration);
    try {
      return (await conn.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal, timeout: config.toolTimeoutMs },
      )) as CallToolResult | Record<string, unknown>;
    } catch (err) {
      if (signal?.aborted) throw err;
      // 连接可能已断开：强制重建后重试一次
      this.close(integration.name);
      conn = await this.ensureConnection(integration);
      return (await conn.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal, timeout: config.toolTimeoutMs },
      )) as CallToolResult | Record<string, unknown>;
    }
  }

  /** 确保连接存在且配置未变更（并发去重） */
  private async ensureConnection(integration: IntegrationEntry): Promise<McpConnection> {
    const hash = configHash(integration.config);
    const existing = this.connections.get(integration.name);
    if (existing && existing.configHash === hash) return existing;

    const inflight = this.connecting.get(integration.name);
    if (inflight) return inflight;

    const promise = (async () => {
      // 配置已变更：关闭旧连接
      if (existing) this.close(integration.name);
      const client = await connectMcpClient(integration.config);
      const conn: McpConnection = { client, configHash: hash, tools: [], toolsAt: 0 };
      this.connections.set(integration.name, conn);
      return conn;
    })();

    this.connecting.set(integration.name, promise);
    try {
      return await promise;
    } finally {
      this.connecting.delete(integration.name);
    }
  }

  /** 关闭指定连接（配置变更/删除集成时调用） */
  close(name: string): void {
    const conn = this.connections.get(name);
    if (conn) {
      this.connections.delete(name);
      conn.client.close().catch(() => undefined);
    }
  }

  /** 关闭全部连接（进程退出时调用） */
  closeAll(): void {
    for (const name of [...this.connections.keys()]) this.close(name);
  }
}

/** 进程级 MCP 连接管理器单例 */
export const mcpManager = new McpConnectionManager();

// ========== 工具构建 ==========

/** 工具名合法字符之外的替换（pi 工具名约定：字母/数字/下划线/连字符） */
function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** JSON Schema → TypeBox 兼容对象（剥离 $schema/$defs，确保 type: object） */
function sanitizeParametersSchema(schema: unknown): TSchema {
  const s: Record<string, unknown> =
    schema && typeof schema === 'object' ? { ...(schema as Record<string, unknown>) } : {};
  delete s.$schema;
  delete s.$defs;
  delete s.definitions;
  if (s.type !== 'object') s.type = 'object';
  if (!s.properties || typeof s.properties !== 'object') s.properties = {};
  return s as unknown as TSchema;
}

/** MCP 工具结果 → 文本（text 块拼接，非 text 块 JSON 序列化；任务增强结果无 content 时整体序列化） */
function mcpResultToText(result: CallToolResult | Record<string, unknown>): string {
  const parts: string[] = [];
  if (result && typeof result === 'object' && 'content' in result && Array.isArray((result as CallToolResult).content)) {
    for (const block of (result as CallToolResult).content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
  }
  const text = parts.join('\n') || JSON.stringify(result, null, 2);
  return truncateResult(text);
}

/** HTTP 工具定义（声明式配置 → defineTool） */
function defineHttpTool(integration: IntegrationEntry, getAuthHeader: AuthHeaderGetter) {
  const cfg = integration.config;
  const method = (cfg.method ?? 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST';
  return defineTool({
    name: sanitizeToolName(integration.name),
    label: integration.label || integration.name,
    description: integration.description || `后端 HTTP 工具 ${integration.name}`,
    parameters: sanitizeParametersSchema(cfg.parameters),
    execute: async (_toolCallId, params, signal) => {
      const merged = { ...(cfg.defaults ?? {}), ...(params as Record<string, unknown>) };
      let path = cfg.endpoint ?? '/';
      const options: { method: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {
        method,
        signal,
      };
      if (method === 'GET') {
        // GET：参数拼 query string
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(merged)) {
          if (v !== undefined && v !== null) qs.set(k, String(v));
        }
        const q = qs.toString();
        if (q) path += (path.includes('?') ? '&' : '?') + q;
      } else {
        options.body = merged;
      }
      const text = await callBackend(path, getAuthHeader(), options);
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}

/** MCP 工具定义集（tools/list 结果 → defineTool，工具名加 mcp__{server}__ 前缀防冲突） */
function defineMcpTools(
  integration: IntegrationEntry,
  tools: McpToolInfo[],
): AnyTool[] {
  return tools.map((t) => {
    const fullName = `mcp__${sanitizeToolName(integration.name)}__${sanitizeToolName(t.name)}`;
    return defineTool({
      name: fullName,
      label: t.title || t.name,
      description: t.description || `MCP 工具 ${integration.name}/${t.name}`,
      parameters: sanitizeParametersSchema(t.inputSchema),
      execute: async (_toolCallId, params, signal) => {
        const result = await mcpManager.callTool(
          integration,
          t.name,
          params as Record<string, unknown>,
          signal,
        );
        const text = mcpResultToText(result);
        const isError = Boolean((result as { isError?: boolean }).isError);
        if (isError) {
          throw new Error(`MCP 工具 ${integration.name}/${t.name} 执行失败: ${text.slice(0, 500)}`);
        }
        return { content: [{ type: 'text' as const, text }], details: {} };
      },
    });
  });
}

/**
 * 构建会话工具集（每次会话创建时调用）
 *
 * - HTTP 集成：按配置声明式生成工具
 * - MCP 集成：连接 server → tools/list 实时发现 → 转换为工具（连接失败记入 warnings，不阻断）
 */
export async function buildToolsFromIntegrations(
  getAuthHeader: AuthHeaderGetter,
): Promise<BuiltTools> {
  const integrations = await fetchIntegrations(getAuthHeader());

  const tools: AnyTool[] = [];
  const toolLabels: Record<string, string> = {};
  const toolDescriptions: string[] = [];
  const warnings: string[] = [];

  for (const integration of integrations) {
    if (integration.type === 'http') {
      const tool = defineHttpTool(integration, getAuthHeader);
      tools.push(tool);
      toolLabels[tool.name] = integration.label || integration.name;
      toolDescriptions.push(
        `- **${tool.name}**：${integration.description || integration.label || integration.name}`,
      );
    } else if (integration.type === 'mcp') {
      try {
        const mcpTools = await mcpManager.getTools(integration);
        const defined = defineMcpTools(integration, mcpTools);
        tools.push(...defined);
        for (const tool of defined) {
          toolLabels[tool.name] = tool.label;
          toolDescriptions.push(
            `- **${tool.name}**：[${integration.label || integration.name}] ${tool.description}`,
          );
        }
      } catch (err) {
        const msg = `MCP 集成 ${integration.name} 连接失败，已跳过: ${
          err instanceof Error ? err.message : String(err)
        }`;
        warnings.push(msg);
        console.warn(`[integrations] ${msg}`);
      }
    }
  }

  return {
    tools,
    toolNames: tools.map((t) => t.name),
    toolLabels,
    toolDescriptions,
    warnings,
  };
}

// ========== 测试连接（配置界面"测试"按钮） ==========

export interface McpTestResult {
  ok: boolean;
  toolCount: number;
  tools: { name: string; description?: string }[];
  error?: string;
}

/** 测试 MCP 连接（initialize + tools/list，不写入注册表） */
export async function testMcpConnection(cfg: IntegrationConfig): Promise<McpTestResult> {
  let client: Client;
  try {
    client = await connectMcpClient(cfg);
  } catch (err) {
    return {
      ok: false,
      toolCount: 0,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    const { tools } = await client.listTools(undefined, { timeout: config.mcpConnectTimeoutMs });
    return {
      ok: true,
      toolCount: (tools ?? []).length,
      tools: (tools ?? []).map((t) => ({ name: t.name, description: t.description })),
    };
  } catch (err) {
    return {
      ok: false,
      toolCount: 0,
      tools: [],
      error: `连接成功但 tools/list 失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    client.close().catch(() => undefined);
  }
}
