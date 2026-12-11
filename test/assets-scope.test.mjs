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
let projectDir;
const minePath = join(tmpdir(), `m6-mine-${Date.now()}.png`);
const ownersPath = join(tmpdir(), `m6-owners-${Date.now()}.png`);
let escapePath;   // **真实存在但不在授权根内**：路径存在 → realpath 能过，只剩"根交集"这一条能挡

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
  const { mkdir } = await import("node:fs/promises");
  projectDir = await mkdtemp(join(tmpdir(), "m6-project-"));
  await mkdir(join(projectDir, "shots"), { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await writeFile(join(projectDir, "shots", "mine.png"), png);
  await writeFile(join(projectDir, "shots", "owners.png"), png);
  await writeFile(join(projectDir, "shots", "escape.png"), png);
  // 根外的一张真图（模拟：访客把家目录里的私有图片路径写进对话）
  const outside = await mkdtemp(join(tmpdir(), "m6-outside-"));
  escapePath = join(outside, "secret.png");
  await writeFile(escapePath, png);

  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply: true }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  guestCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  guestSessionId = (await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: guestCookie } })).body.sessionId;
  ownerSessionId = (await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" })).body.sessionId;

  // 把 projectDir 打开成该 Agent 的项目，并给访客一条 project grant（这样 fsScope 的根里就有它）
  const opened = await api(`/api/agents/${AGENT}/projects`, { method: "POST", body: JSON.stringify({ path: projectDir }) });
  const pid = opened.body.project?.id ?? opened.body.id;
  const { createGrant } = await import("../src/grants.ts");
  createGrant({ resourceType: "project", resourceId: `${AGENT}/${pid}`, principalType: "user", principalId: reg.body.user.id, role: "viewer" });

  // 让两条会话各自落盘，并各写一条"引用了自己那张图"的消息
  for (const [sessionId, imagePath] of [[guestSessionId, join(projectDir, "shots", "mine.png")], [ownerSessionId, join(projectDir, "shots", "owners.png")]]) {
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
  const mineFile = join(projectDir, "shots", "mine.png");
  const ownersFile = join(projectDir, "shots", "owners.png");
  const mine = await get(`/api/attachment?path=${encodeURIComponent(mineFile)}`, guestCookie);
  assert.equal(mine.status, 200, `自己会话的图应 200，实际 ${mine.status}`);

  const owners = await get(`/api/attachment?path=${encodeURIComponent(ownersFile)}`, guestCookie);
  assert.equal(owners.status, 403, `主人会话的图应 403，实际 ${owners.status}`);

  // 主人两条都能取（行为不变）
  const ownerMine = await get(`/api/attachment?path=${encodeURIComponent(mineFile)}`);
  const ownerOwners = await get(`/api/attachment?path=${encodeURIComponent(ownersFile)}`);
  assert.equal(ownerMine.status, 200);
  assert.equal(ownerOwners.status, 200);
});

test("r3-M1：访客在对话里打一行 screenshot <根外真实路径> 也拿不到（自选白名单不算数）", async () => {
  // 根外路径**真实存在**（realpath 能过），而且被写成"引用行"（parseImageRefs 不校验根 → 会进 ownedRefs）；
  // 唯一能挡住它的就是"根交集"这一条 —— 所以下面那条活性验证是有效的。
  const state = await getSession(AGENT, guestSessionId);
  state.session.sessionManager.appendMessage({
    role: "user", content: [{ type: "text", text: `screenshot ${escapePath}` }], timestamp: Date.now(),
  });
  const { findSessionFile } = await import("../src/agent-host.ts");
  for (let i = 0; i < 100; i += 1) {
    if (await findSessionFile(AGENT, guestSessionId) !== undefined) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const response = await get(`/api/attachment?path=${encodeURIComponent(escapePath)}`, guestCookie);
  assert.equal(response.status, 403, `根外路径不该被放行（实际 ${response.status}）`);

  // 对照：同一形态的路径放在**已授权的根内**、且被自己会话引用 → 放行
  const inside = join(projectDir, "shots", "escape.png");
  state.session.sessionManager.appendMessage({
    role: "user", content: [{ type: "text", text: `screenshot ${inside}` }], timestamp: Date.now(),
  });
  await new Promise((r) => setTimeout(r, 100));
  const allowed = await get(`/api/attachment?path=${encodeURIComponent(inside)}`, guestCookie);
  assert.equal(allowed.status, 200, `根内且被引用应放行（实际 ${allowed.status}）`);
});

test("r2-M6：访客拿一个完全无关的路径 → 403（不能凭路径任意取）", async () => {
  const response = await get(`/api/attachment?path=${encodeURIComponent(join(home, "config", "models.json"))}`, guestCookie);
  assert.equal(response.status, 403);
});
