import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useChatStore } from '../store'
import { pilotPost, pilotRequest, pilotStream, usePilotResource } from './wealth-pilot-api'

const menu = [
  ['positions', '自选与持仓'], ['report', '个股报告'], ['chat', '慧投 AI'],
  ['profile', '客户画像'], ['fund', '资金流水'], ['strategy', '策略配置'],
  ['feedback', '社区反馈'], ['usage', '使用统计'],
] as const
type Page = typeof menu[number][0]

const field = 'min-w-0 rounded-lg border border-border bg-white/50 px-3 py-2 text-sm text-text-primary'
const button = 'rounded-lg border border-border px-3 py-2 text-sm hover:bg-accent/10 disabled:opacity-50'
const primary = 'rounded-lg bg-accent px-3 py-2 text-sm text-white disabled:opacity-50'
const card = 'glass-card space-y-4 rounded-2xl p-4 sm:p-5'
const heading = 'text-base font-semibold text-text-primary'

interface Stock {
  id: number
  symbol: string
  name: string
  cost_price: number
  quantity: number
  tags: string
  buy_date?: string
  shadow_active?: boolean
  shadow_symbol?: string
  shadow_detail?: string
  _market_value?: number
  _pnl_pct?: number
}
interface Workspace {
  stocks: Stock[]
  quotes: Record<string, { price?: number; change_pct?: number }>
  total_asset: number
  cash_balance: number
  position_ratio: number
  total_pnl: number
  customer_profile: Record<string, string | number | undefined>
}
interface Message { id?: number; role: string; content: string }

function format(value: number | null | undefined, digits = 2) {
  return value == null || !Number.isFinite(value) ? '—'
    : value.toLocaleString('zh-CN', { maximumFractionDigits: digits })
}

function describe(error: unknown) {
  return error instanceof Error ? error.message : '请求失败，请重试'
}

function Trend({ series, labels }: { series: Array<{ name: string; values: number[] }>; labels: string[] }) {
  const chart = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = chart.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const values = series.flatMap(item => item.values.filter(Number.isFinite))
    if (values.length < 2) return
    const { width, height } = canvas
    const min = Math.min(...values)
    const max = Math.max(...values)
    const colors = ['#4f46e5', '#0d9488', '#ea580c']
    ctx.clearRect(0, 0, width, height)
    ctx.lineWidth = 2
    series.forEach(({ values }, index) => {
      ctx.beginPath()
      ctx.strokeStyle = colors[index % colors.length]
      values.forEach((value, point) => {
        if (!Number.isFinite(value)) return
        const x = 12 + point * (width - 24) / Math.max(values.length - 1, 1)
        const y = height - 12 - (value - min) * (height - 24) / (max - min || 1)
        if (point === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      })
      ctx.stroke()
    })
  }, [series])
  return <figure className="space-y-1 rounded-lg border border-border p-3">
    <canvas ref={chart} className="h-44 w-full" width={720} height={180} aria-label={series.map(item => item.name).join('、')} />
    <figcaption className="flex justify-between gap-2 text-xs text-text-secondary">
      <span>{labels[0]}</span><span>{series.map(item => item.name).join(' / ')}</span><span>{labels.at(-1)}</span>
    </figcaption>
  </figure>
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function Result({ data }: { data: unknown }) {
  if (data == null || data === '') return <p className="text-sm text-text-secondary">暂无内容</p>
  if (typeof data === 'string') return <div className="prose prose-sm max-w-none text-text-primary"><ReactMarkdown remarkPlugins={[remarkGfm]}>{data}</ReactMarkdown></div>
  return <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-bg-secondary/50 p-3 text-xs text-text-primary">{JSON.stringify(data, null, 2)}</pre>
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className={card}><h2 className={heading}>{title}</h2>{children}</section>
}

function Loading({ error }: { error?: string }) {
  return <p role="status" className="text-sm text-text-secondary">{error || '正在加载…'}</p>
}

