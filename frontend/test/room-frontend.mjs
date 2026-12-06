#!/usr/bin/env node
/**
 * 房间前端的**界面契约**（Task 0001 · P2/P3）。
 *
 * 单元层（test/session-grouping.test.mjs / room-timeline-merge.test.mjs）证明"分组/合并算得对"；
 * rooms-api.test.mjs 证明"端点给得出行"。这里证明**用户看得见**：
 *
 * 1. 房间行出现在 project 分组里（与"还没有会话"文案共存——混排的空态不吞房间）；
 * 2. 日期分组：今天展开、其余折叠、组头有数量；空组不渲染（只有出现过的桶才有组头）；
 * 3. 点昨天的组头能展开（折叠是可交互的，不是摆设）；
 * 4. 点房间行打开 root session：房间时间线行出现，**有真实几何**（testing 2.15 的 0×0 防线），
 *    完成行是灰底（bg-hover ≠ 页面底，frontend 2.30 的方向：容器比底亮/暗一档）；
 * 5. @ 路由（D6）：输入 @ 弹成员选择器；点选后发送，POST body 带**结构化 mentionAgentId**
 *    （route 拦截断言，不让真模型跑）；
 * 6. 新建房间（D5）：模态提交 → POST body 正确 → 刷新后房间出现在「今天」组。
 *
 * 夹具：真后端 + 独立家目录（`~/.lifeos-dev/0001`）——建房/发消息走真端点，
 * 完成行/历史时间直接写 messages.jsonl（appendRoomMessage 的落盘格式，一行一个 JSON）。
 *
 * 用法：先起开发实例（dev-port claim → supervisor → vite），然后
 *   APP_URL=http://localhost:5181 API_URL=http://127.0.0.1:43139 LIFEOS_HOME=~/.lifeos-dev/0001 \
 *   node frontend/test/room-frontend.mjs
 */
import { existsSync } from "node:fs";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

const APP_URL = process.env.APP_URL ?? "http://localhost:5181";
const API_URL = process.env.API_URL ?? "http://127.0.0.1:43143";
const HOME = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos-dev", "0001");

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}

/* ── 夹具：两个 agent + 两个房间（一个今天、一个三天前）+ 一条完成行 ── */

