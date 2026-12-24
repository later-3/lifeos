#!/usr/bin/env node
/**
 * 会话行参与者头像契约（Task 0082；取代 Task 0002 的旧形态）。
 *
 * ─── 旧假设是什么、为什么被推翻 ────────────────────────────────────────────────
 *
 * 旧的 SRA-1…SRA-6 锁的是「行头 me 一侧 = 当前侧栏 Agent（按位置推断）」。
 * 夹具 `scripts/seed-peer-demo.mjs` 造的是「侧栏 = 会话属主 = 一方」的形态——
 * 它恰好**绕过**了缺陷：Task 0005 引入跨 Agent 子树后，列表里混着不属于当前 Agent 的会话，
 * 位置推断把 127 条跨 Agent 子行拼成「侧栏 architect + peer architect」同一个人的两个头像
 * （2026-12-20 用户报「root 下面的 sub session 全是你的头像」）。测试与实现共享同一个
 * 错误前提，所以恒绿。
 *
 * 现在的规则：行头参与者 = 后端 `SessionRow.participants`（属主 + 每轮 lifeos_turn_origin
 * 事实，老数据回落 lifeos_peer），前端只渲染（`ParticipantToken {participants}`）。
 * 本夹具补上旧夹具缺的形态：**属主 ≠ 侧栏**（coder 名下、architect 发起、以 architect 打开列表）。
 *
 * 跑法（二选一）：
 *   1. 门禁式：node frontend/test/run-isolated.mjs --seed frontend/test/session-row-avatar.mjs
 *      （wrapper 起隔离实例，LIFEOS_HOME/APP_URL 自动注入，跑完清理）
 *   2. 手动：LIFEOS_HOME=~/.lifeos-dev/0082 APP_URL=http://127.0.0.1:<vite> node frontend/test/session-row-avatar.mjs
 *
 * 活性（把实现改回去必须红）：
 *   · 把 App.tsx 行头改回「me = rowMeParticipantOf(侧栏 Agent)」→ SRA-2/SRA-4 红
 *     （旧形态下子行两个 data-participant-id 相等）；
 *   · 把 groups-panel 的 ParticipantAvatar 改回手画字母块 → SRA-6 红（夹具给 coder 写了真实头像图）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";

const APP_URL = process.env.APP_URL ?? "";
const HOME = process.env.LIFEOS_HOME ?? "";
if (APP_URL === "" || HOME === "") {
  console.error("用法：node frontend/test/run-isolated.mjs --seed frontend/test/session-row-avatar.mjs");
  console.error("（或手动：LIFEOS_HOME=~/.lifeos-dev/0082 APP_URL=http://… node frontend/test/session-row-avatar.mjs）");
  process.exit(2);
}
// D2 归家后 isolated-instance 的临时家落 `<外层家>/tmp/ui-test/<YYYYMMDD>/`（Task 0002 · homeTmpDir("ui-test")
// 同一约定）：外层家可能是默认 ~/.lifeos，也可能是自定义隔离家（如 ~/lifeos-home-x）；而 run-isolated
// 传进本脚本的 LIFEOS_HOME 是**内层实例家**（run-isolated.mjs 的 env 注入），拿不到外层家——
// 所以按 purpose 形状 `/tmp/ui-test/` 识别，不按具体家的 tmp 前缀
// （C4 · R2：硬编码 homedir()/.lifeos/tmp 前缀会误拒自定义外层家的合法隔离家）。
// 仍拒绝真实 `~/.lifeos` 本体：它不含 /tmp/ui-test/ 段，三个分支都不命中。
const UI_TEST_PURPOSE_MARK = `${sep}tmp${sep}ui-test${sep}`;
if (!(HOME.includes(".lifeos-dev") || HOME.startsWith(tmpdir()) || HOME.includes(UI_TEST_PURPOSE_MARK))) {
  throw new Error(`LIFEOS_HOME 只认隔离/开发夹具目录，拒绝：${HOME}`);
}

/** Playwright 与旧契约同一来源（缓存运行时）。 */
async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

// ─── 夹具（幂等，固定 id 可重跑）─────────────────────────────────────────────

