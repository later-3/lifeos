#!/usr/bin/env python3
# 0008：lane 加项目维（marker {by, projectId}；搜索范围=目标项目目录；存量无 projectId → workspace）
from pathlib import Path

p = Path("src/human-session.ts")
s = p.read_text()

old = '''/* ───────────────────────── T3：AI → owner 的 lane（每个 Agent 一条） ───────────────────────── */'''
new = '''/* ───────────────── T3：AI → owner 的 lane（每个 Agent × 项目一条，Task 0008） ───────────────── */'''
assert old in s, "section anchor"
s = s.replace(old, new, 1)

old2 = '''/** lane 的坐标：owner 实体 × 固定 `workspace`（T3 拍板：不随发送方项目漂移）。 */
const OWNER_LANE_PROJECT = "workspace";

/** 某会话文件里是否登记了"by 这个 Agent"的 owner lane（坏行跳过）。 */
async function laneOwnerOf(file: string): Promise<string | undefined> {
  let text: string;
  try { text = await readFile(file, "utf8"); } catch { return undefined; }
  for (const line of text.split("\\n")) {
    if (line.trim() === "" || !line.includes(OWNER_LANE_ENTRY)) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; customType?: string; data?: { by?: unknown } };
      if (entry.type !== "custom" || entry.customType !== OWNER_LANE_ENTRY) continue;
      const by = entry.data?.by;
      if (typeof by === "string" && by !== "") return by;
    } catch { /* 坏行跳过（append-only 有崩溃残行时） */ }
  }
  return undefined;
}'''
new2 = '''/**
 * lane 的项目维（Task 0008）：**存量 marker 没有 `projectId` → 视为 workspace**。
 * 这一句是"旧 lane 不被重建"的全部依据——不要在别处再判一次"有没有 projectId"。
 */
export const laneProjectOf = (marker: { projectId?: unknown }): string =>
  typeof marker.projectId === "string" && marker.projectId.trim() !== "" ? marker.projectId.trim() : "workspace";

/** 某会话文件里登记的 owner lane（by + 项目；坏行跳过）。 */
async function laneOwnerOf(file: string): Promise<{ by: string; projectId: string } | undefined> {
  let text: string;
  try { text = await readFile(file, "utf8"); } catch { return undefined; }
  for (const line of text.split("\\n")) {
    if (line.trim() === "" || !line.includes(OWNER_LANE_ENTRY)) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; customType?: string; data?: { by?: unknown; projectId?: unknown } };
      if (entry.type !== "custom" || entry.customType !== OWNER_LANE_ENTRY) continue;
      const by = entry.data?.by;
      if (typeof by === "string" && by !== "") return { by, projectId: laneProjectOf(entry.data ?? {}) };
    } catch { /* 坏行跳过（append-only 有崩溃残行时） */ }
  }
  return undefined;
}'''
assert old2 in s, "laneOwnerOf anchor"
s = s.replace(old2, new2, 1)

old3 = '''async function ownerLaneOf(senderAgentId: string): Promise<{ ownerId: string; sessionId: string; created: boolean }> {
  const owner = await ensureOwnerEntity();
  const dir = join(resolveHome(), "agents", owner.id, "projects", OWNER_LANE_PROJECT, "sessions");'''
new3 = '''async function ownerLaneOf(
  senderAgentId: string,
  projectId: string,
): Promise<{ ownerId: string; sessionId: string; created: boolean; projectId: string }> {
  const owner = await ensureOwnerEntity();
  /*
   * 搜索范围 = **目标项目目录**（Task 0008）。同一 Agent 在不同项目各有自己的一条 lane，
   * 因此不能跨项目找"最近那条"——那会把 A 项目写成 B 项目。
   */
  const dir = join(resolveHome(), "agents", owner.id, "projects", projectId, "sessions");'''
assert old3 in s, "ownerLaneOf sig anchor"
s = s.replace(old3, new3, 1)

old4 = '''  for (const file of files) {
    if (await laneOwnerOf(file.path) === senderAgentId) {
      // 文件名形如 `<时间戳>_<sessionId>.jsonl`（Pi 的落盘命名）。
      const sessionId = file.path.slice(dir.length + 1).replace(/\\.jsonl$/, "").split("_").at(-1);
      if (sessionId !== undefined && sessionId !== "") return { ownerId: owner.id, sessionId, created: false };
    }
  }'''
new4 = '''  for (const file of files) {
    const marker = await laneOwnerOf(file.path);
    /*
     * 判据（docs/05 §7.3.3）：`by === sender` **且** 该项目与目标项目一致。
     * 即便已经按目录收窄了搜索范围，也**必须比较项目**——marker 是事实源，目录只是加速；
     * 两者不一致（手工搬过文件/旧数据）时以 marker 为准，宁可新建也不投错项目。
     */
    if (marker !== undefined && marker.by === senderAgentId && marker.projectId === projectId) {
      // 文件名形如 `<时间戳>_<sessionId>.jsonl`（Pi 的落盘命名）。
      const sessionId = file.path.slice(dir.length + 1).replace(/\\.jsonl$/, "").split("_").at(-1);
      if (sessionId !== undefined && sessionId !== "") return { ownerId: owner.id, sessionId, created: false, projectId };
    }
  }'''
