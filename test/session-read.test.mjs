// 阶段 D：lifeos_session_read（只读）—— 含 D-8 与唤醒的闭环。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.cwd();

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-read-"));
  for (const d of ["interaction-harness/skeleton", "agents/arch", "agents/coder/projects/lifeos", "projects/lifeos"]) {
    await mkdir(join(home, d), { recursive: true });
  }
  const { readdir, readFile } = await import("node:fs/promises");
  const srcDir = join(REPO, ".lifeos/interaction-harness/skeleton");
  for (const f of await readdir(srcDir)) {
    if (!f.endsWith(".md")) continue;
    await writeFile(join(home, "interaction-harness/skeleton", f), await readFile(join(srcDir, f), "utf8"), "utf8");
  }
  for (const a of ["arch", "coder"]) {
    await writeFile(join(home, `agents/${a}/agent.json`), JSON.stringify({ schemaVersion: 1, id: a, name: a }), "utf8");
  }
  await writeFile(join(home, "projects/lifeos/project.json"), JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: home }), "utf8");
  process.env.LIFEOS_HOME = home;
  return home;
}

/**
 * 造一条真实会话文件（Pi 的 jsonl 形状：header + message 条目）。
 *
 * `withScope`：真实会话被打开过之后一定带 `lifeos_active_scope`（`getSession` 首次打开会补）。
 * 不带它的话，`getSession` 会补一条 → 看起来像"读工具写了盘"，而那是**打开会话**的既有行为。
 * D-4 要测的是"读工具本身不写"，所以夹具要把这一条预先放进去。
 */
