// 外部工具包装层（Task 0085）：Agent **不裸调外部命令**，每个外部工具 = 一个 `lifeos_ext_<name>`。
//
// 为什么（用户 2026-12-20 拍板）：裸用外部工具会同时踩三件事——①状态目录不受我们管（沙箱写被拒）；
// ②网络/权限没有按工具的粒度；③谁在什么时候跑了什么，只剩 bash 命令串，没有结构化记录。
// 包装层把这三件从"每个工具各修一次"变成"一处定义、处处生效"。
//
// 六条统一处理（都在这里的 `runExtTool`，单个包装只声明差异）：
// 1. **状态目录 / HOME 重定向**：子进程 `HOME=<LIFEOS_HOME>/state/ext/<name>`（不改外部工具代码）；
// 2. **权限档**：由 `TOOL_POLICY` 按工具粒度决定（工厂不判；注册点声明）；
// 3. **action 白名单**：白名单外一律拒（`ext_action_not_allowed`）——`login/add/update` 这类要用户在场的动作
//    不进白名单，就不可能有"Agent 自己登录"的路径；
// 4. **审计 + 结构化日志**：每次调用记 `ext_tool_run`（actor / tool / action / exitCode / durationMs），
//    **不记参数正文**（只记参数个数与总长度）；
// 5. **错误归一**：超时 → `ext_timeout`；二进制缺失 → `ext_not_installed`（附安装提示）；非零退出 → 原样回 stderr 尾部；
// 6. **超时 + 输出上限**：默认 60s、上限 300s；stdout/stderr 各截 32KB，超出标 `truncated`。
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const EXT_DEFAULT_TIMEOUT_MS = 60_000;
export const EXT_MAX_TIMEOUT_MS = 300_000;
export const EXT_OUTPUT_LIMIT_BYTES = 32 * 1024;

/** 一个外部工具的声明（单个包装只写这些差异）。 */
export type ExtToolSpec = {
  /** 工具短名（`agent-reach`）——`lifeos_ext_<name>` 与状态目录都用它。 */
  name: string;
  /** 可执行文件名（走 PATH）。 */
  bin: string;
  /** 允许的 action；**不在表里的一律拒**。 */
  allowedActions: readonly string[];
  /** 参数规则：默认 `[action, ...args]`（少数工具的子命令形状不同才覆盖）。 */
  argvOf?: (action: string, args: readonly string[]) => string[];
  /** 缺二进制时的提示（写清怎么装）。 */
  installHint?: string;
  /** 每个 action 额外允许的参数个数上限（防把整段脚本塞进 args）。 */
  maxArgs?: number;
  /** 单个参数最大长度（默认 512）。 */
  maxArgLength?: number;
};

export type ExtRunInput = {
  action: string;
  args?: readonly string[];
  timeoutMs?: number;
  /** 执行者（agentId；owner/系统路径传 "owner"）。 */
  actor?: string;
};

export type ExtRunResult = {
  ok: boolean;
  tool: string;
  action: string;
  actor: string;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** 归一后的错误码：`ext_action_not_allowed` / `ext_not_installed` / `ext_timeout` / `ext_bad_args` / `ext_failed`。 */
  error?: string;
};

export type ExtRunDeps = {
  lifeosHome: string;
  /** 注入：测试替身（默认真 spawn）。 */
  spawnFn?: typeof spawn;
  /** 注入：审计（默认 `recordAudit`；测试可换 collector）。 */
  audit?: (entry: { action: "ext_tool_run"; actor?: string; detail: string }) => void;
  /** 注入：二进制存在性（测试可强制"未安装"）。 */
  binExists?: (bin: string) => boolean;
};

/** 状态目录（HOME 重定向落点）——与 Task 0084 的 `ext-state` 规则同址，不另写一份放行规则。 */
export function extHomeOf(lifeosHome: string, name: string): string {
  return join(lifeosHome, "state", "ext", name);
}

const limit = (text: string): { text: string; cut: boolean } =>
  text.length <= EXT_OUTPUT_LIMIT_BYTES
    ? { text, cut: false }
    : { text: text.slice(0, EXT_OUTPUT_LIMIT_BYTES), cut: true };

/**
 * 跑一次外部工具（六条统一处理的唯一实现）。
 *
 * 注意：所有失败都以 `ExtRunResult` 返回（不抛）——调用方（工具）负责把它渲染成给模型看的文本；
 * 只有"参数形状非法"这类编程错误才走 errorCode，不抛异常。
 */
