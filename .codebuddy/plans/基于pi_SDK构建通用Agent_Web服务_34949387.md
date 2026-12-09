---
name: 基于pi SDK构建通用Agent Web服务
overview: 在项目中新增 Node.js agent-server 服务，基于 @earendil-works/pi-coding-agent SDK（createAgentSession + defineTool）构建通用 agent，将现有四大 LangGraph 子系统和 MCP 能力封装为自定义工具（经 FastAPI 调用，零重写），通过 SSE 流式对接现有 React 前端新增的"通用Agent"对话模式，并用 docker-compose 将 pi（npm 依赖）、agent-server、Python 后端、前端打包为一体部署。
design:
  architecture:
    framework: react
  styleKeywords:
    - Glassmorphism
    - 科技蓝紫渐变
    - 磨砂玻璃卡片
    - 浅色网格背景
    - 微交互动画
    - 流式打字机
  fontSystem:
    fontFamily: Inter + Noto Sans SC
    heading:
      size: 16px
      weight: 700
    subheading:
      size: 14px
      weight: 600
    body:
      size: 14px
      weight: 400
  colorSystem:
    primary:
      - "#3b5bdb"
      - "#5c7cfa"
      - "#7048e8"
    background:
      - "#f0f2f7"
      - "#ffffff"
      - rgba(255,255,255,0.65)
    text:
      - "#1a1d2e"
      - "#5c6370"
      - "#9ca3af"
    functional:
      - "#12b886"
      - "#fa5252"
todos:
  - id: agent-server-skeleton
    content: 搭建 agent-server 骨架：Express + pi SDK 会话工厂（自定义 OpenAI 兼容 provider、中文系统提示词、禁用内置工具白名单）与健康检查端点
    status: completed
  - id: custom-tools
    content: 实现 defineTool 自定义工具集：fund_qa/research/wealth_advisor/wealth_kb/finance_data，HTTP 调 FastAPI 并透传 JWT，含超时与结果截断
    status: completed
    dependencies:
      - agent-server-skeleton
  - id: sse-session-api
    content: 实现 SSE 流式接口与会话管理：/api/agent/chat 事件转发、JWT 转发校验、LRU 会话回收、abort 断连清理
    status: completed
    dependencies:
      - custom-tools
  - id: backend-finance-endpoint
    content: web_api.py 新增 /api/v1/finance-data 聚合代理端点，复用 mcp_client/comein_mcp 按关键词路由金融数据查询
    status: completed
  - id: frontend-agent-tab
    content: 前端新增通用Agent Tab：store/api.ts SSE 封装、AgentChat 与 ToolCallCard 组件、App.tsx 接入流式与工具事件
    status: completed
    dependencies:
      - sse-session-api
  - id: docker-packaging
    content: Docker 一体化打包：agent-server Dockerfile、docker-compose 新服务、nginx/vite 代理 /api/agent/、环境变量贯通
    status: completed
    dependencies:
      - agent-server-skeleton
      - frontend-agent-tab
  - id: test-docs
    content: 端到端验证与文档：agent 冒烟测试（工具调用/中断/错误降级）、README 新增通用Agent 章节
    status: completed
    dependencies:
      - docker-packaging
---

## 用户需求

**原始需求**：参考 pi agent（github.com/earendil-works/pi），将 pi 与现有智能投顾项目打包到一起，基于 pi 构建一个通用 agent。

**已确认方向**（用户选定）：
1. **集成方案 B**：使用 pi 官方 SDK（`@earendil-works/pi-coding-agent`）构建 Node.js agent 服务，对接现有 React 前端，做 Web 版通用 agent
2. **交互形态**：Web UI（浏览器中使用，复用现有前端）
3. **旧系统处理**：现有 LangGraph 子系统（基金问答/投研/财富顾问/知识库）**保留为工具**，agent 通过 FastAPI 调用，零重写

## 产品概述

在现有智能投顾系统中新增一个“通用 Agent”对话模式：用户在浏览器中与基于 pi 运行时的通用 agent 对话，agent 具备自主决策能力，可自动调用基金问答、投研分析、财富顾问、财富知识库、金融数据（MCP）等工具，流式输出回答，并可视化展示工具调用过程与思考过程。整体通过 docker-compose 将 agent-server（Node.js + pi）、Python 后端、React 前端打包为一体部署。

## 核心功能

