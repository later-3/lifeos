// 0065 · F2：每轮工具集按身份（唯一写入口 = tool-loadout 的 before_agent_start 钩子）。
//
// 12 条矩阵（每条**同时**断言 active set 与 guard 行为；一致性：在 active ⇔ guard 不拦）：
//   1 owner 在访客会话 · 2 guest-viewer · 3 guest-runner · 4 guest-editor · 5 owner 在房间会话 ·
//   6 guest-runner 在房间会话（封顶 viewer）· 7 agent↔agent · 8 batch 含 guest · 9 重启重放 ·
//   10 origin 缺失/损坏 · 11 人的会话 · 12 AI 会话回归。
//
// 三条活性（testing 2.4，均实测后还原）：
//   a) 钩子角色恒 unrestricted → #2/#6 红；
//   b) fail-closed 改成"缺失即 unrestricted" → #10 红；
//   c) 会话创建改回 toolNamesForRole → #1（集成：registry 里没有 bash）红。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { TURN_ORIGIN_ENTRY } from "../src/turn-origin.ts";
import { TOOL_SETS } from "../src/authorize/tool.ts";
import { decideToolCall } from "../src/tool-guard.ts";
import { createLifeOsToolLoadoutExtension, turnToolSet } from "../src/tool-loadout.ts";
import { getSession } from "../src/agent-host.ts";

const AGENT = "lifeosagent";
const HOME = "/tmp/lifeos-loadout-home";

/** 代表集：一个"策略集够宽"的 Agent（真正交集由 effectiveToolsOf 决定，矩阵只验算法）。 */
const AGENT_TOOLS = ["read", "grep", "find", "ls", "bash", "write", "edit", "lifeos_send", "lifeos_task_list"];
const REGISTERED = new Set(AGENT_TOOLS);

const roles = { "inv-viewer": "viewer", "inv-runner": "runner", "inv-editor": "editor" };
const roleOf = (inviteId) => roles[inviteId] ?? "viewer";

const originEntry = (data) => ({ type: "custom", customType: TURN_ORIGIN_ENTRY, data });
const roomEntry = { type: "custom", customType: "lifeos_room", data: { roomId: "r1" } };
const ownerBranch = [originEntry({ kind: "user" })];
// 0073 · B2：访客角色按 user grants（userRoleOf）——**每个角色一个用户**（同用户多角色会取最弱，
// 矩阵格子就无法逐一表达）；before 里给三个用户各落一条 agent grant。
const USER_BY_INVITE = { "inv-viewer": "gu-viewer", "inv-runner": "gu-runner", "inv-editor": "gu-editor" };
const guestBranch = (inviteId) => [originEntry({ kind: "guest", userId: USER_BY_INVITE[inviteId] ?? "gu-viewer", inviteId })];
const agentBranch = [originEntry({ kind: "agent", agentId: "architect" })];
const batchGuestBranch = [originEntry({
  kind: "batch",
  origins: [{ kind: "agent", agentId: "architect" }, { kind: "guest", userId: "gu-1", inviteId: "inv-viewer" }],
})];

/** 一条矩阵格：算 active set，并用 guard 对同样分支断言"在 active ⇔ 不被拦"。 */
function cell(branch, toolName, extra = {}) {
  const { role, active } = turnToolSet({
    origin: extra.origin ?? lastOrigin(branch),
    roomContext: branch.some((entry) => entry.customType === "lifeos_room"),
    agentTools: AGENT_TOOLS, registered: REGISTERED, roleOf,
  });
  // 路径判据（0063）与工具集判据是两条独立维度：矩阵要测的是**工具集**，所以给一个
  // 不受路径规则影响的位置（家目录之外的普通目录）——否则 guest read 家目录根会先被路径策略拒，
  // 掩盖了"这个工具在不在 active set 里"这件事。
  const params = toolName === "read"
    ? { path: "/tmp/external/src/a.ts" }
    : toolName === "bash" ? { command: "ls" } : {};
  const verdict = decideToolCall({
    home: HOME, cwd: "/tmp/external", branch, toolName, params, roleOf,
  });
  const guardAllows = verdict === undefined;
  assert.equal(active.includes(toolName), guardAllows,
    `active 与 guard 必须一致：${toolName} active=${active.includes(toolName)} guard=${guardAllows ? "allow" : verdict.reason}`);
  return { role, active, guardAllows };
}

