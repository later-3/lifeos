// 0066 · Pi SDK 依赖面探针（升级 1.6.0 → 1.10.0）。
//
// 为什么这条最重要：我们"跟着 SDK 走 + 需要的能力自己加"的前提是**能立刻发现依赖面变了**。
// 这里把 Life OS 实际用到的 Pi 面逐条钉住——下次升级若断了，这里先红，而不是运行时静默失去能力。
//
// 覆盖（对应任务书第 2 件）：
//   1 导出（createAgentSession / SessionManager / SettingsManager / ModelRuntime / DefaultResourceLoader /
//     sessionEntryToContextMessages / defineTool）；
//   2 扩展钩子（tool_call / before_agent_start / setActiveTools / getAllTools）——d.ts 文本 + 我们的扩展能注册；
//   3 createBashTool + spawnHook **真的被调用**（按 `examples/extensions/bash-spawn-hook.ts` 的用法）；
//   4 会话 API（appendCustomEntry / getBranch / appendMessage / open）；
//   5 默认工具仍是 8 个内置，codemode / MCP 是**可选扩展**而不是默认工具；
//   6 SessionManager.open 的落点契约（1.8.0 breaking）：传 sessionDir 时 newSession 落在该目录。
//
// 活性（A6）：把 spawnHook 探针里的 hook 去掉（`spawnHook` 不传）→ "hook 收到 command 且改写生效"必红。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createAgentSession, createBashTool, createCodemodeExtension, createCodingTools, createMcpExtension,
  createReadOnlyTools, DefaultResourceLoader, defineTool, ModelRuntime, SessionManager,
  sessionEntryToContextMessages, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createLifeOsToolGuardExtension } from "../src/tool-guard.ts";
import { createLifeOsToolLoadoutExtension } from "../src/tool-loadout.ts";

const PI_DIST = join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist");

let base;
before(async () => { base = await mkdtemp(join(tmpdir(), "lifeos-pi-surface-")); });
after(() => { /* 临时目录留给系统清理（只读探针，无副作用） */ });

// ── 1 导出 ───────────────────────────────────────────────────────────

test("导出面：Life OS 依赖的 Pi 入口全部存在且类型正确", () => {
  for (const [name, value] of Object.entries({
    createAgentSession, SessionManager, SettingsManager, ModelRuntime, DefaultResourceLoader,
    sessionEntryToContextMessages, defineTool,
  })) {
    assert.ok(value !== undefined, `Pi 导出丢失：${name}`);
  }
  assert.equal(typeof createAgentSession, "function");
  assert.equal(typeof SessionManager, "function");
  assert.equal(typeof SessionManager.open, "function", "SessionManager.open 是静态方法");
  assert.equal(typeof defineTool, "function");
  assert.equal(typeof sessionEntryToContextMessages, "function");
  assert.equal(typeof ModelRuntime, "function");
  assert.equal(typeof DefaultResourceLoader, "function");
  assert.equal(typeof SettingsManager, "function");
});

// ── 2 扩展钩子 ───────────────────────────────────────────────────────

test("扩展钩子：d.ts 仍声明 tool_call / before_agent_start / setActiveTools / getAllTools", async () => {
  const types = await readFile(join(PI_DIST, "core", "extensions", "types.d.ts"), "utf8");
  assert.ok(types.includes('on(event: "tool_call"'), "ExtensionAPI.on('tool_call') 仍在");
  assert.ok(types.includes('on(event: "before_agent_start"'), "ExtensionAPI.on('before_agent_start') 仍在");
  assert.match(types, /setActiveTools\(toolNames: string\[\]\): void;/, "setActiveTools 签名仍在");
  assert.match(types, /getAllTools\(\): ToolInfo\[\];/, "getAllTools 签名仍在");
  assert.match(types, /getActiveTools\(\): string\[\];/, "getActiveTools 签名仍在");
});

test("扩展钩子：我们的两个扩展能在假 pi 上注册（tool-guard 的 tool_call、loadout 的 before_agent_start）", () => {
  const makeFakePi = () => {
    const handlers = [];
    return {
      handlers,
      on: (event, handler) => handlers.push({ event, handler }),
      getAllTools: () => [],
      getActiveTools: () => [],
      setActiveTools: () => {},
    };
  };
  const guardPi = makeFakePi();
  createLifeOsToolGuardExtension("lifeosagent").factory(guardPi);
  assert.deepEqual(guardPi.handlers.map((entry) => entry.event), ["tool_call"]);

  const loadoutPi = makeFakePi();
  createLifeOsToolLoadoutExtension("lifeosagent").factory(loadoutPi);
  assert.deepEqual(loadoutPi.handlers.map((entry) => entry.event), ["before_agent_start"]);
});

