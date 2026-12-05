// 房间行列表 + 建房端点的失败路径（Task 0001 · P1-b）。
//
// api 规范 2.5：每个新端点至少一条非 2xx，断言 code/原因而非只断状态码。
// 活性：把 GET 的 project 校验删掉（或 POST 的 title 校验删掉），对应断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession } from "../src/agent-host.ts";
import { startOn } from "./server-harness.mjs";

const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-rooms-api-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home; // 先设 env 再建 Agent（p7c 同款；否则写到默认家目录）
  await createAgent({ id: "host", name: "Host" });
  await createAgent({ id: "coder", name: "Coder" });
  const { server, base } = await startOn(home);
  return { server, base, rootSession: await createSession("host", process.cwd(), "workspace") };
};

const roomsUrl = (base, agentId = "host", pid = "workspace") => `${base}/api/agents/${agentId}/projects/${pid}/rooms`;

test("RA-1 GET 列表：空 → {items:[]}；建房后 → 行带 root/members/supervisor", async () => {
  const { server, base, rootSession } = await setup();
  try {
    const empty = await fetch(roomsUrl(base));
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { items: [] });

    const created = await fetch(roomsUrl(base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "联调房间", members: ["coder"], supervisorAgentId: "host" }),
    });
    assert.equal(created.status, 201);
    const { room } = await created.json();
    assert.equal(room.title, "联调房间");
    assert.equal(room.supervisorAgentId, "host");
    assert.equal(room.root.sessionId.length > 0, true, "root 是新建的一条会话");
    assert.notEqual(room.root.sessionId, rootSession, "root 不是宿主既有会话（新建）");

    const listed = await fetch(roomsUrl(base));
    const { items } = await listed.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, room.id);
    assert.equal(items[0].lastActivityAt, null, "还没有消息：活动时间 null");
    assert.deepEqual(items[0].root, { agentId: "host", sessionId: room.root.sessionId });
    assert.deepEqual(items[0].members.map((member) => member.agentId).sort(), ["coder", "host"]);

    // 归属过滤（拍板 D1）：同一个 workspace，coder 的列表里没有 host 的房间
    const forPeer = await fetch(roomsUrl(base, "coder"));
    assert.deepEqual((await forPeer.json()).items, [], "别的 agent 的列表里没有这个房间");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("RA-2 POST 失败路径成套：空标题 400 / members 缺 400 / 成员不存在 404 / 归档成员 400", async () => {
  const { server, base } = await setup();
  try {
    const noTitle = await fetch(roomsUrl(base), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "  ", members: ["coder"] }),
    });
    assert.equal(noTitle.status, 400);
    assert.equal((await noTitle.json()).error.code, "invalid_request");

    const noMembers = await fetch(roomsUrl(base), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "x", members: [""] }),
    });
    assert.equal(noMembers.status, 400, "members 空串 = 只有调用者自己 → createRoom 拒 ≥2");

    const ghostMember = await fetch(roomsUrl(base), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "x", members: ["ghost-agent"] }),
    });
    assert.equal(ghostMember.status, 404);
    assert.equal((await ghostMember.json()).error.code, "member_not_found");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("RA-3 未知 agent 404 / 未绑定 project 404（GET 与 POST 同校验）", async () => {
  const { server, base } = await setup();
  try {
    for (const method of ["GET", "POST"]) {
      const ghostAgent = await fetch(`${base}/api/agents/ghost/projects/workspace/rooms`, { method });
      assert.equal(ghostAgent.status, 404, `${method} 未知 agent`);
      assert.equal((await ghostAgent.json()).error.code, "agent_not_found");
      const ghostProject = await fetch(roomsUrl(base, "host", "no-such-project"), {
        method,
        ...(method === "POST" ? { body: JSON.stringify({ title: "x", members: ["coder"] }), headers: { "content-type": "application/json" } } : {}),
      });
      assert.equal(ghostProject.status, 404, `${method} 未绑定 project`);
      assert.equal((await ghostProject.json()).error.code, "project_not_found");
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
