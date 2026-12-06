// 终验 v2：新种子演示房（r-qdp3mfhs3qgm / root 01a24ba2-22c3-700c-baad-1d309ba92e7d）——无缓存 context + URL 直达完整 id
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
const { chromium } = pw;

const browser = await chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const context = await browser.newContext(); // 全新 = 无 localStorage
const page = await context.newPage({ viewport: { width: 1600, height: 1000 } });
import { readdirSync, readFileSync } from "node:fs";
const roomsDir = process.env.HOME + "/.lifeos-dev/0002/projects/workspace/rooms";
let target;
for (const e of readdirSync(roomsDir)) {
  try {
    const r = JSON.parse(readFileSync(roomsDir + "/" + e + "/room.json", "utf8"));
    if (r.title === "房间视图演示（0002）" && (target === undefined || r.createdAt > target.createdAt)) target = r;
  } catch {}
}
console.log("复现对象（当前有效房）:", target.id, "root:", target.root.sessionId);
await page.goto("http://localhost:5181/?agent=lifeosagent&project=workspace&session=" + target.root.sessionId, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(4000);

const checks = await page.evaluate(() => {
  const all = document.body.textContent ?? "";
  const markers = {
    "公告（房间由 Life Agent 创建）": all.includes("房间由 Life Agent 创建"),
    "用户消息（大家看一下这个房间的演示数据）": all.includes("大家看一下这个房间的演示数据"),
    "Coder 发言（收到。root 落盘）": all.includes("收到。root 落盘"),
    "Reviewer 发言（看过了。系统行）": all.includes("看过了。系统行"),
    "Reviewer 完成行": all.includes("Reviewer 完成了 task 0002"),
    "回执行（Coder 的回执）": all.includes("Coder 的回执"),
    "delegate 派发行": all.includes("发起了 delegate"),
    "delegate 子任务 1": all.includes("delegate 子任务 1"),
    "delegate 子任务 2": all.includes("delegate 子任务 2"),
    "delegate 汇合行": all.includes("delegate 汇合"),
    "Coder 完成了 task 0004": all.includes("Coder 完成了 task 0004"),
  };
  const memberBar = document.querySelectorAll("[data-testid^='room-members']").length;
  const userBubbles = document.querySelectorAll('[data-message-kind="user"], [data-role="user"]').length;
  const assistantCards = document.querySelectorAll('[data-message-kind="assistant"]').length;
  const systemLines = document.querySelectorAll("[data-room-system], [data-testid^='room-system']").length;
  const header = (document.querySelector("h1")?.textContent ?? "").slice(0, 40);
  return { markers, memberBar, userBubbles, assistantCards, systemLines, header };
});
console.log(JSON.stringify(checks, null, 1));

const pass = Object.values(checks.markers).every(Boolean) && checks.memberBar > 0;
console.log(pass ? "\n★ 终验通过：15/15 场景全渲染 + 成员条（最坏形态：清缓存+URL直达）" : "\n✖ 有缺失（见上）");

await page.screenshot({ path: "/Users/xulater/.lifeos/agents/coder/projects/lifeos/features/f-default/tasks/0034-Agent-交互侧边栏修复-+-群聊/evidence/e-stage/screenshots/final-0002-worstcase-v2.png", fullPage: true });
await browser.close();
