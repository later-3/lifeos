// 0059 · A3/A4/A5：两件访客工具（同意注册 / 延长 token）与 guest 守卫。
//
// A3/A4 直接调 `tool.execute`（不经模型）；A5 调守卫的**唯一导出入口** `decideToolCall`。
// 隔离：临时家目录（testing 2.1），不碰真实库。
//
// 活性（testing 2.4）：
// - 把 `allowedToolsOf` 的 guest 分支改成返回 `undefined` → A5 的 block 断言必红（已实测）；
// - 把工具里的 `extendUserTokens` 换成"自己算一遍"（第二份实现）→ A4 的结构断言也拦不住字面，
//   但行为断言会因逐条/事务语义差异红；结构断言（两处都调同一函数名）是这条契约的机器判据。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createInvite } from "../src/guest/invites.ts";
import { registerGuestUser, readUser } from "../src/guest/users.ts";
import { hashGuestToken, issueToken } from "../src/guest/tokens.ts";
import { listAudit } from "../src/guest/audit.ts";
import { createAgentTools, LIFEOS_TOOL_NAMES } from "../src/agent-tools.ts";
import { policyOf } from "../src/tool-policy.ts";
import { TOOL_SETS } from "../src/authorize/tool.ts";
import { decideToolCall } from "../src/tool-guard.ts";
import { TURN_ORIGIN_ENTRY } from "../src/turn-origin.ts";

const SCOPE = { agentId: "lifeosagent", projectId: "workspace" };
const DAY_MS = 24 * 60 * 60 * 1000;

let home;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-tools-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
});
after(() => { closeGuestDb(); });

/** 按名字取工具（禁用位置解构：工具集会变，位置不稳——testing 质量规范 §2）。 */
function byName(name) {
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" })
    .find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`工具不存在：${name}`);
  return tool;
}

async function makeUser(invite, username = "访客甲") {
  const result = await registerGuestUser(invite, { username, email: `${username}@example.com` });
  assert.equal(typeof result.user?.id, "string", `注册失败：${JSON.stringify(result)}`);
  return result;
}

const makeInvite = (over = {}) => {
  const created = createInvite({ allowed: [SCOPE], ...over });
  assert.equal(typeof created.id, "string", `建码失败：${JSON.stringify(created)}`);
  return created;
};

// ── A3：同意注册工具 ──────────────────────────────────────────────────

test("A3：lifeos_guest_approve_user 把 pending 用户变 active，并落 user_approved 审计", async () => {
  const invite = makeInvite({ requireApproval: true });
  const { user } = await makeUser(invite);
  assert.equal(user.status, "pending", "夹具造出问题形态：用户是 pending（否则测不到同意注册）");

  const result = await byName("lifeos_guest_approve_user").execute("t-approve", { userId: user.id });
  assert.equal(readUser(user.id)?.status, "active", "工具真的把状态改成 active");
  assert.equal(result.details.status, "active");
  assert.ok(result.content[0].text.includes(user.id));

  const audits = listAudit({ action: "user_approved" });
  assert.equal(audits.length, 1, "与路由同一条审计动作");
  assert.equal(audits[0].userId, user.id);
  assert.equal(audits[0].inviteId, invite.id);

  // 幂等：再调一次不报错、状态仍是 active（approveUser 的既有语义）。
  await byName("lifeos_guest_approve_user").execute("t-approve-2", { userId: user.id });
  assert.equal(readUser(user.id)?.status, "active");
});

test("A3 失败路径：未知 userId → 抛 user_not_found；空 userId → invalid_request", async () => {
  const tool = byName("lifeos_guest_approve_user");
  await tool.execute("t-missing", { userId: "gu-does-not-exist" })
    .then(() => assert.fail("未知用户应失败"), (error) => assert.match(error.message, /^user_not_found: /));
  await tool.execute("t-empty", { userId: "  " })
    .then(() => assert.fail("空 userId 应失败"), (error) => assert.match(error.message, /^invalid_request: /));
});

// ── A4：延长 token 工具（同一实现）────────────────────────────────────

test("A4：lifeos_guest_extend_token 走 extendUserTokens —— 到期 = 原到期 + days，落 token_extended 审计", async () => {
  const invite = makeInvite({ expiresAt: new Date(Date.now() + DAY_MS).toISOString() });
  const { user } = await makeUser(invite);
  const issued = issueToken(user, invite);
  const original = Date.parse(issued.expiresAt);

  const result = await byName("lifeos_guest_extend_token").execute("t-extend", { userId: user.id, days: 4 });
  const expected = new Date(original + 4 * DAY_MS).toISOString();
  assert.equal(result.details.expiresAt, expected, "与原到期 + 4 天逐字一致（共享函数的规则）");
  assert.equal(result.details.previousExpiresAt, issued.expiresAt);
  assert.equal(result.details.tokens, 1);

  const row = openGuestDb().prepare("SELECT expires_at FROM guest_tokens WHERE token_hash = ?").get(hashGuestToken(issued.token));
  assert.equal(row.expires_at, expected, "库里的到期就是工具回报的到期（不是只算不写）");

  const audits = listAudit({ action: "token_extended" });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].userId, user.id);
  assert.equal(audits[0].detail, "days=4");
  assert.ok(!JSON.stringify(audits[0]).includes(issued.token), "审计不写 token");
});

