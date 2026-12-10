import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, Search } from 'lucide-react'
import WealthPilotTab from './WealthPilotTab'
import { PILOT_SYMBOL, pilotRequest } from './wealth-pilot-api'

interface StockMatch {
  code: string
  name: string
}

function readReportSymbol() {
  const symbol = new URLSearchParams(window.location.search).get('analysisSymbol')?.toUpperCase() ?? ''
  return PILOT_SYMBOL.test(symbol) ? symbol : ''
}

export default function StockAnalysisTab() {
  const [symbol, setSymbol] = useState(readReportSymbol)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<StockMatch[]>([])
  const [message, setMessage] = useState('')
  const [searching, setSearching] = useState(false)
  const requestRef = useRef<AbortController | null>(null)

  useEffect(() => () => requestRef.current?.abort(), [])

  function showReport(code: string) {
    const url = new URL(window.location.href)
    if (code) url.searchParams.set('analysisSymbol', code)
    else url.searchParams.delete('analysisSymbol')
    window.history.replaceState(null, '', url)
    setSymbol(code)
  }

  async function analyze(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const keyword = query.trim()
    if (!keyword || searching) return
    const upper = keyword.toUpperCase()
    setMessage('')
    setMatches([])
    if (PILOT_SYMBOL.test(upper)) {
      showReport(upper)
      return
    }

    const controller = new AbortController()
    requestRef.current?.abort()
    requestRef.current = controller
    setSearching(true)
    try {
      const results = await pilotRequest<StockMatch[]>(
        `/diagnosis/api/search-stock?keyword=${encodeURIComponent(keyword)}`,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      const unique = new Map<string, StockMatch>()
      for (const { code, name } of results) {
        const normalized = code.toUpperCase()
        if (PILOT_SYMBOL.test(normalized)) unique.set(normalized, { code: normalized, name })
      }
      const candidates = [...unique.values()]
      const exact = candidates.filter(({ code, name }) =>
        code.split('.')[0] === upper || name === keyword,
      )
      const choices = exact.length > 0 ? exact : candidates
      if (choices.length === 1) showReport(choices[0].code)
      else if (choices.length > 1) setMatches(choices)
      else setMessage('未找到匹配的股票，请检查代码或名称。')
    } catch {
      if (!controller.signal.aborted) setMessage('股票搜索失败，请稍后重试。')
    } finally {
      if (!controller.signal.aborted) setSearching(false)
    }
  }

  if (symbol) {
    return (
      <>
        <div className="shrink-0 border-b border-border px-5 py-2">
          <button
            type="button"
            className="inline-flex items-center gap-2 rounded-md px-2 py-1 text-sm text-text-secondary hover:text-accent focus-visible:outline-2 focus-visible:outline-accent"
            onClick={() => showReport('')}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            返回选股
          </button>
        </div>
        <WealthPilotTab reportSymbol={symbol} />
      </>
    )
  }

  return (
    <main className="flex min-h-0 flex-1 overflow-y-auto px-5 py-10 sm:py-16">
      <section className="m-auto w-full max-w-2xl" aria-labelledby="stock-analysis-title">
        <h2 id="stock-analysis-title" className="text-center text-2xl font-bold text-text-primary sm:text-3xl">
          支持输入股票代码或名称进行分析
        </h2>
        <p className="mt-3 text-center text-sm leading-6 text-text-secondary sm:text-base">
          系统将从投顾结论、基本面、财务估值等 8 个维度生成分析报告
        </p>
        <form className="mt-8 flex flex-col gap-3 sm:flex-row" onSubmit={analyze}>
          <div className="relative flex-1">
            <label className="sr-only" htmlFor="stock-analysis-query">股票代码或名称</label>
            <Search className="pointer-events-none absolute inset-y-0 left-4 my-auto h-5 w-5 text-text-muted" aria-hidden="true" />
            <input
              id="stock-analysis-query"
              value={query}
              onChange={(event) => {
                requestRef.current?.abort()
                setSearching(false)
                setQuery(event.target.value)
                setMatches([])
                setMessage('')
              }}
              maxLength={80}
              placeholder="例如 600519 或 贵州茅台"
              className="h-12 w-full rounded-xl border border-border bg-bg-secondary pl-12 pr-4 text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:outline-accent"
            />
          </div>
          <button
            type="submit"
            disabled={!query.trim() || searching}
            className="h-12 shrink-0 rounded-xl bg-accent px-6 font-medium text-white hover:bg-accent-dark focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
          >
            {searching ? '正在查找…' : '开始分析'}
          </button>
        </form>
        {message && <p role="status" className="mt-4 text-sm text-text-secondary">{message}</p>}
        {matches.length > 0 && (
          <div className="mt-4 rounded-xl border border-border bg-bg-secondary px-4 py-3">
            <p className="mb-1 text-sm text-text-secondary">找到多个标的，请选择一只股票</p>
            <ul className="max-h-56 divide-y divide-border overflow-y-auto">
              {matches.map(({ code, name }) => (
                <li key={code}>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between gap-4 rounded-md px-2 py-2.5 text-left text-text-primary hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-accent"
                    onClick={() => {
                      setMatches([])
                      showReport(code)
                    }}
                  >
                    <span>{name || code}</span>
                    <span className="shrink-0 text-sm tabular-nums text-text-secondary">{code}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </main>
  )
}
