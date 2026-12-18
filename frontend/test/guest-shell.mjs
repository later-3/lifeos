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
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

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

async function mockApi(page, calls, options = {}) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const DEFAULT_GUEST_SESSIONS = [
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
  ];
  let guestSessions = options.sessions ?? DEFAULT_GUEST_SESSIONS;
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    calls.push(path);
    /*
     * W9：owner-only 端点按**真实后端**回 403（C2 默认拒绝）。
     * 用来复现"切回标签页 → 访客页打 /groups、/api/agents/.../messages、/api/logs → 403"。
     */
    if (options.owner403 === true && (path.startsWith("/api/agents") || path === "/api/logs" || path === "/api/ui-prefs")) {
      calls.push(`403 ${path}`);
      return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: { code: "forbidden", message: "访客无权访问这个接口" } }) });
    }
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    // 0020：真实码探测——现在只服务**入口页**（guest-portal 的未登录探测）；workspace 的房间坐标
    // R2-125 起改按成员判（下方裸列表），不再读这里的 roomId/alreadyMember。
    if (path.startsWith("/api/guest/invite/") && options.room !== undefined) {
      return json(route, { valid: true, reason: null, alreadyMember: true, roomId: options.room.id, roomTitle: options.room.title });
    }
    // R2-125：workspace 房间坐标走 `GET /api/rooms` 裸列表（成员判，0032 过滤）；有 room 场景即返回这一间。
    if (options.room !== undefined && path === "/api/rooms") {
      return json(route, { items: [{ id: options.room.id, title: options.room.title, createdAt: options.room.createdAt ?? NOW }] });
    }
    // 0020：房间四端点（访客成员视角）；POST messages 推进消息数组，模拟服务端 seq。
    if (options.room !== undefined && path.startsWith("/api/rooms/")) {
      const parts = path.split("/");
      const roomId = decodeURIComponent(parts[3] ?? "");
      if (roomId === options.room.id) {
        if (parts[4] === "messages" && route.request().method() === "GET") return json(route, { items: options.room.messages });
        if (parts[4] === "messages" && route.request().method() === "POST") {
          const input = JSON.parse(route.request().postData() ?? "{}");
          const fulfill = () => {
            const message = {
              id: `rm_${options.room.messages.length + 1}`, roomId, seq: options.room.messages.length + 1,
              authorType: "user", authorId: "gu-1", text: typeof input.text === "string" ? input.text : "",
              createdAt: new Date().toISOString(), state: "logged", mentions: { agents: [], users: [], all: false, unknown: [] },
            };
            options.room.messages.push(message);
            return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ message }) });
          };
          // 延迟回包：给乐观条目一个稳定可断言的窗口（本机 mock 1ms 回包会闪现即撤）。
          if ((options.roomDelayMs ?? 0) > 0) setTimeout(fulfill, options.roomDelayMs);
          else fulfill();
          return;
        }
        if (parts[4] === "read" && route.request().method() === "POST") return json(route, { cursor: { consumerType: "user", consumerId: "gu-1", readSeq: options.room.messages.length } });
        if (parts.length === 4 && route.request().method() === "GET") return json(route, { room: options.room });
      }
    }
    if (path === "/api/guest/me") return json(route, { user: USER, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } });
    if (path === "/api/guest/scopes") return json(route, {
      items: [
        { agentId: "lifeosagent", agentName: "Life Agent", projectId: "workspace", projectName: "workspace" },
        { agentId: "lifeosagent", agentName: "Life Agent", projectId: "docs", projectName: "docs" },
      ],
    });
    if (path === "/api/guest/sessions/gs_mine/messages" && route.request().method() === "GET") {
      return json(route, { items: [
        { id: "m1", role: "user", text: "历史问题", at: NOW },
        { kind: "tool", id: "t1", name: "bash", status: "ok", argsSummary: "echo lifeos-ok", at: NOW },
        { id: "m2", role: "assistant", text: "历史回复", at: NOW },
      ] });
    }
    if (path === "/api/guest/sessions/gs_mine/messages" && route.request().method() === "POST") {
      calls.push(`POST ${path}`);
      return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ messageId: "u1", state: "pending" }) });
    }
    // 主人发送端点：访客**绝不允许**打到它（演示实测曾走错这条）
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/messages$/.test(path) && route.request().method() === "POST") {
      calls.push(`POST ${path}`);
      return json(route, {});
    }
    if (path === "/api/guest/sessions" && route.request().method() === "GET") return json(route, { items: guestSessions });
    if (path === "/api/guest/sessions" && route.request().method() === "POST") {
      calls.push("POST /api/guest/sessions");
      const created = {
        sessionId: "gs_new", agentId: "lifeosagent",
        title: { raw: "", display: "" },
        project: { id: "workspace", name: "workspace" },
        task: null, peer: null,
        counts: { user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 },
        time: { createdAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW },
        activity: { state: "idle" }, isDefault: false,
        guest: { userId: "gu-1", inviteId: "gi-1", username: "小明" },
      };
      guestSessions = [created, ...guestSessions];
      return json(route, { sessionId: "gs_new", title: { raw: "", display: "" }, agentId: "lifeosagent", projectId: "workspace" });
    }
    if (/^\/api\/guest\/sessions\/[^/]+\/messages$/.test(path) && route.request().method() === "GET") return json(route, { items: [] });
    if (path === "/api/guest/replies") return json(route, { items: [] });
    if (path === "/api/fs/roots") return json(route, { roots: ["/tmp/demo-project"] });
    if (path === "/api/fs/tree") return json(route, { path: new URL(route.request().url()).searchParams.get("path") ?? "", entries: [{ name: "README.md", path: "/tmp/demo-project/README.md", type: "file" }] });
    if (path === "/api/fs/content") return json(route, { path: new URL(route.request().url()).searchParams.get("path") ?? "", text: "hello" });
    if (path === "/api/events/focus" && route.request().method() === "PUT") {
      calls.push(`FOCUS ${route.request().postData() ?? ""}`);
      return json(route, {});
    }
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/entities") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }].map((entry) => ({ ...entry, kind: "ai" })) });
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
  const consoleErrors = [];
  const pageErrors = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => pageErrors.push(String(error)));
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

  // W3：访客不调 owner-only 的 ui-prefs / tasks（否则 403）；console 无 403、无 pageerror。
  const ownerOnly = calls.filter((path) => path === "/api/ui-prefs" || /\/tasks$/.test(path));
  check("T6b 访客不发起 /api/ui-prefs 与 /tasks", ownerOnly.length === 0, ownerOnly.join(" | "));
  const forbidden = consoleErrors.filter((text) => text.includes("403") || text.includes("Forbidden"));
  check("T6c 访客页 console 无 403、无 pageerror", forbidden.length === 0 && pageErrors.length === 0,
    `bad=${forbidden.slice(0, 2).join(" / ")}；pageerror=${pageErrors.slice(0, 2).join(" / ")}`);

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

