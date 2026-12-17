// C3（reviewer 实测算）/ 0065：会话里的工具集必须**持久化**——但语义已变为两层：
//   - registry（能力上限）= 该 Agent 的策略**超集**（持久化在 `lifeos_allowed_tools`）；
//   - 每轮 active set = 身份角色 ∩ registry（tool-loadout 钩子，见 tool-loadout-identity.test.mjs）。
// 重启后 registry 仍是超集；**同一份 branch 的 guest 轮**算出来仍只有 viewer 四件（不回落全集）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { allowedToolsOf } from "../src/agent-host.ts";
import { GUEST_SESSION_ENTRY, GUEST_TOOL_NAMES } from "../src/guest/sessions.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-tools-persist-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

test("agent-host 里的访客常量与 guest/sessions 同值（防漂移）", () => {
  // 两处刻意各写一份（避免 import 成环），一致性由这条断言守住。
  assert.equal(GUEST_SESSION_ENTRY, "lifeos_guest");
  assert.deepEqual([...GUEST_TOOL_NAMES], ["read", "grep", "find", "ls"]);
});

test("C3：viewer 访客会话 —— 重启（关掉服务再起同一个 HOME）后工具仍是四件", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });
  const sessionId = created.body.sessionId;

  const { getSession, forgetSessionForRestartTest } = await import("../src/agent-host.ts");
  const live = await getSession(AGENT, sessionId);
  const createdRegistry = [...live.session.getActiveToolNames()];
  assert.ok(createdRegistry.includes("bash"), `创建时 registry 应为超集（含 bash）：${createdRegistry.join(",")}`);
  assert.ok(createdRegistry.includes("lifeos_send"), `超集应含 lifeos_*：${createdRegistry.join(",")}`);

  // 让会话**落盘**（Pi 要到第一条用户消息才写文件）：打桩 prompt，发一条
  live.session.prompt = async (text) => {
    live.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  };
  Object.defineProperty(live.session, "model", { value: undefined, configurable: true });
  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "你好" }), headers: { cookie },
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const { findSessionFile } = await import("../src/agent-host.ts");
  for (let i = 0; i < 200; i += 1) {
    if (await findSessionFile(AGENT, sessionId) !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await findSessionFile(AGENT, sessionId) !== undefined, "会话应已落盘");

  // 关键：把内存态清掉再按 id 重新装载 = 模拟重启后的恢复路径
  forgetSessionForRestartTest(AGENT, sessionId);

  const restored = await getSession(AGENT, sessionId);
  const registry = [...restored.session.getActiveToolNames()];
  assert.ok(registry.includes("bash"), `恢复后 registry 仍是超集：${registry.join(",")}`);
  // 关键（0065 · #9）：重启只丢内存，不丢"这一轮是谁发的"——同一份 branch 再算，仍是 viewer 四件。
  const { currentOriginOf } = await import("../src/tool-guard.ts");
  const { turnToolSet } = await import("../src/tool-loadout.ts");
  const branch = restored.session.sessionManager.getBranch();
  const { role, active } = turnToolSet({
    origin: currentOriginOf(branch), roomContext: false,
    agentTools: registry, registered: new Set(registry),
  });
  assert.equal(role, "viewer", "guest 轮的角色不因重启改变");
  assert.deepEqual([...active].sort(), ["find", "grep", "ls", "read"], `恢复后 guest 轮仍是四件：${active.join(",")}`);
});

test("C3：主人会话不受影响（没有落盘条目 → 全集）", async () => {
  const master = await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" });
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(AGENT, master.body.sessionId);
  const tools = state.session.getActiveToolNames();
  assert.ok(tools.includes("bash"), `主人会话应保留 bash（实际：${tools.join(",")}）`);
  assert.equal(allowedToolsOf(state.session.sessionManager), undefined, "主人会话没有落盘白名单 → undefined");
});
