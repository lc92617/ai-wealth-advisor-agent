// 自动适配 Vite base 路径，生产环境下为 /wealth-advisor/api/v1
export const API_BASE = `${import.meta.env.BASE_URL}api/v1`
const DEFAULT_TIMEOUT = 600000 // 默认请求超时 600秒（10分钟），与后端request_timeout对齐

// ========== 认证管理 ==========

const TOKEN_KEY = 'wealth_advisor_tokens'

interface TokenStore {
  accessToken: string
  refreshToken: string
  expiresAt: number // 过期时间戳
}

let _tokenStore: TokenStore | null = null

function getTokenStore(): TokenStore | null {
  if (_tokenStore) return _tokenStore
  try {
    const raw = localStorage.getItem(TOKEN_KEY)
    if (raw) {
      _tokenStore = JSON.parse(raw)
      return _tokenStore
    }
  } catch { /* ignore */ }
  return null
}

function setTokenStore(store: TokenStore) {
  _tokenStore = store
  localStorage.setItem(TOKEN_KEY, JSON.stringify(store))
}

/**
 * 带超时控制的 fetch 封装
 * 解决浏览器默认超时过长（通常120s+）导致用户体验差的问题
 */
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeout: number = DEFAULT_TIMEOUT): Promise<Response> {
  const controller = new AbortController()
  // 合并外部 signal 和内部 timeout signal
  const existingSignal = options.signal
  if (existingSignal) {
    existingSignal.addEventListener('abort', () => controller.abort(existingSignal.reason))
  }
  const timeoutId = setTimeout(() => controller.abort(new Error('请求超时')), timeout)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
    return response
  } finally {
    clearTimeout(timeoutId)
  }
}

function clearTokenStore() {
  _tokenStore = null
  localStorage.removeItem(TOKEN_KEY)
}

export function getAccessToken(): string | null {
  const store = getTokenStore()
  if (!store || Date.now() > store.expiresAt) {
    return null
  }
  return store.accessToken
}

function getHeaders(apiKey?: string): HeadersInit {
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
  }
  const token = getAccessToken()
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  } else if (apiKey) {
    headers['X-API-Key'] = apiKey
  }
  return headers
}

// ========== 认证API ==========

export interface AuthUser {
  id: number
  username: string
  display_name: string
}

export interface AuthResponse {
  access_token: string
  refresh_token: string
  token_type: string
  user: AuthUser
}

