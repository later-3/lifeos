// 身份级工具守卫（R3-P1 · Task 0049）：归约 / 路径规则 / 扩展挂载（先红后绿）。
//
// 背景：房间公屏会话是全工具（scheduler 建会话不传工具集），`bash cat
// agents/*/projects/*/sessions/*.jsonl` 就能读出别人（含房主）的 1:1 会话；
// lifeos_session_read 也没有鉴权。本 Task 把洞堵上。
//
// 场景（对应验收 1–3、5、6）：
//   G1 归约：guest / user / agent / batch（含 guest / hasUnresolvableGuest / 含 agent / 只有 user）
//   G2 路径：绝对 / 相对（ctx.cwd）/ 原文通配（$HOME、*）/ 房主轮也 block
//   G3 bash：cat 绝对路径 / cd 进 sessions / 变量与通配
//   G4 祖先根：grep/find 的根是 sessions 祖先 → block；ls 不拦祖先（它不递归）
//   G5 身份降权：访客轮 bash 被 block（viewer 四件）；房间上下文里 editor 邀请码也封顶 viewer
//   G6 无 origin：最严（lifeos_* 与 bash 都被 block，read 普通文件仍可）
//   G7 parseOrigin 往返：batch 的 hasUnresolvableGuest 落盘后读回仍在（漏一处重启即丢）
//   G8 扩展挂载：createHostedResourceLoader 里有 <inline:lifeos-tool-guard>，且能拦会话文件读
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { createHostedResourceLoader } from "../src/agent-host.ts";
import { buildPromptParts } from "../src/assembly.ts";
import { parseOrigin, TURN_ORIGIN_ENTRY } from "../src/turn-origin.ts";
import { createGrant } from "../src/grants.ts";
import {
  bashReadVerdict, decideToolCall, readPathVerdict, reduceTurnOrigin,
} from "../src/tool-guard.ts";

// 家目录换到临时目录（testing 规范 2.1）：G1/G5 的角色判定会读/写 grants 库（openGuestDb → resolveHome()）
process.env.LIFEOS_HOME = await mkdtemp(join(tmpdir(), "lifeos-tool-guard-live-"));

// 走 os.tmpdir()（TMPDIR）而不是硬编码 /tmp：C1 的测试入口 wrapper 把 TMPDIR 拨进家内 tmp
const HOME = join(tmpdir(), "lifeos-guard-home");
/** 直调低层 helper 时用的主体（与 decideToolCall 的 actor 同形；0063 起判定要主体）。 */
const OWNER = { kind: "owner" };
const GUEST = { kind: "guest" };
const CWD = HOME;
const SESSION_FILE = `${HOME}/agents/coder/projects/lifeos/sessions/2026-12-15_x.jsonl`;

const originEntry = (data) => ({ type: "custom", customType: TURN_ORIGIN_ENTRY, data });
const roomEntry = { type: "custom", customType: "lifeos_room", data: { roomId: "r1" } };

// 角色表：room 测试里 editor 邀请码必须被封顶
const roles = { "inv-editor": "editor", "inv-viewer": "viewer", "inv-runner": "runner" };
const roleOf = (inviteId) => roles[inviteId] ?? "viewer";

// ── G1 归约 ─────────────────────────────────────────────────────────────

