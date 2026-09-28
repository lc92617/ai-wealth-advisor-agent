import { Loader2 } from 'lucide-react'
import { parseThink } from '../utils/think'

interface Props {
  /** 已「打出」的文本 */
  text: string
  /** 是否处于打字播放状态（false 且文本为空时显示“思考中”） */
  typing: boolean
}

/**
 * 流式输出气泡：支持「思考中」占位与逐字打字机效果。
 * 打字阶段使用纯文本渲染（避免未闭合 Markdown 造成闪烁），
 * 播放完成后由外层提交完整消息并交由 MessageBubble 渲染。
 * 推理模型的  块在打字阶段即被隐藏：思考中显示占位，闭合后仅打出正文。
 */
export default function TypewriterBubble({ text, typing }: Props) {
  const { body, thinkingStreaming } = parseThink(text)
  const thinking = !text || thinkingStreaming
  return (
    <div className="message-animate flex justify-start">
      <div className="glass-card max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed text-text-primary">
        <div className="mb-2 flex items-center gap-1.5">
          <div className="h-1.5 w-1.5 rounded-full bg-accent float-glow" />
          <span className="text-[10px] font-medium uppercase tracking-widest text-accent">
            AI Assistant
          </span>
          {typing && (
            <span className="ml-1 text-[10px] text-text-muted normal-case tracking-normal">生成中</span>
          )}
        </div>
        {thinking ? (
          <div className="flex items-center gap-2 py-1 text-sm text-text-muted">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
            <span>正在思考并组织回答…</span>
          </div>
        ) : (
          <div className="whitespace-pre-wrap break-words">
            {body}
            <span className="typewriter-caret" aria-hidden="true" />
          </div>
        )}
      </div>
    </div>
  )
}
