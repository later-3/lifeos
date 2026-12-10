#!/usr/bin/env node
/**
 * B1（单壳）的界面契约：`/g/<码>` 登录后渲染**主人那套 App**，只是没有主人专属入口。
 *
 * 锁什么：
 * 1. 访客侧三栏骨架存在（图标轨 / 助手列 / 会话列），且顶栏有身份与登出；
 * 2. 访客侧**没有**设置按钮、没有助手行的「配置/删除」；
 * 3. 访客侧**不调用**主人端点（`/api/agents` 等），身份判定不把主人判成访客；
 * 4. 主人路径（`/`）三栏 + 设置按钮 + 助手行动作照旧（防回归）。
 *
 * 运行：`APP_URL=http://localhost:5176 node frontend/test/guest-shell.mjs`
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = new Date().toISOString();
const USER = { id: "gu-1", inviteId: "gi-1", username: "小明", email: "ming@example.com", status: "active", createdAt: NOW };

const browser = await chromium.launch({ headless: true });

async function mockApi(page, calls) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    calls.push(path);
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/guest/me") return json(route, { user: USER, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } });
    if (path === "/api/guest/scopes") return json(route, {
      items: [
        { agentId: "lifeosagent", agentName: "Life Agent", projectId: "workspace", projectName: "workspace" },
        { agentId: "lifeosagent", agentName: "Life Agent", projectId: "docs", projectName: "docs" },
      ],
    });
    if (path === "/api/guest/sessions") return json(route, {
      items: [
        {
          sessionId: "gs_mine", agentId: "lifeosagent",
          title: { raw: "访客的会话", display: "访客的会话" },
          project: { id: "workspace", name: "workspace" },
          task: null, peer: null,
          counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
          time: { createdAt: NOW, lastMessageAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW },
          activity: { state: "idle" }, isDefault: false,
          guest: { userId: "gu-1", inviteId: "gi-1", username: "小明" },
        },
      ],
    });
    if (path === "/api/guest/replies") return json(route, { items: [] });
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path)) return json(route, { items: [] });
    return json(route, {});
  });
}

/* 1 访客：同一个壳，没有主人入口 */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const calls = [];
  const sockets = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  await mockApi(page, calls);
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForTimeout(900);

  const shell = await page.evaluate(() => {
    const box = (selector) => {
      const element = document.querySelector(selector);
      if (element === null) return null;
      const rect = element.getBoundingClientRect();
      return { w: Math.round(rect.width), h: Math.round(rect.height) };
    };
    return {
      rail: box('nav[aria-label="左侧图标轨"]'),
      agentsColumn: box('[aria-label="助手列"]'),
      sessionsColumn: box('[aria-label="会话列"]'),
      groups: box('[data-testid="groups-panel"]'),
      settings: document.querySelectorAll('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').length,
      agentActions: document.querySelectorAll('button[aria-label^="配置 "], button[aria-label="删除助手"]').length,
      identity: document.querySelector('[data-testid="guest-identity"]')?.textContent?.trim() ?? "",
      logout: document.querySelectorAll('[data-testid="guest-logout"]').length,
    };
  });
  check("T1 访客三栏骨架存在（几何 > 0）",
    shell.rail !== null && shell.rail.w > 0 && shell.agentsColumn !== null && shell.agentsColumn.w > 200
    && shell.sessionsColumn !== null && shell.sessionsColumn.w > 200 && shell.groups !== null,
    JSON.stringify({ rail: shell.rail, agents: shell.agentsColumn, sessions: shell.sessionsColumn }));
  check("T2 访客没有「设置」入口", shell.settings === 0, `settings=${shell.settings}`);
  check("T3 访客没有助手行的「配置/删除」", shell.agentActions === 0, `actions=${shell.agentActions}`);
  check("T4 顶栏显示访客用户名 + 登出", /小明/.test(shell.identity) && shell.logout === 1, `${shell.identity} / logout=${shell.logout}`);
  check("T5 访客不调用主人端点（/api/agents|/api/profile|/groups）",
    !calls.includes("/api/agents") && !calls.includes("/api/profile") && !calls.some((path) => path.endsWith("/groups")),
    calls.filter((path) => !path.startsWith("/api/guest")).slice(0, 6).join(" | "));
  check("T6 访客拿自己的身份（/api/guest/me 被调用）", calls.includes("/api/guest/me"));
  // B1 追加：访客也连同一条事件通道（不是轮询）。
  check("T6a 访客连接 /api/events（WebSocket）", sockets.some((url) => url.includes("/api/events")), sockets.slice(0, 2).join(" | "));

  const left = await page.evaluate(() => ({
    agents: document.querySelector('[aria-label="助手列"]')?.innerText?.replace(/\n/g, " | ") ?? "",
    sessions: document.querySelector('[aria-label="会话列"]')?.innerText?.replace(/\n/g, " | ") ?? "",
    guestOwnerGroup: document.querySelectorAll('[data-testid="guest-owner-group"]').length,
  }));
  check("T13 访客左栏出现助手行（scopes 聚合）", /Life Agent/.test(left.agents), left.agents.slice(0, 80));
  check("T14 访客左栏按项目分组（workspace + docs 两个项目头）",
    /workspace/.test(left.sessions) && /docs/.test(left.sessions), left.sessions.slice(0, 120));
  check("T15 会话行 title 与主人同款（title.display）", /访客的会话/.test(left.sessions), left.sessions.slice(0, 120));
  check("T16 访客身份下没有主人侧的「访客」组", left.guestOwnerGroup === 0, `group=${left.guestOwnerGroup}`);
  await context.close();
}

