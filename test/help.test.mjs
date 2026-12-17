// 0058 · A1：`GET /help` 公开纯文本、动态填当前 base、正文只有一个来源（src/help.md）。
//
// 活性（testing 2.4）：把 `renderHelp` 的替换删掉，「正文含当前 base / 不含 {{BASE}}」必红；
// 在 `src/help.md` 外另抄一份文案供路由读取，「与 src/help.md 逐字一致」必红。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { HELP_BASE_MARKER, helpTemplate, registerHelpRoute, renderHelp } from "../src/help.ts";

let home;
let server;
let base;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-help-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

test("renderHelp：只替换 {{BASE}}，其余字符原样保留", () => {
  assert.equal(renderHelp("a{{BASE}}b{{BASE}}", "http://x"), "ahttp://xbhttp://x");
  assert.equal(renderHelp("没有占位符", "http://x"), "没有占位符");
});

test("A1：无 token GET /help → 200 text/plain，正文含当前 base、不含占位符、三个示例段落齐全", async () => {
  const response = await fetch(`${base}/help`);
  assert.equal(response.status, 200);
  const contentType = response.headers.get("content-type") ?? "";
  assert.ok(contentType.startsWith("text/plain"), `content-type 应为 text/plain，实际 ${contentType}`);
  const body = await response.text();
  assert.ok(body.includes(base), "正文应含当前实例的真实地址");
  assert.ok(!body.includes(HELP_BASE_MARKER), "占位符应被全部替换");
  for (const marker of ["/api/guest/register", "/api/guest/sessions", "/api/rooms"]) {
    assert.ok(body.includes(marker), `正文应含示例 ${marker}`);
  }
});

test("A1 单一来源：HTTP 正文 = 用户使用规范 + 接入说明（两份源文件拼接，不另抄一份）", async () => {
  // 0064：正文由两个单一来源拼成——`src/user-norms.md` 在前、`src/help.md` 在后。
  const norms = await readFile(join(process.cwd(), "src", "user-norms.md"), "utf8");
  const help = await readFile(join(process.cwd(), "src", "help.md"), "utf8");
  assert.equal(helpTemplate(), `${norms.trimEnd()}\n\n---\n\n${help}`, "helpTemplate 读的就是这两份源文件");
  const response = await fetch(`${base}/help`);
  assert.equal(await response.text(), renderHelp(`${norms.trimEnd()}\n\n---\n\n${help}`, base));
});

test("A1 失败路径：正文缺失 → 503 help_unavailable（不静默给占位）", async () => {
  const app = new Hono();
  registerHelpRoute(app, () => undefined);
  const response = await app.request("/help");
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "help_unavailable");
});
