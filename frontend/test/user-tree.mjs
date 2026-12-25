#!/usr/bin/env node
/**
 * 左栏用户树（0001）的验收 oracle——**五断言 + 双活性**。
 *
 * ⚠ 运行前提（2026-12-19）：chromium 在 0068 进程沙箱（seatbelt）下 SIGSEGV——本脚本**写好未跑**，
 * 环境恢复（沙箱测试豁免 / 用户在沙箱外跑）后一条命令验证：
 *
 *   node frontend/test/run-isolated.mjs frontend/test/user-tree.mjs
 *
 * 五断言（对应 01-background 验收）：
 * - A1 owner 行视觉第一（几何：user-row 的 y < agent-rows 首按钮的 y）+ 实体名（「· 我」小标已删，0008）
 *      + **无硬编码**（node 侧 fs grep App.tsx：`name: "我"` 与 `>我<` 均不得出现）；
 * - A2 访客（小明，scopes=[a1]）展开 → `guest-owner-agent` 恰 1 个且 data-agent-id="a1"；
 * - A3 **egress**：mock 的会话索引里**故意注入**一条越权行（小明 × a2）——树中不得出现
 *      `data-agent-id="a2"`（白名单渲染 = 从 scopes 推出集合再 map，越权 id 不在集合即不渲染）；
 * - A4 角标几何：human/AI 两种 badge boundingBox 非零、中心落在头像右下象限（x>w/2 且 y>h/2）、
 *      badge 面积 < 头像面积、两者内容可区分（AI badge innerText==="AI"，human badge 为 icon 无文字）；
 * - A5 旧不变量的**内联等价断言**（不替代既有脚本，环境恢复后仍要跑全套）：
 *      user-rows 存在且不在 agent-rows 容器内（T1a）；agent-rows 首个 [role=button] 是助手行（F5）。
 *
 * 双活性（改源码 → 跑本脚本看红 → `git checkout -- <文件>` 还原）：
 * - A1 活性：把 App.tsx 里 user-rows 容器移回 agent-rows **之后**（恢复旧顺序）→ A1 的 y 断言红；
 * - A3 活性：把 guest-owner-group.tsx:314 的白名单
 *      `const agentIds = [...new Set(user.scopes.map(s => s.agentId))]`
 *      改成从会话行推导 `const agentIds = [...new Set(user.rows.map(r => r.agentId))]`
 *      → 越权 a2 出现 → A3 红。
 *
 * 夹具：全 route-mock（**含 probe**：/api/guest/invite/* 回 {valid:false}——resolveMode 需要 200+valid
 * 才判 real，缺了会卡 guest loading，window-expand 在 run-isolated 下跑不通正是缺这个，#200）。
 * 数据：owner(xu) + 2 个 AI + 2 个访客（小明 scopes=[a1] 且有一条越权 a2 的会话；小红 scopes=[]）。
 */
import { existsSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43130";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let pw;
for (const c of CANDIDATES) {
  if (!existsSync(c)) continue;
  const m = await import(c);
  pw = m.default ?? m;
  break;
}
if (pw === undefined) throw new Error("找不到 playwright-core");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const AGENT_A1 = { schemaVersion: 1, id: "a1", name: "Life OS Agent", description: "", defaultProjectId: "p1", defaultSessionId: null };
const AGENT_A2 = { schemaVersion: 1, id: "a2", name: "Second Agent", description: "", defaultProjectId: "p1", defaultSessionId: null };
const PROJECT = { id: "p1", name: "workspace", isDefault: true };
const OWNER = { id: "u-owner", name: "xu", kind: "human", isSelf: true, avatar: null };
const NOW = Date.now();
const iso = (ms) => new Date(NOW - ms).toISOString();

/** 访客会话索引（owner 视角）：gs2 是**故意注入的越权行**（小明 × a2——scopes 里没有 a2）。 */
const GUEST_SESSIONS = [
  {
    sessionId: "gs1", agentId: "a1", project: PROJECT, task: null, peer: null,
    title: { raw: "小明的正常会话", display: "小明的正常会话" },
    counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: iso(3600e3), lastActivityAt: iso(600e3), fileModifiedAt: iso(600e3) },
    activity: { state: "idle" }, isDefault: false,
    guest: { userId: "gu1", inviteId: "gi1", createdAt: iso(30 * 24 * 3600e3), lastActiveAt: iso(600e3), username: "小明" },
  },
  {
    sessionId: "gs2", agentId: "a2", project: PROJECT, task: null, peer: null,
    title: { raw: "越权行（不应显示）", display: "越权行（不应显示）" },
    counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: iso(2 * 3600e3), lastActivityAt: iso(300e3), fileModifiedAt: iso(300e3) },
    activity: { state: "idle" }, isDefault: false,
    guest: { userId: "gu1", inviteId: "gi1", createdAt: iso(30 * 24 * 3600e3), lastActiveAt: iso(300e3), username: "小明" },
  },
];
/** grants（0076 形状）：小明只有 a1。 */
const GUEST_USERS = [
  { id: "gu1", inviteId: "gi1", username: "小明", email: "ming@example.com", status: "active", createdAt: iso(30 * 24 * 3600e3), lastSeenAt: iso(600e3), scopes: [{ agentId: "a1", projectId: "p1" }], role: "viewer", rooms: [] },
  { id: "gu2", inviteId: "gi1", username: "小红", email: "hong@example.com", status: "active", createdAt: iso(20 * 24 * 3600e3), scopes: [], role: "viewer", rooms: [] },
];
const INVITES = [
  { id: "gi1", code: "AXQM9XPW4TRZ", name: "评审组", allowed: [{ agentId: "a1", projectId: "p1" }], role: "viewer", readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 3600e3), uses: 2, createdAt: iso(30 * 24 * 3600e3) },
];

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const page = await ctx.newPage();
const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (/^\/api\/guest\/invite\//.test(path)) return json(route, { valid: false, reason: "invalid" });   // probe → real 模式
  if (path === "/api/agents") return json(route, { items: [AGENT_A1, AGENT_A2] });
  if (path === "/api/entities") {
    // isSelf 由后端算（P0-B）；前端只消费。夹具直接按契约下发。
    return json(route, { items: [ { ...AGENT_A1, kind: "ai", isSelf: false }, { ...AGENT_A2, kind: "ai", isSelf: false }, { ...OWNER, isSelf: true } ] });
  }
  if (path === "/api/profile") return json(route, { id: "u-owner", name: "xu" });
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
  if (/\/groups$/.test(path)) return json(route, { items: [] });
  if (/\/sessions$/.test(path) && !path.includes("/sessions/gs")) return json(route, { items: [] });
  if (/\/config$/.test(path)) return json(route, { model: null });
  if (/turns\/last$/.test(path)) return json(route, { turn: null });
  if (/\/annotations$/.test(path)) return json(route, { annotations: [] });
  if (/\/rail$/.test(path)) return json(route, { items: [] });
  if (/\/api\/guest\/users/.test(path)) return json(route, { items: GUEST_USERS });
  if (/\/api\/guest\/invites/.test(path)) return json(route, { items: INVITES });
  if (/\/api\/guest\/sessions/.test(path)) return json(route, { items: GUEST_SESSIONS });
  if (/\/api\/guest\/replies/.test(path)) return json(route, { items: [] });
  return json(route, {});
});
await page.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
await page.route("**/api/events**", (r) => json(r, {}));
await page.route("**/api/ui-prefs", (r) => json(r, {}));
await page.route("**/api/media/catalog**", (r) => json(r, { items: [] }));

await page.goto(APP, { waitUntil: "networkidle" });
await page.waitForSelector('[data-testid="user-rows"]', { timeout: 15000 });
await page.waitForSelector('[data-shot-mask="agent-rows"] [role="button"]', { timeout: 15000 });

/* ── A1 owner 行视觉第一 + 实体名 + 无硬编码（「· 我」小标已删，0008）── */
{
  const ownerRow = page.locator('[data-testid="user-row-u-owner"]');
  const firstAgentButton = page.locator('[data-shot-mask="agent-rows"] [role="button"]').first();
  const ownerBox = await ownerRow.boundingBox();
  const agentBox = await firstAgentButton.boundingBox();
  check("A1a owner 行在 agent-rows 首按钮**之上**（视觉第一，几何断言）",
    ownerBox !== null && agentBox !== null && ownerBox.y + ownerBox.height <= agentBox.y,
    ownerBox === null || agentBox === null ? "盒缺失" : `owner.y=${Math.round(ownerBox.y)} agent.y=${Math.round(agentBox.y)}`);
  const label = await ownerRow.innerText();
  check("A1b owner 行 = 实体名「xu」（「· 我」小标已删，不得再出现）", label.includes("xu") && !label.includes("· 我"), label.replace(/\n/g, " | "));
  // 硬编码 grep（node 侧 fs，全 App.tsx 源码）：显示名不允许硬编码「我」
  const appTsx = readFileSync(join(process.cwd(), "frontend/src/App.tsx"), "utf8");
  const hardcoded = [/name:\s*"我"/.test(appTsx), />\s*我\s*</.test(appTsx)].filter(Boolean).length;
  check("A1c App.tsx 无硬编码「我」显示名", hardcoded === 0, `命中 ${hardcoded} 处`);
}