/* 1b W9：回前台/上网/聚焦时访客对账**只走 guest 端点**（owner 端点回 403 也不许打） */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const calls = [];
  const bad = [];
  page.on("response", (response) => {
    if (response.status() >= 400) bad.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  await mockApi(page, calls, { owner403: true });
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForTimeout(900);

  const before = calls.filter((path) => path === "/api/guest/sessions").length;
  const ownerBefore = calls.filter((path) => path.startsWith("/api/agents") || path === "/api/logs").length;
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(1800);
  const after = calls.filter((path) => path === "/api/guest/sessions").length;
  const ownerAfter = calls.filter((path) => path.startsWith("/api/agents") || path === "/api/logs").length;
  const left = await page.evaluate(() => document.querySelector('[aria-label="会话列"]')?.innerText?.replace(/\n/g, " | ") ?? "");

  check("T44 回前台/上网/聚焦后 **0 条 4xx**（owner 端点即使回 403 也不许打）", bad.length === 0, bad.slice(0, 4).join(" | "));
  check("T45 访客对账走 guest 端点（/api/guest/sessions 再次请求）且不碰 /api/agents|/api/logs",
    after > before && ownerAfter === ownerBefore,
    `guestSessions ${before}→${after}；owner ${ownerBefore}→${ownerAfter}：${calls.filter((path) => path.startsWith("/api/")).slice(-6).join(" | ")}`);
  check("T46 对账后左栏会话仍在（列表刷新成功，不是「加载失败」）",
    /访客的会话/.test(left) && !/加载失败/.test(left), left.slice(0, 100));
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
  // 0038 显式取代：主人侧数据源 /api/agents → /api/entities（实体名册，agents 由它派生）；
  // 要求不变（主人走主人端点、访客不走——T5 锁访客侧），只换字面量。
  check("T10 主人仍走主人端点（/api/entities，0038 起取代 /api/agents）", calls.includes("/api/entities"));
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

/* 4 B3 对话区（UI 级）：同一套 MessageView + 事件帧上屏 */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  await context.addInitScript(EVENT_CHANNEL_STUB);
  const page = await context.newPage();
  const calls = [];
  await mockApi(page, calls);
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  // 假 WebSocket：先推一条 snapshot 拿到 connectionId（真实服务端建连后会发），否则 sendFocus 会因没有连接 id 而跳过。
  await page.evaluate(() => { window.__ssePush("snapshot", { connectionId: "c-guest-1" }); });
  await page.waitForTimeout(200);

  // 打开访客会话（左栏点它）
  await page.getByText("访客的会话", { exact: false }).first().click();
  await page.waitForSelector('[data-testid="guest-conversation"]', { timeout: 8000 }).catch(() => {});
  check("T17 打开访客会话 → 主人同款对话区", (await page.locator('[data-testid="guest-conversation"]').count()) === 1);
  // B 修复：输入区就是主人的 Composer（同一份），canWrite=false（访客默认）时附件禁用而不是缺席。
  await page.waitForTimeout(400);
  const composerUi = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="guest-conversation"] [data-testid="composer"]');
    const attach = [...document.querySelectorAll('[data-testid="guest-conversation"] button[aria-label="添加图片"], [data-testid="guest-conversation"] button[aria-label="添加图片（没有写权限）"]')];
    return {
      composer: composer !== null,
      textarea: composer?.querySelector("textarea") !== undefined && composer?.querySelector("textarea") !== null,
      attach: attach.length,
      attachDisabled: attach.some((el) => el.hasAttribute("disabled")),
    };
  });
  check("T41 访客输入区是主人同款 Composer（同一份结构）", composerUi.composer && composerUi.textarea, JSON.stringify(composerUi));
  check("T42 canWrite=false 时附件禁用（不是隐藏整条栏）", composerUi.attach >= 1 && composerUi.attachDisabled, JSON.stringify(composerUi));
  // 焦点：细节事件只投给"有焦点"的连接（服务端 matchesFocus），访客必须把自己的 agent/session 报上去。
  await page.waitForTimeout(500);
  const focusCalls = calls.filter((entry) => entry.startsWith("FOCUS "));
  const focusBody = focusCalls.length === 0 ? "" : focusCalls[focusCalls.length - 1] ?? "";
  check("T17a 打开访客会话后 PUT /api/events/focus，body 是访客自己的 agent/session",
    focusCalls.length >= 1 && focusBody.includes('"agentId":"lifeosagent"') && focusBody.includes('"sessionId":"gs_mine"'),
    `count=${focusCalls.length} body=${focusBody}`.slice(0, 240));
  await page.waitForTimeout(500);
  const historyText = await page.locator('[data-testid="guest-messages"]').innerText().catch(() => "");
  check("T18 历史消息经 MessageView 渲染（user + approved）", /历史问题/.test(historyText) && /历史回复/.test(historyText), historyText.replace(/\n/g, " | ").slice(0, 100));
  // 与主人同一套消息头：助手 = Agent 头像 + agentName；user = 访客自己的头像 + username。
  const headers = await page.evaluate(() => ({
    assistant: [...document.querySelectorAll('[data-testid="guest-message"][data-role="assistant"] [data-testid="message-header"]')].map((el) => el.innerText.trim()),
    user: [...document.querySelectorAll('[data-testid="guest-message"][data-role="user"] [data-testid="message-header"]')].map((el) => el.innerText.trim()),
  }));
  check("T18a 助手消息有作者名（Life Agent）+ 头像节点", headers.assistant.some((text) => text.includes("Life Agent")), JSON.stringify(headers.assistant));
  check("T18b 用户消息有作者名（访客自己）", headers.user.some((text) => text.includes("小明")), JSON.stringify(headers.user));
  // B3b：历史里的工具条目（kind:"tool"，无输出）→ 主人同一套工具行，只有名称 + argsSummary。
  const toolRow = page.locator('[data-testid="guest-message"][data-kind="tool"]');
  const toolText = await toolRow.first().innerText().catch(() => "");
  check("T24 工具条目用主人工具行渲染（名称 + argsSummary）", /bash/.test(toolText) && /echo lifeos-ok/.test(toolText), toolText.replace(/\n/g, " | "));
  const preCount = await toolRow.first().locator("pre").count();
  const toolHtml = await toolRow.first().innerHTML().catch(() => "");
  check("T25 没有工具输出（不造结果区）",
    preCount === 0 && !/tool-result|tool-output/.test(toolHtml),
    `pre=${preCount} text=${toolText.replace(/\n/g, " | ")}`);

  // 注入自己的会话帧 → 增量与工具行上屏
  await page.evaluate(() => {
    window.__ssePush("message_start", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s1" });
    window.__ssePush("delta", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s1", index: 0, text: "实时增量" });
    window.__ssePush("tool_start", { agentId: "lifeosagent", sessionId: "gs_mine", id: "t1", name: "read", arguments: { path: "README.md" } });
  });
  await page.waitForTimeout(600);
  const liveText = await page.locator('[data-testid="guest-messages"]').innerText().catch(() => "");
  check("T19 自己的会话帧上屏（增量文本 + 工具行）", /实时增量/.test(liveText) && /read/.test(liveText), liveText.replace(/\n/g, " | ").slice(-120));
  // 过程区（与主人同一套 process/responseBar）：过程条 + data-process=folded 结构
  const processUi = await page.evaluate(() => ({
    bar: document.querySelectorAll('[data-testid="guest-live"] [data-testid="response-bar"]').length,
    folded: document.querySelector('[data-testid="guest-live"] [data-process="folded"]') !== null,
    liveHeader: document.querySelector('[data-testid="guest-live"] [data-testid="message-header"]')?.innerText?.trim() ?? "",
  }));
  // 思考块（与主人同一套过程区渲染）
  await page.evaluate(() => {
    window.__ssePush("thinking", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s1", index: 1, text: "正在想：先读 README" });
  });
  await page.waitForTimeout(400);
  const thoughtText = await page.locator('[data-testid="guest-live"]').innerText().catch(() => "");
  check("T19b 思考块在过程区可见（同一组件）", /正在想：先读 README/.test(thoughtText), thoughtText.replace(/\n/g, " | ").slice(-100));
  // 响应统计：response-bar 的 summary 有内容（不是空）
  const statsText = await page.locator('[data-testid="guest-live"] [data-testid="response-summary"]').innerText().catch(() => "");
  check("T19c 响应统计可见（过程摘要非空）", statsText.trim() !== "" && /工具|步骤|思考|秒/.test(statsText), statsText);
  /*
   * A 修复：一轮结束时，历史里的最终回复与流式块**不能同时出现**。
   * 这里让流式正文与历史最后一条 assistant 相同（"历史回复"），再注入 turn done → 补拉后只应剩一条。
   */
  await page.evaluate(() => {
    window.__ssePush("message_start", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s9" });
    window.__ssePush("delta", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s9", index: 0, text: "历史回复" });
    window.__ssePush("turn", { agentId: "lifeosagent", sessionId: "gs_mine", state: "idle" });
  });
  await page.waitForTimeout(1600);
  const dup = await page.evaluate(() => {
    const text = [...document.querySelectorAll('[data-testid="guest-messages"]')].map((el) => el.innerText).join("");
    return { occurrences: text.split("历史回复").length - 1, live: document.querySelectorAll('[data-testid="guest-live"]').length };
  });
  check("T40 回复不重复渲染（同一句只出现一次，流式块已清）", dup.occurrences === 1 && dup.live === 0, JSON.stringify(dup));
  check("T19a 流式行的过程区出现（response-bar + data-process=folded，且头像是 Agent）",
    processUi.bar >= 1 && processUi.folded && /Life Agent/.test(processUi.liveHeader), JSON.stringify(processUi));

  // 别人的会话帧 → 不进界面
  await page.evaluate(() => {
    window.__ssePush("delta", { agentId: "lifeosagent", sessionId: "gs_other", segment: "s9", index: 0, text: "别人的内容" });
  });
  await page.waitForTimeout(400);
  const afterForeign = await page.locator('[data-testid="guest-messages"]').innerText().catch(() => "");
  check("T20 别人的帧被丢弃（界面不变）", !/别人的内容/.test(afterForeign));

  // 发送：乐观消息 + pending；再注入 approved 帧 → 提示撤掉、回复出现
  // B 修复后输入区是主人的 Composer：文字框 `aria-label="输入消息"`，发送钮 `aria-label="发送"`。
  await page.locator('[data-testid="guest-conversation"] textarea[aria-label="输入消息"]').fill("我要问一个问题");
  await page.locator('[data-testid="guest-conversation"] button[aria-label="发送"]').click();
  await page.waitForTimeout(500);
  const sentText = await page.locator('[data-testid="guest-messages"]').innerText();
  check("T21 发送后自己的消息出现 + 「等待主人处理」", /我要问一个问题/.test(sentText) && (await page.locator('[data-testid="guest-pending"]').count()) === 1, sentText.replace(/\n/g, " | ").slice(-100));
  const composerAfterSend = await page.locator('[data-testid="guest-conversation"] textarea[aria-label="输入消息"]').inputValue().catch(() => "MISSING");
  check("T21b 发送成功后输入框已清空", composerAfterSend === "", `value=${JSON.stringify(composerAfterSend)}`);
  const messagePosts = calls.filter((entry) => entry.startsWith("POST ") && entry.includes("/messages"));
  check("T21a 发送走 guest 端点（不是 /api/agents/.../messages）",
    messagePosts.includes("POST /api/guest/sessions/gs_mine/messages")
    && !messagePosts.some((entry) => entry.includes("/api/agents/")),
    messagePosts.join(" | "));

  await page.evaluate(() => {
    window.__ssePush("message_start", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s2" });
    window.__ssePush("delta", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s2", index: 0, text: "批准后的回复" });
    window.__ssePush("message_end", { agentId: "lifeosagent", sessionId: "gs_mine", segment: "s2" });
    // 不推 turn idle：那会触发"补拉历史 + 清流式"，而 mock 历史里没有这句，属于另一条断言（T40）的事。
  });
  await page.waitForTimeout(700);
  const approvedText = await page.locator('[data-testid="guest-messages"]').innerText();
  check("T22 approved 帧到达后 pending 撤掉、回复出现", /批准后的回复/.test(approvedText) && (await page.locator('[data-testid="guest-pending"]').count()) === 0, approvedText.replace(/\n/g, " | ").slice(-100));

  // 访客看不到主人动作
  const ownerActions = await page.evaluate(() => ({
    settings: document.querySelectorAll('button[aria-label="设置"]').length,
    agentActions: document.querySelectorAll('button[aria-label^="配置 "], button[aria-label="删除助手"]').length,
    retry: document.querySelectorAll('button[aria-label*="重试"]').length,
  }));
  check("T23 访客对话区没有主人动作（设置/配置/删除/重试）",
    ownerActions.settings === 0 && ownerActions.agentActions === 0 && ownerActions.retry === 0, JSON.stringify(ownerActions));
  const sessionActions = await page.evaluate(() => ({
    rename: document.querySelectorAll('button[aria-label="重命名会话"]').length,
    remove: document.querySelectorAll('button[aria-label="删除会话"]').length,
    history: document.querySelectorAll('button[aria-label="会话历史"]').length,
  }));
  check("T23a 访客会话行没有「重命名/删除/历史」动作",
    sessionActions.rename === 0 && sessionActions.remove === 0 && sessionActions.history === 0, JSON.stringify(sessionActions));
  await context.close();
}

/* 5 注册后不刷新就进新壳（B3 修复：principal 重新解析） */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  await context.addInitScript(() => {
    try { localStorage.setItem("lifeos.guest.api", "mock"); } catch { /* 隐私模式 */ }
  });
  const page = await context.newPage();
  const calls = [];
  await mockApi(page, calls);
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 }).catch(() => {});
  await page.locator('[data-testid="guest-username"]').fill("新访客");
  await page.locator('[data-testid="guest-email"]').fill("fresh@example.com");
  // 标记：注册成功后的"进入新壳"走**同 URL 重载**（真实链路实测：单页重解析不可靠）。
  // 重载后新文档里这个标记不存在 → 用它证明重载确实发生，而不是断言"看起来进了壳"。
  await page.evaluate(() => { window.__beforeRegister = true; });
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForTimeout(2000);
  const reloaded = await page.evaluate(() => typeof window.__beforeRegister === "undefined").catch(() => false);
  const after = await page.evaluate(() => ({
    rail: document.querySelector('nav[aria-label="左侧图标轨"]') !== null,
    agentsColumn: document.querySelector('[aria-label="助手列"]') !== null,
    portalBanner: (document.body.innerText ?? "").includes("Life OS · 访客"),
    portalScopes: document.querySelector('[data-testid="guest-scopes"]') !== null,
  }));
  check("T26 注册成功 → 同 URL 重载进入新壳（有助手列、无旧门户）",
    reloaded && after.rail && after.agentsColumn && after.portalBanner === false && after.portalScopes === false,
    `${JSON.stringify(after)} reloaded=${reloaded}`);
  await context.close();
}

/* 6 访客无会话时能建第一个会话并拿到输入框（演示阻塞修复） */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  await context.addInitScript(EVENT_CHANNEL_STUB);
  const page = await context.newPage();
  const calls = [];
  await mockApi(page, calls, { sessions: [] });
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-header"], [aria-label="会话列"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(700);

  const newButton = page.getByRole("button", { name: "在 workspace 新建会话" });
  const disabled = await newButton.isDisabled().catch(() => true);
  check("T27 访客无会话时「新建会话」不是 disabled", disabled === false, `disabled=${disabled}`);

  await newButton.click();
  await page.waitForTimeout(1200);
  const created = await page.evaluate(() => ({
    posted: true,
    rows: document.querySelectorAll('[aria-label="会话列"] [role="button"]').length,
    composer: document.querySelector('[data-testid="guest-conversation"] textarea[aria-label="输入消息"]') !== null,
  }));
  check("T28 点「＋」→ POST /api/guest/sessions，出现会话行 + 输入框",
    calls.includes("POST /api/guest/sessions") && created.composer === true, JSON.stringify(created));

  // (1) 新会话必须进"自己的会话集合"，否则它的 turn/delta 会被 guestLive 丢掉（既没实时也不补拉）。
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.__ssePush("turn", { agentId: "lifeosagent", sessionId: "gs_new", state: "running" });
    window.__ssePush("delta", { agentId: "lifeosagent", sessionId: "gs_new", segment: "n1", index: 0, text: "新会话的增量" });
  });
  await page.waitForTimeout(600);
  const newLive = await page.locator('[data-testid="guest-messages"]').innerText().catch(() => "");
  check("T43 新建会话的帧能进来（界面出现增量，不是被丢弃）", /新会话的增量/.test(newLive), newLive.replace(/\n/g, " | ").slice(-80));
  await context.close();
}

