/**
 * 相对时间（`Intl.RelativeTimeFormat`）：设置·访客与会话列表共用一份。
 *
 * 超过 7 天给具体日期（"3 天前"对久远的事没有信息量）；数字用 `always`
 * （`auto` 会产"前天"，放在元信息行里与"最近 xxx"连读不顺）。
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 行尾时间（会话行 / 房间行共用）：刚刚 / N分钟前 / N小时前 / 昨天 / M月D日。
 *
 * 与 `relativeTime` 并存的理由：`relativeTime` 是 `Intl` 的「N 分钟前」（带空格、7 天后转日期），
 * 用在设置/访客等说明性位置；行尾只有 ~60px，要更短的口语形态。
 * 两者语义相同（相对时间），但**各自只有一处实现** —— 这个函数 2026-12 从 `App.tsx` 收编，
 * 房间行直接复用它，不再抄一份。
 */
export function timeAgo(value: string, nowMs = Date.now()): string {
  const diff = nowMs - new Date(value).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min}分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}小时前`;
  if (hours < 48) return "昨天";
  const date = new Date(value);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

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
