/**
 * 房间分享卡片（R2·W3 · 0018）的**纯函数**：三态派生 / 表单参数解析。
 *
 * 与 `room-view-lib.ts` 同一分工：规则进纯函数（node:test 可穷举），组件只做渲染。
 * 契约出处：`api/rooms.ts` 的 `RoomShare`（0033 `shareOf`，五个字段）；后端默认 TTL
 * `INVITE_TTL_DAYS=30`（0033 `invites.ts:17`，前端只引用事实、不 import 后端代码）。
 */
import type { RoomShare } from "./rooms";

/** 卡片三态（frontend 2.32）：加载中 / 确实无链接 / 有链接，结构互斥的唯一派生处。 */
export type ShareCardMode = "loading" | "empty" | "ready";

export function shareModeOf(phase: "loading" | "loaded", share: RoomShare | null): ShareCardMode {
  if (phase === "loading") return "loading";
  return share === null ? "empty" : "ready";
}

/** 有效期 select 值 → POST 参数：`""` = 不下发（后端默认 TTL 30 天），快捷档数字 = 未来 ISO。
 * 档位由调用方传（同一份常量 `EXPIRY_CHOICES` 在 api/guest.ts，组件层传入）；
 * 本文件不许有运行时 import（room-view-lib.ts 同一纪律：Node 的 strip-types 测试直接加载它）。 */
export function expiryParamOf(days: string, choices: readonly number[], nowMs = Date.now()): { expiresAt?: string } {
  const picked = Number(days);
  if (days === "" || !Number.isInteger(picked) || !choices.includes(picked)) {
    return {};
  }
  return { expiresAt: new Date(nowMs + picked * 24 * 60 * 60 * 1000).toISOString() };
}

/** 人数上限 input → POST 参数：空 = 不限；非正整数给可行动文案（guest-admin 同款判据与文案）。 */
export function maxUsesParamOf(text: string): { maxUses?: number } | { problem: string } {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) return { problem: "最多注册人数填正整数，空着表示不限。" };
  return { maxUses: Number(trimmed) };
}
