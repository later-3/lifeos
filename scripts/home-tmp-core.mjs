// 家内 tmp 路径约定（Task 0002 · 一切归家 C2）：<LIFEOS_HOME>/tmp/<purpose>/<YYYYMMDD>/…
//
// - 家目录口径复用 src/home.ts 的 resolveHome()（LIFEOS_HOME 覆盖，否则 ~/.lifeos）——不另写一份；
// - 日期段用本地时区 YYYYMMDD，与 src/reclaim.ts 的 tmp scope（`tmp/<purpose>/<YYYYMMDD>/**`）同口径：
//   合法日历日才进 reclaim 删除清单；
// - 这里只算路径（不建目录）；调用方 mkdir -p 自己的 purpose 目录。
import { join } from "node:path";
import { resolveHome } from "../src/home.ts";

/** 本地日期段 YYYYMMDD（月/日补零；不用 toISOString，避免 UTC 跨日错位）。 */
export function localDateStamp(now = new Date()) {
  const year = String(now.getFullYear()).padStart(4, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

/** 家内 tmp 的日目录：<home>/tmp/<purpose>/<YYYYMMDD>（不建目录）。 */
export function homeTmpDir(purpose, { home = resolveHome(), now = new Date() } = {}) {
  return join(home, "tmp", purpose, localDateStamp(now));
}

export { resolveHome };
