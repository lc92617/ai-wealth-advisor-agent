import { useCallback, useEffect, useState } from 'react'
import {
  X, Plus, Plug, Globe, Server, Trash2, Pencil, FlaskConical, Upload,
  CheckCircle2, XCircle, Loader2, RefreshCw,
} from 'lucide-react'
import {
  listIntegrations, createIntegration, updateIntegration, toggleIntegration,
  deleteIntegration, importIntegrations, testIntegration,
  type AgentIntegration, type IntegrationUpsertPayload, type IntegrationTestResult,
} from '../api'
import { useChatStore } from '../store'

interface Props {
  isOpen: boolean
  onClose: () => void
}

/** 表单状态（http 与 mcp 字段并集） */
interface FormState {
  name: string
  type: 'http' | 'mcp'
  label: string
  description: string
  enabled: boolean
  // http
  endpoint: string
  method: 'POST' | 'GET'
  parametersJson: string
  defaultsJson: string
  // mcp
  url: string
  headersJson: string
  command: string
  argsJson: string
  envJson: string
}

const EMPTY_FORM: FormState = {
  name: '', type: 'mcp', label: '', description: '', enabled: true,
  endpoint: '', method: 'POST', parametersJson: '', defaultsJson: '',
  url: '', headersJson: '', command: '', argsJson: '', envJson: '',
}

