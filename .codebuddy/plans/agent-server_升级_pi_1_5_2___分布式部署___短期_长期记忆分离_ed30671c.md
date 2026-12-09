---
name: agent-server 升级：pi 1.5.2 + 分布式部署 + 短期/长期记忆分离
overview: 将 agent-server 从 pi-coding-agent 1.2.0 升级到 1.5.2；会话改造为完全无状态节点架构（会话条目实时持久化到 OceanBase/MySQL，任意节点可重建任意会话，跨节点 busy 锁）；实现短期记忆（in-memory AgentSession）与长期记忆（MySQL：完整对话历史、用户偏好、会话摘要）分离，支持会话恢复与个性化注入。
todos:
  - id: upgrade-pi-sdk
    content: WSL 中升级 pi-coding-agent 至 1.5.2，依据 changelog 与 typecheck 适配 createAgentSession/DefaultResourceLoader/defineTool/AgentSessionEvent 等 API 变更并运行时冒烟验证
    status: completed
  - id: add-mysql-layer
    content: 新建 src/db.ts：mysql2 连接池、config.ts 扩展 OB_* 与锁/阈值配置、启动幂等建表及 sessions/entries/summaries/userMemory 四组 DAO
    status: completed
  - id: rebuild-stateless-sessions
    content: 改造 pi-session.ts 与 session-pool.ts：跨节点 CAS 锁、缓存未命中时从 MySQL 加载条目经 SessionManager.inMemory 重建会话、release 增量持久化条目、abort_requested 轮询
    status: completed
    dependencies:
      - upgrade-pi-sdk
      - add-mysql-layer
  - id: build-long-term-memory
    content: 新建 src/memory.ts：LLM 会话摘要（超阈值 appendCompaction + summaries 表）、用户偏好提取合并（agent_user_memory）、system prompt 个性化注入（含匿名身份豁免）
    status: completed
    dependencies:
      - add-mysql-layer
  - id: wire-routes-health
    content: 更新 routes/chat.ts 与 index.ts：release 持久化流程、DB 不可达 503、健康检查增 dbReachable、启动建表与 shutdown 关闭连接池
    status: completed
    dependencies:
      - rebuild-stateless-sessions
      - build-long-term-memory
  - id: deploy-verify
    content: 更新 docker-compose.yml（OB_* 透传、多实例化）与 nginx upstream 配置，本地起双实例（8003/8004）验证跨节点继续对话、重启恢复、并发 409 与 stop 生效
    status: completed
    dependencies:
      - wire-routes-health
---

## 用户需求概述
对 `d:/dev/ai-wealth-advisor-agent/agent-server`（基于 pi SDK 的智能投顾 Agent 服务）进行三项升级改造：

1. **pi 升级**：`@earendil-works/pi-coding-agent` 从 1.2.0 升级到当前最新版 1.5.2，适配 API 变更。
2. **分布式部署**：改造为完全无状态节点——会话状态不再依赖单进程内存，任意节点可服务任意会话，支持负载均衡多实例水平扩展（无需粘性路由），节点重启/故障不丢会话。
3. **短期/长期记忆分离**：
   - 短期记忆：活跃会话的上下文保留在进程内 AgentSession（内存），本地会话池仅作性能缓存；
   - 长期记忆：持久化到 MySQL（OceanBase，复用后端 OB_* 环境变量直连），包含三类内容——① 完整对话历史（每轮消息与工具调用记录，支持会话恢复与历史查询）；② 会话摘要记忆（超阈值时生成摘要，控制上下文长度）；③ 用户偏好记忆（跨会话用户画像/偏好，新会话创建时注入上下文实现个性化）。

## 已确认的决策
- 长期记忆三项内容全部实现（完整历史 + 用户偏好 + 会话摘要）。
- agent-server 直连数据库（mysql2，复用 OB_* 环境变量，自建 agent_* 表）。
- 完全无状态节点架构：会话条目实时写 MySQL，跨节点 busy 加锁。
- 需支持会话恢复：空闲回收/LRU 淘汰/进程重启后，携带 session_id 的请求可从 MySQL 加载历史条目继续对话。

## 补充约束
- 所有命令在 WSL 中执行（工作区对应 /mnt/d/dev/ai-wealth-advisor-agent）。
- 保持现有 SSE 事件契约（前端无需改造）、CORS、认证头透传、工具动态构建机制不变。
- 健康检查需新增数据库连通状态。


