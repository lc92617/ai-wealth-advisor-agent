/**
 * 自定义工具集：汇总导出 + 共用后端 HTTP 调用封装
 *
 * 工具通过 defineTool 定义（parameters 为 TypeBox schema），
 * HTTP 调用 Python FastAPI 后端（透传用户认证头）。
 * 错误必须 throw（pi 约定才会标记 isError），并附可读中文错误信息。
 */

import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { config } from '../config.js';

/** 工具名 → 中文标签（前端工具卡片展示用，保持与 SSE 事件契约一致） */
export const TOOL_LABELS: Record<string, string> = {
  fund_qa: '基金规则问答',
  research: '投研分析',
  wealth_advisor: '财富顾问',
  wealth_kb: '财富知识库',
  finance_data: '金融数据',
};

/** 启用的工具名白名单（pi tools 参数，仅自定义工具） */
export const TOOL_NAMES = Object.keys(TOOL_LABELS);

/** 后端 HTTP 调用选项 */
export interface CallBackendOptions {
  /** HTTP 方法 */
  method?: 'GET' | 'POST';
  /** 请求体（POST 时自动 JSON 序列化） */
  body?: unknown;
  /** 中断信号（用户停止生成时透传） */
  signal?: AbortSignal;
  /** 超时毫秒数（默认对齐后端 REQUEST_TIMEOUT=600s） */
  timeoutMs?: number;
}

/** 单工具结果最大字符数（对齐 pi 内置工具 50KB 上限约定） */
const MAX_RESULT_CHARS = 50_000;

/** 截断文本，超出时附加提示 */
export function truncateResult(text: string, max = MAX_RESULT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[结果已截断：原始长度 ${text.length} 字符，超出 ${max} 上限]`;
}

/**
 * 调用 Python FastAPI 后端
 * @param path API 路径（如 /api/v1/fund-qa）
 * @param authHeader 用户认证头（Bearer JWT / X-API-Key），透传
 * @param options 调用选项
 * @returns 后端响应的 JSON（序列化为文本供 LLM 消费）
 */
export async function callBackend(
  path: string,
  authHeader: string | undefined,
  options: CallBackendOptions = {},
): Promise<string> {
  const { method = 'POST', body, signal, timeoutMs = config.toolTimeoutMs } = options;
  const url = `${config.backendUrl}${path}`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authHeader?.startsWith('Bearer ')) {
    headers['Authorization'] = authHeader;
  } else if (authHeader?.startsWith('X-API-Key')) {
    // 兼容 "X-API-Key: abc" 与 "X-API-Key abc" 两种内部表示
    const key = authHeader.slice('X-API-Key'.length).replace(/^[:\s]+/, '').trim();
    if (key) headers['X-API-Key'] = key;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('工具调用超时')), timeoutMs);
  // 串联外部中断信号（用户停止生成）
  signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: method === 'POST' && body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`后端返回 HTTP ${res.status}${errText ? `: ${errText.slice(0, 500)}` : ''}`);
    }

    const json = await res.json().catch(() => null);
    const text = json !== null ? JSON.stringify(json, null, 2) : await res.text();
    return truncateResult(text);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('工具调用被中断或超时');
    }
    throw new Error(`调用后端服务失败（${path}）: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 认证头获取函数（每次工具执行时调用，支持 JWT 刷新后自动使用新 token） */
export type AuthHeaderGetter = () => string | undefined;

/**
 * 构建自定义工具集（每次会话构建，闭包捕获认证头 getter）
 * 返回类型由 defineTool 推断（ToolDefinition & AnyToolDefinition）
 */
export function buildTools(getAuthHeader: AuthHeaderGetter) {
  return [
    defineFundQaTool(getAuthHeader),
    defineResearchTool(getAuthHeader),
    defineWealthAdvisorTool(getAuthHeader),
    defineWealthKbTool(getAuthHeader),
    defineFinanceDataTool(getAuthHeader),
  ];
}

// ========== 各工具定义 ==========

function defineFundQaTool(getAuthHeader: AuthHeaderGetter) {
  return defineTool({
    name: 'fund_qa',
    label: '基金规则问答',
    description:
      '私募基金运作指引问答：合规规则、监管规定、募集设立、信息披露、投资范围、费用结构、退出清算等。输入用户关于私募基金的问题，返回权威解答。',
    parameters: Type.Object({
      query: Type.String({ description: '用户关于私募基金的问题' }),
    }),
    execute: async (_toolCallId, params, signal) => {
      const text = await callBackend('/api/v1/fund-qa', getAuthHeader(), {
        body: { query: params.query },
        signal,
      });
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}

function defineResearchTool(getAuthHeader: AuthHeaderGetter) {
  return defineTool({
    name: 'research',
    label: '投研分析',
    description:
      '深度投研分析：行业研究、投资报告生成、策略分析。五阶段流程（感知→建模→推理→决策→报告），耗时较长（10-25秒），适合需要深度分析的场景。',
    parameters: Type.Object({
      topic: Type.String({ description: '研究主题，如"新能源汽车行业投资机会"' }),
      industry: Type.Optional(Type.String({ description: '行业焦点，如"电动汽车制造"' })),
      horizon: Type.Optional(
        Type.String({ description: '投资时间范围：短期/中期/长期，默认中期' }),
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const text = await callBackend('/api/v1/research', getAuthHeader(), {
        body: {
          topic: params.topic,
          industry: params.industry ?? '综合',
          horizon: params.horizon ?? '中期',
        },
        signal,
      });
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}

function defineWealthAdvisorTool(getAuthHeader: AuthHeaderGetter) {
  return defineTool({
    name: 'wealth_advisor',
    label: '财富顾问',
    description: '财富顾问：投资规划、组合调整建议、个性化财富管理咨询。支持多轮对话上下文。',
    parameters: Type.Object({
      query: Type.String({ description: '用户的财富管理咨询问题' }),
      customer_id: Type.Optional(
        Type.String({ description: '客户画像ID，默认 customer1（平衡型）' }),
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const text = await callBackend('/api/v1/wealth-advisor', getAuthHeader(), {
        body: {
          query: params.query,
          customer_id: params.customer_id ?? 'customer1',
        },
        signal,
      });
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}

function defineWealthKbTool(getAuthHeader: AuthHeaderGetter) {
  return defineTool({
    name: 'wealth_kb',
    label: '财富知识库',
    description: '财富知识库检索：金融概念解释、产品知识、百科式问答（ETF、基金类型、投资策略等）。',
    parameters: Type.Object({
      query: Type.String({ description: '要检索的金融概念或知识问题' }),
    }),
    execute: async (_toolCallId, params, signal) => {
      const text = await callBackend('/api/v1/wealth-kb', getAuthHeader(), {
        body: { query: params.query },
        signal,
      });
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}

function defineFinanceDataTool(getAuthHeader: AuthHeaderGetter) {
  return defineTool({
    name: 'finance_data',
    label: '金融数据',
    description:
      '实时金融数据查询：股票行情、指数、财务指标（市盈率/ROE等）、宏观指标（GDP/CPI/利率）、最新资讯。任何涉及具体数据的问题都应先调用此工具。',
    parameters: Type.Object({
      query: Type.String({ description: '数据查询请求，如"上证指数最新行情"、"贵州茅台市盈率"' }),
    }),
    execute: async (_toolCallId, params, signal) => {
      const text = await callBackend('/api/v1/finance-data', getAuthHeader(), {
        body: { query: params.query },
        signal,
      });
      return { content: [{ type: 'text' as const, text }], details: {} };
    },
  });
}