/* 2 主人路径照旧 */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const calls = [];
  await mockApi(page, calls);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  const owner = await page.evaluate(() => ({
    rail: document.querySelector('nav[aria-label="左侧图标轨"]') !== null,
    agents: document.querySelector('[aria-label="助手列"]') !== null,
    sessions: document.querySelector('[aria-label="会话列"]') !== null,
    settings: document.querySelectorAll('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').length,
    agentActions: document.querySelectorAll('button[aria-label^="配置 "]').length,
    guestIdentity: document.querySelectorAll('[data-testid="guest-identity"]').length,
  }));
  check("T7 主人三栏 + 设置入口照旧", owner.rail && owner.agents && owner.sessions && owner.settings === 1, JSON.stringify(owner));
  check("T8 主人助手行仍有「配置」动作", owner.agentActions >= 1, `actions=${owner.agentActions}`);
  check("T9 主人看不到访客身份/登出", owner.guestIdentity === 0);
  check("T10 主人仍走 /api/agents", calls.includes("/api/agents"));
  // 主人侧「访客」组仍在（B2 只在访客身份下隐藏它）。
  await page.waitForTimeout(400);
  const ownerGuestGroup = await page.locator('[data-testid="guest-owner-group"]').count();
  check("T11 主人路径仍显示「访客」组（未被 B2 误删）", ownerGuestGroup === 1, `group=${ownerGuestGroup}`);
  await context.close();
}

/* 3 访客实时帧过滤（B1 追加）：同一条事件通道，只收自己的会话帧 */
{
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  const calls = [];
  await mockApi(page, calls);
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  const filtered = await page.evaluate(async () => {
    const mod = await import("/src/api/guest-live.ts");
    const store = mod.createGuestLiveStore();
    const own = new Set(["gs_mine"]);
    const mine = store.apply({ sessionId: "gs_mine", type: "delta", delta: "你好" }, own);
    const foreign = store.apply({ sessionId: "gs_other", type: "delta", delta: "别人的" }, own);
    return { mine, foreign, text: store.textOf("gs_mine"), foreignText: store.textOf("gs_other") };
  });
  check("T11 属于自己会话的帧被收下（正文写入 store）", filtered.mine === true && filtered.text === "你好", JSON.stringify(filtered));
  check("T12 不属于自己的帧被丢弃（不渲染、不报错）", filtered.foreign === false && filtered.foreignText === "", JSON.stringify(filtered));
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