export async function register(
  username: string,
  password: string,
  displayName: string = '',
): Promise<AuthResponse> {
  const res = await fetchWithTimeout(`${API_BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, display_name: displayName }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: '注册失败' }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  const data: AuthResponse = await res.json()
  // 存储token，设定过期时间（2小时减去5分钟缓冲）
  setTokenStore({
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (2 * 60 - 5) * 60 * 1000,
  })
  return data
}

export async function login(username: string, password: string): Promise<AuthResponse> {
  const res = await fetchWithTimeout(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: '登录失败' }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  const data: AuthResponse = await res.json()
  setTokenStore({
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + (2 * 60 - 5) * 60 * 1000,
  })
  return data
}

export async function refreshAccessToken(): Promise<AuthResponse | null> {
  const store = getTokenStore()
  if (!store?.refreshToken) return null
  try {
    const res = await fetchWithTimeout(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: store.refreshToken }),
    })
    if (!res.ok) {
      clearTokenStore()
      return null
    }
    const data: AuthResponse = await res.json()
    setTokenStore({
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + (2 * 60 - 5) * 60 * 1000,
    })
    return data
  } catch {
    return null
  }
}

export async function getCurrentUser(): Promise<AuthUser | null> {
  const token = getAccessToken()
  if (!token) return null
  try {
    const res = await fetchWithTimeout(`${API_BASE}/auth/me`, {
      headers: { 'Authorization': `Bearer ${token}` },
    })
    if (!res.ok) return null
    return res.json()
  } catch {
    return null
  }
}

export function logout() {
  clearTokenStore()
}

// ========== 业务API ==========

export interface FundQAResponse {
  query: string
  answer: string
  category: string
}

export interface ResearchResponse {
  topic: string
  industry: string
  horizon: string
  report: string
  error?: string
}

export interface WealthAdvisorResponse {
  query: string
  response: string
  processing_mode: string
  error?: string
}

export interface WealthKBResponse {
  query: string
  answer: string
  sources?: Array<Record<string, unknown>>
}

export async function fundQA(query: string, threadId?: string, apiKey?: string, signal?: AbortSignal): Promise<FundQAResponse> {
  const res = await fetchWithTimeout(`${API_BASE}/fund-qa`, {
    method: 'POST',
    headers: getHeaders(apiKey),
    body: JSON.stringify({ query, thread_id: threadId || null }),
    signal,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: '请求失败' }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

export async function research(
  topic: string,
  industry: string = '综合',
  horizon: string = '中期',
  threadId?: string,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<ResearchResponse> {
  const res = await fetchWithTimeout(`${API_BASE}/research`, {
    method: 'POST',
    headers: getHeaders(apiKey),
    body: JSON.stringify({ topic, industry, horizon, thread_id: threadId || null }),
    signal,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: '请求失败' }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

export async function wealthAdvisor(
  query: string,
  customerId: string = 'customer1',
  threadId?: string,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<WealthAdvisorResponse> {
  const res = await fetchWithTimeout(`${API_BASE}/wealth-advisor`, {
    method: 'POST',
    headers: getHeaders(apiKey),
    body: JSON.stringify({ query, customer_id: customerId, thread_id: threadId }),
    signal,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: '请求失败' }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

export async function wealthKB(
  query: string,
  threadId?: string,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<WealthKBResponse> {
  const res = await fetchWithTimeout(`${API_BASE}/wealth-kb`, {
    method: 'POST',
    headers: getHeaders(apiKey),
    body: JSON.stringify({ query, thread_id: threadId || null }),
    signal,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: '请求失败' }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

/** 流式投研分析 - 通过SSE实时获取五阶段进度，支持多轮对话 */
export async function researchStream(
  topic: string,
  industry: string = '综合',
  horizon: string = '中期',
  threadId?: string,
  apiKey?: string,
  onStage?: (stage: string, name: string, message: string) => void,
  onStageDone?: (stage: string, name: string, summary: string) => void,
  onComplete?: (report: string) => void,
  onError?: (error: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const params = new URLSearchParams({ topic, industry, horizon })
  if (threadId) {
    params.set('thread_id', threadId)
  }
  const headers: HeadersInit = {}
  if (apiKey) {
    headers['X-API-Key'] = apiKey
  }
  const url = `${API_BASE}/research/stream?${params}`

  // 10分钟超时控制（流式连接需要较长时间）
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(new Error('请求超时')), DEFAULT_TIMEOUT)
  if (signal) {
    signal.addEventListener('abort', () => controller.abort(signal.reason))
  }

  try {
    const response = await fetch(url, { headers, signal: controller.signal })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }

    const reader = response.body?.getReader()
    if (!reader) throw new Error('无法读取流数据')

    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (controller.signal.aborted) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        try {
          const event = JSON.parse(line.slice(6))
          if (event.event === 'stage_start') {
            onStage?.(event.stage, event.name, event.message)
          } else if (event.event === 'stage_done') {
            onStageDone?.(event.stage, event.name, event.summary)
          } else if (event.event === 'complete') {
            onComplete?.(event.report)
          } else if (event.error) {
            onError?.(event.error)
          }
        } catch {
          // 忽略解析错误
        }
      }
    }
  } finally {
    clearTimeout(timeoutId)
  }
}

/** 加载历史对话线程的消息列表 */
export async function loadThreadMessages(threadId: string): Promise<Array<{ role: string; content: string }>> {
  const res = await fetchWithTimeout(`${API_BASE}/conversations/${threadId}`)
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }
  return res.json()
}

/* ========== 聊天 SSE 流式接口 ========== */

/** 流式请求的通用回调 */
export interface ChatStreamHandlers {
  /** 收到文本块（SSE chunk） */
  onChunk?: (chunk: string) => void
  /** 财富顾问：处理模式提示（reactive / deliberative） */
  onMode?: (mode: string) => void
}

function buildChatStreamHeaders(apiKey?: string): HeadersInit {
  const headers: HeadersInit = {}
  const token = getAccessToken()
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  } else if (apiKey) {
    headers['X-API-Key'] = apiKey
  }
  return headers
}

/**
 * 通用 SSE 流式消费：
 * - 逐行解析 `data: {json}`，支持 chunk / mode / done / error 事件
 * - 网络异常、HTTP 错误、服务端 error 事件均以 throw 形式上报
 */
async function consumeChatStream(
  url: string,
  handlers: ChatStreamHandlers,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(new Error('请求超时')), DEFAULT_TIMEOUT)
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', () => controller.abort(signal.reason))
  }

  try {
    const response = await fetch(url, {
      headers: buildChatStreamHeaders(apiKey),
      signal: controller.signal,
    })
    if (!response.ok) {
      const err = await response.json().catch(() => ({ detail: `请求失败 (HTTP ${response.status})` }))
      throw new Error(err.detail || `HTTP ${response.status}`)
    }

    const reader = response.body?.getReader()
    if (!reader) throw new Error('无法读取流数据')

    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (controller.signal.aborted) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        let event: Record<string, unknown>
        try {
          event = JSON.parse(line.slice(6))
        } catch {
          continue
        }
        // 服务端主动返回错误
        if (event.error) throw new Error(String(event.error))
        // 财富顾问：处理模式提示
        if (event.status === 'mode' && typeof event.mode === 'string') {
          handlers.onMode?.(event.mode)
        } else if (typeof event.chunk === 'string') {
          handlers.onChunk?.(event.chunk)
        }
        if (event.done) return
      }
    }
  } finally {
    clearTimeout(timeoutId)
  }
}

/** 基金问答流式接口（SSE） */
export async function fundQAStream(
  query: string,
  threadId?: string,
  apiKey?: string,
  handlers?: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const params = new URLSearchParams({ query })
  if (threadId) params.set('thread_id', threadId)
  return consumeChatStream(`${API_BASE}/fund-qa/stream?${params}`, handlers || {}, apiKey, signal)
}

/** 财富知识库问答流式接口（SSE） */
export async function wealthKBStream(
  query: string,
  threadId?: string,
  apiKey?: string,
  handlers?: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const params = new URLSearchParams({ query })
  if (threadId) params.set('thread_id', threadId)
  return consumeChatStream(`${API_BASE}/wealth-kb/stream?${params}`, handlers || {}, apiKey, signal)
}

/** 财富顾问流式接口（SSE） */
export async function wealthAdvisorStream(
  query: string,
  customerId = 'customer1',
  threadId?: string,
  apiKey?: string,
  handlers?: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const params = new URLSearchParams({ query, customer_id: customerId })
  if (threadId) params.set('thread_id', threadId)
  return consumeChatStream(`${API_BASE}/wealth-advisor/stream?${params}`, handlers || {}, apiKey, signal)
}

/* ========== 智能体 Agent 对话（SSE，agent-server:8003） ========== */

/** 智能体服务基础地址（nginx 代理 /wealth-advisor/api/agent → agent-server） */
const AGENT_API_BASE = `${import.meta.env.BASE_URL}api/agent`

/** 智能体 SSE 事件回调 */
export interface AgentStreamHandlers {
  /** 会话确认（服务端返回 session_id，用于多轮上下文） */
  onSession?: (sessionId: string) => void
  /** 文本增量 */
  onChunk?: (delta: string) => void
  /** 工具调用开始 */
  onToolUse?: (tc: { tool_call_id: string; name: string; label: string; args: Record<string, unknown> }) => void
  /** 工具调用结束 */
  onToolResult?: (tc: { tool_call_id: string; name: string; label: string; is_error: boolean; preview: string }) => void
}

/**
 * 智能体流式对话（POST SSE）
 * 事件契约：session / message_start / content_delta / tool_use / tool_result / message_end / error / done
 * 服务端 error 事件与 HTTP 错误以 throw 上报；done 事件正常返回
 */
export async function agentChatStream(
  message: string,
  sessionId?: string,
  apiKey?: string,
  handlers?: AgentStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(new Error('请求超时')), DEFAULT_TIMEOUT)
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', () => controller.abort(signal.reason))
  }

  try {
    const response = await fetch(`${AGENT_API_BASE}/chat`, {
      method: 'POST',
      headers: {
        ...buildChatStreamHeaders(apiKey),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message, session_id: sessionId || undefined }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const err = await response.json().catch(() => ({ detail: `请求失败 (HTTP ${response.status})` }))
      throw new Error(err.detail || `HTTP ${response.status}`)
    }

    const reader = response.body?.getReader()
    if (!reader) throw new Error('无法读取流数据')

    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (controller.signal.aborted) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        let event: Record<string, unknown>
        try {
          event = JSON.parse(line.slice(6))
        } catch {
          continue
        }
        switch (event.event) {
          case 'session':
            if (typeof event.session_id === 'string') handlers?.onSession?.(event.session_id)
            break
          case 'content_delta':
            if (typeof event.delta === 'string') handlers?.onChunk?.(event.delta)
            break
          case 'tool_use':
            handlers?.onToolUse?.({
              tool_call_id: String(event.tool_call_id),
              name: String(event.name),
              label: String(event.label),
              args: (event.args as Record<string, unknown>) || {},
            })
            break
          case 'tool_result':
            handlers?.onToolResult?.({
              tool_call_id: String(event.tool_call_id),
              name: String(event.name),
              label: String(event.label),
              is_error: Boolean(event.is_error),
              preview: typeof event.preview === 'string' ? event.preview : '',
            })
            break
          case 'error':
            throw new Error(String(event.error || '智能体服务错误'))
          case 'done':
            return
        }
      }
    }
  } finally {
    clearTimeout(timeoutId)
  }
}

/** 停止智能体生成（显式停止；断开 SSE 连接时服务端也会自动中止） */
export async function stopAgentChat(sessionId: string, apiKey?: string): Promise<void> {
  await fetchWithTimeout(`${AGENT_API_BASE}/chat/stop`, {
    method: 'POST',
    headers: getHeaders(apiKey),
    body: JSON.stringify({ session_id: sessionId }),
  })
}

/* ========== 智能体集成注册中心（后端 agent_integrations 表统一管理） ========== */

/** 集成条目（后端返回） */
export interface AgentIntegration {
  name: string
  type: 'http' | 'mcp'
  label: string
  description: string | null
  enabled: boolean
  config: Record<string, unknown>
  tool_count: number
  last_tested_at: string | null
  last_test_status: string | null
  last_test_message: string | null
  created_at: string
  updated_at: string
}

/** 创建/更新集成载荷 */
export interface IntegrationUpsertPayload {
  name: string
  type: 'http' | 'mcp'
  label: string
  description?: string | null
  enabled: boolean
  config: Record<string, unknown>
}

/** MCP 连接测试结果（agent-server 返回） */
export interface IntegrationTestResult {
  ok: boolean
  toolCount: number
  tools: { name: string; description?: string }[]
  error?: string
}

async function integrationRequest<T>(
  path: string,
  options: RequestInit = {},
  apiKey?: string,
): Promise<T> {
  const res = await fetchWithTimeout(`${API_BASE}/integrations${path}`, {
    ...options,
    headers: getHeaders(apiKey),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

/** 集成列表 */
export async function listIntegrations(apiKey?: string): Promise<AgentIntegration[]> {
  return integrationRequest<AgentIntegration[]>('', {}, apiKey)
}

/** 创建集成 */
export async function createIntegration(
  payload: IntegrationUpsertPayload,
  apiKey?: string,
): Promise<AgentIntegration> {
  return integrationRequest<AgentIntegration>('', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, apiKey)
}

/** 更新集成（配置变更会清除测试状态，新会话生效） */
export async function updateIntegration(
  name: string,
  payload: IntegrationUpsertPayload,
  apiKey?: string,
): Promise<AgentIntegration> {
  return integrationRequest<AgentIntegration>(`/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  }, apiKey)
}

