import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeRoot, roleKey, defaultReadOrder } from "../src/memory/roles.ts";

const home = await mkdtemp(join(tmpdir(), "lifeos-memory-roles-"));
process.env.LIFEOS_HOME = home;

test("三个角色的落点：实体 / 实体×项目私有 / 项目共享（T5b · A2：用户角色已退场）", () => {
  assert.equal(storeRoot({ kind: "agent", agentId: "coder" }), join(home, "agents", "coder", "memory"));
  assert.equal(storeRoot({ kind: "agent_project", agentId: "coder", projectId: "lifeos" }),
    join(home, "agents", "coder", "projects", "lifeos", "memory"));
  assert.equal(storeRoot({ kind: "project", projectId: "lifeos" }), join(home, "projects", "lifeos", "memory"));
});

test("角色 key 稳定且互不冲突", () => {
  const keys = [
    roleKey({ kind: "agent", agentId: "coder" }),
    roleKey({ kind: "agent_project", agentId: "coder", projectId: "lifeos" }),
    roleKey({ kind: "project", projectId: "lifeos" }),
  ];
  assert.equal(new Set(keys).size, 3, JSON.stringify(keys));
});

test("默认读取顺序：实体×项目 → 项目共享 → 实体 → 主人实体（按关系；自己是主人时去重）", () => {
  assert.deepEqual(defaultReadOrder({ agentId: "coder", projectId: "lifeos", ownerId: "u-owner" }), [
    { kind: "agent_project", agentId: "coder", projectId: "lifeos" },
    { kind: "project", projectId: "lifeos" },
    { kind: "agent", agentId: "coder" },
    { kind: "agent", agentId: "u-owner" },
  ]);
  assert.deepEqual(defaultReadOrder({ agentId: "u-owner", projectId: "lifeos", ownerId: "u-owner" }), [
    { kind: "agent_project", agentId: "u-owner", projectId: "lifeos" },
    { kind: "project", projectId: "lifeos" },
    { kind: "agent", agentId: "u-owner" },
  ], "自己是主人 → 主人实体这一跳去重（不重复读同一份）");
});
