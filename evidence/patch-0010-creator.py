#!/usr/bin/env python3
# 0010：docs/06 规则 2（owner 是 Agent → 注册时自动物化其项目层）
from pathlib import Path

p = Path("src/project-registry.ts")
s = p.read_text()

old = 'export async function registerGlobalProject(path: string, preferredName?: string): Promise<GlobalProject> {'
new = '''export async function registerGlobalProject(
  path: string,
  preferredName?: string,
  ownerInput?: ProjectOwner,
): Promise<GlobalProject> {'''
assert old in s, "signature anchor"
s = s.replace(old, new, 1)

old2 = '  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target, owner: defaultProjectOwner() };\n  await ensureSharedLayer(join(registryRoot(), id), project);'
new2 = '''  const owner = ownerInput ?? defaultProjectOwner();
  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target, owner };
  await ensureSharedLayer(join(registryRoot(), id), project);
  /*
   * docs/06 派生规则 2：**创建者自动成为参与者** —— owner 是 Agent 时立刻物化它的项目层
   * （位于 agents 目录下的该 Agent 项目目录），不用再"邀请自己"。
   *
   * 当前所有创建入口的 owner 都是 user（人建项目），所以这条今天不会触发；
   * 放在注册路径里，是为了"将来 Agent 自建项目"时不需要再改第二处（一条 UT 占住行为）。
   */
  if (owner.kind === "agent" && owner.id.trim() !== "") {
    await ensureAgentProjectLayer(join(resolveHome(), "agents", owner.id, "projects", id));
  }'''
assert old2 in s, "register body anchor"
s = s.replace(old2, new2, 1)

s = s.replace(
    'import { ensureSharedLayer, ensureUserProjectLayer } from "./project-skeleton.ts";',
    'import { ensureAgentProjectLayer, ensureSharedLayer, ensureUserProjectLayer } from "./project-skeleton.ts";',
    1,
)
p.write_text(s)
print("creator auto-participation added")
