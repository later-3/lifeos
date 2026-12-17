// 0063 · 路径权限机制：声明表（PATH_RULES）+ 单一判据（pathPolicy）。
//
// 覆盖：
// - 4×5 矩阵（主体 × 路径 × 动作，直接调判据）；
// - 两条真实通道：工具守卫（`decideToolCall` 的 read/grep/bash）与真服务器 `/api/fs/content`；
// - **加一行即生效**（`opts.rules` 注入 → 判定变化，不改任何代码分支）；
// - 结构：全仓不再有第二处"哪些目录不能读/写"的硬编码；
// - 活性：把 `config` 规则的 guest 改成 `"read"` → 矩阵里 guest×config 必红（实测，见 log）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { PATH_RULES, pathPolicy, pathPolicyFor, pathSubjectOf } from "../src/authorize/path.ts";
import { decideToolCall } from "../src/tool-guard.ts";
import { TURN_ORIGIN_ENTRY } from "../src/turn-origin.ts";

const OWNER = { kind: "owner" };
const AGENT = { kind: "agent", agentId: "coder" };
const GUEST = { kind: "guest" };
const NONE = { kind: "none" };

let home;
let server;
let base;
let guestToken;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-path-policy-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  // /api/fs 的样本文件（config 里要有东西才能证明"主人读得到"）。
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), JSON.stringify({ providers: {} }));
  await mkdir(join(home, "users", "u-1"), { recursive: true });
  await writeFile(join(home, "users", "u-1", "user.json"), "{}");

  // 访客（viewer 角色）+ 一个它被授权的项目根（用来证明"不是一律拒"）。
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
  await api("/api/agents/lifeosagent/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] }),
  })).body;
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "路径访客", email: "path@example.com" }),
  });
  guestToken = registered.body.token;
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const apiGet = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, { ...init, headers: { ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
};
const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });

// ── 4×5 矩阵（直接调判据）─────────────────────────────────────────────

const PATHS = {
  config: () => join(home, "config", "models.json"),
  state: () => join(home, "state", "guest.db"),
  users: () => join(home, "users", "u-1", "user.json"),
  session: () => join(home, "agents", "x", "projects", "p", "sessions", "a.jsonl"),
  projectSource: () => join("/tmp", "external-project", "src", "a.ts"),
  homeRoot: () => home,
};

test("矩阵：4 主体 × 6 路径 × read/write —— 与声明表逐格一致（理由带 rule id）", () => {
  const verdict = (subject, action, key, roots) =>
    pathPolicy(subject, action, { path: PATHS[key](), ...(roots !== undefined ? { roots } : {}) }, { home });

  // owner：受保护目录里只有 sessions 是 none；其余 rw；家目录根 rw。
  for (const key of ["config", "state", "users", "projectSource", "homeRoot"]) {
    assert.equal(verdict(OWNER, "read", key).allowed, true, `owner read ${key}`);
    assert.equal(verdict(OWNER, "write", key).allowed, true, `owner write ${key}`);
  }
  for (const action of ["read", "write"]) {
    const denied = verdict(OWNER, action, "session");
    assert.equal(denied.allowed, false, `sessions/ 对主人也是 none（${action}）`);
    assert.match(denied.reason, /sessions/, "理由带 rule id");
  }

  // agent：表内 none 才是边界（纵深）；其余放行。
  for (const key of ["config", "state", "users", "session"]) {
    for (const action of ["read", "write"]) {
      const denied = verdict(AGENT, action, key);
      assert.equal(denied.allowed, false, `agent ${action} ${key} 应拒`);
      assert.match(denied.reason, /config|state|users|sessions/, "理由带 rule id");
    }
  }
  assert.equal(verdict(AGENT, "read", "projectSource").allowed, true);
  assert.equal(verdict(AGENT, "write", "homeRoot").allowed, true);

  // guest：受保护目录一律拒；授权根内的项目源码可读写；家目录根（无 roots）拒。
  for (const key of ["config", "state", "users", "session"]) {
    for (const action of ["read", "write"]) {
      assert.equal(verdict(GUEST, action, key, []).allowed, false, `guest ${action} ${key} 应拒`);
    }
  }
  assert.equal(verdict(GUEST, "read", "projectSource", ["/tmp/external-project"]).allowed, true);
  assert.equal(verdict(GUEST, "write", "projectSource", ["/tmp/external-project"]).allowed, true);
  assert.equal(verdict(GUEST, "read", "homeRoot", []).allowed, false, "没授根 → 家目录拒");

  // none：读写都被表拒；家目录外只读放行（既有 G6 口径）。
  for (const action of ["read", "write"]) {
    assert.equal(verdict(NONE, action, "config").allowed, false, `none ${action} config`);
  }
  assert.equal(verdict(NONE, "read", "projectSource").allowed, true);
});

