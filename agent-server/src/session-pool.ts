/**
 * 内存会话池：session_id → pi AgentSession
 *
 * 特性：
 * - LRU 淘汰：超过 SESSION_MAX_COUNT 时淘汰最久未用的非忙碌会话
 * - 空闲回收：定时清理超过 SESSION_IDLE_TIMEOUT_MS 的非忙碌会话
 * - 身份绑定：会话绑定创建者身份（JWT sub / API Key），防止跨用户复用上下文
 * - 并发保护：同一会话同时只允许一个进行中的 prompt（busy 标记）
 * - 认证头动态更新：JWT 刷新后，后续工具调用自动使用新 token
 */

import crypto from 'node:crypto';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { config } from './config.js';
import { createWealthAgentSession } from './pi-session.js';

/** 会话忙碌（正在生成中） */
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
  sessions: Array<{
    session_id: string;
    busy: boolean;
    prompt_count: number;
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
   * @param sessionId 客户端提供的会话 ID（可选；不存在则新建）
   * @param authHeader 当前请求认证头（更新到会话，供工具调用使用）
   * @throws InvalidSessionIdError / SessionForbiddenError / SessionBusyError
   */
  async acquire(sessionId: string | undefined, authHeader: string | undefined): Promise<PoolEntry> {
    let id: string;
    if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
      if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        throw new InvalidSessionIdError();
      }
      id = sessionId;
    } else {
      id = crypto.randomUUID();
    }

    const identity = extractIdentity(authHeader);

    let entry = this.entries.get(id);
    if (!entry) {
      // 并发创建去重（同 ID 同时到达的请求只创建一次）
      let creating = this.creating.get(id);
      if (!creating) {
        creating = this.createEntry(id, authHeader, identity).finally(() =>
          this.creating.delete(id),
        );
        this.creating.set(id, creating);
      }
      entry = await creating;
    }

    if (entry.identity !== identity) {
      throw new SessionForbiddenError();
    }
    if (entry.busy) {
      throw new SessionBusyError();
    }

    // 占用会话：更新认证头（JWT 刷新场景）与使用时间
    entry.authHeader = authHeader;
    entry.busy = true;
    entry.promptCount += 1;
    entry.lastUsedAt = Date.now();
    this.touch(id);
    this.evictIfNeeded();

    return entry;
  }

  /** 释放会话（生成完成或中断后调用） */
  release(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.busy = false;
    entry.lastUsedAt = Date.now();
    this.touch(sessionId);
  }

  /** 中断会话当前生成（用户停止） */
  async abort(sessionId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    try {
      await entry.session.abort();
    } catch (err) {
      console.error(`[session-pool] abort ${sessionId} 失败:`, err instanceof Error ? err.message : err);
    }
    return true;
  }

  /** 会话统计 */
  stats(): SessionPoolStats {
    const now = Date.now();
    const sessions = [...this.entries.values()].map((e) => ({
      session_id: e.sessionId,
      busy: e.busy,
      prompt_count: e.promptCount,
      created_at: new Date(e.createdAt).toISOString(),
      last_used_at: new Date(e.lastUsedAt).toISOString(),
    }));
    return {
      total: this.entries.size,
      busy: sessions.filter((s) => s.busy).length,
      maxCount: this.maxCount,
      idleTimeoutMs: this.idleTimeoutMs,
      sessions,
    };
  }

  /** 关闭池（停止扫描器并释放全部会话） */
  dispose(): void {
    clearInterval(this.sweeper);
    for (const entry of this.entries.values()) {
      try {
        entry.session.dispose();
      } catch {
        // 忽略释放异常
      }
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

  /** 超上限时淘汰最旧的非忙碌会话 */
  private evictIfNeeded(): void {
    while (this.entries.size > this.maxCount) {
      const victim = [...this.entries.values()].find((e) => !e.busy);
      if (!victim) break; // 全部忙碌，跳过淘汰
      this.entries.delete(victim.sessionId);
      victim.session.dispose();
      console.log(`[session-pool] LRU 淘汰会话 ${victim.sessionId}`);
    }
  }

  /** 空闲回收 */
  private sweep(): void {
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (!entry.busy && now - entry.lastUsedAt > this.idleTimeoutMs) {
        this.entries.delete(id);
        entry.session.dispose();
        console.log(`[session-pool] 回收空闲会话 ${id}`);
      }
    }
  }

  /** 创建新会话条目（认证头经 holder 动态传递给工具） */
  private async createEntry(
    id: string,
    authHeader: string | undefined,
    identity: string,
  ): Promise<PoolEntry> {
    const holder: { current: string | undefined } = { current: authHeader };
    const { session, built } = await createWealthAgentSession(() => holder.current);

    const entry: PoolEntry = {
      sessionId: id,
      session,
      identity,
      toolLabels: built.toolLabels,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      promptCount: 0,
      busy: false,
      get authHeader() {
        return holder.current;
      },
      set authHeader(v: string | undefined) {
        holder.current = v;
      },
    };
    this.entries.set(id, entry);
    return entry;
  }
}
