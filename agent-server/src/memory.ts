/**
 * 长期记忆服务：LLM 辅助的会话摘要与用户偏好提取
 *
 * - 会话摘要：条目数超阈值时后台生成摘要，经 appendCompaction 写入会话条目
 *   （pi compaction 语义：重建上下文 = 摘要 + 保留段），并落 summaries 表
 * - 用户偏好：从对话历史提取用户画像/偏好，与已有记忆合并 upsert（按 identity 主键），
 *   新会话/重建会话时注入 system prompt 实现个性化（anonymous 身份豁免）
 *
 * LLM 调用：原生 fetch 调 OpenAI 兼容 /chat/completions（复用 LLM_* 配置，零新依赖）。
 * 所有操作均为后台异步任务语义：失败仅 warn，不阻断对话主流程。
 */

import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { config } from './config.js';
import {
  appendEntries,
  countEntries,
  getUserMemory,
  insertSummary,
  listEntries,
  upsertUserMemory,
} from './db.js';
import {
  acquireLock,
  appendEntriesCache,
  invalidateEntriesCache,
  releaseLock,
} from './redis.js';

// ========== LLM 调用封装（OpenAI 兼容） ==========

/** 调用 OpenAI 兼容 /chat/completions，返回文本 */
async function callLlm(system: string, user: string, maxTokens = 1024): Promise<string> {
  if (!config.llmApiKey) {
    throw new Error('LLM_API_KEY 未配置，无法执行长期记忆任务');
  }
  const res = await fetch(`${config.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.llmApiKey}`,
    },
    body: JSON.stringify({
      model: config.llmModelName,
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LLM 调用失败 ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (data.choices?.[0]?.message?.content ?? '').trim();
}

// ========== 会话条目 → 文本 ==========
// 单条消息注入 LLM 的最大字符数（控制摘要输入长度）
const PER_MESSAGE_MAX_CHARS = 1_500;

/** 提取消息类条目的可读文本（user/assistant 消息，跳过工具调用细节） */
function extractMessageTexts(entries: SessionEntry[], maxMessages: number): string[] {
  const texts: string[] = [];
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const message = entry.message as { role?: string; content?: unknown };
    const role = message?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = message?.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      // 多模态内容数组：仅取文本块
      text = content
        .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : ''))
        .filter(Boolean)
        .join(' ');
    }
    text = text.trim();
    if (!text) continue;
    if (text.length > PER_MESSAGE_MAX_CHARS) {
      text = text.slice(0, PER_MESSAGE_MAX_CHARS) + '…';
    }
    texts.push(`${role}: ${text}`);
    if (texts.length >= maxMessages) break;
  }
  return texts;
}

// ========== 会话摘要（上下文压缩长期记忆） ==========

const SUMMARY_SYSTEM_PROMPT = `你是会话摘要助手。请将给定的多轮财富顾问对话压缩为一份结构化中文摘要，供后续对话作为上下文使用。
要求：
1. 保留关键事实：用户需求、已给出的分析结论、涉及的行业/标的/数据
2. 保留用户明确表达的偏好与约束（风险偏好、关注板块、资金规模等）
3. 保留未完成的事项与用户待办
4. 用简洁的要点列表输出，不超过 600 字
5. 不要输出任何与摘要无关的内容`;

/**
 * 会话摘要（带跨节点锁互斥，抢不到锁直接跳过，下次触发再执行）：
 * 1. 条目数超阈值 → 从 DB 加载条目
 * 2. 前 (N - keep) 条消息生成摘要
 * 3. 临时 SessionManager appendCompaction（firstKeptEntryId = 保留段首条 id）
 * 4. compaction 条目增量写 DB + summaries 表
 * 重建会话时 pi 自动按 compaction 语义裁剪上下文（摘要 + 保留段）
 */