- **通用对话**：新增“通用Agent”Tab，支持多轮对话、流式打字机输出、停止生成、重新生成
- **自主工具调用**：agent 根据用户问题自动选择并调用四大子系统工具（经 FastAPI），工具调用以状态卡片形式展示（调用中/成功/失败 + 参数摘要）
- **金融数据工具**：经 Python 后端代理调用 comein/eastmoney MCP 金融数据能力
- **认证复用**：沿用现有 JWT 登录态，agent-server 校验并透传用户凭证调用后端
- **安全隔离**：Web 场景禁用 pi 全部内置编码工具（bash/edit/write 等），仅启用自定义工具白名单
- **一体化部署**：docker-compose 新增 agent-server 服务，nginx/vite 增加 `/api/agent/` 反代，环境变量（LLM_API_KEY/LLM_BASE_URL/LLM_MODEL_NAME 等）全链路贯通


## Tech Stack

- **agent-server（新增）**：Node.js 20 + TypeScript + Express（SSE 原生支持、轻量无框架迁移成本）
- **pi SDK**：`@earendil-works/pi-coding-agent`（SDK 含于主包）+ `typebox`（工具参数 Schema）
- **前端（复用扩展）**：React 19 + Vite + TailwindCSS 4 + Zustand + react-markdown（现有栈零更换）
- **后端（不动）**：FastAPI :8002，现有 `/api/v1/fund-qa`、`/api/v1/research`、`/api/v1/wealth-advisor`、`/api/v1/wealth-kb`、`/api/v1/auth/me` 端点直接复用
- **部署**：docker-compose 三服务（backend / agent-server / frontend），nginx 反代

## Implementation Approach

**总体策略**：新增独立 `agent-server/` Node 服务作为 pi 运行时的宿主，通过 HTTP+SSE 对外、通过 HTTP 调用现有 FastAPI 作为工具后端。现有 Python 后端与前端架构零破坏，符合“保留为工具”的决策。

**pi SDK 关键用法**（已从官方 sdk.md 验证）：
- `createAgentSession({ sessionManager, modelRuntime, customTools, tools })` 创建会话，`session.prompt(text)` 驱动
- `session.subscribe()` 监听 `message_update`（text_delta/thinking_delta）、`tool_execution_start/update/end`、`agent_start/end` 等事件 → 转发为 SSE
- `defineTool({ name, description, parameters: Type.Object(...), execute })` 定义自定义工具，经 `customTools` 传入；`tools` 数组白名单控制启用（**只列自定义工具名，不启用 bash/edit/write 等内置工具**，规避 pi 无权限系统的安全风险）
- `ModelRuntime.create()` + 自定义 provider/模型条目接入 OpenAI 兼容端点（复用 LLM_BASE_URL/LLM_API_KEY/LLM_MODEL_NAME 环境变量；具体注册 API 参考 pi 仓库 `examples/sdk/` 与 `models.md`/`custom-provider.md`，实现时以官方示例为准）
- `new DefaultResourceLoader({ systemPromptOverride })` 注入中文财富 agent 系统提示词
- `SessionManager.inMemory()` 内存会话（MVP），后续可升级 JSONL 持久化

**关键决策与权衡**：
1. **MCP 桥接走 Python 代理而非 Node 直连**：现有 `comein_mcp`/`eastmoney_mcp`/`mcp_client.py` 已实现完整客户端（含降级逻辑），Node 侧重复实现 MCP 协议成本高且双份维护；agent 工具直接调 FastAPI 聚合端点即可（若后端缺聚合端点，则在 web_api.py 增加一个轻量 `/api/v1/finance-data` 代理端点）
2. **JWT 校验采用“转发验证”**：agent-server 收到请求后携带用户 token 调 FastAPI `/api/v1/auth/me` 验证，不在 Node 侧重复实现 JWT 解析（DRY，避免密钥逻辑双份）
3. **SSE 而非 WebSocket**：现有前端四个 Tab 全部走 SSE + fetch 流式（`fundQAStream` 等模式），保持一致；nginx 已有 SSE 反代配置范式可直接复制
4. **会话管理**：`Map<sessionId, AgentSession>` + LRU 上限（默认 50）+ 空闲超时回收（默认 30 分钟），防止内存泄漏

**性能与可靠性**：
- SSE 事件转发为 O(1) 直通，无额外轮询；工具调用为单次 HTTP（FastAPI 内部已有缓存/降级）
- 工具 execute 内设置超时（对齐后端 REQUEST_TIMEOUT=600s）与 AbortSignal 透传，用户“停止生成”可中断工具调用
- agent-server 健康检查端点 + docker healthcheck；FastAPI 不可达时工具返回结构化错误文本让 LLM 自行降级说明
- 日志：复用后端日志风格（按级别输出，工具调用记录名称/耗时/状态，不记录 token 与用户内容全文）

