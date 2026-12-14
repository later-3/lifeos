#!/usr/bin/env node
/**
 * 成员管理 UI 契约（R2·W4 · 0019）——第一个房间 UI 契约。
 *
 * 走法（UI 是用户唯一路径：API 通 ≠ 用户点得通）：
 *   房间 tab → 进房 → 点成员条 → 面板 → 勾选 Agent → 添加 → 行与成员条同步（不刷新整页）
 *   → 移出 → 二次确认（文案不写"永久"）→ 行消失 → 整页刷新 → 仍不在（持久化）。
 *
 * 「非 owner 看不到管理按钮」不在本文件（隔离实例没有第二个登录用户，seed 只装主人身份）；
 * owner 判据是真判据（room-view 的 isOwner = profile.id === ownerUserId），组件级由
 * 条件传 props 保证（非 owner 拿到的 Drawer 无 onRemove/onAddAgents → 控件根本不渲染），
 * 端到端留集成验收用两浏览器走（0019 收尾已声明）。
 *
 * 用法（只跑这一条契约，不全跑 259 条）：
 *   node frontend/test/run-isolated.mjs --seed frontend/test/ui-room-members.mjs
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";

// 与 ui-contract.mjs 同一条加载链（playwright-core 是仓库依赖，不回退机器缓存）。
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
].filter(Boolean);

function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (existsSync(candidate)) return createRequire(import.meta.url)(candidate);
  }
  throw new Error(`找不到 playwright-core（找过：${PLAYWRIGHT_CANDIDATES.join(", ")}）`);
}

const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ✔ ${name}`);
  } else {
    failures.push(`${name}${detail === "" ? "" : ` —— ${detail}`}`);
    console.error(`  ✘ ${name}${detail === "" ? "" : ` —— ${detail}`}`);
  }
}

async function main() {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);

  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });

  // fixture：建房走 API（被测链路是成员管理，不是建房——建房有自己的面板与覆盖）。
  // 空房（agentIds 空）→「添加成员」清单里有可选 Agent。
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "成员管理契约房", agentIds: [] }),
    });
    if (!response.ok) return { ok: false, status: response.status };
    const body = await response.json();
    return { ok: true, id: body.room.id };
  });
  check("fixture：建房成功（owner 身份）", created.ok, JSON.stringify(created));
  if (!created.ok) {
    await browser.close();
    return finish();
  }

  // 进房间 tab → 进房。
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${created.id}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });

  // 开成员面板：solo 态（只有房主 → EmptyState 分支）+ 添加区块 + 可选 Agent。
  // 0027 硬要求：打开抽屉即刷新（0022 行为，refreshMembers 走 GET /state）——
  // 成员条搬进共享组件后，刷新必须仍在调用点闭包里；断言方式 = 计数「点击后新出现的 state GET」。
  let stateGetsAfterOpen = 0;
  page.on("request", (r) => {
    if (r.url().includes(`/api/rooms/${created.id}/state`) && r.method() === "GET") stateGetsAfterOpen += 1;
  });
  await page.getByTestId("room-members").click();
  await page.getByTestId("room-members-solo").waitFor({ state: "visible" });
  await page.waitForResponse((r) => r.url().includes(`/api/rooms/${created.id}/state`) && r.method() === "GET", { timeout: 4000 }).catch(() => null);
  check("打开抽屉即刷新：点成员条又发了一次 state GET（0022 行为保留，0027 共享组件不碰业务）", stateGetsAfterOpen >= 1, `gets=${stateGetsAfterOpen}`);
  check("面板打开：solo 态（只有你）", true);
  check("面板打开：有「添加成员」区块（owner）", await page.getByTestId("room-members-add").isVisible());
  check("可选 Agent 列出 lifeosagent", await page.getByTestId("room-add-agent-lifeosagent").isVisible());

  // 添加：勾选 → 提交 → 行出现 + 顶栏成员条同步（验收 1：不刷新整页）。
  await page.getByTestId("room-add-agent-lifeosagent").check();
  await page.getByTestId("room-add-submit").click();
  await page.getByTestId("room-member-row-lifeosagent").waitFor({ state: "visible" });
  check("添加成功：面板行出现（非 solo，列表分支持管）", true);
  check("成员计数同步：2 位成员", await page.getByText("房间 · 2 位成员").isVisible());
  check("成员条同步：顶栏头像出现", await page.getByTestId("room-member-lifeosagent").isVisible());
  check("成员计数同步：2 位成员", await page.getByText("房间 · 2 位成员").isVisible());

  // 移出：二次确认；文案不写「永久」（54 §9.2：移出 = 删行，有效链接还能进来）。
  await page.getByTestId("room-member-remove-lifeosagent").click();
  const dialog = page.getByRole("dialog", { name: /移出房间/ });
  await dialog.waitFor({ state: "visible" });
  const dialogText = await dialog.innerText();
  check("确认框出现且说明「仍可通过有效链接再进来」", dialogText.includes("仍可通过有效链接再进来"), dialogText);
  check("确认框不写「永久」", !dialogText.includes("永久"), dialogText);
  await dialog.getByRole("button", { name: "移出" }).click();
  await page.getByTestId("room-member-row-lifeosagent").waitFor({ state: "detached" });
  check("移出成功：面板行消失", true);
  check("成员条同步：顶栏头像消失", await page.getByTestId("room-member-lifeosagent").waitFor({ state: "detached" }).then(() => true));

  // 持久化（验收 2）：整页刷新后重开面板，行不在。
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${created.id}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.getByTestId("room-members").click();
  await page.getByTestId("room-members-solo").waitFor({ state: "visible" });
  check("刷新后仍不在（已持久化删除，回到 solo 态）", (await page.getByTestId("room-member-row-lifeosagent").count()) === 0);

  /* —— R2-125 · C-0010-1：抽屉开即刷新（视图开着时成员表变了，开抽屉就要看到）——
   * 假绿防法（architect 拍板）：序列固定 A 开视图（成员快照已定格）→ B 后入房 → A 不重开视图
   * 直接开抽屉 → 断言看到 B。若先 B 入房再开视图，初始装载就含 B，修不修都绿。 */
  {
    // 上一段抽屉还开着（Modal 遮罩会拦截后续点击）：先 Esc 关掉。
    await page.keyboard.press("Escape");
    await page.getByTestId("room-members-solo").waitFor({ state: "detached" });
    const stale = await page.evaluate(async () => {
      const response = await fetch("/api/rooms", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "抽屉刷新契约房", agentIds: [] }),
      });
      if (!response.ok) return { ok: false, status: response.status };
      const body = await response.json();
      return { ok: true, id: body.room.id };
    });
    check("fixture：第二间房创建（owner 身份）", stale.ok, JSON.stringify(stale));
    if (stale.ok) {
      // 进房视图：此刻成员快照定格为只有房主；之后保持视图开着，模拟 A 开着 room-view。
      await page.getByTestId("rooms-entry").click();
      await page.getByTestId(`room-row-${stale.id}`).click();
      await page.getByTestId("room-view").waitFor({ state: "visible" });
      // 快照定格判据：顶栏已渲染「1 位成员」（room.members 已装载）。
      // 没有这道等，注册可能跑在装载完成之前 → 初始快照已含 B → 修不修都绿（实测踩过）。
      await page.getByText("房间 · 1 位成员").waitFor({ state: "visible" });

      // B 入房走真链路：分享码 → 访客注册（注册即入房，src/guest/users.ts:200-201）。
      // node fetch（不进浏览器 cookie jar）：页面不沾访客 cookie，A 保持主人身份。
      const base = APP_URL.replace("localhost", "127.0.0.1");
      const share = await (await fetch(`${base}/api/rooms/${stale.id}/share`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      })).json();
      const registered = await (await fetch(`${base}/api/guest/register`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: share.share.code, username: "后入房小B", email: "late-b@example.com" }),
      })).json();
      check("fixture：分享码 + 访客注册（注册即入房）", Boolean(registered?.user?.id), JSON.stringify(registered).slice(0, 160));

      // 不重开视图、不刷新页面：直接开抽屉 → 打开即刷新 → 应看到 2 位成员（含后入房的小B）。
      await page.getByTestId("room-members").click();
      await page.getByTestId(`room-member-row-${registered.user.id}`).waitFor({ state: "visible" });
      check("开抽屉即刷新：后入房成员的行出现（不重开视图）", true);
      check("成员计数同步：顶栏 2 位成员", await page.getByText("房间 · 2 位成员").isVisible());
      check("非 solo 态：EmptyState 分支退场", (await page.getByTestId("room-members-solo").count()) === 0);
    }
  }

  await browser.close();
  return finish();
}

function finish() {
  if (failures.length > 0) {
    console.error(`\nui-room-members：${failures.length} 条红`);
    process.exit(1);
  }
  console.log("\nui-room-members：全绿");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
