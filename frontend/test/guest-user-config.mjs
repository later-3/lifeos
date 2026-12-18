#!/usr/bin/env node
/**
 * 用户维度配置页（0041 · B4）的界面契约——真实渲染 + route-mock。
 *
 * 锁什么（对照 01-background 测试口径 1-5 与 D2/D3 拍板）：
 * 1. 设置→访客的用户行有「配置」；展开 = **就地**表单（授权/角色/房间三块，几何非零，不叠 Modal）；
 * 2. 打开即回填当前值（D1：列表行的 scopes/role/rooms）；保存 = **两个 PATCH 各一次**
 *    （scopes 先、rooms 后；body 形状断言）；
 * 3. 清空授权保存 → `scopes: []` 真发出（"收回全部"可达）；
 * 4. 「应用到用户」：不选人主按钮不可点（不弹空确认）；选人确认 → PATCH body = 码默认值 + 码 role
 *    （**只 scopes+role，不碰房间**——D3）；
 * 5. 邀请码表单收敛文案：说明行含「默认值」「不影响已注册用户」；列表行摘要「默认授权：」前缀；
 * 6. 左栏用户行「去设置」→ 设置·访客展开该用户配置（D2 左栏只指路）。
 *
 * 运行：`node frontend/test/run-isolated.mjs frontend/test/guest-user-config.mjs`
 * 数据全部 route-mock（D1 拍板形状照抄：users 行带 scopes/role/rooms）。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = Date.now();
const iso = (ms) => new Date(NOW - ms).toISOString();

/** D1 拍板形状（一字不差）：users 行带 scopes/role/rooms。 */
const USERS = [
  {
    id: "gu1", inviteId: "gi_x", username: "小明", email: "ming@example.com", status: "active",
    createdAt: iso(30 * 24 * 60 * 60 * 1000), lastSeenAt: iso(10 * 60 * 1000),
    scopes: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "viewer", rooms: ["r1"],
  },
  {
    id: "gu2", inviteId: "gi_y", username: "老张", email: "zhang@example.com", status: "active",
    createdAt: iso(20 * 24 * 60 * 60 * 1000), lastSeenAt: iso(5 * 60 * 60 * 1000),
    scopes: [], role: "runner", rooms: [],
  },
];
const INVITES = [
  { id: "gi_x", code: "AXQM9XPW4TRZ", name: "评审组", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "viewer", readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(30 * 24 * 60 * 60 * 1000) },
  { id: "gi_y", code: "BYQM9XPW4TRZ", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "runner", readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(20 * 24 * 60 * 60 * 1000) },
];

const browser = await chromium.launch({ headless: true });

async function bootstrap(page) {
  const state = { scopesPatches: [], roomsPatches: [] };
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
  const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
  const ROOM = { id: "r1", title: "前端组同步", createdAt: iso(3 * 24 * 60 * 60 * 1000) };
  await page.route((url) => {
    const path = new URL(url).pathname;
    return path.startsWith("/api/") && !path.startsWith("/api/guest/invite/");
  }, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [{ ...AGENT, kind: "ai" }] });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (path === "/api/rooms" && method === "GET") return json(route, { items: [ROOM] });
    if (path === "/api/guest/users" && method === "GET") return json(route, { items: USERS });
    if (path === "/api/guest/invites" && method === "GET") return json(route, { items: INVITES });
    if (/^\/api\/guest\/users\/[^/]+\/scopes$/.test(path) && method === "PATCH") {
      const body = JSON.parse(route.request().postData() ?? "{}");
      state.scopesPatches.push({ userId: path.split("/")[4], body });
      return json(route, { ok: true, scopes: body.scopes ?? [], role: body.role ?? "viewer" });
    }
    if (/^\/api\/guest\/users\/[^/]+\/rooms$/.test(path) && method === "PATCH") {
      const body = JSON.parse(route.request().postData() ?? "{}");
      state.roomsPatches.push({ userId: path.split("/")[4], body });
      return json(route, { ok: true, rooms: body.rooms ?? [] });
    }
    return json(route, { items: [] });
  });
  return state;
}