/** 取分支里最后一条 origin（与 currentOriginOf 同义；矩阵里 branch 都是我们构造的）。 */
function lastOrigin(branch) {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === "custom" && entry.customType === TURN_ORIGIN_ENTRY) return entry.data;
  }
  return undefined;
}

const setOf = (names) => [...names].sort();

// ── 12 条矩阵 ──────────────────────────────────────────────────────────

test("#1 owner 在访客会话里发言 → 全套（active 含 bash/write，guard 放行）", () => {
  const { role, active } = cell(ownerBranch, "bash");
  assert.equal(role, "unrestricted");
  assert.deepEqual(setOf(active), setOf(AGENT_TOOLS), "owner = Agent 策略全集");
  cell(ownerBranch, "write");
  cell(ownerBranch, "lifeos_send");
});

test("#2 guest-viewer → 只有 viewer 四件；bash 不在 active 且 guard 拒", () => {
  const branch = guestBranch("inv-viewer");
  const { role, active } = cell(branch, "bash");
  assert.equal(role, "viewer");
  assert.deepEqual(setOf(active), setOf(TOOL_SETS.viewer));
  assert.equal(active.includes("lifeos_send"), false, "guest 拿不到 lifeos_*（TOOL_SETS 里没有）");
  cell(branch, "read");
  cell(branch, "lifeos_send");
});

test("#3 guest-runner → viewer + bash（无 write/edit）", () => {
  const branch = guestBranch("inv-runner");
  const { active } = cell(branch, "bash");
  assert.deepEqual(setOf(active), setOf([...TOOL_SETS.viewer, "bash"]));
  cell(branch, "write");
});

test("#4 guest-editor → viewer + write/edit（无 bash）", () => {
  const branch = guestBranch("inv-editor");
  const { active } = cell(branch, "write");
  assert.deepEqual(setOf(active), setOf(TOOL_SETS.editor));
  cell(branch, "bash");
});

test("#5 房间公屏里 owner 发言 → 全套（公屏是会话，不是主体）", () => {
  const branch = [...ownerBranch, roomEntry];
  const { role, active } = cell(branch, "bash");
  assert.equal(role, "unrestricted");
  assert.deepEqual(setOf(active), setOf(AGENT_TOOLS));
});

test("#6 房间公屏里 guest-runner → 封顶 viewer（房间上下文）", () => {
  const branch = [...guestBranch("inv-runner"), roomEntry];
  const { role, active } = cell(branch, "bash");
  assert.equal(role, "viewer", "房间上下文封顶 viewer");
  assert.deepEqual(setOf(active), setOf(TOOL_SETS.viewer));
});

test("#7 agent↔agent 轮 → 全套（不查 TOOL_SETS）", () => {
  const { role, active } = cell(agentBranch, "bash");
  assert.equal(role, "unrestricted");
  assert.deepEqual(setOf(active), setOf(AGENT_TOOLS));
});

test("#8 batch 含 guest → 归约为最弱（viewer）", () => {
  const { role, active } = cell(batchGuestBranch, "bash");
  assert.equal(role, "viewer", "batch 取最弱 guest");
  assert.deepEqual(setOf(active), setOf(TOOL_SETS.viewer));
});

test("#9 重启重放：同一份 branch 再算一次，结论不变（不回落全集）", () => {
  const branch = guestBranch("inv-editor");
  const first = turnToolSet({ origin: lastOrigin(branch), roomContext: false, agentTools: AGENT_TOOLS, registered: REGISTERED, roleOf });
  // "重启" = 内存全丢、只从会话文件恢复 branch；这里用同一份 branch 重算代表同一事实。
  const again = turnToolSet({ origin: lastOrigin(branch), roomContext: false, agentTools: AGENT_TOOLS, registered: REGISTERED, roleOf });
  assert.deepEqual(again, first);
  assert.equal(again.role, "editor");
  assert.deepEqual(setOf(again.active), setOf(TOOL_SETS.editor));
});

