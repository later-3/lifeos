// 记忆的三个角色与落点（协议 §3.11 三角色 + 一条读序；A2 · T5b）。
// 纯逻辑：只回答"哪个角色 → 哪个目录"，不启动 MemOS、不读模型配置。
import { join } from "node:path";
import { resolveHome } from "../home.ts";
import { sanitizeSegment } from "../projects.ts";

export type MemoryRole =
  | { kind: "agent"; agentId: string }
  | { kind: "agent_project"; agentId: string; projectId: string }
  | { kind: "project"; projectId: string };

const seg = (value: string): string => sanitizeSegment(value);

export function roleKey(role: MemoryRole): string {
  switch (role.kind) {
    case "agent": return `agent:${seg(role.agentId)}`;
    case "agent_project": return `agent_project:${seg(role.agentId)}:${seg(role.projectId)}`;
    case "project": return `project:${seg(role.projectId)}`;
  }
}

/**
 * 三个角色各自的存储根（协议 §3.11）：
 * - 实体记忆：跟实体走（`agents/<id>/memory/`，跨项目）；
 * - 实体的项目记忆（私有）：跟实体 × 项目走（`agents/<id>/projects/<pid>/memory/`）；
 * - 项目共享记忆：跟项目走（`projects/<pid>/memory/`）。
 */
export function storeRoot(role: MemoryRole): string {
  const home = resolveHome();
  switch (role.kind) {
    case "agent": return join(home, "agents", seg(role.agentId), "memory");
    case "agent_project": return join(home, "agents", seg(role.agentId), "projects", seg(role.projectId), "memory");
    case "project": return join(home, "projects", seg(role.projectId), "memory");
  }
}

export function roleLabel(role: MemoryRole): string {
  switch (role.kind) {
    case "agent": return `实体记忆（${role.agentId}）`;
    case "agent_project": return `实体的项目记忆（${role.agentId} @ ${role.projectId}）`;
    case "project": return `项目共享记忆（${role.projectId}）`;
  }
}

/**
 * 一次检索默认覆盖的角色（协议 §3.11 读序）：
 * 实体×项目 → 项目共享 → 实体 → **主人实体**（按关系不按 kind；自己是主人时去重）。
 */
export function defaultReadOrder(input: { agentId: string; projectId: string; ownerId?: string }): MemoryRole[] {
  const order: MemoryRole[] = [
    { kind: "agent_project", agentId: input.agentId, projectId: input.projectId },
    { kind: "project", projectId: input.projectId },
    { kind: "agent", agentId: input.agentId },
  ];
  if (input.ownerId !== undefined && input.ownerId !== input.agentId) {
    order.push({ kind: "agent", agentId: input.ownerId });
  }
  return order;
}
