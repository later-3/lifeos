#!/usr/bin/env node
/**
 * 冷启动 / 缓存优先的浏览器契约（T2 · P3–P6）。
 *
 * 需要**生产构建**在跑（`pnpm build` + `node dist/server.mjs --port=<dev>`），
 * 因为首屏时序（`performance.now()`）在 dev server 的 HMR 噪声下不可比。
 *
 * 用法：`APP_URL=http://127.0.0.1:43139 node frontend/test/cold-start-cache.mjs`
 *
 * 三条纪律（`specs/code/testing`）：
 * - 每条用例先断言"测到东西了"（内容/行数 > 0），空集上的"全都符合"恒真；
 * - 时间断言记录**实际毫秒**，失败时能看出是设计不对还是机器慢；
 * - 不写真实用户数据：只对 APP_URL 指向的**开发实例**操作，创建的会话在 finally 里删除。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:43139";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let playwright;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  const loaded = await import(candidate);
  playwright = loaded.default ?? loaded;
  break;
}
if (playwright === undefined) throw new Error("找不到 playwright-core");

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path, options) {
  const response = await fetch(`${APP_URL}${path}`, options);
  const body = await response.json().catch(() => undefined);
  return { response, body };
}

/** 找一个真有消息的 (agent, project, session, 文本针)。 */
async function pickEntry() {
  const agents = (await api("/api/agents")).body?.items ?? [];
  for (const preferred of ["lifeosagent", "coder", "reviewer", "architect"]) {
    const agent = agents.find((item) => item.id === preferred);
    if (agent === undefined) continue;
    const groups = (await api(`/api/agents/${agent.id}/groups`)).body?.items ?? [];
    for (const group of groups) {
      const row = group.sessions.find((session) => (session.counts?.total ?? 0) > 0);
      if (row === undefined) continue;
      const detail = (await api(`/api/agents/${agent.id}/sessions/${row.sessionId}?tail=50&deferThinking=1&deferToolPayload=1`)).body;
      const needle = (detail?.messages ?? [])
        .flatMap((message) => message.blocks ?? [])
        .map((block) => (typeof block.text === "string" ? block.text : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .slice(0, 18);
      if (needle.length < 4) continue;
      return {
        agentId: agent.id,
        projectId: group.project.id,
        sessionId: row.sessionId,
        needle,
        url: `${APP_URL}/?agent=${encodeURIComponent(agent.id)}&project=${encodeURIComponent(group.project.id)}&session=${encodeURIComponent(row.sessionId)}`,
      };
    }
  }
  throw new Error("开发实例里没有带消息的会话（先跑 scripts/readme-demo-home.mjs）");
}

const ENTRY = await pickEntry();
console.log(`入口：${ENTRY.url}\n文本针：${JSON.stringify(ENTRY.needle)}\n`);

const browser = await playwright.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

/** 让首屏的 agents / groups / 会话详情变慢（模拟隧道），其它请求照常。 */
async function slowBoot(page, delayMs) {
  if (delayMs <= 0) return;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.continue();
    const path = new URL(request.url()).pathname;
    const isBoot = path === "/api/agents" || path === "/api/entities" || /\/groups$/.test(path) || /\/sessions\/[^/]+$/.test(path); // 0038：entities 也是启动请求
    if (isBoot) await sleep(delayMs);
    return route.continue();
  });
}