export async function summarizeSessionIfNeeded(sessionId: string): Promise<void> {
  try {
    const dbCount = await countEntries(sessionId);
    if (dbCount < config.sessionSummarizeThreshold) return;

    // 与新请求互斥（摘要期间到达的请求收到 409 稍后重试）；抢不到锁说明有并发任务，跳过
    if (!(await acquireLock(sessionId, config.sessionLockTtlMs))) return;
    try {
      const entries = await listEntries(sessionId);
      const keep = Math.max(1, config.sessionSummarizeKeep);
      if (entries.length < config.sessionSummarizeThreshold || entries.length <= keep) return;

      const summarizeEntries = entries.slice(0, entries.length - keep);
      const firstKept = entries[entries.length - keep];
      const transcript = extractMessageTexts(summarizeEntries, 200).join('\n\n');
      if (!transcript) return;

      const summary = await callLlm(SUMMARY_SYSTEM_PROMPT, transcript, 1024);
      if (!summary) return;

      // 临时 manager 写入 compaction 条目（不落盘，仅生成条目对象）
      const mgr = SessionManager.inMemory(
        process.cwd(),
        undefined,
        entries as Parameters<typeof SessionManager.inMemory>[2],
      );
      mgr.appendCompaction(summary, firstKept.id, 0, undefined, true);
      const all = mgr.getEntries();
      const compactionEntry = all[all.length - 1];

      await appendEntries(sessionId, [compactionEntry], entries.length);
      await insertSummary(sessionId, summary, entries.length, config.llmModelName);
      // 双写一致性：摘要条目同步追加 Redis 缓存（否则其他节点重建缺 compaction）；
      // 写失败即失效缓存键（fail-safe：宁可 miss 回源，不留落后脏状态）
      await appendEntriesCache(sessionId, [compactionEntry]).catch((err) => {
        console.warn(
          `[memory] 会话 ${sessionId} 摘要缓存写入失败（已失效，重建将回源 MySQL）:`,
          err instanceof Error ? err.message : err,
        );
        return invalidateEntriesCache(sessionId).catch(() => {});
      });
      console.log(
        `[memory] 会话 ${sessionId} 摘要完成（${entries.length} 条 → 摘要 + 保留 ${keep} 条）`,
      );
    } finally {
      await releaseLock(sessionId);
    }
  } catch (err) {
    console.warn(
      `[memory] 会话摘要失败 session=${sessionId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

// ========== 用户偏好记忆（跨会话个性化） ==========

const PREFERENCE_SYSTEM_PROMPT = `你是用户画像维护助手。基于"已有记忆"与"本会话对话"，输出合并更新后的用户偏好记忆，用于该用户的财富顾问个性化服务。
要求：
1. 保留已有记忆中仍然有效的内容，合并本会话新观察到的偏好
2. 关注：投资风格（保守/平衡/进取）、关注行业与标的、资金规模、风险偏好、常见问题类型、沟通偏好
3. 用简洁的中文要点列表输出，不超过 400 字
4. 明确过时或矛盾的信息以最新对话为准
5. 不要输出任何与画像无关的内容`;

/** 身份是否参与用户偏好记忆（anonymous/unknown/解析失败身份豁免，防止跨用户污染） */
export function isMemoryEligibleIdentity(identity: string): boolean {
  return (
    config.userMemoryEnabled &&
    (identity.startsWith('user:') || identity.startsWith('key:'))
  );
}

/**
 * 后台提取并合并用户偏好（会话淘汰/空闲回收时触发）：
 * 已有记忆 + 本会话消息 → LLM 合并 → upsert agent_user_memory
 */
export async function extractUserPreferences(identity: string, sessionId: string): Promise<void> {
  if (!isMemoryEligibleIdentity(identity)) return;
  try {
    const entries = await listEntries(sessionId);
    const messages = extractMessageTexts(entries, 60);
    if (messages.length === 0) return;

    const existing = await getUserMemory(identity);
    const merged = await callLlm(
      PREFERENCE_SYSTEM_PROMPT,
      `已有记忆：\n${existing ?? '（无）'}\n\n本会话对话：\n${messages.join('\n\n')}`,
      1024,
    );
    if (!merged) return;
    await upsertUserMemory(identity, merged);
    console.log(`[memory] 用户偏好已更新 identity=${identity.slice(0, 24)}…`);
  } catch (err) {
    console.warn(
      `[memory] 用户偏好提取失败 session=${sessionId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * 构建注入 system prompt 的用户画像段落（新会话/重建会话时调用）：
 * 读 agent_user_memory，截断到 MEMORY_INJECT_MAX_CHARS；无记忆返回空串
 */
export async function buildUserMemorySection(identity: string): Promise<string> {
  if (!isMemoryEligibleIdentity(identity)) return '';
  try {
    const memory = await getUserMemory(identity);
    if (!memory) return '';
    const trimmed =
      memory.length > config.memoryInjectMaxChars
        ? memory.slice(0, config.memoryInjectMaxChars) + '…'
        : memory;
    return `\n## 用户画像（长期记忆，个性化参考）\n${trimmed}\n`;
  } catch {
    return ''; // DB 异常不阻断会话创建
  }
}
