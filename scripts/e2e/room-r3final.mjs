#!/usr/bin/env node
/**
 * room-r3final.mjs — r3final 定点复核·真链路三条（e2e-tester/0012）。
 *
 * 只跑用户报的链路与合并新增面（不重跑整套 e2e；后端子集与前端三套另跑）：
 *   E1 新用户：无痕打开 /g/<shareCode> → 落地页「加入房间」+ 房名（不是「进入对话空间」）
 *              → 注册 → 进房 → 能发言（时间线可见）。
 *   E2 老用户：先经邀请码 A（allowed=[]，无房）注册访客 C → 同 context 打开房间链接
 *              → 「你已登录为 C。这个邀请码还可以加入：<房名>」+「加入」钮
 *              → 点加入（POST /api/guest/join 200）→ 进房 + GET /api/rooms 含该房。
 *   E3 房卡多条：同房 POST /share 两次（不同 maxUses → 两条码）→ items×2
 *              → DELETE ?inviteId=<码1> → 码1 整条撤、码2 仍在。
 *
 * 真链路：临时家目录 + dev-port 0012 键 + 三个 Playwright context（O 房主 / D 无痕新用户 / E 老用户）。
 * 用法：node scripts/e2e/room-r3final.mjs [--keep] [--out <dir>]；pnpm e2e:r3final
 */

import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  api, assert, createEnv, guestTimelineDom, loadPlaywright, makeRunner,
  pollUntil, short, snapshotRoomState,
} from "./lib/room-env.mjs";
import {
  openRoomView, sendGuestMessageViaUi, sendRoomMessageViaUi,
  waitGuestRoomTitle, waitTimelineText,
} from "./lib/room-flow.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const KEEP = process.argv.includes("--keep");
const OUT_DIR = resolve(
  process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : join(REPO_ROOT, "tmp", "room-r3final-e2e"),
);
const AGENT_KEY = { agentId: "e2e-tester", projectId: "lifeos", featureId: "f-bhbk56tf7gmx", taskId: "0012" };

const ROOM_TITLE = `R1-E2E-${new Date().toISOString().slice(11, 19)}`;
const C_NAME = "访客小C";
const C_EMAIL = "guest-c@e2e.local";
const D_NAME = "访客小D";
const D_EMAIL = "guest-d@e2e.local";
const D_MESSAGE = "D 的第一条：新用户进房发言";

const scriptStart = Date.now();
const env = createEnv({ agentKey: AGENT_KEY, outDir: OUT_DIR, tmpPrefix: "lifeos-r3final-", keep: KEEP });

