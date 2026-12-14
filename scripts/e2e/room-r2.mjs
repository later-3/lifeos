#!/usr/bin/env node
/**
 * room-r2.mjs — R2 E2E 全量·纯 UI 链（e2e-tester/0010；0009 骨架扩展）。
 *
 * **零真模型回合**（模型回合全在 room-r2-agent.mjs——按"失败可归因"拆分，见 0010 的 02-design.md）。
 * 真链路：临时家目录 + dev-port 登记（0009 键）+ 三个 Playwright context（A 房主 / B 访客 / D 纯新访客）。**不 mock**。
 * 基线：dev/architect/lifeos/f-bhbk56tf7gmx/0006 @ 09e89f4。
 *
 * 条目顺序是状态机决定的（报告按条号映射验收清单 54-r2-final §8/§9）：
 *   条1  朋友用链接注册 → 进房 → 见历史 → 发言，房主看得到
 *   条5a 房主移出 B → B 立刻发言被拒（API 404 反探测 + UI 可行动错误）
 *   条6  非成员访客 route 矩阵（移出窗口的 B；404/403 按实现契约逐端点——architect 拍板 ①）
 *   条5b B 用同一有效链接注册新用户名 → 回房可发言（§9.2：可重进）
 *   条4  撤销链接 → 新用户注册失败（guest-invalid）→ 已入房朋友登出再登录仍能进（routes.ts:183-186 P0-2）
 *   条7  全程 console/pageerror 干净；4xx 白名单逐请求核对
 *
 * 身份：A context 无 cookie（loopback 匿名房主）；B/D context 带 lifeos_guest（pickPrincipal cookie 先于 loopback，
 * src/identity.ts:62-77）。两 context 独立 cookie jar，同 origin 不串。
 *
 * 预算：六步合计 ≤180s（不含起服务/安装；零真模型）；单步见各 runStep；硬停 5min。
 * 用法：node scripts/e2e/room-r2.mjs [--keep] [--out <dir>]；pnpm e2e:r2
 */

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  api, assert, createEnv, guestTimelineDom, loadPlaywright, makeRunner,
  pollUntil, short, snapshotRoomState,
} from "./lib/room-env.mjs";
import {
  closeRoomMembersDrawer, createRoomViaUi, generateShareLink, openRoomView, registerGuestAndEnterRoom,
  sendGuestMessageViaUi, sendRoomMessageViaUi, waitGuestRoomTitle, waitTimelineText,
} from "./lib/room-flow.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const AGENT_KEY = { agentId: "e2e-tester", projectId: "lifeos", featureId: "f-bhbk56tf7gmx", taskId: "0009" };
// 登记键说明：e2e:r2 沿用 0009 键（脚本源自 0009），r2-agent 用 0010 键——两键不同才可并行跑。

const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
// --viewport=宽x高：差异条件探针（0010 条 4 flaky 排查：窄幅下成员条/标题/分享钮的几何压力）。默认 1280x900。
const viewportArg = argv.find((arg) => arg.startsWith("--viewport="));
const VIEWPORT = viewportArg === undefined
  ? { width: 1280, height: 900 }
  : (([w, h]) => ({ width: Number(w), height: Number(h) }))(viewportArg.slice("--viewport=".length).split("x"));
const OUT_DIR = resolve(
  argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : join(REPO_ROOT, "tmp", "room-r2-e2e"),
);

const TOTAL_BUDGET_MS = 180_000;
const HARD_STOP_MS = 5 * 60_000;

const A_HISTORY = "A 的历史消息：欢迎来到 R2 房";
const B_NAME = "访客小B";
const B_EMAIL = "guest-b@e2e.local";
const B_MESSAGE = "B 的第一条：访客发言测试";
const B2_NAME = "访客小B二号";
const B2_EMAIL = "guest-b2@e2e.local";
const B2_MESSAGE = "二号重新进房后的发言";

