#!/usr/bin/env node
/**
 * 会话行参与者头像契约（Task 0002 · 补充缺陷，2026-12-06 用户实测）。
 *
 * 缺陷：Agent↔Agent 会话行（coder 派活给 fd 产生）的叠头像混入**用户**头像——
 * ParticipantToken 的 me 恒传用户 profile，它假设"所有会话 = 用户↔对端"。
 * 修后：peer 会话（item.peer !== null）的 me 一侧 = 当前侧栏 Agent（data-kind="agent"），
 * 用户头像（data-kind="user"）不得出现在 peer 行；用户会话维持现状。
 *
 * 夹具：scripts/seed-peer-demo.mjs 造的 peer 会话（fd 名下、对端 Life Agent、标题「与 Life Agent 的对话」）。
 * 先跑：LIFEOS_HOME=~/.lifeos-dev/0002 node scripts/seed-peer-demo.mjs
 * 跑法：APP_URL=http://localhost:5181 node frontend/test/session-row-avatar.mjs
 * 活性：把 App.tsx 的 rowMeParticipantOf 调用改回恒传用户 profile → SRA-2 必红。
 */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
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
const HOME = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos-dev", "0002");

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

/** 找 fd 名下标题为「与 … 的对话」的 peer 会话（seed-peer-demo 的产物）。 */
async function peerSessionOf() {
  const sessionsDir = join(HOME, "agents", "frontend-developer", "projects", "workspace", "sessions");
  for (const name of await readdir(sessionsDir).catch(() => [])) {
    if (!name.endsWith(".jsonl")) continue;
    const text = await (await import("node:fs/promises")).readFile(join(sessionsDir, name), "utf8");
    if (text.includes('"customType":"lifeos_peer"') && text.includes("的对话")) {
      return name.match(/_([0-9a-f-]+)\.jsonl$/)?.[1];
    }
  }
  throw new Error("找不到 peer 演示会话——先跑 scripts/seed-peer-demo.mjs");
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}

async function main() {
  const sessionId = await peerSessionOf();
  const playwright = await loadPlaywright();
  const browser = await playwright.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(([id]) => { localStorage.setItem("lifeos.lastAgent", id); }, ["frontend-developer"]);
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="groups-panel"]', { timeout: 30_000 });

  const row = page.locator(`[data-testid="${sessionId}"]`);
  await row.waitFor({ timeout: 30_000 });
  check("SRA-1 peer 会话行出现在 fd 名下列表", (await row.count()) === 1);
  const title = await row.textContent();
  check("SRA-2 标题方向 = 发起方（与 Life Agent 的对话）", title?.includes("与 Life Agent 的对话") === true, (title ?? "").slice(0, 60));

  const meAgent = row.locator('[data-kind="agent"]');
  const meUser = row.locator('[data-kind="user"]');
  /*
   * data-kind 的包裹层现在是 `display: contents`（只做语义锚点，**不产生盒**）——
   * 所以"有盒"必须量它里面真正绘制的那个元素（有图是 img，无图是字母 span）。
   * 这一步不能省：以前量包裹层，是因为包裹层自己就是字母圆（旧实现）。
   */
  const mePaint = meAgent.first().locator("img, span").first();
  check("SRA-3 peer 行 me 一侧 = Agent 头像（data-kind=agent 存在且有实际绘制的元素）", (await meAgent.count()) >= 1
    && (await mePaint.count()) === 1 && (await mePaint.boundingBox()) !== null,
  `count=${await meAgent.count()}`);
  check("SRA-4 peer 行不得出现用户头像（缺陷回归锁：修前 data-kind=user 恒在）",
    (await meUser.count()) === 0, `count=${await meUser.count()}`);
  const avatarBox = await mePaint.boundingBox();
  check("SRA-5 头像有真实几何（≥16×16，testing 2.15）", avatarBox !== null && avatarBox.width >= 16 && avatarBox.height >= 16,
    avatarBox === null ? "无布局盒" : `${Math.round(avatarBox.width)}x${Math.round(avatarBox.height)}`);

  /*
   * SRA-6（Task 0009）：头像**只有唯一的来源**。
   *
   * 用户 2026-12-10 实测：同一条会话行的叠头像 = 紫底白字「A」+ 土拨鼠图像，
   * 而聊天区同一个 Agent 是图像——两边对不上。根因是 me 一侧自己画字母块（`MeAvatar`），
   * 旁路了 `AgentAvatar` 的"图片优先"实现。
   * 所以断言不能只到 `data-kind`（字母块也满足），必须到"**真的取了实体头像**"：
   * me 一侧存在 `<img>`、`src` 指向该 Agent 的头像接口、且 naturalWidth > 0（图真的解码出来了，testing 2.15）。
   * 活性：把 `MeAvatar` 的 agent 分支改回字母块 → SRA-6 必红（夹具由 seed-peer-demo 给 fd 写头像）。
   */
  const meImg = meAgent.locator("img").first();
  const imgCount = await meAgent.locator("img").count();
  const imgSrc = imgCount === 0 ? null : await meImg.getAttribute("src");
  const natural = imgCount === 0
    ? { w: 0, h: 0 }
    : await meImg.evaluate((node) => ({ w: node.naturalWidth, h: node.naturalHeight }));
  check("SRA-6 me 一侧是实体头像的 <img>（唯一来源 /api/agents/<id>/avatar，naturalWidth>0）",
    imgCount >= 1 && typeof imgSrc === "string" && imgSrc.startsWith("/api/agents/frontend-developer/avatar") && natural.w > 0,
    `count=${imgCount} src=${imgSrc ?? "null"} natural=${natural.w}x${natural.h}`);

  await browser.close();
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) { console.error("失败项：", failed.map((item) => item.name).join("；")); process.exit(1); }
}

await main();
