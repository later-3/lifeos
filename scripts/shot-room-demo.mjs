#!/usr/bin/env node
// 演示房截图（Task 0002 · P4）：seed 之后打开演示房，截全套场景（一屏以上）进 evidence/。
//
// 用法（前置：dev 实例已起 + seed-room-demo 已跑）：
//   LIFEOS_HOME=~/.lifeos-dev/0002 APP_URL=http://localhost:5181 API_URL=http://127.0.0.1:43143 \
//     OUT=/path/to/evidence node scripts/shot-room-demo.mjs
// 输出：$OUT/room-demo-viewport.png（首屏）+ room-demo-full.png（整页）。
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "..", "frontend", "node_modules", "playwright-core", "index.js"),
  join(HERE, "..", "node_modules", "playwright-core", "index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

const APP_URL = process.env.APP_URL ?? "http://localhost:5181";
const API_URL = process.env.API_URL ?? "http://127.0.0.1:43143";
const HOME = process.env.LIFEOS_HOME ?? "";
const OUT = process.env.OUT ?? join(HOME, "evidence");

// 与 seed 同款防呆：夹具只在 dev home
const real = resolve(join(homedir(), ".lifeos"));
if (HOME === "" || HOME === "/" || HOME === real || HOME.startsWith(real + "/") || !HOME.includes(".lifeos-dev")) {
  throw new Error(`LIFEOS_HOME 只认 ~/.lifeos-dev/<task> 形态，拒绝：${HOME || "(空)"}`);
}
// OUT 允许在 dev home 或真实 Task 目录的 evidence/ 下（过程证据），拒绝其他真实家目录路径
if (OUT.startsWith(real + "/") && !OUT.includes("/tasks/")) throw new Error(`OUT 指向真实家目录且不是 Task evidence/，拒绝：${OUT}`);

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

/** 找最新建的演示房（按标题匹配 room.json，与 seed --clean 同一锚）。 */
async function demoRoomOf() {
  const roomsDir = join(HOME, "projects", "workspace", "rooms");
  if (!existsSync(roomsDir)) throw new Error("rooms/ 不存在——先跑 seed-room-demo.mjs");
  let best;
  for (const entry of await readdir(roomsDir)) {
    const file = join(roomsDir, entry, "room.json");
    if (!existsSync(file)) continue;
    try {
      const room = JSON.parse(await readFile(file, "utf8"));
      if (room.title !== "房间视图演示（0002）") continue;
      if (best === undefined || room.createdAt > best.createdAt) best = room;
    } catch { /* 坏文件跳过 */ }
  }
  if (best === undefined) throw new Error("找不到演示房——先跑 seed-room-demo.mjs");
  return best;
}

async function main() {
  const room = await demoRoomOf();
  const { items } = await (await fetch(`${API_URL}/api/agents`)).json();
  const host = (items ?? []).find((agent) => agent.id === room.root.agentId);
  if (host === undefined) throw new Error(`host agent 不在清单里：${room.root.agentId}`);

  const playwright = await loadPlaywright();
  const browser = await playwright.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // 清掉 localStorage（上次跑的 groups/会话缓存会让截图拍到旧列表与裸 id 行）
  await page.addInitScript(() => { localStorage.clear(); });
  await page.addInitScript(([id]) => { localStorage.setItem("lifeos.lastAgent", id); }, [host.id]);
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  // 等已知元素 + 被测对象出现（testing 2.20/2.26）
  await page.waitForSelector('[data-testid="groups-panel"]', { timeout: 30_000 });
  await page.waitForSelector(`[data-testid="room-${room.id}"]`, { timeout: 30_000 });
  await page.locator(`[data-testid="room-${room.id}"]`).click();
  await page.waitForSelector('[data-testid="room-members-bar"]', { timeout: 30_000 });
  // 返工后：agent 发言 = MessageView 卡片（等第一条房间投影的 assistant 消息）
  await page.waitForSelector('[data-testid="message"][data-role="assistant"]', { timeout: 30_000 });
  await page.waitForSelector('[data-testid="room-system-line"]', { timeout: 30_000 });
  /* 等**新 seed 内容**渲染出来（testing 2.17：不等到就截图会拍到恢复的旧会话缓存——实测踩过） */
  await page.waitForSelector('[data-testid="message"]', { state: "attached", timeout: 30_000 })
    .then(() => page.locator('[data-testid="message-text"]', { hasText: "大家看一下这个房间的演示数据" }).first().waitFor({ timeout: 30_000 }));
  await page.waitForTimeout(600);

  await mkdir(OUT, { recursive: true, mode: 0o700 });
  await page.screenshot({ path: join(OUT, "room-demo-viewport.png") });
  await page.screenshot({ path: join(OUT, "room-demo-full.png"), fullPage: true });
  // 滚动到 reviewer 的发言卡（验收争议点：不同 authorId 的 agent 发言都要可见）单独截一张
  const reviewerCard = page.locator('[data-testid="message"][data-role="assistant"]', { hasText: "看过了。系统行降级为居中小字条" }).first();
  if (await reviewerCard.count() > 0) {
    await reviewerCard.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(OUT, "room-demo-reviewer-card.png") });
  }
  console.log(`截图完成：${join(OUT, "room-demo-viewport.png")} / room-demo-full.png（房间 ${room.id}）`);
  await browser.close();
}

await main();
