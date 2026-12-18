// 访客域单元测试（M1）：纯判定 + 库层。不起服务，不调模型，不碰真实家目录（testing 2.1）。
//
// 覆盖：
// - 邀请码：12 位/字符表/四态判定（fresh/expired/revoked/exhausted）；
// - scope：解析（含路径穿越）与放行矩阵（收窄方向只有一个）；
// - 用户：归一化唯一（大小写）、码内唯一、maxUses、pending；
// - token：到期取早、撤销、过期；
// - 登录码：一次性、5 次失败锁定、过期；
// - 限流：窗口与第 N+1 次；
// - 库：0600 / state/AGENTS.md / 表齐全 / 同路径复用连接。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeGuestDb, guestDbPath, openGuestDb } from "../src/guest/db.ts";
import { isGuestError } from "../src/guest/errors.ts";
import {
  INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH, createInvite, inviteProblem, newInviteCode,
  readInvite, readInviteByCode, revokeInvite, rotateInvite, unrevokeInvite, updateInvite,
} from "../src/guest/invites.ts";
import { isScopeAllowed, parseScope, parseScopes } from "../src/guest/scope.ts";
import { findRoomMemberForRelogin, registerGuestUser, setUserStatus, findUserByLogin, updateUserEmail, usernameProblem, emailProblem } from "../src/guest/users.ts";
import { issueToken, revokeToken, tokenExpiry, verifyToken } from "../src/guest/tokens.ts";
import { issueLoginCode, verifyLoginCode } from "../src/guest/login-codes.ts";
import { consumeRateLimit, resetRateLimits } from "../src/guest/rate-limit.ts";
import { statusProblem } from "../src/guest/auth.ts";

const scope = { agentId: "lifeosagent", projectId: "workspace" };

beforeEach(async () => {
  process.env.LIFEOS_HOME = await mkdtemp(join(tmpdir(), "lifeos-guest-unit-"));
  resetRateLimits();
});
after(() => { closeGuestDb(); });

const makeInvite = (over = {}) => {
  const created = createInvite({ allowed: [scope], ...over });
  assert.equal(typeof created.id, "string", `建码失败：${JSON.stringify(created)}`);
  return created;
};
const makeUser = async (invite, over = {}) => {
  const result = await registerGuestUser(invite, { username: "访客甲", email: "a@example.com", ...over });
  assert.equal(typeof result.user?.id, "string", `注册失败：${JSON.stringify(result)}`);
  return result;
};

test("邀请码：12 位、字符表内、不含易混字符", async () => {
  for (let i = 0; i < 200; i += 1) {
    const code = newInviteCode();
    assert.equal(code.length, INVITE_CODE_LENGTH);
    for (const char of code) assert.ok(INVITE_CODE_ALPHABET.includes(char), `越界字符 ${char} in ${code}`);
    for (const bad of ["I", "L", "O", "U", "0", "1"]) assert.ok(!code.includes(bad), `${code} 含易混字符 ${bad}`);
  }
});

test("邀请码四态：可用 / 过期 / 撤销 / 次数用尽", async () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  const base = { id: "gi-1", code: "AAAAAAAAAAAA", allowed: [scope], readOnly: true, autoReply: false, requireApproval: false, expiresAt: "2026-12-10T00:00:00.000Z", uses: 0, createdAt: "2026-12-09T00:00:00.000Z" };
  assert.equal(inviteProblem(base, now), undefined);
  assert.equal(inviteProblem({ ...base, expiresAt: "2026-12-08T00:00:00.000Z" }, now), "expired");
  assert.equal(inviteProblem({ ...base, revokedAt: "2026-12-09T01:00:00.000Z" }, now), "revoked");
  assert.equal(inviteProblem({ ...base, maxUses: 1, uses: 1 }, now), "exhausted");
  assert.equal(inviteProblem({ ...base, maxUses: 2, uses: 1 }, now), undefined);
});

