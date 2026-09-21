import { useState } from 'react'
import { Loader2, CheckCircle2, XCircle, ChevronDown, ChevronUp, Scale, FlaskConical, Gem, BookOpen, LineChart, Wrench } from 'lucide-react'
import type { ToolCallInfo } from '../store'
import type { LucideIcon } from 'lucide-react'

/** 工具名 → 图标与配色 */
const TOOL_META: Record<string, { icon: LucideIcon; color: string; bg: string }> = {
  fund_qa: { icon: Scale, color: 'text-blue-500', bg: 'bg-blue-50' },
  research: { icon: FlaskConical, color: 'text-violet-500', bg: 'bg-violet-50' },
  wealth_advisor: { icon: Gem, color: 'text-purple-500', bg: 'bg-purple-50' },
  wealth_kb: { icon: BookOpen, color: 'text-teal-500', bg: 'bg-teal-50' },
  finance_data: { icon: LineChart, color: 'text-emerald-500', bg: 'bg-emerald-50' },
}

/** 提取工具参数摘要（query / topic 等首个字符串参数） */
function argSummary(args: Record<string, unknown>): string {
  const preferred = ['query', 'topic', 'message']
  for (const key of preferred) {
    if (typeof args[key] === 'string' && args[key]) return String(args[key])
  }
  const firstStr = Object.values(args).find((v) => typeof v === 'string' && v)
  return firstStr ? String(firstStr) : ''
}

const STATUS_TEXT: Record<ToolCallInfo['status'], string> = {
  running: '调用中…',
  done: '完成',
  error: '失败',
}

export default function ToolCallCard({ tool }: { tool: ToolCallInfo }) {
  const [expanded, setExpanded] = useState(false)
  const meta = TOOL_META[tool.name] ?? { icon: Wrench, color: 'text-accent', bg: 'bg-accent/10' }
  const Icon = meta.icon
  const summary = argSummary(tool.args)

  return (
    <div className="rounded-xl border border-border-light bg-bg-secondary/60 overflow-hidden">
      {/* 卡片头：图标 + 名称 + 参数摘要 + 状态 */}
      <button
        type="button"
        onClick={() => tool.preview && setExpanded((v) => !v)}
        className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${
          tool.preview ? 'hover:bg-bg-tertiary/60 cursor-pointer' : 'cursor-default'
        }`}
      >
        <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${meta.bg}`}>
          <Icon className={`h-3.5 w-3.5 ${meta.color}`} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium text-text-primary">{tool.label}</span>
            {tool.status === 'running' && (
              <Loader2 className="h-3 w-3 animate-spin text-accent shrink-0" />
            )}
            {tool.status === 'done' && (
              <CheckCircle2 className="h-3 w-3 text-success shrink-0" />
            )}
            {tool.status === 'error' && (
              <XCircle className="h-3 w-3 text-red-500 shrink-0" />
            )}
            <span
              className={`text-[10px] shrink-0 ${
                tool.status === 'running'
                  ? 'text-accent'
                  : tool.status === 'error'
                    ? 'text-red-500'
                    : 'text-text-muted'
              }`}
            >
              {STATUS_TEXT[tool.status]}
            </span>
          </div>
          {summary && (
            <p className="truncate text-[11px] text-text-muted">{summary}</p>
          )}
        </div>
        {tool.preview && (
          expanded ? (
            <ChevronUp className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          )
        )}
      </button>

      {/* 结果预览（可展开） */}
      {expanded && tool.preview && (
        <div className="border-t border-border-light px-3 py-2">
          <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-relaxed text-text-secondary">
            {tool.preview}
          </pre>
        </div>
      )}
    </div>
  )
}