/** 快速启停集成（新会话生效） */
export async function toggleIntegration(
  name: string,
  enabled: boolean,
  apiKey?: string,
): Promise<void> {
  await integrationRequest(
    `/${encodeURIComponent(name)}/enabled?enabled=${enabled}`,
    { method: 'PATCH' },
    apiKey,
  )
}

/** 删除集成 */
export async function deleteIntegration(name: string, apiKey?: string): Promise<void> {
  await integrationRequest(`/${encodeURIComponent(name)}`, { method: 'DELETE' }, apiKey)
}

/** 批量导入标准 mcpServers 格式（Claude Desktop / Cursor 通用格式） */
export async function importIntegrations(
  mcpServers: Record<string, unknown>,
  overwrite = false,
  apiKey?: string,
): Promise<{ imported: string[]; skipped: string[]; errors: string[] }> {
  return integrationRequest('/import', {
    method: 'POST',
    body: JSON.stringify({ mcp_servers: mcpServers, overwrite }),
  }, apiKey)
}

/** 导出 MCP 集成为标准 mcpServers 格式 */
export async function exportIntegrations(
  apiKey?: string,
): Promise<{ mcpServers: Record<string, unknown> }> {
  return integrationRequest('/export', {}, apiKey)
}

/**
 * 测试集成连接（agent-server 执行：MCP initialize + tools/list；HTTP 端点探测）
 * 测试结果自动回写后端注册中心
 */
