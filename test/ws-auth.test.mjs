// C1：WebSocket upgrade 也必须过身份闸；快照按 principal 过滤。
//
// reviewer 实测：`onUpgrade` 只判 path，LAN 无 cookie 也能拿 101 + 全量 snapshot。
// 这里用**原始 TCP** 发 upgrade 请求，断言状态行（401 无 101；访客 101 且快照只含自己的会话）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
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
  home = await mkdtemp(join(tmpdir(), "lifeos-ws-auth-"));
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

/** 发一个原始 upgrade 请求，读回响应头（不完成握手也能看到状态行）。 */
function upgradeStatusLine(extraHeaders = "") {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(
        `GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`,
      );
    });
    let buf = "";
    const finish = () => {
      socket.destroy();
      resolve(buf.split("\r\n")[0] ?? "");
    };
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n")) finish();
    });
    socket.on("error", reject);
    socket.setTimeout(3000, () => finish());
  });
}

test("C1：开 requireLogin 后（本机也不再是 local）upgrade 无 cookie → 401，不发 101", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "auth.json"), JSON.stringify({ requireLogin: true }));
  const status = await upgradeStatusLine();
  assert.match(status, /401/, `应 401，实际：${status}`);
  assert.doesNotMatch(status, /101/);
  await writeFile(join(home, "config", "auth.json"), JSON.stringify({ requireLogin: false }));
});

test("C1：本机无 cookie（anonymous-local）→ 101（行为不变）", async () => {
  const status = await upgradeStatusLine();
  assert.match(status, /101/, `本机应放行，实际：${status}`);
});

test("C1：访客 cookie → 101，且快照里只有自己的会话", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });
  const mine = created.body.sessionId;

  // 另造一条**别人的**会话（主人建的普通会话），它绝不该出现在访客的快照里
  const other = await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" });

  const { WebSocket } = await import("ws");
  const snapshot = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { cookie } });
    const timer = setTimeout(() => { ws.close(); reject(new Error("等不到快照")); }, 5000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.t !== "snapshot") return;
      clearTimeout(timer);
      ws.close();
      resolve(frame.d);
    });
    ws.on("error", reject);
  });

  const sessionIds = [
    ...(snapshot.turns ?? []).map((item) => item.sessionId),
    ...(snapshot.unread ?? []).map((item) => item.sessionId),
    ...(snapshot.running ?? []).map((item) => item.sessionId),
  ];
  assert.ok(sessionIds.every((id) => id === mine), `快照只该有自己那条，实际：${JSON.stringify([...new Set(sessionIds)])}`);
  assert.deepEqual(snapshot.aggregate, [], "聚合是主人视角的信息，访客拿空数组");
  assert.notEqual(mine, other.body.sessionId);
});
