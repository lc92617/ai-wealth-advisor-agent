import { useEffect, useState } from 'react'
import { authorizedFetch } from '../api'

export const PILOT_SYMBOL = /^[A-Z0-9]{1,10}\.(?:SH|SZ|SS|BJ|HK)$/
const ROOT = `${import.meta.env.BASE_URL}api/wealth-pilot`

async function failure(response: Response) {
  const body = await response.json().catch(() => ({}))
  const detail = typeof body.detail === 'string' ? body.detail : body.error
  return new Error(detail || `请求失败（${response.status}）`)
}

export async function pilotRequest<T = unknown>(path: string, options?: RequestInit): Promise<T> {
  const response = await authorizedFetch(ROOT + path, options)
  if (!response.ok) throw await failure(response)
  if (response.status === 204) return undefined as T
  const result = await response.json()
  if (result.ok === false || result.success === false) throw new Error(result.error || result.message || '操作失败')
  return (result.data ?? result) as T
}

export function pilotPost(path: string, payload?: FormData | Record<string, unknown>, signal?: AbortSignal) {
  return pilotRequest(path, {
    method: 'POST',
    signal,
    body: payload instanceof FormData ? payload : payload ? JSON.stringify(payload) : undefined,
    headers: payload && !(payload instanceof FormData) ? { 'Content-Type': 'application/json' } : undefined,
  })
}

export function usePilotResource<T>(path: string | null, revision = 0) {
  const [state, setState] = useState<{ path: string | null; data?: T; error?: string }>({ path: null })
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    void pilotRequest<T>(path, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setState({ path, data }) },
      (error: Error) => { if (!controller.signal.aborted) setState({ path, error: error.message }) },
    )
    return () => controller.abort()
  }, [path, revision])
  return state.path === path ? state : { path }
}

export interface PilotEvent {
  type: string
  text?: string
  answer?: string
  message?: string
  msg?: string
  error?: string
  chart?: unknown
}

export async function pilotStream(path: string, payload: Record<string, unknown>,
  onEvent: (event: PilotEvent) => void, signal: AbortSignal) {
  const response = await authorizedFetch(ROOT + path, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify(payload),
  })
  if (!response.ok || !response.headers.get('content-type')?.includes('ndjson')) throw await failure(response)
  if (!response.body) throw new Error('服务未返回流式内容')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  const consume = (line: string) => {
    if (!line.trim()) return
    const event: PilotEvent = JSON.parse(line)
    if (event.type === 'error') throw new Error(event.error || event.message || 'AI 请求失败')
    onEvent(event)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      pending += decoder.decode(value, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop() || ''
      lines.forEach(consume)
    }
    consume(pending + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
