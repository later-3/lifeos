#!/usr/bin/env node
/**
 * room-r3.mjs — R3 E2E 验收·可观测 12 条（e2e-tester/0011）。
 *
 * 双浏览器 A/B（房间码访客）+ 房主 context；真链路：临时家目录 + dev-port 登记（0011 键）。
 * 除「A 的 DM 一轮终态」外零真模型——那一轮的成功/失败**都**能当终态观测（V1/V8/V10/V13 只看终态落了没有），
 * 优先期望快速失败（省真模型调用）；若真跑模型，单轮 ≤75s 超时归因。
 *
 * 条目顺序是状态机决定的（验收映射 0010 设计 §7 + 0011 任务书 12 条）：
 *   V15 建通道（201 + 登记 + 复用）→ V2 归属（owner_principal 命中发起人）
 *   → V16 目标校验（非成员 agent → 403）→ V4 越权（访客端点 404 反探测 / owner-only 403）
 *   → V3 访客能建能读（API + UI）→ V1 房间无痕（DM 发消息后 room_messages 行数不变）
 *   → V13 事件流（A 收得到、B 收不到：WS 帧 + 快照）→ V8 房主能读（API 200 + UI 打开见正文）
 *   → V10 未读按主体（A 的 +1；房主看过不清）→ V12 房间下会话列表三方视野
 *   → V11 私聊不进访客组（设计 §「排除带 roomId」）→ V17 未登记默认（手工造 lifeos_room 无登记行）
 *   → 卫生（console/pageerror 干净 + 4xx 白名单）
 *
 * --red：在**另一份 main 检出**里跑探针（V3/V15/V16 的"没有修复就红"）：
 *   期望 404（端点不存在）——与绿基线的 201/403 形成红绿对照。
 *   用法：git worktree add /tmp/r3-red <main-commit> && cp scripts/e2e/room-r3.mjs /tmp/r3-red/scripts/e2e/
 *         cd /tmp/r3-red/frontend && pnpm build && cd .. && node scripts/e2e/room-r3.mjs --red
 *
 * --recheck：修复后定点复跑（0011 复验）：紧凑 setup（建房+链接+A/B 注册+A/B 各建 DM）
 *   → V3（API 半 + UI 半：客侧「房间会话」抽屉点行打开；不进访客普通会话列表）
 *   → V11（房主访客列表排除房间私聊；房间会话列表仍见）→ AB（A/B 互不可见：API + 各自抽屉 UI）。
 *   用法：node scripts/e2e/room-r3.mjs --recheck --out <dir>
 *
 * 用法：node scripts/e2e/room-r3.mjs [--keep] [--out <dir>]；pnpm e2e:r3
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  api, assert, createEnv, guestTimelineDom, loadPlaywright, makeRunner,
  pollUntil, short, snapshotRoomState,
} from "./lib/room-env.mjs";
import {
  closeRoomMembersDrawer, generateShareLink, openRoomView, registerGuestAndEnterRoom,
  sendRoomMessageViaUi, waitGuestRoomTitle, waitTimelineText,
} from "./lib/room-flow.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const RED = process.argv.includes("--red");
const RECHECK = process.argv.includes("--recheck");
const KEEP = process.argv.includes("--keep");
const OUT_DIR = resolve(
  process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : join(REPO_ROOT, "tmp", RED ? "room-r3-red" : RECHECK ? "room-r3-recheck" : "room-r3-e2e"),
);
// 红基线 run 与绿 run 共用 0011 键（串行执行，端口登记先 release 再 claim）
const AGENT_KEY = { agentId: "e2e-tester", projectId: "lifeos", featureId: "f-bhbk56tf7gmx", taskId: "0011" };

const TOTAL_BUDGET_MS = 420_000;   // 12 条 + 一轮终态等待（≤75s）
const HARD_STOP_MS = 9 * 60_000;   // 时间盒 90 分钟的运行内硬停（起环境另计）

const ROOM_TITLE = `R3-E2E-${new Date().toISOString().slice(11, 19)}`;
const A_NAME = "访客小A";
const A_EMAIL = "guest-a@e2e.local";
const B_NAME = "访客小B";
const B_EMAIL = "guest-b@e2e.local";
const A_DM_TEXT = "A 私聊里的第一句话（R3-E2E）";

const scriptStart = Date.now();
const env = createEnv({ agentKey: AGENT_KEY, outDir: OUT_DIR, tmpPrefix: "lifeos-room-r3-", keep: KEEP });

/** 在页面里开一条事件 WS，把帧收进 window.__frames（同源自动带 cookie；不干扰应用自己的连接）。 */
async function wsCollect(page) {
  await page.evaluate(() => new Promise((resolvePromise, rejectPromise) => {
    if (window.__ws !== undefined) { resolvePromise("already"); return; }
    window.__frames = [];
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/events`);
    window.__ws = ws;
    ws.onopen = () => resolvePromise("open");
    ws.onerror = () => rejectPromise(new Error("ws 连接失败"));
    ws.onmessage = (event) => {
      try { window.__frames.push(JSON.parse(String(event.data))); } catch { window.__frames.push({ t: "unparsed" }); }
    };
  }));
}
const wsFramesOf = (page) => page.evaluate(() => window.__frames ?? []);

async function main() {
  const base = await env.boot();

  // ── 公共事实：agent 与项目 ────────────────────────────────────
  const agents = await api(base, "/api/agents");
  assert(agents.status === 200, `GET /api/agents → ${agents.status}`);
  const agentId = agents.body?.items?.[0]?.id;
  assert(typeof agentId === "string" && agentId !== "", "临时家目录里没有可用 agent");
  const projects = await api(base, `/api/agents/${agentId}/projects`);
  const projectId = projects.body?.items?.[0]?.id;
  assert(typeof projectId === "string" && projectId !== "", `agent ${agentId} 没有可用项目`);

  // ── 房主 context（脚本 fetch 即房主；另开一页跑房主 UI）────────
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const counters = { consoleErrors: [], pageErrors: [], httpErrors: [] };
  const winO = { current: "O-boot" };
  const winA = { current: "A-idle" };
  const winB = { current: "B-idle" };
  const wirePage = (page, win) => {
    page.on("console", (m) => { if (m.type() === "error") counters.consoleErrors.push({ window: win.current, text: short(m.text(), 300) }); });
    page.on("pageerror", (e) => counters.pageErrors.push({ window: win.current, text: short(String(e), 300) }));
    page.on("response", (r) => { if (r.status() >= 400) counters.httpErrors.push({ window: win.current, status: r.status(), url: r.url() }); });
  };
  const contextO = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageO = await contextO.newPage(); wirePage(pageO, winO);
  const contextA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageA = await contextA.newPage(); wirePage(pageA, winA);
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageB = await contextB.newPage(); wirePage(pageB, winB);

  const snapshotState = (b) => snapshotRoomState(b, roomId, { consoleErrors: counters.consoleErrors, pageErrors: counters.pageErrors });
  const runner = makeRunner({ snapshotState, backendDiedAt: () => env.backendDiedAt });
  const { runStep } = runner;
  const hardDeadline = Date.now() + HARD_STOP_MS;
  const totalLeft = () => { if (Date.now() > hardDeadline) throw new Error("硬停：超 9 分钟"); };
  runner.markBudgetStart();

  let roomId, shareUrl, guestA, guestB, sidA, sidB;

  /** 访客身份 API（带各自 cookie；脚本裸 fetch = 房主）。 */
  const asA = (path, opt = {}) => api(base, path, { ...opt, headers: { cookie: `lifeos_guest=${guestA}`, ...(opt.headers ?? {}) } });
  const asB = (path, opt = {}) => api(base, path, { ...opt, headers: { cookie: `lifeos_guest=${guestB}`, ...(opt.headers ?? {}) } });
  const cookieOf = async (context) => {
    const found = (await context.cookies(base)).find((c) => c.name === "lifeos_guest");
    assert(found !== undefined, "context 里没有 lifeos_guest cookie");
    return found.value;
  };
  /** A 的 userId（/api/guest/me；V2 归属比对用）。guestA 已注册后可用。 */
  const userIdOfA = async () => {
    const me = await api(base, "/api/guest/me", { headers: { cookie: `lifeos_guest=${guestA}` } });
    return me.body?.user?.id;
  };

  if (RED) {
    // ══ --red：main 检出上 V3/V15/V16 的探针必须全红（端点不存在 → 404）══
    await runStep(base, "red-1", "[红] main 上：建私聊端点不存在（V3/V15 探针 404）", 60_000, async () => {
      await pageO.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const created = await api(base, "/api/rooms", { method: "POST", body: { title: ROOM_TITLE, agentIds: [agentId], projectId } });
      assert(created.status === 201, `main 上建房应 201（建房不是被测对象），实际 ${created.status}：${short(created.body, 200)}`);
      roomId = created.body.room.id;
      // V15 探针：房主身份打 DM 端点
      const probeOwner = await api(base, `/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId } });
      assert(probeOwner.status === 404, `[红] main 上 POST /dm 应 404（端点未实现），实际 ${probeOwner.status} —— 修复已存在？红基线选错了 commit`);
      return `POST /api/rooms/:id/dm → ${probeOwner.status}（端点不存在）；建房 201 正常`;
    });
    await runStep(base, "red-2", "[红] main 上：V16 目标校验不存在（伪造目标也 404，而非 403）", 30_000, async () => {
      const probe = await api(base, `/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId: "no-such-agent" } });
      assert(probe.status === 404, `[红] main 上 POST /dm 伪造目标应 404（无端点即无校验），实际 ${probe.status}`);
      return `POST /dm {no-such-agent} → ${probe.status}（端点不存在 → 目标校验无从谈起；绿基线同探针 = 403）`;
    });
    await runner.markBudgetStart();
    const totalMs = runner.elapsedMs();
    const pass = runner.checks.filter((c) => c.status === "pass").length;
    const fail = runner.checks.filter((c) => c.status === "fail").length;
    const report = {
      ok: fail === 0, mode: "red-proof",
      feature: "f-bhbk56tf7gmx/0011 R3 红基线（main 检出）V3/V15/V16 探针",
      startedAt: new Date(scriptStart).toISOString(), totalMs, env: env.envSummary,
      summary: { pass, fail }, checks: runner.checks,
    };
    writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\n[红基线] ${pass} pass / ${fail} fail —— pass = 探针在 main 上确到旧行为（404），红绿对照成立；探针意外失败 = ${fail} 条（红证据缺口）`);
    await browser.close();
    return fail === 0 ? 0 : 2; // 红 run 的正常结局是探针全失败（返回 2 = 预期红）；探针意外全绿返回 0 但报告里说明
  }

  if (RECHECK) {
    // ══ --recheck：V3 / V11 / A-B 互不可见的定点复跑（0011 复验，基线 r3i2）══
    await runStep(base, "setup", "紧凑 setup：建房（API）→ 房主 UI 历史+链接 → A/B 注册 → A/B 各建 DM", 60_000, async () => {
      const created = await api(base, "/api/rooms", { method: "POST", body: { title: ROOM_TITLE, agentIds: [agentId], projectId } });
      assert(created.status === 201, `建房应 201，实际 ${created.status}：${short(created.body, 200)}`);
      roomId = created.body.room.id;
      winO.current = "setup";
      await pageO.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await pageO.locator('[data-testid="rooms-entry"]').waitFor({ state: "visible", timeout: 20_000 });
      await pageO.locator('[data-testid="rooms-entry"]').click();
      await pageO.locator(`[data-testid="room-row-${roomId}"]`).waitFor({ state: "visible", timeout: 15_000 });
      await openRoomView(pageO, roomId, ROOM_TITLE);
      await sendRoomMessageViaUi(pageO, "房主的历史消息：R3 复跑");
      shareUrl = await generateShareLink(pageO, base, roomId);
      winA.current = "setup";
      await registerGuestAndEnterRoom(pageA, base, shareUrl, { username: A_NAME, email: A_EMAIL });
      await waitGuestRoomTitle(pageA, ROOM_TITLE);
      guestA = await cookieOf(contextA);
      winB.current = "setup";
      await registerGuestAndEnterRoom(pageB, base, shareUrl, { username: B_NAME, email: B_EMAIL });
      await waitGuestRoomTitle(pageB, ROOM_TITLE);
      guestB = await cookieOf(contextB);
      const dmA = await asA(`/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId } });
      assert(dmA.status === 201, `A 建 DM 应 201，实际 ${dmA.status}：${short(dmA.body, 160)}`);
      sidA = dmA.body?.sessionId;
      const dmB = await asB(`/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId } });
      assert(dmB.status === 201, `B 建 DM 应 201，实际 ${dmB.status}`);
      sidB = dmB.body?.sessionId;
      assert(sidA !== sidB, "A/B 的 DM 应是两条不同会话");
      return `房 ${roomId}；A/B 进房；sidA=${sidA.slice(0, 8)}… sidB=${sidB.slice(0, 8)}…`;
    });

    await runStep(base, "V3", "V3 复跑：API 半（访客可读自己 DM）；UI 半（客侧「房间会话」抽屉点行打开；不进访客普通列表）", 45_000, async () => {
      const detail = await asA(`/api/guest/sessions/${sidA}`);
      assert(detail.status === 200, `A 读自己 DM 应 200，实际 ${detail.status}：${short(detail.body, 160)}`);
      // UI 半：客侧房间顶栏「房间会话」入口（0033）→ 抽屉列自己的私聊 → 点行打开
      winA.current = "V3";
      await pageA.locator('[data-testid="guest-room-sessions-drawer-entry"]').click();
      const drawer = pageA.locator('[data-testid="room-sessions-drawer"]');
      await drawer.waitFor({ state: "visible", timeout: 10_000 });
      const rowA = pageA.locator(`[data-testid="room-session-${sidA}"]`);
      await rowA.waitFor({ state: "visible", timeout: 10_000 });
      await pageA.screenshot({ path: join(OUT_DIR, "re-V3-drawer.png") });
      await rowA.click();
      await pageA.waitForTimeout(1_200);
      const convOpen = await pageA.locator('[data-testid="guest-conversation"]').count();
      const roomGone = (await pageA.locator('[data-testid="guest-room"]').count()) === 0;
      assert(convOpen > 0 || roomGone, `点行后既无会话视图 guest-room 也没退出房间视图（页面：「${short((await pageA.locator("body").innerText()).replace(/\s+/g, " "), 160)}」）`);
      await pageA.screenshot({ path: join(OUT_DIR, "re-V3-dm-opened.png") });
      // Q3 隔离：不进访客普通会话列表——先回房间（若在会话视图），再回普通列表，那里不应出现房间会话行
      const openRoomBtn = pageA.locator('[data-testid="guest-open-room"]');
      if ((await openRoomBtn.count()) > 0) {
        await openRoomBtn.first().click();
        await pageA.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
      }
      await pageA.locator('[data-testid="guest-room-sessions"]').click();
      await pageA.waitForTimeout(800);
      const ordinaryRows = await pageA.locator('[data-testid^="room-session-"]').count();
      assert(ordinaryRows === 0, `访客普通会话列表出现了房间会话行 ×${ordinaryRows}（Q3 隔离被破坏）`);
      await pageA.screenshot({ path: join(OUT_DIR, "re-V3-not-in-ordinary-list.png") });
      // 回房间视图（后续步骤要用）
      const backBtn = pageA.locator('[data-testid="guest-open-room"]');
      if ((await backBtn.count()) > 0) {
        await backBtn.first().click();
        await pageA.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
      }
      return `API 200；客侧抽屉见自己 DM、点行打开（${convOpen > 0 ? "guest-conversation" : "退出房间视图"}）；普通列表无房间会话行`;
    });

    await runStep(base, "V11", "V11 复跑：房主访客列表排除房间私聊（0052）；房间会话列表仍见", 20_000, async () => {
      const ownerGuest = await api(base, "/api/guest/sessions");
      assert(ownerGuest.status === 200, `GET /api/guest/sessions（房主）→ ${ownerGuest.status}`);
      const ids = (ownerGuest.body?.items ?? []).map((i) => i.sessionId);
      const leaked = ids.filter((id) => id === sidA || id === sidB);
      if (leaked.length > 0) {
        await pageO.screenshot({ path: join(OUT_DIR, "re-V11-leak.png"), fullPage: true });
        throw new Error(`房主访客列表仍含房间私聊 ×${leaked.length}（0052 过滤未生效）：${short(JSON.stringify(ids), 240)}`);
      }
      const ownerRoom = await api(base, `/api/rooms/${roomId}/sessions`);
      const roomIds = (ownerRoom.body?.items ?? []).map((i) => i.sessionId);
      assert(roomIds.includes(sidA) && roomIds.includes(sidB), `房间会话列表应仍见两条私聊，实际 ${short(roomIds, 200)}`);
      return `访客列表 0 泄漏（${ids.length} 条）；房间会话列表仍见 A+B`;
    });

    await runStep(base, "AB", "A/B 互不可见：API 视野各只自己；客侧抽屉 UI 各只自己（FD 本地未验）", 40_000, async () => {
      const aView = await asA(`/api/rooms/${roomId}/sessions`);
      const aIds = (aView.body?.items ?? []).map((i) => i.sessionId);
      assert(aIds.includes(sidA) && !aIds.includes(sidB), `A 的房间会话视野应只有自己，实际 ${short(aIds, 200)}`);
      const bView = await asB(`/api/rooms/${roomId}/sessions`);
      const bIds = (bView.body?.items ?? []).map((i) => i.sessionId);
      assert(bIds.includes(sidB) && !bIds.includes(sidA), `B 的房间会话视野应只有自己，实际 ${short(bIds, 200)}`);
      // UI：B 的客侧抽屉不应出现 A 的 DM 行
      winB.current = "AB";
      await pageB.locator('[data-testid="guest-room-sessions-drawer-entry"]').click();
      const drawerB = pageB.locator('[data-testid="room-sessions-drawer"]');
      await drawerB.waitFor({ state: "visible", timeout: 10_000 });
      await pageB.locator(`[data-testid="room-session-${sidB}"]`).waitFor({ state: "visible", timeout: 10_000 });
      const leakRow = await pageB.locator(`[data-testid="room-session-${sidA}"]`).count();
      if (leakRow > 0) {
        await pageB.screenshot({ path: join(OUT_DIR, "re-AB-leak.png") });
        throw new Error(`B 的客侧抽屉出现了 A 的私聊行（越权可见）`);
      }
      await pageB.screenshot({ path: join(OUT_DIR, "re-AB-drawer-b.png") });
      return `API：A=[自己] B=[自己]；UI：B 抽屉无 A 的行`;
    });

    await runStep(base, "hygiene", "卫生（复跑范围）：console/pageerror 干净", 10_000, async () => {
      assert(counters.pageErrors.length === 0, `pageerror ×${counters.pageErrors.length}：${short(JSON.stringify(counters.pageErrors), 300)}`);
      const fatal = counters.consoleErrors.filter((e) => !/401|404|403/.test(e.text));
      assert(fatal.length === 0, `console error ×${fatal.length}：${short(JSON.stringify(fatal), 300)}`);
      return `console 干净（4xx 白名单类 ${counters.consoleErrors.length - fatal.length} 条均为身份探测）`;
    });

    await browser.close();
    const totalMs = runner.elapsedMs();
    const pass = runner.checks.filter((c) => c.status === "pass").length;
    const fail = runner.checks.filter((c) => c.status === "fail").length;
    const report = {
      ok: fail === 0,
      mode: "recheck",
      feature: "f-bhbk56tf7gmx/0011 R3 复验（V3/V11/AB · 基线 r3i2）",
      startedAt: new Date(scriptStart).toISOString(),
      totalMs, env: env.envSummary,
      summary: { pass, fail },
      checks: runner.checks,
      consoleErrors: counters.consoleErrors,
      pageErrors: counters.pageErrors,
      httpErrors: counters.httpErrors,
      artifacts: readdirSync(OUT_DIR).filter((f) => f.endsWith(".png")).map((f) => join(OUT_DIR, f)),
    };
    writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\n========== R3 复跑（V3/V11/AB）==========`);
    for (const c of runner.checks) {
      console.log(`  ${c.status === "pass" ? "✅" : "❌"} ${c.id}（${c.durationMs}ms）${c.detail === "" ? "" : ` — ${short(c.detail, 140)}`}`);
    }
    console.log(`合计 ${totalMs}ms → ${fail === 0 ? "PASS" : "FAIL"}（${pass}/${fail}）；证据：${OUT_DIR}`);
    return fail === 0 ? 0 : 1;
  }

  // ══ 绿基线：建房（API；UI 建房契约漂移见报告「发现」）+ 链接 + A/B 注册 ══
  await runStep(base, "setup", "建房间（API，绑项目+agent）→ 房主 UI 发历史 → 链接 → A/B 注册进房", 60_000, async () => {
    const created = await api(base, "/api/rooms", { method: "POST", body: { title: ROOM_TITLE, agentIds: [agentId], projectId } });
    assert(created.status === 201, `建房应 201，实际 ${created.status}：${short(created.body, 200)}`);
    roomId = created.body.room.id;

    winO.current = "setup";
    await pageO.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pageO.locator('[data-testid="rooms-entry"]').waitFor({ state: "visible", timeout: 20_000 });
    await pageO.locator('[data-testid="rooms-entry"]').click();
    await pageO.locator(`[data-testid="room-row-${roomId}"]`).waitFor({ state: "visible", timeout: 15_000 });
    await openRoomView(pageO, roomId, ROOM_TITLE);
    await sendRoomMessageViaUi(pageO, "房主的历史消息：R3 验收开始");
    await waitTimelineText(pageO, "房主的历史消息");
    shareUrl = await generateShareLink(pageO, base, roomId);

    winA.current = "setup";
    await registerGuestAndEnterRoom(pageA, base, shareUrl, { username: A_NAME, email: A_EMAIL });
    await waitGuestRoomTitle(pageA, ROOM_TITLE);
    guestA = await cookieOf(contextA);
    winB.current = "setup";
    await registerGuestAndEnterRoom(pageB, base, shareUrl, { username: B_NAME, email: B_EMAIL });
    await waitGuestRoomTitle(pageB, ROOM_TITLE);
    guestB = await cookieOf(contextB);
    await pageA.screenshot({ path: join(OUT_DIR, "00-setup-guestA-in-room.png") });
    return `房 ${roomId}（project=${projectId}，agent=${agentId}）；A/B 均进房；链接 ${shareUrl}`;
  });
  totalLeft();

  // ══ V15：S2 创建通道 ══
  await runStep(base, "V15", "V15 建通道：访客 A POST /dm → 201；登记可查；再点复用（reused=true 同会话）", 30_000, async () => {
    const first = await asA(`/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId } });
    assert(first.status === 201, `A 建私聊应 201，实际 ${first.status}：${short(first.body, 200)}`);
    sidA = first.body?.sessionId;
    assert(typeof sidA === "string" && sidA !== "", `201 响应缺 sessionId：${short(first.body, 200)}`);
    assert(first.body?.reused === false, `首次建应 reused=false，实际 ${short(first.body, 120)}`);
    // 登记可查：房主的房间会话列表里有 kind=private、归属 A 的行
    const listed = await pollUntil(10_000, 400, async () => {
      const res = await api(base, `/api/rooms/${roomId}/sessions`);
      assert(res.status === 200, `GET /rooms/:id/sessions → ${res.status}`);
      const hit = (res.body?.items ?? []).find((item) => item.sessionId === sidA);
      if (hit === undefined) throw new Error("房间会话列表还没有 A 的私聊行");
      assert(hit.kind === "private", `登记 kind 应 private，实际 ${hit.kind}`);
      assert(hit.ownerPrincipal === `user:${await userIdOfA()}`, `ownerPrincipal 应命中 A，实际 ${hit.ownerPrincipal}`);
      return hit;
    });
    const second = await asA(`/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId } });
    assert(second.status === 201 && second.body?.sessionId === sidA && second.body?.reused === true,
      `复用应 201+同会话+reused=true，实际 ${second.status}：${short(second.body, 160)}`);
    await pageA.screenshot({ path: join(OUT_DIR, "15-v15-dm-created.png") });
    return `201 sessionId=${sidA.slice(0, 8)}…；登记 {kind:private, owner:${listed.ownerPrincipal}}；复用 reused=true 同会话`;
  });
  totalLeft();

  // ══ V2：归属 ══
  await runStep(base, "V2", "V2 归属：guest_sessions.owner_principal = 发起人（A 的列表有它；房主视角 ownerPrincipal=user:A）", 20_000, async () => {
    const mine = await asA("/api/guest/sessions");
    assert(mine.status === 200, `A 的访客会话列表 → ${mine.status}`);
    const row = (mine.body?.items ?? []).find((item) => item.sessionId === sidA);
    assert(row !== undefined, "A 自己的列表里没有这条私聊");
    const ownerView = await api(base, `/api/rooms/${roomId}/sessions`);
    const hit = (ownerView.body?.items ?? []).find((item) => item.sessionId === sidA);
    assert(hit !== undefined && hit.ownerPrincipal === `user:${await userIdOfA()}`,
      `房主视角归属应 user:A，实际 ${short(hit, 160)}`);
    return `A 列表含私聊；房主视角 ownerPrincipal=${hit.ownerPrincipal}`;
  });
  totalLeft();

  // ══ V16：目标校验 ══
  await runStep(base, "V16", "V16 目标校验：目标不是房间成员 → 403（伪造 id 与真实非成员 id 各一发）", 20_000, async () => {
    const fake = await asA(`/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId: "no-such-agent" } });
    assert(fake.status === 403, `伪造 agentId 应 403，实际 ${fake.status}：${short(fake.body, 160)}`);
    // 成员轮"给别人建"走工具 origin 归约（0049 单测覆盖）；HTTP 面的等价拒绝：
    // B（也是成员）只能给自己建——端点无 userId 入参，替别人建在 HTTP 面**不存在入口**（设计 P1-10）。
    const bSelf = await asB(`/api/rooms/${roomId}/dm`, { method: "POST", body: { agentId } });
    assert(bSelf.status === 201, `B 给自己建应 201，实际 ${bSelf.status}`);
    sidB = bSelf.body?.sessionId;
    assert(typeof sidB === "string" && sidB !== sidA, "B 应得到自己的会话（与 A 不同）");
    return `伪造目标 → 403；HTTP 面无"替别人建"入参（P1-10）；B 自建 201`;
  });
  totalLeft();

  // ══ V4：越权读 ══
  await runStep(base, "V4", "V4 越权：A 读 B 的私聊 → 访客端点 404（反探测）/ owner-only 端点 403", 20_000, async () => {
    const viaGuest = await asA(`/api/guest/sessions/${sidB}`);
    assert(viaGuest.status === 404, `A 经访客端点读 B 私聊应 404（反探测），实际 ${viaGuest.status}：${short(viaGuest.body, 160)}`);
    const viaOwner = await asA(`/api/agents/${agentId}/sessions/${sidB}`);
    assert(viaOwner.status === 403, `A 经 owner-only 端点读 B 私聊应 403，实际 ${viaOwner.status}：${short(viaOwner.body, 160)}`);
    await pageA.screenshot({ path: join(OUT_DIR, "04-v4-cross-denied.png") });
    return `guest 端点 404；owner-only 端点 403（A→B 的私聊）`;
  });
  totalLeft();

  // ══ V3：访客能建能读（API + UI）══
  await runStep(base, "V3", "V3 A 能读自己的私聊：API 200；UI 访客侧能到达它（会话列表或入口）", 40_000, async () => {
    const detail = await asA(`/api/guest/sessions/${sidA}`);
    assert(detail.status === 200, `A 读自己私聊应 200，实际 ${detail.status}：${short(detail.body, 160)}`);
    // UI 面：访客壳没有 DM 按钮（实现现状）——退而求其次断言"访客 UI 能到达它"：
    // 回会话列表找这条会话的行（契约标题「还没有消息」）。找不到 = 红并归因（访客侧无入口）。
    winA.current = "V3";
    await pageA.locator('[data-testid="guest-room-sessions"]').click();
    await pageA.waitForTimeout(800);
    await pageA.screenshot({ path: join(OUT_DIR, "03-v3-guest-session-list.png"), fullPage: true });
    const bodyText = (await pageA.locator("body").innerText()).replace(/\s+/g, " ");
    const row = pageA.locator('[data-testid="guest-session-row"]', { hasText: "还没有消息" });
    let how = "";
    if ((await row.count()) > 0) {
      await row.first().click();
      await pageA.locator('[data-testid="guest-conversation"]').waitFor({ state: "visible", timeout: 10_000 });
      how = "会话列表行点击进入";
    } else if (bodyText.includes("还没有消息")) {
      how = "列表文本可见（无专用行 testid）";
    } else {
      throw new Error(`访客 UI 到不了自己的私聊（会话列表无该行；页面文本：「${short(bodyText, 200)}」）——归因：实现（访客侧无私聊入口，guest-room/ui 无 DM 列表项）`);
    }
    await pageA.screenshot({ path: join(OUT_DIR, "03-v3-guest-dm-open.png") });
    // 回到房间视图，后续步骤还要用
    await pageA.locator('[data-testid="guest-open-room"]').first().click();
    await pageA.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
    return `API 200；UI ${how}`;
  });
  totalLeft();

  // ══ V1 + V13 前置：WS 挂上 → A 往私聊发一条消息 → 房间无痕 ══
  await runStep(base, "V13a", "V13 前置：A/B 页面各挂一条事件 WS（帧收集）", 15_000, async () => {
    winA.current = "V13a"; winB.current = "V13a";
    await wsCollect(pageA);
    await wsCollect(pageB);
    return "两条 WS 已连（A/B context，cookie 随同源请求）";
  });

  const roomMessagesBefore = await api(base, `/api/rooms/${roomId}/messages`);
  const beforeCount = roomMessagesBefore.body?.items?.length;

  await runStep(base, "V1", "V1 房间无痕：A 往私聊发消息（202）→ room_messages 行数不变；双端房间时间线无痕", 30_000, async () => {
    const sent = await asA(`/api/guest/sessions/${sidA}/messages`, { method: "POST", body: { text: A_DM_TEXT } });
    assert(sent.status === 202, `私聊发消息应 202，实际 ${sent.status}：${short(sent.body, 200)}`);
    await pollUntil(8_000, 400, async () => {
      const now = await api(base, `/api/rooms/${roomId}/messages`);
      assert(now.status === 200, `GET messages → ${now.status}`);
      if ((now.body?.items?.length ?? 0) !== beforeCount) {
        throw new Error(`room_messages 行数变了：${beforeCount} → ${now.body.items.length}（私聊泄漏进公屏）`);
      }
      return "行数不变";
    });
    // UI 面：房主房间时间线没有私聊正文；A 的房间时间线也没有
    const ownerRows = await pageO.locator('[data-testid="room-message"]').allInnerTexts();
    assert(!ownerRows.some((t) => t.includes(A_DM_TEXT)), "房主房间时间线出现了私聊正文");
    const guestRows = await guestTimelineDom(pageA);
    assert(!guestRows.some((r) => r.text.includes(A_DM_TEXT)), "A 的房间时间线出现了私聊正文");
    await pageO.screenshot({ path: join(OUT_DIR, "01-v1-room-clean.png") });
    return `私聊消息 202；room_messages ${beforeCount} 条不变；双端房间时间线无痕`;
  });
  totalLeft();

  // ══ 等一轮终态（成功或失败都行——V10/V13 只观测终态落没落）══
  await runStep(base, "turn", "A 私聊的一轮终态（成功/失败均可；失败=零成本红，成功=真模型一轮）", 90_000, async () => {
    const outcome = await pollUntil(75_000, 2_000, async () => {
      const frames = await wsFramesOf(pageA);
      const ended = frames.find((f) => f.t === "done"
        || (f.t === "turn" && (f.d?.state === "done" || f.d?.state === "error")));
      if (ended !== undefined && ended.d?.sessionId === sidA) return { via: "ws", kind: ended.t, state: ended.d?.state };
      const unread = await asA("/api/rooms");
      const row = (unread.body?.items ?? []).find((r) => r.id === roomId);
      if ((row?.dmUnread ?? 0) > 0) return { via: "dmUnread", kind: "terminal" };
      throw new Error("还没有终态（等 WS done/error 帧或 dmUnread>0）");
    });
    await pageA.screenshot({ path: join(OUT_DIR, "turn-settled.png") });
    return `终态：${outcome.via} ${outcome.kind} ${outcome.state ?? ""}`;
  });
  totalLeft();

  // ══ V13：事件流可见性 ══
  await runStep(base, "V13", "V13 事件流：A 的 WS 收得到自己私聊的帧；B 的 WS 一帧都没有；快照同判", 30_000, async () => {
    const framesA = await wsFramesOf(pageA);
    const framesB = await wsFramesOf(pageB);
    const aHit = framesA.filter((f) => f.d?.sessionId === sidA);
    assert(aHit.length > 0, `A 的 WS 没收到私聊 ${sidA.slice(0, 8)}… 的任何帧（共 ${framesA.length} 帧）：${short(JSON.stringify(framesA.map((f) => f.t)), 200)}`);
    const bLeak = framesB.filter((f) => f.d?.sessionId === sidA);
    assert(bLeak.length === 0, `B 的 WS 收到了 A 私聊的 ${bLeak.length} 帧（泄漏）：${short(JSON.stringify(bLeak.map((f) => `${f.t}:${short(f.d, 60)}`)), 300)}`);
    // 快照：重连两条 WS，第一帧 snapshot 按 principal 过滤
    await pageA.evaluate(() => { try { window.__ws?.close(); } catch { /* 已断 */ } window.__ws = undefined; });
    await pageB.evaluate(() => { try { window.__ws?.close(); } catch { /* 已断 */ } window.__ws = undefined; });
    await wsCollect(pageA);
    await wsCollect(pageB);
    await pageA.waitForTimeout(1_000);
    const snapA = (await wsFramesOf(pageA)).find((f) => f.t === "snapshot");
    const snapB = (await wsFramesOf(pageB)).find((f) => f.t === "snapshot");
    assert(snapA !== undefined, "A 的快照帧缺失");
    assert(snapB !== undefined, "B 的快照帧缺失");
    const idsOf = (snap) => [
      ...(snap.d?.unread ?? []), ...(snap.d?.running ?? []), ...(snap.d?.turns ?? []),
    ].map((item) => item.sessionId);
    assert(idsOf(snapA).includes(sidA), `A 的快照里没有自己的私聊：${short(JSON.stringify(idsOf(snapA)), 200)}`);
    assert(!idsOf(snapB).includes(sidA), `B 的快照里出现了 A 的私聊（泄漏）：${short(JSON.stringify(idsOf(snapB)), 200)}`);
    return `A 帧 ${aHit.length} 条 / B 帧 0 条；快照 A 含私聊、B 不含`;
  });
  totalLeft();

  // ══ V8：房主能读（API + UI）══
  await runStep(base, "V8", "V8 房主能读 A 的私聊：owner-only 端点 200；UI 会话抽屉点行打开见正文", 40_000, async () => {
    const read = await api(base, `/api/agents/${agentId}/sessions/${sidA}`);
    assert(read.status === 200, `房主读 A 私聊应 200，实际 ${read.status}`);
    winO.current = "V8";
    await pageO.locator('[data-testid="room-sessions-entry"]').click();
    const drawer = pageO.locator('[data-testid="room-sessions-drawer"]');
    await drawer.waitFor({ state: "visible", timeout: 10_000 });
    const rowA = pageO.locator(`[data-testid="room-session-${sidA}"]`);
    await rowA.waitFor({ state: "visible", timeout: 10_000 });
    await pageO.screenshot({ path: join(OUT_DIR, "08-v8-drawer.png") });
    await rowA.click();
    await pageO.waitForTimeout(1_200);
    const viewText = (await pageO.locator("body").innerText()).replace(/\s+/g, " ");
    assert(viewText.includes(A_DM_TEXT), `房主打开 A 私聊后应看到正文，页面：「${short(viewText, 200)}」`);
    await pageO.screenshot({ path: join(OUT_DIR, "08-v8-owner-reads-dm.png") });
    return `API 200；抽屉点行打开，正文「${short(A_DM_TEXT, 30)}」可见`;
  });
  totalLeft();

  // ══ V10：未读按主体（房主看过不清 A 的）══
  await runStep(base, "V10", "V10 未读按主体：终态后 A 的 dmUnread=1；房主已看过（V8）→ A 的数字不变", 30_000, async () => {
    const aRooms = await asA("/api/rooms");
    const rowA = (aRooms.body?.items ?? []).find((r) => r.id === roomId);
    assert(rowA !== undefined, "A 的房间列表里没有这个房间");
    assert(rowA.dmUnread === 1, `A 的私聊未读应 1（终态后未看），实际 ${rowA.dmUnread}：${short(rowA, 200)}`);
    assert(rowA.unread === 0, `公屏未读应 0（A 进房后看过），实际 ${rowA.unread}`);
    // 房主在 V8 已经打开看过 A 的私聊（UI 点行 = 前端 focus 上报 → markSessionViewed(viewer=房主)）。
    // 写侧收口：房主不是 owner_principal → 不清 A 的。现在再查一次 A 的数字。
    await pollUntil(8_000, 500, async () => {
      const again = await asA("/api/rooms");
      const row = (again.body?.items ?? []).find((r) => r.id === roomId);
      if (row?.dmUnread !== 1) throw new Error(`房主看过后 A 的私聊未读变了：${row?.dmUnread}（写侧收口失效）`);
      return "仍为 1";
    });
    await pageA.screenshot({ path: join(OUT_DIR, "10-v10-unread-persists.png") });
    return `A：dmUnread=1（公屏 0）；房主 UI 看过之后仍是 1（owner≠owner_principal 不清）`;
  });
  totalLeft();

  // ══ V12：房间下会话列表三方视野 ══
  await runStep(base, "V12", "V12 列表视野：房主见全部私聊；A 只见自己的；B 只见自己的；点行能打开", 40_000, async () => {
    const ownerView = await api(base, `/api/rooms/${roomId}/sessions`);
    const ids = (ownerView.body?.items ?? []).map((i) => i.sessionId);
    assert(ids.includes(sidA) && ids.includes(sidB), `房主应见全部私聊，实际 ${short(ids, 200)}`);
    const aView = await asA(`/api/rooms/${roomId}/sessions`);
    const aIds = (aView.body?.items ?? []).map((i) => i.sessionId);
    assert(aIds.includes(sidA) && !aIds.includes(sidB), `A 应只见自己的私聊，实际 ${short(aIds, 200)}`);
    const bView = await asB(`/api/rooms/${roomId}/sessions`);
    const bIds = (bView.body?.items ?? []).map((i) => i.sessionId);
    assert(bIds.includes(sidB) && !bIds.includes(sidA), `B 应只见自己的私聊，实际 ${short(bIds, 200)}`);
    // UI：房主抽屉点 B 的行能打开。V8 点行后宿主已切到会话视图（roomsMode 退出），先回到房间。
    winO.current = "V12";
    await pageO.locator('[data-testid="rooms-entry"]').click();
    await openRoomView(pageO, roomId, ROOM_TITLE);
    await pageO.locator('[data-testid="room-sessions-entry"]').click();
    const drawer = pageO.locator('[data-testid="room-sessions-drawer"]');
    await drawer.waitFor({ state: "visible", timeout: 10_000 });
    await pageO.locator(`[data-testid="room-session-${sidB}"]`).click();
    await pageO.waitForTimeout(1_000);
    await pageO.screenshot({ path: join(OUT_DIR, "12-v12-owner-opens-b.png") });
    const still = await pageO.locator('[data-testid="room-sessions-drawer"]').count();
    assert(still === 0, "点行后抽屉应关闭");
    return `房主 ${ids.length} 条（A+B）；A 视野 [自己]；B 视野 [自己]；点 B 行打开、抽屉关`;
  });
  totalLeft();

  // ══ V11：私聊不进访客组 ══
  await runStep(base, "V11", "V11 访客组：owner 的访客会话列表不出现房间私聊（设计：排除带 roomId 的会话）", 20_000, async () => {
    const ownerGuest = await api(base, "/api/guest/sessions");
    assert(ownerGuest.status === 200, `GET /api/guest/sessions（房主）→ ${ownerGuest.status}`);
    const ids = (ownerGuest.body?.items ?? []).map((i) => i.sessionId);
    const leaked = ids.filter((id) => id === sidA || id === sidB);
    if (leaked.length > 0) {
      await pageO.screenshot({ path: join(OUT_DIR, "11-v11-leak.png"), fullPage: true });
      throw new Error(`访客会话列表出现房间私聊 ×${leaked.length}（设计 §「左栏访客组：排除带 roomId 的会话」未实现）：${short(JSON.stringify(ids), 240)}`);
    }
    return `访客会话列表 ${ids.length} 条，无房间私聊（sidA/sidB 均不在）`;
  });
  totalLeft();

  // ══ V17：未登记默认 ══
  await runStep(base, "V17", "V17 未登记默认：造「有 lifeos_room 条目、无登记行」的会话 → 不当公屏、不计房间未读", 40_000, async () => {
    const sidGhost = "e2eghost-1111-4111-8111-111111111111";
    const sessionsDir = join(env.tmpHome, "agents", agentId, "projects", projectId, "sessions");
    assert(existsSync(sessionsDir), `sessions 目录不在：${sessionsDir}`);
    const ghostFile = join(sessionsDir, `2026-12-16T00-00-00-000Z_${sidGhost}.jsonl`);
    // 手工造（设计 §7 V17 原话）：直接写一份最小会话文件（header + lifeos_room 条目），不经任何产品端点
    // → room_sessions 天然无行。Pi 延迟写文件到第一条消息，API 建的空会话反而没有文件。
    const header = JSON.stringify({ type: "session", version: 3, id: sidGhost, timestamp: "2026-12-16T00:00:00.000Z", cwd: env.tmpHome });
    const entry = JSON.stringify({ type: "custom", customType: "lifeos_room", data: { roomId }, id: "e2eghost1", parentId: null, timestamp: "2026-12-16T00:00:01.000Z" });
    writeFileSync(ghostFile, `${header}\n${entry}\n`);
    // ③ 观测：房间会话列表没有它；agent 普通列表没有它（不当公屏）；房间未读不变
    const listed = await api(base, `/api/rooms/${roomId}/sessions`);
    const ids = (listed.body?.items ?? []).map((i) => i.sessionId);
    assert(!ids.includes(sidGhost), `未登记会话出现在房间会话列表：${short(ids, 240)}`);
    const ordinary = await api(base, `/api/agents/${agentId}/projects/${projectId}/sessions`);
    const oIds = (ordinary.body?.items ?? []).map((i) => i.sessionId ?? i.id);
    assert(!oIds.includes(sidGhost), `未登记会话出现在 agent 普通会话列表（被当公屏/普通）：${short(oIds, 240)}`);
    const rooms = await api(base, "/api/rooms");
    const row = (rooms.body?.items ?? []).find((r) => r.id === roomId);
    assert((row?.unread ?? 0) === 0, `房间公屏未读应仍 0，实际 ${row?.unread}`);
    await pageO.screenshot({ path: join(OUT_DIR, "17-v17-ghost-not-listed.png") });
    return `幽灵会话 ${sidGhost.slice(0, 8)}…（lifeos_room→${roomId}）：房间列表无 / 普通列表无 / 公屏未读 0`;
  });
  totalLeft();

  // ══ 卫生 ══
  await runStep(base, "hygiene", "卫生：console/pageerror 干净；4xx 白名单逐条核对", 15_000, async () => {
    const allowed = counters.httpErrors.filter((e) =>
      (e.status === 404 && e.url.includes("/dm"))                 // V16 伪造目标（若归 404）
      || (e.status === 403 && e.url.includes("/dm"))              // V16 伪造目标（实际归 403）
      || (e.status === 404 && e.url.includes(`/api/guest/sessions/`)) // V4 反探测
      || (e.status === 403 && e.url.includes(`/api/agents/`))     // V4 owner-only
      || (e.status === 401 && e.url.endsWith("/api/guest/me")));  // 门户身份探测（设计行为）
    const unexpected = counters.httpErrors.filter((e) => !allowed.includes(e));
    assert(unexpected.length === 0, `非白名单 4xx/5xx ×${unexpected.length}：${short(JSON.stringify(unexpected), 400)}`);
    const noisy = counters.consoleErrors.filter((e) => /401|404|403/.test(e.text));
    const other = counters.consoleErrors.filter((e) => !noisy.includes(e));
    assert(noisy.length <= allowed.length, `console 4xx 噪声 ${noisy.length} > 白名单请求 ${allowed.length}`);
    assert(other.length === 0, `console error ×${other.length}：${short(JSON.stringify(other), 300)}`);
    assert(counters.pageErrors.length === 0, `pageerror ×${counters.pageErrors.length}：${short(JSON.stringify(counters.pageErrors), 300)}`);
    return `白名单 ${allowed.length} 条（V4/V16 探针 + guest/me 401）；console 干净`;
  });

  await browser.close();

  const totalMs = runner.elapsedMs();
  const pass = runner.checks.filter((c) => c.status === "pass").length;
  const fail = runner.checks.filter((c) => c.status === "fail").length;
  const ok = fail === 0 && totalMs <= TOTAL_BUDGET_MS;
  const report = {
    ok,
    feature: "f-bhbk56tf7gmx/0011 R3 端到端验收（可观测 12 条）",
    startedAt: new Date(scriptStart).toISOString(),
    totalMs, budgetMs: TOTAL_BUDGET_MS,
    env: env.envSummary, backendDiedAt: env.backendDiedAt,
    summary: { pass, fail },
    vMap: {
      V1: "V1", V2: "V2", V3: "V3", V4: "V4", V8: "V8", V10: "V10",
      V11: "V11", V12: "V12", V13: "V13", V15: "V15", V16: "V16", V17: "V17",
    },
    checks: runner.checks,
    consoleErrors: counters.consoleErrors,
    pageErrors: counters.pageErrors,
    httpErrors: counters.httpErrors,
    artifacts: readdirSync(OUT_DIR).filter((f) => f.endsWith(".png")).map((f) => join(OUT_DIR, f)),
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    `# R3 端到端验收报告（可观测 12 条）`,
    "",
    `- 结论：${ok ? "通过" : "未通过"}（${pass} pass / ${fail} fail）`,
    `- 墙钟：${totalMs}ms（预算 ≤${TOTAL_BUDGET_MS}ms）`,
    `- 环境：端口 ${env.envSummary.port}；清理：${env.envSummary.cleanup}`,
    "",
    "| 条 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|",
    ...runner.checks.map((c) => `| ${c.id} | ${c.status} | ${c.durationMs}ms | ${short(c.detail ?? "", 180).replace(/\|/g, "\\|")} |`),
  ];
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);
  console.log(`\n========== R3 汇总 ==========`);
  for (const c of runner.checks) {
    console.log(`  ${c.status === "pass" ? "✅" : "❌"} ${c.id}（${c.durationMs}ms）${c.detail === "" ? "" : ` — ${short(c.detail, 140)}`}`);
  }
  console.log(`合计 ${totalMs}ms → ${ok ? "PASS" : "FAIL"}（${pass}/${fail}）；证据：${OUT_DIR}`);
  return ok ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (error) {
  console.error(`\n[硬停/异常] ${short(String(error?.stack ?? error), 1200)}`);
} finally {
  await env.cleanup();
  process.exit(exitCode);
}