// ── 3 spawnHook 真被调用 ─────────────────────────────────────────────

test("spawnHook：createBashTool 接受 spawnHook，且 hook 收到的 command 被真的改写执行", async () => {
  const seen = [];
  const tool = createBashTool(base, {
    spawnHook: ({ command, cwd, env }) => {
      seen.push(command);
      return { command: "echo FROM-SPAWN-HOOK", cwd, env: { ...env, PI_PROBE: "1" } };
    },
  });
  assert.equal(tool.name, "bash");
  const result = await tool.execute("probe-1", { command: "echo ORIGINAL" }, undefined, undefined);
  const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("");
  assert.deepEqual(seen, ["echo ORIGINAL"], "hook 收到原命令");
  assert.match(text, /FROM-SPAWN-HOOK/, "hook 的改写真的被执行（不是只存了回调）");
  assert.doesNotMatch(text, /^ORIGINAL$/m, "原命令没有被执行");
});

// ── 4 会话 API ───────────────────────────────────────────────────────

test("会话 API：appendCustomEntry / getBranch / appendMessage 在实例上，open 在类上", async () => {
  const dir = join(base, "sessions-api");
  const manager = SessionManager.create(base, dir);
  for (const name of ["appendCustomEntry", "getBranch", "appendMessage", "getSessionFile", "appendSessionInfo"]) {
    assert.equal(typeof manager[name], "function", `SessionManager 实例缺少 ${name}`);
  }
  assert.equal(typeof SessionManager.open, "function");
});

// ── 5 默认工具仍是 8 个内置；codemode / MCP 是可选扩展 ────────────────

test("默认工具：8 个内置的构造函数都在；ToolName 联合仍是这 8 个", async () => {
  const { createReadTool, createPowerShellTool, createEditTool, createWriteTool, createGrepTool, createFindTool, createLsTool } =
    await import("@earendil-works/pi-coding-agent");
  for (const [name, value] of Object.entries({ createReadTool, createBashTool, createPowerShellTool, createEditTool, createWriteTool, createGrepTool, createFindTool, createLsTool })) {
    assert.equal(typeof value, "function", `内置工具构造器丢失：${name}`);
  }
  const dts = await readFile(join(PI_DIST, "core", "tools", "index.d.ts"), "utf8");
  const match = /export type ToolName = ([^;]+);/.exec(dts);
  assert.ok(match !== null, "ToolName 联合仍在");
  const names = [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]).sort();
  assert.deepEqual(names, ["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"],
    `Pi 内置工具集合变了：${names.join(",")}`);
});

test("默认工具：codemode / MCP 是可选扩展（不是工具）；组合工具集里没有它们", async () => {
  // 两者都是**工厂函数**（要显式注册才会出现），不是默认工具。
  assert.equal(typeof createCodemodeExtension, "function");
  assert.equal(typeof createMcpExtension, "function");
  const coding = createCodingTools(base).map((tool) => tool.name);
  const readOnly = createReadOnlyTools(base).map((tool) => tool.name);
  const all = [...coding, ...readOnly];
  assert.deepEqual([...new Set(all)].sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"], "组合工具集 = 8 个内置的子集，没有 codemode/MCP");
  for (const name of all) {
    assert.ok(!name.startsWith("mcp__"), `MCP 工具不得默认出现：${name}`);
    assert.notEqual(name, "codemode", "codemode 不得默认出现");
  }
});

// ── 6 SessionManager.open 落点契约（1.8.0 breaking 的核对）────────────

test("SessionManager.open：显式传 sessionDir 时，newSession 落在该目录（与升级前的调用口径一致）", async () => {
  const dirA = join(base, "sessions-open-a");
  const cwdB = join(base, "cwd-b");
  await mkdir(cwdB, { recursive: true });
  // 先建一份会话文件
  const created = SessionManager.create(cwdB, dirA);
  created.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: Date.now() });
  const file = created.getSessionFile();
  assert.ok(typeof file === "string" && dirname(file) === dirA, "create 落在传入的 sessionDir");

  // 我们的调用口径：`SessionManager.open(path, dir, cwd)` —— 三参都传（见 src/agent-host.ts:912）。
  const reopened = SessionManager.open(file, dirA, cwdB);
  const next = reopened.newSession();
  assert.ok(typeof next === "string", "newSession 返回新文件路径");
  assert.equal(dirname(next), dirA,
    "显式 sessionDir 被尊重：新会话落在 dirA（而不是 1.8.0 的 cwd 默认目录）");
  assert.notEqual(dirname(next), join(cwdB, ".pi"), "不是 cwd 的默认目录");
});
