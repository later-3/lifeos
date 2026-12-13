#!/usr/bin/env node
/**
 * room-r2.mjs — R2·双浏览器上下文骨架（e2e-tester/0009）。
 *
 * 真链路验收：临时家目录 + 独立端口（dev-port 登记 0009）+ 两个 Playwright context（房主 A + 访客 B）。**不 mock**。
 * 基线：dev/architect/lifeos/f-bhbk56tf7gmx/0006 @ eaa80e2（分享 0033 / 成员面板 0017 / 分享卡片 0018 / 客侧房间视图 0020 已合入）。
 *
 * 八步（每步有断言；architect 放行版链路：「A 历史消息」在生成链接之前）：
 *   S1 A 建房（UI，不拉 agent）        → room-row 出现；API 成员含 owner user
 *   S2 A 进房视图 + 发历史消息          → room-title=房名；room-message 权威行出现；state 不空转
 *   S3 A 生成分享链接（UI 分享卡片）    → room-share-url 匹配 /^\/g\/\S+$/
 *   S4 B 打开链接注册进房（UI）        → guest-room 出现（自动打开为主 / guest-open-room 兜底）；看到 A 的历史消息
 *   S5 B 发言（guest composer）        → 权威 guest-room-message 行出现（非乐观条目）
 *   S6 A 实时看到 B 发言               → room-view 时间线 pollUntil 出现 B 的文本
 *   S7 A 回访发言 → B 实时看到         → guest-room 时间线 pollUntil 出现 A 的文本
 *   S8 全程                            → console/pageerror 干净；除注册前探测（guest/me 401，设计行为）外 4xx-5xx = 0；房间总条数 = 3
 *
 * 身份隔离：两个 browser.newContext() 各自独立 cookie jar。pickPrincipal（src/identity.ts:62-77）判定序
 *   user cookie > guest cookie > loopback 匿名房主（requireLogin=false）——A context 无 cookie 从 127.0.0.1 连
 *   即 anonymous-local 房主；B 注册后带 lifeos_guest cookie（src/guest/auth.ts:4），cookie 判定先于 loopback。
 *
 * B 类推断（回执标注制）：访客发言走同一 room store（src/guest/routes.ts:41 复用 readRoom/isMember）→
 *   广播同路 → A 实时可见。**S6 跑通即实证；跑不通即推断错，如实报，不静默。**
 *
 * 预算：八步合计 ≤180s（不含起服务/安装；全链路零真模型回合，单步 30s）；全程硬停 5 分钟。
 * 用法：node scripts/e2e/room-r2.mjs [--keep] [--out <dir>]；pnpm e2e:r2
 */

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  api, assert, createEnv, guestTimelineDom, loadPlaywright, makeRunner,
  pollUntil, roomTimelineDom, short, snapshotRoomState,
} from "./lib/room-env.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const AGENT_KEY = { agentId: "e2e-tester", projectId: "lifeos", featureId: "f-bhbk56tf7gmx", taskId: "0009" };

const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
const OUT_DIR = resolve(
  argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : join(REPO_ROOT, "tmp", "room-r2-e2e"),
);

const TOTAL_BUDGET_MS = 180_000; // 八步合计（不含起服务与安装）；全链路零真模型回合
const HARD_STOP_MS = 5 * 60_000; // 全程硬停（含起服务）
const STEP_BUDGET_MS = 30_000; // 单步：全部是 UI + HTTP 动作，无真模型回合

const A_HISTORY = "A 的历史消息：欢迎来到 R2 骨架房"; // S2 发出，S4 断言 B 进房可见
const B_MESSAGE = "B 的第一条：访客发言测试";
const A_REPLY = "A 回访：看到你发言了";
const GUEST_NAME = "访客小B";
const GUEST_EMAIL = "guest-b@e2e.local";

const scriptStart = Date.now();