test("scope 解析：缺字段 / 路径穿越 / 非法 featureId / 非法 taskId 都拒绝", async () => {
  assert.deepEqual(parseScope(scope), scope);
  assert.deepEqual(parseScope({ ...scope, featureId: "f-abc", taskId: "0006" }), { ...scope, featureId: "f-abc", taskId: "0006" });
  assert.equal(parseScope(undefined), undefined);
  assert.equal(parseScope({ projectId: "workspace" }), undefined);
  assert.equal(parseScope({ ...scope, agentId: "../etc" }), undefined);
  assert.equal(parseScope({ ...scope, projectId: ".." }), undefined);
  assert.equal(parseScope({ ...scope, featureId: "f-..x" }), undefined);
  assert.equal(parseScope({ ...scope, taskId: "6" }), undefined);
  assert.equal(parseScopes([scope, { agentId: "x" }]), undefined, "任一条坏 → 整体拒绝");
  assert.deepEqual(parseScopes([]), []);
});

test("scope 放行矩阵：邀请码只能收窄，不能扩", async () => {
  const onlyDefault = [scope];
  assert.equal(isScopeAllowed(onlyDefault, scope), true);
  assert.equal(isScopeAllowed(onlyDefault, { ...scope, featureId: "f-default" }), true, "显式 f-default 等价于默认 task");
  assert.equal(isScopeAllowed(onlyDefault, { ...scope, featureId: "f-k8m2vx4qa9bd" }), false, "默认条目不能开别的 feature");
  assert.equal(isScopeAllowed(onlyDefault, { agentId: "other", projectId: "workspace" }), false);
  assert.equal(isScopeAllowed(onlyDefault, { agentId: "lifeosagent", projectId: "other" }), false);

  const withFeature = [{ ...scope, featureId: "f-k8m2vx4qa9bd" }];
  assert.equal(isScopeAllowed(withFeature, { ...scope, featureId: "f-k8m2vx4qa9bd", taskId: "0001" }), true);
  assert.equal(isScopeAllowed(withFeature, { ...scope, featureId: "f-k8m2vx4qa9bd", taskId: "0002" }), true, "条目没限定 task → feature 内任一 task");
  assert.equal(isScopeAllowed(withFeature, { ...scope, featureId: "f-other" }), false);
  assert.equal(isScopeAllowed(withFeature, scope), false, "限定 feature 的条目不放行默认 task");

  const withTask = [{ ...scope, featureId: "f-k8m2vx4qa9bd", taskId: "0001" }];
  assert.equal(isScopeAllowed(withTask, { ...scope, featureId: "f-k8m2vx4qa9bd", taskId: "0001" }), true);
  assert.equal(isScopeAllowed(withTask, { ...scope, featureId: "f-k8m2vx4qa9bd", taskId: "0002" }), false);
});

test("用户：码内唯一（大小写不敏感）、不同码可同名", async () => {
  const invite = makeInvite();
  await makeUser(invite);
  const sameName = await registerGuestUser(invite, { username: "访客甲", email: "b@example.com" });
  assert.equal(sameName.code, "user_exists");
  const sameNameCase = await registerGuestUser(invite, { username: "  访客甲 ", email: "c@example.com" });
  assert.equal(sameNameCase.code, "user_exists", "trim + 小写后同名");
  const sameEmail = await registerGuestUser(invite, { username: "访客乙", email: "A@Example.COM" });
  assert.equal(sameEmail.code, "user_exists", "邮箱归一化后同值");

  const otherInvite = makeInvite();
  const other = await registerGuestUser(otherInvite, { username: "访客甲", email: "a@example.com" });
  assert.equal(typeof other.user?.id, "string", "不同邀请码下允许同名同邮箱");
});

test("用户：注册即 active；requireApproval → pending；pending 被状态闸门挡住", async () => {
  const open = makeInvite();
  const active = (await makeUser(open)).user;
  assert.equal(active.status, "active");
  assert.equal(statusProblem(active), undefined);

  const gated = makeInvite({ requireApproval: true });
  const pending = (await makeUser(gated, { username: "待批", email: "p@example.com" })).user;
  assert.equal(pending.status, "pending");
  assert.equal(statusProblem(pending)?.code, "user_pending");
});

