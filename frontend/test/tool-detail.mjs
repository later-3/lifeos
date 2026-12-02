/**
 * 工具块展开 → 取回正文（Task 0044 · P1 的界面侧契约）。
 *
 * 三条：
 *  ① 折叠行**文案不变**（用户看不出差别）—— 这是"裁剪不改变呈现"的证据；
 *  ② 展开时**能取回**完整参数与结果（不是空白、不是永久"正在取"）；
 *  ③ 取回后参数里能看到裁剪前的内容（比如长命令的完整正文）。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43134";
const SID = process.env.SESSION_ID ?? "01a22ab7-b108-760b-9109-0510914a346c";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};

await page.goto(`${APP}/?agent=lifeosagent&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(2500);

/* 先展开过程区（工具块在折叠的过程条里） */
const expand = page.getByRole("button", { name: /查看过程/ }).first();
if ((await expand.count()) > 0) { await expand.click({ force: true }); await page.waitForTimeout(1200); }
const group = page.locator('[data-testid="activity-group"]').first();
if ((await group.count()) > 0) { await group.locator("button").first().click({ force: true }); await page.waitForTimeout(1000); }

/* ① 折叠行文案：抓一批工具行的文本 */
const rows = await page.evaluate(() => {
  const out = [];
  for (const el of document.querySelectorAll('[data-message-kind^="tool-"]')) {
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text !== "") out.push(text.slice(0, 80));
  }
  return out;
});
check("折叠行有内容（不是空白）", rows.length > 0, `${rows.length} 行`);
check("折叠行带工具名（名称没被裁掉）", rows.some((r) => /bash|read|write|edit|grep|glob|lifeos_/.test(r)), rows[0] ?? "");
check("折叠行带状态（完成/出错）", rows.some((r) => /完成|出错|执行中|未完成/.test(r)), rows.find((r) => /完成|出错/.test(r)) ?? "无");

/* ② 展开一个工具块 → 应该取回正文 */
const tool = page.locator('[data-message-kind^="tool-"]').first();
await tool.locator('[role="button"], button').first().click({ force: true });
await page.waitForTimeout(200);
/* 等"正在取完整内容…"消失，或从来没有出现 */
let sawFetching = false;
for (let i = 0; i < 40; i += 1) {
  const state = await page.evaluate(() => {
    const node = document.querySelector('[data-testid="tool-detail-state"]');
    return node === null ? "none" : (node.textContent ?? "").trim();
  });
  if (state.includes("正在取")) sawFetching = true;
  if (state === "none" || state === "" || state.includes("取不回")) break;
  await page.waitForTimeout(100);
}
const detail = await page.evaluate(() => {
  const el = document.querySelector('[data-message-kind^="tool-"] pre');
  const err = document.querySelector('[data-testid="tool-detail-state"]');
  return {
    pre: el === null ? null : (el.textContent ?? "").slice(0, 200),
    state: err === null ? null : (err.textContent ?? "").trim(),
  };
});
check("展开后有参数正文（取回的或原本就有的）", detail.pre !== null && detail.pre.length > 2, JSON.stringify(detail.pre?.slice(0, 60)));
check("没有停在「正在取完整内容…」", detail.state === null || !detail.state.includes("正在取"), String(detail.state));
check("没有报「取不回」", detail.state === null || !detail.state.includes("取不回"), String(detail.state));

/* ③ 取回的内容比裁剪版更全（参数里出现被截断字段的迹象） */
const hasLongField = await page.evaluate(() => {
  for (const pre of document.querySelectorAll('[data-message-kind^="tool-"] pre')) {
    const t = pre.textContent ?? "";
    if (t.length > 300) return true;   /* 裁剪版单字段 ≤121 字符，>300 说明拿到了全文 */
  }
  return false;
});
check("取回的参数/结果比裁剪版更完整（有 >300 字符的正文）", hasLongField, String(hasLongField));
console.log(`  （过程中出现过「正在取」：${sawFetching}）`);

await browser.close();
console.log(`\n${failures.length === 0 ? "工具块展开契约通过" : `失败 ${failures.length} 项`}`);
if (failures.length > 0) process.exit(1);
