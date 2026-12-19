// 前端运行日志（协议 P1·1.5 / specs/code/frontend 2.11）：console 结构化输出 + 批量上报 `/api/logs`。
// 分层（用户拍板的 a/b 框架）：transport（SSE 连接/断/重连）· run（发送/心跳/恢复）· ui（ UIFail）。
// 字段：{ ts, level, module, fn, msg, details } 一致契约（扁平），不写用户正文与凭据。
type LogLevel = "error" | "warn" | "info" | "debug";
type QueueRow = { ts: string; level: LogLevel; module: string; msg: string; details?: Record<string, unknown> };

const MAX_ROW_LEN = 200;
const UPLOAD_BATCH_MAX = 50;
const UPLOAD_BODY_MAX = 16 * 1024;
const INFO_SAMPLE = 0.1;

const queue: QueueRow[] = [];
/**
 * 是否允许上报 `/api/logs`（W9）。该端点是 owner-only：访客页上报必然是 403，
 * 而且浏览器会把 403 打进 console——用户看到的就是"请求被拒绝"。
 * 访客身份下关掉上报，只保留 console 输出（排障还能看）。
 */
let uploadEnabled = true;
export function setLogUploadEnabled(enabled: boolean): void { uploadEnabled = enabled; }
function consoleOut(level: LogLevel, row: QueueRow): void {
  const args = [row.msg, { module: row.module, details: row.details }];
  if (level === "error") console.error(...args);
  else if (level === "warn") console.warn(...args);
  else console.info(...args);
}

function enqueue(level: LogLevel, module: string, msg: string, details?: Record<string, unknown>, sampling = true): void {
  const row: QueueRow = {
    ts: new Date().toISOString(), level, module,
    msg: msg.length > MAX_ROW_LEN ? msg.slice(0, MAX_ROW_LEN) : msg,
    details,
  };
  consoleOut(level, row);
  if (level === "debug") return;                    // debug 只本地，上报不收
  if (sampling && level === "info" && Math.random() > INFO_SAMPLE) return;   // info 采样（specs 2.11）
  queue.push(row);
  if (level === "error" || level === "warn" || queue.length >= UPLOAD_BATCH_MAX) void flush();
}

/** 批量上报；失败静默（列不为空，等于自发丢订阅——绝不阻塞 UI 流）。 */
export async function flush(): Promise<void> {
  if (queue.length === 0) return;
  if (!uploadEnabled) { queue.length = 0; return; }   // 访客：不发请求，也不攒队列
  const batch = queue.splice(0, UPLOAD_BATCH_MAX);
  const body = JSON.stringify({ events: batch });
  if (body.length > UPLOAD_BODY_MAX) return;  // 超限（极端）按丢弃处理
  try {
    await fetch("/api/logs", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true });
  } catch { /* 断线时的批量重试由上层运行事实处理（P1·1.4），日志无重试 */ }
}

// node 导入安全（Task 0079）：与 guest.ts:314 同一守卫模式——UT 在 node 里 import 本模块链时没有 window。
if (typeof window !== "undefined") window.addEventListener("pagehide", () => { void flush(); });

/** 后端模块对齐：大模块 → fn → 细节；client 从不再被写用户正文（上层自己拿捏）。 */
export const logger = {
  error: (module: string, msg: string, details?: Record<string, unknown>) => enqueue("error", module, msg, details),
  warn:  (module: string, msg: string, details?: Record<string, unknown>) => enqueue("warn", module, msg, details),
  info:  (module: string, msg: string, details?: Record<string, unknown>) => enqueue("info", module, msg, details),
  /*
   * `vital`：与 info 同形状，但**跳过 info 的 10% 采样**（Task 0004 · P1）。
   *
   * 为什么不能直接用 info：vitals 是"每次页面访问一条"的统计样本，采样会把"访问最多的人"
   * 随机丢掉一部分——p50/p95 从被抽样过的样本里算，分布是错的，且没有任何提示。
   * 为什么仍是 info 级：它是事实记录，不是错误；用 error 会污染"error 必报"的语义与告警。
   * 立即 flush：这条只在页面隐藏/卸载前才产生，等下一批就没有下一次机会了（队列会随进程消失）。
   */
  vital: (module: string, msg: string, details?: Record<string, unknown>) => {
    enqueue("info", module, msg, details, false);
    void flush();
  },
  debug: (module: string, msg: string, details?: Record<string, unknown>) => enqueue("debug", module, msg, details),
  fnFetchedFlush: flush,
};
