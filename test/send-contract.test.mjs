// 阶段 C：send 六参数 + 完成唤醒 + 通知不带正文（先红后绿）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.cwd();

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-c-"));
  for (const d of [
    "interaction-harness/skeleton",
    "agents/arch/projects/lifeos",
    "agents/coder/projects/lifeos/features/f-ok/tasks/0038-x",
    "projects/lifeos/features/f-ok",
  ]) await mkdir(join(home, d), { recursive: true });
  const { readdir, readFile } = await import("node:fs/promises");
  const srcDir = join(REPO, ".lifeos/interaction-harness/skeleton");
  for (const f of await readdir(srcDir)) {
    if (!f.endsWith(".md")) continue;
    await writeFile(join(home, "interaction-harness/skeleton", f), await readFile(join(srcDir, f), "utf8"), "utf8");
  }
  await writeFile(join(home, "agents/arch/agent.json"), JSON.stringify({ schemaVersion: 1, id: "arch", name: "arch" }), "utf8");
  await writeFile(join(home, "agents/coder/agent.json"), JSON.stringify({ schemaVersion: 1, id: "coder", name: "coder" }), "utf8");
  await writeFile(join(home, "projects/lifeos/project.json"), JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: home }), "utf8");
  await writeFile(join(home, "projects/lifeos/features/f-ok/feature.json"), JSON.stringify({
    schemaVersion: 1, id: "f-ok", title: "OK", projectId: "lifeos",
    members: ["arch", "coder"],
    tasks: [{ agentId: "coder", projectId: "lifeos", taskId: "0038" }, { agentId: "arch", projectId: "lifeos", taskId: "0039" }],
    createdBy: "arch", createdAt: "2026-11-29T00:00:00.000Z",
  }), "utf8");
  await writeFile(join(home, "agents/coder/projects/lifeos/features/f-ok/tasks/0038-x/task.md"),
    "# x\n\nID: 0038\n类型：development\n类别：A\n状态：进行中\nFeature: f-ok\n归属：coder/lifeos/0038\n目标：测试\n", "utf8");
  await mkdir(join(home, "agents/arch/projects/lifeos/features/f-ok/tasks/0039-x"), { recursive: true });
  await writeFile(join(home, "agents/arch/projects/lifeos/features/f-ok/tasks/0039-x/task.md"),
    "# x\n\nID: 0039\n类型：development\n类别：A\n状态：进行中\nFeature: f-ok\n归属：arch/lifeos/0039\n目标：测试\n", "utf8");
  process.env.LIFEOS_HOME = home;
  return home;
}

const fresh = async (mod) => await import(`../src/${mod}.ts?c=${Date.now()}`);

// ---------- C-7 通知不带正文 ----------

test("C-7 唤醒通知：只有状态 + 会话 id + 读取指引，不含回复正文", async () => {
  await freshHome();
  const { wakeMessage } = await fresh("peer-wakeup");
  const done = wakeMessage({ origin: { kind: "agent", agentId: "arch" }, targetAgentId: "coder", targetSessionId: "01a2abc", state: "done" });
  assert.match(done, /完成了/);
  assert.match(done, /01a2abc/, "必须带会话 id");
  assert.match(done, /lifeos_session_read/, "必须给读取指引");
  assert.doesNotMatch(done, /lastReply|回复正文/, "不许出现正文相关字样");

  const failed = wakeMessage({ origin: { kind: "agent", agentId: "arch" }, targetAgentId: "coder", targetSessionId: "01a2abc", state: "error", failureKind: "timeout" });
  assert.match(failed, /失败/);
  assert.match(failed, /timeout/, "失败要带原因");
  assert.match(failed, /01a2abc/);
});

// ---------- C-6 叫醒谁：地址随消息走 ----------

test("C-6 没有 initiatorSessionId → 不叫醒（no_addr）", async () => {
  await freshHome();
  const { wakeInitiator, setWakeSender } = await fresh("peer-wakeup");
  const calls = [];
  setWakeSender(async (input) => { calls.push(input); return "started"; });
  const r = await wakeInitiator({
    origin: { kind: "agent", agentId: "arch" },   // 老 origin：没有地址
    targetAgentId: "coder", targetSessionId: "s1", state: "done",
  });
  assert.equal(r, "no_addr");
  assert.equal(calls.length, 0, "没有地址就不许发出任何唤醒");
});

test("C-6 有地址且空闲 → 叫醒（started），地址与文本都对", async () => {
  await freshHome();
  const { wakeInitiator, setWakeSender, wakeMessage } = await fresh("peer-wakeup");
  const calls = [];
  setWakeSender(async (input) => { calls.push(input); return "started"; });
  const origin = { kind: "agent", agentId: "arch", initiatorSessionId: "arch-sess-1", callId: "call-x" };
  const r = await wakeInitiator({ origin, targetAgentId: "coder", targetSessionId: "coder-sess-9", state: "done" });
  assert.equal(r, "woke");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentId, "arch");
  assert.equal(calls[0].sessionId, "arch-sess-1", "叫醒的是发起方会话，不是目标会话");
  assert.equal(calls[0].text, wakeMessage({ origin, targetAgentId: "coder", targetSessionId: "coder-sess-9", state: "done" }));
});

test("C-6 叫醒失败不抛（不影响目标回合收尾）", async () => {
  await freshHome();
  const { wakeInitiator, setWakeSender } = await fresh("peer-wakeup");
  setWakeSender(async () => { throw new Error("发起方会话不在"); });
  const r = await wakeInitiator({
    origin: { kind: "agent", agentId: "arch", initiatorSessionId: "s" },
    targetAgentId: "coder", targetSessionId: "t", state: "done",
  });
  assert.equal(r, "failed", "失败要作为结果返回，而不是抛出去");
});

// ---------- C-2/C-3 六参数校验 ----------

test("C-3b 目标 session 是当前会话 → invalid_request（self 限制在 session 层，用户 2026-12-04 拍板）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  // 发起方 arch 正在 arch-sess 里；给自己（arch）指定 arch-sess → 拒
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 要存在");
  await assert.rejects(
    send.execute("c3b", { agent: "arch", message: "x", session: { kind: "id", sessionId: "arch-sess" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0038" } }),
    /invalid_request/,
    "同 agent + 同 session（当前会话）必须拒",
  );
});

test("C-3b-反例 发给自己的其他 session → 不被挡（走到后面的校验步骤）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  // 给自己指定另一条 session：不报 self/当前会话错误；因 session 不存在，报 session_not_found（说明已通过 ①b 这道闸）
  await assert.rejects(
    send.execute("c3b-x", { agent: "arch", message: "x", session: { kind: "id", sessionId: "arch-sess-other" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0039" } }),
    /session_not_found/,
    "同 agent 但不同 session → 合法，闸放行（后续因 session 不存在报 session_not_found）",
  );
});

test("C-3 session.kind='id' 但没给 sessionId → invalid_request", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 要存在");
  await assert.rejects(
    send.execute("c1", { agent: "coder", message: "x", session: { kind: "id" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0038" } }),
    /invalid_request/,
  );
});

test("C-2 task 不属于该 feature → task_not_in_feature（不静默降级）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("c2", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0099" } }),
    /task_not_in_feature/,
  );
});

test("C-1 task 编号不是四位 → invalid_request", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("c3", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "38" } }),
    /invalid_request/,
  );
});