## Tech Stack
- **运行时**：Node.js 22 + TypeScript（ESM，严格模式）+ Express 4（全部沿用现有）
- **Agent SDK**：`@earendil-works/pi-coding-agent` 1.2.0 → **1.5.2**（npm 最新版）
- **数据库访问（新增）**：`mysql2/promise` 连接池，直连 OceanBase（MySQL 兼容协议），复用后端 `OB_HOST/OB_PORT/OB_USER/OB_PASSWORD/OB_DATABASE` 环境变量约定
- **辅助 LLM 调用（摘要/偏好提取）**：原生 fetch 调 OpenAI 兼容 `/chat/completions` 端点（复用 LLM_* 配置，零新依赖）

## Implementation Approach
### 核心策略：内存会话池降级为「性能缓存」，MySQL 成为会话事实源（Source of Truth）
每轮对话完成后，将 pi SessionManager 的**新增条目增量写入 MySQL**；节点未命中本地缓存时（新请求/被回收/被淘汰/重启/其他节点创建），从 MySQL 加载全部条目，经 `SessionManager.inMemory(cwd, options, entries)` 重建 AgentSession。pi 的条目本身是 append-only 树结构（id/parentId），天然适合增量持久化与重建。

### 关键技术决策
1. **跨节点 busy 锁：MySQL 行级 CAS 锁**（不引入 Redis，避免新增组件）。`agent_sessions` 表增加 `lock_owner`（节点ID）+ `lock_expires_at`，acquire 时单条 `UPDATE ... WHERE lock_owner IS NULL OR lock_expires_at < NOW()` 原子抢占；affected=0 视为忙碌（409）。锁 TTL 覆盖最长生成时间（默认 15 分钟），节点崩溃后锁自然过期被其他节点抢回，实现故障自愈，无需额外看门狗。
2. **跨节点 stop：abort_requested 标志位 + keepalive 轮询**。`POST /chat/stop` 命中本节点热会话直接 abort；被其他节点持有锁时置 `abort_requested=1`，持锁节点复用现有 15s SSE keepalive 定时器轮询该标志并主动 abort（15 秒内生效）。SSE 客户端断开（req close）仍自动 abort（现有机制保留）。
3. **会话摘要（上下文控制）：复用 pi 原生 compaction 机制**。条目数超阈值时，后台 LLM 生成摘要并调 `sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore)` 写入会话条目——`buildSessionContext` 自动按 compaction 语义裁剪上下文（摘要 + 保留段），同时摘要写入 `agent_session_summaries` 表。数据全量留在 MySQL（长期完整性），上下文自动精简（短期轻量），无需自研裁剪逻辑。
4. **用户偏好记忆：淘汰时机后台提取 + 新会话注入**。空闲回收/LRU 淘汰会话时（以及 summary 生成时），后台 LLM 从对话历史提取用户偏好（投资风格、关注板块等），与 `agent_user_memory` 中已有记忆合并 upsert（按 identity 主键）；新会话/恢复会话创建时读取该表，拼入 system prompt「用户画像」段（仅对 user:*/key:* 身份启用，anonymous 不提取，防止跨用户污染）。
5. **升级路径：typecheck 驱动适配**。1.2.0→1.5.2 升级后以 `npm run typecheck` 定位破坏性变更，重点核对 `createAgentSession`/`DefaultResourceLoader` 选项、`defineTool` 签名、`AgentSessionEvent` 类型（sse.ts switch 分支）、`SessionManager.inMemory(cwd, options, entries)` 签名、typebox 版本对齐，并参照 GitHub（earendil-works/pi）CHANGELOG。

### 数据流
```
POST /chat → 校验 session_id/身份归属 → CAS 抢 DB 锁 →
  本地池命中 → 直接用（短期记忆零 DB 读）
  未命中 → MySQL 加载条目 → SessionManager.inMemory 重建 → 注入用户偏好 system prompt →
prompt（SSE 流式输出，keepalive 轮询 abort_requested）→
finally: getEntries() 增量 slice 持久化 → 更新会话元数据 → 释放锁 →
后台异步: 条目超阈值 → LLM 摘要 → appendCompaction + 持久化 + summaries 表
```

