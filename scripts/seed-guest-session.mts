#!/usr/bin/env node
// 访客会话种子（优化 #117 · Task 0030）：给隔离开发家目录种 1 条访客会话。
//
//   node --experimental-strip-types scripts/seed-guest-session.mts --home ~/.lifeos-dev/<task>
//   （worktree:devhome 会自动调用；手动跑要带 LIFEOS_HOME 或 --home）
//
// 为什么走域函数而不是手写 SQL/JSON（同一样东西只有一个源头）：
// - 邀请码：`src/guest/invites.ts` 的 `createInvite`（唯一写入口）；
// - 访客用户：`src/guest/users.ts` 的 `registerGuestUser`；
// - guest_sessions 索引行：`src/guest/sessions.ts` 的 `insertLink`（本任务给它加了 export——
//   它是唯一写入口，原来只是没被模块外用过）；
// - JSONL 会话文件：形状与 `scripts/seed-dev-home.mjs` 的 `seedSession` 同源（docs/session-format.md v3），
//   并带 `GUEST_SESSION_ENTRY` custom 标记（与 `createGuestSession` 运行时写的标记一致）。
//
// 幂等：邀请码按固定 note 找回、用户按 (inviteId, username) 找回、会话固定 id 先删同名文件、
// link 按 sessionId 先查——跑两次不产生第二份。
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInvite, listInvites } from "../src/guest/invites.ts";
import { findUserByUsername, registerGuestUser } from "../src/guest/users.ts";
import { GUEST_SESSION_ENTRY, insertLink, readGuestSessionLink } from "../src/guest/sessions.ts";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const envHome = process.env.LIFEOS_HOME?.trim() || undefined;
const homeArg = flag("home")?.trim();
const home = resolve(homeArg ?? envHome ?? "");
const real = resolve(join(homedir(), ".lifeos"));
if (home === "" || home === "/" || home === real || home.startsWith(real + "/") || !home.includes(".lifeos-dev")) {
  throw new Error(`LIFEOS_HOME 只认 ~/.lifeos-dev/<task> 形态，拒绝：${home || "(空)"}`);
}

// 种子参数（固定值 = 幂等的另一半；换值会造出第二套，不要改）。
const AGENT = "lifeosagent";
const PROJECT = "workspace";
const SEED_NOTE = "devhome 种子邀请码（worktree:devhome）";
const USERNAME = "seed-guest";
const EMAIL = "seed-guest@devhome.local";
const SESSION_ID = "5eed0000-0004-4000-8000-000000000ea5";

// 1) 邀请码：按 note 找回，没有才建（scope 固定 lifeosagent/workspace —— devhome 的 install 默认集）。
let invite = listInvites().find((item) => item.note === SEED_NOTE);
if (invite === undefined) {
  const created = createInvite({
    note: SEED_NOTE,
    role: "viewer",
    allowed: [{ agentId: AGENT, projectId: PROJECT }],
  });
  if (!("code" in created)) throw new Error(`createInvite 失败：${JSON.stringify(created)}`);
  invite = created;
  console.log(`邀请码已建：${invite.id}`);
}

// 2) 访客用户：按 (inviteId, username) 找回，没有才注册。
let user = findUserByUsername(invite.id, USERNAME);
if (user === undefined) {
  const registered = await registerGuestUser(invite, { username: USERNAME, email: EMAIL });
  if (!("user" in registered)) throw new Error(`registerGuestUser 失败：${JSON.stringify(registered)}`);
  user = registered.user;
}

// 3) guest_sessions 索引行：按 sessionId 先查，没有才插（insertLink 是唯一写入口）。
if (readGuestSessionLink(SESSION_ID) === undefined) {
  const at = new Date().toISOString();
  insertLink({
    sessionId: SESSION_ID,
    userId: user.id,
    inviteId: invite.id,
    agentId: AGENT,
    projectId: PROJECT,
    ownerPrincipal: `user:${user.id}`,
    createdAt: at,
    lastActiveAt: at,
  });
}

// 4) JSONL 会话文件：与 seedSession 同形状（session → session_info → custom 标记 → user 轮）。
//    固定 id + 已存在即跳过 = 重复执行只余一条。
const manifestPath = join(home, "projects", PROJECT, "project.json");
if (!existsSync(manifestPath)) throw new Error(`家目录里没有项目「${PROJECT}」：${manifestPath}（先 install）`);
const sessionsDir = join(home, "agents", AGENT, "projects", PROJECT, "sessions");
mkdirSync(sessionsDir, { recursive: true });
const alreadyFile = readdirSync(sessionsDir).find((name) => name.endsWith(`_${SESSION_ID}.jsonl`));
if (alreadyFile !== undefined) {
  console.log(`访客会话已种子（${alreadyFile}），跳过`);
} else {
  const at = Date.now();
  let seq = 0;
  let parentId: string | null = null;
  const lines: string[] = [];
  const id = () => (0x10000000 + (seq += 1)).toString(16);
  const push = (entry: { id?: string }) => {
    lines.push(JSON.stringify(entry));
    if (entry.id !== undefined) parentId = entry.id;
  };
  push({ type: "session", version: 3, id: SESSION_ID, timestamp: new Date(at).toISOString(), cwd: manifestPath.replace(/\/project\.json$/, "") });
  push({ type: "session_info", id: id(), timestamp: new Date(at).toISOString(), name: "访客种子会话（devhome 夹具）" });
  push({
    type: "custom", id: id(), timestamp: new Date(at).toISOString(),
    customType: GUEST_SESSION_ENTRY, data: { inviteId: invite.id, userId: user.id },
  });
  push({
    type: "message", id: id(), timestamp: new Date(at).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "访客种子消息（devhome 夹具：一条带用户消息的访客会话）" }], timestamp: at },
  });
  const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
  const file = join(sessionsDir, `${stamp}_${SESSION_ID}.jsonl`);
  writeFileSync(file, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  console.log(`访客会话已写入：${file}`);
}
