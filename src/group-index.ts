// 小组分片索引（协议 §3.15 · Task 0006b）：让「我在哪些组」从**扫全库**变成**读自己的一份**。
//
// 形状：`state/groups/by-agent/<agentId>.json` = 该成员参与的组条目数组（**派生、可重建**）：
//   { groupId, name, agentId, projectId, featureId, taskId, role, updatedAt }
//
// 三条硬约束：
// - **P1 坐标化**：只存四个 id（projectId/featureId/taskId/groupId）——不存绝对路径（主区↔工作区切换就失效），
//   不存带标题的目录名（标题可改）。要真实目录时用 `resolveTaskDocDir`（那一行在调用方）。
// - **P2 并发**：锁键 = **被写分片的 agentId**（不是发起方）；多成员**按 agentId 字典序依次取锁**（防 AB/BA 死锁）。
//   分片写失败时 `group.json` 已成功就**报成功**，把原因作为 `indexWarning` 交给调用方。
// - **派生可重建**：`rebuild` 只靠扫 `group.json`；分片里**不存 members**（c491：成员读 group.json）。
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveHome } from "./home.ts";
import { withKeyedLock } from "./keyed-lock.ts";
import { readTaskGroup, type TaskGroup } from "./group.ts";
import { taskDocRootOf } from "./task-doc-path.ts";
import { DEFAULT_FEATURE_ID } from "./feature.ts";

export type GroupIndexEntry = {
  groupId: string;
  name: string;
  agentId: string;
  projectId: string;
  featureId: string;
  taskId: string;
  role: "lead" | "member";
  updatedAt: string;
};

/** 一个组的落点（建组/改组时由调用方给；**坐标**，不是路径）。 */
export type GroupCoords = { agentId: string; projectId: string; featureId: string; taskId: string };

const groupsRoot = (): string => join(resolveHome(), "state", "groups");
export const shardsDirOf = (): string => join(groupsRoot(), "by-agent");
export const shardPathOf = (agentId: string): string => join(shardsDirOf(), `${agentId}.json`);

/** 锁键：分片的 agentId（与编号锁共用一个实现，键空间前綴区分）。 */
const shardLockKey = (agentId: string): string => `group-index\u0000${agentId}`;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** 一条索引条目的形状校验（坏条目丢弃并计数，不让一条坏数据毁掉整份分片）。 */
function parseEntry(raw: unknown): GroupIndexEntry | undefined {
  if (!isObject(raw)) return undefined;
  const { groupId, name, agentId, projectId, featureId, taskId, role, updatedAt } = raw;
  const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  if (!text(groupId) || !text(name) || !text(agentId) || !text(projectId) || !text(featureId) || !text(taskId)) return undefined;
  if (role !== "lead" && role !== "member") return undefined;
  if (!text(updatedAt)) return undefined;
  return { groupId, name, agentId, projectId, featureId, taskId, role, updatedAt };
}

/**
 * 读一份分片。
 * - 文件不存在 → 空分片（不是错误：新成员还没参与过任何组）；
 * - 整个文件坏（非 JSON / 非数组）→ `corrupt:true`（`list` 据此跳过并 warn，不崩 —— L5）；
 * - 坏条目 → 丢掉并计入 `dropped`。
 */
export async function readShard(agentId: string): Promise<{ entries: GroupIndexEntry[]; corrupt: boolean; dropped: number; exists: boolean }> {
  const text = await readFile(shardPathOf(agentId), "utf8").catch(() => undefined);
  if (text === undefined) return { entries: [], corrupt: false, dropped: 0, exists: false };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { entries: [], corrupt: true, dropped: 0, exists: true };
  }
  if (!Array.isArray(raw)) return { entries: [], corrupt: true, dropped: 0, exists: true };
  const entries: GroupIndexEntry[] = [];
  let dropped = 0;
  for (const item of raw) {
    const entry = parseEntry(item);
    if (entry === undefined) dropped += 1;
    else entries.push(entry);
  }
  return { entries, corrupt: false, dropped, exists: true };
}

