// `/help`：外部用户 / 外部 Agent 的接入说明（0058）。
//
// 定位：**一个链接就是全部说明书** —— 公开（无 token）、纯文本、正文随实例动态填 base。
// 正文的**唯一来源**是 `src/help.md`（随源码走）：本模块只读它、把 `{{BASE}}` 换成请求 origin，
// 然后原样输出。不得在前端或文档再抄一份（两份正文必然漂移；api 2.7 同一事实一处实现）。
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

/** 正文模板（进程内只读一次；读失败缓存失败结果，但只记一次日志）。 */
export function helpTemplate(): string | undefined {
  if (cachedTemplate !== undefined) return cachedTemplate;
  try {
    cachedTemplate = readFileSync(new URL("./help.md", import.meta.url), "utf8");
    return cachedTemplate;
  } catch (error) {
    if (!loadFailureLogged) {
      loadFailureLogged = true;
      void log.error("help", "helpTemplate", "help 正文读取失败（src/help.md 未随产物部署？）", {
        details: { message: error instanceof Error ? error.message : String(error) },
      });
    }
    return undefined;
  }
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