### System Architecture
```mermaid
graph TB
    subgraph Clients
        FE[前端 SSE]
    end
    LB[nginx upstream 负载均衡<br/>无粘性要求]
    subgraph "agent-server × N（无状态节点）"
        N1[节点 A<br/>本地会话池=缓存<br/>+ DB 锁 + 持久化]
        N2[节点 B<br/>同构]
    end
    OB[(OceanBase / MySQL<br/>agent_sessions 锁与会话元数据<br/>agent_session_entries 完整历史<br/>agent_session_summaries 会话摘要<br/>agent_user_memory 用户偏好)]
    PY[Python 后端 8002<br/>HTTP/MCP 工具]
    LLM[LLM OpenAI 兼容端点]

    FE --> LB --> N1 & N2
    N1 & N2 -- mysql2 --> OB
    N1 & N2 -- 工具调用 --> PY
    N1 & N2 -- 对话/摘要/偏好提取 --> LLM
```

## Implementation Notes
- **性能**：条目持久化为增量 INSERT（prompt 前记 `getEntryCount()`，完成后 slice 新增段），避免全量重写；本地缓存命中时 DB 开销仅一次 CAS 锁；摘要/偏好提取为后台异步任务，不阻塞 SSE 响应；mysql2 连接池 `connectionLimit=AGENT_DB_POOL_SIZE`，`timezone: '+08:00'` 与后端对齐。
- **崩溃窗口**：最后一轮 prompt 完成前节点崩溃，未持久化增量丢失（可接受，append-only 语义保证重建一致）；锁 TTL 过期后其他节点自然接管。
- **幂等建表**：启动时 `CREATE TABLE IF NOT EXISTS`（多节点并发启动安全），payload 用 MEDIUMTEXT 存 JSON 文本（规避 OceanBase 各版本 JSON 列兼容差异），utf8mb4 与后端一致。
- **新会话并发**：INSERT 冲突（ER_DUP_ENTRY）自动转恢复流程；同 ID 并发创建沿用现有 creating 去重。
- **日志**：沿用 console.* 中文日志风格；摘要/偏好提取失败仅 warn 不阻断对话；不记录消息正文与密钥。
- **降级边界**：DB 不可达时 health 返回 error（无状态架构下 chat 强依赖 DB），chat 返回 503 明确提示。
- 所有命令在 WSL 执行（`wsl` 前缀或进入 WSL，路径 /mnt/d/dev/ai-wealth-advisor-agent/agent-server）。

## Directory Structure
```
agent-server/
├── package.json                          # [MODIFY] 依赖 pi ^1.5.2，新增 mysql2；lock 重装（WSL 执行）
├── src/
│   ├── config.ts                         # [MODIFY] 新增 OB_*（复用后端变量名）、AGENT_DB_POOL_SIZE、SESSION_LOCK_TTL_MS、
│   │                                     #        SESSION_SUMMARIZE_THRESHOLD、SESSION_SUMMARIZE_KEEP、MEMORY_INJECT_MAX_CHARS、NODE_ID 配置项
│   ├── db.ts                             # [NEW] mysql2 连接池（懒初始化单例）+ ensureTables() 建表 + DAO：
│   │                                     #      sessions(upsert/CAS锁/解锁/touch/abort标记/元数据更新)、
│   │                                     #      entries(增量批量INSERT/按会话加载/计数)、summaries(insert/latest)、
│   │                                     #      userMemory(getByIdentity/upsertMerge)
│   ├── memory.ts                         # [NEW] 长期记忆服务：OpenAI 兼容 fetch 调用封装、
│   │                                     #      会话摘要生成(调appendCompaction+落库)、用户偏好提取与合并、
│   │                                     #      system prompt 个性化段落构建（注入用户偏好+身份约束）
│   ├── pi-session.ts                     # [MODIFY] createWealthAgentSession 支持传入外部 SessionManager（重建场景）；
│   │                                     #      system prompt 拼接 memory.ts 的用户画像段（升级 API 适配亦在此）
│   ├── session-pool.ts                    # [MODIFY] 核心改造：acquire 集成 DB 锁（CAS）+ 身份归属跨节点校验 +
│   │                                     #      缓存未命中时从 DB 加载条目重建 SessionManager.inMemory；
│   │                                     #      PoolEntry 增 persistedEntryCount；release 改 async（增量持久化→解锁）；
│   │                                     #      abort 路由支持远端标志；evict/sweep 时触发后台偏好提取
│   ├── routes/chat.ts                    # [MODIFY] release 调用改 await（含增量持久化）；keepalive 定时器
│   │                                     #      增加轮询 abort_requested 并 abort；错误处理增加 DB 不可达 503
│   ├── index.ts                          # [MODIFY] 启动时 ensureTables（失败则警告退出）；健康检查增 dbReachable
│   │                                     #      （SELECT 1，2s 超时，不可达→status=error）；shutdown 关闭连接池
│   ├── sse.ts / integrations.ts / tools/ # [不动]（若 pi 1.5.2 类型变更则最小适配）
└── Dockerfile                            # [不动] 依赖经 npm install 自动装入
根目录：
├── docker-compose.yml                    # [MODIFY] agent-server 服务透传 OB_* / AGENT_DB_POOL_SIZE 等环境变量；
│                                         #        移除固定 container_name/端口绑定约束，支持多实例
└── frontend/nginx/default.conf           # [MODIFY] /wealth-advisor/api/agent/ 改为 upstream 块（agent1/8003、
                                          #        agent2/8004...），SSE 配置保留，附多实例部署说明
```