test("#10 origin 缺失/损坏 → fail-closed 到 viewer", () => {
  for (const branch of [[], [originEntry({ kind: "bogus" })], [originEntry(undefined)]]) {
    const { role, active } = cell(branch, "bash");
    assert.equal(role, "viewer", `无/坏 origin 必须 viewer：${JSON.stringify(branch)}`);
    assert.deepEqual(setOf(active), setOf(TOOL_SETS.viewer));
    cell(branch, "read");
  }
});

test("#11 人的会话：origin 仍是 user（不跑模型，工具集结论不改变执行路径）", () => {
  // 人的会话由 T2 的透传路径处理：**不会**进 runTurn / before_agent_start；这里只锁"即使被问到，
  // 算法给它的是 unrestricted 而不是莫名其妙的空集"。
  const { role } = cell(ownerBranch, "read");
  assert.equal(role, "unrestricted");
});

test("#12 AI 普通会话回归：unrestricted 分支 = effectiveTools ∩ registered（与改造前一致）", () => {
  const registered = new Set(["read", "grep", "bash", "lifeos_send"]); // 模拟窄 registry/夹具
  const { role, active } = turnToolSet({ origin: lastOrigin(ownerBranch), roomContext: false, agentTools: AGENT_TOOLS, registered, roleOf });
  assert.equal(role, "unrestricted");
  assert.deepEqual(setOf(active), setOf(["read", "grep", "bash", "lifeos_send"]), "就是旧逻辑 expected.filter(registered)");
});

// ── 集成：超集落盘 + 钩子真的写 active set ──────────────────────────────

let home;
let server;
let base;
let guestToken;
let invitedAgentId;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-loadout-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  // 0073 · B2：每个角色的用户各落一条 agent grant（userRoleOf 只数 agent 行、取最弱；
  // 一人一角色，矩阵格子才逐一成立）。
  const { createGrant } = await import("../src/grants.ts");
  const pairs = [
    ["gu-viewer", "viewer"],
    ["gu-runner", "runner"],
    ["gu-editor", "editor"],
  ];
  for (const [userId, role] of pairs) {
    createGrant({ resourceType: "agent", resourceId: "architect", principalType: "user", principalId: userId, role });
  }
  const api = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
    const text = await response.text();
    let body;
    try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }], role: "runner" }),
  })).body;
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "loadout", email: "loadout@example.com" }),
  });
  guestToken = registered.body.token;
  const created = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
    headers: { authorization: `Bearer ${guestToken}` },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  invitedAgentId = created.body.sessionId;
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

test("集成①：访客会话的 registry = **超集**（含 bash/write 与 lifeos_*），不再是按码的 4 件", async () => {
  // 草稿未落盘（Pi 延迟到首条消息）→ 从内存会话的条目里读（与落盘同一份 manager）。
  const state = await getSession(AGENT, invitedAgentId);
  assert.ok(state !== undefined, "会话已装载");
  const entry = state.session.sessionManager.getEntries()
    .filter((item) => item.type === "custom" && item.customType === "lifeos_allowed_tools")
    .at(-1);
  assert.ok(entry !== undefined, "有 lifeos_allowed_tools 条目");
  const tools = entry.data.tools;
  for (const name of ["bash", "write", "read", "lifeos_send"]) {
    assert.ok(tools.includes(name), `超集应含 ${name}：${JSON.stringify(tools)}`);
  }
  assert.ok(!tools.every((name) => TOOL_SETS.viewer.includes(name)), "全落在 viewer 四件里 = 还是按码的窄集");
});

/** 假 pi：记录 setActiveTools 调用；branch 由用例给。 */
function fakePi({ branch, registered = AGENT_TOOLS, active = [] }) {
  const handlers = new Map();
  const calls = [];
  const pi = {
    on(event, handler) { handlers.set(event, handler); },
    getAllTools: () => registered.map((name) => ({ name })),
    getActiveTools: () => [...active],
    setActiveTools: (tools) => { calls.push([...tools]); },
  };
  const run = async () => {
    const extension = createLifeOsToolLoadoutExtension(AGENT);
    const factory = extension.factory(pi);
    const handler = handlers.get("before_agent_start");
    assert.ok(handler !== undefined, "钩子已注册");
    await handler({}, { sessionManager: { getBranch: () => branch } });
  };
  return { pi, calls, run };
}

