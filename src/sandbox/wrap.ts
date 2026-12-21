// spawnHook 沙箱的执行层（0068 · P2）：把 `bash` 的命令包进 `/usr/bin/sandbox-exec`。
//
// 三件事：
// 1. **每轮主体**：`spawnHook` 只拿到 `{command,cwd,env}`，没有会话上下文；所以主体由
//    `tool-loadout` 的 `before_agent_start` 每轮写入 `setSandboxSubject`（与工具集同源同一归约），
//    spawnHook 用 `env.PI_SESSION_ID` 取回来。取不到 → **guest**（最严，fail-closed）。
// 2. **profile 文件**：内容稳定的 profile 写到 `state/sandbox/<hash>.sb`（0600），同一主体复用一个文件。
//    不用 `-p` 内联：命令要过 shell，多行引号会被吃掉（0068 反串讲里的实测）。
// 3. **fail-closed**：profile 生成抛错 → `spawnHook` **抛错**，该次 bash 直接失败，不降级裸跑；
//    darwin 上二进制不存在同样抛错。Linux/Windows 不支持 → 不包裹 + warn 一次（`channels.sandbox` = planned）。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBashToolDefinition, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { osHomeOf, sandboxBinaryOf, type PathSubject } from "../authorize/path.ts";
import { resolveHome } from "../home.ts";
import { log } from "../logging.ts";
import { buildSandboxProfile, type SandboxNetwork } from "./profile.ts";

/** 每轮主体（`tool-loadout` 写、spawnHook 读）。键 = Pi 会话 id。 */
const subjectBySession = new Map<string, PathSubject>();
/**
 * 每轮的 **Task 工作区**（Task 0011）：`spawnHook` 同样拿不到会话 scope，
 * 所以与主体一起由 `tool-loadout` 每轮写入（两个值同一归约入口，不分家）。
 */
const taskWorktreeBySession = new Map<string, string>();

export function setSandboxTaskWorktree(sessionId: string | undefined, worktree: string | undefined): void {
  if (sessionId === undefined || sessionId === "") return;
  if (worktree === undefined || worktree.trim() === "") { taskWorktreeBySession.delete(sessionId); return; }
  taskWorktreeBySession.set(sessionId, worktree);
}

export function sandboxTaskWorktreeOfSession(sessionId: string | undefined): string | undefined {
  return sessionId === undefined ? undefined : taskWorktreeBySession.get(sessionId);
}

export function setSandboxSubject(sessionId: string | undefined, subject: PathSubject): void {
  if (sessionId === undefined || sessionId === "") return;
  subjectBySession.set(sessionId, subject);
}

export function sandboxSubjectOfSession(sessionId: string | undefined): PathSubject {
  // 取不到会话 id / 没记录过 → 最严（guest）。**不是** agent：默认放宽就是新的洞。
  return (sessionId !== undefined ? subjectBySession.get(sessionId) : undefined) ?? { kind: "guest" };
}

/** 只给测试：清空每轮主体（家目录/会话切换时避免串）。 */
export function resetSandboxSubjects(): void {
  subjectBySession.clear();
  taskWorktreeBySession.clear();
}

export type SandboxConfig = { network: SandboxNetwork };

/**
 * 读 `config/sandbox.json`（owner-only 写）。**缺省 = `{network:"allow"}`（Task 0084，用户拍板：先全开，有需要再加关闭开关）**；
 * 文件不存在 / 坏 JSON / 值不认识 → **allow**；只有显式 `{"network":"deny"}` 才关（"以后要关"不用改代码）。
 * spawnHook 是同步接口，所以这里用同步读（文件小、每轮一次可接受）。
 */
