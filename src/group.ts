// 小组（协议 §3.15）：每个 Task 一份 `group.json`，位置与 `task.md` 同目录。
//
// 事实（本文件是唯一读写点）：
// - 「为完成某一个 task 而组成的成员集合」；**1 个成员也是组**，不存在单人特例；
// - **组长恰有 1 名，由 task 的 owner 担任**（规则 4；违反 → 400）；
// - 组不承载消息/知识/日志/规范/权限——它只回答「这个 task 由谁一起完成」；
// - 建 Task 时自动生成（单成员、owner 为 lead）；**已存在则不覆盖**（用户改过的组不能被重建冲掉）；
// - 只有 task 的 owner 可写，其他 Agent 只读（写判据在工具层，owner 来自 task 定位）。
//
// 形状（逐字，不要加字段）：
// { schemaVersion: 1, groupId: "grp-<base36 时间戳>-<4 位随机>", name, members: [{kind:"agent"|"user", id, role:"lead"|"member"}], createdAt }
import { randomBytes } from "node:crypto";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAgent } from "./agents.ts";
import { readUserEntity } from "./profile.ts";
import { resolveHome } from "./home.ts";

export type GroupMemberKind = "agent" | "user";
export type GroupRole = "lead" | "member";
export type GroupMember = { kind: GroupMemberKind; id: string; role: GroupRole };
export type TaskGroup = {
  schemaVersion: 1;
  groupId: string;
  name: string;
  members: GroupMember[];
  createdAt: string;
};

export type GroupError = { code: string; message: string };

/** `<task 文档目录>/group.json`（唯一路径推导）。 */
export const groupPathOf = (taskDocDir: string): string => join(taskDocDir, "group.json");

/**
 * 规则 1：`grp-` + base36 时间戳 + `-` + 4 位随机。
 * 时间戳 base36 让同一毫秒的并发建组也能按时间排序；随机段让同一毫秒的两个 task 不撞。
 */
export function newGroupId(now: number = Date.now(), random: () => string = () => randomBytes(2).toString("hex")): string {
  return `grp-${now.toString(36)}-${random().slice(0, 4)}`;
}

/** 新组的默认单成员：owner 自己就是组长（规则 5：**1 条**，不是两条）。 */
export const defaultMembersOf = (ownerAgentId: string): GroupMember[] => [{ kind: "agent", id: ownerAgentId, role: "lead" }];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** 解析并**逐字段验证** group.json（损坏 → 明确错误，不返回半份）。 */
export function parseGroup(raw: unknown): { group: TaskGroup } | GroupError {
  if (!isObject(raw)) return { code: "group_invalid", message: "group.json 不是对象" };
  if (raw.schemaVersion !== 1) return { code: "group_invalid", message: `group.json 的 schemaVersion 必须是 1（实际 ${String(raw.schemaVersion)}）` };
  if (typeof raw.groupId !== "string" || !/^grp-[0-9a-z]+-[0-9a-z]{4}$/.test(raw.groupId)) {
    return { code: "group_invalid", message: `group.json 的 groupId 形状不对：${String(raw.groupId)}（应为 grp-<base36 时间戳>-<4 位随机>）` };
  }
  if (typeof raw.name !== "string" || raw.name.trim() === "") return { code: "group_invalid", message: "group.json 缺 name" };
  if (typeof raw.createdAt !== "string" || raw.createdAt.trim() === "") return { code: "group_invalid", message: "group.json 缺 createdAt" };
  if (!Array.isArray(raw.members)) return { code: "group_invalid", message: "group.json 的 members 必须是数组" };
  const members: GroupMember[] = [];
  for (const item of raw.members) {
    if (!isObject(item)) return { code: "group_invalid", message: "group.json 的 members 里有非对象条目" };
    const { kind, id, role } = item;
    if (kind !== "agent" && kind !== "user") return { code: "group_invalid", message: `成员的 kind 只能是 agent / user（实际 ${String(kind)}）` };
    if (typeof id !== "string" || id.trim() === "") return { code: "group_invalid", message: "成员缺 id" };
    if (role !== "lead" && role !== "member") return { code: "group_invalid", message: `成员的 role 只能是 lead / member（实际 ${String(role)}）` };
    members.push({ kind, id, role });
  }
  if (members.length === 0) return { code: "group_invalid", message: "group.json 的 members 至少 1 条" };
  return { group: { schemaVersion: 1, groupId: raw.groupId, name: raw.name.trim(), members, createdAt: raw.createdAt } };
}

