/**
 * 会话池：session_id → pi AgentSession
 *
 * 无状态节点架构（三层存储：本地池 L1 → Redis 热缓存 L2 → MySQL 事实源 L3）：
 * - 跨节点 CAS 锁（Redis SET NX PX + Lua 安全释放）：
 *   锁 TTL 覆盖最长生成时间，节点崩溃后锁自然过期被其他节点抢回（故障自愈）
 * - 缓存未命中重建：优先 Redis 热缓存（LRANGE），未命中回源 MySQL 加载全部条目，
 *   经 SessionManager.inMemory 重建并回填缓存
 *   （空闲回收 / LRU 淘汰 / 进程重启 / 其他节点创建的会话均可恢复）
 * - 缓存校准：本地命中时校验 Redis 条目数（LLEN），落后于其他节点时丢弃重建
 * - 增量双写：release 时先写 MySQL（事实源，INSERT IGNORE 幂等）再追加 Redis 缓存；
 *   Redis 写失败即失效缓存键（宁可 miss 回源，不留半写脏状态）
 * - 后台长期记忆：条目超阈值触发 LLM 摘要（compaction），淘汰时提取用户偏好
 * - LRU 淘汰 / 空闲回收 / 身份绑定 / 认证头动态更新（原有能力保留）
 */

import crypto from 'node:crypto';
import type { AgentSession, FileEntry } from '@earendil-works/pi-coding-agent';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { config } from './config.js';
import { createWealthAgentSession } from './pi-session.js';
import {
  appendEntries,
  getSessionRow,
  listEntries,
  updateSessionMeta,
  upsertSession,
} from './db.js';
import {
  acquireLock,
  appendEntriesCache,
  backfillEntriesCache,
  countEntriesCache,
  invalidateEntriesCache,
  listEntriesCache,
  releaseLock,
  requestAbort,
  CacheUnavailableError,
} from './redis.js';
import {
  buildUserMemorySection,
  extractUserPreferences,
  isMemoryEligibleIdentity,
  summarizeSessionIfNeeded,
} from './memory.js';

/** 会话忙碌（正在生成中：本节点或跨节点锁被占） */
export class SessionBusyError extends Error {
  constructor() {
    super('该会话正在生成中，请等待完成或先停止');
    this.name = 'SessionBusyError';
  }
}

/** 会话属于其他用户 */
export class SessionForbiddenError extends Error {
  constructor() {
    super('会话属于其他用户，无权访问');
    this.name = 'SessionForbiddenError';
  }
}

/** session_id 格式非法 */
export class InvalidSessionIdError extends Error {
  constructor() {
    super('session_id 格式非法（仅允许字母/数字/连字符/下划线，长度 1-64）');
    this.name = 'InvalidSessionIdError';
  }
}

/** 数据库不可达（无状态架构下 chat 强依赖 DB） */
export class DatabaseUnavailableError extends Error {
  constructor(detail: string) {
    super(`数据库不可达：${detail}（无状态部署要求会话持久化，请检查 OB_* 配置）`);
    this.name = 'DatabaseUnavailableError';
  }
}

/** 池中会话条目 */
export interface PoolEntry {
  sessionId: string;
  session: AgentSession;
  /** 绑定的用户身份（JWT sub / API Key 指纹） */
  identity: string;
  /** 当前认证头（每次请求更新，工具执行时动态读取） */
  authHeader: string | undefined;
  /** 该会话的工具名 → 中文标签映射（SSE 事件契约，前端工具卡片展示） */
  toolLabels: Record<string, string>;
  createdAt: number;
  lastUsedAt: number;
  promptCount: number;
  busy: boolean;
  /** 已持久化到 MySQL 的条目数（增量追加的起点） */
  persistedEntryCount: number;
}

/** session_id 合法字符集 */
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * 从认证头提取用户身份标识（不校验签名，仅用于会话归属绑定；
 * 实际数据访问安全由 Python 后端校验 JWT/API Key 保证）
 */
export function extractIdentity(authHeader: string | undefined): string {
  if (!authHeader) return 'anonymous';
  if (authHeader.startsWith('X-API-Key')) {
    return `key:${authHeader.slice('X-API-Key'.length).trim()}`;
  }
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    try {
      // 解析 JWT payload（不验证签名），提取 sub / username / user_id
      const payloadB64 = token.split('.')[1];
      if (!payloadB64) return 'jwt:unparsed';
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
      const sub = payload.sub ?? payload.username ?? payload.user_id ?? payload.id;
      return sub ? `user:${String(sub)}` : 'jwt:nosub';
    } catch {
      return 'jwt:unparsed';
    }
  }
  return 'unknown';
}