async function main() {
  const base = await env.boot();
  const agents = await api(base, "/api/agents");
  const agentId = agents.body?.items?.[0]?.id;
  assert(typeof agentId === "string" && agentId !== "", "临时家目录里没有可用 agent");
  const projects = await api(base, `/api/agents/${agentId}/projects`);
  const projectId = projects.body?.items?.[0]?.id;
  assert(typeof projectId === "string" && projectId !== "", "agent 没有可用项目");

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const counters = { consoleErrors: [], pageErrors: [], httpErrors: [], excerpts: [] };
  const win = { O: "O-boot", D: "D-idle", E: "E-idle" };
  const wire = (page, who) => {
    page.on("console", (m) => { if (m.type() === "error") counters.consoleErrors.push({ who, text: short(m.text(), 300) }); });
    page.on("pageerror", (e) => counters.pageErrors.push({ who, text: short(String(e), 300) }));
    page.on("response", (r) => {
      if (r.status() >= 400) counters.httpErrors.push({ who, status: r.status(), url: r.url() });
      const url = r.url();
      if (url.includes("/api/guest/join") || url.includes("/api/guest/invite/") || url.includes("/api/rooms/") && url.includes("/share") && r.request().method() !== "GET") {
        counters.excerpts.push({ who, method: r.request().method(), status: r.status(), url: url.replace(base, ""), ms: Date.now() });
      }
    });
  };
  const ctxO = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageO = await ctxO.newPage(); wire(pageO, "O");
  const ctxD = await browser.newContext({ viewport: { width: 1280, height: 900 } }); // 无痕：全新 cookie jar
  const pageD = await ctxD.newPage(); wire(pageD, "D");
  const ctxE = await browser.newContext({ viewport: { width: 1280, height: 900 } }); // 老用户：先邀请码注册
  const pageE = await ctxE.newPage(); wire(pageE, "E");

  const snapshotState = (b) => snapshotRoomState(b, roomId, { consoleErrors: counters.consoleErrors, pageErrors: counters.pageErrors });
  const runner = makeRunner({ snapshotState, backendDiedAt: () => env.backendDiedAt });
  const { runStep } = runner;
  runner.markBudgetStart();

  let roomId, shareUrl, shareCode;

  await runStep(base, "setup", "setup：建房（API，绑项目+agent）→ 房主 UI 历史 → 分享链接（/g/<code>）→ 邀请码 A（allowed=[]）", 45_000, async () => {
    const created = await api(base, "/api/rooms", { method: "POST", body: { title: ROOM_TITLE, agentIds: [agentId], projectId } });
    assert(created.status === 201, `建房应 201，实际 ${created.status}：${short(created.body, 200)}`);
    roomId = created.body.room.id;
    win.O = "setup";
    await pageO.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pageO.locator('[data-testid="rooms-entry"]').waitFor({ state: "visible", timeout: 20_000 });
    await pageO.locator('[data-testid="rooms-entry"]').click();
    await pageO.locator(`[data-testid="room-row-${roomId}"]`).waitFor({ state: "visible", timeout: 15_000 });
    await openRoomView(pageO, roomId, ROOM_TITLE);
    await sendRoomMessageViaUi(pageO, "房主的历史消息");
    // 房卡生成走 API（0034 多卡卡片 UI 不是本验收的被测面；room-flow 的 generateShareLink 是旧单卡形态）
    const share = await api(base, `/api/rooms/${roomId}/share`, { method: "POST", body: {} });
    assert(share.status === 200 || share.status === 201, `POST share 应 2xx，实际 ${share.status}：${short(share.body, 200)}`);
    const firstCode = share.body?.share?.code ?? share.body?.item?.code ?? share.body?.items?.[0]?.code;
    assert(typeof firstCode === "string" && firstCode !== "", `share 响应缺 code：${short(share.body, 240)}`);
    shareUrl = `/g/${firstCode}`;
    shareCode = firstCode;
    // 邀请码 A：只含一条 agent scope（allowed 不能为空）→ 需先开 agent 的对外开关
    const ext = await api(base, `/api/agents/${agentId}/external`, { method: "PUT", body: { enabled: true } });
    assert(ext.status === 200, `开 agent 对外开关应 200，实际 ${ext.status}：${short(ext.body, 160)}`);
    const invite = await api(base, "/api/guest/invites", { method: "POST", body: { allowed: [{ agentId, projectId }], note: "E2-老用户码" } });
    assert(invite.status === 200 || invite.status === 201, `建邀请码应 2xx，实际 ${invite.status}：${short(invite.body, 200)}`);
    const codeA = invite.body?.invite?.code ?? invite.body?.code;
    assert(typeof codeA === "string" && codeA.length >= 8, `响应缺邀请码：${short(invite.body, 200)}`);
    await pageO.screenshot({ path: join(OUT_DIR, "00-setup-room.png") });
    return `房 ${roomId}；链接 ${shareUrl}；邀请码 A=${codeA}`;
  });

  // ══ E1：无痕新用户 ══
  await runStep(base, "E1", "E1 新用户：无痕打开链接 → 落地「加入房间」+ 房名 → 注册 → 进房 → 能发言", 60_000, async () => {
    win.D = "E1";
    await pageD.goto(`${base}${shareUrl}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pageD.locator('[data-testid="guest-landing-title"]').waitFor({ state: "visible", timeout: 15_000 });
    const title = (await pageD.locator('[data-testid="guest-landing-title"]').innerText()).trim();
    const rooms = (await pageD.locator('[data-testid="guest-landing-rooms"]').innerText().catch(() => "")).trim();
    assert(title === "加入房间", `落地页标题应「加入房间」，实际「${title}」`);
    assert(rooms.includes(ROOM_TITLE), `落地页应显示房名 ${ROOM_TITLE}，实际「${rooms}」`);
    await pageD.screenshot({ path: join(OUT_DIR, "E1-landing-join-room.png") });
    // 注册 → 进房
    await pageD.locator('[data-testid="guest-username"]').fill(D_NAME);
    await pageD.locator('[data-testid="guest-email"]').fill(D_EMAIL);
    await pageD.locator('[data-testid="guest-submit"]').click();
    await pollUntil(10_000, 400, async () => {
      if ((await pageD.locator('[data-testid="guest-room"]').count()) === 0) throw new Error("guest-room 未自动打开");
      return "auto";
    }).catch(async () => {
      const open = pageD.locator('[data-testid="guest-open-room"]');
      assert((await open.count()) > 0, "既无 guest-room 也无 guest-open-room");
      await open.first().click();
      await pageD.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
    });
    await waitGuestRoomTitle(pageD, ROOM_TITLE);
    await waitTimelineText(pageD, "房主的历史消息", { kind: "guest" }); // 进房先拉历史
    // 能发言：乐观条目落成权威行
    await sendGuestMessageViaUi(pageD, D_MESSAGE);
    await waitTimelineText(pageD, D_MESSAGE, { kind: "guest" });
    await pageD.screenshot({ path: join(OUT_DIR, "E1-in-room-spoke.png") });
    return `落地「加入房间」+「${short(rooms, 40)}」；${D_NAME} 注册进房、发言落时间线`;
  });

  // ══ E2：老用户（先邀请码 A 注册，再开房间链接）══
  await runStep(base, "E2", "E2 老用户：邀请码 A 注册 → 开房间链接 → 「你已登录为 C…可加入：<房名>」+「加入」→ 进房", 60_000, async () => {
    win.E = "E2-register";
    const codeA = (await api(base, "/api/guest/invites")).body?.items?.find((i) => i.note === "E2-老用户码")?.code;
    assert(typeof codeA === "string", "取不到邀请码 A（按 note 精确取，不兜底——兜底会拿到房卡码）");
    await pageE.goto(`${base}/g/${codeA}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pageE.locator('[data-testid="guest-username"]').waitFor({ state: "visible", timeout: 20_000 });
    const inviteLanding = (await pageE.locator('[data-testid="guest-landing-title"]').innerText().catch(() => "")).trim();
    await pageE.locator('[data-testid="guest-username"]').fill(C_NAME);
    await pageE.locator('[data-testid="guest-email"]').fill(C_EMAIL);
    await pageE.locator('[data-testid="guest-submit"]').click();
    // 注册成功即可（无房码 → 进对话空间或空态），等注册表单消失
    await pollUntil(12_000, 400, async () => {
      if ((await pageE.locator('[data-testid="guest-username"]').count()) > 0) throw new Error("注册表单未消失");
      return "registered";
    });
    await pageE.screenshot({ path: join(OUT_DIR, "E2-registered-via-invite.png") });
    // 同 context 打开房间链接 → join 相位（失败时带页面状态 + cookie 直探证据归因）
    win.E = "E2-join";
    await pageE.goto(`${base}${shareUrl}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const cookiesNow = await ctxE.cookies(base);
    const guestC = cookiesNow.find((c) => c.name === "lifeos_guest")?.value;
    await pollUntil(15_000, 400, async () => {
      if ((await pageE.locator('[data-testid="guest-join"]').count()) > 0) return "join";
      throw new Error("join 相位未出现");
    }).catch(async (waitError) => {
      const bodyText = (await pageE.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
      const meProbe = guestC === undefined ? "无 cookie" : short((await api(base, "/api/guest/me", { headers: { cookie: `lifeos_guest=${guestC}` } })).text, 200);
      const probeProbe = guestC === undefined ? "无 cookie" : short((await api(base, `/api/guest/invite/${shareCode}`, { headers: { cookie: `lifeos_guest=${guestC}` } })).text, 300);
      // 后端半边直探：join 端点本身能不能把 C 加进房（归因：后端 OK → 缺陷在前端路由不渲染 portal）
      const joinProbe = guestC === undefined ? "无 cookie" : await api(base, "/api/guest/join", { method: "POST", body: { code: shareCode }, headers: { cookie: `lifeos_guest=${guestC}` } });
      const joinProbeText = typeof joinProbe === "string" ? joinProbe : `${joinProbe.status} ${short(joinProbe.text, 160)}`;
      const mineProbe = guestC === undefined ? "" : short((await api(base, "/api/rooms", { headers: { cookie: `lifeos_guest=${guestC}` } })).text, 200);
      await pageE.screenshot({ path: join(OUT_DIR, "E2-no-join.png"), fullPage: true });
      throw new Error(`join 相位未出现（已登录访客开 /g/<房卡> 直接进访客壳，GuestPortal/join 落地页不挂载——principal.ts resolvePrincipal:me 200 → kind=guest → OwnerApp）；URL=${pageE.url()}；me=${meProbe}；invite 探测=${probeProbe}；直探 POST /api/guest/join → ${joinProbeText}；join 后 GET /api/rooms=${mineProbe}；原等待错：${short(String(waitError), 120)}`);
    });
    const hint = (await pageE.locator('[data-testid="guest-join-hint"]').innerText()).replace(/\s+/g, " ").trim();
    assert(hint.includes(C_NAME), `join 提示应含「${C_NAME}」，实际「${hint}」`);
    assert(hint.includes(ROOM_TITLE), `join 提示应含房名 ${ROOM_TITLE}，实际「${hint}」`);
    const joinBtn = pageE.locator('[data-testid="guest-join-confirm"]');
    assert((await joinBtn.innerText()).includes("加入"), `按钮应「加入」，实际「${await joinBtn.innerText()}」`);
    await pageE.screenshot({ path: join(OUT_DIR, "E2-join-landing.png") });
    // 点加入 → POST /api/guest/join → 进房
    await joinBtn.click();
    const joinCall = await pollUntil(10_000, 300, async () => {
      const hit = counters.excerpts.find((e) => e.url.includes("/api/guest/join"));
      if (hit === undefined) throw new Error("没观测到 POST /api/guest/join");
      assert(hit.status === 200, `join 应 200，实际 ${hit.status}`);
      return hit;
    });
    await pollUntil(10_000, 400, async () => {
      if ((await pageE.locator('[data-testid="guest-room"]').count()) === 0) throw new Error("join 后 guest-room 未打开");
      return "room";
    });
    await waitGuestRoomTitle(pageE, ROOM_TITLE);
    // GET /api/rooms（该访客身份）出现该房
    const mine = await api(base, "/api/rooms", { headers: { cookie: `lifeos_guest=${guestC}` } });
    assert(mine.status === 200 && (mine.body?.items ?? []).some((r) => r.id === roomId),
      `C 的房间列表应含 ${roomId}，实际 ${short(mine.body, 200)}`);
    await pageE.screenshot({ path: join(OUT_DIR, "E2-in-room.png") });
    return `提示「${short(hint, 60)}」；join ${joinCall.method}→${joinCall.status}；进房 + 房间列表含该房`;
  });

  // ══ E3：房卡多条（独立房间，不与 setup 的房卡混计数）══
  await runStep(base, "E3", "E3 房卡多条：新房间 POST /share 两次（不同 maxUses）→ 两条；撤一条 → 另一条仍在", 30_000, async () => {
    const room3 = await api(base, "/api/rooms", { method: "POST", body: { title: `${ROOM_TITLE}-E3`, agentIds: [], projectId } });
    assert(room3.status === 201, `E3 建房应 201，实际 ${room3.status}`);
    const roomId3 = room3.body.room.id;
    const s1 = await api(base, `/api/rooms/${roomId3}/share`, { method: "POST", body: { maxUses: 5 } });
    assert(s1.status === 200 || s1.status === 201, `第一次 POST share 应 2xx，实际 ${s1.status}：${short(s1.body, 200)}`);
    const s2 = await api(base, `/api/rooms/${roomId3}/share`, { method: "POST", body: { maxUses: 1 } });
    assert(s2.status === 200 || s2.status === 201, `第二次 POST share 应 2xx，实际 ${s2.status}`);
    const list = await api(base, `/api/rooms/${roomId3}/share`);
    assert(list.status === 200, `GET share → ${list.status}`);
    const items = list.body?.items ?? [];
    assert(Array.isArray(items) && items.length === 2, `房卡应两条，实际 ${items.length}：${short(list.body, 240)}`);
    const codes = items.map((i) => i.code);
    assert(new Set(codes).size === 2, `两条码应不同，实际 ${short(codes, 120)}`);
    for (const item of items) {
      assert(typeof item.inviteId === "string" && item.inviteId !== "", `条目缺 inviteId：${short(item, 160)}`);
    }
    // 撤第一条（?inviteId= 收 UUID，不是 12 位码——readInvite 按 guest_invites.id 查）→ 另一条仍在
    const del = await api(base, `/api/rooms/${roomId3}/share?inviteId=${encodeURIComponent(items[0].inviteId)}`, { method: "DELETE" });
    assert(del.status === 200, `DELETE?inviteId 应 200，实际 ${del.status}：${short(del.body, 200)}`);
    const after = await api(base, `/api/rooms/${roomId3}/share`);
    const left = after.body?.items ?? [];
    assert(left.length === 1 && left[0]?.code === codes[1], `撤后应只剩 ${codes[1]}，实际 ${short(after.body, 240)}`);
    return `两条（${codes[0].slice(0, 6)}… / ${codes[1].slice(0, 6)}…）；撤第一条 → 只剩第二条`;
  });

  // ══ 卫生 ══
  await runStep(base, "hygiene", "卫生：console/pageerror 干净；4xx 白名单", 10_000, async () => {
    assert(counters.pageErrors.length === 0, `pageerror ×${counters.pageErrors.length}：${short(JSON.stringify(counters.pageErrors), 300)}`);
    const fatal = counters.consoleErrors.filter((e) => !/401|404|403/.test(e.text));
    assert(fatal.length === 0, `console error ×${fatal.length}：${short(JSON.stringify(fatal), 300)}`);
    const allowed4xx = counters.httpErrors.filter((e) => e.status === 401 && e.url.endsWith("/api/guest/me"));
    const unexpected = counters.httpErrors.filter((e) => !allowed4xx.includes(e));
    assert(unexpected.length === 0, `非白名单 4xx/5xx ×${unexpected.length}：${short(JSON.stringify(unexpected), 300)}`);
    return `console 干净；4xx 白名单（guest/me 探测）×${allowed4xx.length}`;
  });

  await browser.close();

  const totalMs = runner.elapsedMs();
  const pass = runner.checks.filter((c) => c.status === "pass").length;
  const fail = runner.checks.filter((c) => c.status === "fail").length;
  const ok = fail === 0;
  const report = {
    ok,
    feature: "f-bhbk56tf7gmx/0012 r3final 定点复核·真链路（E1/E2/E3）",
    startedAt: new Date(scriptStart).toISOString(),
    totalMs, env: env.envSummary,
    summary: { pass, fail },
    checks: runner.checks,
    requestExcerpts: counters.excerpts,
    consoleErrors: counters.consoleErrors,
    pageErrors: counters.pageErrors,
    httpErrors: counters.httpErrors,
    artifacts: existsSync(OUT_DIR) ? readdirSync(OUT_DIR).filter((f) => f.endsWith(".png")).map((f) => join(OUT_DIR, f)) : [],
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    `# r3final 真链路复核报告（E1/E2/E3）`,
    "",
    `- 结论：${ok ? "通过" : "未通过"}（${pass} pass / ${fail} fail）`,
    `- 墙钟（步骤内）：${totalMs}ms`,
    `- 环境：端口 ${env.envSummary.port}；清理：${env.envSummary.cleanup}`,
    "",
    "| 步 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|",
    ...runner.checks.map((c) => `| ${c.id} | ${c.status} | ${c.durationMs}ms | ${short(c.detail ?? "", 200).replace(/\|/g, "\\|")} |`),
    "",
    "## 请求摘录",
    ...counters.excerpts.map((e) => `- [${e.who}] ${e.method} ${e.url} → ${e.status}`),
  ];
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);
  console.log(`\n========== r3final 真链路 ==========`);
  for (const c of runner.checks) {
    console.log(`  ${c.status === "pass" ? "✅" : "❌"} ${c.id}（${c.durationMs}ms）${c.detail === "" ? "" : ` — ${short(c.detail, 140)}`}`);
  }
  console.log(`合计 ${totalMs}ms → ${ok ? "PASS" : "FAIL"}；证据：${OUT_DIR}`);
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