function usePilotAction() {
  const [busy, setBusy] = useState(false)
  const { addToast } = useChatStore()
  async function run(action: () => Promise<void>) {
    setBusy(true)
    try { await action() }
    catch (error) { addToast({ type: 'error', message: describe(error) }) }
    finally { setBusy(false) }
  }
  return { busy, run }
}

function PositionForm({ stock, onSaved }: { stock?: Stock; onSaved: () => void }) {
  const [query, setQuery] = useState(stock?.symbol || '')
  const [search, setSearch] = useState('')
  const [name, setName] = useState(stock?.name || '')
  const { busy, run } = usePilotAction()
  const results = usePilotResource<Array<{ code?: string; symbol?: string; name?: string }>>(
    search ? `/api/search?q=${encodeURIComponent(search)}` : null,
  )
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    await run(async () => {
      await pilotPost(stock ? `/portfolio/edit/${stock.id}` : '/portfolio/add', form)
      if (!stock) { setQuery(''); setName(''); setSearch('') }
      onSaved()
    })
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      {!stock && <div className="flex flex-wrap gap-2">
        <input className={field} aria-label="股票代码" name="symbol" required value={query} onChange={event => setQuery(event.target.value.toUpperCase())} placeholder="600519.SH" />
        <input className={field} aria-label="股票名称" name="name" value={name} onChange={event => setName(event.target.value)} placeholder="股票名称" />
        <button className={button} type="button" onClick={() => setSearch(query.trim())}>搜索股票</button>
      </div>}
      {!stock && search && <div className="flex max-h-40 flex-wrap gap-2 overflow-auto">
        {results.data?.slice(0, 12).map((item, index) => {
          const symbol = item.symbol || item.code
          return symbol && <button key={symbol + index} type="button" className={button}
            onClick={() => { setQuery(symbol); setName(item.name || ''); setSearch('') }}>{item.name} {symbol}</button>
        })}
        {results.data?.length === 0 && <p className="text-sm text-text-secondary">未找到匹配的股票</p>}
        {results.error && <Loading error={results.error} />}
      </div>}
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-xs">持仓成本<input className={field} name="cost_price" type="number" step="any" defaultValue={stock?.cost_price ?? 0} /></label>
        <label className="grid gap-1 text-xs">数量<input className={field} name="quantity" type="number" min="0" defaultValue={stock?.quantity ?? 0} /></label>
        <label className="grid gap-1 text-xs">买入日期<input className={field} name="buy_date" type="date" defaultValue={stock?.buy_date?.slice(0, 10)} /></label>
        <label className="grid gap-1 text-xs">标签<input className={field} name="tags" defaultValue={stock?.tags} /></label>
        <button className={primary} disabled={busy}>{stock ? '保存持仓' : '添加自选'}</button>
      </div>
    </form>
  )
}