/** 在页面里逐帧记录"第一眼看到内容"的时刻（navigationStart 起算）。 */
const PROBE = (needle) => {
  window.__probe = { firstContentAt: null, skeletonAt: null, t: performance.now() };
  const tick = () => {
    if (window.__probe.firstContentAt === null && (document.body?.innerText ?? "").includes(needle)) {
      window.__probe.firstContentAt = performance.now() - window.__probe.t;
      window.__probe.skeletonAt = document.querySelectorAll('[data-skeleton="message"], [data-skeleton="list"]').length;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

async function waitNeedle(page, needle, timeout = 12_000) {
  await page.waitForFunction((text) => (document.body?.innerText ?? "").includes(text), needle, { timeout });
}

async function warm(context, url, needle) {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await waitNeedle(page, needle);
  await sleep(1200);   // 让 IDB 写入、lastSession/lastAgent 落盘
  await page.close();
}

try {
  /* ── T1 冷启动：缓存先出内容；首屏 tail=50 ───────────────────────────── */
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await warm(ctx, ENTRY.url, ENTRY.needle);

  {
    const page = await ctx.newPage();
    const detailUrls = [];
    /** 首屏三个请求的发起时刻（`performance.now()`，测并行度）。 */
    const startedAt = {};
    const marks = [];
    page.on("request", (request) => {
      if (/\/sessions\/[^/?]+\?/.test(request.url())) detailUrls.push(request.url());
      const path = new URL(request.url()).pathname;
      const kind = (path === "/api/agents" || path === "/api/entities") ? "agents" : // 0038 /\/groups$/.test(path) ? "groups" : /\/sessions\/[^/]+$/.test(path) && path.includes("/sessions/") ? "session" : undefined;
      if (kind !== undefined && startedAt[kind] === undefined) {
        startedAt[kind] = Date.now();
        marks.push({ kind, at: Date.now() });
      }
    });
    // 响应体大小用 Node 直连同一端点量（浏览器里 `response.body()` 在 continue 路由下不可靠）。
    const detailPath = `/api/agents/${ENTRY.agentId}/sessions/${ENTRY.sessionId}?tail=50&deferThinking=1&deferToolPayload=1`;
    const detailBytes = Buffer.byteLength(await (await fetch(`${APP_URL}${detailPath}`)).text());
    await page.addInitScript(PROBE, ENTRY.needle);
    await slowBoot(page, 1500);
    const started = Date.now();
    await page.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(page, ENTRY.needle);
    const probe = await page.evaluate(() => window.__probe);
    check("T1a 冷启动先出缓存内容（网络延迟 1500ms）",
      probe.firstContentAt !== null && probe.firstContentAt < 900,
      `firstContentAt=${Math.round(probe.firstContentAt ?? -1)}ms，墙钟 ${Date.now() - started}ms`);
    check("T1b 缓存内容出现时没有骨架", probe.skeletonAt === 0, `skeleton=${probe.skeletonAt}`);
    check("T1c 首屏详情请求带 tail=50", detailUrls.some((url) => url.includes("tail=50")), detailUrls[0] ?? "无详情请求");
    check("T1d 首屏详情 body ≤ 60KB（典型会话）", detailBytes > 0 && detailBytes <= 60 * 1024, `${detailBytes} B`);
    /*
     * T1e 并行度：三个首屏请求的发起时刻差 < 300ms。
     * 串行时每组相隔至少一次往返（这里人为 1500ms），所以串行不可能通过这条。
     */
    const times = Object.values(startedAt);
    const spread = times.length >= 3 ? Math.max(...times) - Math.min(...times) : Number.POSITIVE_INFINITY;
    check("T1e 冷启动三个请求并行（发起差 <300ms）", times.length >= 3 && spread < 300, `请求=${Object.keys(startedAt).join("+")}，差=${Math.round(spread)}ms`);
    await page.close();
  }

  /* ── T2 跨 Agent 不串：两个 Agent 都缓存过，打开 A 时看不到 B 的正文 ── */
  {
    const coderGroup = (await api("/api/agents/coder/groups")).body?.items ?? [];
    const coderRow = coderGroup.flatMap((group) => group.sessions).find((session) => (session.counts?.total ?? 0) > 0);
    let coderNeedle = "";
    if (coderRow !== undefined) {
      const detail = (await api(`/api/agents/coder/sessions/${coderRow.sessionId}?tail=50&deferThinking=1&deferToolPayload=1`)).body;
      coderNeedle = (detail?.messages ?? []).flatMap((message) => message.blocks ?? [])
        .map((block) => (typeof block.text === "string" ? block.text : "")).join(" ").replace(/\s+/g, " ").slice(0, 18);
      await warm(ctx, `${APP_URL}/?agent=coder&project=${encodeURIComponent(coderGroup.find((group) => group.sessions.some((row) => row.sessionId === coderRow.sessionId))?.project.id ?? "lifelab")}&session=${encodeURIComponent(coderRow.sessionId)}`, coderNeedle);
    }
    check("T2a 夹具：找到 coder 的有内容会话", coderRow !== undefined && coderNeedle.length >= 4, coderRow?.sessionId ?? "无");

    const page = await ctx.newPage();
    await slowBoot(page, 800);
    await page.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(page, ENTRY.needle);
    await sleep(300);
    const text = await page.evaluate(() => document.body.innerText);
    check("T2b 打开 A 时看不到 B 的正文", coderNeedle !== "" && !text.includes(coderNeedle), `coder 针 ${JSON.stringify(coderNeedle.slice(0, 8))}…`);

    const keys = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("lifeos-cache", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const rows = await new Promise((resolve, reject) => {
          const request = db.transaction("tails", "readonly").objectStore("tails").getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        return rows.map((row) => ({ key: row.key, agentId: row.agentId, sessionId: row.sessionId, schemaVersion: row.schemaVersion }));
      } finally { db.close(); }
    });
    check("T2c IndexedDB 键含 agent（两个 Agent 各一条，不互相覆盖）",
      keys.some((row) => row.agentId === ENTRY.agentId) && (coderRow === undefined || keys.some((row) => row.agentId === "coder")),
      JSON.stringify(keys.map((row) => `${row.agentId}/${row.sessionId.slice(0, 6)}/v${row.schemaVersion}`)));
    await page.close();
  }

  /* ── T3 离线：缓存仍可见 + 明确说明"这是上次缓存" ───────────────────── */
  {
    const page = await ctx.newPage();
    await page.addInitScript(PROBE, ENTRY.needle);
    await page.route("**/api/**", (route) => route.abort());
    await page.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(page, ENTRY.needle);
    const probe = await page.evaluate(() => window.__probe);
    check("T3a 离线时缓存内容仍可见", probe.firstContentAt !== null && probe.firstContentAt < 1500, `${Math.round(probe.firstContentAt ?? -1)}ms`);
    await page.waitForFunction(() => (document.body?.innerText ?? "").includes("显示的是上次缓存的内容"), undefined, { timeout: 4000 })
      .then(() => check("T3b 离线时明确说明是缓存", true))
      .catch(() => check("T3b 离线时明确说明是缓存", false, "没有出现提示"));
    await page.close();
  }

  /* ── T4 IDB 版本升级：旧 schemaVersion 不被采用（缓存重建） ─────────── */
  {
    const page = await ctx.newPage();
    await slowBoot(page, 1500);
    await page.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(page, ENTRY.needle);
    // 把所有记录改成旧版本
    const rewritten = await page.evaluate(async (agentId) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("lifeos-cache", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const rows = await new Promise((resolve, reject) => {
          const request = db.transaction("tails", "readonly").objectStore("tails").getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const mine = rows.filter((row) => row.agentId === agentId);
        await new Promise((resolve, reject) => {
          const tx = db.transaction("tails", "readwrite");
          for (const row of mine) tx.objectStore("tails").put({ ...row, schemaVersion: 0 });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        return mine.length;
      } finally { db.close(); }
    }, ENTRY.agentId);
    check("T4a 夹具：改写了一条本 Agent 的记录", rewritten > 0, `${rewritten} 条`);

    const second = await ctx.newPage();
    await second.addInitScript(PROBE, ENTRY.needle);
    await slowBoot(second, 1500);
    await second.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(second, ENTRY.needle);
    const probe = await second.evaluate(() => window.__probe);
    check("T4b 旧版本记录不被采用（等内容从网络回来）", probe.firstContentAt !== null && probe.firstContentAt > 900, `${Math.round(probe.firstContentAt ?? -1)}ms`);
    const version = await second.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("lifeos-cache", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const rows = await new Promise((resolve, reject) => {
          const request = db.transaction("tails", "readonly").objectStore("tails").getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        return rows.map((row) => row.schemaVersion);
      } finally { db.close(); }
    });
    check("T4c 网络回来后写回新版本", version.length > 0 && version.every((value) => value === 1), JSON.stringify(version));
    await second.close();
    await page.close();
  }

  /* ── T5 回前台对账：可见性变化触发一次（1.2s 去重） ─────────────────── */
  {
    const page = await ctx.newPage();
    const hits = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (/\/groups$/.test(path) || /\/sessions\/[^/?]+$/.test(path)) hits.push(path);
    });
    await page.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(page, ENTRY.needle);
    await sleep(500);
    hits.length = 0;
    /*
     * 在 headless 里 `bringToFront` 不产生真实的 visibilityState 变化（多标签仍都是 visible），
     * 所以直接派发同一个事件——跑的就是 `visibilitychange` 监听器里那段代码。
     * 两次连着派发 = 测去重；隔 1.4s 再派发 = 证明不是永久去重。
     */
    await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); document.dispatchEvent(new Event("visibilitychange")); });
    await sleep(2000);
    const firstRound = hits.filter((path) => /\/groups$/.test(path)).length;
    check("T5a 回前台触发一次列表对账（连发两次也只一次）", firstRound === 1, `groups 请求 ${firstRound} 次`);
    await sleep(1400);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await sleep(1500);
    const secondRound = hits.filter((path) => /\/groups$/.test(path)).length;
    check("T5b 1.2s 之后再触发仍会对账", secondRound === 2, `累计 ${secondRound} 次`);
    await page.close();
  }

  /* ── T6 乐观插入：发送后行立刻出现（≤100ms 目标，宽松判 150ms） ────── */
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route("**/api/agents/*/sessions/*/messages", (route) =>
      route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ accepted: true }) }));
    const marker = `乐观插入-${Date.now()}`;
    const draftUrl = `${APP_URL}/?agent=${encodeURIComponent(ENTRY.agentId)}&project=${encodeURIComponent(ENTRY.projectId)}`;
    await page.goto(draftUrl, { waitUntil: "domcontentloaded" });
    const composer = page.locator('textarea[aria-label="输入消息"]');
    await composer.waitFor({ timeout: 10_000 });
    await composer.fill(marker);
    const before = await page.evaluate(() => performance.now());
    await composer.press("Enter");
    let elapsed = -1;
    try {
      await page.waitForFunction((text) => (document.querySelector(`[data-project-id]`)?.innerText ?? "").includes(text), marker, { timeout: 4000 });
      elapsed = await page.evaluate((start) => performance.now() - start, before);
    } catch { /* elapsed 保持 -1 */ }
    check("T6a 新会话行乐观插入（≤100ms 目标）", elapsed >= 0 && elapsed <= 150, `${Math.round(elapsed)}ms`);
    // 清理：删掉这次创建的空会话
    const sessionId = new URL(page.url()).searchParams.get("session");
    if (sessionId !== null) await api(`/api/agents/${ENTRY.agentId}/sessions/${sessionId}`, { method: "DELETE" });
    await page.close();
  }

  /* ── T7 乐观插入失败：行回滚 + 提示 ────────────────────────────────── */
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route("**/api/agents/*/sessions/*/messages", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "boom", message: "boom-测试拒绝" } }) }));
    const marker = `回滚-${Date.now()}`;
    const draftUrl = `${APP_URL}/?agent=${encodeURIComponent(ENTRY.agentId)}&project=${encodeURIComponent(ENTRY.projectId)}`;
    await page.goto(draftUrl, { waitUntil: "domcontentloaded" });
    const composer = page.locator('textarea[aria-label="输入消息"]');
    await composer.waitFor({ timeout: 10_000 });
    await composer.fill(marker);
    await composer.press("Enter");
    const appeared = await page.waitForFunction((text) => (document.querySelector(`[data-project-id]`)?.innerText ?? "").includes(text), marker, { timeout: 4000 })
      .then(() => true).catch(() => false);
    check("T7a 夹具：行先出现", appeared);
    const gone = await page.waitForFunction((text) => !(document.querySelector(`[data-project-id]`)?.innerText ?? "").includes(text), marker, { timeout: 6000 })
      .then(() => true).catch(() => false);
    check("T7b 失败后行回滚（列表里消失）", gone);
    const notice = await page.evaluate(() => document.body.innerText.includes("发送失败") || document.body.innerText.includes("boom"));
    check("T7c 失败有可见提示", notice);
    await page.close();
  }

  /* ── T8 groups 快照：localStorage 缺失时 IndexedDB 兜底 ─────────────── */
  {
    const page = await ctx.newPage();
    await page.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(page, ENTRY.needle);
    await sleep(800);
    const snapshot = await page.evaluate(async (agentId) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("lifeos-cache", 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const row = await new Promise((resolve, reject) => {
          const request = db.transaction("groups", "readonly").objectStore("groups").get(agentId);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        return row === undefined ? undefined : { agentId: row.agentId, count: Array.isArray(row.groups) ? row.groups.length : 0 };
      } finally { db.close(); }
    }, ENTRY.agentId);
    check("T8a groups 快照落到 IndexedDB", snapshot !== undefined && snapshot.count > 0, JSON.stringify(snapshot));

    // 清掉 localStorage 的列表缓存，只留 IndexedDB：冷启动仍应先画列表
    await page.evaluate((agentId) => { try { localStorage.removeItem(`lifeos.groups.${agentId}`); } catch { /* 忽略 */ } }, ENTRY.agentId);
    const second = await ctx.newPage();
    await slowBoot(second, 1500);
    await second.addInitScript(PROBE, ENTRY.needle);
    await second.goto(ENTRY.url, { waitUntil: "domcontentloaded" });
    await waitNeedle(second, ENTRY.needle);
    const probe = await second.evaluate(() => window.__probe);
    check("T8b localStorage 缺失时 IndexedDB 列表先画（内容仍先出）", probe.firstContentAt !== null && probe.firstContentAt < 900, `${Math.round(probe.firstContentAt ?? -1)}ms`);
    await second.close();
    await page.close();
  }

  await ctx.close();
} finally {
  await browser.close();
}

console.log(failures.length === 0 ? "\n全部通过" : `\n失败 ${failures.length} 项：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