/* 7 入口 → 注册 → 再次 me → 进新壳（真实链路形状：先 401，注册后才 200） */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  let registered = false;
  const counts = { me: 0, register: 0 };
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    // 模式探测：真后端形状（200 + valid 布尔）
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/guest/invite/K7QM9XPW4TRZ") return json(route, { valid: true, reason: null, note: "邀请" });
    // 关键：注册前 me 是 401（真实"未登录"），注册成功后才是 200
    if (path === "/api/guest/me") {
      counts.me += 1;
      return registered
        ? json(route, { user: USER, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } })
        : json(route, { error: { code: "invalid_credentials", message: "请先登录" } }, 401);
    }
    if (path === "/api/guest/register" && method === "POST") {
      counts.register += 1;
      registered = true;
      return json(route, { user: USER, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } });
    }
    if (path === "/api/guest/scopes") return json(route, { items: [{ agentId: "lifeosagent", agentName: "Life Agent", projectId: "workspace", projectName: "workspace" }] });
    if (path === "/api/guest/sessions") return json(route, { items: [] });
    if (path === "/api/guest/replies") return json(route, { items: [] });
    return json(route, {});
  });
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 }).catch(() => {});
  const entry = await page.evaluate(() => ({
    form: document.querySelector('[data-testid="guest-username"]') !== null,
    portal: (document.body.innerText ?? "").includes("进入对话空间"),
  }));
  check("T29 先 401 → 落在入口页（不是新壳）", entry.form && entry.portal, JSON.stringify(entry));

  await page.locator('[data-testid="guest-username"]').fill("过渡访客");
  await page.locator('[data-testid="guest-email"]').fill("transition@example.com");
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForTimeout(2200);
  const after = await page.evaluate(() => ({
    rail: document.querySelector('nav[aria-label="左侧图标轨"]') !== null,
    agentsColumn: document.querySelector('[aria-label="助手列"]') !== null,
    portal: (document.body.innerText ?? "").includes("进入对话空间"),
  }));
  check("T30 注册后**再次请求 /api/guest/me**（读侧真的重跑）", counts.me >= 2, `me=${counts.me} register=${counts.register}`);
  check("T31 注册后进入新壳（无入口页表单）", after.rail && after.agentsColumn && after.portal === false, JSON.stringify(after));
  await context.close();
}

