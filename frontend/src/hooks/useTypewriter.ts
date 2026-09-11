import { useCallback, useEffect, useRef, useState } from 'react'

interface TypewriterOptions {
  /** 每拍推进的字符数（含随机抖动，让效果更自然） */
  stepChars?: number
  /** 推进间隔 ms */
  stepMs?: number
  /** 全部文本播放完成后的回调（携带完整文本） */
  onComplete?: (fullText: string) => void
}

export interface TypewriterController {
  /** 当前已「打出」的文本 */
  text: string
  /** 是否处于打字播放状态 */
  active: boolean
  /** 开始新一轮播放（清空缓冲） */
  begin: () => void
  /** 追加文本块到待播放缓冲 */
  append: (text: string) => void
  /** 标记数据源已结束（缓冲播放完后触发 onComplete） */
  finish: () => void
  /** 取消播放（丢弃缓冲，不触发 onComplete） */
  cancel: () => void
  /** 等待播放结束（正常完成或取消都会 resolve） */
  idle: () => Promise<void>
}

/**
 * 打字机 Hook：配合 SSE 流式接口逐字播放回答。
 * - append 可随时追加（段落级 SSE 分块），内部按拍逐步推进光标；
 * - finish 后再追加的内容会在播放末尾一并消费；
 * - onComplete 只触发一次，且在播放真正结束（而非 finish 时）触发。
 */
export default function useTypewriter({
  stepChars = 3,
  stepMs = 20,
  onComplete,
}: TypewriterOptions = {}): TypewriterController {
  const [text, setText] = useState('')
  const [active, setActive] = useState(false)

  const fullRef = useRef('')
  const cursorRef = useRef(0)
  const endedRef = useRef(false)
  const doneRef = useRef(false)
  const activeRef = useRef(false)
  const waitersRef = useRef<Set<() => void>>(new Set())
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  const setActiveState = useCallback((value: boolean) => {
    activeRef.current = value
    setActive(value)
    if (!value) {
      waitersRef.current.forEach((resolve) => resolve())
      waitersRef.current.clear()
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      if (doneRef.current) return
      const full = fullRef.current
      const step = stepChars + Math.floor(Math.random() * 2)
      if (cursorRef.current < full.length) {
        cursorRef.current = Math.min(full.length, cursorRef.current + step)
        setText(full.slice(0, cursorRef.current))
      } else {
        setText(full)
      }
      // 数据源结束且光标已消费完全部文本 → 播放完成
      if (endedRef.current && cursorRef.current >= full.length) {
        doneRef.current = true
        setActiveState(false)
        onCompleteRef.current?.(fullRef.current)
      }
    }, stepMs)
    return () => clearInterval(timer)
  }, [active, stepChars, stepMs, setActiveState])

  const begin = useCallback(() => {
    fullRef.current = ''
    cursorRef.current = 0
    endedRef.current = false
    doneRef.current = false
    setText('')
    setActiveState(true)
  }, [setActiveState])

  const append = useCallback((chunk: string) => {
    fullRef.current += chunk
  }, [])

  const finish = useCallback(() => {
    endedRef.current = true
  }, [])

  const cancel = useCallback(() => {
    doneRef.current = true
    endedRef.current = true
    fullRef.current = ''
    cursorRef.current = 0
    setText('')
    setActiveState(false)
  }, [setActiveState])

  const idle = useCallback(() => {
    if (!activeRef.current) return Promise.resolve()
    return new Promise<void>((resolve) => {
      waitersRef.current.add(resolve)
    })
  }, [])

  return { text, active, begin, append, finish, cancel, idle }
}
