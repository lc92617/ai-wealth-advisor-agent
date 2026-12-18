import { useCallback, useRef, useState, useMemo, useEffect } from 'react'
import Header, { tabs } from './components/Header'
import ChatArea from './components/ChatArea'
import InputArea from './components/InputArea'
import FearGreedPage from './components/FearGreedPage'
import ToastContainer from './components/Toast'
import SettingsPanel from './components/SettingsPanel'
import WealthPilotTab from './components/WealthPilotTab'
import StockAnalysisTab from './components/StockAnalysisTab'
import ConversationHistory from './components/ConversationHistory'
import { useChatStore, type ResearchStage, type TabType } from './store'
import { fundQAStream, researchStream, wealthAdvisorStream, wealthKBStream, agentChatStream, getWorkspaceAccess, loadThreadMessages, getWealthWorkspaceAgent, ACCESS_CHANGED, type ChatStreamHandlers, type WorkspaceAccess } from './api'
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts'
import useTypewriter from './hooks/useTypewriter'

const ALL_STAGES: ResearchStage[] = [
  { key: 'perception', name: '感知阶段', status: 'pending', message: '等待开始' },
  { key: 'modeling', name: '建模阶段', status: 'pending', message: '等待开始' },
  { key: 'reasoning', name: '推理阶段', status: 'pending', message: '等待开始' },
  { key: 'decision', name: '决策阶段', status: 'pending', message: '等待开始' },
  { key: 'report', name: '报告阶段', status: 'pending', message: '等待开始' },
]

function getAllowedTabs(access: WorkspaceAccess | null | undefined) {
  return tabs.map(({ key }) => key).filter((key) =>
    access?.tabs.includes(key === 'stock-analysis' ? 'wealth-pilot' : key),
  )
}