/* 8 按权限渲染（D2 /api/me）：入口由 capabilities 决定，不再看 principal.kind */
async function ownerPageWithCaps(canAdmin, canWrite) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/me") return json(route, { kind: "user", user: { id: "xu", username: "xu" }, capabilities: { canAdmin, canWrite } });
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/entities") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path)) return json(route, { items: [] });
    return json(route, {});
  });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(900);
  const state = await page.evaluate(() => ({
    settings: document.querySelectorAll('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').length,
    attach: document.querySelectorAll('button[aria-label="添加图片"], button[aria-label="添加图片（没有写权限）"]').length,
    attachDisabled: [...document.querySelectorAll('button[aria-label="添加图片"], button[aria-label="添加图片（没有写权限）"]')].some((el) => el.hasAttribute("disabled")),
    capsNotice: document.querySelectorAll('[data-testid="caps-notice"]').length,
  }));
  return { context, state };
}

{
  const { context, state } = await ownerPageWithCaps(false, false);
  check("T32 canAdmin:false/canWrite:false → 设置入口不存在、写入口（附件）禁用",
    state.settings === 0 && state.attach >= 1 && state.attachDisabled, JSON.stringify(state));
  await context.close();
}
{
  const { context, state } = await ownerPageWithCaps(true, true);
  check("T33 canAdmin:true/canWrite:true → 设置入口在、写入口可用",
    state.settings === 1 && state.attach >= 1 && state.attachDisabled === false, JSON.stringify(state));
  await context.close();
}