## Architecture Design

```mermaid
flowchart LR
    subgraph 前端容器
        Browser[React 前端<br/>新增通用Agent Tab] --> Nginx[nginx :80]
    end
    subgraph agent-server容器
        Nginx -->|"/wealth-advisor/api/agent/* SSE"| Express[Express :8003]
        Express --> SessionMgr[会话管理<br/>sessionId→AgentSession]
        SessionMgr --> Pi[pi SDK AgentSession<br/>createAgentSession]
        Pi --> Tools[自定义工具集<br/>defineTool]
    end
    subgraph 后端容器
        Tools -->|HTTP + JWT 透传| FastAPI[FastAPI :8002<br/>四大子系统 + MCP代理 + auth/me]
    end
    Pi -->|OpenAI 兼容 API| LLM[LLM 服务<br/>dashscope 等]
```

**数据流**：用户输入 → SSE POST `/api/agent/chat` → agent-server 校验 JWT → 获取/创建 pi 会话 → `session.prompt()` → pi 调 LLM 决策 → 工具调用（HTTP→FastAPI→子系统/MCP）→ 事件流（text_delta/tool_execution_*）→ SSE 转发 → 前端打字机渲染 + 工具卡片。

## Directory Structure

```
ai-wealth-advisor-agent/
├── agent-server/                          # [NEW] Node.js pi agent 服务
│   ├── package.json                       # [NEW] 依赖：@earendil-works/pi-coding-agent、express、typebox、tsx；scripts: dev/build/start
│   ├── tsconfig.json                      # [NEW] TypeScript 配置（ESM，NodeNext）
│   ├── Dockerfile                         # [NEW] node:20-slim 多阶段构建，npm 国内镜像源，健康检查
│   ├── .dockerignore                      # [NEW] 排除 node_modules/dist
│   └── src/
│       ├── index.ts                       # [NEW] Express 入口：POST /api/agent/chat（SSE）、GET /api/agent/health、GET /api/agent/sessions；CORS 复用后端 CORS_ORIGINS 逻辑
│       ├── config.ts                      # [NEW] 环境变量读取：PORT(8003)、BACKEND_URL(http://backend:8002)、LLM_API_KEY/LLM_BASE_URL/LLM_MODEL_NAME/LLM_TEMPERATURE、SESSION_MAX_COUNT、SESSION_IDLE_TIMEOUT
│       ├── auth.ts                        # [NEW] JWT 转发校验：携带用户 token 调 FastAPI /api/v1/auth/me，缓存校验结果避免每请求一次
│       ├── pi-session.ts                  # [NEW] pi 会话工厂：ModelRuntime 初始化、OpenAI 兼容自定义 provider/模型注册（参考 pi examples/sdk）、DefaultResourceLoader systemPromptOverride 注入中文系统提示词、tools 白名单（仅自定义工具）
│       ├── session-manager.ts             # [NEW] sessionId→AgentSession 映射、LRU 淘汰、空闲回收、abort 处理
│       ├── sse.ts                         # [NEW] SSE 响应封装：事件序列化、心跳、断连清理（调用 session.abort）
│       └── tools/
│           ├── index.ts                   # [NEW] 工具汇总导出 + 共用 HTTP 调用封装（超时、错误结构化、结果截断至 50KB）
│           ├── fund-qa.ts                 # [NEW] fund_qa 工具：POST /api/v1/fund-qa，参数 query
│           ├── research.ts                # [NEW] research 工具：POST /api/v1/research，参数 topic/industry/horizon
│           ├── wealth-advisor.ts          # [NEW] wealth_advisor 工具：POST /api/v1/wealth-advisor，参数 query/customer_id
│           ├── wealth-kb.ts               # [NEW] wealth_kb 工具：POST /api/v1/wealth-kb，参数 query
│           └── finance-data.ts            # [NEW] finance_data 工具：POST /api/v1/finance-data（后端新增聚合代理端点，路由到 comein/eastmoney MCP）
├── web_api.py                             # [MODIFY] 新增 POST /api/v1/finance-data 聚合端点：复用 mcp_client/comein_mcp 客户端按关键词路由查询金融数据，返回结构化文本；沿用现有认证依赖
├── docker-compose.yml                     # [MODIFY] 新增 agent-server 服务（build agent-server/，端口 8003，环境变量贯通 LLM_*/BACKEND_URL/backend 健康依赖，healthcheck）
├── frontend/
│   ├── vite.config.ts                     # [MODIFY] dev 代理新增 /wealth-advisor/api/agent → http://localhost:8003（SSE 不缓冲）
│   ├── nginx/default.conf                 # [MODIFY] 新增 location /wealth-advisor/api/agent/（复制现有 SSE location 配置：proxy_buffering off、gzip off、600s 超时），proxy_pass http://agent-server:8003
│   └── src/
│       ├── api.ts                         # [MODIFY] 新增 agentStream(message, sessionId, handlers, signal)：fetch POST + ReadableStream 解析 SSE，复用 getHeaders 认证头
│       ├── store.ts                       # [MODIFY] TabType 增加 'agent'；tabMessages/tabThreadIds 类型扩展；新增 agentToolCalls 状态（当前轮工具调用卡片列表）
│       ├── App.tsx                        # [MODIFY] executeSend 新增 agent 分支调用 agentStream；工具事件更新 store
│       └── components/
│           ├── Header.tsx                 # [MODIFY] tabs 数组新增 { key: 'agent', label: '通用Agent', icon: '🤖' }（置于首位）
│           ├── AgentChat.tsx              # [NEW] 通用Agent 消息渲染：复用 ChatArea 的 markdown 渲染，插入工具调用卡片与思考过程折叠块
│           └── ToolCallCard.tsx           # [NEW] 工具调用卡片：图标+工具中文名+状态（spinner/成功/失败）+参数摘要+耗时，可展开查看结果摘要
└── README.md                              # [MODIFY] 新增"通用Agent（pi）"章节：架构说明、本地启动、环境变量、Docker 部署
```

