/**
 * 访客入口路径（`/g/<code>`）的解析：**纯字符串函数，零依赖**。
 *
 * 为什么单独一个文件：`App.tsx` 的入口分流只需要这一个函数，
 * 而 `api/guest.ts` 带着类型、错误文案与请求层（≈10 KB）。把它们绑在一起，
 * 主人应用的首屏就会为一个"只有访客才走的分支"多下一份代码
 * （实测：首屏 gzip 从 215384 B 涨到 221704 B，预算是 230000 B）。
 *
 * 判据只有一条：`/g/<code>`；`/g`、`/gabc`、`/x/g/abc` 都不算。
 */
export function guestCodeFromPath(pathname: string): string | undefined {
  const match = /^\/g\/([^/?#]+)/.exec(pathname);
  if (match === null) return undefined;
  const code = decodeURIComponent(match[1] ?? "").trim();
  return code === "" ? undefined : code;
}