test("用户：禁用即时（D3：吊销 token，恢复后要重新登录）", async () => {
  const invite = makeInvite();
  const { user } = await makeUser(invite);
  const issued = issueToken(user, invite);
  assert.equal(statusProblem(user), undefined);

  const disabled = setUserStatus(user.id, "disabled");
  assert.equal(disabled.status, "disabled");
  // D3 起禁用会**吊销** token（同一事务），所以这里拿到的是错误而不是"带 disabled 状态的用户"
  const afterDisable = verifyToken(issued.token);
  assert.equal(afterDisable.code, "user_disabled", "语义上要说清是「被禁用」，不是「登录过期」");

  const enabled = setUserStatus(user.id, "active");
  assert.equal(enabled.status, "active");
  assert.equal(verifyToken(issued.token).code, "invalid_credentials", "恢复不复活旧 token：要主人生成新登录码");
  // 新 token 立刻可用
  const fresh = issueToken(user, invite);
  assert.equal(verifyToken(fresh.token).user?.id, user.id);
});

test("用户：邮箱格式/唯一校验，改完登录用新邮箱", async () => {
  assert.equal(emailProblem("nope"), "邮箱格式不正确");
  assert.equal(emailProblem(""), "邮箱不能为空");
  assert.equal(emailProblem("a@b.co"), undefined);
  assert.equal(usernameProblem("  "), "用户名不能为空");
  assert.equal(usernameProblem("a".repeat(33)), "用户名最多 32 个字符");

  const invite = makeInvite();
  const { user } = await makeUser(invite);
  await makeUser(invite, { username: "访客乙", email: "b@example.com" });
  assert.equal(updateUserEmail(user.id, "b@example.com").code, "user_exists");
  const updated = updateUserEmail(user.id, "New@Example.com");
  assert.equal(updated.email, "New@Example.com");
  assert.equal(findUserByLogin(invite.id, "访客甲", "new@example.com")?.id, user.id, "登录匹配归一化后的新邮箱");
  assert.equal(findUserByLogin(invite.id, "访客甲", "a@example.com"), undefined, "旧邮箱不再匹配");
});

test("邀请码 maxUses 用尽 → 注册被拒（invite_invalid）", async () => {
  const invite = makeInvite({ maxUses: 1 });
  await makeUser(invite);
  const second = await registerGuestUser(invite, { username: "第二人", email: "2@example.com" });
  assert.equal(second.code, "invite_invalid");
});

test("轮换/撤销/恢复：旧码立刻失效，撤销后可恢复", async () => {
  const invite = makeInvite();
  const rotated = rotateInvite(invite.id);
  assert.notEqual(rotated.code, invite.code);
  assert.equal(readInviteByCode(invite.code), undefined, "旧 code 查不到");
  assert.equal(readInviteByCode(rotated.code)?.id, invite.id);

  const revoked = revokeInvite(invite.id);
  assert.equal(inviteProblem(revoked), "revoked");
  const restored = unrevokeInvite(invite.id);
  assert.equal(inviteProblem(restored), undefined);
});

// #125：rotate 对房间码设拦（一房一条未撤销房码不变量）。原地换 code 会留下未撤销旧行，
// latestRoomInvite 只取最新一条 → 两条活码并存。房间轮换唯一实现在 rooms/share.ts（撤旧建新）。
test("轮换设拦：房间码 rotate 被拒（400 invalid_request），code/rotated_at 无副作用", async () => {
  const roomInvite = createInvite({ roomId: "room-x", allowed: [] });
  assert.equal("code" in roomInvite, true, `建房间码失败：${JSON.stringify(roomInvite)}`);
  const before = readInviteByCode(roomInvite.code);
  assert.ok(before, "房间码应能按 code 读到");
  assert.equal(before.rotatedAt, undefined, "前置：房间码尚未轮换过");

  const result = rotateInvite(roomInvite.id);
  assert.equal(isGuestError(result), true, "房间码 rotate 应返回 GuestError");
  if (!isGuestError(result)) return;
  assert.equal(result.status, 400);
  assert.equal(result.code, "invalid_request");
  assert.ok(result.message.includes("分享卡片"), `文案应指向正确入口：${result.message}`);

  // 失败无副作用：检查在任何 UPDATE 之前 → 逐字段断言 code / rotatedAt 都没变。
  const after = readInviteByCode(roomInvite.code);
  assert.ok(after, "失败后房间码仍按原 code 可读（code 未被换掉）");
  assert.equal(after.code, before.code);
  assert.equal(after.rotatedAt, before.rotatedAt);
  assert.equal(after.id, before.id);
});

