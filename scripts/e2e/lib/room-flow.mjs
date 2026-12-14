/**
 * room-flow.mjs — 房间 E2E 的 UI 流程件（0010 从 room-r2.mjs 抽出，r2 与 r2-agent 同源）。
 *
 * 每个函数封装一段"用户视角"的 UI 动作链（C425：身份的第一个动作必须点 UI），
 * 断言留在调用方（各脚本按条组织断言与预算）；这里只做「动作 + 就绪等待」。
 * 坐标依据见 0010 的 02-design.md；改流程先读那份的 path:line。
 */

import { join } from "node:path";
import { api, assert, guestTimelineDom, pollUntil, roomTimelineDom } from "./room-env.mjs";

/**
 * 显式关闭成员抽屉（弹层纪律：一个步骤留下的覆盖层不许影响下一步）。
 * 点 Modal 自带的关闭钮（overlay.tsx:106，label=关闭）——比 Esc 稳（不依赖焦点/对话框栈顶）；
 * 校验真身：role=dialog 归零，**不用**内部元素 count 当代理（0022 后移出成功抽屉翻 solo 态，
 * room-members-list 本来就消失——拿它验证关闭会假绿，architect 失败现场实证）。
 */
export async function closeRoomMembersDrawer(page) {
  const drawer = page.locator('[role="dialog"][aria-label="房间成员"]');
  if ((await drawer.count()) === 0) return "already-closed";
  await drawer.getByRole("button", { name: "关闭" }).click();
  return pollUntil(5_000, 200, async () => {
    if ((await drawer.count()) > 0) throw new Error("成员抽屉未关闭（点了关闭钮仍在）");
    return "closed";
  });
}

/**
 * A 建房（UI 全程）：rooms-entry → rooms-create → 标题（+可选选 agent chips）→ 提交 → 行可见。
 * 返回 roomId。agentIds 形如 ["lifeosagent"]（chip testid = rooms-create-agent-<id>，rooms-panel.tsx:237）。
 */
export async function createRoomViaUi(page, base, { title, agentIds = [] }) {
  const entry = page.locator('[data-testid="rooms-entry"]');
  await entry.waitFor({ state: "visible", timeout: 20_000 });
  await entry.click();
  await page.locator('[data-testid="rooms-create"]').click();
  await page.locator('[data-testid="rooms-create-title"]').fill(title);
  for (const agentId of agentIds) {
    await page.locator(`[data-testid="rooms-create-agent-${agentId}"]`).click();
  }
  await page.locator('[data-testid="rooms-create-submit"]').click();
  return pollUntil(10_000, 400, async () => {
    const listed = await api(base, "/api/rooms");
    assert(listed.status === 200, `GET /api/rooms → ${listed.status}`);
    const found = (listed.body?.items ?? []).find((room) => room.title === title);
    if (found === undefined) throw new Error("列表里还没有新建的房间");
    const rowEl = page.locator(`[data-testid="room-row-${found.id}"]`);
    if ((await rowEl.count()) === 0) throw new Error(`API 已有房间 ${found.id}，UI 列表行未出现`);
    return found.id;
  });
}

/** A 点行进房间视图，等标题就绪。 */
export async function openRoomView(page, roomId, roomTitle) {
  await page.locator(`[data-testid="room-row-${roomId}"]`).click();
  await page.locator('[data-testid="room-view"]').waitFor({ state: "visible", timeout: 10_000 });
  await pollUntil(10_000, 500, async () => {
    const title = (await page.locator('[data-testid="room-title"]').innerText().catch(() => "")).trim();
    if (title !== roomTitle) throw new Error(`房间视图标题「${title}」≠「${roomTitle}」`);
    return title;
  });
}

/** 房主在房间视图 composer 发言（composer 必须限定在 room-view 内——portal 覆盖时主 composer 仍在 DOM）。 */
export async function sendRoomMessageViaUi(page, text) {
  const composer = page.locator('[data-testid="room-view"] [data-testid="composer"] textarea');
  await composer.waitFor({ state: "visible", timeout: 10_000 });
  await composer.fill(text);
  await composer.press("Enter");
}

