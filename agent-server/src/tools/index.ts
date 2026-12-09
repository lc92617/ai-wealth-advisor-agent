/**
 * 共用后端 HTTP 调用封装
 *
 * 工具定义已迁移至 integrations.ts（集成注册中心动态构建）：
 * - HTTP 工具：按后端 agent_integrations 表的声明式配置生成
 * - MCP 工具：连接 MCP server 后 tools/list 实时发现
 *
 * 本文件仅保留基础设施：callBackend / truncateResult / AuthHeaderGetter。
 * 错误必须 throw（pi 约定才会标记 isError），并附可读中文错误信息。
 */

import { config } from '../config.js';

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
  const managed = Boolean(config.proxyKey);
  const pathname = path.split('?', 1)[0];
  if (managed && (!/^\/api\/v1(?:\/[A-Za-z0-9_.-]+)+$/.test(pathname)
      || pathname.split('/').some((part) => part === '.' || part === '..'))) {
    throw new Error('工具端点须为工作台 API 路径');
  }
  const baseUrl = managed ? `${config.gatewayUrl}/wealth-advisor` : config.backendUrl;
  const url = `${baseUrl}${path}`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authHeader?.startsWith('Bearer ')) {
    headers['Authorization'] = authHeader;
  } else if (!managed && authHeader?.startsWith('X-API-Key')) {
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
      redirect: managed ? 'error' : 'follow',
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