assert old4 in s, "loop anchor"
s = s.replace(old4, new4, 1)

old5 = '''  const cwd = await cwdOfProject(owner.id, OWNER_LANE_PROJECT);
  if (!cwd.ok) throw new Error(`project_not_found: 人的 workspace 不可用（${cwd.message}）`);
  const sessionId = await createSession(owner.id, cwd.cwd, OWNER_LANE_PROJECT);
  const state = await getSession(owner.id, sessionId);
  state?.session.sessionManager.appendCustomEntry(OWNER_LANE_ENTRY, { by: senderAgentId });
  return { ownerId: owner.id, sessionId, created: true };'''
new5 = '''  const cwd = await cwdOfProject(owner.id, projectId);
  if (!cwd.ok) throw new Error(`project_not_found: 人的项目 ${projectId} 不可用（${cwd.message}）`);
  const sessionId = await createSession(owner.id, cwd.cwd, projectId);
  const state = await getSession(owner.id, sessionId);
  state?.session.sessionManager.appendCustomEntry(OWNER_LANE_ENTRY, { by: senderAgentId, projectId });
  return { ownerId: owner.id, sessionId, created: true, projectId };'''
assert old5 in s, "create anchor"
s = s.replace(old5, new5, 1)

# deliverToOwner：必填 projectId
old6 = '''export async function deliverToOwner(input: {
  fromAgentId: string;
  fromName: string;
  text: string;
}): Promise<OwnerDelivery | OwnerDeliveryError> {'''
new6 = '''export async function deliverToOwner(input: {
  fromAgentId: string;
  fromName: string;
  text: string;
  /** 目标项目（Task 0008）：lane 的第三维。工具侧传 `ctx.projectId`；必填，不给缺省。 */
  projectId: string;
}): Promise<OwnerDelivery | OwnerDeliveryError> {'''
assert old6 in s, "deliver sig anchor"
s = s.replace(old6, new6, 1)

old7 = '  const lane = await ownerLaneOf(input.fromAgentId);'
new7 = '''  const projectId = input.projectId.trim() === "" ? "workspace" : input.projectId.trim();
  const lane = await ownerLaneOf(input.fromAgentId, projectId);'''
assert old7 in s, "lane call anchor"
s = s.replace(old7, new7, 1)

old8 = '  const { onSession } = recordDeliveryUnread(lane.ownerId, lane.sessionId, OWNER_LANE_PROJECT);'
new8 = '  const { onSession } = recordDeliveryUnread(lane.ownerId, lane.sessionId, lane.projectId);'
assert old8 in s, "unread anchor"
s = s.replace(old8, new8, 1)

old9 = '  return { ok: true, ownerId: lane.ownerId, sessionId: lane.sessionId, messageId: appended.messageId, created: lane.created, onSession };'
new9 = '  return { ok: true, ownerId: lane.ownerId, sessionId: lane.sessionId, messageId: appended.messageId, created: lane.created, onSession, projectId: lane.projectId };'
assert old9 in s, "return anchor"
s = s.replace(old9, new9, 1)

# OwnerDelivery 加 projectId
old10 = '''  /** true = 主人此刻正停在该会话（已按既有规则标已读，不推假未读）。 */
  onSession: boolean;
};'''
new10 = '''  /** true = 主人此刻正停在该会话（已按既有规则标已读，不推假未读）。 */
  onSession: boolean;
  /** 实际落到的项目（Task 0008：回真实 projectId，不再写死 workspace）。 */
  projectId: string;
};'''
assert old10 in s, "OwnerDelivery anchor"
s = s.replace(old10, new10, 1)
p.write_text(s)
print("human-session patched")

# 工具侧：传 projectId + 说明改「按项目」
q = Path("src/agent-tools.ts")
t = q.read_text()
t = t.replace('"Send a message to the owner\'s personal thread with you (one persistent conversation per agent). "',
              '"Send a message to the owner\'s personal thread with you (one persistent conversation per agent **per project**). "', 1)
t = t.replace('''      "Repeated calls reuse the same thread with the owner — do not create a new conversation each time.",''',
              '''      "Repeated calls in the same project reuse the same thread with the owner — do not create a new conversation each time.",
      "The thread is scoped to your current project (ctx.projectId): the owner sees it under that project.",''', 1)
t = t.replace('''      const delivered = await deliverToOwner({
        fromAgentId: ctx.agentId,
        fromName: me?.name ?? ctx.agentId,
        text,
      });''',
'''      const delivered = await deliverToOwner({
        fromAgentId: ctx.agentId,
        fromName: me?.name ?? ctx.agentId,
        text,
        projectId: ctx.projectId,
      });''', 1)
t = t.replace('''        details: { ownerId: delivered.ownerId, sessionId: delivered.sessionId, messageId: delivered.messageId, created: delivered.created },''',
'''        details: { ownerId: delivered.ownerId, sessionId: delivered.sessionId, messageId: delivered.messageId, created: delivered.created, projectId: delivered.projectId },''', 1)
q.write_text(t)
print("tool patched")