## Key Code Structures

前后端 SSE 事件契约（前端 `agentStream` 与 agent-server `sse.ts` 必须一致）：

```typescript
// SSE data: JSON 序列化的 AgentEvent
type AgentEvent =
  | { type: 'text_delta'; delta: string }                    // 回答增量 → 打字机
  | { type: 'thinking_delta'; delta: string }                // 思考增量 → 折叠块
  | { type: 'tool_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_end'; toolCallId: string; isError: boolean; durationMs: number; summary: string }
  | { type: 'agent_end'; ok: boolean; error?: string }       // 本轮结束/错误
```

pi 自定义工具统一封装模式（`tools/index.ts`，各工具复用）：

```typescript
// defineTool({ name, label, description, parameters: Type.Object({...}),
//   execute: async (toolCallId, params, signal) => {
//     const text = await callBackend(path, params, { signal, timeoutMs, authHeader });
//     return { content: [{ type: 'text', text: truncate(text, 50_000) }], details: {} };
//   } })
// 错误必须 throw（pi 约定才会标记 isError），并附可读中文错误信息
```


## 设计方案

在现有 React 前端新增“通用Agent”Tab，视觉风格与现有磨砂玻璃科技风完全一致（复用 index.css 的 glass/glass-heavy 类、蓝紫渐变强调色、科技网格背景），不引入新组件库，全部基于 Tailwind 4 自定义组件实现。

### 页面结构（单页新增 Tab，非新页面）

**Header 导航栏**：tabs 数组首位新增“通用Agent”入口（🤖 图标），激活态沿用白底+accent 文字+微光 ring 样式。

**AgentChat 对话区**（核心新增组件，复用现有 ChatArea 布局骨架）：
- **消息流**：用户消息沿用现有气泡样式；assistant 消息走打字机流式渲染 + react-markdown（GFM 表格/代码块）
- **工具调用卡片**（ToolCallCard）：磨砂玻璃小卡片，左侧工具图标+中文名（如“基金规则问答”“投研分析”“金融数据”），状态指示（spinner 旋转→绿色对勾/红色叉），显示参数摘要与耗时，点击展开结果摘要（限高滚动）；多工具调用纵向堆叠，带入场微动画（translateY+opacity 过渡）
- **思考过程**：可折叠块（默认收起），浅灰斜体小字流式追加，展开/收起带高度过渡动画
- **空状态引导**：新会话时展示欢迎卡片，列出 agent 能力示例（“查私募规则”“分析行业机会”“实时金融数据”），点击即填入输入框

**InputArea**：复用现有输入区，agent Tab 下隐藏投研专属的 industry/horizon 控件，仅保留通用输入+停止按钮。

### 交互细节
- 流式期间“停止生成”按钮触发 AbortController → SSE 断开 → agent-server 调 session.abort()
- 工具卡片在 tool_start 即插入（即时反馈），tool_end 更新状态，避免长等待无响应
- 错误态：agent_end error 时以现有 Toast + 消息内错误卡片呈现
