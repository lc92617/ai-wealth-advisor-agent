import { useEffect, useState } from 'react'
import { authorizedFetch } from '../api'
import { PILOT_SYMBOL } from './wealth-pilot-api'

const API_ROOT = `${import.meta.env.BASE_URL}api/wealth-pilot`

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
      <iframe
        className="min-h-0 w-full flex-1 border-0"
        title={reportSymbol ? '个股分析报告' : 'Wealth Pilot'}
        src={`${API_ROOT}/ui/${page}`}
      />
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
