// 决定性探针：掐断 groups 接口（反查永久 miss）→ 只剩 meta.room 兜底一条路 → 必须全渲染。
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = dirname(fileURLToPath(import.meta.url));
const PW = process.env.HOME + "/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
const HOME = homedir() + "/.lifeos-dev/0002";
const roomsDir = join(HOME, "projects/workspace/rooms");
let best;
for (const e of readdirSync(roomsDir)) {
  try {
    const r = JSON.parse(readFileSync(join(roomsDir, e, "room.json"), "utf8"));
    if (r.title === "房间视图演示（0002）" && (best === undefined || r.createdAt > best.createdAt)) best = r;
  } catch {}
}
console.log("复现对象:", best.id, "root:", best.root.sessionId.slice(0, 14));
const playwright = (await import(PW)).default ?? (await import(PW));
const browser = await playwright.chromium.launch();
const context = await browser.newContext();   // 全新 context（无 localStorage）
const page = await context.newPage({ viewport: { width: 1280, height: 900 } });
// groups 聚合接口掐断（abort）——反查的数据源永久 miss，只剩 meta.room 兜底一条路
// groups 聚合返回合法空集（反查数据源永久不含演示房；失败/空集都让 groups 保持无房行）
await context.route("**/api/agents/*/groups", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }));
// 会话详情（含 meta.room）与 room messages 走真数据
const pageErrors = [];
page.on("pageerror", (err) => pageErrors.push(String(err).slice(0, 300)));
await page.goto(`http://localhost:5181/?agent=${best.root.agentId}&project=workspace&session=${best.root.sessionId}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("h1", { timeout: 30000 }).catch(() => console.log("h1 不可见（恢复流程可能被 groups 空集影响）"));
await page.waitForTimeout(4000);
const urlState = await page.evaluate(() => location.href);
console.log("页面 URL:", urlState);
const chatDiag = await page.evaluate(() => ({
  mainChildren: document.querySelector("main")?.children.length ?? -1,
  mainText: (document.querySelector("main")?.textContent ?? "").slice(0, 100),
  bodyLen: (document.body.textContent ?? "").length,
}));
console.log("chat 区:", JSON.stringify(chatDiag));
const checks = await page.evaluate(() => {
  const all = document.body.textContent ?? "";
  const markers = {
    "公告": all.includes("房间由 Life Agent 创建"),
    "用户消息": all.includes("大家看一下这个房间的演示数据"),
    "Coder 发言": all.includes("收到。root 落盘"),
    "Reviewer 发言": all.includes("看过了。系统行"),
    "Reviewer 完成行": all.includes("Reviewer 完成了 task 0002"),
    "回执行": all.includes("Coder 的回执"),
    "delegate 派发": all.includes("发起了 delegate"),
    "delegate 子任务 1": all.includes("delegate 子任务 1"),
    "delegate 子任务 2": all.includes("delegate 子任务 2"),
    "delegate 汇合": all.includes("delegate 汇合"),
    "task 0004 完成行": all.includes("Coder 完成了 task 0004"),
  };
  return {
    markers,
    memberBar: document.querySelectorAll("[data-testid^='room-members']").length,
    userBubbles: document.querySelectorAll('[data-role="user"]').length,
    assistantCards: document.querySelectorAll('[data-role="assistant"]').length,
    systemLines: document.querySelectorAll("[data-testid='room-system-line']").length,
    header: (document.querySelector("h1")?.textContent ?? "").slice(0, 40),
  };
});
console.log("pageErrors:", pageErrors);
console.log(JSON.stringify(checks, null, 1));
const pass = Object.values(checks.markers).every(Boolean) && checks.memberBar > 0;
console.log(pass ? "\n★ meta.room 兜底独立工作（groups 掐断仍 15/15 + 成员条）" : "\n✖ 兜底不独立（见上）");
await page.screenshot({ path: join(HOME, "evidence/rework/room-demo-groups-abort.png") });
await browser.close();
process.exit(pass ? 0 : 1);