/** 安全解析 JSON（失败返回 null） */
function tryParseJson(text: string): Record<string, unknown> | null {
  const t = text.trim()
  if (!t) return {}
  try {
    const v = JSON.parse(t)
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 从集成条目填充表单 */
function formFromIntegration(it: AgentIntegration): FormState {
  const cfg = it.config ?? {}
  return {
    name: it.name,
    type: it.type,
    label: it.label ?? '',
    description: it.description ?? '',
    enabled: it.enabled,
    endpoint: String(cfg.endpoint ?? ''),
    method: String(cfg.method ?? 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST',
    parametersJson: cfg.parameters ? JSON.stringify(cfg.parameters, null, 2) : '',
    defaultsJson: cfg.defaults ? JSON.stringify(cfg.defaults, null, 2) : '',
    url: String(cfg.url ?? ''),
    headersJson: cfg.headers ? JSON.stringify(cfg.headers, null, 2) : '',
    command: String(cfg.command ?? ''),
    argsJson: Array.isArray(cfg.args) ? JSON.stringify(cfg.args, null, 2) : '',
    envJson: cfg.env ? JSON.stringify(cfg.env, null, 2) : '',
  }
}

/** 表单 → 提交载荷（JSON 字段校验失败时返回错误信息） */
function formToPayload(f: FormState): { payload: IntegrationUpsertPayload } | { error: string } {
  if (!f.name.trim()) return { error: '请填写集成名称' }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(f.name.trim())) {
    return { error: '集成名称仅允许字母/数字/连字符/下划线' }
  }

  const config: Record<string, unknown> = {}
  if (f.type === 'http') {
    if (!f.endpoint.trim().startsWith('/')) return { error: 'HTTP 工具必须配置以 / 开头的端点路径' }
    config.endpoint = f.endpoint.trim()
    config.method = f.method
    if (f.parametersJson.trim()) {
      const params = tryParseJson(f.parametersJson)
      if (!params) return { error: '参数 Schema 不是合法的 JSON 对象' }
      config.parameters = params
    }
    if (f.defaultsJson.trim()) {
      const defaults = tryParseJson(f.defaultsJson)
      if (!defaults) return { error: '参数默认值不是合法的 JSON 对象' }
      config.defaults = defaults
    }
  } else {
    if (!f.url.trim() && !f.command.trim()) return { error: 'MCP 集成必须填写 URL 或启动命令' }
    if (f.url.trim()) {
      if (!/^https?:\/\//.test(f.url.trim())) return { error: 'MCP URL 必须以 http:// 或 https:// 开头' }
      config.url = f.url.trim()
    }
    if (f.command.trim()) config.command = f.command.trim()
    if (f.headersJson.trim()) {
      const headers = tryParseJson(f.headersJson)
      if (!headers) return { error: '请求头不是合法的 JSON 对象' }
      config.headers = headers
    }
    if (f.argsJson.trim()) {
      try {
        const args = JSON.parse(f.argsJson)
        if (!Array.isArray(args)) return { error: '命令参数必须是 JSON 字符串数组' }
        config.args = args
      } catch {
        return { error: '命令参数不是合法的 JSON 数组' }
      }
    }
    if (f.envJson.trim()) {
      const env = tryParseJson(f.envJson)
      if (!env) return { error: '环境变量不是合法的 JSON 对象' }
      config.env = env
    }
  }

  return {
    payload: {
      name: f.name.trim(),
      type: f.type,
      label: f.label.trim() || f.name.trim(),
      description: f.description.trim() || null,
      enabled: f.enabled,
      config,
    },
  }
}

/**
 * 智能体集成管理面板
 *
 * 方案 C：后端统一注册中心（agent_integrations 表）
 * - HTTP 工具：声明式配置（端点 + 参数 Schema）
 * - MCP Server：标准 mcpServers 格式（url/headers 或 command/args/env）
 * - 配置变更对新会话立即生效，进行中的会话不受影响
 */
export default function IntegrationsPanel({ isOpen, onClose }: Props) {
  const { apiKey } = useChatStore()
  const [integrations, setIntegrations] = useState<AgentIntegration[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 表单状态：null=列表模式，'add'=新增，'edit'=编辑
  const [formMode, setFormMode] = useState<'list' | 'add' | 'edit'>('list')
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)

  // 粘贴导入
  const [importOpen, setImportOpen] = useState(false)
  const [importJson, setImportJson] = useState('')
  const [importOverwrite, setImportOverwrite] = useState(false)
  const [importError, setImportError] = useState('')

  // 测试状态：name → 进行中/结果
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [testResults, setTestResults] = useState<Record<string, IntegrationTestResult>>({})

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await listIntegrations(apiKey)
      setIntegrations(list)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [apiKey])

  useEffect(() => {
    if (isOpen) refresh()
  }, [isOpen, refresh])

  if (!isOpen) return null

  const showNotice = (msg: string) => {
    setNotice(msg)
    setTimeout(() => setNotice(''), 2500)
  }

  const handleToggle = async (it: AgentIntegration) => {
    try {
      await toggleIntegration(it.name, !it.enabled, apiKey)
      setIntegrations((list) =>
        list.map((x) => (x.name === it.name ? { ...x, enabled: !it.enabled } : x)),
      )
      showNotice(`已${it.enabled ? '停用' : '启用'} ${it.label || it.name}（新会话生效）`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleDelete = async (it: AgentIntegration) => {
    if (!window.confirm(`确定删除集成「${it.label || it.name}」？`)) return
    try {
      await deleteIntegration(it.name, apiKey)
      setIntegrations((list) => list.filter((x) => x.name !== it.name))
      showNotice(`已删除 ${it.label || it.name}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleTest = async (it: AgentIntegration) => {
    setTesting((m) => ({ ...m, [it.name]: true }))
    setError('')
    try {
      const result = await testIntegration(it.name, it.type, it.config, apiKey)
      setTestResults((m) => ({ ...m, [it.name]: result }))
      // 测试结果已回写后端，刷新拿最新状态
      refresh()
    } catch (e) {
      setTestResults((m) => ({
        ...m,
        [it.name]: { ok: false, toolCount: 0, tools: [], error: e instanceof Error ? e.message : String(e) },
      }))
    } finally {
      setTesting((m) => ({ ...m, [it.name]: false }))
    }
  }

  const handleSave = async () => {
    setFormError('')
    const result = formToPayload(form)
    if ('error' in result) {
      setFormError(result.error)
      return
    }
    setSaving(true)
    try {
      if (formMode === 'add') {
        await createIntegration(result.payload, apiKey)
        showNotice(`已添加集成 ${result.payload.name}`)
      } else {
        await updateIntegration(form.name, result.payload, apiKey)
        showNotice(`已更新集成 ${form.name}`)
      }
      setFormMode('list')
      setForm(EMPTY_FORM)
      refresh()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleImport = async () => {
    setImportError('')
    const parsed = tryParseJson(importJson)
    if (!parsed) {
      setImportError('不是合法的 JSON 对象')
      return
    }
    // 兼容两种粘贴格式：完整 {"mcpServers": {...}} 或直接 {...}
    const mcpServers = (parsed.mcpServers && typeof parsed.mcpServers === 'object')
      ? (parsed.mcpServers as Record<string, unknown>)
      : parsed
    try {
      const result = await importIntegrations(mcpServers, importOverwrite, apiKey)
      const parts: string[] = []
      if (result.imported.length) parts.push(`导入 ${result.imported.length} 个：${result.imported.join('、')}`)
      if (result.skipped.length) parts.push(`跳过 ${result.skipped.length} 个（已存在）`)
      if (result.errors.length) parts.push(`失败：${result.errors.join('；')}`)
      showNotice(parts.join('；') || '没有可导入的配置')
      if (result.imported.length) {
        setImportOpen(false)
        setImportJson('')
        refresh()
      }
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e))
    }
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  const inputCls =
    'w-full glass rounded-lg border border-border px-3 py-2 text-xs text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent/50 transition-colors'
  const labelCls = 'text-xs font-medium text-text-secondary mb-1.5 block'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20 backdrop-blur-sm">
      <div className="glass-card w-full max-w-3xl mx-4 rounded-2xl shadow-2xl max-h-[90vh] flex flex-col">
        {/* 头部 */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border shrink-0">
          <div className="flex items-center gap-2">
            <Plug className="h-4 w-4 text-accent" />
            <h2 className="text-sm font-semibold text-text-primary">智能体集成管理</h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-text-muted hover:text-text-primary hover:bg-bg-tertiary transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 全局提示 */}
        {(error || notice) && (
          <div className={`px-5 py-2 text-xs shrink-0 ${error ? 'text-red-500' : 'text-success'}`}>
            {error || notice}
          </div>
        )}

        <div className="overflow-y-auto px-5 py-4">
          {formMode === 'list' && !importOpen && (
            <>
              {/* 操作栏 */}
              <div className="flex items-center gap-2 mb-4">
                <button
                  onClick={() => { setForm(EMPTY_FORM); setFormError(''); setFormMode('add') }}
                  className="flex items-center gap-1.5 rounded-lg bg-accent text-white px-3 py-2 text-xs font-medium hover:bg-accent-dark transition-colors"
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加集成
                </button>
                <button
                  onClick={() => { setImportError(''); setImportOpen(true) }}
                  className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs text-text-secondary hover:border-accent/30 transition-colors"
                >
                  <Upload className="h-3.5 w-3.5" />
                  粘贴导入
                </button>
                <button
                  onClick={refresh}
                  disabled={loading}
                  className="ml-auto flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs text-text-secondary hover:border-accent/30 transition-colors disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </div>

              {/* 集成列表 */}
              {loading && integrations.length === 0 ? (
                <div className="flex items-center justify-center py-12 text-text-muted text-xs gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  加载中...
                </div>
              ) : integrations.length === 0 ? (
                <div className="text-center py-12 text-text-muted text-xs">
                  暂无集成，点击"添加集成"或"粘贴导入"开始配置
                </div>
              ) : (
                <div className="space-y-2">
                  {integrations.map((it) => {
                    const testResult = testResults[it.name]
                    const statusOk = testResult
                      ? testResult.ok
                      : it.last_test_status === 'ok'
                    const statusError = testResult
                      ? !testResult.ok
                      : it.last_test_status === 'error'
                    return (
                      <div key={it.name} className="glass rounded-xl border border-border p-3">
                        <div className="flex items-center gap-3">
                          {/* 启用开关 */}
                          <button
                            onClick={() => handleToggle(it)}
                            className={`relative w-9 h-5 rounded-full transition-colors shrink-0 ${
                              it.enabled ? 'bg-accent' : 'bg-bg-tertiary border border-border'
                            }`}
                            title={it.enabled ? '点击停用' : '点击启用'}
                          >
                            <span
                              className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${
                                it.enabled ? 'left-4' : 'left-0.5'
                              }`}
                            />
                          </button>

                          {/* 名称与类型 */}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-medium text-text-primary truncate">
                                {it.label || it.name}
                              </span>
                              <span
                                className={`shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                                  it.type === 'mcp'
                                    ? 'bg-accent/10 text-accent'
                                    : 'bg-bg-tertiary text-text-secondary'
                                }`}
                              >
                                {it.type === 'mcp' ? (
                                  <Server className="h-2.5 w-2.5" />
                                ) : (
                                  <Globe className="h-2.5 w-2.5" />
                                )}
                                {it.type === 'mcp' ? 'MCP' : 'HTTP'}
                              </span>
                              {it.type === 'mcp' && it.tool_count > 0 && (
                                <span className="shrink-0 text-[10px] text-text-muted">
                                  {it.tool_count} 个工具
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-text-muted truncate mt-0.5">
                              {it.name}
                              {it.type === 'mcp' && it.config?.url
                                ? ` · ${String(it.config.url)}`
                                : it.type === 'http' && it.config?.endpoint
                                  ? ` · ${String(it.config.endpoint)}`
                                  : ''}
                            </div>
                          </div>

                          {/* 测试状态 */}
                          {testing[it.name] ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-accent shrink-0" />
                          ) : statusOk ? (
                            <span title={it.last_test_message ?? '连接正常'}>
                              <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />
                            </span>
                          ) : statusError ? (
                            <span title={testResult?.error ?? it.last_test_message ?? '连接失败'}>
                              <XCircle className="h-3.5 w-3.5 text-red-500 shrink-0" />
                            </span>
                          ) : null}

                          {/* 操作按钮 */}
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              onClick={() => handleTest(it)}
                              disabled={testing[it.name]}
                              className="rounded-lg p-1.5 text-text-muted hover:text-accent hover:bg-bg-tertiary transition-colors disabled:opacity-50"
                              title="测试连接"
                            >
                              <FlaskConical className="h-3.5 w-3.5" />
                            </button>
                            <button
                              onClick={() => {
                                setForm(formFromIntegration(it))
                                setFormError('')
                                setFormMode('edit')
                              }}
                              className="rounded-lg p-1.5 text-text-muted hover:text-accent hover:bg-bg-tertiary transition-colors"
                              title="编辑"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              onClick={() => handleDelete(it)}
                              className="rounded-lg p-1.5 text-text-muted hover:text-red-500 hover:bg-bg-tertiary transition-colors"
                              title="删除"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {/* 测试结果详情 */}
                        {testResult && (
                          <div className={`mt-2 rounded-lg px-2.5 py-1.5 text-[10px] ${
                            testResult.ok ? 'bg-success/10 text-success' : 'bg-red-500/10 text-red-500'
                          }`}>
                            {testResult.ok
                              ? `连接成功，发现 ${testResult.toolCount} 个工具${
                                  testResult.tools.length
                                    ? `：${testResult.tools.slice(0, 5).map((t) => t.name).join('、')}${testResult.tools.length > 5 ? ' 等' : ''}`
                                    : ''
                                }`
                              : testResult.error}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              <p className="mt-4 text-[10px] text-text-muted leading-relaxed">
                配置变更对新会话立即生效，进行中的会话不受影响。MCP 工具在会话创建时实时发现（tools/list），
                支持标准 mcpServers 格式（Streamable HTTP / SSE / stdio）。
              </p>
            </>
          )}

          {/* 添加/编辑表单 */}
          {formMode !== 'list' && !importOpen && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-text-primary">
                  {formMode === 'add' ? '添加集成' : `编辑集成：${form.name}`}
                </h3>
                <button
                  onClick={() => { setFormMode('list'); setForm(EMPTY_FORM); setFormError('') }}
                  className="text-xs text-text-muted hover:text-text-primary transition-colors"
                >
                  返回列表
                </button>
              </div>

              {/* 类型选择（编辑时不可改） */}
              <div className="flex gap-2">
                {(['mcp', 'http'] as const).map((t) => (
                  <button
                    key={t}
                    onClick={() => formMode === 'add' && set('type', t)}
                    disabled={formMode === 'edit'}
                    className={`flex-1 flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs transition-all disabled:opacity-60 ${
                      form.type === t
                        ? 'border-accent bg-accent/10 text-accent font-medium'
                        : 'border-border text-text-secondary hover:border-accent/30'
                    }`}
                  >
                    {t === 'mcp' ? <Server className="h-3.5 w-3.5" /> : <Globe className="h-3.5 w-3.5" />}
                    {t === 'mcp' ? 'MCP Server' : 'HTTP 工具'}
                  </button>
                ))}
              </div>

              {/* 基本信息 */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>集成名称 *</label>
                  <input
                    value={form.name}
                    onChange={(e) => set('name', e.target.value)}
                    disabled={formMode === 'edit'}
                    placeholder={form.type === 'mcp' ? '如 afa-mcp' : '如 fund_qa'}
                    className={`${inputCls} disabled:opacity-60`}
                  />
                </div>
                <div>
                  <label className={labelCls}>展示标签</label>
                  <input
                    value={form.label}
                    onChange={(e) => set('label', e.target.value)}
                    placeholder="前端工具卡片显示名"
                    className={inputCls}
                  />
                </div>
              </div>
              <div>
                <label className={labelCls}>工具描述（进入系统提示词）</label>
                <textarea
                  value={form.description}
                  onChange={(e) => set('description', e.target.value)}
                  rows={2}
                  placeholder="描述该工具的能力与适用场景，LLM 依据此描述决定何时调用"
                  className={inputCls}
                />
              </div>

              {/* MCP 配置 */}
              {form.type === 'mcp' && (
                <>
                  <div>
                    <label className={labelCls}>服务 URL（HTTP/SSE）</label>
                    <input
                      value={form.url}
                      onChange={(e) => set('url', e.target.value)}
                      placeholder="http://host:port/mcp"
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>请求头（JSON，如 Authorization）</label>
                    <textarea
                      value={form.headersJson}
                      onChange={(e) => set('headersJson', e.target.value)}
                      rows={3}
                      placeholder={'{\n  "Authorization": "Bearer xxx"\n}'}
                      className={`${inputCls} font-mono`}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>启动命令（stdio，可选）</label>
                      <input
                        value={form.command}
                        onChange={(e) => set('command', e.target.value)}
                        placeholder="如 npx / python server.py"
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>命令参数（JSON 数组）</label>
                      <input
                        value={form.argsJson}
                        onChange={(e) => set('argsJson', e.target.value)}
                        placeholder='["--port", "9000"]'
                        className={`${inputCls} font-mono`}
                      />
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>环境变量（JSON，stdio 可选）</label>
                    <input
                      value={form.envJson}
                      onChange={(e) => set('envJson', e.target.value)}
                      placeholder='{"API_KEY": "xxx"}'
                      className={`${inputCls} font-mono`}
                    />
                  </div>
                </>
              )}

              {/* HTTP 配置 */}
              {form.type === 'http' && (
                <>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <label className={labelCls}>后端端点路径 *</label>
                      <input
                        value={form.endpoint}
                        onChange={(e) => set('endpoint', e.target.value)}
                        placeholder="/api/v1/fund-qa"
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>方法</label>
                      <select
                        value={form.method}
                        onChange={(e) => set('method', e.target.value as 'GET' | 'POST')}
                        className={inputCls}
                      >
                        <option value="POST">POST</option>
                        <option value="GET">GET</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>参数 Schema（JSON Schema 对象）</label>
                    <textarea
                      value={form.parametersJson}
                      onChange={(e) => set('parametersJson', e.target.value)}
                      rows={6}
                      placeholder={'{\n  "type": "object",\n  "properties": {\n    "query": { "type": "string", "description": "查询内容" }\n  },\n  "required": ["query"]\n}'}
                      className={`${inputCls} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>参数默认值（JSON，可选）</label>
                    <textarea
                      value={form.defaultsJson}
                      onChange={(e) => set('defaultsJson', e.target.value)}
                      rows={3}
                      placeholder='{"industry": "综合"}'
                      className={`${inputCls} font-mono`}
                    />
                  </div>
                </>
              )}

              {/* 启用开关 */}
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => set('enabled', e.target.checked)}
                  className="accent-accent"
                />
                <span className="text-xs text-text-secondary">启用该集成</span>
              </label>

              {formError && <div className="text-xs text-red-500">{formError}</div>}

              <div className="flex gap-2 pt-1">
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className="flex-1 rounded-lg bg-accent text-white px-3 py-2 text-xs font-medium hover:bg-accent-dark transition-colors disabled:opacity-50"
                >
                  {saving ? '保存中...' : formMode === 'add' ? '添加' : '保存修改'}
                </button>
                <button
                  onClick={() => { setFormMode('list'); setForm(EMPTY_FORM); setFormError('') }}
                  className="rounded-lg border border-border px-4 py-2 text-xs text-text-secondary hover:border-accent/30 transition-colors"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {/* 粘贴导入 */}
          {importOpen && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-text-primary">粘贴导入 mcpServers 配置</h3>
                <button
                  onClick={() => setImportOpen(false)}
                  className="text-xs text-text-muted hover:text-text-primary transition-colors"
                >
                  返回列表
                </button>
              </div>
              <p className="text-[10px] text-text-muted leading-relaxed">
                支持 Claude Desktop / Cursor / Cline 通用的标准格式，可直接粘贴完整 JSON 或 mcpServers 的值部分。
              </p>
              <textarea
                value={importJson}
                onChange={(e) => setImportJson(e.target.value)}
                rows={12}
                placeholder={'{\n  "mcpServers": {\n    "afa-mcp": {\n      "url": "http://host:5300/mcp",\n      "headers": { "Authorization": "Bearer xxx" },\n      "disabled": false\n    }\n  }\n}'}
                className={`${inputCls} font-mono`}
              />
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={importOverwrite}
                  onChange={(e) => setImportOverwrite(e.target.checked)}
                  className="accent-accent"
                />
                <span className="text-xs text-text-secondary">同名集成覆盖更新</span>
              </label>
              {importError && <div className="text-xs text-red-500">{importError}</div>}
              <div className="flex gap-2">
                <button
                  onClick={handleImport}
                  className="flex-1 rounded-lg bg-accent text-white px-3 py-2 text-xs font-medium hover:bg-accent-dark transition-colors"
                >
                  导入
                </button>
                <button
                  onClick={() => setImportOpen(false)}
                  className="rounded-lg border border-border px-4 py-2 text-xs text-text-secondary hover:border-accent/30 transition-colors"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