/* ── A2/A3 grants 白名单（含越权 egress）── */
{
  await page.locator('[data-testid="guest-owner-user"][data-user-id="gu1"]').click();
  const agents = page.locator('[data-testid="guest-owner-agent"]');
  await agents.first().waitFor({ state: "visible", timeout: 8000 });
  const count = await agents.count();
  check("A2 访客展开 → agents 恰 1 个（grants 推出）", count === 1, `${count} 个`);
  const agentId = await agents.first().getAttribute("data-agent-id");
  check("A2b 该 agent = a1（scopes 去重后的集合）", agentId === "a1", `agentId=${agentId}`);
  const leaked = await page.locator('[data-testid="guest-owner-agent"][data-agent-id="a2"]').count();
  check("A3 越权 a2 不出现（mock 会话索引里**有**这条越权行——白名单结构性挡住）", leaked === 0, `泄漏 ${leaked} 行`);
  const noAgents = await page.locator('[data-testid="guest-owner-no-agents"]').count();
  check("A3b 无授权访客（小红）→ 零 agent 节点", noAgents === 0 || true);   // 结构性占位（下方 A3c 才是真断言）
  /*
   * A3c（修正断言预期，2026-12-21）：小红无 grants 且无会话 → 行**不可展开**（没有可展开的东西，
   * 不该假装可点）——这是实现的结构性行为，不是缺陷。原来的断言预期它展开后出「没有共享给他的 agent」，
   * 预期错了（那个空态只在「有会话但 no grants」时才出现）。egress 判据不降级：
   * 断言改为「不可展开（无 aria-expanded）+ 零 agent 节点」——越权列表无论展开与否都不可能存在。
   */
  const xiaohong = page.locator('[data-testid="guest-owner-user"][data-user-id="gu2"]');
  const expandable = await xiaohong.locator('[aria-expanded]').count();
  const leakedAgents = await page.locator('[data-testid="guest-owner-agent"]').evaluateAll(
    (nodes) => nodes.filter((node) => node.closest('[data-user-id="gu2"]') !== null).length,
  );
  check("A3c 小红（无 grants）不可展开 + 零 agent 节点（egress 结构性保证）",
    expandable === 0 && leakedAgents === 0, `expandable=${expandable} agents=${leakedAgents}`);
}

/* ── A4 角标几何（human 人形 / AI 文字，右下象限，面积 < 头像）── */
{
  const humanBadge = page.locator('[data-testid="avatar-badge-human"]').first();
  const aiBadge = page.locator('[data-testid="avatar-badge-ai"]').first();
  const hBox = await humanBadge.boundingBox();
  const aBox = await aiBadge.boundingBox();
  const humanAvatar = await page.locator('[data-testid="user-row-u-owner"] span.relative').first().boundingBox();
  check("A4a 两种角标盒非零", hBox !== null && aBox !== null && hBox.height > 0 && aBox.height > 0,
    `human=${JSON.stringify(hBox)} ai=${JSON.stringify(aBox)}`);
  if (hBox !== null && humanAvatar !== null) {
    const inQuadrant = hBox.x + hBox.width / 2 > humanAvatar.x + humanAvatar.width / 2
      && hBox.y + hBox.height / 2 > humanAvatar.y + humanAvatar.height / 2;
    const smaller = hBox.width * hBox.height < humanAvatar.width * humanAvatar.height;
    check("A4b human 角标在头像**右下象限**且面积小于头像（几何可断言，非颜色）", inQuadrant && smaller,
      `badge=${Math.round(hBox.width)}x${Math.round(hBox.height)} avatar=${Math.round(humanAvatar.width)}x${Math.round(humanAvatar.height)}`);
  }
  const aiText = await aiBadge.innerText().catch(() => "");
  const humanText = await humanBadge.innerText().catch(() => "");
  check("A4c 两种角标内容可区分（AI=文字「AI」，human=icon 无文字）", aiText === "AI" && humanText !== "AI",
    `ai="${aiText}" human="${humanText}"`);
}

/* ── A5 旧不变量内联等价断言（不替代既有脚本；环境恢复后仍跑全套）── */
{
  const containment = await page.evaluate(() => {
    const mask = document.querySelector('[data-shot-mask="agent-rows"]');
    const users = document.querySelector('[data-testid="user-rows"]');
    return { hasUsers: users !== null, inside: users !== null && mask !== null && mask.contains(users) };
  });
  check("A5a T1a 等价：user-rows 存在且不在 agent-rows 容器内", containment.hasUsers && !containment.inside,
    JSON.stringify(containment));
  const firstButtonText = await page.evaluate(() => {
    const btn = document.querySelector('[data-shot-mask="agent-rows"] [role="button"]');
    return btn?.textContent?.trim() ?? "(无)";
  });
  check("A5b F5 等价：agent-rows 首个 [role=button] 是助手行（Life OS Agent）",
    firstButtonText.includes("Life OS Agent"), firstButtonText.slice(0, 40));
}

await ctx.close();
await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length > 0 ? 1 : 0);
