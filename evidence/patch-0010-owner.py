#!/usr/bin/env python3
# 0010 实现：owner 字段闭环 + 迁移 + human 项目派生 + cwd 回落 + human 不建 daily Task
from pathlib import Path

# ── 1) project-registry.ts ──────────────────────────────────────────────
p = Path("src/project-registry.ts")
s = p.read_text()

old = 'export type GlobalProject = { schemaVersion: 1; id: string; name: string; path?: string; icon?: string };'
new = '''/**
 * 项目归属（Task 0010 · `docs/06-归属规则补充.md`）：**1:1 属性**，落在 `project.json.owner`。
 * - `user`：本机主人（当前所有项目都是这一档）；
 * - `agent`：Agent 自建（将来才有创建入口）；创建者自动成为参与者（物化由注册路径做）。
 */
export type ProjectOwner = { kind: "user" | "agent"; id: string };

export type GlobalProject = { schemaVersion: 1; id: string; name: string; path?: string; icon?: string; owner?: ProjectOwner };'''
assert old in s, "GlobalProject anchor"
s = s.replace(old, new, 1)

old2 = '''const parse = (raw: string): GlobalProject | undefined => {'''
new2 = '''/** owner 形状解析（坏值 → undefined，走缺省规则；不静默编一个 id）。 */
export function parseProjectOwner(value: unknown): ProjectOwner | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as { kind?: unknown; id?: unknown };
  if (record.kind !== "user" && record.kind !== "agent") return undefined;
  if (typeof record.id !== "string" || record.id.trim() === "") return undefined;
  return { kind: record.kind, id: record.id.trim() };
}

/**
 * 缺省规则 —— **唯一实现**（Task 0010）：没有 `owner` 的老项目属于本机主人。
 * 为什么只做一处：调用方各补一遍 = 第二份判定，哪天真要改缺省（如 Agent 自建）就会漏。
 */
export function ownerOf(project: Pick<GlobalProject, "owner">): ProjectOwner {
  return project.owner ?? { kind: "user", id: ensureOwnerUser().id };
}

/** 新建项目时的 owner：当前 = 本机主人（Agent 自建入口本单不做）。 */
export function defaultProjectOwner(): ProjectOwner {
  return { kind: "user", id: ensureOwnerUser().id };
}

const parse = (raw: string): GlobalProject | undefined => {'''
assert old2 in s, "parse anchor"
s = s.replace(old2, new2, 1)

old3 = '''    const icon = normalizeIcon(parsed.icon);
    return {
      schemaVersion: 1, id: parsed.id, name: parsed.name,
      ...(typeof parsed.path === "string" && parsed.path !== "" ? { path: parsed.path } : {}),
      ...(icon !== undefined ? { icon } : {}),
    };'''
new3 = '''    const icon = normalizeIcon(parsed.icon);
    const owner = parseProjectOwner(parsed.owner);
    return {
      schemaVersion: 1, id: parsed.id, name: parsed.name,
      ...(typeof parsed.path === "string" && parsed.path !== "" ? { path: parsed.path } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(owner !== undefined ? { owner } : {}),
    };'''
assert old3 in s, "parse body anchor"
s = s.replace(old3, new3, 1)

old4 = '  const project: GlobalProject = { schemaVersion: 1, id: SHARED_WORKSPACE_ID, name: "workspace" };'
new4 = '  const project: GlobalProject = { schemaVersion: 1, id: SHARED_WORKSPACE_ID, name: "workspace", owner: defaultProjectOwner() };'
assert old4 in s, "workspace anchor"
s = s.replace(old4, new4, 1)

old5 = '  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target };'
new5 = '  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target, owner: defaultProjectOwner() };'
assert old5 in s, "register anchor"
s = s.replace(old5, new5, 1)

# 导入 ensureOwnerUser
old6 = 'import { existingUserId, userProjectDirOf } from "./profile.ts";'
new6 = 'import { existingUserId, userProjectDirOf } from "./profile.ts";\nimport { ensureOwnerUser } from "./identity.ts";'
assert old6 in s, "import anchor"
s = s.replace(old6, new6, 1)
p.write_text(s)

# ── 2) project-skeleton.ts：ensureSharedLayer 带 owner ──────────────────
q = Path("src/project-skeleton.ts")
t = q.read_text()
old7 = '''export async function ensureSharedLayer(dir: string, project: { id: string; name: string; path?: string; icon?: string }): Promise<void> {'''
new7 = '''export async function ensureSharedLayer(
  dir: string,
  project: { id: string; name: string; path?: string; icon?: string; owner?: { kind: "user" | "agent"; id: string } },
): Promise<void> {'''
assert old7 in t, "skeleton sig anchor"
t = t.replace(old7, new7, 1)
old8 = '''    ...(project.icon !== undefined ? { icon: project.icon } : {}),
  };'''
new8 = '''    ...(project.icon !== undefined ? { icon: project.icon } : {}),
    ...(project.owner !== undefined ? { owner: project.owner } : {}),
  };'''
assert old8 in t, "skeleton manifest anchor"
t = t.replace(old8, new8, 1)
q.write_text(t)
print("registry + skeleton patched")
