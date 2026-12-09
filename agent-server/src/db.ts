/**
 * MySQL（OceanBase，MySQL 兼容协议）持久层
 *
 * 无状态节点架构的会话事实源（Source of Truth；跨节点锁与 abort 标志已迁移 Redis，见 redis.ts）：
 * - agent_sessions           会话元数据（lock_owner/lock_expires_at/abort_requested 列已废弃，建表保留兼容存量表）
 * - agent_session_entries    pi 会话条目（append-only 树结构，JSON payload，增量追加）
 * - agent_session_summaries  会话摘要（上下文压缩长期记忆）
 * - agent_user_memory        用户偏好画像（跨会话个性化注入）
 *
 * 连接复用后端 OB_* 环境变量约定（OB_HOST/OB_PORT/OB_USER/OB_PASSWORD/OB_DATABASE），
 * 时区 +08:00 与 Python 后端对齐；建表幂等（多节点并发启动安全）。
 */

import mysql from 'mysql2/promise';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { config } from './config.js';

/** 连接池（懒初始化单例） */
let pool: mysql.Pool | null = null;

/** 获取连接池（未配置数据库时抛错，由调用方决定降级行为） */
export function getPool(): mysql.Pool {
  if (!config.obUser || !config.obPassword) {
    throw new Error('未配置 OceanBase 连接信息（OB_USER / OB_PASSWORD）');
  }
  if (!pool) {
    pool = mysql.createPool({
      host: config.obHost,
      port: config.obPort,
      user: config.obUser,
      password: config.obPassword,
      database: config.obDatabase,
      connectionLimit: config.dbPoolSize,
      charset: 'utf8mb4',
      timezone: '+08:00',
      connectTimeout: 10_000,
      // 保持连接新鲜，避免长空闲后被 OBProxy 断开
      enableKeepAlive: true,
      maxIdle: Math.max(2, Math.floor(config.dbPoolSize / 2)),
      idleTimeout: 60_000,
    });
    pool.on('connection', (conn) => {
      conn.query("SET time_zone = '+08:00'").catch(() => {});
    });
  }
  return pool;
}

/** 关闭连接池（进程退出时调用） */
export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end().catch(() => {});
  }
}

/** 探测数据库连通性（健康检查，2 秒超时） */
export async function checkDbConnection(): Promise<boolean> {
  try {
    const conn = await Promise.race([
      getPool().getConnection(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('db connect timeout')), 2_000),
      ),
    ]);
    try {
      await conn.query('SELECT 1');
      return true;
    } finally {
      conn.release();
    }
  } catch {
    return false;
  }
}

// ========== 建表 DDL（幂等，风格与 Python 后端 db.py 一致） ==========

const SCHEMA_STATEMENTS = [
  `
  CREATE TABLE IF NOT EXISTS agent_sessions (
    session_id      VARCHAR(64) NOT NULL,
    identity        VARCHAR(255) NOT NULL,
    entry_count     INT NOT NULL DEFAULT 0,
    prompt_count    INT NOT NULL DEFAULT 0,
    lock_owner      VARCHAR(64) NULL,
    lock_expires_at DATETIME(3) NULL,
    abort_requested TINYINT NOT NULL DEFAULT 0,
    created_at      DATETIME(3) NOT NULL,
    updated_at      DATETIME(3) NOT NULL,
    last_used_at    DATETIME(3) NOT NULL,
    PRIMARY KEY (session_id),
    KEY idx_sessions_identity (identity, last_used_at)
  ) DEFAULT CHARSET=utf8mb4
  `,
  `
  CREATE TABLE IF NOT EXISTS agent_session_entries (
    id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    session_id VARCHAR(64) NOT NULL,
    seq        INT NOT NULL,
    entry_id   VARCHAR(64) NOT NULL,
    entry_type VARCHAR(32) NOT NULL,
    payload    MEDIUMTEXT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uk_entries_session_seq (session_id, seq),
    KEY idx_entries_session (session_id)
  ) DEFAULT CHARSET=utf8mb4
  `,
  `
  CREATE TABLE IF NOT EXISTS agent_session_summaries (
    id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    session_id  VARCHAR(64) NOT NULL,
    summary     MEDIUMTEXT NOT NULL,
    entry_count INT NOT NULL DEFAULT 0,
    model       VARCHAR(128) NULL,
    created_at  DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_summaries_session (session_id)
  ) DEFAULT CHARSET=utf8mb4
  `,
  `
  CREATE TABLE IF NOT EXISTS agent_user_memory (
    identity        VARCHAR(255) NOT NULL,
    memory_text     MEDIUMTEXT NOT NULL,
    source_sessions INT NOT NULL DEFAULT 0,
    updated_at      DATETIME(3) NOT NULL,
    PRIMARY KEY (identity)
  ) DEFAULT CHARSET=utf8mb4
  `,
];

/** 初始化表结构（幂等，多节点并发启动安全） */
export async function ensureTables(): Promise<void> {
  const conn = await getPool().getConnection();
  try {
    for (const ddl of SCHEMA_STATEMENTS) {
      await conn.query(ddl);
    }
  } finally {
    conn.release();
  }
}

