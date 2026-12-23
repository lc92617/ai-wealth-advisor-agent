import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { defineTool } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import { config } from './config.js';
import { logger } from './logger.js';

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  kind: string;
  parameters: Record<string, unknown>;
  config: ToolConfig;
}

interface ToolConfig {
  endpoint?: string;
  endpointEnv?: string;
  tokenEnv?: string;
  cookieEnv?: string;
  clientIdEnv?: string;
  clientSecretEnv?: string;
  userNameEnv?: string;
  kbIds?: number[];
  tool?: string;
  argument?: string;
  requiredTab?: string;
  prompt?: string;
  input?: string;
  defaults?: Record<string, string>;
  flows?: Record<string, string>;
  keywords?: Record<string, string[]>;
  steps?: {
    prompt: string;
    output: string;
    source?: string;
    requireSource?: boolean;
    when?: { field: string; equals?: string; notEquals?: string };
  }[];
}

export type Completion = (prompt: string, task: string, signal: AbortSignal) => Promise<string>;
type Tool = ReturnType<typeof defineTool>;
export interface BuiltTools {
  tools: Tool[];
  toolNames: string[];
  toolLabels: Record<string, string>;
  toolDescriptions: string[];
}

function fromEnv(name: string | undefined, prefix: string): string | undefined {
  return name && name.startsWith(prefix) && /^[A-Z0-9_]+$/.test(name) ? process.env[name] : undefined;
}

function endpoint(settings: ToolConfig) {
  const value = settings.endpoint || fromEnv(settings.endpointEnv, 'LUMINA_PI_TOOL_URL_');
  if (!value) throw new Error('请在 Lumina 中配置工具的数据源');
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('工具数据源地址无效');
  }
  return url;
}

function headers(settings: ToolConfig): Record<string, string> {
  const result: Record<string, string> = {};
  const token = fromEnv(settings.tokenEnv, 'LUMINA_PI_TOOL_SECRET_');
  const cookie = fromEnv(settings.cookieEnv, 'LUMINA_PI_TOOL_SECRET_');
  if ((settings.tokenEnv && !token) || (settings.cookieEnv && !cookie)) throw new Error('工具数据源凭据未配置');
  if (token) result.Authorization = 'Bearer ' + token;
  if (cookie) result.Cookie = cookie;
  return result;
}

async function callMcp(settings: ToolConfig, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
  const url = endpoint(settings);
  const requestInit: RequestInit = { headers: headers(settings), redirect: 'error' };
  let client = new Client({ name: 'lumina-pi', version: '1.0.0' });
  try {
    try {
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit }), { signal, timeout: config.mcpConnectTimeoutMs });
    } catch (error) {
      // 仅支持 SSE 传输的数据源会在首次握手时失败，属正常回退路径。
      logger.info('tool.mcp', 'Streamable HTTP 连接失败，回退 SSE', { tool: settings.tool, origin: url.origin }, error);
      await client.close().catch(() => {});
      signal.throwIfAborted();
      client = new Client({ name: 'lumina-pi', version: '1.0.0' });
      await client.connect(new SSEClientTransport(url, { requestInit }), { signal, timeout: config.mcpConnectTimeoutMs });
    }
    const { tools } = await client.listTools(undefined, { signal, timeout: config.mcpConnectTimeoutMs });
    if (!tools.some(tool => tool.name === settings.tool && tool.annotations?.readOnlyHint === true)) {
      throw new Error('数据源未声明此工具为只读');
    }
    const result = await client.callTool({ name: settings.tool!, arguments: args }, undefined, { signal, timeout: config.toolTimeoutMs });
    if (result.isError) throw new Error('外部数据源工具返回错误');
    return JSON.stringify(result.structuredContent ?? result.content).slice(0, 30_000);
  } finally {
    await client.close().catch(() => {});
  }
}

