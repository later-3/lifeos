#!/usr/bin/env node
// 访客域审计的**唯一读法**（B2）：一行一条、人读。
//
//   node scripts/guest-audit.mjs [--limit 50] [--action X] [--user <id|username>]
//                                [--agent <id>] [--invite <code>] [--json]
//
// 为什么要这个脚本：用户拍板"审计不在前端呈现，只做后端留痕"，而 `guest_audit` 里存的是 ID。
// 只有 ID 的审计等于没有审计——查"谁把 Agent 对外开放了"要能直接读出"主人 调整对外 Life Agent → 已开放"。
//
// 纪律：
// - **过滤走 `listAudit()`**（与 `GET /api/guest/audit` 同一个 `auditWhereOf()`），不在脚本里重写 SQL；
// - **ID 一律翻译成名字**（agent 名 / 用户名 / 邀请码备注 / 会话标题），翻不到就显示原 ID，**不猜**；
// - 域名/路径这类值只在 `detail` 里出现，审计本身从不存正文与凭据。
import { resolveHome } from "../src/home.ts";
import { closeGuestDb } from "../src/guest/db.ts";
import { listAudit } from "../src/guest/audit.ts";
import { readAgent, listAgents } from "../src/agents.ts";
import { readUser as readGuestUser } from "../src/guest/users.ts";
import { readInvite, readInviteByCode } from "../src/guest/invites.ts";
import { listIdentityUsers } from "../src/identity.ts";
import { readGuestSessionLink } from "../src/guest/sessions.ts";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
};
const has = (name) => argv.includes(name);

const usage = `用法: node scripts/guest-audit.mjs [--limit 50] [--action X] [--user <id|username>] [--agent <id>] [--invite <code>] [--json]`;
if (has("--help") || has("-h")) { console.log(usage); process.exit(0); }

const limit = Number(flag("--limit") ?? 50);

/** 动作名 → 人读动词（未知动作原样显示，不猜）。 */
const VERBS = {
  agent_external_changed: "调整对外",
  invite_created: "建邀请码",
  invite_updated: "改邀请码",
  invite_rotated: "轮换邀请码",
  invite_revoked: "撤销邀请码",
  invite_unrevoked: "恢复邀请码",
  user_register: "注册",
  user_login: "登录",
  user_login_failed: "登录失败",
  user_logout: "登出",
  user_disabled: "禁用用户",
  user_enabled: "恢复用户",
  user_approved: "批准用户",
  login_code_issued: "发登录码",
  email_updated: "改邮箱",
  rate_limited: "触发限流",
  session_created: "建会话",
  reply_approved: "批准回复",
  reply_rejected: "拒绝回复",
};

/**
 * 这些动作的**执行者是主人**，而库里记的 `user_id` 是"被作用的那个访客"。
 * （批准/拒绝回复、禁用/恢复/批准用户、发登录码都是主人段接口。）
 * 显示时把"谁做的"和"对谁"分开写，否则会读成"laterzxhp 批准了自己的回复"。
 */
const TARGET_USER_ACTIONS = new Set([
  "reply_approved", "reply_rejected", "user_disabled", "user_enabled", "user_approved", "login_code_issued",
]);

/** 某个 ID 对应的名字；找不到就 undefined（调用方显示原 ID）。 */
const agentName = async (id) => (await readAgent(id))?.name;
const userName = (id) => readGuestUser(id)?.username ?? listIdentityUsers().find((user) => user.id === id)?.username;
const inviteLabel = (id) => {
  const invite = readInvite(id);
  if (invite === undefined) return undefined;
  return invite.note !== undefined && invite.note !== "" ? invite.note : invite.code.slice(0, 6);
};
const sessionLabel = (id) => readGuestSessionLink(id)?.sessionId?.slice(0, 8);

/** `18:20`（当天）或 `2026-12-11 18:20`（跨天）——一眼能读。 */
function stamp(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const today = new Date();
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  return sameDay ? time : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}

/** `enabled=true` → `→ 已开放`；`role=runner` → `→ runner`。 */
function readableDetail(detail) {
  if (detail === undefined) return "";
  if (detail === "enabled=true") return " → 已开放";
  if (detail === "enabled=false") return " → 已关闭";
  const role = /(?:^| )role=(\w+)/.exec(detail)?.[1];
  if (role !== undefined) return ` → ${role}`;
  return ` (${detail})`;
}

async function toLine(entry) {
  const target = TARGET_USER_ACTIONS.has(entry.action);
  const who = target || entry.userId === undefined ? "主人" : (userName(entry.userId) ?? entry.userId);
  // `session_created` 把邀请码读进动词里（样例：`laterzxhp  用 verify-runner 建会话  01a264a5`），
  // 其余动作把码作为独立列在后面。两种都只在**能翻译出来**时显示备注，否则显示码的原 ID。
  const inviteText = entry.inviteId === undefined ? undefined : (inviteLabel(entry.inviteId) ?? entry.inviteId);
  const verb = entry.action === "session_created" && inviteText !== undefined
    ? `用 ${inviteText} 建会话`
    : (VERBS[entry.action] ?? entry.action);
  const parts = [stamp(entry.createdAt), who, verb];
  if (entry.agentId !== undefined) parts.push((await agentName(entry.agentId)) ?? entry.agentId);
  if (entry.inviteId !== undefined && entry.action !== "session_created") parts.push(`码 ${inviteText}`);
  if (target && entry.userId !== undefined) parts.push(`对 ${userName(entry.userId) ?? entry.userId}`);
  if (entry.sessionId !== undefined) parts.push(sessionLabel(entry.sessionId) ?? entry.sessionId.slice(0, 8));
  return parts.join("  ") + readableDetail(entry.detail);
}

async function main() {
  // `--invite` 接受 code（人记得住的是码）或邀请码 id；`--user` 接受 id 或用户名。
  const inviteArg = flag("--invite");
  let inviteId = inviteArg;
  if (inviteArg !== undefined) {
    const byCode = readInviteByCode(inviteArg);
    if (byCode !== undefined) inviteId = byCode.id;
  }
  const userArg = flag("--user");
  let userId = userArg;
  if (userArg !== undefined) {
    const direct = readGuestUser(userArg);
    if (direct !== undefined) userId = direct.id;
  }

  const entries = listAudit({
    ...(flag("--action") !== undefined ? { action: flag("--action") } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(inviteId !== undefined ? { inviteId } : {}),
    ...(flag("--agent") !== undefined ? { agentId: flag("--agent") } : {}),
    limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
  });

  if (has("--json")) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  if (entries.length === 0) {
    console.log("（没有匹配的审计记录）");
    return;
  }
  for (const entry of entries) console.log(await toLine(entry));
}

try {
  console.log(`# 家目录 ${resolveHome()}`);
  await main();
} finally {
  closeGuestDb();
}
