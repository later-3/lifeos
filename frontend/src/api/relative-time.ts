/**
 * 相对时间（`Intl.RelativeTimeFormat`）：设置·访客与会话列表共用一份。
 *
 * 超过 7 天给具体日期（"3 天前"对久远的事没有信息量）；数字用 `always`
 * （`auto` 会产"前天"，放在元信息行里与"最近 xxx"连读不顺）。
 */
const DAY_MS = 24 * 60 * 60 * 1000;

export function relativeTime(value: string | undefined, nowMs = Date.now()): string {
  if (value === undefined) return "—";
  const at = new Date(value).getTime();
  if (!Number.isFinite(at)) return "—";
  const diff = at - nowMs;
  const abs = Math.abs(diff);
  if (abs > 7 * DAY_MS) {
    return new Date(at).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
  }
  const format = new Intl.RelativeTimeFormat("zh-CN", { numeric: "always" });
  if (abs < 60 * 60 * 1000) return format.format(Math.round(diff / (60 * 1000)), "minute");
  if (abs < DAY_MS) return format.format(Math.round(diff / (60 * 60 * 1000)), "hour");
  return format.format(Math.round(diff / DAY_MS), "day");
}
