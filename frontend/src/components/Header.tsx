import { useEffect, useRef } from 'react'
import { Cpu, Plus, Sun, Moon, Settings, User, History } from 'lucide-react'
import { useChatStore, type TabType } from '../store'

export const tabs: { key: TabType; label: string; icon: string }[] = [
  { key: 'agent', label: '智能体', icon: '🤖' },
  { key: 'fund-qa', label: '投顾助手', icon: '💼' },
  { key: 'wealth-kb', label: '财富智库', icon: '📚' },
  { key: 'research', label: '投研分析', icon: '🔬' },
  { key: 'wealth-advisor', label: '财富顾问', icon: '💎' },
  { key: 'fear-greed', label: '恐贪指数', icon: '📈' },
  { key: 'wealth-pilot', label: 'Wealth Pilot', icon: '📊' },
  { key: 'stock-analysis', label: '个股AI分析', icon: '🔎' },
]

interface Props {
  onOpenSettings: () => void
  allowedTabs: TabType[]
  username: string
  onSelectTab: (tab: TabType) => void
  showHistory: boolean
  onOpenHistory: () => void
}

export default function Header({ onOpenSettings, allowedTabs, username, onSelectTab, showHistory, onOpenHistory }: Props) {
  const { activeTab, newThread, messages, theme, toggleTheme } = useChatStore()
  const visibleTabs = tabs.filter(({ key }) => allowedTabs.includes(key))
  const navRef = useRef<HTMLElement>(null)

  // 切换Tab时自动将激活项滑动到可视区域
  useEffect(() => {
    const nav = navRef.current
    if (!nav) return
    const active = nav.querySelector<HTMLButtonElement>('.tab-item[data-active="true"]')
    if (!active) return
    const navRect = nav.getBoundingClientRect()
    const itemRect = active.getBoundingClientRect()
    // 仅在激活项超出可视范围时滑动
    if (itemRect.left < navRect.left || itemRect.right > navRect.right) {
      active.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    }
  }, [activeTab])

  return (
    <header className="glass-heavy sticky top-0 z-50 border-b border-white/30">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-3 px-5">
        {/* Logo区域 */}
        <div className="flex shrink-0 items-center gap-3">
          <div className="glass-light flex h-9 w-9 items-center justify-center rounded-lg">
            <Cpu className="h-5 w-5 text-accent" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-wide text-text-primary">
              智能投顾<span className="text-accent">AI</span>助手
            </h1>
            <div className="tech-line mt-0.5 w-full" />
          </div>
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
          {/* PC端导航标签 - 可横向滑动 */}
          <nav ref={navRef} className="glass-light tab-scroll relative hidden min-w-0 overflow-x-auto rounded-xl p-1 sm:block">
            <div className="flex gap-1">
              {visibleTabs.map((tab) => (
                <button
                  key={tab.key}
                  onClick={() => onSelectTab(tab.key)}
                  data-active={activeTab === tab.key}
                  className={`tab-item flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-all duration-200 ${
                    activeTab === tab.key
                      ? 'bg-white/80 text-accent shadow-sm ring-1 ring-accent/15 backdrop-blur-sm'
                      : 'text-text-secondary hover:text-text-primary hover:bg-white/40'
                  }`}
                >
                  <span className="text-xs">{tab.icon}</span>
                  {tab.label}
                </button>
              ))}
            </div>
          </nav>

          {/* 移动端Tab下拉 */}
          <select
            value={activeTab}
            onChange={(e) => onSelectTab(e.target.value as TabType)}
            className="glass-light rounded-lg px-2.5 py-1.5 text-xs text-text-primary border border-border focus:outline-none sm:hidden"
          >
            {visibleTabs.map((t) => (
              <option key={t.key} value={t.key}>{t.icon} {t.label}</option>
            ))}
          </select>

          {/* 新对话按钮 */}
          {messages.length > 0 && (
            <button
              onClick={newThread}
              className="glass-light flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-text-secondary hover:text-accent transition-colors"
              title="开始新对话"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}

          {/* 右侧功能区 */}
          <div className="flex items-center gap-1.5">
            {showHistory && (
            <button
              onClick={onOpenHistory}
              className="glass-light flex items-center justify-center rounded-lg w-8 h-8 text-text-secondary hover:text-text-primary transition-colors"
              title="对话历史"
            >
              <History className="h-4 w-4" />
            </button>
            )}

            {/* 暗色模式切换 */}
            <button
              onClick={toggleTheme}
              className="glass-light flex items-center justify-center rounded-lg w-8 h-8 text-text-secondary hover:text-text-primary transition-colors"
              title={theme === 'light' ? '切换暗色模式' : '切换亮色模式'}
            >
              {theme === 'light' ? (
                <Moon className="h-4 w-4" />
              ) : (
                <Sun className="h-4 w-4" />
              )}
            </button>

            {/* 设置按钮 */}
            <button
              onClick={onOpenSettings}
              className="glass-light flex items-center justify-center rounded-lg w-8 h-8 text-text-secondary hover:text-text-primary transition-colors"
              title="设置"
            >
              <Settings className="h-4 w-4" />
            </button>

            <a href="/" title="返回 Lumina" className="glass-light flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-text-secondary hover:text-text-primary">
              <User className="h-3.5 w-3.5" />
              <span className="max-w-[60px] truncate">{username}</span>
            </a>
          </div>
        </div>
      </div>
    </header>
  )
}