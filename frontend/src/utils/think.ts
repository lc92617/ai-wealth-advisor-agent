/**
 * 解析模型回答中的思考过程（think 块）
 *
 * 推理模型（DeepSeek R1 / GLM 等）经 OpenAI 兼容接口输出时，
 * 思考内容以 <think>…</think>（或 <thinking>）标签混在正文里。
 * 前端将其拆分为「思考过程」与「正文」，思考过程默认折叠展示。
 */

/** think 标签（兼容 <think> / <thinking>，大小写不敏感） */
const THINK_OPEN_RE = /<(think|thinking)>\s*/i
const THINK_CLOSE_RE = /<\/(think|thinking)>\s*/i

export interface ParsedThink {
  /** 思考过程文本（多个块以空行合并） */
  thinking: string
  /** 正文（去除 think 块） */
  body: string
  /** 存在未闭合的 think 块（流式输出中） */
  thinkingStreaming: boolean
}

/** 快速判断是否包含 think 标签（避免无标签时的解析开销） */
export function hasThinkTag(content: string): boolean {
  return /<(think|thinking)>/i.test(content)
}

/**
 * 解析回答中的 think 块：提取思考过程与正文
 * - 支持多个 think 块（多轮工具调用间模型可能多次思考）
 * - 兼容流式未闭合状态（<think> 后尚未输出 </think>）
 */
export function parseThink(content: string): ParsedThink {
  if (!content || !hasThinkTag(content)) {
    return { thinking: '', body: content, thinkingStreaming: false }
  }

  const parts: string[] = []
  let body = ''
  let rest = content
  let streaming = false

  while (rest) {
    const open = rest.match(THINK_OPEN_RE)
    if (!open || open.index === undefined) {
      body += rest
      break
    }
    body += rest.slice(0, open.index)
    rest = rest.slice(open.index + open[0].length)

    const close = rest.match(THINK_CLOSE_RE)
    if (!close || close.index === undefined) {
      // 未闭合：流式输出中，剩余文本全部视为思考内容
      parts.push(rest)
      streaming = true
      break
    }
    parts.push(rest.slice(0, close.index))
    rest = rest.slice(close.index + close[0].length)
  }

  return {
    thinking: parts.map((p) => p.trim()).filter(Boolean).join('\n\n'),
    body: body.trim(),
    thinkingStreaming: streaming,
  }
}