test("轮换设拦：普通码 rotate 正常（原地换码，rotated_at 写入）", async () => {
  const invite = makeInvite();
  assert.equal(invite.rotatedAt, undefined, "前置：新码未轮换过");
  const rotated = rotateInvite(invite.id);
  assert.equal(isGuestError(rotated), false, "普通码 rotate 不受房间码设拦影响");
  if (isGuestError(rotated)) return;
  assert.notEqual(rotated.code, invite.code, "原地换 code");
  assert.ok(rotated.rotatedAt, "rotated_at 应被写入");
  assert.equal(Number.isNaN(Date.parse(rotated.rotatedAt)), false, "rotated_at 是 ISO 时间");
  assert.equal(readInviteByCode(invite.code), undefined, "旧 code 查不到");
  assert.equal(readInviteByCode(rotated.code)?.id, invite.id, "新 code 可查到同一条");
});

test("token：到期取早（30 天 vs 邀请码到期）", async () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  const soon = { ...makeInvite({ expiresAt: "2026-12-10T00:00:00.000Z" }) };
  assert.equal(tokenExpiry(now, soon), "2026-12-10T00:00:00.000Z", "邀请码更早 → 用邀请码");
  const far = makeInvite({ expiresAt: "2027-12-10T00:00:00.000Z" });
  assert.equal(tokenExpiry(now, far), new Date(now.getTime() + 30 * 86400_000).toISOString(), "30 天更早 → 用 30 天");
});

test("token：撤销后失效；过期后失效", async () => {
  const invite = makeInvite();
  const { user } = await makeUser(invite);
  const issued = issueToken(user, invite);
  assert.equal(verifyToken(issued.token).user?.id, user.id);
  revokeToken(issued.token);
  assert.equal(verifyToken(issued.token).code, "invalid_credentials");

  const later = issueToken(user, invite);
  const afterExpiry = new Date(Date.parse(later.expiresAt) + 1000);
  assert.equal(verifyToken(later.token, afterExpiry).code, "invalid_credentials", "自己的 expires_at 过去即失效");
  assert.equal(verifyToken("not-a-token").code, "invalid_credentials");
});

test("登录码：一次性、错码计数、5 次锁定、过期", async () => {
  const invite = makeInvite();
  const { user } = await makeUser(invite);

  const issued = issueLoginCode(user.id);
  assert.match(issued.code, /^\d{6}$/);
  assert.equal(verifyLoginCode(user.id, issued.code), true);
  assert.equal(verifyLoginCode(user.id, issued.code), "invalid", "用过即废（一次性）");

  const second = issueLoginCode(user.id);
  const wrong = second.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 4; i += 1) assert.equal(verifyLoginCode(user.id, wrong), "invalid", `第 ${i + 1} 次错码`);
  assert.equal(verifyLoginCode(user.id, wrong), "locked", "第 5 次失败后锁定");
  assert.equal(verifyLoginCode(user.id, second.code), "locked", "锁定时正确码也不放行");
  assert.equal(verifyLoginCode(user.id, second.code, new Date(Date.now() + 11 * 60 * 1000)), "locked", "锁定不随时间自动解除（该码到期即作废）");

  const expired = issueLoginCode(user.id, new Date(Date.now() - 11 * 60 * 1000));
  assert.equal(verifyLoginCode(user.id, expired.code), "expired");
});

test("限流：10 次/10 分钟，第 11 次被挡；窗口滑过后恢复", async () => {
  const config = { windowMs: 10 * 60 * 1000, max: 10 };
  const t0 = 1_000_000_000_000;
  for (let i = 0; i < 10; i += 1) assert.equal(consumeRateLimit("k", config, t0 + i).allowed, true);
  const blocked = consumeRateLimit("k", config, t0 + 100);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= config.windowMs);
  assert.equal(consumeRateLimit("k", config, t0 + config.windowMs + 1).allowed, true, "窗口滑过后恢复");
  assert.equal(consumeRateLimit("other", config, t0).allowed, true, "键不同不互相影响");
});

