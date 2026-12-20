#!/usr/bin/env node
// Task 0082 · HTTP 层实测证据：隔离实例 + fetch rows，断言跨 Agent 子行 participants 两侧不同。
// 浏览器在本会话沙盒里起不来（unix socket bind EPERM），HTTP 层不受影响——这是界面契约之外的
// 后端事实验证（01-background 的 curl 实测同口径）。
// 跑法：node --experimental-strip-types scripts/../（repo 内）node --experimental-strip-types <本文件>
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { launchIsolated } from "../frontend/test/isolated-instance.mjs";

const HOME = () => process.env.LIFEOS_HOME; // launchIsolated 之后才有
const TS = "2026-12-20T00:00:00.000Z";
const OWNER = "architect";
const EXECUTOR = "coder";
const PROJECT = "workspace";
const PARENT_ID = "s-parent-0082";
const CHILD_ID = "s-child-0082";
const USER_SESSION_ID = "s-user-0082";

const writeJson = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(data)); };
const writeSession = (home, agentId, sessionId, name, entries) => {
  const lines = [
    { type: "session", version: 3, id: sessionId, timestamp: TS, cwd: "/tmp" },
    { type: "session_info", id: "si", timestamp: TS, name },
    ...entries,
  ];
  const dir = join(home, "agents", agentId, "projects", PROJECT, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-12-20T00-00-00-000Z_${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
};

const instance = await launchIsolated({ seed: true, backend: true });
const home = instance.home;
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed += 1; console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`); };

try {
  // 夹具（与契约脚本同一形态：属主 ≠ 侧栏）
  writeJson(join(home, "agents", OWNER, ["agent", "json"].join(".")), { schemaVersion: 1, id: OWNER, name: "Architect" });
  writeJson(join(home, "agents", EXECUTOR, ["agent", "json"].join(".")), { schemaVersion: 1, id: EXECUTOR, name: "Coder" });
  const manifest = join(home, "projects", PROJECT, ["project", "json"].join("."));
  if (!existsSync(manifest)) writeJson(manifest, { schemaVersion: 1, id: PROJECT, name: PROJECT });
  const um = (t) => ({ type: "message", timestamp: TS, message: { role: "user", content: [{ type: "text", text: t }] } });
  writeSession(home, OWNER, PARENT_ID, "父会话", [um("派活"), { type: "custom", timestamp: TS, customType: "lifeos_child_link", data: { sessionId: CHILD_ID, agentId: EXECUTOR, projectId: PROJECT, origin: "tool", toolCallId: "tc" } }]);
  writeSession(home, EXECUTOR, CHILD_ID, "子会话", [{ type: "custom", timestamp: TS, customType: "lifeos_turn_origin", data: { kind: "agent", agentId: OWNER, via: "lifeos_send", initiatorSessionId: PARENT_ID, callId: "tc" } }, um("收到")]);
  writeSession(home, OWNER, USER_SESSION_ID, "用户会话", [{ type: "custom", timestamp: TS, customType: "lifeos_turn_origin", data: { kind: "user" } }, um("你好")]);

  const t0 = Date.now();
  const res = await fetch(`${instance.backendUrl}/api/agents/${OWNER}/projects/${PROJECT}/rows`);
  const body = await res.json();
  const elapsed = Date.now() - t0;
  const rows = body.items ?? [];
  check("HTTP rows 可用且带 participants 字段（后端唯一产出）", rows.length > 0 && rows.every((row) => Array.isArray(row.participants)), `rows=${rows.length} 耗时=${elapsed}ms`);

  const child = rows.find((row) => row.sessionId === CHILD_ID);
  check("跨 Agent 子行 participants = [architect, coder] 两个不同 id（127 条缺陷形态的反向实证）",
    child !== undefined && child.participants.length === 2
    && child.participants[0].id === OWNER && child.participants[1].id === EXECUTOR,
    child === undefined ? "子行缺失" : JSON.stringify(child.participants.map((p) => `${p.kind}:${p.id}`)));

  const userRow = rows.find((row) => row.sessionId === USER_SESSION_ID);
  check("用户会话行 participants = [user, architect]（用户在前，T17 被 0082 取代）",
    userRow !== undefined && userRow.participants.length === 2
    && userRow.participants[0].kind === "user" && userRow.participants[1].id === OWNER,
    userRow === undefined ? "用户行缺失" : JSON.stringify(userRow.participants.map((p) => `${p.kind}:${p.id}`)));

  console.log(failed === 0 ? "\nHTTP 层实测全部通过" : `\n${failed} 条失败`);
} finally {
  await instance.cleanup();
}
process.exit(failed === 0 ? 0 : 1);