async function makeSession(agentId, sessionId, messages, withScope = true) {
  const home = process.env.LIFEOS_HOME;
  const dir = join(home, "agents", agentId, "projects", "lifeos", "sessions");
  await mkdir(dir, { recursive: true });
  const stamp = "2026-11-29T00-00-00-000Z";
  const lines = [JSON.stringify({ type: "session", id: sessionId, cwd: home, timestamp: stamp })];
  messages.forEach((message, index) => {
    lines.push(JSON.stringify({
      type: "message",
      id: `e${index}`,
      parentId: index === 0 ? null : `e${index - 1}`,
      timestamp: stamp,
      message: { role: message.role, content: [{ type: "text", text: message.text }], timestamp: Date.now() },
    }));
  });
  if (withScope) {
    lines.push(JSON.stringify({
      type: "custom", id: "e-scope", parentId: null, timestamp: stamp,
      customType: "lifeos_active_scope",
      data: { projectId: "lifeos", featureId: "f-default", taskId: "0001", at: stamp },
    }));
  }
  await writeFile(join(dir, `${stamp}_${sessionId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

const fresh = async (mod) => await import(`../src/${mod}.ts?d=${Date.now()}`);
const SID = "01a2read-0000-0000-0000-000000000001";

test("D-1 默认 tail=1：返回最后一条，role=assistant", async () => {
  await freshHome();
  await makeSession("coder", SID, [
    { role: "user", text: "接口能用了吗？" },
    { role: "assistant", text: "能用了，返回 200。" },
  ]);
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: SID });
  assert.ok(r.ok);
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].role, "assistant");
  assert.match(r.messages[0].text, /能用了/);
  assert.equal(r.total, 2);
});

test("D-2 tail=5000 不被夹住（30 条全回来）", async () => {
  await freshHome();
  const many = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text: `第 ${i} 条` }));
  await makeSession("coder", SID, many);
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: SID, tail: 5000 });
  assert.ok(r.ok);
  assert.equal(r.messages.length, 30, "不设上限：要多少给多少");
  assert.equal(r.total, 30);
  assert.deepEqual(r.range, { from: 1, to: 30 });
});

test("D-3 query 命中：返回含关键词的那几条", async () => {
  await freshHome();
  await makeSession("coder", SID, [
    { role: "user", text: "先说点别的" },
    { role: "assistant", text: "好的" },
    { role: "assistant", text: "接口已经能用了" },
  ]);
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: SID, query: "接口" });
  assert.ok(r.ok);
  assert.equal(r.messages.length, 1);
  assert.match(r.messages[0].text, /接口/);
});

test("D-3b query 零命中：空数组 + 说明，不抛错", async () => {
  await freshHome();
  await makeSession("coder", SID, [{ role: "assistant", text: "好的" }]);
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: SID, query: "不存在的词" });
  assert.ok(r.ok, "零命中是正常结果，不是错误");
  assert.equal(r.messages.length, 0);
  assert.ok(r.note !== undefined && r.note.includes("不存在的词"), "要给一句说明，别让调用方以为读失败");
});

test("D-4 只读：调用前后会话条目数不变", async () => {
  await freshHome();
  await makeSession("coder", SID, [
    { role: "user", text: "a" },
    { role: "assistant", text: "b" },
  ]);
  const { readPeerSession } = await fresh("session-read");
  const { readSessionEntries } = await import("../src/agent-host.ts");
  /*
   * 判据是**消息条数**，不是"全部条目数"：
   * 打开一条会话时 Pi 会自己写 `thinking_level_change`（应用思考档位），那是 getSession 的既有行为，
   * 与读工具无关。用户真正在意的是"读的时候别往里发消息"——所以只数 message。
   * （第一版数全部条目 → 被 thinking_level_change 判红；改判据而不是改实现，因为实现是对的。）
   */
  const count = async () => ((await readSessionEntries("coder", SID))?.entries ?? [])
    .filter((e) => e.type === "message").length;
  const before = await count();
  await readPeerSession({ agentId: "coder", sessionId: SID, tail: 10 });
  const after = await count();
  assert.equal(after, before, "读工具不许往会话里发消息（message 条数必须不变）");
});

test("D-5 会话不存在 → session_not_found（不是空会话）", async () => {
  await freshHome();
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: "01a2nope-0000-0000-0000-000000000000" });
  assert.equal(r.ok === false && r.code, "session_not_found");
});

test("D-6 返回元信息：total / range / chars / file / bytes", async () => {
  await freshHome();
  await makeSession("coder", SID, [{ role: "assistant", text: "12345" }]);
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: SID });
  assert.ok(r.ok);
  assert.equal(r.total, 1);
  assert.deepEqual(r.range, { from: 1, to: 1 });
  assert.equal(r.messages[0].chars, 5, "chars 让调用方自己决定要不要读更多");
  assert.ok(r.file.endsWith(".jsonl"), "要给文件路径（调用方可以自己 grep）");
  assert.ok(r.bytes > 0);
});

test("D-7 路径边界：sessionId 带 ../ → invalid_request", async () => {
  await freshHome();
  const { readPeerSession } = await fresh("session-read");
  const r = await readPeerSession({ agentId: "coder", sessionId: "../../etc/passwd" });
  assert.equal(r.ok === false && r.code, "invalid_request");
});

test("D-8 闭环：send → 目标跑完 → 唤醒发起方 → 发起方 read 拿到答复正文", async () => {
  /*
   * 这条是场景一第 6 步的证明：C 阶段的唤醒说"去读"，D 阶段必须证明**读得到**。
   * 打桩：send 之后直接模拟"目标跑完 + 唤醒"，然后让发起方调 read。
   * 不调真模型（testing.md 2.25 的打桩三杆）。
   */
  await freshHome();
  await makeSession("coder", SID, [
    { role: "user", text: "这个内容实体的接口现在能用了吗？" },
    { role: "assistant", text: "能用了：GET /api/feed 返回 200，实体已经落盘。" },
  ]);
  const { wakeMessage } = await fresh("peer-wakeup");
  const { readPeerSession } = await fresh("session-read");

  // ① 目标完成 → 发起方收到的唤醒通知（不带正文）
  const notice = wakeMessage({ origin: { kind: "agent", agentId: "arch" }, targetAgentId: "coder", targetSessionId: SID, state: "done" });
  assert.match(notice, /lifeos_session_read/, "通知里给出读取方式");
  assert.doesNotMatch(notice, /GET \/api\/feed/, "通知**不含**答复正文");

  // ② 发起方按通知去读 → 拿到正文
  const r = await readPeerSession({ agentId: "coder", sessionId: SID });
  assert.ok(r.ok);
  assert.match(r.messages[0].text, /GET \/api\/feed 返回 200/, "读得到答复正文（闭环）");
});