## Key Code Structures
```sql
-- 启动时幂等建表（utf8mb4；锁与元数据 / 完整历史 / 摘要 / 用户偏好）
CREATE TABLE IF NOT EXISTS agent_sessions (
  session_id      VARCHAR(64) PRIMARY KEY,
  identity        VARCHAR(255) NOT NULL,
  entry_count     INT NOT NULL DEFAULT 0,
  prompt_count    INT NOT NULL DEFAULT 0,
  lock_owner      VARCHAR(64) NULL,          -- 持锁节点ID
  lock_expires_at DATETIME(3) NULL,          -- 锁过期时间（TTL 自愈）
  abort_requested TINYINT NOT NULL DEFAULT 0,
  created_at      DATETIME(3) NOT NULL,
  updated_at      DATETIME(3) NOT NULL,
  last_used_at    DATETIME(3) NOT NULL,
  KEY idx_identity_last (identity, last_used_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS agent_session_entries (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id VARCHAR(64) NOT NULL,
  seq        INT NOT NULL,                   -- 条目序号（UNIQUE 保证增量幂等）
  entry_id   VARCHAR(64) NOT NULL,
  entry_type VARCHAR(32) NOT NULL,           -- message/compaction/custom_message 等
  payload    MEDIUMTEXT NOT NULL,            -- pi SessionEntry JSON（append-only 树节点）
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY uk_session_seq (session_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS agent_session_summaries (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id  VARCHAR(64) NOT NULL,
  summary     MEDIUMTEXT NOT NULL,
  entry_count INT NOT NULL,
  model       VARCHAR(128),
  created_at  DATETIME(3) NOT NULL,
  KEY idx_session (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS agent_user_memory (
  identity         VARCHAR(255) PRIMARY KEY,  -- user:<sub> / key:<fingerprint>
  memory_text      MEDIUMTEXT NOT NULL,
  source_sessions  INT NOT NULL DEFAULT 0,
  updated_at       DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

```typescript
// db.ts 核心接口（DAO 层）
export interface SessionStore {
  ensureTables(): Promise<void>;
  upsertSession(session: { sessionId: string; identity: string }): Promise<'created' | 'existing'>;
  acquireLock(sessionId: string, nodeId: string, ttlMs: number): Promise<boolean>;   // CAS
  releaseLock(sessionId: string, nodeId: string): Promise<void>;
  requestAbort(sessionId: string): Promise<void>;                                   // 置 abort_requested
  listEntries(sessionId: string): Promise<SessionEntry[]>;                          // 重建会话
  appendEntries(sessionId: string, entries: SessionEntry[], startSeq: number): Promise<void>;
  updateSessionMeta(sessionId: string, entryCount: number, promptCount: number): Promise<void>;
}
// session-pool.ts acquire 扩展语义：锁 → 缓存命中或 DB 重建 → busy 标记；
// release 扩展语义：增量持久化 → 元数据更新 → 解锁 → 触发后台摘要/偏好检查
```

