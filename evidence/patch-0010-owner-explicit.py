#!/usr/bin/env python3
# 0010 追加（docs/07 + docs/08）：
#  1) registerGlobalProject 显式接收 owner（不再推断）；执行者自动参与
#  2) /api/projects 下发 owner
#  3) taskIndexOf 对 human 不查盘；human scope 占位 id = 0001
#  4) hiddenProjectIds 对 human 忽略（显式注释）
from pathlib import Path

# ── 1) registry：owner 必填 + 执行者自动参与 ────────────────────────────
p = Path("src/project-registry.ts")
s = p.read_text()

old = '''export async function registerGlobalProject(
  path: string,
  preferredName?: string,
  ownerInput?: ProjectOwner,
): Promise<GlobalProject> {'''
new = '''/**
 * 注册一个目录为全局项目（Task 0010 · docs/08）：**owner 必须由调用方显式给出**。
 *
 * 归属 = **请求者**，不是执行者：用户让 Life Agent 建 → `{kind:"user", id:用户}`；
 * 将来 Agent 自建 → `{kind:"agent", id:该 Agent}`。同一段代码、参数不同——
 * **不许在这里"从全局推断本机主人"**（那是第二份判据；缺省只在老数据没有 owner 时由 `ownerOf` 兜底）。
 *
 * `executorAgentId`（可选）= 实际执行注册的 Agent：代建时它也要参与物化
 * （否则它进不去自己刚建的项目）。
 */
export async function registerGlobalProject(
  path: string,
  preferredName: string | undefined,
  owner: ProjectOwner,
  executorAgentId?: string,
): Promise<GlobalProject> {'''
assert old in s, "register signature anchor"
s = s.replace(old, new, 1)

old2 = '''  const owner = ownerInput ?? defaultProjectOwner();
  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target, owner };
  await ensureSharedLayer(join(registryRoot(), id), project);'''
new2 = '''  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target, owner };
  await ensureSharedLayer(join(registryRoot(), id), project);'''
assert old2 in s, "register body anchor"
s = s.replace(old2, new2, 1)

old3 = '''  if (owner.kind === "agent" && owner.id.trim() !== "") {
    await ensureAgentProjectLayer(join(resolveHome(), "agents", owner.id, "projects", id));
  }'''
new3 = '''  const participants = new Set<string>();
  if (owner.kind === "agent" && owner.id.trim() !== "") participants.add(owner.id);   // 创建者即参与者
  if (executorAgentId !== undefined && executorAgentId.trim() !== "") participants.add(executorAgentId); // 执行者自动参与（代建）
  for (const agentId of participants) {
    await ensureAgentProjectLayer(join(resolveHome(), "agents", agentId, "projects", id));
  }'''
assert old3 in s, "materialize anchor"
s = s.replace(old3, new3, 1)

old4 = 'export async function ensureGlobalProject(path: string, preferredName?: string): Promise<GlobalProject> {\n  return registerGlobalProject(path, preferredName);\n}'
new4 = 'export async function ensureGlobalProject(path: string, preferredName: string | undefined, owner: ProjectOwner, executorAgentId?: string): Promise<GlobalProject> {\n  return registerGlobalProject(path, preferredName, owner, executorAgentId);\n}'
assert old4 in s, "ensureGlobalProject anchor"
s = s.replace(old4, new4, 1)
p.write_text(s)

# ── 2) projects.ts：调用点显式给 owner（请求者 = 用户；执行者 = 该 Agent）──
q = Path("src/projects.ts")
t = q.read_text()
# 三个调用点
t = t.replace('const global = await ensureGlobalProject(manifest.path, manifest.id);',
              'const global = await ensureGlobalProject(manifest.path, manifest.id, requesterOwner(), agentId);', 1)
t = t.replace('const global = await ensureGlobalProject(project.path, project.id);',
              'const global = await ensureGlobalProject(project.path, project.id, requesterOwner(), agentId);', 1)
t = t.replace('const global = await ensureGlobalProject(target, sanitizeSegment(name));   // 目录名 = 项目名（可读）',
              'const global = await ensureGlobalProject(target, sanitizeSegment(name), requesterOwner(), agentId);   // 目录名 = 项目名（可读）', 1)

# 请求者判定（唯一实现，放在 cwd 段之前）
anchor = '/** 项目概览（Task 0010）：分组头计数药丸点开的概览卡数据。 */'
helper = '''/**
 * 当前创建入口的**归属**（Task 0010 · docs/08）：Life Agent 代用户建项目 → 归属是用户。
 * 这是"请求者"的唯一判定点：以后 Agent 自建时，从调用方传入 `{kind:"agent", id}` 即可，不改注册路径。
 */
function requesterOwner(): { kind: "user" | "agent"; id: string } {
  return { kind: "user", id: ensureOwnerUser().id };
}

'''
assert anchor in t, "overview anchor"
t = t.replace(anchor, helper + anchor, 1)
q.write_text(t)
print("registry + projects patched")
