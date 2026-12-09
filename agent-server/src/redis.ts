/**
 * Redis 层：跨节点共享的短期记忆热缓存 + 分布式会话锁 + abort 标志
 *
 * 三层存储模型的 L2：
 *   L1 本地会话池（进程内存）      → 性能缓存
 *   L2 Redis（本文件）             → 跨节点条目热缓存 + CAS 锁 + 跨节点中止标志
 *   L3 MySQL/OceanBase（db.ts）    → 全量事实源 + 长期记忆（摘要/偏好）
 *
 * 键设计（全部单键操作，天然兼容 Cluster）：
 *   wa:sess:{sid}:entries   List   条目 JSON（RPUSH 追加 / LRANGE 全量 / LLEN 计数），滑动 EXPIRE
 *   wa:sess:{sid}:lock      String SET nodeId NX PX ttl 抢锁；Lua（GET==nodeId 才 DEL）安全释放
 *   wa:sess:{sid}:abort     String SET 1 EX 120 远端中止标志（短 TTL 自清理）
 *
 * 强依赖约定：任何命令失败统一抛 CacheUnavailableError → chat 503 / 健康检查 error。
 */

import { Redis } from 'ioredis';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { config } from './config.js';

/** Redis 不可达（热缓存与分布式锁强依赖） */
export class CacheUnavailableError extends Error {
  constructor(detail: string) {
    super(`Redis 不可达：${detail}（会话热缓存与分布式锁强依赖，请检查 REDIS_URL 配置）`);
    this.name = 'CacheUnavailableError';
  }
}

let redis: Redis | null = null;
/** 首次连接就绪 Promise：resolve 实例（就绪）/ resolve null（超时或终止，需重置） */
let firstConnect: Promise<Redis | null> | null = null;

/** 重置单例（首连失败或主动关闭时调用，下次命令重建连接） */
function resetRedis(): void {
  const r = redis;
  redis = null;
  firstConnect = null;
  r?.disconnect();
}

/** 获取客户端（懒初始化单例；断连快速失败，不无限排队） */
function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.redisUrl, {
      // Redis 故障时命令快速失败（映射 CacheUnavailableError → 503），不排队挂起请求
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 5000,
    });
    // 抑制未处理 error 事件（具体错误在命令层抛出并由调用方处理）
    redis.on('error', (err: Error) => {
      console.error('[redis] 连接异常:', err.message);
    });
    // 首连等待：就绪 resolve 实例；超时/终止 resolve null（实例交由 resetRedis 清理）。
    // 断连重连不经过此 Promise——已就绪后断连时命令按 offlineQueue 语义快速失败（故障显性），
    // 实例由 ioredis 自动重连，恢复后命令自然成功。
    const r = redis;
    firstConnect = new Promise<Redis | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 6000);
      r.once('ready', () => {
        clearTimeout(timer);
        resolve(r);
      });
      r.once('end', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  }
  return redis;
}

/** 统一包装：等待首连就绪后执行；任何 Redis 命令失败 → CacheUnavailableError */
async function withRedis<T>(op: (r: Redis) => Promise<T>): Promise<T> {
  try {
    const r = getRedis();
    const ready = await firstConnect;
    if (!ready) {
      // 首连失败：重置单例，下次调用重建连接
      resetRedis();
      throw new Error(`首次连接失败/超时（${config.redisUrl}）`);
    }
    return await op(r);
  } catch (err) {
    if (err instanceof CacheUnavailableError) throw err;
    throw new CacheUnavailableError(err instanceof Error ? err.message : String(err));
  }
}

/** pipeline.exec() 逐项检查命令级错误 */
function checkPipeline(results: [Error | null, unknown][] | null): void {
  if (!results) return;
  for (const [err] of results) {
    if (err) throw err;
  }
}

// ========== 连接管理 ==========

/** 探活（启动检查与健康检查） */
export async function checkRedisConnection(): Promise<boolean> {
  try {
    const r = getRedis();
    const ready = await firstConnect;
    if (!ready) {
      // 首连失败：重置单例，下次调用重建连接
      resetRedis();
      return false;
    }
    return (await r.ping()) === 'PONG';
  } catch {
    return false;
  }
}

