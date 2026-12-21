#!/usr/bin/env python3
# 0010：main.ts 启动回填 + projects.ts human 派生与 cwd 回落 + agent-host human 不建 daily Task
from pathlib import Path

# ── main.ts：启动回填 ──────────────────────────────────────────────────
p = Path("src/main.ts")
s = p.read_text()
old = 'import { backfillPublicRoomSessions, backfillRoomProjects } from "./rooms/store.ts";'
new = ('import { backfillPublicRoomSessions, backfillRoomProjects } from "./rooms/store.ts";\n'
       'import { backfillProjectOwner } from "./migrations/project-owner.ts";')
assert old in s, "main import anchor"
s = s.replace(old, new, 1)

old2 = '''try {
  const roomsBackfill = await backfillRoomProjects();'''
new2 = '''// 项目归属回填（Task 0010）：给存量 project.json 补 owner（幂等；缺省规则在 ownerOf，这里只落盘）。
try {
  const ownerBackfill = await backfillProjectOwner();
  if (ownerBackfill.updated > 0) console.log(`项目归属回填：补 ${ownerBackfill.updated} 个 project.json 的 owner（已有一致 ${ownerBackfill.kept}）`);
} catch (error) {
  void log.warn("main", "startup", "项目归属回填失败（不影响启动；ownerOf 读侧缺省仍在）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
try {
  const roomsBackfill = await backfillRoomProjects();'''
assert old2 in s, "main backfill anchor"
s = s.replace(old2, new2, 1)
p.write_text(s)

# ── projects.ts：human 派生 + cwd 回落 ────────────────────────────────
q = Path("src/projects.ts")
t = q.read_text()
old3 = 'import { ensureGlobalProject, readGlobalProject, type GlobalProject } from "./project-registry.ts";'
new3 = ('import { ensureGlobalProject, listGlobalProjects, ownerOf, readGlobalProject, type GlobalProject } from "./project-registry.ts";\n'
        'import { ensureOwnerUser } from "./identity.ts";')
assert old3 in t, "projects import anchor"
t = t.replace(old3, new3, 1)

old4 = '''export async function listAgentProjects(agentId: string): Promise<ProjectItem[]> {
  const agent = await readAgent(agentId);
  if (agent === undefined) return [];
  const defaultId = agent.defaultProjectId ?? "workspace";'''
new4 = '''export async function listAgentProjects(agentId: string): Promise<ProjectItem[]> {
  const agent = await readAgent(agentId);
  if (agent === undefined) return [];
  /*
   * 人的项目 = **它拥有的**（Task 0010 · docs/06 派生规则 2）。
   *
   * 为什么不能扫 `users/<uid>/projects/`：那是**物化**（会话/任务落在哪儿），删掉目录不代表
   * 项目不再是他的。判据是 `project.json.owner`——所以"删掉物化目录后列表仍在"是本条的活性用例。
   * （对 ai agent 不这样算：它的参与物化已经等于它该看到的，另起一份来源就是第二份真相。）
   */
  if (agentKindOf(agent) === "human") return await listHumanOwnedProjects(agent);
  const defaultId = agent.defaultProjectId ?? "workspace";'''
assert old4 in t, "listAgentProjects anchor"
t = t.replace(old4, new4, 1)

old5 = '''/* ──────────────────── 项目 → 运行目标 / cwd（唯一实现） ──────────────────── */'''
new5 = '''/**
 * human 拥有的项目（Task 0010）：全部全局项目里 `owner` 指向本机主人的那些，外加 workspace。
 * 排序与 ai 分支同口径（默认项目在前，再按名字）。
 */
async function listHumanOwnedProjects(agent: Awaited<ReturnType<typeof readAgent>>): Promise<ProjectItem[]> {
  if (agent === undefined) return [];
  const ownerId = ensureOwnerUser().id;
  const defaultId = agent.defaultProjectId ?? "workspace";
  const items: ProjectItem[] = [{
    id: "workspace", name: "workspace", isDefault: defaultId === "workspace", path: undefined,
  } as ProjectItem];
  for (const project of (await listGlobalProjects()).values()) {
    if (project.id === "workspace") continue;
    const owner = ownerOf(project);
    if (!(owner.kind === "user" && owner.id === ownerId)) continue;
    items.push({
      id: project.id,
      name: project.name.trim() !== "" ? project.name.trim() : project.id,
      isDefault: project.id === defaultId,
      ...(project.path !== undefined ? { path: project.path } : {}),
      ...(project.icon !== undefined ? { icon: project.icon } : {}),
    } as ProjectItem);
  }
  items.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  return items;
}

/* ──────────────────── 项目 → 运行目标 / cwd（唯一实现） ──────────────────── */'''
assert old5 in t, "cwd section anchor"
t = t.replace(old5, new5, 1)