function ShadowPlan({ stock, onSaved }: { stock: Stock; onSaved: () => void }) {
  const { busy, run } = usePilotAction()
  const [curve, setCurve] = useState<{
    dates: string[]; real_label: string; shadow_label: string; real_returns: number[]; shadow_returns: number[];
    real_metrics: unknown; shadow_metrics: unknown;
  }>()
  function update(event: FormEvent<HTMLFormElement>, action: 'update_symbol' | 'update_grid') {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const path = `/portfolio/shadow/${action}/${stock.id}`
    void run(async () => {
      if (action === 'update_grid') await pilotPost(path + '?' + new URLSearchParams([...form].map(([key, value]) => [key, String(value)])))
      else await pilotPost(path, form)
      onSaved()
    })
  }
  return <div className="space-y-3">
    <div className="flex flex-wrap gap-2">
      <button className={button} disabled={busy} onClick={() => void run(async () => {
        await pilotPost(`/portfolio/shadow/${stock.shadow_active ? 'deactivate' : 'activate'}/${stock.id}`); onSaved()
      })}>{stock.shadow_active ? '停用影子策略' : '启用影子策略'}</button>
      <button className={button} disabled={busy} onClick={() => void run(async () => setCurve(await pilotRequest(`/portfolio/shadow/curve/${stock.id}`)))}>查看实盘与影子表现</button>
    </div>
    <form className="flex flex-wrap gap-2" onSubmit={event => update(event, 'update_symbol')}>
      <input className={field} name="target_symbol" aria-label="影子标的" placeholder="影子标的代码" defaultValue={stock.shadow_symbol} />
      <select className={field} name="plan_type" aria-label="策略类型"><option value="rebalance">调仓</option><option value="swap">换股</option></select>
      <button disabled={busy} className={button}>保存影子标的</button>
    </form>
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => update(event, 'update_grid')}>
      {[['up_step', '上涨步长'], ['sell_amt', '卖出数量'], ['down_step', '下跌步长'], ['buy_amt', '买入数量']].map(([key, label]) =>
        <label key={key} className="grid gap-1 text-xs">{label}<input className={field + ' w-28'} name={key} type="number" min="0.01" step="any" required /></label>)}
      <button disabled={busy} className={button}>保存网格参数</button>
    </form>
    {curve && <>
      <Trend labels={curve.dates} series={[
        { name: curve.real_label, values: curve.real_returns }, { name: curve.shadow_label, values: curve.shadow_returns },
      ]} />
      <details><summary className="cursor-pointer text-sm text-accent">对比指标</summary>
        <Result data={{ 实盘: curve.real_metrics, 影子策略: curve.shadow_metrics }} />
      </details>
    </>}
  </div>
}

function Positions({ openReport }: { openReport: (symbol: string) => void }) {
  const [revision, setRevision] = useState(0)
  const [selection, setSelection] = useState<number>()
  const [analysis, setAnalysis] = useState<unknown>()
  const workspace = usePilotResource<Workspace>('/api/workspace', revision)
  const { busy, run } = usePilotAction()
  const reload = () => setRevision(value => value + 1)
  if (!workspace.data) return <Loading error={workspace.error} />
  const data = workspace.data
  const stock = data.stocks.find(item => item.id === selection)
  return <>
    <Panel title="资产概览">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[['总资产', format(data.total_asset)], ['可用资金', format(data.cash_balance)], ['仓位', format(data.position_ratio) + '%'], ['持仓盈亏', format(data.total_pnl)]].map(([label, value]) =>
          <div key={label}><p className="text-xs text-text-secondary">{label}</p><strong className="text-lg tabular-nums">{value}</strong></div>)}
      </div>
    </Panel>
    <Panel title="自选股">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead><tr className="text-text-secondary"><th>标的</th><th>现价</th><th>涨跌幅</th><th>数量</th><th>成本</th><th>操作</th></tr></thead>
          <tbody>{data.stocks.map(item => <tr key={item.id} className="border-t border-border">
            <td className="py-2"><button className="text-accent" onClick={() => openReport(item.symbol)}>{item.name || item.symbol}</button><p className="text-xs text-text-secondary">{item.symbol}</p></td>
            <td>{format(data.quotes?.[item.symbol]?.price)}</td><td>{format(data.quotes?.[item.symbol]?.change_pct)}</td>
            <td>{format(item.quantity, 0)}</td><td>{format(item.cost_price)}</td>
            <td><button className={button} onClick={() => setSelection(selection === item.id ? undefined : item.id)}>管理</button></td>
          </tr>)}</tbody>
        </table>
        {!data.stocks.length && <p className="py-4 text-sm text-text-secondary">当前没有自选股</p>}
      </div>
      {stock && <section className="space-y-3 border-t border-border pt-4">
        <h3 className={heading}>{stock.name || stock.symbol}持仓管理</h3>
        <PositionForm key={stock.id} stock={stock} onSaved={reload} />
        <ShadowPlan key={stock.id} stock={stock} onSaved={reload} />
        <button className={button} disabled={busy} onClick={() => {
          if (window.confirm(`删除 ${stock.name || stock.symbol} 的自选记录？`)) void run(async () => {
            await pilotPost(`/portfolio/delete/${stock.id}`); setSelection(undefined); reload()
          })
        }}>删除自选</button>
      </section>}
      <PositionForm onSaved={reload} />
    </Panel>
    <Panel title="组合诊断">
      <form className="flex flex-wrap gap-2" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        const quick = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'quick'
        void run(async () => setAnalysis(await pilotPost('/portfolio/diagnosis' + (quick ? '/quick' : ''), { question: form.get('question') })))
      }}>
        <input className={field + ' flex-1'} name="question" aria-label="组合诊断问题" placeholder="输入想了解的持仓问题" />
        <button className={button} value="quick" disabled={busy}>快速诊断</button>
        <button className={primary} disabled={busy}>AI 深度诊断</button>
      </form>
      {analysis != null && <Result data={analysis} />}
    </Panel>
  </>
}

