/**
 * 错误详情不溢出（Task 0046，用户截图 2026-12-02）。
 *
 * 现场：网关错误原文是 931–971 字符的一整行 JSON，塞进 <p> 直接撑破气泡。
 *
 * 量两件事（几何，不看视觉）：
 *  ① 默认（折叠）：气泡宽度不超过消息列宽，且没有横向溢出；
 *  ② 展开：详情块**自身**可滚（`max-h-40 overflow-y-auto`），文本不断在容器外。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43136";
const AGENT = process.env.AGENT ?? "lifeosagent";

/* 用真实那条 Cloudflare 520 的原文（931 字符一整行） */
const LONG_ERROR = '520 {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-520/","title":"Error 520: Web server is returning an unknown error","status":520,"detail":"The origin web server sent a response that Cloudflare could not parse.","instance":"a639382ede270901","error_code":520,"error_name":"unknown_origin_error","error_category":"origin","ray_id":"a639382ede270901"}';

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const failures = [];
const check = (n, ok, d = "") => { console.log(`${ok ? "✔" : "✖"} ${n}${d ? `  → ${d}` : ""}`); if (!ok) failures.push(n); };

const AGENT_JSON = { schemaVersion: 1, id: "a1", name: "A1", description: "", defaultProjectId: "p1", defaultSessionId: "s1" };
const PROJECT = { id: "p1", name: "P1", isDefault: true };
const row = { sessionId: "s1", title: { raw: "S", display: "S" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
  time: { createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", fileModifiedAt: "2026-01-01T00:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false };
const messages = [
  { id: "u1", role: "user", text: "试一下", blocks: [{ type: "text", text: "试一下" }], at: 1 },
  { id: "a1m", role: "assistant", text: "", at: 2, stopReason: "error", error: LONG_ERROR, failure: "server", blocks: [] },
];
const json = (r, x) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(x) });

await page.route((u) => u.pathname.startsWith("/api/"), async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (path === "/api/agents") return json(route, { items: [AGENT_JSON] });
  if (path === "/api/entities") return json(route, { items: [AGENT_JSON].map((entry) => ({ ...entry, kind: "ai" })) });
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
  if (/\/groups$/.test(path)) return json(route, { items: [{ project: PROJECT, sessions: [row] }] });
  if (/\/sessions$/.test(path)) return json(route, { items: [row] });
  if (/\/api\/agents\/[^/]+\/sessions\/[^/?]+$/.test(path)) return json(route, { sessionId: "s1", meta: { running: false }, messages, total: 2, tailStart: 0 });
  return json(route, {});
});

await page.goto(`${APP}/?agent=a1&project=p1&session=s1`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-testid='failure-reason']", { timeout: 20_000 });
await page.waitForTimeout(1500);

/* ① 默认折叠：无横向溢出、气泡不超列宽 */
const folded = await page.evaluate(() => {
  const card = document.querySelector("[data-testid='failure-reason']");
  const main = document.querySelector("main");
  const detail = document.querySelector("[data-testid='failure-detail-body']");
  return {
    cardW: Math.round(card.getBoundingClientRect().width),
    mainW: Math.round(main.getBoundingClientRect().width),
    mainOverflow: main.scrollWidth - main.clientWidth,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    /* details 收起时子元素仍在 DOM 里，要用 open 属性判断是否展开 */
    detailOpen: document.querySelector('[data-testid="failure-detail"]')?.hasAttribute('open') === true,
    detailH: detail === null ? 0 : Math.round(detail.getBoundingClientRect().height),
    bodyTextLen: document.body.innerText.length,
    cardH: Math.round(card.getBoundingClientRect().height),
  };
});
check("折叠时不横向溢出（body）", folded.docOverflow <= 0, `doc overflow ${folded.docOverflow}px`);
check("折叠时气泡不超消息列宽", folded.cardW <= folded.mainW, `${folded.cardW} / ${folded.mainW}`);
check("详情默认不展开（900 字符不占屏）", folded.detailOpen === false, `open=${folded.detailOpen} h=${folded.detailH}px`);
/* 折叠时卡片高度应该只有「标题 + 错误详情那一行」，不该是 900 字符铺开的高度 */
check("折叠时卡片高度 < 200px（没把全文铺出来）", folded.cardH < 200, `${folded.cardH}px`);

/* ② 展开：自身可滚，不撑破 */
await page.locator("[data-testid='failure-detail'] summary").click();
await page.waitForTimeout(400);
const opened = await page.evaluate(() => {
  const card = document.querySelector("[data-testid='failure-reason']");
  const main = document.querySelector("main");
  const detail = document.querySelector("[data-testid='failure-detail-body']");
  return {
    cardW: Math.round(card.getBoundingClientRect().width),
    mainW: Math.round(main.getBoundingClientRect().width),
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    detailH: Math.round(detail.getBoundingClientRect().height),
    detailOverflowX: detail.scrollWidth - detail.clientWidth,
    textLen: (detail.textContent ?? "").length,
  };
});
check("展开后整页仍不横向溢出", opened.docOverflow <= 0, `doc overflow ${opened.docOverflow}px`);
check("展开后气泡仍不超列宽", opened.cardW <= opened.mainW, `${opened.cardW} / ${opened.mainW}`);
check("详情块自身有高度上限（不全屏铺开）", opened.detailH <= 170, `${opened.detailH}px（max-h-40 = 160）`);
check("详情块内无横向溢出（断词生效）", opened.detailOverflowX <= 1, `inner overflow ${opened.detailOverflowX}px`);
check("全文都还在（没丢信息）", opened.textLen >= 300, `${opened.textLen} 字符`);

await browser.close();
console.log(`\n${failures.length === 0 ? "错误详情契约通过" : `失败 ${failures.length} 项`}`);
if (failures.length > 0) process.exit(1);
