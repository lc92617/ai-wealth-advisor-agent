/**
 * 轻量日志器（无第三方依赖），供各模块统一记录运行与异常日志。
 *
 * 行格式（与 Lumina 后端日志风格对齐）：
 *   <本地时间> <级别> [agent-server] <模块> - <消息> {<字段 JSON>}
 * 异常堆栈紧跟在消息行之后另起一行输出。
 *
 * info 输出到 stdout，warn / error 输出到 stderr。
 * 字段名含 key / token / secret / password / authorization / cookie 的字符串值会被脱敏。
 */

type Level = 'info' | 'warn' | 'error';
type Fields = Record<string, unknown>;

type LogFn = (scope: string, message: string, fields?: Fields, error?: unknown) => void;

interface Logger {
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

const SERVICE = 'agent-server';
const SENSITIVE_KEY = /key|token|secret|password|passwd|authorization|cookie/i;

function timestamp(): string {
  const d = new Date();
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    + `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/** 将任意抛出值转换为可序列化描述（保留 status / cause） */
function describeError(error: unknown): unknown {
  if (!(error instanceof Error)) return typeof error === 'object' && error !== null ? error : String(error);
  const described: Record<string, unknown> = { name: error.name, message: error.message };
  const status = (error as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number') described.status = status;
  if ('cause' in error && error.cause !== undefined) described.cause = describeError(error.cause);
  return described;
}

function replacer(key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (SENSITIVE_KEY.test(key) && typeof value === 'string' && value) return '[redacted]';
  if (value instanceof Error) return describeError(value);
  return value;
}

function serialize(fields: Fields): string {
  try {
    return JSON.stringify(fields, replacer);
  } catch {
    return '"[fields not serializable]"';
  }
}

function write(level: Level, scope: string, message: string, fields?: Fields, error?: unknown): void {
  const data = { ...fields };
  let stack = '';
  if (error !== undefined) {
    if (error instanceof Error) {
      stack = error.stack ? `\n${error.stack}` : '';
      // 逐层追加 cause 链，保留根因堆栈
      for (let cause = error.cause; cause instanceof Error; cause = cause.cause) {
        stack += `\nCaused by: ${cause.stack ?? cause.message}`;
      }
    } else {
      data.error = describeError(error);
    }
  }
  const hasFields = Object.keys(data).length > 0;
  const line = `${timestamp()} ${level.toUpperCase().padEnd(5)} [${SERVICE}] ${scope} - ${message}`
    + (hasFields ? ` ${serialize(data)}` : '') + stack;
  if (level === 'info') console.log(line);
  else console.error(line);
}

export const logger: Logger = {
  info: (scope, message, fields) => write('info', scope, message, fields),
  warn: (scope, message, fields, error) => write('warn', scope, message, fields, error),
  error: (scope, message, fields, error) => write('error', scope, message, fields, error),
};