function PilotChat({ symbol }: { symbol?: string }) {
  const history = usePilotResource<Message[]>(symbol ? null : '/chat/api/history')
  const [local, setLocal] = useState<Message[] | null>(null)
  const [status, setStatus] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [chart, setChart] = useState<unknown>()
  const [useSearch, setUseSearch] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const messages = local ?? history.data ?? []
  useEffect(() => () => controller.current?.abort(), [])

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const question = text.trim()
    if (!question || busy) return
    const request = new AbortController()
    controller.current = request
    setText('')
    setError('')
    setChart(undefined)
    setBusy(true)
    setLocal([...messages, { role: 'user', content: question }, { role: 'assistant', content: '' }])
    try {
      await pilotStream(symbol ? `/diagnosis/api/report-ai/ask-stream/${symbol}` : '/chat/api/send_stream',
        symbol ? { question, use_search: useSearch } : { message: question }, event => {
          if (request.signal.aborted) return
          if (event.type === 'status') setStatus(event.message || event.msg || '')
          if (event.type === 'chart') setChart(event.chart)
          if (event.type === 'chunk') {
            setStatus('')
            setLocal(previous => previous ? [...previous.slice(0, -1), {
              role: 'assistant', content: (previous.at(-1)?.content || '') + (event.text || ''),
            }] : previous)
          }
        }, request.signal)
    } catch (cause) {
      if (!request.signal.aborted) setError(describe(cause))
    } finally {
      if (controller.current === request) { setBusy(false); setStatus(''); controller.current = null }
    }
  }

  return <Panel title={symbol ? '报告问答' : '慧投 AI'}>
    <div className="max-h-[30rem] space-y-3 overflow-auto" aria-live="polite">
      {messages.map((message, index) => <div key={message.id ?? index} className="rounded-lg border border-border p-3">
        <p className="mb-1 text-xs font-semibold text-accent">{message.role === 'user' ? '你' : '慧投 AI'}</p>
        {message.content && <Result data={message.content} />}
      </div>)}
      {history.error && <Loading error={history.error} />}
      {chart != null && <Result data={chart} />}
    </div>
    {status && <p role="status" className="text-sm text-text-secondary">{status}</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    <form className="flex flex-wrap gap-2" onSubmit={send}>
      <input className={field + ' flex-1'} aria-label="向慧投 AI 提问" value={text} onChange={event => setText(event.target.value)} maxLength={500} placeholder="输入问题" />
      {symbol && <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={useSearch}
        onChange={event => setUseSearch(event.target.checked)} />结合网络检索</label>}
      <button className={primary} disabled={busy || !text.trim()}>发送</button>
      {busy && <button className={button} type="button" onClick={() => controller.current?.abort()}>停止</button>}
      {!symbol && <button className={button} disabled={busy || !messages.length} type="button" onClick={() => {
        if (!window.confirm('清空当前账号的对话历史？')) return
        void pilotPost('/chat/api/clear').then(() => setLocal([]), failure => setError(describe(failure)))
      }}>清空历史</button>}
    </form>
  </Panel>
}

