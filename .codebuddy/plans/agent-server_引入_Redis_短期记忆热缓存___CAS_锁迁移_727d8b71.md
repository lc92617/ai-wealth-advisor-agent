---
name: agent-server 引入 Redis：短期记忆热缓存 + CAS 锁迁移
overview: 在现有无状态会话架构（MySQL 事实源 + 本地池缓存）中引入 Redis 层：会话条目双写（Redis 供跨节点快速重建与缓存校准，MySQL 全量历史兜底），CAS 会话锁与 abort 标志从 MySQL 迁移到 Redis（SET NX PX + Lua 安全释放）。Redis 强依赖（不可达时健康检查 error + chat 503），通过 REDIS_URL 连接公司现有实例（compose 不新增服务）。
todos:
  - id: redis-foundation
    content: WSL 安装 ioredis，新建 src/redis.ts（连接/锁/abort/条目缓存），config.ts 新增 REDIS_URL 与 SESSION_CACHE_TTL_MS
    status: completed
  - id: migrate-session-pool
    content: 改造 session-pool.ts：抢锁/校准/重建走 Redis（LRANGE→回源 MySQL→回填），release 双写（先 MySQL 后 Redis，失败 DEL 缓存键）
    status: completed
    dependencies:
      - redis-foundation
  - id: wire-routes-health
    content: 更新 chat.ts（abort 轮询改 Redis 源、CacheUnavailableError 503 分支）与 index.ts（启动 PING、健康检查 redisReachable、shutdown closeRedis）
    status: completed
    dependencies:
      - redis-foundation
  - id: cleanup-db-compose
    content: db.ts 删除锁函数与 abort_requested 清除逻辑，docker-compose 双实例透传 REDIS_URL/SESSION_CACHE_TTL_MS，.env 增加配置项
    status: completed
    dependencies:
      - redis-foundation
      - migrate-session-pool
      - wire-routes-health
  - id: local-verify
    content: typecheck+build，起临时 redis 容器与本地 mysql8 模拟 OB，容器化验证：健康检查 redisReachable、双实例锁 409、Redis 重建、MySQL 回源兜底、Redis 停用 503
    status: completed
    dependencies:
      - cleanup-db-compose
---

## 产品概述
在已完成的 agent-server 无状态会话架构（MySQL 事实源 + 本地池缓存 + 双实例负载均衡）中引入 Redis 层：Redis 承担**跨节点共享的短期记忆热缓存**（会话条目）与**分布式 CAS 会话锁**，MySQL 保留为全量历史事实源与长期记忆存储。

## 核心功能
- **会话条目双写**：每轮生成结束后先增量写 MySQL（事实源），成功后同步追加 Redis 缓存；跨节点重建会话时优先读 Redis（内存级速度），未命中回源 MySQL 并回填缓存
- **CAS 锁迁移 Redis**：会话互斥锁从 MySQL 行级 UPDATE 迁移为 Redis `SET NX PX` + Lua 安全释放，语义不变（互斥/409/TTL 故障自愈/防误删他人锁），消除每次 acquire 对 agent_sessions 的行锁写压力
- **缓存校准加速**：本地池命中时的条目数校验（原查 MySQL count）改查 Redis LLEN，acquire 热路径仅剩 Redis 往返
- **跨节点 abort 标志迁移**：stop 请求置 Redis 标志，持锁节点 keepalive 轮询触发中止（短 TTL 自清理）
- **Redis 强依赖**：不可达时健康检查 status=error（redisReachable=false）+ chat 返回 503，与 DB 同等待遇
- **部署**：通过 REDIS_URL 连接公司现有 Redis 实例（.env 配置），docker-compose 不新增服务，仅透传环境变量


## Tech Stack
- **新增依赖**：`ioredis ^5`（唯一新增包；支持 Lua 脚本、自动重连、pipeline）
- **Redis**：公司现有实例，`REDIS_URL` 环境变量连接（默认 `redis://127.0.0.1:6379`）
- **其余全部沿用**：Node 22 + TypeScript ESM + Express 4 + mysql2（OceanBase）+ pi-coding-agent 1.5.2；本地池/长期记忆（摘要/用户偏好，MySQL）本次不动

## Implementation Approach

### 分层存储模型
```
L1 本地会话池（进程内存，命中零网络）   → 性能缓存
L2 Redis（跨节点共享热缓存 + 锁）        → 重建加速 + 互斥
L3 MySQL/OceanBase（全量条目 + 长期记忆）→ 事实源（灾备兜底/审计）
```

