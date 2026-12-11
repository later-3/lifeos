// M5：`PUT /api/events/focus` 必须校验会话归属（否则访客能把细节事件订阅到任意会话上）。
import { test, beforeEach, afterEach, after } from "node:test";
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

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-focus-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};
beforeEach(boot);
afterEach(close);
after(() => { closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

/** 开一条真 WS 连接拿到 connectionId（focus 只对已存在的事件连接生效）。 */
async function openConnection(cookie, port) {
  const { WebSocket } = await import("ws");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: cookie === undefined ? {} : { cookie } });
  const connectionId = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error("等不到快照")); }, 5000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.t !== "snapshot") return;
      clearTimeout(timer);
      resolve(frame.d.connectionId);
    });
    ws.on("error", reject);
  });
  return { ws, connectionId };
}

test("M5：访客不能把 focus 订到别人的会话（403）；自己的会话可以（200）", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  const mine = (await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } })).body.sessionId;
  const others = (await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" })).body.sessionId;

  const port = Number(new URL(base).port);
  const { ws, connectionId } = await openConnection(cookie, port);
  try {
    const denied = await api("/api/events/focus", {
      method: "PUT", headers: { cookie },
      body: JSON.stringify({ connectionId, agentId: AGENT, sessionId: others, visible: true }),
    });
    assert.equal(denied.status, 403, `订别人的会话应 403，实际 ${denied.status}`);
    assert.equal(denied.body.error.code, "forbidden");

    const deniedWatching = await api("/api/events/focus", {
      method: "PUT", headers: { cookie },
      body: JSON.stringify({ connectionId, agentId: AGENT, sessionId: mine, visible: true, watching: [{ agentId: AGENT, sessionId: others }] }),
    });
    assert.equal(deniedWatching.status, 403, "watching 里的别人会话也要挡");

    const allowed = await api("/api/events/focus", {
      method: "PUT", headers: { cookie },
      body: JSON.stringify({ connectionId, agentId: AGENT, sessionId: mine, visible: true }),
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  } finally {
    ws.close();
  }
});

test("M5：主人（本机）可以订任意会话（行为不变）", async () => {
  const sessionId = (await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" })).body.sessionId;
  const port = Number(new URL(base).port);
  const { ws, connectionId } = await openConnection(undefined, port);
  try {
    const result = await api("/api/events/focus", {
      method: "PUT",
      body: JSON.stringify({ connectionId, agentId: AGENT, sessionId, visible: true }),
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  } finally {
    ws.close();
  }
});