async function seed() {
  // 幂等夹具：重复运行不累积旧房间（上一轮的"三天前的房"会让 week 组计数翻倍，断言假红）
  await rm(join(HOME, "projects", "workspace", "rooms"), { recursive: true, force: true });
  const agents = {};
  for (const [id, name] of [["host-a", "Host A"], ["peer-x", "Peer X"]]) {
    const found = await (await fetch(`${API_URL}/api/agents`)).json();
    const existing = (found.items ?? []).find((item) => item.id === id);
    if (existing !== undefined) { agents[id] = existing; continue; }
    const created = await fetch(`${API_URL}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, description: `夹具 ${id}` }),
    });
    const body = await created.json();
    if (!created.ok) throw new Error(`建 agent 失败：${JSON.stringify(body)}`);
    agents[body.id ?? id] = body;
  }
  const hostId = agents["host-a"]?.id ?? "host-a";
  const peerId = agents["peer-x"]?.id ?? "peer-x";

  // 房间 A：刚建（今天组）；走真端点（顺带验证 POST /rooms 的真机链路）
  const createdRoom = await fetch(`${API_URL}/api/agents/${hostId}/projects/workspace/rooms`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "今天联调房", members: [peerId] }),
  });
  const roomA = (await createdRoom.json()).room;
  if (roomA === undefined) throw new Error("建房间 A 失败");

  // 房间 B：三天前活动的（近 7 天组）：真建房 + 手写一条三天前的消息（appendRoomMessage 的落盘格式）
  const createdB = await fetch(`${API_URL}/api/agents/${hostId}/projects/workspace/rooms`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "三天前的房", members: [peerId] }),
  });
  const roomB = (await createdB.json()).room;
  const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const dir = join(HOME, "projects", "workspace", "rooms", roomB.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "messages.jsonl"),
    `${JSON.stringify({ id: "m-old", at: threeDaysAgo, authorKind: "user", authorId: "xu", body: "三天前的一句话" })}\n`,
    { mode: 0o600 });

  // 房间 A 的一条完成行（P3 的合并渲染输入；回执由真端点写不了——直接落盘一行 system）
  const dirA = join(HOME, "projects", "workspace", "rooms", roomA.id);
  await appendFile(join(dirA, "messages.jsonl"),
    `${JSON.stringify({ id: "m-done", at: new Date(Date.now() - 60_000).toISOString(), authorKind: "system", authorId: peerId, body: "[Peer X 完成了 task 0001：房间时间线可渲染]" })}\n`);
  // Agent 发言行（Task 0002 · P3 发言者标注的数据源）：Peer X 在房间里发言
  await appendFile(join(dirA, "messages.jsonl"),
    `${JSON.stringify({ id: "m-agent", at: new Date(Date.now() - 30_000).toISOString(), authorKind: "agent", authorId: peerId, body: "看过了，时间线三类形状区分够清楚。" })}\n`);

  return { hostId, peerId, roomA, roomB };
}

/** 三个房间行的共同前置：页面打开、左列 agent 切到 host、会话列 ready。 */
async function openOnHost(page, hostId) {
  await page.addInitScript(([id]) => {
    localStorage.setItem("lifeos.lastAgent", id);
  }, [hostId]);
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  // 等已知元素 + 行数（testing 2.20/2.26：先确认页面渲染出了被测对象）
  await page.waitForSelector('[data-testid="groups-panel"]', { timeout: 30_000 });
  await page.waitForSelector('[data-testid="group-header"]', { timeout: 30_000 });
}

async function main() {
  const { playwright } = { playwright: await loadPlaywright() };
  const fixtures = await seed();
  const browser = await playwright.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (error) => check("页面无脚本错误", false, error.message));

  /* T1 列表：房间行混排 + 日期分组 */
  await openOnHost(page, fixtures.hostId);
  await page.waitForSelector('[data-testid="room-' + fixtures.roomA.id + '"]', { timeout: 30_000 });
  const roomARow = page.locator('[data-testid="room-' + fixtures.roomA.id + '"]');
  check("T1-1 房间行出现在会话列", (await roomARow.count()) === 1);
  const roomBox = await roomARow.boundingBox();
  check("T1-2 房间行有真实几何（高 ≥40）", roomBox !== null && roomBox.height >= 40, roomBox === null ? "无布局盒" : `h=${roomBox.height}`);
  // T1-3 移到展开后断言（折叠态下 week 组的行不渲染，提前查恒 0 —— 第一版测试在这里自己骗了自己）

  const todayBucket = page.locator('[data-testid="date-bucket"][data-bucket="today"]');
  const weekBucket = page.locator('[data-testid="date-bucket"][data-bucket="week"]');
  check("T1-4 「今天」组存在且默认展开（房间 A 在其中）", (await todayBucket.count()) === 1
    && (await page.locator('[data-bucket="today"] [data-testid^="room-"]').count()) >= 1);
  check("T1-5 「近 7 天」组存在且默认折叠（房间 B 三天前）", (await weekBucket.count()) === 1
    && (await page.locator('[data-bucket="week"] [data-testid^="room-"]').count()) === 0, "折叠时行不渲染");
  check("T1-6 空组不渲染（month/older 没有行也没有组头）",
    (await page.locator('[data-bucket="month"], [data-bucket^="older-"]').count()) === 0);
  const weekCount = await page.locator('[data-bucket="week"] [data-testid="date-bucket-count"]').textContent();
  check("T1-7 组头显示数量", weekCount?.trim() === "1", `count=${weekCount?.trim()}`);

  // T1-8 折叠是可交互的：点「近 7 天」组头 → 展开 → 房间 B 出现；此时两个房间行都可见（混排）
  await page.locator('[data-bucket="week"] [data-testid="date-bucket-header"]').click();
  await page.waitForSelector('[data-bucket="week"] [data-testid="room-' + fixtures.roomB.id + '"]', { timeout: 5_000 });
  check("T1-8 点组头展开折叠组", (await page.locator('[data-bucket="week"] [data-testid="room-' + fixtures.roomB.id + '"]').count()) === 1);
  check("T1-8b 展开后两个房间行都在（不同桶、同级混排）",
    (await page.locator('[data-testid^="room-"]').count()) >= 2);
  await page.locator('[data-bucket="week"] [data-testid="date-bucket-header"]').click();
  await page.waitForTimeout(200);
  check("T1-9 再点折叠回去", (await page.locator('[data-bucket="week"] [data-testid^="room-"]').count()) === 0);

  /* T1-10 「今天」组也可折叠（0058）：旧实现写入/读取语义相反，点「今天」永远无效 */
  const todayRoomCount = await page.locator('[data-bucket="today"] [data-testid^="room-"]').count();
  await page.locator('[data-bucket="today"] [data-testid="date-bucket-header"]').click();
  await page.waitForTimeout(200);
  check("T1-10a 点「今天」组头 → 折叠（行消失）",
    (await page.locator('[data-bucket="today"] [data-testid^="room-"]').count()) === 0);
  await page.locator('[data-bucket="today"] [data-testid="date-bucket-header"]').click();
  await page.waitForTimeout(200);
  check("T1-10b 再点 → 展开（行回来，房间 A 可见）",
    (await page.locator('[data-bucket="today"] [data-testid^="room-"]').count()) === todayRoomCount);

  /* T2 房间视图：点房间行 → root session + 合并时间线 */
  await roomARow.click();
  await page.waitForSelector('[data-testid="room-timeline-line"]', { timeout: 30_000 });
  const line = page.locator('[data-testid="room-timeline-line"][data-line-kind="done"]').first();
  check("T2-1 房间时间线完成行出现", (await line.count()) === 1);
  const lineBox = await line.boundingBox();
  check("T2-2 时间线行有真实几何（高 ≥20）", lineBox !== null && lineBox.height >= 20, lineBox === null ? "无布局盒" : `h=${lineBox.height}`);
  const lineBg = await line.evaluate((node) => getComputedStyle(node).backgroundColor);
  const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check("T2-3 完成行是灰底（与页面底不同色，frontend 2.30 方向）", lineBg !== bodyBg, `line=${lineBg} body=${bodyBg}`);
  const lineText = await line.textContent();
  check("T2-4 完成行正文 = 写入侧文案", lineText?.includes("完成了 task 0001") === true, lineText ?? "");

  /* T2b 成员条（Task 0002 · P3）：房间头部的成员清单（testing 2.15：先等被测对象，再断言几何） */
  await page.waitForSelector('[data-testid="room-members-bar"]', { timeout: 10_000 });
  const bar = page.locator('[data-testid="room-members-bar"]');
  const barBox = await bar.boundingBox();
  check("T2b-1 成员条出现且有真实几何（高 ≥24）", barBox !== null && barBox.height >= 24, barBox === null ? "无布局盒" : `h=${barBox.height}`);
  const memberItems = bar.locator('[role="listitem"]');
  const memberCount = await memberItems.count();
  check("T2b-2 成员行 = 你 + host + participant（3 项）", memberCount === 3, `count=${memberCount}`);
  // 头像几何：每个成员行里恰好 1 个 ≥20×20 的头像盒（图片头像 img 或首字母色块 span）。
  // host 徽标也带 rounded-full 但高 ~14px：计入命中但不算达标（严格计数防宽选择器恒绿）。
  const avatars = bar.locator('[role="listitem"] .rounded-full');
  const avatarCount = await avatars.count();
  let avatarOk = 0;
  for (let i = 0; i < avatarCount; i++) {
    const box = await avatars.nth(i).boundingBox();
    if (box !== null && box.width >= 20 && box.height >= 20) avatarOk += 1;
  }
  check("T2b-3 成员头像有真实几何（恰好 3 个 ≥20×20）", avatarOk === 3, `${avatarOk}/${avatarCount} 个达标（0 个 = 没测，testing 2.15）`);
  const barText = await bar.textContent();
  check("T2b-4 host 徽标与成员计数可见", barText?.includes("host") === true && barText?.includes("3 个成员") === true, barText ?? "");

  /* T2c 发言者标注（Task 0002 · P3）：Agent 发言行带头像+名字，不再是匿名灰行 */
  const agentLine = page.locator('[data-testid="room-timeline-line"][data-line-kind="agent"]').first();
  check("T2c-1 Agent 发言行出现", (await agentLine.count()) >= 1);
  const agentAvatarBox = await agentLine.locator(".rounded-full").first().boundingBox();
  check("T2c-2 发言行头像有真实几何（≥20×20）", agentAvatarBox !== null && agentAvatarBox.width >= 20 && agentAvatarBox.height >= 20,
    agentAvatarBox === null ? "无布局盒" : `${Math.round(agentAvatarBox.width)}x${Math.round(agentAvatarBox.height)}`);
  const agentLineText = await agentLine.textContent();
  check("T2c-3 发言者名字标注可见（Peer X）", agentLineText?.includes("Peer X") === true, agentLineText ?? "");
  const agentBg = await agentLine.evaluate((node) => getComputedStyle(node).backgroundColor);
  const bodyBg2 = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check("T2c-4 发言行无灰底（与系统行形状区分，不新增色相）", agentBg === bodyBg2, `line=${agentBg} body=${bodyBg2}`);

  /* T3 @ 路由（D6）：结构化字段，route 拦截不让真模型跑 */
  let mentionBody;
  await page.route(`**/api/agents/${fixtures.hostId}/projects/workspace/rooms/${fixtures.roomA.id}/messages`, async (route) => {
    if (route.request().method() === "POST") {
      mentionBody = route.request().postDataJSON();
      await route.fulfill({ status: 202, contentType: "application/json",
        body: JSON.stringify({ accepted: true, messageId: "m-stub" }) });
      return;
    }
    await route.continue();
  });
  const textarea = page.locator('[data-testid="composer"] textarea');
  await textarea.click();
  await textarea.fill("帮我看一下");
  await textarea.press("End");
  await textarea.type(" @");
  await page.waitForSelector('[data-testid="mention-palette"]', { timeout: 5_000 });
  check("T3-1 输入 @ 弹成员选择器", true);
  await page.locator('[data-testid="mention-member-' + fixtures.peerId + '"]').click();
  await page.waitForTimeout(200);
  check("T3-2 点选后浮层关闭、正文插入 @名字",
    (await page.locator('[data-testid="mention-palette"]').count()) === 0
    && (await textarea.inputValue()).includes("@Peer X"));
  await textarea.press("Enter");
  await page.waitForTimeout(500);
  check("T3-3 发送 body 带结构化 mentionAgentId（不依赖正文解析）",
    mentionBody !== undefined && mentionBody.mentionAgentId === fixtures.peerId
      && mentionBody.text.includes("帮我看一下"), JSON.stringify(mentionBody ?? {}));
  const optimistic = page.locator('[data-testid="room-timeline-line"][data-line-kind="mention"]');
  check("T3-4 提及行乐观出现", (await optimistic.count()) >= 1);
  const mentionAvatar = await optimistic.first().locator(".rounded-full").first().boundingBox();
  check("T3-5 提及行带用户头像（≥20×20）", mentionAvatar !== null && mentionAvatar.width >= 20 && mentionAvatar.height >= 20,
    mentionAvatar === null ? "无布局盒" : `${Math.round(mentionAvatar.width)}x${Math.round(mentionAvatar.height)}`);
  await page.unroute(`**/api/agents/${fixtures.hostId}/projects/workspace/rooms/${fixtures.roomA.id}/messages`);

  /* T4 新建房间（D5）：真端点提交（建房真链路 seed() 已验证过；这里验的是"建完出现在列表"） */
  await page.locator('[data-testid="new-room-button"]').first().click();
  await page.waitForSelector('[data-testid="room-create-title"]', { timeout: 5_000 });
  await page.fill('[data-testid="room-create-title"]', "契约测试房");
  await page.locator('[data-testid="room-member-' + fixtures.peerId + '"]').click();
  await page.locator('[data-testid="room-create-submit"]').click();
  await page.waitForTimeout(1500);
  check("T4-1 提交后模态关闭", (await page.locator('[data-testid="room-create-title"]').count()) === 0);
  const totalRooms = await page.locator('[data-testid^="room-"]').count();
  check("T4-2 新房间出现在列表（刷新 groups 后；week 组仍折叠，只数可见行）", totalRooms >= 2, `可见 ${totalRooms} 个房间行`);
  const todayRooms = await page.locator('[data-bucket="today"] [data-testid^="room-"]').count();
  check("T4-3 新房间在「今天」组（新建即今天，拍板 D2）", todayRooms >= 2, `today 组有 ${todayRooms} 个房间行`);

  await browser.close();
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    console.error("失败项：", failed.map((item) => item.name).join("；"));
    process.exit(1);
  }
}

await main();