test("A4 结构：接口与工具都调同一个导出名 extendUserTokens（不是第二份实现）", async () => {
  const routes = await readFile(join(process.cwd(), "src", "guest", "routes.ts"), "utf8");
  const tools = await readFile(join(process.cwd(), "src", "agent-tools.ts"), "utf8");
  assert.ok(/extendUserTokens\(/.test(routes), "路由必须调共享函数 extendUserTokens");
  assert.ok(/extendUserTokens\(/.test(tools), "工具必须调共享函数 extendUserTokens");
  // 第二份实现的形状：工具里自己算 `+ days * 86400000` 或直接 UPDATE guest_tokens。
  assert.ok(!/UPDATE\s+guest_tokens/i.test(tools), "工具里不得直接改库（唯一实现只在 tokens.ts）");
});

test("A4 失败路径：days 非法 → invalid_request；无有效 token → token_not_found", async () => {
  const invite = makeInvite();
  const { user } = await makeUser(invite);
  const tool = byName("lifeos_guest_extend_token");

  await tool.execute("t-bad-days", { userId: user.id, days: 0 })
    .then(() => assert.fail("days=0 应失败"), (error) => assert.match(error.message, /^invalid_request: /));

  // 没有任何有效 token（刚注册没签发）→ 明确错误，不静默成功。
  await tool.execute("t-no-token", { userId: user.id, days: 4 })
    .then(() => assert.fail("没有效 token 应失败"), (error) => assert.match(error.message, /^token_not_found: /));
});

// ── 策略表 / 注册面 ──────────────────────────────────────────────────

test("两个工具都注册且策略表为 all（普通 Agent 默认可用，管理员也行）", () => {
  const names = createAgentTools({ agentId: "coder", projectId: "lifeos" }).map((tool) => tool.name);
  for (const name of ["lifeos_guest_approve_user", "lifeos_guest_extend_token"]) {
    assert.ok(names.includes(name), `coder 的工具集应含 ${name}`);
    assert.ok(LIFEOS_TOOL_NAMES.includes(name), `策略表（LIFEOS_TOOL_NAMES）应含 ${name}`);
    assert.equal(policyOf(name)?.access, "all", `${name} 应为 all 档（越权面在 guest 轮，由 tool-guard 挡）`);
    // 工具描述必须说清"具体场景"，不得写成"审批"。
    assert.doesNotMatch(policyOf(name)?.why ?? "", /审批/, `${name} 的 why 不得写成"审批"`);
  }
});

// ── A5：guest 轮调不到这两个工具（守卫）─────────────────────────────────

const originEntry = (data) => ({ type: "custom", customType: TURN_ORIGIN_ENTRY, data });
const GUEST_TOOLS = ["lifeos_guest_approve_user", "lifeos_guest_extend_token"];

test("A5：guest 轮两个工具都被守卫拒；owner / agent 轮放行", () => {
  // 夹具先断言被测对象存在（testing 2.26）：工具真的是注册工具，否则"被拒"是空气。
  const registered = new Set(createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).map((tool) => tool.name));
  for (const name of GUEST_TOOLS) assert.ok(registered.has(name), `夹具必须指向真实工具：${name}`);

  // 任何角色（含最强 guest 角色 editor）的 TOOL_SETS 都不含它们——这是"guest 必被拦"的结构判据。
  for (const name of GUEST_TOOLS) {
    for (const [role, set] of Object.entries(TOOL_SETS)) {
      assert.ok(!set.includes(name), `TOOL_SETS.${role} 不得包含 ${name}（包含即给 guest 开了口子）`);
    }
  }

  const roleOf = () => "editor"; // 最强 guest 角色
  for (const name of GUEST_TOOLS) {
    const guestBranch = [originEntry({ kind: "guest", userId: "gu-1", inviteId: "inv-editor" })];
    const blocked = decideToolCall({ home, cwd: home, branch: guestBranch, toolName: name, params: {}, roleOf });
    assert.equal(blocked?.block, true, `guest 轮应被拦：${name}`);
    assert.match(blocked.reason, /拒绝执行/, "拒绝理由要可读（模型能看到为什么）");

    const ownerBranch = [originEntry({ kind: "user" })];
    assert.equal(decideToolCall({ home, cwd: home, branch: ownerBranch, toolName: name, params: {}, roleOf }), undefined,
      `owner 轮应放行：${name}`);

    const agentBranch = [originEntry({ kind: "agent", agentId: "architect" })];
    assert.equal(decideToolCall({ home, cwd: home, branch: agentBranch, toolName: name, params: {}, roleOf }), undefined,
      `agent 轮应放行：${name}`);
  }
});