test("库：0600、state/AGENTS.md 存在、表齐全、同路径复用连接", async () => {
  const db = openGuestDb();
  assert.equal(openGuestDb(), db, "同路径返回同一个连接");
  const info = await stat(guestDbPath());
  assert.equal(info.mode & 0o777, 0o600, "库文件必须 0600");
  const note = await readFile(join(process.env.LIFEOS_HOME, "state", "AGENTS.md"), "utf8");
  assert.match(note, /guest\.db/, "运行目录说明文件要写到访客库");
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
  for (const table of ["guest_audit", "guest_invites", "guest_login_codes", "guest_replies", "guest_sessions", "guest_tokens", "guest_users"]) {
    assert.ok(tables.includes(table), `缺表 ${table}（有：${tables.join(",")}）`);
  }
});

// —— 房间邀请码（R2-2 · 0033）——

test("容器（Task 0055）：allowed+rooms 可并存；只 rooms / 只 allowed 都可；都空 → 400", async () => {
  // 都空：拒绝（空券无处可去）
  const plainEmpty = createInvite({ allowed: [] });
  assert.equal(plainEmpty.code, "invalid_request", "都空仍是 400");
  // 互斥**已取消**：roomId + allowed 同给 → 建成功，两者都保留
  const both = createInvite({ allowed: [scope], roomId: "room-x" });
  assert.equal(typeof both.code, "string", `allowed+roomId 应建成功：${JSON.stringify(both)}`);
  assert.deepEqual(both.allowed, [scope], "allowed 保留");
  assert.deepEqual(both.rooms, [{ roomId: "room-x" }], "roomId 折进 rooms");
  // 只 rooms（allowed=[]）合法；读回 rooms + 派生 roomId
  const roomInvite = createInvite({ allowed: [], roomId: "room-x" });
  assert.equal(typeof roomInvite.code, "string", `房间码应建成功：${JSON.stringify(roomInvite)}`);
  assert.equal(roomInvite.roomId, "room-x");
  assert.deepEqual(roomInvite.allowed, []);
  const reread = readInviteByCode(roomInvite.code);
  assert.deepEqual(reread?.rooms, [{ roomId: "room-x" }], "rooms 能从库里读回");
  assert.equal(reread?.roomId, "room-x", "派生 roomId 与 rooms[0] 一致");
});

test("容器：PATCH 可改 allowed（不再互斥），且 rooms 并存时 allowed=[] 仍合法", async () => {
  const roomInvite = createInvite({ allowed: [], roomId: "room-y" });
  const patched = updateInvite(roomInvite.id, { allowed: [scope] });
  assert.ok(!("code" in patched && typeof patched.code === "string" && patched.status !== undefined), "PATCH allowed 应成功");
  assert.deepEqual(patched.allowed, [scope], "allowed 已改");
  assert.deepEqual(patched.rooms, [{ roomId: "room-y" }], "rooms 不被 PATCH allowed 清掉");
  // 改回空 allowed 也合法（rooms 还在 → 仍是有效容器）
  const back = updateInvite(roomInvite.id, { allowed: [] });
  assert.deepEqual(back.allowed, []);
  assert.deepEqual(back.rooms, [{ roomId: "room-y" }]);
  // 但把最后一个容器也清掉 → 400（空券）
  const emptied = updateInvite(roomInvite.id, { allowed: [], rooms: [] });
  assert.equal(emptied.code, "invalid_request", "都清空必须拒绝");
});

test("房间码：unrevoke 保留 roomId（行映射一致）", async () => {
  const roomInvite = createInvite({ allowed: [], roomId: "room-z" });
  revokeInvite(roomInvite.id);
  const revived = unrevokeInvite(roomInvite.id);
  assert.equal(revived.roomId, "room-z", "恢复后 roomId 不能丢");
});

test("迁移：存量库打开后 room_id 列与索引补齐且幂等；rooms 不设指针列（单一事实源）", async () => {
  const db = openGuestDb();
  const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  assert.ok(columnsOf("guest_invites").includes("room_id"), "guest_invites.room_id 应在");
  assert.ok(!columnsOf("rooms").includes("join_code_id"), "rooms 不应设指针列（「当前有效链接」由 room_id+revoked_at 派生，architect 2026-12-14 拍板）");
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((row) => row.name);
  assert.ok(indexes.includes("idx_guest_invites_room"), "guest_invites(room_id) 索引应在");
  // 幂等：关了再开，列不重复
  closeGuestDb();
  const db2 = openGuestDb();
  const roomCols = db2.prepare("PRAGMA table_info(guest_invites)").all().filter((row) => row.name === "room_id");
  assert.equal(roomCols.length, 1, "room_id 只出现一次");
});