/** A 生成分享链接（UI 分享卡片），返回相对 url（/g/<code>）。临时 home 全新 → 必走 empty → generate。 */
export async function generateShareLink(page, base, roomId) {
  await page.locator('[data-testid="room-share-entry"]').click(); // 唯一分享入口（room-view.tsx:356）
  await pollUntil(10_000, 400, async () => {
    const empty = await page.locator('[data-testid="room-share-empty"]').count();
    const ready = await page.locator('[data-testid="room-share-ready"]').count();
    if (empty === 0 && ready === 0) throw new Error("分享卡片未渲染（既无 empty 也无 ready 态）");
    return { empty, ready };
  });
  if ((await page.locator('[data-testid="room-share-generate"]').count()) > 0) {
    await page.locator('[data-testid="room-share-generate"]').click();
  }
  await page.locator('[data-testid="room-share-ready"]').waitFor({ state: "visible", timeout: 10_000 });
  const url = (await page.locator('[data-testid="room-share-url"]').inputValue()).trim();
  assert(/^\/g\/\S+$/.test(url), `分享链接形状不对：「${url}」（应为相对路径 /g/<code>，src/rooms/share.ts:34）`);
  const share = await api(base, `/api/rooms/${roomId}/share`);
  assert(share.status === 200 && share.body?.share?.url === url, `GET /share 与卡片不一致：${share.status}`);
  // 关卡片（Esc，overlay.tsx:59）——不关会挡住 A 页面上后续一切点击（0009 无此问题因卡片是末步；0010 后续还要点成员条/设置）
  await page.keyboard.press("Escape");
  await pollUntil(5_000, 200, async () => {
    if ((await page.locator('[data-testid="room-share-ready"]').count()) > 0) throw new Error("分享卡片未关闭（Esc 无效）");
    return "closed";
  });
  return url;
}

/**
 * B 打开链接注册进房（guest-portal，默认 register 页签）。
 * 返回进入方式："auto"（房间自动打开）| "fallback"（点了 guest-open-room）。
 */
export async function registerGuestAndEnterRoom(page, base, shareUrl, { username, email }) {
  await page.goto(`${base}${shareUrl}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.locator('[data-testid="guest-username"]').waitFor({ state: "visible", timeout: 20_000 });
  await page.locator('[data-testid="guest-username"]').fill(username);
  await page.locator('[data-testid="guest-email"]').fill(email);
  await page.locator('[data-testid="guest-submit"]').click();
  // 注册成功 → workspace 探测房间 → guest-room 自动打开（App.tsx:3626）；探测有延迟 → 兜底按钮
  return pollUntil(8_000, 400, async () => {
    if ((await page.locator('[data-testid="guest-room"]').count()) === 0) throw new Error("guest-room 未自动打开");
    return "auto";
  }).catch(async () => {
    const open = page.locator('[data-testid="guest-open-room"]');
    if ((await open.count()) === 0) throw new Error("guest-room 未自动打开且找不到 guest-open-room 兜底按钮");
    await open.first().click();
    await page.locator('[data-testid="guest-room"]').waitFor({ state: "visible", timeout: 10_000 });
    return "fallback";
  });
}

/** 等 guest-room 标题就绪。 */
export async function waitGuestRoomTitle(page, roomTitle) {
  return pollUntil(10_000, 500, async () => {
    const title = (await page.locator('[data-testid="guest-room-title"]').innerText().catch(() => "")).trim();
    if (title !== roomTitle) throw new Error(`guest-room 标题「${title}」≠「${roomTitle}」`);
    return title;
  });
}

/** 访客在 guest composer 发言。 */
export async function sendGuestMessageViaUi(page, text) {
  const composer = page.locator('[data-testid="guest-room"] [data-testid="composer"] textarea');
  await composer.waitFor({ state: "visible", timeout: 10_000 });
  await composer.fill(text);
  await composer.press("Enter");
}

/** 轮询等某方的房间时间线出现含指定文本的行（可限定作者）。 */
export async function waitTimelineText(page, text, { authorType, timeoutMs = 15_000, kind = "room" } = {}) {
  const rows = () => (kind === "guest" ? guestTimelineDom(page) : roomTimelineDom(page));
  return pollUntil(timeoutMs, 500, async () => {
    const list = await rows();
    const hit = list.find((line) =>
      (authorType === undefined || line.authorType === authorType) && line.text.includes(text));
    if (hit === undefined) throw new Error(`时间线没有目标文本「${text}」（共 ${list.length} 行）`);
    return hit;
  });
}

/** 房间状态（running/pending）轮询快照。 */
export async function roomStateCounts(base, roomId) {
  const state = await api(base, `/api/rooms/${roomId}/state`);
  assert(state.status === 200, `GET /state → ${state.status}`);
  const s = state.body?.state ?? {};
  return { running: s.running?.length ?? 0, pending: s.pending?.length ?? 0 };
}

/** 房间消息列表（API，房主/成员身份皆可读自己可见的房间）。 */
export async function roomMessagesApi(base, roomId) {
  const messages = await api(base, `/api/rooms/${roomId}/messages`);
  assert(messages.status === 200, `GET /messages → ${messages.status}`);
  return messages.body.items;
}

/** 证据目录里截图的统一命名落点。 */
export function shotPath(outDir, name) {
  return join(outDir, name);
}