test("G1 reduceTurnOrigin：guest / user / agent / batch 四支 + 最弱 guest + 不可解标记", () => {
  assert.deepEqual(reduceTurnOrigin({ kind: "guest", userId: "u1", inviteId: "inv-viewer" }, roleOf),
    { kind: "guest", userId: "u1", inviteId: "inv-viewer" });
  assert.deepEqual(reduceTurnOrigin({ kind: "user" }, roleOf), { kind: "owner" });
  assert.deepEqual(reduceTurnOrigin({ kind: "agent", agentId: "arch" }, roleOf), { kind: "agent", agentId: "arch" });
  assert.deepEqual(reduceTurnOrigin(undefined, roleOf), { kind: "none" });
  // batch：含 guest → 取角色最小者（editor + viewer → viewer）。
  // 0073 · B2：角色按 **user grants**（userRoleOf），不再按邀请码——先给两个用户落 grants 行。
  const at = new Date().toISOString();
  createGrant({ resourceType: "agent", resourceId: "a", principalType: "user", principalId: "u-editor", role: "editor" });
  createGrant({ resourceType: "agent", resourceId: "a", principalType: "user", principalId: "u-viewer", role: "viewer" });
  const batch = {
    kind: "batch",
    origins: [
      { kind: "agent", agentId: "a" },
      { kind: "guest", userId: "u-editor", inviteId: "inv-editor" },
      { kind: "guest", userId: "u-viewer", inviteId: "inv-viewer" },
    ],
  };
  assert.deepEqual(reduceTurnOrigin(batch, roleOf), { kind: "guest", userId: "u-viewer", inviteId: "inv-viewer" },
    "同一批里两个 guest → 按 grants 取最弱者（viewer），不是第一个");
  // hasUnresolvableGuest → 最严（guest，即使角色表里查得到别的）
  assert.equal(reduceTurnOrigin({ ...batch, hasUnresolvableGuest: true }, roleOf).kind, "guest");
  // 含 agent 无 guest → agent；只有 user → owner
  assert.deepEqual(reduceTurnOrigin({ kind: "batch", origins: [{ kind: "user" }, { kind: "agent", agentId: "a" }] }, roleOf),
    { kind: "agent", agentId: "a" });
  assert.deepEqual(reduceTurnOrigin({ kind: "batch", origins: [{ kind: "user" }] }, roleOf), { kind: "owner" });
});

// ── G2 路径（所有主体，含房主） ────────────────────────────────────────

test("G2 会话文件路径：绝对 / 相对 / 原文通配都 block，房主轮一样", () => {
  const owner = [originEntry({ kind: "user" })];
  // 绝对路径 read
  const absolute = decideToolCall({ home: HOME, cwd: CWD, branch: owner, toolName: "read", params: { path: SESSION_FILE } });
  assert.equal(absolute?.block, true, "房主读会话文件也要 block（程序专属）");
  assert.match(absolute.reason, /程序专属/, "理由要说明为什么（不是只写拒绝）");
  // 相对路径（cwd = home）
  const relative = decideToolCall({
    home: HOME, cwd: CWD, branch: owner, toolName: "read",
    params: { path: "agents/coder/projects/lifeos/sessions/2026-12-15_x.jsonl" },
  });
  assert.equal(relative?.block, true, "相对路径先经 ctx.cwd 解析再判");
  // 原文通配（$HOME / *）
  const wildcard = decideToolCall({
    home: HOME, cwd: CWD, branch: owner, toolName: "grep", params: { pattern: "x", path: `${HOME}/agents/*/projects/*/sessions` },
  });
  assert.equal(wildcard?.block, true, "通配串（* 当一段）也要命中");
  const envHome = decideToolCall({
    home: HOME, cwd: CWD, branch: owner, toolName: "read", params: { path: "$HOME/agents/coder/projects/lifeos/sessions/x.jsonl" },
  });
  assert.equal(envHome?.block, true, "原文里的会话目录形状（$HOME 未展开）也按命中处理");
  // 正常文件不拦
  const normal = decideToolCall({ home: HOME, cwd: CWD, branch: owner, toolName: "read", params: { path: "/Users/x/src/app.ts" } });
  assert.equal(normal, undefined);
});

// ── G3 bash ────────────────────────────────────────────────────────────

test("G3 bash：cat 绝对路径 / cd 进 sessions / 变量与通配都 block", () => {
  const owner = [originEntry({ kind: "user" })];
  const cases = [
    `cat ${SESSION_FILE}`,
    `cd ${HOME}/agents/coder/projects/lifeos/sessions && cat *.jsonl`,
    `F=${HOME}/agents/coder/projects/lifeos/sessions; cat $F/x.jsonl`,
    `cat ${HOME}/agents/*/projects/*/sessions/*.jsonl`,
    `ls ${HOME}/agents/coder/projects/lifeos/sessions`,
  ];
  for (const command of cases) {
    const verdict = decideToolCall({ home: HOME, cwd: CWD, branch: owner, toolName: "bash", params: { command } });
    assert.equal(verdict?.block, true, `应拦：${command}`);
  }
  // 普通命令放行
  assert.equal(bashReadVerdict({ home: HOME, cwd: CWD, command: "git status && pnpm test", subject: OWNER }), undefined);
});