const reportActions = [
  ['重算评分', 'POST', 'calc-report'], ['技术分析', 'POST', 'calc-tech'], ['基本面', 'POST', 'calc-fund'],
  ['风险分析', 'POST', 'calc-risk'], ['历史表现', 'GET', 'performance'], ['基本资料', 'GET', 'report-ai/basic'],
  ['券商研报', 'GET', 'report-ai/broker-reports'], ['券商观点总结', 'POST', 'report-ai/broker-summary'],
  ['新闻摘要', 'POST', 'report-ai/news-summary'], ['深度数据', 'GET', 'report-ai/deep-facts'],
  ['投研事实', 'GET', 'report-ai/research-facts'], ['技术形态', 'GET', 'report-ai/techmaster'],
  ['行情走势', 'GET', 'report-ai/price-history'], ['换股策略', 'GET', 'report-ai/market-swap'],
  ['推荐理由', 'GET', 'report-ai/recommendation-reasons'], ['财务风险', 'GET', 'report-ai/financial-risk'],
  ['技术形态结论', 'POST', 'report-ai/techmaster-conclusion'], ['客户沟通建议', 'POST', 'report-ai/customer-communication'],
  ['亮点与风险', 'GET', 'report-ai/highlights-risks'], ['调仓曲线', 'GET', 'report-ai/swap-curve'],
] as const

function Report({ symbol, openReport }: { symbol: string; openReport: (symbol: string) => void }) {
  const [draft, setDraft] = useState(symbol)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ title: string; value: unknown }>()
  const [concepts, setConcepts] = useState('')
  const { busy, run } = usePilotAction()
  const report = usePilotResource<{ quote: Record<string, unknown>; diag: Record<string, unknown>; detail: Record<string, unknown>; wealth_rating?: unknown }>(
    symbol ? `/diagnosis/report/${encodeURIComponent(symbol)}` : null, revision,
  )
  const trend = report.data?.detail?.chart_data
  const bars = Array.isArray(trend) ? trend.filter(row => Array.isArray(row) && typeof row[2] === 'number') : []
  return <>
    <Panel title="个股报告">
      <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); openReport(draft) }}>
        <input className={field} aria-label="报告股票代码" value={draft} onChange={event => setDraft(event.target.value)} placeholder="600519.SH" required />
        <button className={primary}>查看报告</button>
      </form>
      {symbol && (report.data ? <>
        <strong className="text-lg">{String(report.data.quote?.name || symbol)} · {symbol}</strong>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[['现价', report.data.quote?.price], ['综合评分', report.data.diag?.total_score], ['技术评分', report.data.diag?.tech_score], ['基本面评分', report.data.diag?.fund_score], ['风控评分', report.data.diag?.risk_score], ['诊断建议', report.data.diag?.suggestion]].map(([label, value]) =>
            <div key={String(label)}><dt className="text-xs text-text-secondary">{String(label)}</dt><dd>{typeof value === 'number' ? format(value) : String(value || '—')}</dd></div>)}
        </dl>
        {bars.length > 1 && <Trend labels={bars.map(row => String(row[0]))}
          series={[{ name: '收盘价', values: bars.map(row => row[2]) }]} />}
        <div className="flex flex-wrap gap-2">
          {reportActions.map(([label, method, path]) => <button key={path} type="button" className={button} disabled={busy}
            onClick={() => void run(async () => {
              const endpoint = `/diagnosis/api/${path}/${encodeURIComponent(symbol)}`
              const payload = path === 'report-ai/customer-communication'
                ? { report: asRecord(report.data?.detail.report_ai) } : {}
              const value = method === 'POST' ? await pilotPost(endpoint, payload) : await pilotRequest(endpoint)
              setResult({ title: label, value })
              if (path === 'calc-report') setRevision(current => current + 1)
            })}>{label}</button>)}
        </div>
        <form className="flex flex-wrap gap-2" onSubmit={event => {
          event.preventDefault()
          const labels = concepts.split(/[,，\n]/).map(value => value.trim()).filter(Boolean)
          void run(async () => setResult({ title: '概念分析', value: await pilotPost(
            `/diagnosis/api/report-ai/concept-selection/${encodeURIComponent(symbol)}`, { labels },
          ) }))
        }}>
          <input className={field + ' flex-1'} aria-label="概念标签" value={concepts} onChange={event => setConcepts(event.target.value)}
            placeholder="输入待分析的概念标签，用逗号分隔" maxLength={500} />
          <button className={button} disabled={busy || !concepts.trim()}>分析概念</button>
        </form>
        <details><summary className="cursor-pointer text-sm text-accent">报告详情</summary><Result data={report.data.detail} /></details>
      </> : <Loading error={report.error} />)}
    </Panel>
    {result && <Panel title={result.title}><Result data={result.value} /></Panel>}
    {symbol && report.data && <PilotChat symbol={symbol} />}
  </>
}

