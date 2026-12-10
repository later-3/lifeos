// 限流（契约 §8）：注册/登录 10 次 / 10 分钟 / 邀请码 + IP；一次性登录码 5 次 / 10 分钟 / 用户。
//
// 事实与代价：
// - 计数在**进程内**（`Map` 滑动窗口）。重启清零 —— M1 接受（契约只要求"可配置的限流"）；
//   需要跨重启的部分只有登录码，它另有库里的 `attempts`（`login-codes.ts`）兜底；
// - 键里必须带**邀请码**：不带的话同一个 IP 打满一个码就顺带锁死所有码（误伤 + 可被用来打别人）；
// - 超限给 `Retry-After`（秒），前端能告诉访客还要等多久。
export type RateLimitConfig = { windowMs: number; max: number };

/** 注册 / 登录（按邀请码 + IP）。 */
export const AUTH_RATE_LIMIT: RateLimitConfig = { windowMs: 10 * 60 * 1000, max: 10 };
/** 一次性登录码（按用户；与库里的 attempts 双保险）。 */
export const LOGIN_CODE_RATE_LIMIT: RateLimitConfig = { windowMs: 10 * 60 * 1000, max: 5 };
/**
 * 访客发消息（按 guest user）。
 *
 * 值怎么来的：一屏对话的节奏是"人打一句、等 Agent 回一句"，正常使用一分钟不会超过 3–5 条；
 * 给到 **20 条/分钟** 是"留 4 倍余量、同时挡住脚本刷"的位置 —— 它**不是**产品限制，
 * 而是防止一个访客把主人的机器当成免费 LLM 池（每次发消息都会跑一轮真模型）。
 * 与注册/登录那档（10 次/10 分钟）不同：那档对抗的是猜码，这档对抗的是刷量，所以窗口更短、额度更高。
 */
export const MESSAGE_RATE_LIMIT: RateLimitConfig = { windowMs: 60 * 1000, max: 20 };

export type RateLimitResult = {
  allowed: boolean;
  /** 被挡时：还要等多久（毫秒）。 */
  retryAfterMs: number;
  /** 窗口内还剩几次。 */
  remaining: number;
};

const hits = new Map<string, number[]>();

/** 记一次尝试并判定。窗口内的旧记录顺带裁掉（不另起清理定时器）。 */
export function consumeRateLimit(key: string, config: RateLimitConfig, now: number = Date.now()): RateLimitResult {
  const from = now - config.windowMs;
  const kept = (hits.get(key) ?? []).filter((at) => at > from);
  if (kept.length >= config.max) {
    const oldest = kept[0] ?? now;
    hits.set(key, kept);
    return { allowed: false, retryAfterMs: Math.max(0, oldest + config.windowMs - now), remaining: 0 };
  }
  kept.push(now);
  hits.set(key, kept);
  return { allowed: true, retryAfterMs: 0, remaining: config.max - kept.length };
}

/**
 * 退一次额度（`consumeRateLimit` 的逆操作）。
 *
 * 用在哪：发消息时额度在**开跑之前**就要判（不然挡不住刷模型），但"这条会话正在回复"（409）的那次
 * **没有真的发出消息** —— 不退的话，客户端一重试就把自己的额度烧光，20 条的额度看起来只有 10 条。
 */
export function refundRateLimit(key: string): void {
  const kept = hits.get(key);
  if (kept === undefined || kept.length === 0) return;
  kept.pop();
  if (kept.length === 0) hits.delete(key);
}

/** 清掉某个键（主人生成新登录码时用：新码 = 新密钥，旧码的失败计数不该连坐）。 */
export function resetRateLimit(key: string): void {
  hits.delete(key);
}

/** 清空（测试用例之间不互相污染；生产路径不用）。 */
export function resetRateLimits(): void {
  hits.clear();
}

/** 当前键的计数（测试断言用）。 */
export function rateLimitCount(key: string, config: RateLimitConfig, now: number = Date.now()): number {
  return (hits.get(key) ?? []).filter((at) => at > now - config.windowMs).length;
}