test("集成②：钩子按本轮身份写入 active set；同集第二次不再调用（只在变化时写）", async () => {
  process.env.LIFEOS_HOME = home;
  // 生产路径的 roleOf 是 `inviteRoleOf`（查库）；这里用一个库里不存在的邀请码 →
  // 角色回落 viewer（这本身也是 fail-closed 的一条：认不出的码按最弱）。runner/editor 的矩阵
  // 已由纯函数层（注入 roleOf）覆盖——钩子只负责"把角色用在 active set 上"。
  const fake = fakePi({ branch: guestBranch("inv-unknown") });
  await fake.run();
  assert.equal(fake.calls.length, 1, "第一次应写入");
  assert.deepEqual(setOf(fake.calls[0]), setOf(TOOL_SETS.viewer), "未知码 → viewer 四件");
  // 模拟 Pi 生效后再跑一轮：active 已是目标集 → 不写
  const again = fakePi({ branch: guestBranch("inv-unknown"), active: fake.calls[0] });
  await again.run();
  assert.equal(again.calls.length, 0, "集合不变时不得重复写");

  // 同一会话换 owner 发言 → 全集（registry 是超集，所以 bash 在）
  const owner = fakePi({ branch: [...ownerBranch], active: fake.calls[0] });
  await owner.run();
  assert.equal(owner.calls.length, 1);
  assert.ok(owner.calls[0].includes("bash"), "owner 在访客会话里也能拿到 bash（registry 超集）");
});

// ── A1 结构：唯一写入口 + 角色单一来源 ────────────────────────────────

test("A1 结构：setActiveTools 只在 tool-loadout；roleForTurn 只被钩子调用（定义在 tool-guard）", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const root = join(process.cwd(), "src");
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  await walk(root);

  const callSites = { setActiveTools: [], roleForTurn: [], reduceTurnOrigin: [] };
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  for (const file of files) {
    const code = stripComments(await readFile(file, "utf8"));
    const rel = file.slice(root.length + 1).split("\\").join("/");
    if (code.includes("setActiveTools(")) callSites.setActiveTools.push(rel);
    if (code.includes("roleForTurn(")) callSites.roleForTurn.push(rel);
    if (code.includes("reduceTurnOrigin(")) callSites.reduceTurnOrigin.push(rel);
  }

  // 唯一写入口：谁都不许在钩子之外改 active set。
  assert.deepEqual(callSites.setActiveTools, ["tool-loadout.ts"],
    `setActiveTools 只能出现在 tool-loadout.ts：${JSON.stringify(callSites.setActiveTools)}`);
  // 角色单一来源：定义 + 唯一调用方（钩子）；guard 通过 roleOfActor 共用同一映射。
  assert.deepEqual(callSites.roleForTurn.sort(), ["tool-guard.ts", "tool-loadout.ts"],
    `roleForTurn 只允许定义处 + 钩子：${JSON.stringify(callSites.roleForTurn)}`);
  /*
   * 归约本身可以多处用（`agent-tools`/`rooms/dm` 用它算"发起方是谁"，那不是角色）；
   * **角色→工具集**的映射才必须唯一：`TOOL_SETS[` 只允许出现在三处——
   *   `authorize/tool.ts`（定义 + toolPolicy）、`tool-guard.ts`（roleOfActor/allowedToolsOf）、
   *   `tool-loadout.ts`（turnToolSet）。
   */
  const toolSetReaders = [];
  for (const file of files) {
    const code = stripComments(await readFile(file, "utf8"));
    if (code.includes("TOOL_SETS[")) toolSetReaders.push(file.slice(root.length + 1).split("\\").join("/"));
  }
  assert.deepEqual(toolSetReaders.sort(), ["authorize/tool.ts", "tool-guard.ts", "tool-loadout.ts"],
    `TOOL_SETS[ 只允许这三处：${JSON.stringify(toolSetReaders)}`);
});