function Profile() {
  const [revision, setRevision] = useState(0)
  const profile = usePilotResource<{ username: string; risk_preference: string; invest_style: string; profile: Record<string, unknown> }>('/profile', revision)
  const { busy, run } = usePilotAction()
  const data = profile.data
  if (!data) return <Loading error={profile.error} />
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    void run(async () => {
      await pilotPost('/portfolio/customer-profile', {
        ...Object.fromEntries(form),
        age: form.get('age') ? Number(form.get('age')) : null,
        average_holding_days: form.get('average_holding_days') ? Number(form.get('average_holding_days')) : null,
      })
      setRevision(value => value + 1)
    })
  }
  return <Panel title="客户画像">
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
      {[['customer_name', '客户名称'], ['age', '年龄'], ['region', '地区'], ['suitability_rating', '适当性评级'], ['average_holding_days', '平均持有天数']].map(([name, label]) =>
        <label className="grid gap-1 text-sm" key={name}>{label}<input className={field} name={name}
          type={name === 'age' || name === 'average_holding_days' ? 'number' : 'text'} defaultValue={String(data.profile?.[name] ?? '')} /></label>)}
      <label className="grid gap-1 text-sm">风险偏好<select className={field} name="risk_preference" defaultValue={data.risk_preference}><option>保守</option><option>稳健</option><option>进取</option></select></label>
      <label className="grid gap-1 text-sm">投资风格<select className={field} name="invest_style" defaultValue={data.invest_style}><option>短线</option><option>波段</option><option>长线</option></select></label>
      <div className="flex items-end gap-2">
        <button className={primary} disabled={busy}>保存画像</button>
        <button className={button} type="button" disabled={busy} onClick={() => void run(async () => {
          await pilotPost('/profile/generate'); setRevision(value => value + 1)
        })}>生成 AI 画像</button>
      </div>
    </form>
    {typeof data.profile?.summary === 'string' && <Result data={data.profile.summary} />}
    {typeof data.profile?.analysis === 'string' && <Result data={data.profile.analysis} />}
    {Array.isArray(data.profile?.suggestions) && <ul className="list-disc space-y-1 pl-5 text-sm">
      {data.profile.suggestions.map((item, index) => <li key={index}>{String(item)}</li>)}
    </ul>}
  </Panel>
}