/** 会话池统计信息 */
export interface SessionPoolStats {
  total: number;
  busy: number;
  maxCount: number;
  idleTimeoutMs: number;
  /** 本节点唯一标识（跨节点锁归属） */
  nodeId: string;
  sessions: Array<{
    session_id: string;
    busy: boolean;
    prompt_count: number;
    persisted_entry_count: number;
    created_at: string;
    last_used_at: string;
  }>;
}

export class SessionPool {
  private entries = new Map<string, PoolEntry>();
  /** 创建中的会话（防止同 ID 并发创建） */
  private creating = new Map<string, Promise<PoolEntry>>();
  private sweeper: NodeJS.Timeout;

  constructor(
    private readonly maxCount: number = config.sessionMaxCount,
    private readonly idleTimeoutMs: number = config.sessionIdleTimeoutMs,
  ) {
    // 每分钟扫描一次空闲会话
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  /**
   * 获取或创建会话，并标记为忙碌（调用方完成后必须 release）
   *
   * 流程：本地缓存命中（校准 DB 条目数）或从 MySQL 重建 →
   * 身份归属校验 → 跨节点 CAS 抢锁 → 占用
   *
   * @param sessionId 客户端提供的会话 ID（可选；不存在则新建）
   * @param authHeader 当前请求认证头（更新到会话，供工具调用使用）
   * @throws InvalidSessionIdError / SessionForbiddenError / SessionBusyError / DatabaseUnavailableError
   */
  async acquire(sessionId: string | undefined, authHeader: string | undefined, verifiedIdentity?: string): Promise<PoolEntry> {
    let id: string;
    if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
      if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        throw new InvalidSessionIdError();
      }
      id = sessionId;
    } else {
      id = crypto.randomUUID();
    }

    const identity = verifiedIdentity ?? extractIdentity(authHeader);

    let entry = this.entries.get(id);

    if (entry) {
      if (entry.identity !== identity) {
        throw new SessionForbiddenError();
      }
      if (entry.busy) {
        throw new SessionBusyError();
      }
      // 缓存校准：其他节点可能已处理新轮次（本地条目数落后于共享缓存）→ 丢弃重建
      let cachedCount: number;
      try {
        cachedCount = await countEntriesCache(id);
      } catch (err) {
        if (err instanceof CacheUnavailableError) throw err;
        throw new DatabaseUnavailableError(err instanceof Error ? err.message : String(err));
      }
      if (cachedCount !== entry.persistedEntryCount) {
        this.removeEntry(id, entry);
        entry = undefined;
      }
    }

    if (!entry) {
      // 并发创建去重（同 ID 同时到达的请求只创建一次，输者走 busy 检查）
      let creating = this.creating.get(id);
      if (!creating) {
        creating = this.loadOrCreateEntry(id, identity, authHeader).finally(() =>
          this.creating.delete(id),
        );
        this.creating.set(id, creating);
      }
      entry = await creating;
      // 并发到达的第二个请求：identity/busy 校验（loadOrCreateEntry 返回时已置 busy）
      if (entry.identity !== identity) {
        throw new SessionForbiddenError();
      }
      if (entry.busy) {
        throw new SessionBusyError();
      }
    } else {
      // 本地缓存命中且与共享缓存一致：跨节点抢锁（失败=其他节点生成中）
      let locked: boolean;
      try {
        locked = await acquireLock(id, config.sessionLockTtlMs);
      } catch (err) {
        if (err instanceof CacheUnavailableError) throw err;
        throw new DatabaseUnavailableError(err instanceof Error ? err.message : String(err));
      }
      if (!locked) {
        throw new SessionBusyError();
      }
    }

    // 占用会话：更新认证头（JWT 刷新场景）与使用时间
    // （loadOrCreateEntry 路径已在返回前置 busy，此处幂等设置）
    entry.authHeader = authHeader;
    entry.busy = true;
    entry.promptCount += 1;
    entry.lastUsedAt = Date.now();
    this.touch(id);
    this.evictIfNeeded();

