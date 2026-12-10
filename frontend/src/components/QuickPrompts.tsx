import { useChatStore, type TabType } from '../store'

const prompts: Record<TabType, string[]> = {
  'fund-qa': [
    '分析一下贵州茅台',
    '贵州茅台近期券商研报观点',
    '新能源车产业链的核心调研观点',
    '今年以来业绩表现好的基金有哪些',
  ],
  research: [
    '新能源汽车行业投资机会',
    '人工智能行业分析',
    '消费行业投资前景',
  ],
  'wealth-advisor': [
    '今天上证指数怎么样？',
    '如何调整投资组合？',
    '什么是ETF？',
    '退休规划建议',
  ],
  'wealth-kb': [
    '帮我查一下XX产品的准入条件和购买门槛',
    '适当性管理的最新内部规范要求有哪些',
    'XX策略产品的历史业绩和回撤情况如何',
    'XX基金赎回后资金多久到账，标准话术是什么',
  ],
  /** 恐贪指数为独立页面（FearGreedPage），无聊天快捷提问 */
  'fear-greed': [],
  'wealth-pilot': [],
  'stock-analysis': [],
  agent: [
    '查询上证指数今日行情',
    '分析一下贵州茅台',
    '新能源汽车行业投资机会',
    '帮我查一下XX产品的准入条件和购买门槛',
  ],
}

interface Props {
  onSelect: (prompt: string) => void
}

export default function QuickPrompts({ onSelect }: Props) {
  const activeTab = useChatStore((s) => s.activeTab)
  const items = prompts[activeTab] ?? []

  return (
    <div className="flex flex-wrap gap-2">
      {items.map((prompt, idx) => (
        <button
          key={prompt}
          onClick={() => onSelect(prompt)}
          className="glass group flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs text-text-secondary transition-all duration-200 hover:text-accent hover:shadow-md hover:shadow-accent/8"
        >
          <span className="text-accent/40 group-hover:text-accent transition-colors font-mono">
            {String(idx + 1).padStart(2, '0')}
          </span>
          <span className="tech-line-vertical h-3" />
          {prompt}
        </button>
      ))}
    </div>
  )
}