const OWNER = "architect";   // 侧栏 Agent（打开列表的人）
const EXECUTOR = "coder";    // 子会话属主（≠ 侧栏 —— 旧夹具缺的形态）
const PROJECT = "workspace";
const PARENT_ID = "s-parent-0082";
const CHILD_ID = "s-child-0082";
const USER_SESSION_ID = "s-user-0082";
const TS = "2026-12-20T00:00:00.000Z";
/** 1×1 PNG（只求「有图 + 能取到 src」，形状大小由 CSS 决定；seed-peer-demo 同款）。 */
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const writeJson = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(data)); };
const sessionLine = (object) => `${JSON.stringify(object)}\n`;

function writeAgentDef(id, extra = {}) {
  writeJson(join(HOME, "agents", id, ["agent", "json"].join(".")), { schemaVersion: 1, id, name: extra.name ?? id, ...extra });
}

function writeSession(agentId, sessionId, name, entries) {
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: TS, cwd: "/tmp" },
    { type: "session_info", id: "si", timestamp: TS, name },
    ...entries,
  ];
  const dir = join(HOME, "agents", agentId, "projects", PROJECT, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-12-20T00-00-00-000Z_${sessionId}.jsonl`), lines.map(sessionLine).join(""), "utf8");
}

const userMessage = (text) => ({ type: "message", timestamp: TS, message: { role: "user", content: [{ type: "text", text }] } });
const originAgent = (agentId, initiatorSessionId) => ({
  type: "custom", timestamp: TS, customType: "lifeos_turn_origin",
  data: { kind: "agent", agentId, via: "lifeos_send", initiatorSessionId, callId: "tc-0082" },
});
const originUser = () => ({ type: "custom", timestamp: TS, customType: "lifeos_turn_origin", data: { kind: "user" } });
const childLink = () => ({
  type: "custom", timestamp: TS, customType: "lifeos_child_link",
  data: { sessionId: CHILD_ID, agentId: EXECUTOR, projectId: PROJECT, origin: "tool", toolCallId: "tc-0082" },
});

function seedFixture() {
  // 实体：两个 AI 助手；coder 带真实头像图（SRA-6 的「实体头像 img」断言需要它有图）
  writeAgentDef(OWNER, { name: "Architect" });
  writeAgentDef(EXECUTOR, { name: "Coder", avatar: { kind: "image", file: "avatar.png", revision: 1 } });
  const avatarDir = join(HOME, "agents", EXECUTOR, "avatar");
  mkdirSync(avatarDir, { recursive: true });
  writeFileSync(join(avatarDir, "avatar.png"), Buffer.from(PNG_1PX, "base64"), { mode: 0o600 });

  // 全局项目（隔离 home 的 --seed 形态已带；手动形态兜底）
  const projectManifest = join(HOME, "projects", PROJECT, ["project", "json"].join("."));
  if (!existsSync(projectManifest)) {
    writeJson(projectManifest, { schemaVersion: 1, id: PROJECT, name: PROJECT });
  }

  // 父会话（architect 名下）：登记指向 coder 子会话的边（边 = 授权，护栏一）
  writeSession(OWNER, PARENT_ID, "父会话（派活方）", [userMessage("派个活"), childLink()]);
  // 跨 Agent 子会话（coder 名下）：第 1 轮由 architect 发起（origin 事实）
  writeSession(EXECUTOR, CHILD_ID, "子会话（执行方）", [originAgent(OWNER, PARENT_ID), userMessage("收到，开始干活")]);
  // 用户会话（architect 名下）：用户本人发起 → participants = [用户, architect]
  writeSession(OWNER, USER_SESSION_ID, "和 Architect 的日常对话", [originUser(), userMessage("你好")]);
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}

async function main() {
  seedFixture();
  const playwright = await loadPlaywright();
  // 与 ui-contract 同款 launch：显式 executablePath（完整 chromium）。
  // headless_shell 在本机 SEGV（2026-12-20 实测两次 SEGV_ACCERR），门禁脚本都不用它。
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: playwright.chromium.executablePath(),
    args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  // 以 architect 打开列表（侧栏 = architect）——「属主 ≠ 侧栏」形态的关键一步
  await page.addInitScript(([id]) => { localStorage.setItem("lifeos.lastAgent", id); }, [OWNER]);
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="groups-panel"]', { timeout: 30_000 });

  // SRA-1 跨 Agent 子行出现在 architect 列表（跨 Agent 子树 + 边）
  const childRow = page.locator(`[data-testid="${CHILD_ID}"]`);
  await childRow.waitFor({ timeout: 30_000 });
  check("SRA-1 跨 Agent 子行出现在 architect 列表（属主 ≠ 侧栏的形态）", (await childRow.count()) === 1);

  // SRA-2 行头两个 participant-id 不相等（旧形态是都等于侧栏 architect → 这里抓的就是它）
  const ids = await childRow.locator("[data-participant-id]").evaluateAll(
    (nodes) => nodes.map((node) => ({ id: node.getAttribute("data-participant-id"), kind: node.getAttribute("data-kind") })),
  );
  check("SRA-2 子行叠头像两侧 id 不等，且 = 发起方 + 属主（architect + coder）",
    ids.length === 2 && ids[0].id !== ids[1].id
    && [ids[0].id, ids[1].id].every((id) => id === OWNER || id === EXECUTOR),
    JSON.stringify(ids));

  // SRA-3 两侧都是 agent 形态、有真实几何（testing 2.15：0×0 的假断言恒绿，必须量）
  const boxes = await childRow.locator("[data-participant-id]").evaluateAll((nodes) => nodes.map((node) => {
    const painted = node.querySelector("img, span");
    const box = painted?.getBoundingClientRect();
    return box === undefined || box === null ? null : { w: Math.round(box.width), h: Math.round(box.height) };
  }));
  check("SRA-3 子行两个头像都有真实几何（≥16×16）",
    boxes.length === 2 && boxes.every((box) => box !== null && box.w >= 16 && box.h >= 16), JSON.stringify(boxes));

  // SRA-4 属主侧是实体头像的 <img>（唯一来源 /api/agents/<id>/avatar，Task 0009 纪律延续）
  const executorImg = childRow.locator(`[data-participant-id="${EXECUTOR}"] img`).first();
  const imgCount = await childRow.locator(`[data-participant-id="${EXECUTOR}"] img`).count();
  const imgSrc = imgCount === 0 ? null : await executorImg.getAttribute("src");
  const natural = imgCount === 0 ? { w: 0 } : await executorImg.evaluate((node) => ({ w: node.naturalWidth }));
  check("SRA-4 coder 一侧是实体头像 img（src 指向 /api/agents/coder/avatar 且已解码）",
    imgCount >= 1 && typeof imgSrc === "string" && imgSrc.startsWith(`/api/agents/${EXECUTOR}/avatar`) && natural.w > 0,
    `src=${imgSrc ?? "null"} natural=${natural.w}`);

  // SRA-5 用户会话行：用户 + 属主两个头像、id 不等、用户侧 data-kind=user（T17 旧规则已被取代）
  const userRow = page.locator(`[data-testid="${USER_SESSION_ID}"]`);
  await userRow.waitFor({ timeout: 30_000 });
  const userIds = await userRow.locator("[data-participant-id]").evaluateAll(
    (nodes) => nodes.map((node) => ({ id: node.getAttribute("data-participant-id"), kind: node.getAttribute("data-kind") })),
  );
  check("SRA-5 用户会话行 = [user, architect] 两个不同参与者",
    userIds.length === 2 && userIds[0].kind === "user" && userIds[1].kind === "agent" && userIds[0].id !== userIds[1].id,
    JSON.stringify(userIds));

  // SRA-6 降级安全：子行 title 列出全部参与者名（悬停可见，不静默丢信息）
  const childTitle = await childRow.locator("[data-participant-count]").first().getAttribute("title");
  check("SRA-6 叠头像 title 列全名（architect、Coder 都在）",
    typeof childTitle === "string" && childTitle.includes("Architect") && childTitle.includes("Coder"),
    childTitle ?? "无 title");

  await browser.close();
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) { console.error("失败项：", failed.map((item) => item.name).join("；")); process.exit(1); }
}

await main();