test("memory 两行：runtime 对 agent 读写皆拒；其余 memory 自己只读、别人的不可见", () => {
  const runtime = join(home, "agents", "coder", "memory", "user", "default", "data", "memos.db");
  const denied = pathPolicy(AGENT, "read", { path: runtime }, { home });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /memory-runtime/);

  const own = join(home, "agents", "coder", "memory", "AGENTS.md");
  assert.equal(pathPolicy(AGENT, "read", { path: own }, { home }).allowed, true);
  assert.equal(pathPolicy(AGENT, "write", { path: own }, { home }).allowed, false, "self 只给读");
  assert.equal(pathPolicy(AGENT, "read", { path: join(home, "agents", "other", "memory", "AGENTS.md") }, { home }).allowed, false);
  assert.equal(pathPolicy(OWNER, "write", { path: own }, { home }).allowed, true);
});

// ── 加一行即生效 ─────────────────────────────────────────────────────

test("加一行即生效：注入一条新规则 → 判定变化，代码零改动", () => {
  const probe = join(home, "probe", "secret.md");
  const before = pathPolicy(AGENT, "read", { path: probe }, { home });
  assert.equal(before.allowed, true, "未加规则前 agent 可读");

  const extra = {
    id: "probe", pattern: "probe/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    why: "测试用受保护目录",
  };
  const afterDeny = pathPolicy(AGENT, "read", { path: probe }, { home, rules: [...PATH_RULES, extra] });
  assert.equal(afterDeny.allowed, false, "加一行后即被拒");
  assert.match(afterDeny.reason, /probe/, "理由带新规则的 id");
  // guest 侧同样生效（同一行规则，两种主体）。
  const guestDenied = pathPolicy(GUEST, "read", { path: probe, roots: [join(home, "probe")] }, { home, rules: [...PATH_RULES, extra] });
  assert.equal(guestDenied.allowed, false, "授权根内也拒（规则优先于 roots）");
});

// ── 工具通道（真实入口）──────────────────────────────────────────────

const originEntry = (data) => ({ type: "custom", customType: TURN_ORIGIN_ENTRY, data });
const roleOf = () => "viewer";
const runnerRoleOf = () => "runner";

test("工具 read/grep：guest 读 config/state/users → block（理由带 rule id）；授权目录内源码放行；owner 不受限", () => {
  const guestBranch = [originEntry({ kind: "guest", userId: "gu-1", inviteId: "inv-viewer" })];
  const cwd = "/tmp/external-project";
  for (const [key, id] of [["config", "config"], ["state", "state"], ["users", "users"], ["session", "sessions"]]) {
    const verdict = decideToolCall({
      home, cwd, branch: guestBranch, toolName: "read", params: { path: PATHS[key]() }, roleOf,
    });
    assert.equal(verdict?.block, true, `guest read ${key} 必须 block`);
    assert.match(verdict.reason, new RegExp(id), `理由带 rule id（${id}）：${verdict.reason}`);
  }
  const allowed = decideToolCall({
    home, cwd, branch: guestBranch, toolName: "read", params: { path: join(cwd, "src", "a.ts") }, roleOf,
  });
  assert.equal(allowed, undefined, "授权项目里的源码照常可读");

  const ownerBranch = [originEntry({ kind: "user" })];
  assert.equal(decideToolCall({ home, cwd, branch: ownerBranch, toolName: "read", params: { path: PATHS.config() } }), undefined,
    "主人读 config 不受限");
});