old6 = '''  const global = await readGlobalProject(pid).catch(() => undefined);
  if (global !== undefined) {
    const info = await stat(join(agentProjectsRoot(agentId), pid)).then((item) => item.isDirectory(), () => false);'''
new6 = '''  const global = await readGlobalProject(pid).catch(() => undefined);
  if (global !== undefined) {
    /*
     * Task 0010（docs/06 派生规则 2）：**owner 是人的项目不需要绑定目录**——
     * 它没有 `agents/<id>/projects/<pid>/project.json`，cwd 直接取全局项目的 path。
     * 判据是 owner（不是"目录在不在"）：人拥有全部项目，不该为每个项目各绑一次。
     */
    const owner = ownerOf(global);
    if (owner.kind === "user" && owner.id === ensureOwnerUser().id) {
      if (global.path !== undefined) return { ok: true, cwd: global.path };
      return { ok: true, cwd: resolveHome() };     // 无 path 的全局项目（workspace 类）= 家目录
    }
    const info = await stat(join(agentProjectsRoot(agentId), pid)).then((item) => item.isDirectory(), () => false);'''
assert old6 in t, "cwdOfProject anchor"
t = t.replace(old6, new6, 1)
q.write_text(t)

# ── agent-host.ts：human 不建默认 Task ────────────────────────────────
r = Path("src/agent-host.ts")
u = r.read_text()
old7 = 'import { readAgent } from "./agents.ts";'
new7 = 'import { agentKindOf, readAgent } from "./agents.ts";'
assert old7 in u, "host import anchor"
u = u.replace(old7, new7, 1)

old8 = '''  // 默认 Task（协议 §6.1）：每个 Agent × 项目一个。分片不在这里建：只有真正发起对话（每轮）才按当天日期建。
  // 传了 scope 时仍调用：它幂等，且默认 Task 的登记/骨架也要齐（不因定时任务绕过结构）。
  const task = await ensureDefaultTask({ agentId, projectId });
  const initialTaskId = scope?.taskId ?? task.id;'''
new8 = '''  // 默认 Task（协议 §6.1）：每个 **Agent** × 项目一个。分片不在这里建：只有真正发起对话（每轮）才按当天日期建。
  // 传了 scope 时仍调用：它幂等，且默认 Task 的登记/骨架也要齐（不因定时任务绕过结构）。
  /*
   * Task 0010（docs/06 §7.2 ②）：**人**不建 daily Task——人的会话只需要 scope 指针（f-default + 占位 id），
   * 不需要一个 `tasks/0001-default/` 的目录骨架。判据是实体 kind（不是调用方），所有建会话入口一致。
   */
  const ownerAgent = await readAgent(agentId).catch(() => undefined);
  const isHumanOwner = ownerAgent !== undefined && agentKindOf(ownerAgent) === "human";
  const task = isHumanOwner ? undefined : await ensureDefaultTask({ agentId, projectId });
  const initialTaskId = scope?.taskId ?? task?.id ?? HUMAN_SCOPE_TASK_ID;'''
assert old8 in u, "createSession anchor"
u = u.replace(old8, new8, 1)

old9 = 'export async function createSession('
new9 = '''/** 人的会话 scope 占位 Task id（Task 0010）：**只是指针**，不物化 `tasks/0001-default/`。 */
const HUMAN_SCOPE_TASK_ID = "0001-default";

export async function createSession('''
assert old9 in u, "createSession decl anchor"
u = u.replace(old9, new9, 1)
r.write_text(u)
print("main + projects + agent-host patched")