// ── G4 祖先根 ──────────────────────────────────────────────────────────

test("G4 grep/find 的根是 sessions 祖先也 block；ls 不拦祖先（它不递归）", () => {
  assert.equal(readPathVerdict({ home: HOME, cwd: CWD, subject: OWNER, toolName: "grep", raw: HOME })?.block, true,
    "grep 缺省根 = cwd = 家目录 → 会递归读进 sessions");
  assert.equal(readPathVerdict({ home: HOME, cwd: CWD, subject: OWNER, toolName: "grep", raw: `${HOME}/agents` })?.block, true);
  assert.equal(readPathVerdict({ home: HOME, cwd: CWD, subject: OWNER, toolName: "find", raw: `${HOME}/agents/coder/projects` })?.block, true);
  assert.equal(readPathVerdict({ home: HOME, cwd: CWD, subject: OWNER, toolName: "ls", raw: HOME }), undefined,
    "ls 只按字面：它只列一层名字，不递归");
  assert.equal(readPathVerdict({ home: HOME, cwd: CWD, subject: OWNER, toolName: "ls", raw: `${HOME}/agents/coder/projects/lifeos/sessions` })?.block, true,
    "直接指到 sessions 目录本身仍拦");
  // 理由可行动：说清把搜索根指到具体目录
  assert.match(readPathVerdict({ home: HOME, cwd: CWD, subject: OWNER, toolName: "grep", raw: HOME }).reason, /具体目录/);
});

// ── G5 身份降权 ────────────────────────────────────────────────────────

test("G5 访客轮：角色按 user grants（editor 用户可 write 不可 bash）；房间上下文封顶 viewer", () => {
  // 0073 · B2：u1 的角色来自 grants（u-editor=editor 行已在 G1 落上；这里用同一个 userId）。
  const guest = [originEntry({ kind: "guest", userId: "u-editor", inviteId: "inv-editor" })];
  // 普通访客会话：用户 grants = editor → 允许 write，不允许 bash
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: guest, toolName: "bash", params: { command: "ls" }, roleOf })?.block, true);
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: guest, toolName: "write", params: { path: "/tmp/x" }, roleOf }), undefined);
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: guest, toolName: "lifeos_send", params: {}, roleOf })?.block, true,
    "访客轮 lifeos_* 全挡（P2-4 期望行为）");
  // 房间上下文：封顶 viewer → write 也被 block
  const roomGuest = [...guest, roomEntry];
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: roomGuest, toolName: "write", params: { path: "/tmp/x" }, roleOf })?.block, true,
    "房间公屏的成员轮：无 shell、无写（§12.6 封顶 viewer）");
  // 验收 5：batch 里含 guest → 归约成 guest 且封顶 viewer（同轮 bash 被 block）
  const batchGuest = [originEntry({
    kind: "batch",
    origins: [{ kind: "agent", agentId: "a" }, { kind: "guest", userId: "u1", inviteId: "inv-editor" }],
  }), roomEntry];
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: batchGuest, toolName: "bash", params: { command: "ls" }, roleOf })?.block, true,
    "公屏成员触发的轮：batch 含 guest → 整轮 bash 被 block");
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: batchGuest, toolName: "write", params: { path: "/tmp/x" }, roleOf })?.block, true,
    "封顶 viewer 后 write 也被 block（不是只封 bash）");
  // 房主轮：bash 可用（但会话文件仍拦——G2 已测）
  const owner = [originEntry({ kind: "user" })];
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: owner, toolName: "bash", params: { command: "ls" } }), undefined);
});