function Fund() {
  const [revision, setRevision] = useState(0)
  const fund = usePilotResource<{ cash_balance: number; transactions: Array<{ id: number; tx_type: string; amount: number; symbol?: string; created_at: string }> }>('/fund', revision)
  const { busy, run } = usePilotAction()
  return <Panel title="资金流水">
    {!fund.data ? <Loading error={fund.error} /> : <>
      <p className="text-sm">可用资金 <strong>{format(fund.data.cash_balance)}</strong></p>
      <div className="flex flex-wrap gap-2">
        {[['mock_trades', '生成模拟流水'], ['mock_million_portfolio', '模拟建仓'], ['clear_portfolio', '清空模拟组合']].map(([path, label]) =>
          <button key={path} className={button} disabled={busy} onClick={() => {
            if (!window.confirm(`确认${label}？`)) return
            void run(async () => { await pilotPost('/fund/' + path); setRevision(value => value + 1) })
          }}>{label}</button>)}
      </div>
      <div className="max-h-[28rem] overflow-auto">
        <table className="w-full text-left text-sm"><thead><tr><th>时间</th><th>类型</th><th>标的</th><th>金额</th></tr></thead>
          <tbody>{fund.data.transactions.map(row => <tr className="border-t border-border" key={row.id}>
            <td className="py-2">{row.created_at?.replace('T', ' ').slice(0, 16)}</td><td>{row.tx_type}</td><td>{row.symbol || '—'}</td><td>{format(row.amount)}</td>
          </tr>)}</tbody>
        </table>
        {!fund.data.transactions.length && <p className="py-4 text-sm text-text-secondary">暂无流水</p>}
      </div>
    </>}
  </Panel>
}

function Strategy() {
  const [revision, setRevision] = useState(0)
  const resource = usePilotResource<{ strategy: Record<string, string>; industry_details: unknown }>('/strategy', revision)
  const { busy, run } = usePilotAction()
  const strategy = resource.data
  return <Panel title="策略配置">
    {!strategy ? <Loading error={resource.error} /> : <>
      <form key={revision} className="space-y-3" onSubmit={event => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        void run(async () => { await pilotPost('/strategy/update', data); setRevision(value => value + 1) })
      }}>
        {[['main_view', '行业观点'], ['drivers', '驱动因素'], ['summary', '策略摘要']].map(([key, label]) =>
          <label key={key} className="grid gap-1 text-sm">{label}<textarea name={key} className={field} rows={3} defaultValue={strategy.strategy[key]} /></label>)}
        <div className="flex gap-2">
          <button className={primary} disabled={busy}>保存策略</button>
          <button type="button" className={button} disabled={busy} onClick={() => void run(async () => {
            await pilotPost('/strategy/sync'); setRevision(value => value + 1)
          })}>同步行业配置</button>
        </div>
      </form>
      <details><summary className="cursor-pointer text-sm text-accent">行业明细</summary><Result data={strategy.industry_details} /></details>
    </>}
  </Panel>
}

function Feedback() {
  const [revision, setRevision] = useState(0)
  const resource = usePilotResource<{ feedbacks: Array<{ id: number; content: string; created_at: string }>; ai_summary?: unknown }>('/feedback', revision)
  const { busy, run } = usePilotAction()
  return <Panel title="社区反馈">
    {!resource.data ? <Loading error={resource.error} /> : <>
      <form className="space-y-2" onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const data = new FormData(form)
        void run(async () => { await pilotPost('/feedback/submit', data); form.reset(); setRevision(value => value + 1) })
      }}>
        <textarea aria-label="反馈内容" className={field + ' w-full'} name="content" required rows={3} placeholder="填写你的反馈" />
        <button className={primary} disabled={busy}>提交反馈</button>
        <button type="button" className={button + ' ml-2'} disabled={busy} onClick={() => void run(async () => {
          await pilotPost('/feedback/summarize'); setRevision(value => value + 1)
        })}>AI 总结</button>
      </form>
      {resource.data.ai_summary != null && <Result data={resource.data.ai_summary} />}
      <ul className="space-y-2 text-sm">{resource.data.feedbacks.map(row => <li key={row.id} className="border-t border-border pt-2">
        <time className="text-xs text-text-secondary">{row.created_at?.replace('T', ' ').slice(0, 16)}</time><p className="whitespace-pre-wrap">{row.content}</p>
      </li>)}</ul>
    </>}
  </Panel>
}

