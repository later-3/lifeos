// r2-C1b：连上之后的**实时事件**也要按 principal 过滤（不只快照）。
//
// reviewer 实测泄漏：访客连 WS，主人改**另一条**会话标题 → 访客收到 row.patch.title.raw（= 首条用户消息原文）。
// 本用例先造这个现场，断言访客收到 **0 条 row**；再改访客自己的会话，断言收到。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;
let port;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-ws-events-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  port = Number(new URL(base).port);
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

/** 连上访客 WS，收集所有非 snapshot 事件。 */
async function connectGuest(cookie) {
  const { WebSocket } = await import("ws");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { cookie } });
  const events = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等不到快照")), 5000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.t === "snapshot") { clearTimeout(timer); resolve(); return; }
      if (frame.t === "ping") return;
      events.push(frame.d);
    });
    ws.on("error", reject);
  });
  return { ws, events };
}

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

test("r2-C1b：访客收不到别人会话的 row（标题泄漏），但收得到自己会话的 row", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  const mine = (await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } })).body.sessionId;
  const owners = (await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" })).body.sessionId;

  const { ws, events } = await connectGuest(cookie);
  try {
    // 主人改**另一条**会话的标题 → 访客**不该**收到任何 row
    const renamed = await api(`/api/agents/${AGENT}/sessions/${owners}`, {
      method: "PUT", body: JSON.stringify({ name: "主人的秘密会话标题" }),
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    await settle(400);

    const ownerRows = events.filter((event) => event.type === "row");
    assert.equal(ownerRows.length, 0, `访客收到了别人会话的 row：${JSON.stringify(ownerRows)}`);
    assert.equal(JSON.stringify(events).includes("主人的秘密会话标题"), false, "泄漏了标题正文");

    // 主人改**访客自己**的会话标题 → 访客**应当**收到
    const mineRenamed = await api(`/api/agents/${AGENT}/sessions/${mine}`, {
      method: "PUT", body: JSON.stringify({ name: "访客自己的会话" }),
    });
    assert.equal(mineRenamed.status, 200, JSON.stringify(mineRenamed.body));
    await settle(400);
    const myRows = events.filter((event) => event.type === "row");
    assert.ok(myRows.length >= 1, `访客应收到自己会话的 row，实际 ${JSON.stringify(events.map((e) => e.type))}`);
    assert.equal(JSON.stringify(myRows).includes("访客自己的会话"), true);
  } finally {
    ws.close();
  }
});

test("r2-C1b：error（含模型/工具原始错误信息）不发给访客", async () => {
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "乙", email: "b@example.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];

  const { ws, events } = await connectGuest(cookie);
  try {
    /*
     * 确定性触发 `error` 事件：主人的会话发一条消息，而**这个测试实例没有模型凭据** ——
     * 回合会以 `model_not_configured` 收尾并广播 `error`（`error.message` 含配置细节，不该给访客）。
     */
    const ownerSession = (await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" })).body.sessionId;
    await api(`/api/agents/${AGENT}/sessions/${ownerSession}/messages`, {
      method: "POST", body: JSON.stringify({ text: "触发一次失败" }),
    });
    await settle(800);

    const leaked = events.filter((event) => ["queue_changed", "notices_changed", "review_open", "error"].includes(event.type));
    assert.deepEqual(leaked, [], `访客收到主人专属事件：${JSON.stringify(leaked.map((e) => e.type))}`);
  } finally {
    ws.close();
  }
});