### Redis 键设计（单键操作，天然兼容 Cluster）
| 键 | 类型 | 操作 |
|---|---|---|
| `wa:sess:{sid}:entries` | List | RPUSH 追加条目 JSON / LRANGE 0 -1 全量读 / LLEN 计数；每次访问滑动 EXPIRE（`SESSION_CACHE_TTL_MS`，默认 7 天） |
| `wa:sess:{sid}:lock` | String | `SET nodeId NX PX ttl` 抢锁；Lua（GET==nodeId 才 DEL）安全释放 |
| `wa:sess:{sid}:abort` | String | `SET 1 EX 120` 标志远端中止，短 TTL 自清理 |

### 锁迁移语义等价映射
| MySQL 实现 | Redis 实现 |
|---|---|
| `UPDATE ... WHERE lock_owner IS NULL OR lock_expires_at < NOW`（affectedRows 判定） | `SET lock nodeId NX PX ttlMs`（OK/null 判定） |
| `releaseLock`（`WHERE lock_owner = 本节点` 防误删） | Lua：`GET==nodeId 才 DEL`（原子防误删） |
| TTL 过期自然可抢（故障自愈） | PX TTL 过期自动消失（等价） |
| `requestAbort`/`isAbortRequested`（表字段） | `SET abort 1 EX 120` / `GET`（TTL 自清，无需精确清除） |

### 双写一致性（release 路径）
1. 先写 MySQL `appendEntries`（增量）——事实源，成功才推进 `persistedEntryCount` 游标
2. 成功后 RPUSH Redis + EXPIRE（pipeline 合并往返）
3. **Redis 写失败 → DEL 整个 entries 键**（fail-safe：宁可缓存 miss 从 MySQL 回源重建，不可留半写脏状态）+ warn 日志；不影响对话响应
4. MySQL 写失败 → 不动 Redis、不推进游标，尽力释放 Redis 锁（防锁死到 TTL）

### 重建三级路径（loadOrCreateEntry）
LRANGE(Redis) 命中 → 直接重建；空 → `listEntries`(MySQL) 回源 → 回填 Redis（RPUSH 全量 + EXPIRE）。身份归属校验 `getSessionRow` 始终走 MySQL（安全事实源，不走可被淘汰的缓存）。

### 缓存校准（acquire 本地命中）
原 `countEntries`(MySQL) 对比 `persistedEntryCount` → 改 `LLEN`(Redis)；不一致仍丢弃本地重建（Redis 与 MySQL 由双写序保证最终一致，差异即其他节点处理过新轮次）。

### 性能收益
- acquire 热路径（本地命中）：2 次 MySQL 往返（count + UPDATE 锁）→ 2 次 Redis 内存往返（亚毫秒），且消除 agent_sessions 行锁写竞争
- 跨节点重建：全量 SELECT → LRANGE，条目多时差距 10-100 倍
- 滑动 EXPIRE 保证活跃会话缓存常驻、冷会话 7 天自动淘汰

## System Architecture
```mermaid
graph TB
    FE[前端 SSE] --> LB[nginx upstream]
    LB --> N1[agent-server 节点1<br/>L1 本地池]
    LB --> N2[agent-server 节点2<br/>L1 本地池]
    RD[(Redis<br/>L2 条目热缓存<br/>SET NX PX 锁<br/>abort 标志)]
    OB[(OceanBase / MySQL L3<br/>全量条目 事实源<br/>长期记忆: 摘要+偏好)]
    N1 & N2 -- 双写: 先MySQL后Redis --> RD
    N1 & N2 -- 重建回源/身份校验 --> OB
    N1 & N2 -- CAS 抢锁 / 轮询 abort --> RD
```

## Directory Structure