/** 原子写分片（tmp + rename、0600）；运行数据目录首次写入时补说明文件（协议 §5.2）。 */
async function writeShard(agentId: string, entries: GroupIndexEntry[]): Promise<void> {
  const dir = shardsDirOf();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  /*
   * 运行数据目录也要有说明文件（code/backend 2.13；home-check 要求 state/ 存在就必须有 AGENTS.md）。
   * 模板里没有 state/，它是**懒创建**的——首次写分片时一起补，否则 `pnpm home:check` 会红。
   */
  await writeFile(join(resolveHome(), "state", "AGENTS.md"), `# state · 运行状态\n\n- 背景：程序专属的运行状态（数据库、索引、审计），用户不需要手改。\n- 内容：按子系统分子目录（如 \`groups/by-agent/\` = 小组分片索引，可重建）。\n- 何时读：排障；删掉不丢事实（索引类可 rebuild）。\n- 怎么用：不要手改；索引重建用对应工具（如 \`lifeos_group_rebuild\`）。\n`, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => undefined);
  await writeFile(join(groupsRoot(), "AGENTS.md"), `# groups · 小组分片索引\n\n- 背景：每个成员一份 \`by-agent/<agentId>.json\`（派生、可重建）；不存 members，成员读 \`group.json\`。\n- 内容：只存坐标（groupId/name/agentId/projectId/featureId/taskId/role/updatedAt），不存路径与带标题的目录名。\n- 何时读：\`lifeos_group_list\`；删了不影响事实，\`lifeos_group_rebuild\` 可重建。\n- 怎么用：不要手改。\n`, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => undefined);
  const path = shardPathOf(agentId);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(entries, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await rename(tmp, path);
}

const entryKey = (entry: GroupIndexEntry): string => `${entry.agentId}\u0000${entry.projectId}\u0000${entry.featureId}\u0000${entry.taskId}\u0000${entry.groupId}`;
/** 稳定顺序（可重建、可对比）：taskId → groupId。 */
const sortEntries = (entries: GroupIndexEntry[]): GroupIndexEntry[] =>
  [...entries].sort((a, b) => a.taskId.localeCompare(b.taskId) || a.groupId.localeCompare(b.groupId));

/**
 * 写 `group.json` 之后同步**所有成员**的分片（L1：不只发起方）。
 *
 * 锁：一次涉及 N 个成员 → 按 agentId 字典序依次取锁（P2），每个 key 只取一次。
 * 失败不抛：返回 `indexWarning`（P2“group.json 已成功就报成功”）。
 */
export async function syncGroupIndex(coords: GroupCoords, group: TaskGroup): Promise<string | undefined> {
  const agentMembers = group.members.filter((member) => member.kind === "agent");
  if (agentMembers.length === 0) return undefined;
  const ids = [...new Set(agentMembers.map((member) => member.id))].sort();
  /*
   * 每个成员独立 try/catch（reviewer 2026-12-22 建议 ②）：一个坏分片不能中断后面成员的同步——
   * 否则“A 坏了”会让 B 也停在旧状态，而调用方只看到一条 warning。错误汇总成一条 indexWarning。
   */
  const failures: string[] = [];
  const run = async (index: number): Promise<void> => {
    if (index >= ids.length) return;
    const agentId = ids[index]!;
    try {
      await withKeyedLock(shardLockKey(agentId), async () => {
        const shard = await readShard(agentId);
        if (shard.corrupt) throw new Error(`分片损坏，未自动覆盖：${shardPathOf(agentId)}（手删后 rebuild）`);
        const member = agentMembers.find((candidate) => candidate.id === agentId)!;
        const next = sortEntries([
          ...shard.entries.filter((entry) => !(entry.projectId === coords.projectId && entry.featureId === coords.featureId && entry.taskId === coords.taskId && entry.groupId === group.groupId)),
          {
            groupId: group.groupId,
            name: group.name,
            agentId,
            projectId: coords.projectId,
            featureId: coords.featureId,
            taskId: coords.taskId,
            role: member.role,
            updatedAt: new Date().toISOString(),
          },
        ]);
        await writeShard(agentId, next);
      });
    } catch (error) {
      failures.push(`${agentId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await run(index + 1);
  };
  await run(0);
  return failures.length === 0 ? undefined : failures.join("；");
}

/** 从 task 目录里读一份 group.json（rebuild 的唯一取数口；坏文件计入 `invalid`）。 */
async function groupOfTaskDir(taskDir: string, scope: { agentId: string; projectId: string }, dirName: string): Promise<TaskGroup | undefined> {
  const docRoot = await taskDocRootOf(taskDir, scope, dirName);
  const read = await readTaskGroup(docRoot);
  return "group" in read ? read.group : undefined;
}

/**
 * 重建（L4 / P3）：扫全部 `group.json` → 按成员写分片。
 *
 * `onlyAgentId`：非 admin 只能重建**自己参与的那份**（只写这一个，不碰别人的分片）。
 * 三条判据由测试核对：扫描数 = 组数；每成员条目数 = 它参与的组数；`list` 集合相等。
 */
export async function rebuildGroupIndex(options: { onlyAgentId?: string } = {}): Promise<{ scanned: number; written: number; entries: number }> {
  const home = resolveHome();
  const agentsRoot = join(home, "agents");
  const agents = await readdir(agentsRoot, { withFileTypes: true }).then(
    (entries) => entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name),
    () => [] as string[],
  );
  const byAgent = new Map<string, GroupIndexEntry[]>();
  let scanned = 0;
  const add = (ownerAgentId: string, projectId: string, featureId: string, dirName: string, group: TaskGroup): void => {
    scanned += 1;
    for (const member of group.members) {
      if (member.kind !== "agent") continue;
      const list = byAgent.get(member.id) ?? [];
      list.push({
        groupId: group.groupId, name: group.name, agentId: member.id,
        projectId, featureId, taskId: dirName.slice(0, 4), role: member.role,
        updatedAt: new Date().toISOString(),
      });
      byAgent.set(member.id, list);
    }
    void ownerAgentId;
  };
  for (const agentId of agents) {
    const projectsRoot = join(agentsRoot, agentId, "projects");
    const projects = await readdir(projectsRoot, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), () => [] as string[]);
    for (const projectId of projects) {
      const featuresRoot = join(projectsRoot, projectId, "features");
      const features = await readdir(featuresRoot, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), () => [] as string[]);
      for (const featureId of features) {
        const tasksRoot = join(featuresRoot, featureId, "tasks");
        const dirs = await readdir(tasksRoot, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), () => [] as string[]);
        for (const dirName of dirs) {
          // 目录名必须是 `NNNN-标题`（reviewer 2026-12-22 建议 ③）：否则 `slice(0,4)` 会写出垃圾 taskId。
          if (!/^\d{4}/.test(dirName)) continue;
          const group = await groupOfTaskDir(join(tasksRoot, dirName), { agentId, projectId }, dirName);
          if (group !== undefined) add(agentId, projectId, featureId, dirName, group);
        }
      }
      // 旧位置（feature 层之前建的 Task）：`projects/<pid>/tasks/<dir>`。
      const legacyRoot = join(projectsRoot, projectId, "tasks");
      const legacyDirs = await readdir(legacyRoot, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), () => [] as string[]);
      for (const dirName of legacyDirs) {
        if (!/^\d{4}/.test(dirName)) continue;
        const group = await groupOfTaskDir(join(legacyRoot, dirName), { agentId, projectId }, dirName);
        if (group !== undefined) add(agentId, projectId, DEFAULT_FEATURE_ID, dirName, group);
      }
    }
  }
  const targets = options.onlyAgentId === undefined
    ? [...byAgent.keys()].sort()
    : [options.onlyAgentId];
  let written = 0;
  let entries = 0;
  for (const agentId of targets) {
    const list = sortEntries(byAgent.get(agentId) ?? []);
    await withKeyedLock(shardLockKey(agentId), () => writeShard(agentId, list));
    written += 1;
    entries += list.length;
  }
  return { scanned, written, entries };
}

/** `list` 的取数口：读自己的分片，损坏/坏条目都返回可读事实（不崩、不静默）。 */
export async function listMyGroups(agentId: string): Promise<{ entries: GroupIndexEntry[]; shardExists: boolean; warning?: string }> {
  const shard = await readShard(agentId);
  const parts: string[] = [];
  if (shard.corrupt) parts.push(`分片损坏已跳过：${shardPathOf(agentId)}（跑 lifeos_group_rebuild 重建）`);
  // 不存在也要说（reviewer 2026-12-22 质量缺口 2）：静默 [] 与"你真的没组"不可分。
  else if (!shard.exists) parts.push(`分片还没建：${shardPathOf(agentId)}（新成员或索引被删——跑 lifeos_group_rebuild 重建）`);
  if (shard.dropped > 0) parts.push(`跳过 ${shard.dropped} 条坏条目`);
  return { entries: sortEntries(shard.entries), shardExists: shard.exists, ...(parts.length > 0 ? { warning: parts.join("；") } : {}) };
}