export default function App() {
  const {
    activeTab, customerId, threadId,
    addMessage, setLoading, setStreaming,
    setResearchStages, updateResearchStage,
    removeLastAssistantMessage, setActiveTab,
    toasts, addToast, removeToast,
    updateMessage,
  } = useChatStore()
  const abortRef = useRef<AbortController | null>(null)
  const [researchIndustry, setResearchIndustry] = useState('综合')
  const [researchHorizon, setResearchHorizon] = useState('中期')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [access, setAccess] = useState<WorkspaceAccess | null>()
  const [accessError, setAccessError] = useState(false)
  const allowedTabs = getAllowedTabs(access)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [piAgentId, setPiAgentId] = useState<string>()
  const [workspaceAgentLoading, setWorkspaceAgentLoading] = useState(false)
  const piSession = useRef<{ agentId: string; id: string } | undefined>(undefined)

  // 打字机播放：SSE 流式回答逐字展示，播放完成后提交完整消息
  const typewriter = useTypewriter({
    onComplete: (fullText) => {
      if (fullText.trim()) {
        addMessage({ role: 'assistant', content: fullText })
      }
    },
  })

  // 核心发送逻辑
  const executeSend = useCallback(
    async (message: string) => {
      if (activeTab === 'agent' && !piAgentId) return
      if (abortRef.current) {
        abortRef.current.abort()
      }
      const controller = new AbortController()
      abortRef.current = controller
      const isCurrent = () => abortRef.current === controller && !controller.signal.aborted

      setLoading(true)

      // 新一轮开始：立即清空打字机上一轮残留文本，
      // 避免在“发送→首个 chunk”的等待期间把上一个答案重新展示一遍
      // （智能体 Tab 不用打字机，用实时消息渲染）
      if (activeTab !== 'research' && activeTab !== 'agent') {
        typewriter.begin()
      }

      try {
        let response = ''

        // 对话类 Tab（fund-qa / wealth-kb / wealth-advisor）：走 SSE + 打字机
        const runStreamingChat = async (
          streamFn: (handlers: ChatStreamHandlers, signal: AbortSignal) => Promise<void>,
          withModePrefix = false,
        ) => {
          let began = false
          let modePrefix = ''
          await streamFn(
            {
              onMode: (mode) => {
                if (!isCurrent()) return
                if (withModePrefix) {
                  modePrefix = mode === 'reactive' ? '[快速响应] ' : '[深度分析] '
                }
              },
              onChunk: (chunk) => {
                if (!began) {
                  began = true
                  typewriter.begin()
                  if (modePrefix) typewriter.append(modePrefix)
                }
                typewriter.append(chunk)
              },
            },
            controller.signal,
          )
          // SSE 流结束：标记缓冲终点，待打字机播完剩余文本
          if (!isCurrent()) return
          typewriter.finish()
          await typewriter.idle()
        }

        if (activeTab === 'fund-qa' || activeTab === 'wealth-kb') {
          setStreaming(true)
          try {
            const isWealthKb = activeTab === 'wealth-kb'
            await runStreamingChat((handlers, sig) =>
              isWealthKb
                ? wealthKBStream(message, threadId, handlers, sig)
                : fundQAStream(message, threadId, handlers, sig),
            )
          } finally {
            if (isCurrent()) setStreaming(false)
          }
        } else if (activeTab === 'research') {
          setStreaming(true)
          setResearchStages(ALL_STAGES.map((s) => ({ ...s, status: 'pending' as const, message: '等待开始' })))

          try {
            await researchStream(
              message, researchIndustry, researchHorizon, threadId,
              (stage, name, msg) => {
                if (isCurrent()) updateResearchStage(stage, { status: 'running', name, message: msg })
              },
              (stage, name, summary) => {
                if (isCurrent()) updateResearchStage(stage, { status: 'done', name, message: summary })
              },
              (report) => {
                response = report
              },
              (error) => {
                response = `流式分析出错：${error}`
              },
              controller.signal,
            )
          } finally {
            if (isCurrent()) setStreaming(false)
          }
        } else if (activeTab === 'agent') {
          // 智能体：SSE 实时消息（文本增量 + 工具卡片），不用打字机
          setStreaming(true)
          // 创建实时更新的助手消息（流式期间直接改 store）
          const agentMsgId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
          useChatStore.setState((s) => ({
            messages: [...s.messages, {
              id: agentMsgId,
              role: 'assistant' as const,
              content: '',
              toolCalls: [],
              timestamp: Date.now(),
            }],
          }))
          try {
            await agentChatStream(
              piAgentId!,
              message,
              piSession.current?.agentId === piAgentId && piSession.current?.id === threadId ? threadId : undefined,
              {
                onSession: (sid) => {
                  if (isCurrent() && sid) {
                    piSession.current = { agentId: piAgentId!, id: sid }
                    useChatStore.setState({ threadId: sid })
                  }
                },
                onChunk: (delta) => {
                  if (!isCurrent()) return
                  updateMessage(agentMsgId, (m) => ({ ...m, content: m.content + delta }))
                },
                onToolUse: (tc) => {
                  if (!isCurrent()) return
                  updateMessage(agentMsgId, (m) => ({
                    ...m,
                    toolCalls: [...(m.toolCalls || []), {
                      id: tc.tool_call_id,
                      name: tc.name,
                      label: tc.label,
                      args: tc.args,
                      status: 'running' as const,
                    }],
                  }))
                },
                onToolResult: (tc) => {
                  if (!isCurrent()) return
                  updateMessage(agentMsgId, (m) => ({
                    ...m,
                    toolCalls: (m.toolCalls || []).map((c) =>
                      c.id === tc.tool_call_id
                        ? { ...c, status: tc.is_error ? ('error' as const) : ('done' as const), preview: tc.preview }
                        : c,
                    ),
                  }))
                },
              },
              controller.signal,
            )
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') {
              addToast({ type: 'info', message: '已停止生成' })
            } else {
              const errorMsg = err instanceof Error ? err.message : '未知错误'
              updateMessage(agentMsgId, (m) => ({
                ...m,
                content: m.content || `请求失败：${errorMsg}`,
              }))
              addToast({ type: 'error', message: `请求失败：${errorMsg}`, duration: 5000 })
            }
          } finally {
            // 空消息兜底（无内容且无工具调用）
            updateMessage(agentMsgId, (m) =>
              m.content.trim() || (m.toolCalls && m.toolCalls.length > 0)
                ? m
                : { ...m, content: '（本次未生成内容，请重试或换个问法）' },
            )
            if (isCurrent()) setStreaming(false)
          }
        } else {
          // wealth-advisor：SSE + 打字机（mode 前缀先入缓冲）
          setStreaming(true)
          try {
            await runStreamingChat(
              (handlers, sig) =>
                wealthAdvisorStream(message, customerId, threadId, handlers, sig),
              true,
            )
          } finally {
            if (isCurrent()) setStreaming(false)
          }
        }

        if (isCurrent() && response) {
          addMessage({ role: 'assistant', content: response })
        }
      } catch (err) {
        if (!isCurrent()) return
        typewriter.cancel()
        if (err instanceof DOMException && err.name === 'AbortError') {
          addToast({ type: 'info', message: '已停止生成' })
          return
        }
        const errorMsg = err instanceof Error ? err.message : '未知错误'
        // 友好错误提示
        let friendlyMsg = `请求失败：${errorMsg}`
        if (errorMsg.includes('超时') || errorMsg.includes('504')) {
          friendlyMsg = '请求超时，请稍后重试或简化问题'
        } else if (errorMsg.includes('500') || errorMsg.includes('出错')) {
          friendlyMsg = '服务暂时不可用，请稍后重试'
        } else if (errorMsg.includes('429')) {
          friendlyMsg = '请求过于频繁，请稍后再试'
        }
        addMessage({
          role: 'assistant',
          content: friendlyMsg,
        })
        addToast({ type: 'error', message: `请求失败：${errorMsg}`, duration: 5000 })
      } finally {
        if (abortRef.current === controller) {
          setLoading(false)
          abortRef.current = null
        }
      }
    },
    [activeTab, customerId, threadId, piAgentId, researchIndustry, researchHorizon,
     addMessage, setLoading, setStreaming, setResearchStages, updateResearchStage,
     updateMessage,
     typewriter.begin, typewriter.append, typewriter.finish, typewriter.cancel, typewriter.idle],
  )

  // 发送新消息
  const handleSend = useCallback(
    (message: string) => {
      if (!access?.tabs.includes(activeTab) || (activeTab === 'agent' && !piAgentId)) return
      addMessage({ role: 'user', content: message })
      executeSend(message)
    },
    [access, activeTab, piAgentId, addMessage, executeSend],
  )

  // 停止生成
  const handleStop = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    typewriter.cancel()
    setLoading(false)
    setStreaming(false)
  }, [typewriter.cancel, setLoading, setStreaming])

  const selectTab = useCallback((tab: TabType) => {
    if (useChatStore.getState().activeTab !== tab) {
      handleStop()
      setActiveTab(tab)
    }
    const url = new URL(window.location.href)
    url.searchParams.set('tab', tab)
    window.history.replaceState(null, '', url)
  }, [handleStop, setActiveTab])

  useEffect(() => {
    let request: AbortController | undefined
    const refreshAccess = async () => {
      request?.abort()
      const controller = new AbortController()
      request = controller
      try {
        const result = await getWorkspaceAccess(controller.signal)
        if (controller.signal.aborted) return
        const authorized = getAllowedTabs(result)
        const target = new URLSearchParams(window.location.search).get('tab')
        const next = authorized.find((tab) => tab === target) ?? authorized[0]
        if (next) selectTab(next)
        else handleStop()
        setAccess(result)
        setAccessError(false)
        if (authorized.includes('agent')) {
          setWorkspaceAgentLoading(true)
          const agent = await getWealthWorkspaceAgent(controller.signal).catch(() => undefined)
          if (!controller.signal.aborted) {
            setPiAgentId(agent?.id)
            setWorkspaceAgentLoading(false)
          }
        } else {
          setPiAgentId(undefined)
          setWorkspaceAgentLoading(false)
        }
      } catch {
        if (!controller.signal.aborted) {
          handleStop()
          setAccess(null)
          setAccessError(true)
        }
      }
    }
    const refreshWhenVisible = () => {
      if (!document.hidden) void refreshAccess()
    }
    const handleTokenChange = (event: StorageEvent) => {
      if (event.key === 'lumina_token' || event.key === null) window.location.reload()
    }
    void refreshAccess()
    window.addEventListener(ACCESS_CHANGED, refreshAccess)
    window.addEventListener('storage', handleTokenChange)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      request?.abort()
      window.removeEventListener(ACCESS_CHANGED, refreshAccess)
      window.removeEventListener('storage', handleTokenChange)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [selectTab, handleStop])

  // 重新生成
  const handleRegenerate = useCallback(() => {
    if (!access?.tabs.includes(activeTab) || activeTab === 'wealth-pilot' || activeTab === 'fear-greed') return
    const lastUserQuery = removeLastAssistantMessage()
    if (lastUserQuery) {
      executeSend(lastUserQuery)
    }
  }, [access, activeTab, removeLastAssistantMessage, executeSend])

  // 加载历史对话线程
  const handleSelectThread = useCallback(
    async (threadId: string, tabType: string) => {
      const tab = allowedTabs.find((item) => item === tabType)
      if (!tab || tab === 'agent') return
      try {
        const msgs = await loadThreadMessages(threadId)
        selectTab(tab)
        // 加载消息（带ID和时间戳）
        const loadedMessages = msgs.map((m: any) => ({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
          role: m.role as 'user' | 'assistant',
          content: 'content' in m ? m.content : (m.answer || m.report || m.response || ''),
          timestamp: Date.now(),
        }))
        // 设置消息和线程ID
        useChatStore.setState({
          messages: loadedMessages,
          threadId,
        })
        addToast({ type: 'success', message: `已加载 ${loadedMessages.length} 条历史消息`, duration: 2000 })
      } catch (err) {
        addToast({ type: 'error', message: '加载历史对话失败', duration: 3000 })
      }
    },
    [allowedTabs, selectTab, addToast],
  )

  // 键盘快捷键
  const shortcuts = useMemo(() => [
    {
      keys: 'escape',
      description: '停止生成 / 取消操作',
      handler: handleStop,
    },
    {
      keys: 'ctrl+enter',
      description: '重新生成最后一条回答',
      handler: handleRegenerate,
    },
  ], [handleStop, handleRegenerate])
  useKeyboardShortcuts(shortcuts)

  if (!access || allowedTabs.length === 0) {
    return (
      <div className="grid min-h-screen place-items-center bg-bg-primary p-6 text-center text-text-primary">
        <div role="status" className="grid gap-3">
          <p>{accessError ? '暂时无法读取工作台权限' : access === undefined ? '正在读取工作台权限…' : '当前账号没有财富工作台访问权限'}</p>
          {accessError && <button className="text-accent" onClick={() => window.location.reload()}>重试</button>}
          {access !== undefined && <a className="text-accent" href="/">返回 Lumina</a>}
        </div>
      </div>
    )
  }

  const showHistory = allowedTabs.some((tab) => ['fund-qa', 'wealth-kb', 'research', 'wealth-advisor'].includes(tab))
  return (
    <div className="flex h-screen flex-col bg-bg-primary">
      <Header
        onOpenSettings={() => setSettingsOpen(true)}
        allowedTabs={allowedTabs}
        username={access.username}
        onSelectTab={selectTab}
        showHistory={showHistory}
        onOpenHistory={() => setHistoryOpen(true)}
      />
      {activeTab === 'agent' && !piAgentId ? (
        <div role="status" className="grid flex-1 place-items-center text-text-primary">
          {workspaceAgentLoading ? '正在连接投顾助手…' : '投顾助手暂不可用，请联系管理员'}
        </div>
      ) : activeTab === 'wealth-pilot' ? (
        <WealthPilotTab />
      ) : activeTab === 'stock-analysis' && allowedTabs.includes('stock-analysis') ? (
        <StockAnalysisTab />
      ) : activeTab === 'fear-greed' ? (
        <FearGreedPage administrator={access.administrator} />
      ) : (
        <>
          <ChatArea
            researchIndustry={researchIndustry}
            researchHorizon={researchHorizon}
            onIndustryChange={setResearchIndustry}
            onHorizonChange={setResearchHorizon}
            onRegenerate={handleRegenerate}
            onSendPrompt={handleSend}
            typewriterText={typewriter.text}
            typewriterActive={typewriter.active}
          />
          <InputArea
            onSend={handleSend}
            onStop={handleStop}
            researchIndustry={researchIndustry}
            researchHorizon={researchHorizon}
            onIndustryChange={setResearchIndustry}
            onHorizonChange={setResearchHorizon}
          />
        </>
      )}
      <ConversationHistory
        isOpen={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onSelectThread={handleSelectThread}
      />
      <SettingsPanel isOpen={settingsOpen} onClose={() => setSettingsOpen(false)}
        canManageIntegrations={access.administrator && allowedTabs.includes('agent')} />
      <ToastContainer toasts={toasts} onRemove={removeToast} />
    </div>
  )
}