export async function runExtTool(spec: ExtToolSpec, input: ExtRunInput, deps: ExtRunDeps): Promise<ExtRunResult> {
  const startedAt = Date.now();
  const actor = input.actor ?? "unknown";
  const args = [...(input.args ?? [])];
  const finish = (patch: Partial<ExtRunResult>): ExtRunResult => {
    const result: ExtRunResult = {
      ok: false, tool: spec.name, action: input.action, actor,
      exitCode: null, durationMs: Date.now() - startedAt,
      stdout: "", stderr: "", truncated: false,
      ...patch,
    };
    // 审计：只记 action 与参数规模，不记正文（不把用户数据写进审计）。
    const detail = `tool=${spec.name},action=${input.action},exit=${String(result.exitCode)},ms=${result.durationMs},args=${args.length},argChars=${args.reduce((sum, item) => sum + item.length, 0)}${result.error !== undefined ? `,error=${result.error}` : ""}`;
    try {
      deps.audit?.({ action: "ext_tool_run", actor, detail });
    } catch { /* 审计失败不阻断调用（与 recordAudit 的吞错口径一致） */ }
    return result;
  };

  // ③ action 白名单
  if (!spec.allowedActions.includes(input.action)) {
    return finish({
      error: "ext_action_not_allowed",
      stderr: `action "${input.action}" 不在允许列表里（允许：${spec.allowedActions.join("/")}）。需要用户在场的动作请让用户执行。`,
    });
  }

  // 参数形状（长度/个数上限，防把整段脚本塞进来）
  const maxArgs = spec.maxArgs ?? 16;
  const maxArgLength = spec.maxArgLength ?? 512;
  if (args.length > maxArgs) return finish({ error: "ext_bad_args", stderr: `参数过多：${args.length} > ${maxArgs}` });
  const tooLong = args.find((item) => item.length > maxArgLength);
  if (tooLong !== undefined) return finish({ error: "ext_bad_args", stderr: `单个参数过长（>${maxArgLength}）` });

  // ⑤ 二进制缺失
  if (deps.binExists !== undefined && !deps.binExists(spec.bin)) {
    return finish({
      error: "ext_not_installed",
      stderr: `${spec.bin} 未安装或不在 PATH 上。${spec.installHint ?? ""}`.trim(),
    });
  }

  // ① 状态目录 + HOME 重定向
  const home = extHomeOf(deps.lifeosHome, spec.name);
  try {
    mkdirSync(home, { recursive: true });
  } catch (error) {
    return finish({ error: "ext_not_installed", stderr: `状态目录创建失败：${error instanceof Error ? error.message : String(error)}` });
  }

  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? EXT_DEFAULT_TIMEOUT_MS, 1_000), EXT_MAX_TIMEOUT_MS);
  const argv = (spec.argvOf ?? ((action, rest) => [action, ...rest]))(input.action, args);
  const spawnFn = deps.spawnFn ?? spawn;

  return await new Promise<ExtRunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawnFn(spec.bin, argv, {
      env: { ...process.env, HOME: home },   // ① 状态目录：外部工具把它当自己的家
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
      resolve(finish({ error: "ext_timeout", stderr: `超时（${timeoutMs}ms）已终止：${limit(stderr).text}` }));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = (error as NodeJS.ErrnoException).code;
      resolve(finish({
        error: code === "ENOENT" ? "ext_not_installed" : "ext_failed",
        stderr: code === "ENOENT" ? `${spec.bin} 未安装或不在 PATH 上。${spec.installHint ?? ""}`.trim() : error.message,
      }));
    });
    child.on("close", (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = limit(stdout);
      const err = limit(stderr);
      resolve(finish({
        ok: exitCode === 0,
        exitCode,
        stdout: out.text,
        stderr: err.text,
        truncated: out.cut || err.cut,
        ...(exitCode === 0 ? {} : { error: "ext_failed" }),
      }));
    });
  });
}

/** 把结果渲染成给模型看的文本（工具层复用；集中一处口径）。 */
export function renderExtResult(result: ExtRunResult): string {
  const header = result.ok
    ? `${result.tool} ${result.action} 成功（${result.durationMs}ms）`
    : `${result.tool} ${result.action} 失败：${result.error ?? "unknown"}${result.exitCode !== null ? `（exit ${result.exitCode}）` : ""}`;
  const parts = [header];
  if (result.stdout.trim() !== "") parts.push(`--- stdout ---\n${result.stdout.trim()}`);
  if (result.stderr.trim() !== "") parts.push(`--- stderr ---\n${result.stderr.trim()}`);
  if (result.truncated) parts.push(`（输出已截断到 ${EXT_OUTPUT_LIMIT_BYTES} 字节）`);
  return parts.join("\n");
}