// ========== agent_sessions：会话元数据 + 跨节点锁 ==========

export interface SessionRow {
  session_id: string;
  identity: string;
  entry_count: number;
  prompt_count: number;
}

/** 会话不存在 */
export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`会话 ${sessionId} 不存在`);
    this.name = 'SessionNotFoundError';
  }
}

/**
 * 注册会话（不存在则插入；存在则返回已有行）。
 * 注意：不在此处校验身份，由 acquireLockAndValidate 统一处理。
 */
export async function upsertSession(sessionId: string, identity: string): Promise<void> {
  await getPool().execute(
    `INSERT INTO agent_sessions (session_id, identity, entry_count, prompt_count, abort_requested, created_at, updated_at, last_used_at)
     VALUES (?, ?, 0, 0, 0, NOW(3), NOW(3), NOW(3))
     ON DUPLICATE KEY UPDATE session_id = session_id`,
    [sessionId, identity],
  );
}

/** 读取会话元数据（不存在返回 null） */
export async function getSessionRow(sessionId: string): Promise<SessionRow | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT session_id, identity, entry_count, prompt_count
     FROM agent_sessions WHERE session_id = ?`,
    [sessionId],
  );
  return (rows[0] as SessionRow | undefined) ?? null;
}

/** 更新会话元数据（每轮 prompt 结束后调用；abort 标志在 Redis 侧自清理） */
export async function updateSessionMeta(
  sessionId: string,
  entryCount: number,
  promptCount: number,
): Promise<void> {
  await getPool().execute(
    `UPDATE agent_sessions
     SET entry_count = ?, prompt_count = ?, updated_at = NOW(3), last_used_at = NOW(3)
     WHERE session_id = ?`,
    [entryCount, promptCount, sessionId],
  );
}

// ========== agent_session_entries：pi 会话条目（增量追加） ==========

/**
 * 增量批量追加条目。seq 从 startSeq 开始连续分配；
 * uk_session_seq 冲突时静默忽略（幂等，多节点异常场景兜底）。
 */
export async function appendEntries(
  sessionId: string,
  entries: SessionEntry[],
  startSeq: number,
): Promise<void> {
  if (entries.length === 0) return;
  const values: unknown[][] = entries.map((entry, i) => [
    sessionId,
    startSeq + i,
    entry.id,
    entry.type,
    JSON.stringify(entry),
  ]);
  await getPool().query(
    `INSERT IGNORE INTO agent_session_entries (session_id, seq, entry_id, entry_type, payload, created_at)
     VALUES ?`,
    [values],
  );
}

/** 按序加载会话全部条目（重建 AgentSession 用） */
export async function listEntries(sessionId: string): Promise<SessionEntry[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT payload FROM agent_session_entries WHERE session_id = ? ORDER BY seq ASC`,
    [sessionId],
  );
  const entries: SessionEntry[] = [];
  for (const row of rows) {
    try {
      entries.push(JSON.parse(row.payload as string) as SessionEntry);
    } catch {
      // 单条损坏跳过，不影响其余条目重建
      console.warn(`[db] 会话 ${sessionId} 存在损坏条目，已跳过`);
    }
  }
  return entries;
}

/** 会话条目数（恢复时校准 persistedEntryCount） */
export async function countEntries(sessionId: string): Promise<number> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) AS cnt FROM agent_session_entries WHERE session_id = ?`,
    [sessionId],
  );
  return Number((rows[0] as { cnt: number }).cnt) || 0;
}

// ========== agent_session_summaries：会话摘要 ==========

/** 追加一条会话摘要记录 */
export async function insertSummary(
  sessionId: string,
  summary: string,
  entryCount: number,
  model: string,
): Promise<void> {
  await getPool().execute(
    `INSERT INTO agent_session_summaries (session_id, summary, entry_count, model, created_at)
     VALUES (?, ?, ?, ?, NOW(3))`,
    [sessionId, summary, entryCount, model],
  );
}

// ========== agent_user_memory：用户偏好记忆 ==========

/** 读取用户偏好画像（不存在返回 null） */
export async function getUserMemory(identity: string): Promise<string | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT memory_text FROM agent_user_memory WHERE identity = ?`,
    [identity],
  );
  const text = (rows[0] as { memory_text: string } | undefined)?.memory_text;
  return text && text.trim() ? text : null;
}

/** 覆盖式写入用户偏好画像（合并逻辑在 memory.ts 由 LLM 完成后整体写入） */
export async function upsertUserMemory(identity: string, memoryText: string): Promise<void> {
  await getPool().execute(
    `INSERT INTO agent_user_memory (identity, memory_text, source_sessions, updated_at)
     VALUES (?, ?, 1, NOW(3))
     ON DUPLICATE KEY UPDATE
       memory_text = VALUES(memory_text),
       source_sessions = source_sessions + 1,
       updated_at = NOW(3)`,
    [identity, memoryText],
  );
}