test("成员写入唯一入口 upsertMember：重复调用幂等（不报错、不重复行）；createRoom 走同一入口", async () => {
  const { createRoom, upsertMember, readRoom } = await import("../src/rooms/store.ts");
  const created = await createRoom({ title: "幂等房", agentIds: [], ownerUserId: "owner-1" });
  assert.ok(created.ok, `建房应成功：${JSON.stringify(created)}`);
  const roomId = created.room.id;
  upsertMember({ roomId, principalType: "user", principalId: "user-9", role: "member" });
  upsertMember({ roomId, principalType: "user", principalId: "user-9", role: "member" });
  const db = openGuestDb();
  const rows = db.prepare("SELECT * FROM room_members WHERE room_id = ? AND principal_type = 'user' AND principal_id = 'user-9'").all(roomId);
  assert.equal(rows.length, 1, "重复 upsert 不产生第二行");
  assert.equal(rows[0].role, "member");
  assert.equal(readRoom(roomId).members.filter((m) => m.principalType === "agent").length, 0, "纯人房无 agent 成员");
  assert.ok(readRoom(roomId).members.some((m) => m.principalType === "user" && m.principalId === "owner-1" && m.role === "owner"), "owner 仍由 createRoom 写入（同一入口）");
});

test("房间码注册即入房（同一事务）；同房间码再注册 → 409 新文案；room_members 不重复", async () => {
  const { createRoom } = await import("../src/rooms/store.ts");
  const created = await createRoom({ title: "入房测试房", agentIds: [], ownerUserId: "owner-1" });
  const roomId = created.room.id;
  const roomInvite = createInvite({ allowed: [], roomId });
  const first = await registerGuestUser(roomInvite, { username: "小明", email: "ming@example.com" });
  assert.ok(!("code" in first), `首次注册应成功：${JSON.stringify(first)}`);
  const db = openGuestDb();
  const member = db.prepare("SELECT * FROM room_members WHERE room_id = ? AND principal_type = 'user' AND principal_id = ?").get(roomId, first.user.id);
  assert.ok(member !== undefined, "room_members 应有该用户");
  assert.equal(member.role, "member");
  const second = await registerGuestUser(roomInvite, { username: "小明", email: "ming@example.com" });
  assert.equal(second.code, "user_exists");
  assert.equal(second.status, 409);
  assert.match(second.message, /登录码/, "409 文案要指去登录（不假装成功）");
  const count = db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_id = ?").get(roomId, first.user.id);
  assert.equal(count.n, 1, "room_members 无重复行");
});

test("findRoomMemberForRelogin（P0-2 判据）：active 成员放行；disabled/pending 拦下但给可行动文案；非成员/普通码不命中", async () => {
  const { createRoom } = await import("../src/rooms/store.ts");
  const created = await createRoom({ title: "借道房", agentIds: [], ownerUserId: "owner-1" });
  const roomInvite = createInvite({ allowed: [], roomId: created.room.id });
  const reg = await registerGuestUser(roomInvite, { username: "阿黄", email: "huang@example.com" });
  assert.ok(!("code" in reg), "注册应成功");
  assert.equal(findRoomMemberForRelogin(roomInvite, "阿黄", "huang@example.com")?.user.id, reg.user.id, "active 成员放行");
  setUserStatus(reg.user.id, "disabled");
  const blocked = findRoomMemberForRelogin(roomInvite, "阿黄", "huang@example.com");
  assert.ok(blocked !== undefined && blocked.allowed === false, "disabled 成员命中但不放行（调用方给 403 文案）");
  setUserStatus(reg.user.id, "active");
  openGuestDb().prepare("UPDATE guest_users SET status = 'pending' WHERE id = ?").run(reg.user.id);
  const pending = findRoomMemberForRelogin(roomInvite, "阿黄", "huang@example.com");
  assert.ok(pending !== undefined && pending.allowed === false, "pending 成员命中但不放行");
  openGuestDb().prepare("UPDATE guest_users SET status = 'active' WHERE id = ?").run(reg.user.id);
  assert.equal(findRoomMemberForRelogin(roomInvite, "路人甲", "other@example.com"), undefined, "非成员不命中");
  const plain = createInvite({ allowed: [scope] });
  const plainUser = await registerGuestUser(plain, { username: "普通码用户", email: "p@example.com" });
  assert.ok(!("code" in plainUser));
  assert.equal(findRoomMemberForRelogin(plain, "普通码用户", "p@example.com"), undefined, "普通码不借道");
});

