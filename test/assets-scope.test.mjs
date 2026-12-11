// r2-M6：四条只读资源对访客放行（头像 / 素材），但**附件必须按会话 canSee 校验**。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { getSession } from "../src/agent-host.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;
let guestCookie;
let guestSessionId;
let ownerSessionId;
const minePath = join(tmpdir(), `m6-mine-${Date.now()}.png`);
const ownersPath = join(tmpdir(), `m6-owners-${Date.now()}.png`);

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-assets-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));

  const api = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };

  // 两张不同的 1x1 PNG（引用行写进各自的会话文件）
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await writeFile(minePath, png);
  await writeFile(ownersPath, png);

  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply: true }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  guestCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  guestSessionId = (await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: guestCookie } })).body.sessionId;
  ownerSessionId = (await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" })).body.sessionId;

  // 让两条会话各自落盘，并各写一条"引用了自己那张图"的消息
  for (const [sessionId, imagePath] of [[guestSessionId, minePath], [ownerSessionId, ownersPath]]) {
    const state = await getSession(AGENT, sessionId);
    state.session.prompt = async (text) => {
      state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    };
    Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
    const response = await fetch(`${base}/api/${"guest"}/sessions/${sessionId}/messages`, {
      method: "POST", headers: { "content-type": "application/json", cookie: guestCookie }, body: JSON.stringify({ text: "图片" }),
    }).catch(() => undefined);
    void response;
    // 主人会话走主人端点；访客会话走访客端点（两者都会把消息写进同一个 sessionManager）
    await fetch(`${base}/api/guest/sessions/${sessionId}/messages`, {
      method: "POST", headers: { "content-type": "application/json", cookie: guestCookie }, body: JSON.stringify({ text: "x" }),
    }).catch(() => undefined);
    // 直接追加引用行（避免依赖 prompt 的入参形状）并落盘
    state.session.sessionManager.appendMessage({
      role: "user",
      content: [{ type: "text", text: `图片 ${imagePath}` }],
      timestamp: Date.now(),
    });
    const { findSessionFile } = await import("../src/agent-host.ts");
    for (let i = 0; i < 100; i += 1) {
      if (await findSessionFile(AGENT, sessionId) !== undefined) break;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const get = async (path, cookie) => {
  const response = await fetch(`${base}${path}`, { headers: cookie === undefined ? {} : { cookie } });
  return { status: response.status, type: response.headers.get("content-type") };
};

test("r2-M6：访客能拿到头像/素材这类只读资源（不再 403）", async () => {
  const agentAvatar = await get(`/api/agents/${AGENT}/avatar`, guestCookie);
  assert.notEqual(agentAvatar.status, 403, `Agent 头像被 403 挡住（实际 ${agentAvatar.status}）`);
  const profileAvatar = await get("/api/profile/avatar", guestCookie);
  assert.notEqual(profileAvatar.status, 403, `profile 头像被 403（实际 ${profileAvatar.status}）`);
  const media = await get("/api/media/calm-otter", guestCookie);
  assert.notEqual(media.status, 403, `素材图被 403（实际 ${media.status}）`);
});

test("r2-M6：附件按会话 canSee —— 自己会话引用过的图 200，主人会话的图 403", async () => {
  const mine = await get(`/api/attachment?path=${encodeURIComponent(minePath)}`, guestCookie);
  assert.equal(mine.status, 200, `自己会话的图应 200，实际 ${mine.status}`);

  const owners = await get(`/api/attachment?path=${encodeURIComponent(ownersPath)}`, guestCookie);
  assert.equal(owners.status, 403, `主人会话的图应 403，实际 ${owners.status}`);

  // 主人两条都能取（行为不变）
  const ownerMine = await get(`/api/attachment?path=${encodeURIComponent(minePath)}`);
  const ownerOwners = await get(`/api/attachment?path=${encodeURIComponent(ownersPath)}`);
  assert.equal(ownerMine.status, 200);
  assert.equal(ownerOwners.status, 200);
});

test("r2-M6：访客拿一个完全无关的路径 → 403（不能凭路径任意取）", async () => {
  const response = await get(`/api/attachment?path=${encodeURIComponent(join(home, "config", "models.json"))}`, guestCookie);
  assert.equal(response.status, 403);
});