/** 读 group.json：不存在/损坏都返回明确错误（show 不返回半份）。 */
export async function readTaskGroup(taskDocDir: string): Promise<{ group: TaskGroup } | GroupError> {
  const text = await readFile(groupPathOf(taskDocDir), "utf8").catch(() => undefined);
  if (text === undefined) return { code: "group_not_found", message: `${groupPathOf(taskDocDir)} 不存在` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { code: "group_invalid", message: `group.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  return parseGroup(raw);
}

/**
 * 只取 task 的 `groupId`（0006c4 投影用）：**只读事实源 `group.json`**（不读索引）；
 * 没有 / 损坏 / 读取失败 → `undefined`（不抛、不编空串）。
 *
 * 唯一实现：`session-rows` 行组装与 `setSessionTask` 行补丁共用（api 2.7：同一语义一处）。
 */
export async function readTaskGroupId(taskDocDir: string): Promise<string | undefined> {
  const result = await readTaskGroup(taskDocDir).catch(() => undefined);
  return result !== undefined && "group" in result ? result.group.groupId : undefined;
}

/** 原子替换（tmp + rename），目录已由 Task 骨架保证存在（与 agent.json 同一写法）。 */
async function writeGroupFile(taskDocDir: string, group: TaskGroup): Promise<void> {
  const path = groupPathOf(taskDocDir);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(group, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await rename(tmp, path);
}

/**
 * 建 Task 时自动生成（规则 5；幂等：**已存在就不动**——用户改过的组不能被重建冲掉）。
 * 返回 `created:false` 表示已有文件被保留。
 */
export async function ensureTaskGroup(input: { taskDocDir: string; ownerAgentId: string; name: string }): Promise<{ created: boolean; group?: TaskGroup }> {
  const exists = await stat(groupPathOf(input.taskDocDir)).then((info) => info.isFile(), () => false);
  if (exists) {
    // 已存在：把现有组带回去（调用方可能要同步索引）；坏文件只报 created:false，不让建 Task 失败。
    const current = await readTaskGroup(input.taskDocDir);
    return "group" in current ? { created: false, group: current.group } : { created: false };
  }
  const group: TaskGroup = {
    schemaVersion: 1,
    groupId: newGroupId(),
    name: input.name.trim() === "" ? "小组" : input.name.trim(),
    members: defaultMembersOf(input.ownerAgentId),
    createdAt: new Date().toISOString(),
  };
  // `wx`：与上面的存在性检查之间若有人抢先写入 → 当“已存在”处理（created:false），**不覆盖**。
  let created = true;
  await writeFile(groupPathOf(input.taskDocDir), JSON.stringify(group, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") { created = false; return; }
      throw error;
    });
  return { created, group };
}

/**
 * 规则 2–5 + 边界 5/6 的**唯一校验实现**（纯函数，除"成员是否存在"那一步）。
 * 返回规范化的成员表或第一条错误。
 */
export async function validateMembers(members: GroupMember[], ownerAgentId: string): Promise<{ members: GroupMember[] } | GroupError> {
  if (members.length === 0) return { code: "invalid_members", message: "members 至少 1 条（1 个成员也是组）" };
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const member of members) {
    const key = `${member.kind}:${member.id}`;
    if (seen.has(key)) duplicates.push(`${member.kind} ${member.id}`);
    seen.add(key);
  }
  if (duplicates.length > 0) return { code: "duplicate_member", message: `成员重复：${duplicates.join("、")}` };
  const leads = members.filter((member) => member.role === "lead");
  if (leads.length === 0) return { code: "invalid_members", message: "必须恰有 1 条 role:lead（现在 0 条）" };
  if (leads.length > 1) return { code: "invalid_members", message: `必须恰有 1 条 role:lead（现在 ${leads.length} 条：${leads.map((lead) => lead.id).join("、")}）` };
  const lead = leads[0]!;
  if (lead.kind !== "agent") return { code: "invalid_members", message: `组长必须是 Agent，不能是用户（lead = ${lead.id}）` };
  if (lead.id !== ownerAgentId) {
    return { code: "lead_not_owner", message: `组长必须是这个 task 的 owner：owner = ${ownerAgentId}，lead = ${lead.id}（协议 §3.15）` };
  }
  // 成员必须真实存在：agent 查 agent.json；user 查 users/<id>/user.json（边界 5）。
  const missing: string[] = [];
  for (const member of members) {
    if (member.kind === "agent") {
      if (await readAgent(member.id).catch(() => undefined) === undefined) missing.push(`agent ${member.id}`);
      continue;
    }
    if (await readUserEntity(resolveHome(), member.id).catch(() => undefined) === undefined) missing.push(`user ${member.id}`);
  }
  if (missing.length > 0) return { code: "member_not_found", message: `成员不存在：${missing.join("、")}` };
  return { members };
}

/**
 * 工具 `lifeos_group_create` 的共享实现：**全量覆盖**语义（传了就整套替换，不是增量）。
 *
 * - `members` 缺省 + 已有组 → 保留原成员（只可能改 name）；
 * - `members` 缺省 + 没有组 → 单成员（owner 为 lead）；
 * - 已有组时保留 `groupId` / `createdAt`（组还是同一个组，换的是成员/名字）。
 */
export async function writeTaskGroup(input: {
  taskDocDir: string;
  ownerAgentId: string;
  name?: string;
  members?: GroupMember[];
}): Promise<{ group: TaskGroup; path: string } | GroupError> {
  const existing = await readTaskGroup(input.taskDocDir);
  const current = "group" in existing ? existing.group : undefined;
  if ("code" in existing && existing.code === "group_invalid") {
    // 损坏的组不自动覆盖（可能含用户手写的成员）：给可做到的下一步。
    return { code: existing.code, message: `${existing.message}——修好或手删 group.json 后重试（不会自动覆盖损坏的组）` };
  }
  const members = input.members ?? current?.members ?? defaultMembersOf(input.ownerAgentId);
  const validated = await validateMembers(members, input.ownerAgentId);
  if ("code" in validated) return validated;
  const name = (input.name ?? current?.name ?? "").trim();
  if (name === "") return { code: "invalid_request", message: "name 不能为空（新组请给一个名字）" };
  const group: TaskGroup = {
    schemaVersion: 1,
    groupId: current?.groupId ?? newGroupId(),
    name,
    members: validated.members,
    createdAt: current?.createdAt ?? new Date().toISOString(),
  };
  await writeGroupFile(input.taskDocDir, group);
  return { group, path: groupPathOf(input.taskDocDir) };
}