// ── G6 无 origin 最严 ─────────────────────────────────────────────────

test("G6 无 origin：按最严拦截 bash 与 lifeos_*，read 普通文件仍可", () => {
  const verdict = decideToolCall({ home: HOME, cwd: CWD, branch: [], toolName: "bash", params: { command: "ls" } });
  assert.equal(verdict?.block, true, "无 origin 不回落房主：bash 被 block");
  assert.match(verdict.reason, /最严/, "理由说明按最严处理");
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: [], toolName: "lifeos_send", params: {} })?.block, true);
  assert.equal(decideToolCall({ home: HOME, cwd: CWD, branch: [], toolName: "read", params: { path: "/Users/x/src/app.ts" } }), undefined,
    "viewer 四件里 read 仍可用（只是不许碰会话文件）");
});

// ── G7 parseOrigin 往返 ───────────────────────────────────────────────

test("G7 parseOrigin：batch 的 hasUnresolvableGuest 落盘后读回仍在（白名单重建不丢字段）", () => {
  const stored = {
    kind: "batch",
    origins: [{ kind: "guest", userId: "u1", inviteId: "unknown" }],
    roomId: "r1",
    hasUnresolvableGuest: true,
  };
  const parsed = parseOrigin(stored);
  assert.ok(parsed !== undefined && parsed.kind === "batch");
  assert.equal(parsed.hasUnresolvableGuest, true, "重启后归约仍能取最严（第二道保险）");
  // 不带的批不凭空长出来
  const plain = parseOrigin({ kind: "batch", origins: [] });
  assert.equal(plain.hasUnresolvableGuest, undefined);
});

// ── G8 扩展挂载 ────────────────────────────────────────────────────────

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-tool-guard-"));
  const home = join(base, "home");
  await installHome(process.cwd(), home);
  const project = join(base, "proj");
  await mkdir(project, { recursive: true });
  process.env.LIFEOS_HOME = home;
  const configDir = join(home, "config");
  const parts = await buildPromptParts("lifeosagent", "workspace");
  return { home, project, configDir, parts, settings: () => SettingsManager.create(project, configDir) };
}

test("G8 扩展挂载：loader 里有 lifeos-tool-guard，handler 拦会话文件读、放行普通读", async () => {
  const { home, project, configDir, parts, settings } = await fixture();
  const loader = await createHostedResourceLoader({ cwd: project, configDir, settingsManager: settings(), parts });
  const paths = (loader.getExtensions().extensions ?? []).map((extension) => extension.path);
  assert.ok(paths.includes("<inline:lifeos-tool-guard>"), `守卫必须挂上，实际：${paths.join(", ")}`);
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors ?? [], [], "扩展加载不该有错误");
  const handlers = [];
  for (const extension of loaded.extensions ?? []) handlers.push(...(extension.handlers?.get?.("tool_call") ?? []));
  assert.ok(handlers.length > 0, "至少一个 tool_call handler");
  const sessionManager = {
    getBranch: () => [{ type: "custom", customType: TURN_ORIGIN_ENTRY, data: { kind: "user" } }],
    getSessionId: () => "sess-x",
  };
  const ctx = { cwd: project, sessionManager };
  const sessionFile = join(home, "agents", "coder", "projects", "lifeos", "sessions", "x.jsonl");
  const blocked = [];
  for (const handler of handlers) {
    const out = await handler({ toolName: "read", input: { path: sessionFile } }, ctx);
    if (out !== undefined) blocked.push(out);
  }
  assert.ok(blocked.some((out) => out.block === true), `会话文件读必须被拦：${JSON.stringify(blocked)}`);
  const allowed = [];
  const normal = join(project, "README.md");
  await writeFile(normal, "x", "utf8");
  for (const handler of handlers) {
    const out = await handler({ toolName: "read", input: { path: normal } }, ctx);
    if (out !== undefined) allowed.push(out);
  }
  assert.deepEqual(allowed, [], `普通文件读不该被拦：${JSON.stringify(allowed)}`);
  void readFile;
});