function Usage() {
  const [filter, setFilter] = useState('')
  const data = usePilotResource<{
    active_users: number; reports: number; total: number; actions: Record<string, string>
    action_counts: Record<string, number>; rows: Array<{ account: string; action: string; occurred_at: string; symbol?: string; result?: string }>;
  }>('/admin/usage?tab=users&per_page=50' + filter)
  return <Panel title="使用统计">
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault()
      const params = new URLSearchParams()
      for (const [key, value] of new FormData(event.currentTarget)) if (value) params.append(key, String(value))
      setFilter('&' + params.toString())
    }}>
      <label className="grid gap-1 text-xs">账号<input className={field} name="account" /></label>
      <label className="grid gap-1 text-xs">开始<input className={field} name="start" type="date" /></label>
      <label className="grid gap-1 text-xs">结束<input className={field} name="end" type="date" /></label>
      <button className={button}>查询</button>
    </form>
    {!data.data ? <Loading error={data.error} /> : <>
      <p className="text-sm">活跃用户 {data.data.active_users} · 报告浏览 {data.data.reports} · 操作记录 {data.data.total}</p>
      <div className="flex flex-wrap gap-2 text-sm">
        {Object.entries(data.data.action_counts).map(([name, count]) =>
          <span key={name} className="rounded-md border border-border px-2 py-1">{data.data?.actions[name] || name} {count}</span>)}
      </div>
      <div className="max-h-[25rem] overflow-auto">
        <table className="w-full text-left text-sm"><thead><tr><th>时间</th><th>用户</th><th>事件</th><th>标的</th><th>结果</th></tr></thead>
          <tbody>{data.data.rows.map((row, index) => <tr key={index} className="border-t border-border">
            <td className="py-2">{row.occurred_at?.replace('T', ' ').slice(0, 16)}</td><td>{row.account}</td><td>{data.data?.actions[row.action] || row.action}</td><td>{row.symbol || '—'}</td><td>{({ success: '成功', failed: '失败', interrupted: '中断' } as Record<string, string>)[row.result || ''] || '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </Panel>
}

const SYMBOL = /^[A-Z0-9]{1,10}\.(?:SH|SZ|SS|BJ|HK)$/

export default function WealthPilotTab() {
  const initial = new URLSearchParams(window.location.search).get('pilotSymbol')?.toUpperCase() ?? ''
  const [symbol, setSymbol] = useState(SYMBOL.test(initial) ? initial : '')
  const [page, setPage] = useState<Page>(SYMBOL.test(initial) ? 'report' : 'positions')
  const { addToast } = useChatStore()
  function changePage(next: Page, nextSymbol = symbol) {
    setPage(next)
    const url = new URL(window.location.href)
    if (next === 'report' && nextSymbol) url.searchParams.set('pilotSymbol', nextSymbol)
    else url.searchParams.delete('pilotSymbol')
    window.history.replaceState(null, '', url)
  }
  function openReport(code: string) {
    const next = code.trim().toUpperCase()
    if (!SYMBOL.test(next)) {
      addToast({ type: 'error', message: '请输入完整的股票代码，例如 600519.SH' })
      return
    }
    setSymbol(next)
    changePage('report', next)
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl space-y-4 px-4 py-4 sm:px-6">
        <nav aria-label="Wealth Pilot 功能" className="glass-heavy flex flex-wrap gap-1 rounded-xl p-1.5">
          {menu.map(([key, title]) => <button key={key} type="button" aria-current={key === page ? 'page' : undefined}
            className={key === page ? primary : button} onClick={() => changePage(key)}>{title}</button>)}
        </nav>
        {page === 'positions' && <Positions openReport={openReport} />}
        {page === 'report' && <Report key={symbol} symbol={symbol} openReport={openReport} />}
        {page === 'chat' && <PilotChat />}
        {page === 'profile' && <Profile />}
        {page === 'fund' && <Fund />}
        {page === 'strategy' && <Strategy />}
        {page === 'feedback' && <Feedback />}
        {page === 'usage' && <Usage />}
      </div>
    </div>
  )
}