/** 关闭连接（优雅退出） */
export async function closeRedis(): Promise<void> {
  const r = redis;
  redis = null;
  firstConnect = null;
  if (!r) return;
  try {
    await r.quit();
  } catch {
    r.disconnect();
  }
}

// ========== 分布式 CAS 锁 ==========

const lockKey = (sid: string) => `wa:sess:${sid}:lock`;

/**
 * 跨节点 CAS 抢锁：SET nodeId NX PX ttl。
 * OK = 抢到；null = 其他节点持有且未过期（409）；
 * TTL 过期锁自动消失（节点崩溃故障自愈，等价原 MySQL lock_expires_at 语义）。
 */
export function acquireLock(sessionId: string, ttlMs: number): Promise<boolean> {
  return withRedis(async (r) => {
    const result = await r.set(lockKey(sessionId), config.nodeId, 'PX', ttlMs, 'NX');
    return result === 'OK';
  });
}

/** 安全释放锁：仅当锁仍由本节点持有（GET==nodeId 才 DEL，原子防误删他人锁） */
const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end`;

export function releaseLock(sessionId: string): Promise<void> {
  return withRedis(async (r) => {
    await r.eval(RELEASE_LOCK_LUA, 1, lockKey(sessionId), config.nodeId);
  });
}

// ========== 跨节点中止标志 ==========

const abortKey = (sid: string) => `wa:sess:${sid}:abort`;

/** 标记跨节点中止（持锁节点 keepalive 轮询到后 abort；短 TTL 自清理） */
export function requestAbort(sessionId: string): Promise<void> {
  return withRedis(async (r) => {
    await r.set(abortKey(sessionId), '1', 'EX', 120);
  });
}

/** 读取中止标志（持锁节点轮询） */
export function isAbortRequested(sessionId: string): Promise<boolean> {
  return withRedis(async (r) => {
    return (await r.get(abortKey(sessionId))) !== null;
  });
}

// ========== 会话条目热缓存 ==========

const entriesKey = (sid: string) => `wa:sess:${sid}:entries`;

/**
 * 追加条目到缓存（pipeline：RPUSH + 滑动 EXPIRE，单次往返）。
 * 调用方保证仅 MySQL（事实源）写成功的条目才追加进缓存。
 */
export function appendEntriesCache(sessionId: string, entries: SessionEntry[]): Promise<void> {
  if (entries.length === 0) return Promise.resolve();
  return withRedis(async (r) => {
    const pipeline = r.multi();
    pipeline.rpush(entriesKey(sessionId), ...entries.map((e) => JSON.stringify(e)));
    pipeline.pexpire(entriesKey(sessionId), config.sessionCacheTtlMs);
    checkPipeline(await pipeline.exec());
  });
}

/**
 * 全量读缓存（pipeline：LRANGE + 滑动 EXPIRE）。
 * 返回 null = 未命中（键不存在或空列表），调用方回源 MySQL。
 */
export function listEntriesCache(sessionId: string): Promise<SessionEntry[] | null> {
  return withRedis(async (r) => {
    const pipeline = r.multi();
    pipeline.lrange(entriesKey(sessionId), 0, -1);
    pipeline.pexpire(entriesKey(sessionId), config.sessionCacheTtlMs);
    const results = await pipeline.exec();
    checkPipeline(results);
    const rows = (results?.[0]?.[1] as string[] | undefined) ?? [];
    if (rows.length === 0) return null;
    return rows.map((s) => JSON.parse(s) as SessionEntry);
  });
}

/** 缓存条目数（本地池缓存校准；LLEN 键不存在返回 0） */
export function countEntriesCache(sessionId: string): Promise<number> {
  return withRedis((r) => r.llen(entriesKey(sessionId)));
}

/** 失效整个条目缓存（Redis 写失败后的 fail-safe：宁可 miss 回源重建，不留半写脏状态） */
export function invalidateEntriesCache(sessionId: string): Promise<void> {
  return withRedis(async (r) => {
    await r.del(entriesKey(sessionId));
  });
}

/** 回源 MySQL 后全量回填缓存（重建路径） */
export function backfillEntriesCache(sessionId: string, entries: SessionEntry[]): Promise<void> {
  return appendEntriesCache(sessionId, entries);
}