async function callKnowledge(settings: ToolConfig, query: string, signal: AbortSignal): Promise<string> {
  const base = endpoint(settings);
  const clientId = fromEnv(settings.clientIdEnv, 'LUMINA_PI_TOOL_SECRET_');
  const secret = fromEnv(settings.clientSecretEnv, 'LUMINA_PI_TOOL_SECRET_');
  const userName = fromEnv(settings.userNameEnv, 'LUMINA_PI_TOOL_SECRET_');
  if (!clientId || !secret || !userName || !settings.kbIds?.length
      || settings.kbIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error('请配置智眸知识库的凭据和知识库 ID');
  }
  base.pathname = base.pathname.replace(/\/?$/, '/');
  const tokenResponse = await fetch(new URL('kb-api/auth/token', base), {
    method: 'POST', signal, redirect: 'error',
    headers: {
      Authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64'),
      'X-User-Name': userName, Accept: 'application/json',
    },
  });
  if (!tokenResponse.ok) throw new Error('智眸知识库认证失败');
  const token = await tokenResponse.json() as {
    code?: number; success?: boolean; data?: { access_token?: string }; access_token?: string;
  };
  const accessToken = token.data?.access_token || token.access_token;
  if (!accessToken || token.success === false || (token.code !== undefined && ![0, 200].includes(token.code))) {
    throw new Error('智眸知识库认证失败');
  }
  const response = await fetch(new URL('kb-api/v1/chat/create', base), {
    method: 'POST', signal, redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + accessToken, 'X-User-Name': userName,
      'Content-Type': 'application/json', Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      kbIds: settings.kbIds, message: [{ role: 'user', content: query }],
      reasonIncluded: false, saveChatHistory: false,
    }),
  });
  if (!response.ok || !response.body) throw new Error('智眸知识库查询失败');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let answer = '';
  function append(frame: string) {
    const payload = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n').trim();
    if (!payload || payload === '[DONE]') return;
    const event = JSON.parse(payload) as { data?: string; content?: string; event?: string; searchItem?: object };
    if (event.event === 'error' || /^event:\s*error/m.test(frame)) throw new Error('智眸知识库查询失败');
    if (typeof event.data === 'string') answer += Buffer.from(event.data, 'base64').toString('utf8');
    else if (typeof event.content === 'string') answer += event.content;
    if (event.searchItem) answer += '\n' + JSON.stringify(event.searchItem) + '\n';
  }
  try {
    while (answer.length < 30_000) {
      const { value, done } = await reader.read();
      if (done) {
        append(pending);
        break;
      }
      const frames = (pending + value).split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      if (pending.length > 200_000) throw new Error('智眸知识库响应超限');
      for (const frame of frames) {
        append(frame);
        if (answer.length >= 30_000) break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!answer.trim()) throw new Error('智眸知识库未返回资料');
  return answer.slice(0, 30_000);
}

async function callFinance(settings: ToolConfig, query: string, signal: AbortSignal): Promise<string> {
  const url = endpoint(settings);
  const auth = { 'Content-Type': 'application/json', ...headers(settings) };
  const flows = settings.flows ?? {};
  const selected = Object.entries(settings.keywords ?? {}).filter(([name, words]) =>
    name !== 'search' && flows[name] && words.some(word => query.includes(word)));
  async function request(flowId: string) {
    const target = new URL(url);
    for (const [key, value] of Object.entries({
      mode: 'WORK_FLOW', releaseState: '1', debugStream: 'false', sessionId: '1',
      flowId, inputVariableValue: JSON.stringify({ query }),
    })) target.searchParams.set(key, value);
    try {
      const response = await fetch(target, { headers: auth, signal, redirect: 'error' });
      if (!response.ok) {
        logger.warn('tool.flow', '金融数据源响应异常', { flowId, status: response.status });
        return '';
      }
      const payload = await response.json() as { code?: number; data?: string | { text?: string } };
      if (payload.code !== 0 || !payload.data) {
        logger.warn('tool.flow', '金融数据源未返回数据', { flowId, code: payload.code });
        return '';
      }
      const value = typeof payload.data === 'string' ? payload.data : payload.data.text ?? JSON.stringify(payload.data);
      return value.trim().slice(0, 4000);
    } catch (error) {
      signal.throwIfAborted();
      logger.warn('tool.flow', '金融数据源请求失败', { flowId }, error);
      return '';
    }
  }
  const results = (await Promise.all(selected.map(async ([name]) => [name, await request(flows[name])] as const)))
    .filter(([, value]) => value);
  if (!results.length && flows.search) {
    const general = await request(flows.search);
    if (general) results.push(['search', general]);
  }
  if (!results.length) throw new Error('金融数据源未返回可用数据');
  return results.map(([source, value]) => `[${source}] ${value}`).join('\n\n');
}

function render(prompt: string, values: Record<string, string>) {
  return prompt.replace(/\{\{|\}\}|\{([a-zA-Z_]+)\}/g, (token, key?: string) =>
    key ? values[key] ?? token : token[0]);
}

function conditionValue(value: string) {
  const match = /"processing_mode"\s*:\s*"(reactive|deliberative)"/.exec(value);
  return match?.[1] ?? 'reactive';
}

export function buildLuminaTools(
  definitions: ToolDefinition[], prompts: ReadonlyMap<string, string>, tabs: readonly string[], complete: Completion,
): BuiltTools {
  const permitted = definitions.filter(def => !def.config.requiredTab || tabs.includes(def.config.requiredTab));
  const byName = new Map(permitted.map(tool => [tool.name, tool]));

  function requiredPrompt(name: string) {
    const prompt = prompts.get(name);
    if (!prompt) throw new Error(`工具提示词尚未发布: ${name}`);
    return prompt;
  }

  async function execute(tool: ToolDefinition, args: Record<string, unknown>, signal: AbortSignal, chain: string[]): Promise<string> {
    if (chain.includes(tool.name) || chain.length >= 4) throw new Error('工具引用存在循环或超过调用深度');
    signal.throwIfAborted();
    const settings = tool.config;
    if (tool.kind === 'MCP' || tool.kind === 'KNOWLEDGE') {
      const source = tool.kind === 'KNOWLEDGE'
        ? await callKnowledge(settings, String(args.query ?? ''), signal)
        : await callMcp(settings, settings.argument ? { [settings.argument]: args.query } : args, signal);
      // 嵌套检索直接返回原始证据，避免把摘要当成法规原文。
      return settings.prompt && !chain.length
        ? complete(requiredPrompt(settings.prompt), `用户问题：${String(args.query ?? '')}\n知识库结果：${source}`, signal)
        : source;
    }
    if (tool.kind === 'FLOW') return callFinance(settings, String(args.query ?? ''), signal);
    if (tool.kind !== 'WORKFLOW' || !settings.steps?.length || settings.steps.length > 12) {
      throw new Error('工具执行配置无效');
    }

    const values: Record<string, string> = { ...settings.defaults };
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string') values[key] = value;
    }
    const query = values[settings.input ?? 'query']?.trim();
    if (!query) throw new Error('缺少工具查询内容');
    values.research_topic = query;
    values.industry_focus ??= values.industry;
    values.time_horizon ??= values.horizon;
    values.user_query = query;
    values.customer_profile ||= '用户尚未提供画像';
    values.current_date = new Date().toISOString().slice(0, 10);

    for (const step of settings.steps) {
      if (step.when) {
        const actual = conditionValue(values[step.when.field] ?? '');
        if (step.when.equals && actual !== step.when.equals) continue;
        if (step.when.notEquals && actual === step.when.notEquals) continue;
      }
      let evidence = '';
      if (step.source) {
        const source = byName.get(step.source);
        if (source) {
          try {
            evidence = await execute(source, { query }, signal, [...chain, tool.name]);
          } catch (error) {
            signal.throwIfAborted();
            logger.warn('tool.workflow', '步骤数据源获取失败', {
              tool: tool.name, step: step.output, source: step.source, required: Boolean(step.requireSource),
            }, error);
            if (step.requireSource) throw error;
          }
        }
        if (!evidence && step.requireSource) throw new Error('缺少已授权的知识库资料');
        values.market_data = evidence || '本次未取得外部市场数据，请明确说明。';
      }
      const prompt = render(requiredPrompt(step.prompt), values);
      values[step.output] = await complete(prompt, `用户问题：${query}${evidence ? '\n数据源结果：' + evidence : ''}`, signal);
    }
    return values.answer || '工具未生成答案';
  }

  const tools = permitted.map(def => defineTool({
    name: def.name, label: def.label, description: def.description, parameters: def.parameters as TSchema,
    execute: async (_id, args, signal) => {
      const deadline = AbortSignal.timeout(config.toolTimeoutMs);
      const result = await execute(def, args as Record<string, unknown>, signal ? AbortSignal.any([signal, deadline]) : deadline, []);
      return { content: [{ type: 'text', text: result.slice(0, 50_000) }], details: {} };
    },
  }));
  return {
    tools,
    toolNames: tools.map(tool => tool.name),
    toolLabels: Object.fromEntries(tools.map(tool => [tool.name, tool.label])),
    toolDescriptions: tools.map(tool => `- ${tool.name}：${tool.description}`),
  };
}