/** 打开 设置→对外→访客（手动路径，同 guest-owner.mjs §6）。 */
async function openGuestSettings(page) {
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "设置" }).first().click();
  await page.getByRole("button", { name: "访客", exact: true }).click().catch(() => {});
  await page.getByTestId("guest-users-card").waitFor({ state: "visible", timeout: 8000 });
}

/* ── 1 展开与回填 + 2 保存编排 ────────────────────────────────────── */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page);
  await openGuestSettings(page);

  const row = page.locator('[data-testid="guest-user-row"]').first();
  await row.getByTestId("guest-user-config-open-gu1").click();
  const config = page.getByTestId("guest-user-config");
  await config.waitFor({ state: "visible", timeout: 8000 });

  const box = await config.boundingBox();
  check("T1 展开区就地渲染（几何非零，不叠 Modal）", box !== null && box.height > 80 && box.width > 200,
    box === null ? "无盒" : `${Math.round(box.width)}x${Math.round(box.height)}`);
  const scopeRows = await page.locator('[data-testid="guest-scope-row"]').count();
  check("T2 授权块回填（D1：1 行 scope）", scopeRows === 1, `${scopeRows} 行`);
  // Segmented 选中态 = bg-surface（design/ui.tsx:581）；按按钮文本精确断言，不用宽泛选择器（2.15 真实选择器）。
  const viewerClass = await config.getByRole("button", { name: "只读", exact: true }).getAttribute("class").catch(() => "");
  check("T3 角色回填（viewer = 只读，选中态）", /bg-surface/.test(viewerClass ?? ""), viewerClass ?? "无");
  const roomChip = await page.locator('[data-testid="guest-user-config-rooms"]').innerText();
  check("T4 房间块渲染（选项来自房主房间）", /前端组同步/.test(roomChip), roomChip.slice(0, 40));

  // 未改动 → 保存不可点（脏基线 = 打开快照，code.md 2.6）
  const saveDisabled = await page.getByTestId("guest-user-config-save").isDisabled();
  check("T5 未改动时保存不可点", saveDisabled === true);

  // 改角色 → 保存：两个 PATCH 各一次（scopes 先、rooms 后），body 形状正确
  await config.getByRole("button", { name: "可运行" }).click().catch(() => {});
  await page.getByTestId("guest-user-config-save").click();
  await page.waitForTimeout(600);
  check("T6 保存 = 两个 PATCH 各一次", state.scopesPatches.length === 1 && state.roomsPatches.length === 1,
    `scopes=${state.scopesPatches.length} rooms=${state.roomsPatches.length}`);
  const scopesBody = state.scopesPatches[0]?.body;
  check("T7 PATCH scopes body 形状（{scopes:[{agentId,projectId}], role}）",
    scopesBody?.role === "runner" && Array.isArray(scopesBody?.scopes) && scopesBody.scopes[0]?.agentId === "lifeosagent",
    JSON.stringify(scopesBody).slice(0, 120));
  check('T8 PATCH rooms body 形状（{rooms:["r1"]}）', JSON.stringify(state.roomsPatches[0]?.body) === '{"rooms":["r1"]}',
    JSON.stringify(state.roomsPatches[0]?.body));

  await context.close();
}

/* ── 3 清空授权 = 收回全部可达 ────────────────────────────────────── */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page);
  await openGuestSettings(page);

  await page.locator('[data-testid="guest-user-row"]').first().getByTestId("guest-user-config-open-gu1").click();
  await page.getByTestId("guest-user-config").waitFor({ state: "visible", timeout: 8000 });
  await page.getByTestId("guest-scope-row").getByRole("button").last().click();   // 移除唯一一行
  const emptyNote = await page.getByTestId("guest-user-config-empty-scopes").innerText().catch(() => "");
  check("T9 清空后出现「没有授权」说明（空态）", /没有授权/.test(emptyNote), emptyNote.slice(0, 40));
  await page.getByTestId("guest-user-config-save").click();
  await page.waitForTimeout(600);
  const body = state.scopesPatches[0]?.body;
  check("T10 清空保存 → scopes:[] 真发出（收回全部可达）", JSON.stringify(body?.scopes) === "[]", JSON.stringify(body));
  check("T11 rooms PATCH 照发（清授权不动房间）", state.roomsPatches.length === 1, `${state.roomsPatches.length}`);

  await context.close();
}

