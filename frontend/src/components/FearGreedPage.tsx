import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import {
  Calendar,
  Search,
  RefreshCw,
  Download,
  ExternalLink,
  Loader2,
  TrendingUp,
  AlertCircle,
  Send,
  Upload,
} from 'lucide-react'
import { useChatStore } from '../store'
import {
  getFearGreedByDate,
  getLatestFearGreed,
  pushFearGreedToWework,
  uploadFearGreedExcel,
  type FearGreedRecord,
} from '../api'

/** 今日日期（YYYY-MM-DD，本地时区） */
function todayStr(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 依据 FGI 数值返回主题色 */
function fgiColor(v: number | null | undefined): string {
  if (v == null) return '#9ca3af'
  if (v < 25) return '#fa5252' // 极度恐惧
  if (v < 45) return '#fd7e14' // 恐惧
  if (v < 55) return '#868e96' // 中性
  if (v < 75) return '#12b886' // 贪婪
  return '#0ca678' // 极度贪婪
}

/** 5 因子展示配置 */
const FACTORS: { key: keyof FearGreedRecord; label: string; desc: string }[] = [
  { key: 'score_volume', label: '成交量', desc: '成交额相对 20 日均值' },
  { key: 'score_erp', label: 'ERP', desc: '股债性价比' },
  { key: 'score_strength', label: '股价强度', desc: '指数相对高点位置' },
  { key: 'score_safehaven', label: '避险需求', desc: '避险资产相对强度' },
  { key: 'score_margin', label: '融资买入占比', desc: '杠杆资金活跃度' },
]

/** 原始指标展示配置 */
const RAW_METRICS: { key: keyof FearGreedRecord; label: string; unit?: string }[] = [
  { key: 'close', label: '收盘点位' },
  { key: 'amount_yi', label: '成交额', unit: '亿' },
  { key: 'amount_ma20_yi', label: '成交额20日均值', unit: '亿' },
  { key: 'erp', label: 'ERP', unit: '%' },
  { key: 'high_pct', label: '距高点', unit: '%' },
  { key: 'safehaven_pct', label: '避险强度', unit: '%' },
  { key: 'margin_ratio_pct', label: '融资买入占比', unit: '%' },
]

function fmt(v: unknown, digits = 2): string {
  if (v == null || v === '') return '--'
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(digits) : String(v)
}

export default function FearGreedPage() {
  const { apiKey, addToast } = useChatStore()

  const [date, setDate] = useState<string>(todayStr())
  const [record, setRecord] = useState<FearGreedRecord | null>(null)
  const [html, setHtml] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [frameHeight, setFrameHeight] = useState(1200)

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const didInit = useRef(false)

  /** 按日期查询（含 HTML 快照） */
  const loadByDate = useCallback(
    async (d: string) => {
      if (!d) return
      setLoading(true)
      setError('')
      try {
        const rec = await getFearGreedByDate(d, apiKey || undefined, true)
        setRecord(rec)
        setHtml(rec.html_content || '')
        if (!rec.html_content) setError('该记录未保存 HTML 快照')
      } catch (e) {
        setRecord(null)
        setHtml('')
        setError(e instanceof Error ? e.message : '查询失败')
      } finally {
        setLoading(false)
      }
    },
    [apiKey],
  )

  // 首次进入：优先展示最新交易日，无数据则查询今日
  useEffect(() => {
    if (didInit.current) return
    didInit.current = true
    let cancelled = false
    ;(async () => {
      try {
        const latest = await getLatestFearGreed(apiKey || undefined)
        if (cancelled) return
        setDate(latest.trade_date)
        await loadByDate(latest.trade_date)
      } catch {
        if (!cancelled) await loadByDate(todayStr())
      }
    })()
    return () => {
      cancelled = true
    }
  }, [apiKey, loadByDate])

  /** 同步 iframe 高度，避免内部滚动条 */
  const syncFrameHeight = useCallback(() => {
    const el = iframeRef.current
    try {
      const doc = el?.contentDocument
      if (!doc) return
      const h = Math.max(
        doc.documentElement?.scrollHeight || 0,
        doc.body?.scrollHeight || 0,
      )
      if (h > 200) setFrameHeight(h + 24)
    } catch {
      /* 跨域场景保持默认高度 */
    }
  }, [])

  // HTML 变化后（iframe 渲染完成）再校正一次高度
  useEffect(() => {
    if (!html) return
    const t = setTimeout(syncFrameHeight, 600)
    return () => clearTimeout(t)
  }, [html, syncFrameHeight])

  /** 上传 Wind 底稿 Excel，计算并生成当日指数后入库 */
  const handleUploadGenerate = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      e.target.value = '' // 允许重复选择同一文件
      if (!file) return
      setUploading(true)
      setError('')
      try {
        const res = await uploadFearGreedExcel(file, apiKey || undefined)
        setDate(res.trade_date)
        addToast({
          type: 'success',
          message: `已生成 ${res.trade_date} 恐惧贪婪指数（FGI ${fmt(res.fgi)}）`,
          duration: 3000,
        })
        await loadByDate(res.trade_date)
      } catch (err) {
        const msg = err instanceof Error ? err.message : '生成失败'
        setError(msg)
        addToast({ type: 'error', message: `上传生成失败：${msg}`, duration: 5000 })
      } finally {
        setUploading(false)
      }
    },
    [apiKey, addToast, loadByDate],
  )

  const [pushing, setPushing] = useState(false)
  const [pushTargetType, setPushTargetType] = useState<'user' | 'tag'>('user')
  const [pushTarget, setPushTarget] = useState('')
  const handlePushWework = useCallback(async () => {
    setPushing(true)
    try {
      const td = record?.trade_date || date
      const params: { trade_date: string; touser?: string; totag?: string } = { trade_date: td }
      const v = pushTarget.trim()
      if (v) params[pushTargetType === 'tag' ? 'totag' : 'touser'] = v
      const res = await pushFearGreedToWework(params, apiKey || undefined)
      addToast({ type: 'success', message: `pushed ${res.trade_date}`, duration: 3000 })
    } catch (e) {
      addToast({ type: 'error', message: e instanceof Error ? e.message : 'push failed', duration: 5000 })
    } finally { setPushing(false) }
  }, [record, date, apiKey, addToast, pushTarget, pushTargetType])


  const handleDownloadCsv = useCallback(() => {
    if (!record?.csv_content) {
      addToast({ type: 'info', message: '当前记录没有 CSV 内容', duration: 2500 })
      return
    }
    const blob = new Blob(['\ufeff' + record.csv_content], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `fear_greed_index_b_${record.trade_date}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }, [record, addToast])

  /** 在新窗口打开 HTML 报告 */
  const handleOpenHtml = useCallback(() => {
    if (!html) {
      addToast({ type: 'info', message: '当前记录没有 HTML 报告', duration: 2500 })
      return
    }
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
    window.open(url, '_blank')
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  }, [html, addToast])

  const color = fgiColor(record?.fgi)
  const busy = loading || uploading

  return (
    <div className="chat-scroll flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl space-y-5 px-5 py-6">
        {/* ===== 查询工具条 ===== */}
        <section className="glass-card rounded-2xl p-4 sm:p-5">
          <div className="mb-4 flex items-center gap-2.5">
            <div className="glass-light flex h-8 w-8 items-center justify-center rounded-lg">
              <TrendingUp className="h-4 w-4 text-accent" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-text-primary">A股恐惧贪婪指数</h2>
              <p className="text-xs text-text-muted">按交易日查询当日生成的指数与完整报告</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="glass-light flex items-center gap-2 rounded-lg px-3 py-2">
              <Calendar className="h-3.5 w-3.5 text-text-muted" />
              <input
                type="date"
                value={date}
                max={todayStr()}
                onChange={(e) => setDate(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') loadByDate(date)
                }}
                className="bg-transparent text-sm text-text-primary outline-none"
              />
            </div>

            <button
              onClick={() => loadByDate(date)}
              disabled={busy || !date}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-sm font-medium text-white shadow-sm transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
              查询
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              onChange={handleUploadGenerate}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={busy}
              className="glass-light flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm text-text-secondary transition-colors hover:text-accent disabled:cursor-not-allowed disabled:opacity-50"
              title="上传 Wind 底稿 Excel（须含 Sheet2），计算并生成当日指数后入库"
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              上传Excel生成
            </button>

            <div className="flex-1" />

            <button
              onClick={() => loadByDate(record?.trade_date || date)}
              disabled={busy}
              className="glass-light flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm text-text-secondary transition-colors hover:text-accent disabled:opacity-50"
              title="刷新"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={handleDownloadCsv}
              disabled={!record?.csv_content}
              className="glass-light flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm text-text-secondary transition-colors hover:text-accent disabled:opacity-40"
              title="下载 CSV"
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </button>
            <button
              onClick={handleOpenHtml}
              disabled={!html}
              className="glass-light flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm text-text-secondary transition-colors hover:text-accent disabled:opacity-40"
              title="在新窗口打开报告"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              新窗口
            </button>
            <div className="glass-light flex items-center gap-1 rounded-lg px-1.5 py-1">
              <select
                value={pushTargetType}
                onChange={(e) => setPushTargetType(e.target.value as 'user' | 'tag')}
                className="bg-transparent px-1.5 py-1 text-xs text-text-secondary outline-none"
                title="选择接收人类型"
              >
                <option value="user">成员</option>
                <option value="tag">标签</option>
              </select>
              <input
                type="text"
                value={pushTarget}
                onChange={(e) => setPushTarget(e.target.value)}
                placeholder={pushTargetType === 'tag' ? 'TagID，多个用 | 分隔' : 'UserID，多个用 | 分隔'}
                className="w-40 bg-transparent px-1 py-0.5 text-xs text-text-primary outline-none"
                title="留空则使用企微应用默认接收人"
              />
            </div>
            <button
              onClick={handlePushWework}
              disabled={pushing || !record}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {pushing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              推送企微
            </button>
          </div>
        </section>

        {/* ===== 结果概览 ===== */}
        {record && (
          <section className="grid gap-5 lg:grid-cols-[280px_1fr]">
            {/* FGI 主指标 */}
            <div className="glass-card flex flex-col items-center justify-center rounded-2xl p-5">
              <div className="text-xs text-text-muted">{record.trade_date}</div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-5xl font-bold tabular-nums" style={{ color }}>
                  {fmt(record.fgi, 1)}
                </span>
                <span className="text-2xl">{record.emoji}</span>
              </div>
              <div
                className="mt-3 rounded-full px-3.5 py-1 text-sm font-semibold"
                style={{ color, backgroundColor: `${color}1a` }}
              >
                {record.label}
              </div>
              <div className="tech-line mt-4 w-full" />
              <div className="mt-3 text-center text-xs text-text-muted">
                恐惧贪婪指数（方案B · 5 因子等权）
              </div>
            </div>

            {/* 5 因子得分 */}
            <div className="glass-card rounded-2xl p-5">
              <h3 className="mb-4 text-sm font-bold text-text-primary">5 因子得分</h3>
              <div className="space-y-3.5">
                {FACTORS.map((f) => {
                  const v = record[f.key] as number | null | undefined
                  const pct = v == null ? 0 : Math.max(0, Math.min(100, Number(v)))
                  return (
                    <div key={String(f.key)}>
                      <div className="mb-1 flex items-baseline justify-between">
                        <span className="text-xs font-medium text-text-secondary" title={f.desc}>
                          {f.label}
                        </span>
                        <span className="text-xs font-semibold tabular-nums" style={{ color: fgiColor(v) }}>
                          {fmt(v, 1)}
                        </span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-bg-tertiary">
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{ width: `${pct}%`, backgroundColor: fgiColor(v) }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>

              <div className="mt-5 border-t border-border pt-4">
                <h4 className="mb-2.5 text-xs font-semibold text-text-muted">原始指标</h4>
                <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                  {RAW_METRICS.map((m) => (
                    <div key={String(m.key)}>
                      <div className="text-[11px] text-text-muted">{m.label}</div>
                      <div className="text-sm font-medium tabular-nums text-text-primary">
                        {fmt(record[m.key])}
                        {m.unit && <span className="ml-0.5 text-[11px] text-text-muted">{m.unit}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* ===== 错误 / 空状态 ===== */}
        {error && !record && (
          <section className="glass-card flex flex-col items-center gap-3 rounded-2xl p-8 text-center">
            <AlertCircle className="h-7 w-7 text-text-muted" />
            <div className="text-sm text-text-secondary">{error}</div>
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              上传Excel生成
            </button>
          </section>
        )}

        {/* ===== HTML 报告嵌入 ===== */}
        {html && (
          <section className="glass-card overflow-hidden rounded-2xl p-3">
            <div className="mb-2 flex items-center justify-between px-1.5">
              <h3 className="text-sm font-bold text-text-primary">
                当日报告
                <span className="ml-2 text-xs font-normal text-text-muted">{record?.trade_date}</span>
              </h3>
              {loading && (
                <span className="flex items-center gap-1.5 text-xs text-text-muted">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  加载中
                </span>
              )}
            </div>
            <iframe
              ref={iframeRef}
              title="恐惧贪婪指数报告"
              srcDoc={html}
              onLoad={syncFrameHeight}
              sandbox="allow-scripts allow-same-origin allow-popups"
              style={{ height: frameHeight }}
              className="w-full rounded-xl border border-border bg-white"
            />
          </section>
        )}

        {/* ===== 加载骨架 ===== */}
        {loading && !record && !error && (
          <section className="space-y-4">
            <div className="skeleton h-40 w-full" />
            <div className="skeleton h-[600px] w-full" />
          </section>
        )}
      </div>
    </div>
  )
}