export function readSandboxConfig(home: string = resolveHome()): SandboxConfig {
  const path = join(home, "config", "sandbox.json");
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { network: "allow" };            // 文件不存在 = 默认 allow（0084 反转；最常见路径，不 warn）
  }
  try {
    const parsed = JSON.parse(text) as { network?: unknown };
    if (parsed.network === "deny") return { network: "deny" };   // 显式关（唯一 deny 入口）
    if (parsed.network === "allow" || parsed.network === undefined) return { network: "allow" };
    void log.warn("sandbox", "config", "config/sandbox.json 的 network 值不认识，按默认 allow 处理", {
      details: { value: String(parsed.network) },
    });
    return { network: "allow" };
  } catch (error) {
    void log.warn("sandbox", "config", "config/sandbox.json 不是合法 JSON，按默认 allow 处理", {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
    return { network: "allow" };
  }
}

const quoteShell = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

let warnedUnsupported = false;

/** 不支持的平台：只 warn 一次。 */
function unsupportedBinary(): undefined {
  if (!warnedUnsupported) {
    warnedUnsupported = true;
    void log.warn("sandbox", "unsupported", "当前平台没有可用的 OS 沙箱（macOS 用 sandbox-exec；Linux 需 bubblewrap，本轮未验证；Windows 不支持）——bash 不会被包裹", {
      details: { platform: process.platform },
    });
  }
  return undefined;
}

/** profile 文件（内容哈希命名 → 同一 profile 复用；0600）。 */
function profileFileOf(home: string, profile: string): string {
  const dir = join(home, "state", "sandbox");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${createHash("sha256").update(profile).digest("hex").slice(0, 16)}.sb`);
  if (!existsSync(file)) writeFileSync(file, profile, { mode: 0o600 });
  return file;
}

export type SandboxWrapOptions = {
  /** 当前 agent（写允许集里"自己的层"）。 */
  agentId?: string;
  /** 测试注入：改二进制路径（`""` = 缺失）/ 家目录 / 主体来源。 */
  executable?: string;
  lifeosHome?: string;
  osHome?: string;
  buildProfile?: typeof buildSandboxProfile;
  subjectOf?: (env: NodeJS.ProcessEnv) => PathSubject;
};

/**
 * 把一条命令包成"沙箱里的一条命令"（同步；抛错 = 拒执行，Pi 会把错误交给模型）。
 */
export function wrapBashCommand(
  input: { command: string; cwd: string; env: NodeJS.ProcessEnv },
  options: SandboxWrapOptions = {},
): string {
  const executable = options.executable ?? sandboxBinaryOf();
  if (executable === undefined || executable === "") {
    if (options.executable === undefined) {
      unsupportedBinary();
      return input.command;               // 不支持的平台：不包裹（已 warn；channels 也是 planned）
    }
    // 显式注入的缺失（测试 A5）= darwin 上二进制不见了 → fail-closed
    void log.warn("sandbox", "missing", "sandbox-exec 不存在，按 fail-closed 拒绝执行", { details: { executable } });
    throw new Error("沙箱二进制不存在，已拒绝执行（fail-closed）：/usr/bin/sandbox-exec");
  }
  const home = options.lifeosHome ?? resolveHome();
  const osHome = options.osHome ?? osHomeOf();
  const sessionId = typeof input.env.PI_SESSION_ID === "string" ? input.env.PI_SESSION_ID : undefined;
  const subject = (options.subjectOf ?? (() => sandboxSubjectOfSession(sessionId)))(input.env);
  const taskWorktree = sandboxTaskWorktreeOfSession(sessionId);
  const config = readSandboxConfig(home);
  let profile: string;
  try {
    profile = (options.buildProfile ?? buildSandboxProfile)({
      subject, cwd: input.cwd, ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
      ...(taskWorktree !== undefined ? { taskWorktree } : {}),
      network: config.network, lifeosHome: home, osHome,
    });
  } catch (error) {
    void log.warn("sandbox", "profile", "profile 生成失败，按 fail-closed 拒绝执行", {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
    throw new Error(`沙箱 profile 生成失败，已拒绝执行（fail-closed）：${error instanceof Error ? error.message : String(error)}`);
  }
  const file = profileFileOf(home, profile);
  return `${quoteShell(executable)} -f ${quoteShell(file)} /bin/bash -lc ${quoteShell(input.command)}`;
}

/**
 * 带沙箱的 bash 工具定义（**custom tool**；名字 `bash` 覆盖 Pi 的内置定义——
 * `agent-session.js:3050` 的 `definitionRegistry.set(tool.definition.name, …)`）。
 *
 * 为什么不用 `baseToolsOverride`：它只在 AgentSession 的构造配置里，`createAgentSession()` 不透传；
 * `customTools` 是公开面，且与 0065 的 `setActiveTools`（按名字）不冲突。
 */
export function sandboxedBashToolDefinition(
  cwd: string,
  options: SandboxWrapOptions & { enabled?: boolean } = {},
): ToolDefinition | undefined {
  if (options.enabled === false) return undefined;
  if ((options.executable ?? sandboxBinaryOf()) === undefined) {
    unsupportedBinary();
    return undefined;
  }
  const wrapOptions: SandboxWrapOptions = options;
  // 类型对齐：`customTools` 要的是 extensions 的 `ToolDefinition`（details 泛型是 `unknown`），
  // 而 `createBashToolDefinition` 的 details 是 `BashToolDetails | undefined`；在
  // `exactOptionalPropertyTypes` 下二者不互相赋值，但**运行时是同一个对象形状**（Pi 内置 bash 也是它）。
  // 只在这里做一次显式断言，不扩散到调用方。
  return createBashToolDefinition(cwd, {
    spawnHook: (context) => ({
      ...context,
      command: wrapBashCommand({ command: context.command, cwd: context.cwd, env: context.env }, wrapOptions),
    }),
  }) as unknown as ToolDefinition;
}