const scriptStart = Date.now();
const env = createEnv({ agentKey: AGENT_KEY, outDir: OUT_DIR, tmpPrefix: "lifeos-room-r2-", keep: KEEP });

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
  const winA = { current: "A-boot" };
  const winB = { current: "B-idle" };
  const winD = { current: "D-idle" };

  const contextA = await browser.newContext({ viewport: VIEWPORT });
  const pageA = await contextA.newPage();
  wirePage(pageA, counters, winA);
  const contextB = await browser.newContext({ viewport: VIEWPORT });
  const pageB = await contextB.newPage();
  wirePage(pageB, counters, winB);
  const contextD = await browser.newContext({ viewport: VIEWPORT });
  const pageD = await contextD.newPage();
  wirePage(pageD, counters, winD);

  const snapshotState = (base) => snapshotRoomState(base, roomId, { consoleErrors: counters.consoleErrors, pageErrors: counters.pageErrors });
  const runner = makeRunner({ snapshotState, backendDiedAt: () => env.backendDiedAt });
  const { runStep } = runner;
  const totalDeadline = Date.now() + HARD_STOP_MS;
  const totalLeft = () => { if (Date.now() > totalDeadline) throw new Error("全程超 5 分钟，硬停"); };
  runner.markBudgetStart();

  const roomTitle = `R2-E2E-${new Date().toISOString().slice(11, 19)}`;
  let roomId = undefined;
  let shareUrl = undefined;
  let bUserId = undefined;
  let guestCookie = undefined;

  /** 从 contextB 取访客 cookie（之后访客身份的 API 断言都要带它）。 */
  async function refreshGuestCookie() {
    const cookies = await contextB.cookies(base);
    const found = cookies.find((cookie) => cookie.name === "lifeos_guest");
    assert(found !== undefined, "contextB 里没有 lifeos_guest cookie");
    guestCookie = found.value;
    return guestCookie;
  }

  /** 访客身份的 API 调用（带 lifeos_guest；脚本侧裸 fetch 是 loopback 房主身份，访客动作必须显式带 cookie）。 */
  function guestFetch(path, { method = "GET", body } = {}) {
    return api(base, path, { method, body, headers: { cookie: `lifeos_guest=${guestCookie}` } });
  }

  // ── 条 1：链接注册 → 历史 → 发言互见 ──────────────────────────
  await runStep(base, "条1", "朋友用链接注册→进房→看到房主历史→发言，房主看得到", 30_000, async () => {
    winA.current = "条1";
    await pageA.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
    roomId = await createRoomViaUi(pageA, base, { title: roomTitle, agentIds: [] });
    const before = await api(base, `/api/rooms/${roomId}`);
    const ownerUserId = before.body.room.members.find((member) => member.role === "owner" && member.principalType === "user")?.principalId;
    assert(ownerUserId !== undefined, `成员里没有 owner（${JSON.stringify(before.body.room.members)}）`);

    await openRoomView(pageA, roomId, roomTitle);
    await sendRoomMessageViaUi(pageA, A_HISTORY);
    await waitTimelineText(pageA, "A 的历史消息");
    shareUrl = await generateShareLink(pageA, base, roomId);

    winB.current = "条1";
    const enterHow = await registerGuestAndEnterRoom(pageB, base, shareUrl, { username: B_NAME, email: B_EMAIL });
    await waitGuestRoomTitle(pageB, roomTitle);
    await waitTimelineText(pageB, "A 的历史消息", { kind: "guest" }); // 进房先拉历史（guest-room.tsx:77）
    await refreshGuestCookie();

    await sendGuestMessageViaUi(pageB, B_MESSAGE);
    await pollUntil(10_000, 400, async () => {
      if ((await pageB.locator('[data-testid="guest-room-optimistic"]').count()) > 0) throw new Error("乐观条目未落位");
      const rows = await guestTimelineDom(pageB);
      if (!rows.some((line) => line.text.includes(B_MESSAGE))) throw new Error("权威时间线没有 B 的发言");
      return rows.length;
    });
    await waitTimelineText(pageA, B_MESSAGE, { authorType: "user" }); // room_message 实时帧

    const after = await api(base, `/api/rooms/${roomId}`);
    const newMember = after.body.room.members.find((member) =>
      member.principalType === "user" && member.principalId !== ownerUserId);
    assert(newMember !== undefined, `B 注册后成员没增加（${JSON.stringify(after.body.room.members)}）`);
    bUserId = newMember.principalId;
    await pageB.screenshot({ path: join(OUT_DIR, "01-item1-entered.png") });
    await pageA.screenshot({ path: join(OUT_DIR, "01-item1-owner-sees.png") });
    return `房 ${roomId}；链接 ${shareUrl}；B（${B_NAME}，uid=${bUserId.slice(0, 8)}…）${enterHow}进房见历史；发言互见`;
  });
  totalLeft();

  // ── 条 5a：移出 → B 立刻发言被拒（API 404 + UI 可行动错误）────
  await runStep(base, "条5a", "房主移出 B → B 立刻发言被拒（API 契约 + UI 可行动错误）", 30_000, async () => {
    winA.current = "条5a";
    winB.current = "条5a"; // B 页面会事件驱动重拉（404 落这个窗口）
    // 0022 后抽屉打开即 refreshMembers（room-view.tsx:241），stale 缺陷已修（C-0010-1）；
    // 保留 solo 分支作为金丝雀：若再现「只有你」即为回归，取证后红。
    await pageA.locator('[data-testid="room-members"]').click(); // 成员条（room-view.tsx:338）→ 抽屉
    const drawer = pageA.locator('[role="dialog"][aria-label="房间成员"]');
    await drawer.waitFor({ state: "visible", timeout: 10_000 });
    await pollUntil(10_000, 400, async () => {
      const list = await pageA.locator('[data-testid="room-members-list"]').count();
      const solo = await pageA.locator('[data-testid="room-members-solo"]').count();
      if (list === 0 && solo === 0) throw new Error("抽屉既无列表也无 solo 态");
      if (solo > 0) {
        await pageA.screenshot({ path: join(OUT_DIR, "debug-drawer-solo.png") });
        throw new Error("抽屉显示「只有你」——0022 修复后 stale 回归，取证 debug-drawer-solo.png");
      }
      return "list";
    });
    await pageA.locator(`[data-testid="room-member-remove-${bUserId}"]`).click();
    // 「移出」重名（行按钮 + 确认框），确认框后挂载 → .last()（room-members-drawer.tsx:123/165）
    await pageA.getByRole("button", { name: "移出", exact: true }).last().click();
    await pollUntil(10_000, 400, async () => {
      const detail = await api(base, `/api/rooms/${roomId}`);
      const still = detail.body.room.members.some((member) => member.principalId === bUserId);
      if (still) throw new Error("成员列表里还有 B");
      return "removed";
    });
    await closeRoomMembersDrawer(pageA); // 显式关抽屉（点关闭钮 overlay.tsx:106）+ 真身校验（role=dialog 归零）
    // 注：不用 Esc + room-members-list count 当代理——0022 后移出成功抽屉翻 solo，list 本来就消失，
    // 代理校验会假绿（architect 失败现场实证：抽屉开着但 list count=0，我的关闭校验被骗过）

    // B 立刻发言的 API 契约：roomFor 反探测 → 404（src/rooms/routes.ts:56-63，backend 2.5）
    const rejected = await guestFetch(`/api/rooms/${roomId}/messages`, { method: "POST", body: { text: "移出后还想说话" } });
    assert(rejected.status === 404, `被移出成员发言应 404（防探测契约），实际 ${rejected.status}：${short(rejected.body, 200)}`);

    // B 的页面：移出不推送（B 已非成员，事件不到它）→ 两种可行动形态都实测出现过：
    // ① 旧时间线仍在 + 发言 → 错误横幅；② 事件触发重拉 → 失败态 EmptyState + 重试。任一即可行动，取证后继续。
    let actionable = "";
    if ((await pageB.locator('[data-testid="guest-room-send-error"]').count()) > 0) {
      actionable = "直接可见错误横幅";
    } else {
      const composerVisible = await pageB.locator('[data-testid="guest-room"] [data-testid="composer"] textarea').count();
      if (composerVisible > 0) {
        await sendGuestMessageViaUi(pageB, "移出后还想说话（UI）");
        try {
          await pageB.locator('[data-testid="guest-room-send-error"]').waitFor({ state: "visible", timeout: 8_000 });
          actionable = "发言后错误横幅";
        } catch { /* 横幅没出，走失败态分支 */ }
      }
      if (actionable === "") {
        await pollUntil(8_000, 400, async () => {
          if ((await pageB.locator('[data-testid="guest-room-retry"]').count()) === 0) throw new Error("也无失败态重试按钮");
          return "retry";
        });
        actionable = "失败态重试按钮";
      }
    }
    const pageState = (await pageB.locator('[data-testid="guest-room"]').innerText()).replace(/\s+/g, " ").slice(0, 200);
    const uiSendError = (await pageB.locator('[data-testid="guest-room-send-error"]').innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 120);
    await pageB.screenshot({ path: join(OUT_DIR, "02-item5a-removed.png") });
    return `B 已被移出；API 发言 404（反探测契约）；可行动错误（${actionable}）横幅「${short(uiSendError, 60)}」；页面：「${short(pageState, 80)}」`;
  });
  totalLeft();

  // ── 条 6：非成员访客 route 矩阵（按实现契约逐端点，architect 拍板 ①）──
  await runStep(base, "条6", "非成员访客打 /api/rooms/**：资源路由 404（防探测）、owner-only 403、列表过滤", 20_000, async () => {
    // 期望值全部带源码坐标（02-design 表）：产品改契约这里先红——想要的敏感度
    const cases = [
      { desc: "GET /api/rooms（列表）→ 200 且不含该房（roomVisibleFilter 过滤）", path: "/api/rooms", method: "GET", expect: 200, andListExcludes: true },
      { desc: "GET /api/rooms/:id → 404（roomFor 防探测 routes.ts:56-63）", path: `/api/rooms/${roomId}`, method: "GET", expect: 404 },
      { desc: "GET messages → 404", path: `/api/rooms/${roomId}/messages`, method: "GET", expect: 404 },
      { desc: "POST messages → 404", path: `/api/rooms/${roomId}/messages`, method: "POST", body: { text: "x" }, expect: 404 },
      { desc: "GET state → 404", path: `/api/rooms/${roomId}/state`, method: "GET", expect: 404 },
      { desc: "POST read → 404", path: `/api/rooms/${roomId}/read`, method: "POST", body: { seq: 1 }, expect: 404 },
      { desc: "POST share → 403（ownerOf routes.ts:256）", path: `/api/rooms/${roomId}/share`, method: "POST", body: {}, expect: 403 },
      { desc: "GET share → 403（routes.ts:278）", path: `/api/rooms/${roomId}/share`, method: "GET", expect: 403 },
      { desc: "DELETE share → 403（routes.ts:289）", path: `/api/rooms/${roomId}/share`, method: "DELETE", expect: 403 },
      { desc: "POST members → 403（ownerOf routes.ts:110）", path: `/api/rooms/${roomId}/members`, method: "POST", body: { principalType: "user", principalId: "x" }, expect: 403 },
    ];
    const results = [];
    for (const item of cases) {
      const res = await guestFetch(item.path, { method: item.method, body: item.body });
      assert(res.status === item.expect, `${item.desc} —— 实际 ${res.status}（期望 ${item.expect}）：${short(res.body, 200)}`);
      if (item.andListExcludes) {
        const ids = (res.body?.items ?? []).map((room) => room.id);
        assert(!ids.includes(roomId), `房间列表竟包含非成员房间（存在性泄漏）：${short(ids, 200)}`);
      }
      results.push(`${item.method} ${item.path.replace(roomId, ":id")} → ${res.status}`);
    }
    // 正例对照：房主身份同端点 200/201
    const ownerView = await api(base, `/api/rooms/${roomId}/messages`);
    assert(ownerView.status === 200, `房主 GET messages 应 200，实际 ${ownerView.status}`);
    await pageA.screenshot({ path: join(OUT_DIR, "03-item6-matrix.png") });
    return `矩阵 ${results.length} 端点全符契约；房主正例 200`;
  });
  totalLeft();

  // ── 条 5b：同一有效链接注册新用户名 → 回房可发言 ─────────────
  await runStep(base, "条5b", "B 用同一有效链接重新注册（新用户名）→ 回房 → 发言 → 房主看到", 30_000, async () => {
    winB.current = "条5b";
    // 旧 B 身份还登录着：先登出（guest-room 头部按钮），否则 /g/<code> 直接进旧壳看不到注册表单
    await pageB.locator('[data-testid="guest-room-logout"]').click();
    await pageB.locator('[data-testid="guest-username"]').waitFor({ state: "visible", timeout: 20_000 });
    const enterHow = await registerGuestAndEnterRoom(pageB, base, shareUrl, { username: B2_NAME, email: B2_EMAIL });
    await waitGuestRoomTitle(pageB, roomTitle);
    await refreshGuestCookie();
    await sendGuestMessageViaUi(pageB, B2_MESSAGE);
    await waitTimelineText(pageB, B2_MESSAGE, { kind: "guest" });
    await waitTimelineText(pageA, B2_MESSAGE, { authorType: "user" });
    // A 侧成员数恢复：owner + 新 B2（原 B 已删）
    const detail = await api(base, `/api/rooms/${roomId}`);
    const userMembers = detail.body.room.members.filter((member) => member.principalType === "user");
    assert(userMembers.length === 2, `成员应 2 人（owner+二号），实际 ${userMembers.length}：${JSON.stringify(userMembers)}`);
    await pageB.screenshot({ path: join(OUT_DIR, "04-item5b-rejoined.png") });
    return `${B2_NAME} 凭同一链接${enterHow}回房；发言互见；成员 owner+二号`;
  });
  totalLeft();

  // ── 条 4：撤销链接 → 新用户拒；已入房朋友登出再登录仍能进 ────
  await runStep(base, "条4", "撤销链接→新用户注册失败（guest-invalid）→朋友登出再登录（一次性码）仍能进", 45_000, async () => {
    // 前置卫生断言：上一步留下的覆盖层不许影响本步（architect 硬要求；0022 教训）
    await pollUntil(5_000, 200, async () => {
      const open = (await pageA.locator('[role="dialog"]').count()) + (await pageB.locator('[role="dialog"]').count()) + (await pageD.locator('[role="dialog"]').count());
      if (open > 0) throw new Error(`条 4 开始前仍有 ${open} 个 dialog（上一步覆盖层未清）`);
      return "clean";
    });
    // 顺序（architect 条 4 语义 + UI 可达性）：B 先登出（链接还有效 → 落在表单，能切到登录页签）；
    // 再撤销；再新用户 D 开已撤链接 → guest-invalid；最后 B 提交登录 → 走 P0-2 重登（routes.ts:183-186）。
    // （若先撤再登出，B 会落在已撤码的 invalid 相位，门户不给表单——后端支持重登但 UI 不可达，UX 发现，回执报告）
    winB.current = "条4";
    await pageB.locator('[data-testid="guest-room-logout"]').click();
    await pageB.locator('[data-testid="guest-username"]').waitFor({ state: "visible", timeout: 20_000 });
    await pageB.locator("#guest-auth-tab-login").click(); // ui.tsx:540 id=<idPrefix>-tab-<value>
    await pageB.locator('[data-testid="guest-login-code"]').waitFor({ state: "visible", timeout: 10_000 });
    await pageB.locator('[data-testid="guest-username"]').fill(B2_NAME);
    await pageB.locator('[data-testid="guest-email"]').fill(B2_EMAIL);

    // A 撤销（分享卡片 → 确认）。点击被挡时抓覆盖层诊断 + 几何矩形（bbox 相交定案），不盲猜
    winA.current = "条4";
    const grabGeo = () => pageA.evaluate(() => {
      const pick = (testid) => {
        const node = document.querySelector(`[data-testid="${testid}"]`);
        if (node === null) return null;
        const box = node.getBoundingClientRect();
        return { testid, x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height), cx: Math.round(box.x + box.width / 2), cy: Math.round(box.y + box.height / 2) };
      };
      return {
        viewport: { w: window.innerWidth, h: window.innerHeight },
        boxes: [pick("room-share-entry"), pick("room-members"), pick("room-members-stack"), pick("room-title")],
        dialogs: [...document.querySelectorAll("[role=\"dialog\"]")].map((node) => ({
          aria: node.getAttribute("aria-label"), visible: !!(node.offsetWidth || node.offsetHeight),
        })),
      };
    });
    const boxesIntersect = (a, b) => a !== null && b !== null && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    // 点击前先做 hit-test 稳定判据：中心点必须命中 share-entry 自身/子孙（临时 toast/动效占位时等它过去）。
    // 不用 force（会把真遮挡藏起来）；超时则带完整几何+占据者证据报错。
    await pollUntil(12_000, 300, async () => {
      const hit = await pageA.evaluate(() => {
        const node = document.querySelector('[data-testid="room-share-entry"]');
        if (node === null) throw new Error("share-entry 不在 DOM");
        const box = node.getBoundingClientRect();
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const describe = (element) => element === null ? "null" : `${element.tagName.toLowerCase()}${element.getAttribute("data-testid") ? `[${element.getAttribute("data-testid")}]` : ""}${element === node || node.contains(element) ? "(share 自身)" : ""}`;
        return {
          hitOK: top !== null && (top === node || node.contains(top)),
          topDesc: describe(top),
          box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) },
        };
      });
      if (!hit.hitOK) throw new Error(`中心点被 ${hit.topDesc} 占据 box=${JSON.stringify(hit.box)}`);
      return hit;
    }).catch(async (waitError) => {
      const geo = await grabGeo();
      await pageA.screenshot({ path: join(OUT_DIR, "debug-item4-blocked.png"), fullPage: true });
      const [share, memberBar, stack] = geo.boxes;
      const overlaps = [
        memberBar !== null && boxesIntersect(share, memberBar) ? "room-members 与 share-entry 矩形相交" : null,
        stack !== null && boxesIntersect(share, stack) ? "room-members-stack 与 share-entry 矩形相交" : null,
      ].filter(Boolean).join("；") || "未见矩形相交（嫌疑转向时序/hit-test）";
      throw new Error(`room-share-entry 不可点击（hit-test 等待超时）。几何：share=${JSON.stringify(geo.boxes[0])} memberBar=${JSON.stringify(geo.boxes[1])} stack=${JSON.stringify(geo.boxes[2])} viewport=${JSON.stringify(geo.viewport)}；判定：${overlaps}；dialogs=${JSON.stringify(geo.dialogs)}；截图 debug-item4-blocked.png；等待详情：${short(String(waitError), 200)}`);
    });
    await pageA.locator('[data-testid="room-share-entry"]').click({ timeout: 8_000 });
    await pageA.locator('[data-testid="room-share-ready"]').waitFor({ state: "visible", timeout: 10_000 });
    await pageA.locator('[data-testid="room-share-revoke"]').click();
    await pageA.getByRole("button", { name: "撤销链接", exact: true }).click(); // ConfirmDialog（room-share-card.tsx:203）
    await pollUntil(10_000, 400, async () => {
      const share = await api(base, `/api/rooms/${roomId}/share`);
      if (share.status !== 200) throw new Error(`GET share → ${share.status}`);
      if (share.body?.share !== null) throw new Error(`分享仍有效：${short(share.body, 120)}`);
      return "revoked";
    });
    await pageA.keyboard.press("Escape"); // 关分享卡片（撤销后卡片翻空态但不自关）——不关会挡设置入口
    await pollUntil(5_000, 200, async () => {
      const ready = await pageA.locator('[data-testid="room-share-ready"]').count();
      const empty = await pageA.locator('[data-testid="room-share-empty"]').count();
      if (ready + empty > 0) throw new Error("分享卡片未关闭（Esc 无效）");
      return "closed";
    });

    // 新用户（全新 context D）打开已撤链接 → guest-invalid
    winD.current = "条4";
    await pageD.goto(`${base}${shareUrl}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await pageD.locator('[data-testid="guest-invalid"]').waitFor({ state: "visible", timeout: 15_000 });
    const invalidText = (await pageD.locator('[data-testid="guest-invalid"]').innerText()).slice(0, 120);
    assert(invalidText.includes("撤销"), `guest-invalid 文案应说明撤销，实际：「${invalidText}」（src/guest/routes.ts:84）`);
    await pageD.screenshot({ path: join(OUT_DIR, "05-item4-revoked.png") });

    // A 签一次性登录码（设置 → 访客 → 用户行 → 生成登录码）
    await pageA.locator('[aria-label="设置"]').first().click(); // rail（design/rail.tsx:70）
    const guestSection = pageA.getByText("访客", { exact: true }).first();
    await guestSection.click();
    await pageA.locator('[data-testid="guest-users-card"]').waitFor({ state: "visible", timeout: 15_000 });
    const row = pageA.locator('[data-testid="guest-user-row"]', { hasText: B2_NAME }).first();
    await row.locator('[data-testid="guest-login-code-generate"]').click(); // 0022 补的 testid（guest-admin.tsx:769），替代原文案定位
    const codeBox = pageA.locator('[data-testid="guest-login-code"]');
    await codeBox.waitFor({ state: "visible", timeout: 10_000 });
    const code = (await codeBox.locator("code").innerText()).replace(/\s/g, "");
    assert(/^\d{6}$/.test(code), `登录码形状不对：「${code}」`);

    // B 用码登录（撤销后成员仍可登录：src/guest/routes.ts:183-186 P0-2）
    await pageB.locator('[data-testid="guest-username"]').fill(B2_NAME);
    await pageB.locator('[data-testid="guest-email"]').fill(B2_EMAIL);
    await pageB.locator('[data-testid="guest-login-code"]').fill(code);
    await pageB.locator('[data-testid="guest-submit"]').click();
    const enterHow = await pollUntil(8_000, 400, async () => {
      if ((await pageB.locator('[data-testid="guest-room"]').count()) === 0) throw new Error("登录后 guest-room 未自动打开");
      return "auto";
    }).catch(async () => {
      const open = pageB.locator('[data-testid="guest-open-room"]');
      assert((await open.count()) > 0, "登录后既无 guest-room 也无 guest-open-room");
      await open.first().click();
      await pageB.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
      return "fallback";
    });
    await waitGuestRoomTitle(pageB, roomTitle);
    // 历史完整：A 历史 + B 一条 + 二号一条 都在
    await waitTimelineText(pageB, "A 的历史消息", { kind: "guest" });
    await waitTimelineText(pageB, B_MESSAGE, { kind: "guest" });
    await waitTimelineText(pageB, B2_MESSAGE, { kind: "guest" });
    await pageB.screenshot({ path: join(OUT_DIR, "06-item4-relogin.png") });
    return `链接已撤（share=null）；新用户见「${short(invalidText, 60)}」；${B2_NAME} 登出→一次性码登录→${enterHow}回房，历史完整`;
  });
  totalLeft();

  // ── 条 7：全程干净 + 白名单核对 ────────────────────────────────
  await runStep(base, "条7", "全程 console/pageerror 干净；4xx 白名单逐请求核对", 10_000, async () => {
    // 白名单（窄口径，逐请求）：① 注册/登出/进入门户时的探测 GET /api/guest/me → 401（principal.ts:13 设计）
    // ——实测每次门户进入发 2 次（App.tsx resolvePrincipal + GuestPortal.resolve 各一次），本脚本 5 次进入 ≈10 次；
    // ② 已撤码的门户探测 GET /api/guest/invite/<code> → 401（routes.ts:84-85），window 条4（context D）；
    // ③ 条5a 里 B 页面发言/拉数的 404（被移出后）——按窗口+URL+状态码精确匹配
    const probes401 = counters.httpErrors.filter((error) => error.status === 401 && error.url.endsWith("/api/guest/me"));
    assert(probes401.length <= 12, `guest/me 探测 401 出现 ${probes401.length} 次（上限 12：5 次门户进入 ×2 次/次），超了说明探测行为变了`);
    const inviteProbe401 = counters.httpErrors.filter((error) =>
      error.window === "条4" && error.status === 401 && error.url.includes("/api/guest/invite/"));
    assert(inviteProbe401.length <= 2, `已撤码门户探测 401 出现 ${inviteProbe401.length} 次（上限 2）`);
    const removal404 = counters.httpErrors.filter((error) =>
      error.window === "条5a" && error.status === 404 && error.url.includes(`/api/rooms/${roomId}`));
    assert(removal404.length <= 3, `条5a 的 404 出现 ${removal404.length} 次（上限 3），超了说明有意外请求`);
    const expected = new Set([...probes401, ...inviteProbe401, ...removal404]);
    const unexpected = counters.httpErrors.filter((error) => !expected.has(error));
    assert(unexpected.length === 0, `非白名单 4xx/5xx ×${unexpected.length}：${short(JSON.stringify(unexpected), 400)}`);
    const console401 = counters.consoleErrors.filter((error) => error.text.includes("401"));
    const console404 = counters.consoleErrors.filter((error) => error.text.includes("404"));
    assert(console401.length <= probes401.length + inviteProbe401.length, `console 401 噪声 ${console401.length} > 白名单请求 ${probes401.length + inviteProbe401.length}`);
    assert(console404.length <= removal404.length, `console 404 噪声 ${console404.length} > 白名单请求 ${removal404.length}`);
    const otherConsole = counters.consoleErrors.filter((error) => !console401.includes(error) && !console404.includes(error));
    assert(otherConsole.length === 0, `console error ×${otherConsole.length}：${short(JSON.stringify(otherConsole), 300)}`);
    assert(counters.pageErrors.length === 0, `pageerror ×${counters.pageErrors.length}：${short(JSON.stringify(counters.pageErrors), 300)}`);
    return `console 0 error / 0 pageerror；白名单：guest/me 401 ×${probes401.length}、条5a 404 ×${removal404.length}`;
  });

  await browser.close();

  const totalMs = runner.elapsedMs();
  const pass = runner.checks.filter((check) => check.status === "pass").length;
  const fail = runner.checks.filter((check) => check.status === "fail").length;
  const skip = runner.checks.length - pass - fail;
  const ok = fail === 0 && skip === 0 && totalMs <= TOTAL_BUDGET_MS;

  const report = {
    ok,
    feature: "f-bhbk56tf7gmx/0010 R2 全量·纯 UI 链（条1/4/5/6/7）",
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
    screenshots: ["01-item1-entered.png", "01-item1-owner-sees.png", "02-item5a-removed.png", "03-item6-matrix.png", "04-item5b-rejoined.png", "05-item4-revoked.png", "06-item4-relogin.png"]
      .map((file) => join(OUT_DIR, file))
      .filter((path) => existsSync(path)),
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    `# R2 全量·纯 UI 链报告`,
    "",
    `- 结论：${ok ? "通过" : "未通过"}（${pass} pass / ${fail} fail / ${skip} skip）`,
    `- 墙钟：${totalMs}ms（预算 ≤${TOTAL_BUDGET_MS}ms${report.overBudget ? "，**超预算**" : ""}；不含起服务/安装；零真模型回合）`,
    `- 环境：端口 ${env.envSummary.port}；清理：${env.envSummary.cleanup}`,
    "",
    "| 步 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|---|",
    ...runner.checks.map((check) => `| ${check.id} | ${check.status} | ${check.durationMs}ms | ${short(check.detail ?? "", 160).replace(/\|/g, "\\|")} |`),
  ];
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);
  console.log(`\n========== R2·纯 UI 链汇总 ==========`);
  for (const check of runner.checks) {
    console.log(`  ${check.status === "pass" ? "✅" : "❌"} ${check.id} ${check.status}（${check.durationMs}ms）${check.detail === "" ? "" : ` — ${short(check.detail, 120)}`}`);
  }
  console.log(`合计 ${totalMs}ms → ${ok ? "PASS" : "FAIL"}（${pass}/${fail}/${skip}）；证据：${OUT_DIR}`);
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
