// 探针：reviewer 发言卡的 DOM 实况（一次性）。
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = dirname(fileURLToPath(import.meta.url));
const PW = process.env.HOME + "/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
const HOME = homedir() + "/.lifeos-dev/0002";
const roomsDir = join(HOME, "projects/workspace/rooms");
let best;
for (const e of readdirSync(roomsDir)) {
  try {
    const r = JSON.parse(readFileSync(join(roomsDir, e, "room.json"), "utf8"));
    if (r.title === "房间视图演示（0002）" && (best === undefined || r.createdAt > best.createdAt)) best = r;
  } catch {}
}
const api = await (await fetch(`http://127.0.0.1:43143/api/agents/${best.root.agentId}/projects/workspace/rooms/${best.id}/messages`)).json();
const agentRows = (api.items ?? []).filter((m) => m.authorKind === "agent");
console.log("API agent 行:", agentRows.map((m) => `${m.authorId}:${m.body.slice(0, 12)}`));
const playwright = (await import(PW)).default ?? (await import(PW));
const browser = await playwright.chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.addInitScript(() => { localStorage.clear(); });
await page.addInitScript(([id]) => { localStorage.setItem("lifeos.lastAgent", id); }, [best.root.agentId]);
await page.goto(`http://localhost:5181/?agent=${best.root.agentId}&project=workspace&session=${best.root.sessionId}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="room-members-bar"]', { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(3000);
const diag = await page.evaluate(() => {
  const cards = Array.from(document.querySelectorAll('[data-testid="message"][data-role="assistant"]'));
  return {
    cards: cards.map((c) => ({
      author: c.querySelector('[data-testid="message-header"]')?.textContent?.slice(0, 24),
      body: (c.querySelector(".md-body")?.textContent ?? c.textContent ?? "").slice(0, 30),
      box: (() => { const b = c.getBoundingClientRect(); return `${Math.round(b.width)}x${Math.round(b.height)}`; })(),
      visible: c.offsetParent !== null,
    })),
    textScan: {
      reviewer: document.body.textContent?.includes("看过了。系统行降级为居中小字条") ?? false,
      coder1: document.body.textContent?.includes("收到。root 落盘那个缺陷") ?? false,
      coder2: document.body.textContent?.includes("统一了：派发/汇合") ?? false,
    },
  };
});
console.log(JSON.stringify(diag, null, 1));
await browser.close();