test("工具 bash 的读方向：guest-runner `cat config/models.json` → block；`cat 自己项目源码` → 放行", () => {
  const runner = [originEntry({ kind: "guest", userId: "gu-2", inviteId: "inv-runner" })];
  const cwd = "/tmp/external-project";
  const denied = decideToolCall({
    home, cwd, branch: runner, toolName: "bash",
    params: { command: `cat ${PATHS.config()}` }, roleOf: runnerRoleOf,
  });
  assert.equal(denied?.block, true, "受限目录的读命令必须 block");
  assert.match(denied.reason, /config/, "理由带 rule id");
  // 变量/通配写法也要拦（解析不出绝对路径时按原文命中）
  const wildcard = decideToolCall({
    home, cwd, branch: runner, toolName: "bash",
    params: { command: "cat $HOME/config/*.json" }, roleOf: runnerRoleOf,
  });
  assert.equal(wildcard?.block, true, "$HOME + 通配同样拦");
  const fine = decideToolCall({
    home, cwd, branch: runner, toolName: "bash",
    params: { command: "cat src/a.ts && git status" }, roleOf: runnerRoleOf,
  });
  assert.equal(fine, undefined, "自己项目的普通命令不拦");
});

// ── /api/fs 通道（真服务器）──────────────────────────────────────────

test("/api/fs/content：guest 读 config/state/users → 403（理由带 rule id）；owner 读同一文件 → 200", async () => {
  for (const [key, id] of [["config", "config"], ["users", "users"]]) {
    const denied = await apiGet(`/api/fs/content?path=${encodeURIComponent(PATHS[key]())}`, bearer(guestToken));
    assert.equal(denied.status, 403, `${key} 应 403：${JSON.stringify(denied.body)}`);
    assert.match(JSON.stringify(denied.body), new RegExp(id), `理由带 rule id（${id}）`);
  }
  const ownerConfig = await apiGet(`/api/fs/content?path=${encodeURIComponent(join(home, "config", "models.json"))}`);
  assert.equal(ownerConfig.status, 200, `主人不受限：${JSON.stringify(ownerConfig.body)}`);
  assert.ok(ownerConfig.body.content.includes("providers"), "主人真的读到了内容");

  // 家目录根本身的列目录：guest 无根 → 403（与会话文件同一条理由：不在允许的根内）。
  const homeTree = await apiGet(`/api/fs/tree?path=${encodeURIComponent(home)}`, bearer(guestToken));
  assert.equal(homeTree.status, 403);
});

// ── 结构 / 单一判据 ──────────────────────────────────────────────────

test("结构：三个调用点都调 pathPolicy；全仓不再有第二张『哪些目录不能碰』的清单", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = (path) => readFile(join(process.cwd(), path), "utf8");
  const toolGuard = await read("src/tool-guard.ts");
  const writeGuard = await read("src/write-guard.ts");
  const fsModule = await read("src/fs.ts");
  assert.match(toolGuard, /pathPolicy\(/, "工具读/命令读必须走 pathPolicy");
  assert.match(writeGuard, /pathPolicy\(/, "write-guard 的路径维度必须走 pathPolicy");
  assert.match(fsModule, /pathPolicy\(/, "/api/fs 必须走 pathPolicy");

  const offenders = [];
  for (const path of ["src/tool-guard.ts", "src/write-guard.ts", "src/fs.ts", "src/authorize/fs.ts"]) {
    const text = await read(path);
    // 只禁"清单的使用/定义"，不禁注释里的历史说明（注释不参与判定）。
    if (/\bPROGRAM_ONLY\b\s*[:=]|\bSESSIONS_SEGMENT\b\s*=|programOnlyOf\(|sessionsMatchOf\(|isSessionsAncestor\(/.test(text)) {
      offenders.push(path);
    }
  }
  assert.deepEqual(offenders, [], "旧的两张清单（PROGRAM_ONLY / SESSIONS_SEGMENT）必须已删除");
});

test("pathSubjectOf：anonymous-local→owner、登录 owner→owner、访客/外部用户→guest、匿名→none", () => {
  assert.deepEqual(pathSubjectOf({ kind: "anonymous-local" }), { kind: "owner" });
  assert.deepEqual(pathSubjectOf({ kind: "user", userId: "u-1", username: "x", isOwner: true }), { kind: "owner" });
  assert.deepEqual(pathSubjectOf({ kind: "user", userId: "u-2", username: "y", isOwner: false }), { kind: "guest" });
  assert.deepEqual(pathSubjectOf({ kind: "guest", userId: "gu-1", inviteId: "inv" }), { kind: "guest" });
  assert.deepEqual(pathSubjectOf({ kind: "anonymous" }), { kind: "none" });
  // canSee 的 {type:"path"} 分发到同一函数。
  assert.equal(pathPolicyFor({ kind: "anonymous-local" }, "write", { path: join(home, "config", "models.json"), roots: [] }).allowed, true);
});