```
agent-server/
├── package.json                          # [MODIFY] dependencies 新增 ioredis ^5（WSL 中 npm install）
└── src/
    ├── redis.ts                          # [NEW] Redis 层：
    │                                     #   ioredis 懒初始化单例（REDIS_URL，maxRetriesPerRequest=1，enableOfflineQueue=false）
    │                                     #   getRedis()/closeRedis()/checkRedisConnection()（PING）
    │                                     #   锁：acquireLock(sessionId, ttlMs)（SET NX PX）/ releaseLock(sessionId)（Lua 安全释放）
    │                                     #   abort：requestAbort(sessionId)（SET EX 120）/ isAbortRequested(sessionId)
    │                                     #   条目缓存：appendEntriesCache(sessionId, entries, ttlMs)（pipeline: RPUSH+EXPIRE）
    │                                     #   listEntriesCache(sessionId)（LRANGE+EXPIRE）/ countEntriesCache（LLEN）
    │                                     #   invalidateEntriesCache(sessionId)（DEL，fail-safe）/ backfillCache（回源后回填全量）
    │                                     #   CacheUnavailableError（连接失败统一抛出）
    ├── config.ts                          # [MODIFY] AgentServerConfig 新增 redisUrl/ sessionCacheTtlMs；
    │                                     #   loadConfig 读 REDIS_URL（默认 redis://127.0.0.1:6379）、
    │                                     #   SESSION_CACHE_TTL_MS（默认 7 天）
    ├── db.ts                             # [MODIFY] 删除 acquireLock/releaseLock/requestAbort/isAbortRequested（迁 redis.ts）；
    │                                     #   updateSessionMeta 去掉 abort_requested 清除子句；建表语句保留旧锁列
    │                                     #   （存量表无 DDL 变更，列废弃不删）；条目 DAO（appendEntries/listEntries/
    │                                     #   countEntries）保留作事实源与回源
    ├── session-pool.ts                    # [MODIFY] acquire 校准改 countEntriesCache(Redis)；抢锁改 redis acquireLock；
    │                                     #   loadOrCreateEntry 重建改 listEntriesCache → 空回源 listEntries(MySQL) → backfillCache；
    │                                     #   release 双写（MySQL→Redis，失败 DEL 缓存键）+ releaseLock(Redis)；
    │                                     #   CacheUnavailableError 透传
    ├── routes/chat.ts                     # [MODIFY] isAbortRequested 改从 redis.js 导入；
    │                                     #   acquire 错误分支新增 CacheUnavailableError → 503
    └── index.ts                          # [MODIFY] 启动时 ensureTables 后 PING Redis（失败退出，强依赖）；
                                          #   健康检查新增 redisReachable（status 计算：Redis 或 DB 任一不可达 → error）；
                                          #   shutdown 时 closeRedis()
根目录：
├── docker-compose.yml                    # [MODIFY] agent-server / agent-server-2 环境变量透传
│                                         #   REDIS_URL 与 SESSION_CACHE_TTL_MS
└── .env                                  # [MODIFY] 新增 REDIS_URL（指向公司现有实例，由用户填写）
```

## Key Code Structures

```typescript
// redis.ts 核心导出（与 db.ts 锁函数签名兼容，调用方迁移成本最小）
export function acquireLock(sessionId: string, ttlMs: number): Promise<boolean>;  // SET NX PX
export function releaseLock(sessionId: string): Promise<void>;                    // Lua 安全释放
export function requestAbort(sessionId: string): Promise<void>;                    // SET 1 EX 120
export function isAbortRequested(sessionId: string): Promise<boolean>;            // GET
export function appendEntriesCache(sessionId: string, entries: SessionEntry[], ttlMs: number): Promise<void>;   // RPUSH+EXPIRE
export function listEntriesCache(sessionId: string): Promise<SessionEntry[] | null>;  // null = 未命中
export function countEntriesCache(sessionId: string): Promise<number>;           // LLEN
export function invalidateEntriesCache(sessionId: string): Promise<void>;         // DEL（fail-safe）
export function checkRedisConnection(): Promise<boolean>;                         // PING
export function closeRedis(): Promise<void>;
```

```lua
-- releaseLock Lua：GET==nodeId 才 DEL（防误删他人锁，与原 MySQL
-- "WHERE lock_owner = 本节点" 语义等价）
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
```

## Implementation Notes
- **ioredis 连接配置**：`maxRetriesPerRequest: 1` + `enableOfflineQueue: false`——Redis 断连时命令快速失败抛错（映射为 CacheUnavailableError→503），而非无限排队（强依赖、故障显性原则）
- **滑动过期合并往返**：append/list 均用 pipeline 把数据操作与 EXPIRE 合并为一次往返，避免 2 倍 RTT
- **崩溃窗口不变**：MySQL 写成功 + Redis 写失败（进程恰好崩溃）→ 下次重建 LRANGE 命中半写列表的风险由"写失败 DEL 键"消除；DEL 本身失败则键残留脏数据 → 缓解：回源路径以 MySQL 条目数为准校验（LRANGE 长度 ≠ persistedEntryCount 时以 MySQL 为准）——重建后 persistedCount 来自实际加载结果，天然纠偏
- **Cluster 说明**：当前设计全部单键操作，无跨键 multi-key/Lua，天然兼容 Cluster；若公司 Redis 为 Cluster 需将 ioredis 构造改为 `new Cluster`（请提前告知）
- **保持不变**：本地池 LRU/空闲回收/creating 去重、SSE 事件契约、CORS、长期记忆（摘要/偏好）、nginx upstream、pi SDK 零改动
- **日志**：沿用中文 console.* 风格；Redis 降级/回源/回填各打一条（不含消息正文）
- **验证资源**：本地 mysql8 容器（宿主机 3307，模拟 OB）+ `docker run` 临时 redis 容器（宿主机 6379，仅测试用）；容器内经 `host.docker.internal` 访问；OB 生产连通性验证仍搁置（用户已确认）

