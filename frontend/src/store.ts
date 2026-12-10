import { create } from 'zustand'
import type { ToastItem } from './components/Toast'

export type TabType = 'fund-qa' | 'research' | 'wealth-advisor' | 'wealth-kb' | 'fear-greed' | 'agent' | 'wealth-pilot' | 'stock-analysis'
export type ThemeType = 'light' | 'dark'

/** 生成 UUID，兼容非安全上下文（HTTP）下 crypto.randomUUID 不可用的情况 */
function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  // RFC4122 v4 回退方案
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: number
  /** 用户反馈：1=赞, -1=踩, 0=无 */
  feedback?: 1 | -1 | 0
  /** 智能体消息：工具调用卡片（按调用顺序） */
  toolCalls?: ToolCallInfo[]
}

/** 智能体工具调用信息（消息内渲染为卡片） */
export interface ToolCallInfo {
  id: string
  name: string
  label: string
  args: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  /** 工具结果预览（完成后填充） */
  preview?: string
}

/** 流式投研阶段的进度状态 */
export interface ResearchStage {
  key: string
  name: string
  status: 'pending' | 'running' | 'done'
  message: string
}

function loadTheme(): ThemeType {
  try {
    const currentTheme = localStorage.getItem('wealth-advisor-theme')
    const previousState = localStorage.getItem('wealth-advisor-state')
    localStorage.removeItem('wealth-advisor-state')
    localStorage.removeItem('wealth_advisor_tokens')
    return (currentTheme || (previousState && JSON.parse(previousState).theme)) === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

interface ChatStore {
  messages: Message[]
  activeTab: TabType
  isLoading: boolean
  customerId: string
  researchStages: ResearchStage[]
  isStreaming: boolean
  threadId: string
  theme: ThemeType
  /** Toast通知列表 */
  toasts: ToastItem[]
  /** 每个Tab独立的消息缓存，切换Tab时保留对话 */
  tabMessages: Record<TabType, Message[]>
  /** 每个Tab独立的线程ID缓存 */
  tabThreadIds: Record<TabType, string>
  addMessage: (message: Omit<Message, 'id' | 'timestamp'>) => void
  setActiveTab: (tab: TabType) => void
  setLoading: (loading: boolean) => void
  setCustomerId: (id: string) => void
  clearMessages: () => void
  setResearchStages: (stages: ResearchStage[]) => void
  updateResearchStage: (key: string, update: Partial<ResearchStage>) => void
  setStreaming: (v: boolean) => void
  getContextMessages: (limit?: number) => Message[]
  newThread: () => void
  /** 切换主题 */
  toggleTheme: () => void
  /** 移除最后一条AI消息（用于重新生成） */
  removeLastAssistantMessage: () => string | null
  /** 更新指定消息（智能体流式：追加内容/更新工具卡片；流式期间不落盘） */
  updateMessage: (id: string, updater: (m: Message) => Message) => void
  /** 立即持久化当前状态（流式结束后调用） */
  /** 设置当前登录用户 */
  /** Toast通知管理 */
  addToast: (toast: Omit<ToastItem, 'id'>) => void
  removeToast: (id: string) => void
  /** 消息反馈 */
  setMessageFeedback: (msgId: string, feedback: 1 | -1 | 0) => void
}

export const useChatStore = create<ChatStore>((set, get) => {
  return {
    messages: [],
    activeTab: 'fund-qa',
    isLoading: false,
    customerId: 'customer1',
    researchStages: [],
    isStreaming: false,
    threadId: uuid(),
    theme: loadTheme(),
    toasts: [],
    tabMessages: { 'fund-qa': [], research: [], 'wealth-advisor': [], 'wealth-kb': [], 'fear-greed': [], agent: [], 'wealth-pilot': [], 'stock-analysis': [] },
    tabThreadIds: { 'fund-qa': uuid(), research: uuid(), 'wealth-advisor': uuid(), 'wealth-kb': uuid(), 'fear-greed': uuid(), agent: uuid(), 'wealth-pilot': uuid(), 'stock-analysis': uuid() },

    addMessage: (message) =>
      set((state) => {
        const next = {
          messages: [...state.messages, { ...message, id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`, timestamp: Date.now() }],
        }

        return next
      }),

    setActiveTab: (tab) => {
      const state = get()
      // 保存当前Tab的消息和线程ID
      const newTabMessages = { ...state.tabMessages, [state.activeTab]: state.messages }
      const newTabThreadIds = { ...state.tabThreadIds, [state.activeTab]: state.threadId }
      // 切换到目标Tab，恢复其消息
      const next = {
        activeTab: tab,
        messages: newTabMessages[tab] || [],
        researchStages: [] as ResearchStage[],
        threadId: newTabThreadIds[tab] || uuid(),
        tabMessages: newTabMessages,
        tabThreadIds: newTabThreadIds,
      }
      set(next)

    },

    setLoading: (loading) => set({ isLoading: loading }),
    setCustomerId: (id) => set({ customerId: id }),
    clearMessages: () => set({ messages: [] }),

    setResearchStages: (stages) => set({ researchStages: stages }),
    updateResearchStage: (key, update) =>
      set((state) => ({
        researchStages: state.researchStages.map((s) => (s.key === key ? { ...s, ...update } : s)),
      })),
    setStreaming: (v) => set({ isStreaming: v }),

    getContextMessages: (limit = 6) => {
      const all = get().messages
      return all.slice(-limit)
    },

    newThread: () => {
      const state = get()
      // 生成全新的会话线程，同时同步当前 Tab 的消息与线程缓存，
      // 避免 tabThreadIds/tabMessages 中仍残留上一段对话的旧线程
      const tid = uuid()
      const next = {
        threadId: tid,
        messages: [] as Message[],
        researchStages: [] as ResearchStage[],
        tabMessages: { ...state.tabMessages, [state.activeTab]: [] as Message[] } as Record<TabType, Message[]>,
        tabThreadIds: { ...state.tabThreadIds, [state.activeTab]: tid } as Record<TabType, string>,
      }
      set(next)

    },

    toggleTheme: () => {
      const next = { theme: get().theme === 'light' ? 'dark' as ThemeType : 'light' as ThemeType }
      set(next)
      localStorage.setItem('wealth-advisor-theme', next.theme)
      document.documentElement.setAttribute('data-theme', next.theme)
    },

    removeLastAssistantMessage: () => {
      const msgs = get().messages
      // 找到最后一条用户消息并返回
      const lastUserIdx = [...msgs].reverse().findIndex((m) => m.role === 'user')
      if (lastUserIdx === -1) return null
      const lastUserMsg = msgs[msgs.length - 1 - lastUserIdx]
      // 移除最后一条用户消息之后的所有消息
      const next = { messages: msgs.slice(0, msgs.length - 1 - lastUserIdx) }
      set(next)

      return lastUserMsg.content
    },

    updateMessage: (id, updater) =>
      set((state) => {
        const next = {
          messages: state.messages.map((m) => (m.id === id ? updater(m) : m)),
        }
        return next
      }),


    addToast: (toast) =>
      set((state) => ({
        toasts: [...state.toasts, { ...toast, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }],
      })),

    removeToast: (id) =>
      set((state) => ({
        toasts: state.toasts.filter((t) => t.id !== id),
      })),

    setMessageFeedback: (msgId, feedback) =>
      set((state) => {
        const next = {
          messages: state.messages.map((m) =>
            m.id === msgId ? { ...m, feedback } : m
          ),
        }

        return next
      }),


  }
})

// 初始化主题
if (typeof document !== 'undefined') {
  document.documentElement.setAttribute('data-theme', useChatStore.getState().theme)
}