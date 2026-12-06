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
  check("SRA-3 peer 行 me 一侧 = Agent 头像（data-kind=agent 存在且有盒）", (await meAgent.count()) >= 1
    && (await meAgent.first().boundingBox()) !== null, `count=${await meAgent.count()}`);
  check("SRA-4 peer 行不得出现用户头像（缺陷回归锁：修前 data-kind=user 恒在）",
    (await meUser.count()) === 0, `count=${await meUser.count()}`);
  const avatarBox = await row.locator('[data-kind="agent"]').first().boundingBox();
  check("SRA-5 头像有真实几何（≥16×16，testing 2.15）", avatarBox !== null && avatarBox.width >= 16 && avatarBox.height >= 16,
    avatarBox === null ? "无布局盒" : `${Math.round(avatarBox.width)}x${Math.round(avatarBox.height)}`);

  await browser.close();
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) { console.error("失败项：", failed.map((item) => item.name).join("；")); process.exit(1); }
}

await main();