test("借道登录的 token：显式 override 30 天（码过期时 tokenExpiry 会签出即过期的假放行）", async () => {
  const { createRoom } = await import("../src/rooms/store.ts");
  const { issueToken, verifyToken } = await import("../src/guest/tokens.ts");
  const created = await createRoom({ title: "借道 token 房", agentIds: [], ownerUserId: "owner-1" });
  const roomInvite = createInvite({ allowed: [], roomId: created.room.id });
  const reg = await registerGuestUser(roomInvite, { username: "借道人", email: "jd@example.com" });
  assert.ok(!("code" in reg), "注册应成功");
  // 把码的到期改到过去（模拟过期；注册已经完成，不再受码可用性约束）
  openGuestDb().prepare("UPDATE guest_invites SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 60 * 1000).toISOString(), roomInvite.id);
  const expired = readInviteByCode(roomInvite.code);
  assert.ok(expired !== undefined);
  const override = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const issued = issueToken(reg.user, expired, new Date(), override);
  assert.equal(issued.expiresAt, override, "override 生效（不取已过期的码到期）");
  const verdict = verifyToken(issued.token);
  assert.ok(!("code" in verdict), `借道签出的 token 必须真的可用：${JSON.stringify(verdict)}`);
});

// ── 0071：邀请码 name（可选组名） ─────────────────────────────────────────

test("0071-A3：name 全链路 —— 创建/读回/改名/清空（null 与空串同义）", () => {
  const created = createInvite({ allowed: [{ agentId: "a", projectId: "p" }], name: "  产品组  " });
  assert.equal(created.name, "产品组", "创建时 trim");
  assert.equal(readInvite(created.id)?.name, "产品组", "读回一致（inviteFromRow）");

  const renamed = updateInvite(created.id, { name: "设计组" });
  assert.equal(renamed.name, "设计组");
  assert.equal(readInvite(created.id)?.name, "设计组", "UPDATE 落库");

  const cleared = updateInvite(created.id, { name: null });
  assert.equal(cleared.name, undefined, "null = 清除");
  assert.equal(readInvite(created.id)?.name, undefined, "清除后读回无该键");

  const emptied = updateInvite(created.id, { name: "" });
  assert.equal(emptied.name, undefined, "空串 = 清除（与 null 同义）");

  const tooLong = updateInvite(created.id, { name: "x".repeat(201) });
  assert.equal(tooLong.code, "invalid_request", "长度沿用 MAX_NOTE（不新造数字）");
});

test("0071-A3：unrevoke 保留 name（手工重建对象最容易漏的一处）", () => {
  const created = createInvite({ allowed: [{ agentId: "a", projectId: "p" }], name: "保留组" });
  revokeInvite(created.id);
  const revived = unrevokeInvite(created.id);
  assert.equal(revived.name, "保留组", "恢复后 name 不能丢");
});

test("0071-A3：迁移幂等 —— guest_invites.name 列存在且只一次；不 backfill", () => {
  const db = openGuestDb();
  const nameCols = db.prepare("PRAGMA table_info(guest_invites)").all().filter((row) => row.name === "name");
  assert.equal(nameCols.length, 1, "name 列只出现一次");
  closeGuestDb();
  const db2 = openGuestDb();
  const again = db2.prepare("PRAGMA table_info(guest_invites)").all().filter((row) => row.name === "name");
  assert.equal(again.length, 1, "重开库仍只有一列");
  // 不 backfill：name 与 note 互不影响（一个只有 note 的码，name 读出来是 undefined）
  const noteOnly = createInvite({ allowed: [{ agentId: "a", projectId: "p" }], note: "只有备注" });
  assert.equal(readInvite(noteOnly.id)?.name, undefined, "有 note 不代表有 name（不 backfill）");
});