export async function testIntegration(
  name: string,
  type: 'http' | 'mcp',
  config: Record<string, unknown>,
  apiKey?: string,
): Promise<IntegrationTestResult> {
  const res = await fetchWithTimeout(`${AGENT_API_BASE}/integrations/test`, {
    method: 'POST',
    headers: getHeaders(apiKey),
    body: JSON.stringify({ name, type, config }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

/* ========== 恐惧贪婪指数 API ========== */

/** 5 因子得分（0-100） */
export interface FearGreedFactors {
  score_volume: number | null
  score_erp: number | null
  score_strength: number | null
  score_safehaven: number | null
  score_margin: number | null
}

/** 每日恐惧贪婪指数记录 */
export interface FearGreedRecord {
  trade_date: string
  trade_date_cn?: string | null
  fgi: number | null
  label: string
  emoji?: string
  /** 5 因子得分（展开在顶层） */
  score_volume?: number | null
  score_erp?: number | null
  score_strength?: number | null
  score_safehaven?: number | null
  score_margin?: number | null
  /** 原始指标 */
  erp?: number | null
  margin_ratio_pct?: number | null
  amount_yi?: number | null
  amount_ma20_yi?: number | null
  high_pct?: number | null
  safehaven_pct?: number | null
  close?: number | null
  /** HTML/CSV 全文快照（仅 include_content=true 时返回） */
  html_content?: string
  csv_content?: string
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

/** 生成接口返回 */
export interface FearGreedGenerateResult {
  trade_date: string
  trade_date_cn?: string | null
  fgi: number | null
  label: string
  emoji?: string
  factors: FearGreedFactors
  raw: Record<string, number | null>
  history?: Record<string, unknown> | null
  html_url: string
  csv_url: string
  saved: boolean
}


export interface PushWeworkParams {
  trade_date?: string
  touser?: string
  toparty?: string
  totag?: string
  agent_id?: number
  base_url?: string
  markdown?: boolean
}


export interface PushWeworkResult {
  ok: boolean
  msgtype: string
  trade_date: string
  url: string
  resp: Record<string, unknown>
}


/** 按交易日查询恐惧贪婪指数；includeContent=true 时一并返回 HTML/CSV 全文 */
export async function getFearGreedByDate(
  tradeDate: string,
  apiKey?: string,
  includeContent = false,
): Promise<FearGreedRecord> {
  const params = new URLSearchParams({ include_content: String(includeContent) })
  const res = await fetchWithTimeout(
    `${API_BASE}/fear-greed/${encodeURIComponent(tradeDate)}?${params}`,
    { headers: getHeaders(apiKey) },
  )
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

/** 获取最新交易日的恐惧贪婪指数 */
export async function getLatestFearGreed(apiKey?: string): Promise<FearGreedRecord> {
  const res = await fetchWithTimeout(`${API_BASE}/fear-greed/latest`, {
    headers: getHeaders(apiKey),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}

/** 生成当日恐惧贪婪指数并入库（不落地本地文件） */
export async function generateFearGreed(
  apiKey?: string,
  dataXlsx?: string,
): Promise<FearGreedGenerateResult> {
  const res = await fetchWithTimeout(
    `${API_BASE}/fear-greed/generate`,
    {
      method: 'POST',
      headers: getHeaders(apiKey),
      body: JSON.stringify({ data_xlsx: dataXlsx || null }),
    },
    DEFAULT_TIMEOUT,
  )
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}


/** 上传 Wind 底稿 Excel，计算并生成当日恐惧贪婪指数并入库 */
export async function uploadFearGreedExcel(
  file: File,
  apiKey?: string,
): Promise<FearGreedGenerateResult> {
  const form = new FormData()
  form.append('file', file)
  // FormData 不能手动设置 Content-Type，需保留浏览器自动生成的 multipart boundary
  const headers: Record<string, string> = {}
  const token = getAccessToken()
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  } else if (apiKey) {
    headers['X-API-Key'] = apiKey
  }
  const res = await fetchWithTimeout(
    `${API_BASE}/fear-greed/upload-generate`,
    { method: 'POST', headers, body: form },
    DEFAULT_TIMEOUT,
  )
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}


/** push to wework */
export async function pushFearGreedToWework(
  params: PushWeworkParams,
  apiKey?: string,
): Promise<PushWeworkResult> {
  const res = await fetchWithTimeout(
    `${API_BASE}/fear-greed/push-wework`,
    { method: 'POST', headers: getHeaders(apiKey), body: JSON.stringify(params) },
    DEFAULT_TIMEOUT,
  )
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }))
    throw new Error(err.detail || `HTTP ${res.status}`)
  }
  return res.json()
}