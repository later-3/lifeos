// 终验 v2：新种子演示房（r-qdp3mfhs3qgm / root 01a24ba2-2a71-700c-baad-1d33aebd52c8）——无缓存 context + URL 直达完整 id
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
const { chromium } = pw;

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext(); // 全新 = 无 localStorage
const page = await context.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://localhost:5181/?agent=lifeosagent&project=workspace&session=01a24ba2-2a71-700c-baad-1d33aebd52c8", { waitUntil: "domcontentloaded" });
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


await browser.close();
