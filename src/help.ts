// `/help`：外部用户 / 外部 Agent 的接入说明（0058）。
//
// 定位：**一个链接就是全部说明书** —— 公开（无 token）、纯文本、正文随实例动态填 base。
// 正文由**两个单一来源**拼成（0064）：
//   1. `src/user-norms.md`：**用户使用规范**（人与系统之间的那份；放在最顶部）；
//   2. `src/help.md`：接入说明（拿 token / 单聊 / 房间）。
// 本模块只读这两份文件、把 `{{BASE}}` 换成请求 origin，然后拼起来输出——
// **不得**在任一份文件或前端里再抄另一份的正文（两份正文必然漂移；api 2.7 同一事实一处实现）。
//
// 为什么不把正文内联成 TS 字符串：正文是带大量 ``` 围栏的 Markdown，内联要逐段转义，
// 改一次错一次；代价是产物要带资源文件 —— 由 `scripts/build.mjs` 把 `src/help.md` 复制到
// 后端产物旁（`dist/help.md`），运行时按 `import.meta.url` 找它。
//
// 读不到时返回 503 `help_unavailable` 并记一次 error 日志（backend 2.9：不静默给占位正文）。
import { readFileSync } from "node:fs";
import type { Hono } from "hono";
import { log } from "./logging.ts";
import { problem } from "./problem.ts";

/** 正文里的服务器地址占位符（唯一约定，测试与正文共用）。 */
export const HELP_BASE_MARKER = "{{BASE}}";

/** 纯函数：把正文里的 `{{BASE}}` 全部换成 `base`（其余字符原样保留）。 */
export function renderHelp(template: string, base: string): string {
  return template.replaceAll(HELP_BASE_MARKER, base);
}

let cachedTemplate: string | undefined;
let loadFailureLogged = false;

/** 读一份随源码走的 md（打包产物里是复制到 dist 旁边的副本）。 */
function readResource(name: "help.md" | "user-norms.md"): string | undefined {
  try {
    return readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
  } catch (error) {
    if (!loadFailureLogged) {
      loadFailureLogged = true;
      void log.error("help", "readResource", "help 正文读取失败（src/*.md 未随产物部署？）", {
        details: { file: name, message: error instanceof Error ? error.message : String(error) },
      });
    }
    return undefined;
  }
}

/**
 * 正文模板（进程内只读一次）：**用户使用规范在前，接入说明在后**。
 * 两份都读不到才算不可用；只有一份缺失也 503（缺哪份都说明部署坏了，不静默少一节）。
 */
export function helpTemplate(): string | undefined {
  if (cachedTemplate !== undefined) return cachedTemplate;
  const norms = readResource("user-norms.md");
  const help = readResource("help.md");
  if (norms === undefined || help === undefined) return undefined;
  cachedTemplate = `${norms.trimEnd()}\n\n---\n\n${help}`;
  return cachedTemplate;
}

/**
 * 注册 `GET /help`。必须注册在静态产物与 SPA 回退**之前**（server.ts 的接入位置负责）；
 * `/help` 不在 `/api/*` 下，`identityGate` 不覆盖它 —— 这就是"公开"的实现方式，
 * 不需要也不应该在授权表里另开白名单。
 *
 * `source` 是正文取数口（默认 `helpTemplate`）：只为让"正文缺失 → 503"这条失败路径可测，
 * 生产只有一个调用点、传默认值。
 */
export function registerHelpRoute(app: Hono, source: () => string | undefined = helpTemplate): void {
  app.get("/help", (c) => {
    const template = source();
    if (template === undefined) {
      return c.json(problem("help_unavailable", "接入说明暂时不可用（服务端缺少 help 正文）", 503).body, 503);
    }
    const base = new URL(c.req.url).origin;
    return c.body(renderHelp(template, base), 200, { "content-type": "text/plain; charset=utf-8" });
  });
}