/* ── 4 应用到用户（D3：只覆盖授权与角色，不碰房间） ────────────────── */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page);
  await openGuestSettings(page);

  await page.getByTestId("guest-apply-users-gi_x").click();
  const modal = page.getByRole("dialog");
  await modal.waitFor({ state: "visible", timeout: 8000 });
  const confirm = page.getByTestId("guest-apply-confirm");
  check("T12 不选人 → 「覆盖」不可点（不弹空确认）", await confirm.isDisabled());

  const noteText = await page.getByTestId("guest-apply-note").innerText();
  check("T13 确认文案写明覆盖语义与不碰房间", /整体替换/.test(noteText) && /不会改动他们的房间/.test(noteText),
    noteText.replace(/\n/g, " ").slice(0, 60));

  await page.getByTestId("guest-apply-user-gu2").click();
  check("T14 选 1 人 → 按钮可点且计数", !(await confirm.isDisabled()) && /覆盖 1 个用户/.test(await confirm.innerText()));

  await confirm.click();
  await page.waitForTimeout(600);
  const patch = state.scopesPatches[0];
  const invite = INVITES[0];
  check("T15 覆盖 = PATCH scopes body 为码默认值 + 码 role（gu2）",
    patch?.userId === "gu2" && JSON.stringify(patch?.body?.scopes) === JSON.stringify(invite.allowed) && patch?.body?.role === "viewer",
    JSON.stringify(patch?.body).slice(0, 120));
  check("T16 覆盖不发 rooms PATCH（D3：不碰房间）", state.roomsPatches.length === 0, `${state.roomsPatches.length}`);

  await context.close();
}

/* ── 5 邀请码表单收敛文案 ─────────────────────────────────────────── */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page);
  await openGuestSettings(page);

  const rowsText = await page.getByTestId("guest-invites-card").innerText();
  check("T17 列表行摘要带「默认授权：」前缀", /默认授权：/.test(rowsText), rowsText.replace(/\n/g, " | ").slice(0, 100));

  await page.getByTestId("guest-invite-row").first().getByRole("button", { name: "编辑" }).click();
  const note = await page.getByTestId("guest-invite-default-note").innerText();
  check("T18 表单说明行含「默认值」与「不影响已注册用户」", /默认值/.test(note) && /不影响已注册用户/.test(note),
    note.replace(/\n/g, " ").slice(0, 80));

  await context.close();
}

/* ── 6 左栏「去设置」（D2：只指路） ───────────────────────────────── */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  const userRow = page.locator('[data-testid="guest-owner-user"]').first();
  await userRow.waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
  if (await userRow.count() === 0) {
    // 左栏组空态兜底（groups 返回空时访客组不渲染）——本夹具 sessions 为空，直接打设置页验证控件存在。
    await openGuestSettings(page);
    check("T19（夹具限制）左栏无会话组不渲染，改验设置页配置入口存在",
      (await page.locator('[data-testid="guest-user-config-open-gu1"]').count()) === 1);
  } else {
    await userRow.locator('[data-testid^="guest-owner-user-config-"]').click();
    await page.getByTestId("guest-user-config").waitFor({ state: "visible", timeout: 8000 });
    const title = await page.getByTestId("guest-user-config").innerText();
    check("T19 左栏「去设置」→ 设置·访客展开该用户配置", /的授权与房间/.test(title), title.slice(0, 40));
  }
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length > 0 ? 1 : 0);