const env = createEnv({ agentKey: AGENT_KEY, outDir: OUT_DIR, tmpPrefix: "lifeos-room-r2-", keep: KEEP });

/** 给一个 page 挂三通道捕获（console error / pageerror / 4xx-5xx），窗口标签区分 A/B 与步骤。 */
function wirePage(page, counters, windowRef) {
  page.on("console", (message) => {
    if (message.type() === "error") counters.consoleErrors.push({ window: windowRef.current, text: short(message.text(), 400) });
  });
  page.on("pageerror", (error) => counters.pageErrors.push({ window: windowRef.current, text: short(String(error), 400) }));
  page.on("response", (response) => {
    if (response.status() >= 400) counters.httpErrors.push({ window: windowRef.current, status: response.status(), url: response.url() });
  });
}

async function main() {
  const base = await env.boot();
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });

  const counters = { consoleErrors: [], pageErrors: [], httpErrors: [] };
  const aWindow = { current: "A-boot" };
  const bWindow = { current: "B-idle" };

  const contextA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageA = await contextA.newPage();
  wirePage(pageA, counters, aWindow);

  const contextB = await browser.newContext({ viewport: { width: 1280, height: 900 } }); // 独立 cookie jar：B 与 A 同 origin 不串
  const pageB = await contextB.newPage();
  wirePage(pageB, counters, bWindow);

  const snapshotState = (base) => snapshotRoomState(base, roomId, { consoleErrors: counters.consoleErrors, pageErrors: counters.pageErrors });
  const runner = makeRunner({ snapshotState, backendDiedAt: () => env.backendDiedAt });
  const { runStep } = runner;

  const totalDeadline = Date.now() + HARD_STOP_MS;
  const totalLeft = () => {
    if (Date.now() > totalDeadline) throw new Error("全程超 5 分钟，硬停");
  };
  runner.markBudgetStart();

  const roomTitle = `R2-E2E-${new Date().toISOString().slice(11, 19)}`;
  let roomId = undefined;
  let shareUrl = undefined;

  // ── S1：A 建房（UI 全程；不拉 agent——本骨架链路 A/B 互见不需要，0010 再测 @Agent）──
  await runStep(base, "S1", "A 建房（UI：rooms-entry → 新建房间 → 填标题 → 提交）→ 列表出现房间行", STEP_BUDGET_MS, async () => {
    aWindow.current = "S1";
    await pageA.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const entry = pageA.locator('[data-testid="rooms-entry"]');
    await entry.waitFor({ state: "visible", timeout: 20_000 });
    await entry.click();
    await pageA.locator('[data-testid="rooms-create"]').click();
    await pageA.locator('[data-testid="rooms-create-title"]').fill(roomTitle);
    // 不选 agent（rooms-panel.tsx:222「也可以先不选」），直接提交
    await pageA.locator('[data-testid="rooms-create-submit"]').click();

    // 建成后拿 id：弹窗关闭 + 列表刷新，行以标题渲染；从 API 反查 id（房主身份 = loopback 匿名）
    const row = await pollUntil(10_000, 400, async () => {
      const listed = await api(base, "/api/rooms");
      assert(listed.status === 200, `GET /api/rooms → ${listed.status}`);
      const found = (listed.body?.items ?? []).find((room) => room.title === roomTitle);
      if (found === undefined) throw new Error("列表里还没有新建的房间");
      const rowEl = pageA.locator(`[data-testid="room-row-${found.id}"]`);
      if ((await rowEl.count()) === 0) throw new Error(`API 已有房间 ${found.id}，UI 列表行未出现`);
      return { id: found.id, rowEl };
    });
    roomId = row.id;

    const detail = await api(base, `/api/rooms/${roomId}`);
    assert(detail.status === 200, `GET /api/rooms/${roomId} → ${detail.status}`);
    const members = detail.body.room.members;
    const hasOwner = members.some((member) => member.principalType === "user" && member.role === "owner");
    assert(hasOwner, `成员缺 owner（${JSON.stringify(members)}）`);

    await pageA.screenshot({ path: join(OUT_DIR, "01-create-room.png") });
    return `房间 ${roomId}「${roomTitle}」；UI 行可见；成员 ${members.length}（owner，未拉 agent）`;
  });
  totalLeft();

  // ── S2：A 进房视图 + 发历史消息 ───────────────────────────────
  await runStep(base, "S2", "A 点行进房间视图 → 发一条历史消息 → 权威行落时间线", STEP_BUDGET_MS, async () => {
    await pageA.locator(`[data-testid="room-row-${roomId}"]`).click();
    await pageA.locator('[data-testid="room-view"]').waitFor({ state: "visible", timeout: 10_000 });
    await pollUntil(10_000, 500, async () => {
      const title = (await pageA.locator('[data-testid="room-title"]').innerText().catch(() => "")).trim();
      if (title !== roomTitle) throw new Error(`房间视图标题「${title}」≠「${roomTitle}」`);
      return title;
    });
    // 房间视图开着时会话 composer 仍在 DOM（portal 覆盖），必须限定在 room-view 内取输入框（R1 踩过的坑）
    const composer = pageA.locator('[data-testid="room-view"] [data-testid="composer"] textarea');
    await composer.waitFor({ state: "visible", timeout: 10_000 });
    await composer.fill(A_HISTORY);
    await composer.press("Enter");
    await pollUntil(10_000, 400, async () => {
      const rows = await roomTimelineDom(pageA);
      const hit = rows.find((line) => line.text.includes("A 的历史消息"));
      if (hit === undefined) throw new Error("历史消息未出现在房间时间线");
      const state = await api(base, `/api/rooms/${roomId}/state`);
      const s = state.body?.state;
      if ((s?.running?.length ?? 0) > 0 || (s?.pending?.length ?? 0) > 0) throw new Error("state 未收尾（无 agent 房间不该空转）");
      return hit;
    });
    await pageA.screenshot({ path: join(OUT_DIR, "02-history.png") });
    return `room-view 开；历史消息已落时间线（seq 见 02 截图）；state 空`;
  });
  totalLeft();

  // ── S3：A 生成分享链接（UI 分享卡片）─────────────────────────
  await runStep(base, "S3", "A 点「分享」→ 生成链接 → room-share-url 是 /g/<code>", STEP_BUDGET_MS, async () => {
    await pageA.locator('[data-testid="room-share-entry"]').click(); // 唯一分享入口（room-view.tsx:356）
    // 卡片有 loading / empty（带生成按钮）/ ready 三态；临时 home 全新 → 必走 empty → generate
    await pollUntil(10_000, 400, async () => {
      const empty = await pageA.locator('[data-testid="room-share-empty"]').count();
      const ready = await pageA.locator('[data-testid="room-share-ready"]').count();
      if (empty === 0 && ready === 0) throw new Error("分享卡片未渲染（既无 empty 也无 ready 态）");
      return { empty, ready };
    });
    if ((await pageA.locator('[data-testid="room-share-generate"]').count()) > 0) {
      await pageA.locator('[data-testid="room-share-generate"]').click();
    }
    await pageA.locator('[data-testid="room-share-ready"]').waitFor({ state: "visible", timeout: 10_000 });
    shareUrl = (await pageA.locator('[data-testid="room-share-url"]').inputValue()).trim();
    assert(/^\/g\/\S+$/.test(shareUrl), `分享链接形状不对：「${shareUrl}」（应为相对路径 /g/<code>，src/rooms/share.ts:34）`);
    // 双核对：后端 GET share 与卡片显示一致（一个事实两处读数要对上）
    const share = await api(base, `/api/rooms/${roomId}/share`);
    assert(share.status === 200 && share.body?.share?.url === shareUrl, `GET /share 与卡片不一致：${short(share.body, 200)} vs ${shareUrl}`);
    await pageA.screenshot({ path: join(OUT_DIR, "03-share.png") });
    return `链接 ${shareUrl}（卡片=后端一致）`;
  });
  totalLeft();

  // ── S4：B 打开链接注册进房 + 看到历史 ─────────────────────────
  await runStep(base, "S4", "B 新 context 打开链接 → 注册（guest-username/email → submit）→ 进房看到 A 的历史消息", STEP_BUDGET_MS, async () => {
    bWindow.current = "S4";
    await pageB.goto(`${base}${shareUrl}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    // 注册页默认 register 页签（guest-portal.tsx:52）
    await pageB.locator('[data-testid="guest-username"]').waitFor({ state: "visible", timeout: 20_000 });
    await pageB.locator('[data-testid="guest-username"]').fill(GUEST_NAME);
    await pageB.locator('[data-testid="guest-email"]').fill(GUEST_EMAIL);
    await pageB.locator('[data-testid="guest-submit"]').click();
    // 注册成功 → onEntered → 壳内 workspace 探测房间 → guest-room 自动打开（App.tsx:3626）；
    // 探测有延迟 → 先等自动打开 8s，没出现点 guest-open-room 兜底（空态与会话头两处都有这个按钮）
    await pollUntil(8_000, 400, async () => {
      if ((await pageB.locator('[data-testid="guest-room"]').count()) === 0) {
        throw new Error("guest-room 未自动打开");
      }
      return "auto";
    }).catch(async () => {
      const open = pageB.locator('[data-testid="guest-open-room"]');
      assert((await open.count()) > 0, "guest-room 未自动打开且找不到 guest-open-room 兜底按钮");
      await open.first().click();
      await pageB.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
      return "fallback";
    });
    const how = (await pageB.locator('[data-testid="guest-room"]').count()) > 0 ? "已进房" : "?";
    await pollUntil(10_000, 500, async () => {
      const title = (await pageB.locator('[data-testid="guest-room-title"]').innerText().catch(() => "")).trim();
      if (title !== roomTitle) throw new Error(`guest-room 标题「${title}」≠「${roomTitle}」`);
      return title;
    });
    // 「进房先拉历史，不能只靠实时帧」（guest-room.tsx:77）——B 必须看到 A 的历史消息
    await pollUntil(10_000, 500, async () => {
      const rows = await guestTimelineDom(pageB);
      if (!rows.some((line) => line.text.includes("A 的历史消息"))) {
        throw new Error(`访客时间线没有历史消息（共 ${rows.length} 行）`);
      }
      return rows.length;
    });
    await pageB.screenshot({ path: join(OUT_DIR, "04-guest-entered.png") });
    return `B（${GUEST_NAME}）注册进房${how}；标题=房名；看到 A 的历史消息`;
  });
  totalLeft();

  // ── S5：B 发言 ────────────────────────────────────────────────
  await runStep(base, "S5", "B 在 guest composer 发言 → 权威 guest-room-message 行出现（非乐观条目）", STEP_BUDGET_MS, async () => {
    const composer = pageB.locator('[data-testid="guest-room"] [data-testid="composer"] textarea');
    await composer.waitFor({ state: "visible", timeout: 10_000 });
    await composer.fill(B_MESSAGE);
    await composer.press("Enter");
    // 乐观条目（guest-room-optimistic）先出现，POST 回包后由权威 guest-room-message 落位——只认权威行
    await pollUntil(10_000, 400, async () => {
      const optimistic = await pageB.locator('[data-testid="guest-room-optimistic"]').count();
      const rows = await guestTimelineDom(pageB);
      const hit = rows.find((line) => line.text.includes(B_MESSAGE));
      if (optimistic > 0) throw new Error("乐观条目尚未落位成权威行");
      if (hit === undefined) throw new Error(`权威时间线没有 B 的发言（共 ${rows.length} 行）`);
      return hit;
    });
    await pageB.screenshot({ path: join(OUT_DIR, "05-b-sent.png") });
    return `B 发言已落权威行（seq 见 05 截图）`;
  });
  totalLeft();

  // ── S6：A 实时看到 B 发言 ─────────────────────────────────────
  await runStep(base, "S6", "A 的 room-view 时间线实时出现 B 的发言（room_message 实时帧）", STEP_BUDGET_MS, async () => {
    aWindow.current = "S6";
    // B 类推断的实证点：访客写入走同一 room store → 广播同路。跑通即实证；此处红 = 推断错，如实报。
    await pollUntil(15_000, 500, async () => {
      const rows = await roomTimelineDom(pageA);
      const hit = rows.find((line) => line.authorType === "user" && line.text.includes(B_MESSAGE));
      if (hit === undefined) throw new Error(`A 的时间线没有 B 的发言（共 ${rows.length} 行）`);
      return hit;
    });
    await pageA.screenshot({ path: join(OUT_DIR, "06-a-sees-b.png") });
    return `A 实时看到 B 发言（无需刷新）`;
  });
  totalLeft();

  // ── S7：A 回访发言 → B 实时看到 ───────────────────────────────
  await runStep(base, "S7", "A 发言 → B 的 guest-room 时间线实时出现", STEP_BUDGET_MS, async () => {
    const composer = pageA.locator('[data-testid="room-view"] [data-testid="composer"] textarea');
    await composer.waitFor({ state: "visible", timeout: 10_000 });
    await composer.fill(A_REPLY);
    await composer.press("Enter");
    bWindow.current = "S7";
    await pollUntil(15_000, 500, async () => {
      const rows = await guestTimelineDom(pageB);
      const hit = rows.find((line) => line.authorType === "user" && line.text.includes(A_REPLY));
      if (hit === undefined) throw new Error(`B 的时间线没有 A 的回访（共 ${rows.length} 行）`);
      return hit;
    });
    await pageB.screenshot({ path: join(OUT_DIR, "07-a-reply-b-sees.png") });
    return `B 实时看到 A 的回访发言`;
  });
  totalLeft();

  // ── S8：全程三通道干净 + API 条数核对 ─────────────────────────
  await runStep(base, "S8", "全程 console 无 error、无 pageerror；除注册前探测外无 4xx/5xx；房间恰 3 条消息", STEP_BUDGET_MS, async () => {
    // 白名单（窄口径，path:line 依据）：未注册访客打开 /g/<code> 时前端探测 GET /api/guest/me，
    // 设计上返回 401（frontend/src/principal.ts:13「401 = 没登录（仍看入口页）」），浏览器对任何 4xx
    // 自动记一条 console error —— 同一批请求的噪声，非产品缺陷。除这条外，任何 4xx/5xx 仍零容忍。
    const probe401 = counters.httpErrors.filter((error) =>
      error.window === "S4" && error.status === 401 && error.url.endsWith("/api/guest/me"));
    assert(probe401.length <= 2, `guest/me 探测 401 出现 ${probe401.length} 次（白名单上限 2，超了说明探测行为变了）`);
    const otherHttp = counters.httpErrors.filter((error) => !probe401.includes(error));
    assert(otherHttp.length === 0, `全程非白名单 4xx/5xx ×${otherHttp.length}：${short(JSON.stringify(otherHttp), 300)}`);
    // console 噪声只豁免同批的 401 加载错误（文本无 URL，按 S4 窗口 + 401 字样 + 数量对齐白名单）
    const console401 = counters.consoleErrors.filter((error) =>
      error.window === "S4" && error.text.includes("401"));
    assert(console401.length <= probe401.length, `console 401 噪声 ${console401.length} 条 > 白名单请求 ${probe401.length} 条（有对不上的错误）`);
    const otherConsole = counters.consoleErrors.filter((error) => !console401.includes(error));
    assert(otherConsole.length === 0, `console error ×${otherConsole.length}：${short(JSON.stringify(otherConsole), 300)}`);
    assert(counters.pageErrors.length === 0, `pageerror ×${counters.pageErrors.length}：${short(JSON.stringify(counters.pageErrors), 300)}`);
    const messages = await api(base, `/api/rooms/${roomId}/messages`);
    assert(messages.status === 200, `GET /messages → ${messages.status}`);
    const items = messages.body.items;
    assert(items.length === 3, `房间消息 ${items.length} 条（应恰 3：A 历史 + B 发言 + A 回访）`);
    const users = items.filter((message) => message.authorType === "user");
    assert(users.length === 3, `非 user 消息混入（${JSON.stringify(items.map((message) => message.authorType))}）`);
    return `console 0 error / 0 pageerror / 0 4xx-5xx；房间 3 条全 user`;
  });

  await browser.close();

  const totalMs = runner.elapsedMs();
  const pass = runner.checks.filter((check) => check.status === "pass").length;
  const fail = runner.checks.filter((check) => check.status === "fail").length;
  const skip = runner.checks.length - pass - fail;
  const ok = fail === 0 && skip === 0 && totalMs <= TOTAL_BUDGET_MS;

  const report = {
    ok,
    feature: "f-bhbk56tf7gmx/0009 R2·双上下文骨架",
    startedAt: new Date(scriptStart).toISOString(),
    totalMs,
    budgetMs: TOTAL_BUDGET_MS,
    overBudget: totalMs > TOTAL_BUDGET_MS,
    env: env.envSummary,
    backendDiedAt: env.backendDiedAt,
    summary: { pass, fail, skip },
    checks: runner.checks,
    consoleErrors: counters.consoleErrors,
    pageErrors: counters.pageErrors,
    httpErrors: counters.httpErrors,
    shareUrl,
    screenshots: ["01-create-room.png", "02-history.png", "03-share.png", "04-guest-entered.png", "05-b-sent.png", "06-a-sees-b.png", "07-a-reply-b-sees.png"]
      .map((file) => join(OUT_DIR, file))
      .filter((path) => existsSync(path)),
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

  const lines = [
    `# R2·双上下文骨架报告`,
    "",
    `- 结论：${ok ? "通过" : "未通过"}（${pass} pass / ${fail} fail / ${skip} skip）`,
    `- 八步墙钟：${totalMs}ms（预算 ≤${TOTAL_BUDGET_MS}ms${report.overBudget ? "，**超预算**" : ""}；不含起服务/安装）`,
    `- 环境：端口 ${env.envSummary.port}；家目录 ${env.envSummary.home}；清理：${env.envSummary.cleanup}`,
    `- 房间：${roomTitle}（${roomId ?? "未创建"}）；链接：${shareUrl ?? "未生成"}`,
    "",
    "| # | 步骤 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|---|",
    ...runner.checks.map((check) => `| ${check.id} | ${check.name} | ${check.status} | ${check.durationMs}ms | ${short(check.detail ?? "", 160).replace(/\|/g, "\\|")} |`),
  ];
  if (counters.httpErrors.length > 0) lines.push("", `- 全程 4xx/5xx：${short(JSON.stringify(counters.httpErrors), 500)}`);
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);

  console.log(`\n========== R2·双上下文骨架汇总 ==========`);
  for (const check of runner.checks) {
    console.log(`  ${check.status === "pass" ? "✅" : "❌"} ${check.id} ${check.status}（${check.durationMs}ms）${check.detail === "" ? "" : ` — ${short(check.detail, 120)}`}`);
  }
  console.log(`八步合计 ${totalMs}ms（预算 ${TOTAL_BUDGET_MS}ms）→ ${ok ? "PASS" : "FAIL"}（${pass}/${fail}/${skip}）`);
  console.log(`证据：${OUT_DIR}`);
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