/* 9 访客文件树（同一组件、按需加载；canWrite=false 时选目录禁用） */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const calls = [];
  await mockApi(page, calls);
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  await page.getByText("访客的会话", { exact: false }).first().click();
  await page.waitForSelector('[data-testid="guest-conversation"]', { timeout: 8000 }).catch(() => {});
  await page.locator('[data-testid="guest-files-toggle"]').click();
  await page.waitForTimeout(800);
  const tree = await page.evaluate(() => {
    const rootButton = [...document.querySelectorAll("button")].find((el) => (el.getAttribute("title") ?? "").startsWith("没有写权限：") || (el.getAttribute("title") ?? "") === "/tmp/demo-project");
    return {
      rootsCalled: true,
      readme: document.body.innerText.includes("README.md"),
      rootButtonFound: rootButton !== undefined,
      switcherDisabled: rootButton?.hasAttribute("disabled") ?? null,
      treeTitle: rootButton?.getAttribute("title") ?? "",
    };
  });
  check("T34 访客能打开主人同一套文件树（按需加载后出现 README.md）", tree.readme, JSON.stringify(tree));
  check("T35 canWrite=false 时选目录（写入口）禁用而不是隐藏", tree.switcherDisabled === true, tree.treeTitle);
  await context.close();
}

/* 5 访客房间（0020 · W3.5）：探测到房间 → 默认进房；历史/发言/互切/刷新恢复 */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const calls = [];
  const ROOM = {
    id: "room_demo", title: "前端组同步", ownerUserId: "usr_owner", speakMode: "all", createdAt: NOW,
    members: [
      { principalType: "user", principalId: "usr_owner", role: "owner", displayName: "房主" },
      { principalType: "agent", principalId: "lifeosagent", role: "member", displayName: "Life OS Agent" },
      { principalType: "user", principalId: "gu-1", role: "member", displayName: "小明" },
    ],
  };
  const roomMessages = [
    { id: "rm_1", roomId: ROOM.id, seq: 1, authorType: "user", authorId: "usr_owner", text: "房主先说的话", createdAt: NOW, state: "logged", mentions: { agents: [], users: [], all: false, unknown: [] } },
    { id: "rm_2", roomId: ROOM.id, seq: 2, authorType: "agent", authorId: "lifeosagent", text: "agent 的回复", createdAt: NOW, state: "logged", mentions: { agents: [], users: [], all: false, unknown: [] } },
  ];
  await mockApi(page, calls, { room: { ...ROOM, messages: roomMessages }, roomDelayMs: 900 });
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForTimeout(900);
  check("R1 探测到房间 → 默认进房间视图（不落 1:1 空态）", (await page.locator('[data-testid="guest-room"]').count()) === 1);
  check("R2 房间名与成员数来自探测/详情（0027：成员条改头像条，数在 aria-label）", ((await page.locator('[data-testid="guest-room-title"]').innerText().catch(() => "")) === "前端组同步")
    && ((await page.locator('[data-testid="guest-room-members"]').getAttribute("aria-label").catch(() => "")).includes("3 位"))
    && ((await page.locator('[data-testid="guest-room-members"] [data-testid^="room-member-"]').count()) === 3));
  check("R3 进房先拉历史：房主的话在场（含 agent 作者行）", (await page.locator('[data-testid="guest-room-message"]').count()) === 2
    && await page.locator('[data-testid="guest-room-message"][data-author-type="user"][data-author-id="usr_owner"]').count() === 1);
  const headerButtons = await page.evaluate(() => [...document.querySelectorAll('[data-testid="guest-room"] header button')]
    .map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? ""));
  // 0026：头部多了一个只读成员入口（「点开查看」，无管理语义）；0033：又加了「房间会话」抽屉入口——
  // 两者都不是管理入口。0033 加按钮时漏改了这条期望串（基点实测存量红，0037 修正为现状）；管理入口仍然一个不许有。
  check("R4 无任何管理入口（头部只有 返回/成员查看(只读)/房间会话/会话/登出）",
    headerButtons.join("|") === "返回会话列表|房间成员（3 位），点开查看|房间会话|会话|登出", headerButtons.join("|"));

  // 发言：Composer 填入 → Enter → 乐观上屏 → POST 回包后权威落位、乐观撤除、输入框清空
  const composer = page.locator('[data-testid="guest-room"] textarea').first();
  await composer.fill("访客的一条发言");
  await composer.press("Enter");
  await page.waitForSelector('[data-testid="guest-room-optimistic"]', { timeout: 4000 }).catch(() => {});
  check("R5 发言立即上屏（乐观条目不等刷新）", (await page.locator('[data-testid="guest-room-optimistic"]').count()) === 1);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="guest-room-message"]').length === 3
    && document.querySelector('[data-testid="guest-room-optimistic"]') === null, { timeout: 6000 }).catch(() => {});
  const afterSend = {
    messages: await page.locator('[data-testid="guest-room-message"]').count(),
    optimistic: await page.locator('[data-testid="guest-room-optimistic"]').count(),
    own: await page.locator('[data-testid="guest-room-message"][data-author-id="gu-1"]').count(),
    cleared: (await composer.inputValue().catch(() => "x")) === "",
  };
  check("R6 权威条目落位、乐观撤除、输入框清空", afterSend.messages === 3 && afterSend.optimistic === 0 && afterSend.own === 1 && afterSend.cleared, JSON.stringify(afterSend));

  // 互切：回 1:1（未选会话 → 空态，但空态也带「回房间」入口，不会掉进回不去的死路）
  await page.locator('[data-testid="guest-room-sessions"]').click();
  await page.waitForTimeout(700);
  check("R7 点「会话」离开房间：空态可回（guest-open-room 在）", (await page.locator('[data-testid="guest-no-session"]').count()) === 1
    && (await page.locator('[data-testid="guest-open-room"]').count()) === 1);
  await page.locator('[data-testid="guest-open-room"]').click();
  await page.waitForTimeout(700);
  check("R8 点「房间」回到房间视图", (await page.locator('[data-testid="guest-room"]').count()) === 1);

  // 刷新恢复：靠 cookie + invite 探测（不靠 localStorage 存 roomId）
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(900);
  const afterReload = {
    room: await page.locator('[data-testid="guest-room"]').count(),
    messages: await page.locator('[data-testid="guest-room-message"]').count(),
  };
  check("R9 刷新后仍在房间视图、历史完整不重复", afterReload.room === 1 && afterReload.messages === 3, JSON.stringify(afterReload));

  // —— 0026（R2.1-134）：@ 补全 + 只读成员面板 ——
  // R10：打 @ 出候选。fixture 上 displayName 与 principalId 不同字串（Life OS Agent vs lifeosagent），
  // 取错字段必红；候选数据来自已拉的详情（calls 里不应出现新的 /api/rooms/:id 之外的成员请求）。
  const callsBeforeMention = calls.length;
  const composerM = page.locator('[data-testid="guest-room"] textarea').first();
  await composerM.click();
  await composerM.fill("@");
  await page.waitForSelector('[data-testid="mention-palette"]', { timeout: 4000 });
  const palette = await page.evaluate(() => ({
    rows: document.querySelectorAll('[data-testid="mention-palette"] [data-testid^="mention-member-"]').length,
    agentRow: document.querySelector('[data-testid="mention-member-lifeosagent"]')?.textContent ?? "",
  }));
  check("R10 打 @ → 补全候选列出全部成员（含 Agent 行与角色徽章）",
    palette.rows === 3 && palette.agentRow.includes("Life OS Agent") && palette.agentRow.includes("Agent"), JSON.stringify(palette));
  check("R10b 候选零新增请求（数据来自已拉的 detail.members）", calls.length === callsBeforeMention, JSON.stringify(calls.slice(callsBeforeMention)));
  // R11：选候选 → 插入正文的名字 = displayName（与后端解析同一份；插入含尾随空格，主人 pickMention 同款）。
  await page.locator('[data-testid="mention-member-lifeosagent"]').click();
  const inserted = await composerM.inputValue();
  check("R11 选候选 → 插入「@Life OS Agent 」（displayName，非 id/username）", inserted === "@Life OS Agent ", JSON.stringify(inserted));
  // R12：发送原文 = 插入文本（send trim 后）。mock 只回显不解析（不 reimplement parseMentions）；
  // 真后端对 @displayName 的解析由 ui-room-mentions owner 段隔离实例证明（guest 与 owner 同端点同正文形状）。
  const postedM = page.waitForResponse((r) => r.url().includes("/api/rooms/room_demo/messages") && r.request().method() === "POST", { timeout: 6000 }).catch(() => null);
  await composerM.press("Enter");
  const postM = await postedM;
  const sentText = postM !== null ? ((JSON.parse(postM.request()?.postData() ?? "{}").text) ?? null) : null;
  check("R12 POST 原文 = 插入的 @名字（前端不转换）", postM !== null && sentText === "@Life OS Agent", JSON.stringify(sentText));
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="guest-room-message"]').length === 4, { timeout: 6000 }).catch(() => {});
  check("R12b 发送后该行无 unknown 红字", await page.locator('[data-testid="guest-room-message"]').last().locator('[data-testid="guest-room-unknown-mention"]').count() === 0);
  // R13：顶栏成员条可点 → 只读面板列出成员（头像+名字+角色由宿主下发）。
  await page.locator('[data-testid="guest-room-members"]').click();
  await page.waitForSelector('[data-testid="room-members-list"]', { timeout: 4000 });
  const drawerRows = await page.evaluate(() => [...document.querySelectorAll('[data-testid="room-members-list"] li')].map((li) => li.textContent ?? ""));
  check("R13 面板列出 3 位成员（房主/Life OS Agent/小明）",
    drawerRows.length === 3 && drawerRows.join("|").includes("房主") && drawerRows.join("|").includes("Life OS Agent") && drawerRows.join("|").includes("小明"), JSON.stringify(drawerRows));
  // R14：结构性只读 —— 管理控件根本不在 DOM（不传 props = 不渲染），不是 disabled 冒充。
  const readonly = await page.evaluate(() => ({
    add: document.querySelectorAll('[data-testid="room-members-add"]').length,
    removes: document.querySelectorAll('[data-testid^="room-member-remove-"]').length,
    addSubmit: document.querySelectorAll('[data-testid="room-add-submit"]').length,
  }));
  check("R14 无任何管理入口（添加区块/移出按钮都不在 DOM）", readonly.add === 0 && readonly.removes === 0 && readonly.addSubmit === 0, JSON.stringify(readonly));
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-testid="room-members-list"]', { state: "detached", timeout: 4000 }).catch(() => {});
  check("R14b Esc 关面板（Modal 栈顶处理复用）", (await page.locator('[data-testid="room-members-list"]').count()) === 0);

  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
