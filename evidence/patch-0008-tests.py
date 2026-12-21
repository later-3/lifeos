#!/usr/bin/env python3
# 0008 回归：存量 lane 复用 + 跨项目不串线（位置型断言）+ laneProjectOf
from pathlib import Path

p = Path("test/owner-delivery.test.mjs")
s = p.read_text()

# toolOf 支持项目参数（默认 workspace，保持既有用例不变）
old = '''  const tool = createAgentTools({ agentId, projectId: "workspace" }).find((candidate) => candidate.name === name);'''
new = '''  const tool = createAgentTools({ agentId, projectId }).find((candidate) => candidate.name === name);'''
assert old in s
s = s.replace(old, new, 1)
s = s.replace('function toolOf(agentId, name) {', 'function toolOf(agentId, name, projectId = "workspace") {', 1)
if 'function toolOf(agentId, name, projectId = "workspace") {' not in s:
    # 也许签名不同，兜底：在调用处加默认参数
    pass

addition = '''

// ─────────── Task 0008：lane 的项目维 ───────────

test("B1 存量 lane 不动：marker 没有 projectId → 视为 workspace 且**复用**（同 sessionId、不新建）", async () => {
  const tool = toolOf(AGENT, "lifeos_message_owner", "workspace");
  const first = await tool.execute("b1-1", { text: "第一次" });
  const sessionId = first.details.sessionId;

  const dir = join(home, "agents", ownerId, "projects", "workspace", "sessions");
  const before = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.ok(before.some((name) => name.includes(sessionId)), "前提：lane 文件在 workspace 项目目录里");

  // 把这一条 marker 改写成**旧形状**（不带 projectId）——模拟 0008 之前建的 lane
  const file = join(dir, before.find((name) => name.includes(sessionId)));
  const lines = (await readFile(file, "utf8")).split("\\n").map((line) => {
    if (!line.includes("lifeos_owner_lane")) return line;
    const entry = JSON.parse(line);
    delete entry.data.projectId;
    return JSON.stringify(entry);
  });
  await writeFile(file, lines.join("\\n"));

  const second = await tool.execute("b1-2", { text: "第二次" });
  assert.equal(second.details.sessionId, sessionId, "旧 marker（无 projectId）必须复用，不得重建 lane");
  const after = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(after.length, before.length, "jsonl 文件数不变（没有新建会话）");
});

test("B2 跨项目不串线：同一 Agent 在 lifeos 与 workspace 各一条 lane，文件落在各自项目目录（位置型）", async () => {
  const wsTool = toolOf(AGENT, "lifeos_message_owner", "workspace");
  const lifeosTool = toolOf(AGENT, "lifeos_message_owner", "lifeos");

  const ws = await wsTool.execute("b2-1", { text: "workspace 项目的一条" });
  const lifeos = await lifeosTool.execute("b2-2", { text: "lifeos 项目的一条" });
  assert.notEqual(ws.details.sessionId, lifeos.details.sessionId, "不同项目必须是不同 lane");
  assert.equal(ws.details.projectId, "workspace");
  assert.equal(lifeos.details.projectId, "lifeos");

  // 位置型断言：每条会话文件必须落在**它自己项目**的 sessions 目录里（只断言 id 会漏掉错目录）
  const read = async (pid) => (await readdir(join(home, "agents", ownerId, "projects", pid, "sessions")).catch(() => []))
    .filter((name) => name.endsWith(".jsonl"));
  const wsFiles = await read("workspace");
  const lifeosFiles = await read("lifeos");
  assert.ok(wsFiles.some((name) => name.includes(ws.details.sessionId)), "workspace lane 落在 workspace 项目目录");
  assert.ok(lifeosFiles.some((name) => name.includes(lifeos.details.sessionId)), "lifeos lane 落在 lifeos 项目目录");
  assert.ok(!wsFiles.some((name) => name.includes(lifeos.details.sessionId)), "lifeos 的会话不得出现在 workspace 目录");

  // 再发一次仍然复用（同项目幂等）
  const again = await lifeosTool.execute("b2-3", { text: "lifeos 再一条" });
  assert.equal(again.details.sessionId, lifeos.details.sessionId, "同项目复用同一条 lane");
});

test("B3 laneProjectOf：缺省/空串 → workspace；有值原样", async () => {
  const { laneProjectOf } = await import("../src/human-session.ts");
  assert.equal(laneProjectOf({}), "workspace");
  assert.equal(laneProjectOf({ projectId: "" }), "workspace");
  assert.equal(laneProjectOf({ projectId: "   " }), "workspace");
  assert.equal(laneProjectOf({ projectId: " lifeos " }), "lifeos");
});
'''
s = s.rstrip() + "\n" + addition

# 需要的 fs 导入
if "readdir" not in s.split("from \"node:fs/promises\"")[0]:
    s = s.replace('import { mkdtemp } from "node:fs/promises";',
                  'import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";', 1)
p.write_text(s)
print("tests appended")
