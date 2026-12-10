import { useEffect, useState } from 'react'
import { authorizedFetch } from '../api'
import { PILOT_SYMBOL } from './wealth-pilot-api'

const API_ROOT = `${import.meta.env.BASE_URL}api/wealth-pilot`
const PILOT_PAGES = [
  ['', '自选与持仓'],
  ['chat', '慧投 AI'],
  ['profile', '客户画像'],
  ['fund', '资金流水'],
  ['strategy', '策略配置'],
  ['feedback', '社区反馈'],
  ['admin/usage', '使用统计'],
] as const
export default function WealthPilotTab({ reportSymbol }: { reportSymbol?: string }) {
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const initialSymbol = new URLSearchParams(window.location.search).get('pilotSymbol') ?? ''
  const symbol = (reportSymbol ?? initialSymbol).toUpperCase()
  const page = PILOT_SYMBOL.test(symbol)
    ? `diagnosis/report/${encodeURIComponent(symbol)}${reportSymbol ? '?init=1' : ''}`
    : ''

  useEffect(() => {
    const controller = new AbortController()
    let pending = false
    async function openSession() {
      if (pending) return
      pending = true
      try {
        const response = await authorizedFetch(`${API_ROOT}/session`, {
          method: 'POST',
          signal: controller.signal,
        })
        if (response.status !== 204) throw new Error('无法打开财富工作台，请稍后重试。')
        setReady(true)
        setError('')
      } catch (failure) {
        if (controller.signal.aborted) return
        setReady(false)
        setError(failure instanceof Error ? failure.message : '无法打开财富工作台，请稍后重试。')
      } finally {
        pending = false
      }
    }
    void openSession()
    const refresh = () => { void openSession() }
    window.addEventListener('focus', refresh)
    const timer = window.setInterval(refresh, 5 * 60 * 1000)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [attempt])

  if (ready) {
    return (
      <>
        {!reportSymbol && (
          <nav aria-label="Wealth Pilot 功能" className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-b border-border px-4 py-2 text-sm">
            {PILOT_PAGES.map(([path, label]) => (
              <a key={path} className="text-text-secondary hover:text-accent" href={`${API_ROOT}/ui/${path}`} target="wealth-pilot">
                {label}
              </a>
            ))}
          </nav>
        )}
        <iframe
          className="min-h-0 w-full flex-1 border-0"
          name="wealth-pilot"
          title={reportSymbol ? '个股分析报告' : 'Wealth Pilot'}
          src={`${API_ROOT}/ui/${page}`}
        />
      </>
    )
  }

  return (
    <div className="flex flex-1 items-center justify-center gap-3 p-4 text-sm text-text-secondary" role="status">
      {error || '正在打开 Wealth Pilot…'}
      {error && (
        <button className="text-accent" onClick={() => { setError(''); setAttempt(value => value + 1) }}>
          重试
        </button>
      )}
    </div>
  )
}