    return entry;
  }

  /**
   * 释放会话（生成完成或中断后调用）：
   * 增量持久化本轮新增条目（先 MySQL 事实源后 Redis 缓存）→ 更新会话元数据
   * → 释放跨节点锁 → 触发后台摘要检查
   */
  async release(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    try {
      // 增量持久化：仅追加本轮新增条目（seq 从已持久化数开始，INSERT IGNORE 幂等）
      const all = entry.session.sessionManager.getEntries();
      const fresh = all.slice(entry.persistedEntryCount);
      if (fresh.length > 0) {
        await appendEntries(sessionId, fresh, entry.persistedEntryCount);
        entry.persistedEntryCount = all.length;
      }
      // 元数据更新（MySQL 事实源）
      await updateSessionMeta(sessionId, entry.persistedEntryCount, entry.promptCount);
      // 双写第二步：MySQL 成功后追加 Redis 热缓存（供其他节点快速重建）
      if (fresh.length > 0) {
        await appendEntriesCache(sessionId, fresh).catch((err) => {
          // fail-safe：宁可缓存 miss 回源 MySQL，不留半写脏状态
          console.warn(
            `[session-pool] 会话 ${sessionId} Redis 缓存写入失败（已失效，重建将回源 MySQL）:`,
            err instanceof Error ? err.message : err,
          );
          return invalidateEntriesCache(sessionId).catch(() => {});
        });
      }
      // 释放跨节点锁
      await releaseLock(sessionId);
      // 后台摘要（不阻塞响应；条目数超阈值时触发，内部带锁互斥）
      if (entry.persistedEntryCount >= config.sessionSummarizeThreshold) {
        void summarizeSessionIfNeeded(sessionId);
      }
    } catch (err) {
      console.error(
        `[session-pool] 会话 ${sessionId} 持久化失败:`,
        err instanceof Error ? err.message : err,
      );
      // 持久化失败也必须尽力释放锁，否则会话被锁死至 TTL 过期
      await releaseLock(sessionId).catch(() => {});
    } finally {
      entry.busy = false;
      entry.lastUsedAt = Date.now();
      this.touch(sessionId);
    }
  }

  /**
   * 中断会话当前生成（用户停止）：
   * 本节点持有 → 直接 abort；其他节点持有 → 置 abort_requested 标志（持锁节点轮询生效）
   */
  async abort(sessionId: string, verifiedIdentity?: string): Promise<boolean> {
    if (!SESSION_ID_RE.test(sessionId)) return false;
    const entry = this.entries.get(sessionId);
    if (verifiedIdentity && (entry?.identity ?? (await getSessionRow(sessionId))?.identity) !== verifiedIdentity) {
      return false;
    }
    if (entry) {
      try {
        await entry.session.abort();
      } catch (err) {
        console.error(
          `[session-pool] abort ${sessionId} 失败:`,
          err instanceof Error ? err.message : err,
        );
      }
      return true;
    }
    // 本节点无热会话：标记远端中止（持锁节点 keepalive 轮询该标志并 abort）
    try {
      await requestAbort(sessionId);
      return true;
    } catch (err) {
      console.error(
        `[session-pool] 标记远端中止失败 ${sessionId}:`,
        err instanceof Error ? err.message : err,
      );
      return false;
    }
  }

  /** 会话统计 */
  stats(): SessionPoolStats {
    const sessions = [...this.entries.values()].map((e) => ({
      session_id: e.sessionId,
      busy: e.busy,
      prompt_count: e.promptCount,
      persisted_entry_count: e.persistedEntryCount,
      created_at: new Date(e.createdAt).toISOString(),
      last_used_at: new Date(e.lastUsedAt).toISOString(),
    }));
    return {
      total: this.entries.size,
      busy: sessions.filter((s) => s.busy).length,
      maxCount: this.maxCount,
      idleTimeoutMs: this.idleTimeoutMs,
      nodeId: config.nodeId,
      sessions,
    };
  }

  /** 关闭池（停止扫描器并释放全部会话） */
  dispose(): void {
    clearInterval(this.sweeper);
    for (const [id, entry] of this.entries) {
      this.removeEntry(id, entry);
    }
    this.entries.clear();
  }

  /** LRU 触碰：移到 Map 末尾（最新） */
  private touch(id: string): void {
    const entry = this.entries.get(id);
    if (entry) {
      this.entries.delete(id);
      this.entries.set(id, entry);
    }
  }

  /** 从池中移除会话并触发后台用户偏好提取 */
  private removeEntry(id: string, entry: PoolEntry): void {
    this.entries.delete(id);
    try {
      entry.session.dispose();
    } catch {
      // 忽略释放异常
    }
    // 后台提取用户偏好（不阻塞；anonymous/未启用身份在内部豁免）
    if (entry.promptCount > 0 && isMemoryEligibleIdentity(entry.identity)) {
      void extractUserPreferences(entry.identity, id);
    }
  }

  /** 超上限时淘汰最旧的非忙碌会话 */
  private evictIfNeeded(): void {
    while (this.entries.size > this.maxCount) {
      const victim = [...this.entries.values()].find((e) => !e.busy);
      if (!victim) break; // 全部忙碌，跳过淘汰
      console.log(`[session-pool] LRU 淘汰会话 ${victim.sessionId}`);
      this.removeEntry(victim.sessionId, victim);
    }
  }

  /** 空闲回收 */
  private sweep(): void {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (!entry.busy && now - entry.lastUsedAt > this.idleTimeoutMs) {
        console.log(`[session-pool] 回收空闲会话 ${id}`);
        this.removeEntry(id, entry);
      }
    }
  }

  /**
   * 注册会话并从 MySQL 重建（缓存未命中时调用）：
   * upsert 会话 → 校验身份归属 → 跨节点抢锁 → 加载条目重建 → 注入用户偏好
   * 返回前置 busy（防并发创建窗口）。
   */
  private async loadOrCreateEntry(
    id: string,
    identity: string,
    authHeader: string | undefined,
  ): Promise<PoolEntry> {
    let lockAcquired = false;
    try {
      // 1. 注册会话（已存在则幂等返回）
      await upsertSession(id, identity);
      // 2. 校验身份归属（防止跨用户复用会话上下文）
      const row = await getSessionRow(id);
      if (!row) {
        throw new Error(`会话 ${id} 注册失败`);
      }
      if (row.identity !== identity) {
        throw new SessionForbiddenError();
      }
      // 3. 跨节点 CAS 抢锁（Redis SET NX PX；其他节点生成中 → 409）
      if (!(await acquireLock(id, config.sessionLockTtlMs))) {
        throw new SessionBusyError();
      }
      lockAcquired = true;

      // 4. 加载条目重建会话：优先 Redis 热缓存，未命中回源 MySQL 并回填缓存
      let entries = await listEntriesCache(id);
      if (entries === null) {
        entries = await listEntries(id);
        if (entries.length > 0) {
          // 回填缓存（失败仅告警：下次重建仍可回源 MySQL）
          await backfillEntriesCache(id, entries).catch((err) => {
            console.warn(
              `[session-pool] 会话 ${id} 缓存回填失败（下次重建将回源 MySQL）:`,
              err instanceof Error ? err.message : err,
            );
          });
        }
      }
      const sessionManager =
        entries.length > 0
          ? SessionManager.inMemory(
              process.cwd(),
              undefined,
              entries as FileEntry[],
            )
          : undefined;
      const persistedCount = entries.length;

      // 5. 注入用户偏好长期记忆（anonymous 身份返回空）
      const userMemorySection = await buildUserMemorySection(identity);

      // 6. 创建 AgentSession（重建场景复用含历史条目的 manager）
      const holder: { current: string | undefined } = { current: authHeader };
      const { session, built } = await createWealthAgentSession(() => holder.current, {
        sessionManager,
        userMemorySection,
      });

      const entry: PoolEntry = {
        sessionId: id,
        session,
        identity,
        toolLabels: built.toolLabels,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        promptCount: 0,
        busy: true, // 返回前占用（防并发创建窗口）
        persistedEntryCount: persistedCount,
        get authHeader() {
          return holder.current;
        },
        set authHeader(v: string | undefined) {
          holder.current = v;
        },
      };
      this.entries.set(id, entry);
      if (persistedCount > 0) {
        console.log(`[session-pool] 会话 ${id} 从数据库恢复（${persistedCount} 条历史）`);
      }
      return entry;
    } catch (err) {
      // 失败清理：已抢到的锁必须释放
      if (lockAcquired) {
        await releaseLock(id).catch(() => {});
      }
      throw err;
    }
  }
}
