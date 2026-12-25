// 实例生命周期编排（Task 0009）：restart 的计划与执行。
//
// 本质：restart 工具在**旧实例进程内**跑（02-design §三）——preflight/merge/install/build/
// warm-up/drain 在进程内做；bare 模式的 kill 与 start、supervised 模式的 verify 交给
// detached runner（进程死了编排不能死）。全部 IO 经 `RestartIo` 注入，UT 换 fake。
import { LIFE_AGENT_ID } from "./tool-policy.ts";
import { join } from "node:path";
import { preflightAllows } from "./instance-doctor.ts";
import type { DoctorReport } from "./instance-doctor.ts";

export type RestartMode = "supervised" | "bare";

export interface PlanStep {
  step: number;
  kind: string;
  description: string;
}

/** restart 的权限双闸（02-design §六）：TOOL_POLICY admin + 执行层硬校验 life agent。 */
export function restartAllowed(input: { toolAccess: string | undefined; agentId: string | undefined }): { ok: boolean; reason?: string } {
  if (input.toolAccess !== "admin") return { ok: false, reason: "forbidden_not_admin: lifeos_instance_restart 是 admin 档工具" };
  if (input.agentId !== LIFE_AGENT_ID) return { ok: false, reason: `forbidden_not_life_agent: 重启用户实例仅限 life agent（${LIFE_AGENT_ID}），当前 ${input.agentId ?? "unknown"}` };
  return { ok: true };
}

/** preflight 门：doctor 有 fail → 阻断（warn 不阻断，见 instance-doctor.preflightAllows）。 */
export function buildRestartPlan(input: { mode: RestartMode; skipBuild: boolean; source: string }): PlanStep[] {
  const steps: PlanStep[] = [
    { step: 0, kind: "preflight", description: "doctor 体检；任一 fail 阻断（warn 只提示）" },
  ];
  if (input.source !== "main") {
    steps.push({ step: 1, kind: "merge", description: `把 ${input.source} 合到 main（冲突 → 停，不自动解）` });
  }
  steps.push({ step: 2, kind: "install", description: "pnpm install --frozen-lockfile（失败 → 停）" });
  if (input.mode === "bare" && !input.skipBuild) {
    steps.push({ step: 3, kind: "build", description: "pnpm build（bare 才需要；supervised 直接执行 src）" });
  }
  steps.push({ step: 4, kind: "warm-up", description: "临时端口起新代码（LIFEOS_WARMUP=1）→ 轮询 /api/runtime ≤20s；失败 kill 临时实例、不动旧实例" });
  steps.push({ step: 5, kind: "drain", description: "排空：新回合立刻 503，running 跑完" });
  if (input.mode === "bare") {
    steps.push({ step: 6, kind: "runner", description: "detached runner：等 running 清零 → kill 安全闸 → SIGTERM/5s/SIGKILL → 确认端口释放" });
    steps.push({ step: 7, kind: "runner", description: "runner：detached 起新实例（cwd=仓根）" });
    steps.push({ step: 8, kind: "runner", description: "runner：verify（新 pid + 端口 + D1）→ jsonl + latest" });
  } else {
    steps.push({ step: 6, kind: "sighup", description: "写请求票据 → SIGHUP supervisor（核票后由它 drain+wait+重启子进程）" });
    steps.push({ step: 7, kind: "runner", description: "detached runner：verify 四要素（同一 supervisor + 新子 pid + 端口 + D1 ok）" });
    steps.push({ step: 8, kind: "runner", description: "runner：写 jsonl + latest（超时 = failed，不静默）" });
  }
  return steps;
}

export interface RestartResult {
  ok: boolean;
  mode?: RestartMode;
  message: string;
  plan: PlanStep[];
  oldPid?: number;
  supervisorPid?: number;
  runnerPid?: number;
  detail?: string;
}

/** 编排的全部 IO（真机实现见 createNodeRestartIo；UT 用 fake 记调用序列）。 */
export interface RestartIo {
  now(): number;
  pidOnPort(port: number): number | undefined;
  parentCommandOf(pid: number): string | undefined;
  supervisorPidOf(childPid: number): number | undefined;
  /** 旧实例 /api/runtime 的 bootId（kill 闸的 HTTP 自证证据；读不到 undefined）。 */
  runtimeBootId(port: number): string | undefined;
  runDoctor(): DoctorReport;
  exec(command: string, args: string[], cwd: string): Promise<{ ok: boolean; output: string }>;
  spawnWarmup(input: { mode: RestartMode; tempPort: number }): { waitExit(): Promise<void>; stop(): void; tail(): string };
  waitForRuntime(port: number, timeoutMs: number): Promise<boolean>;
  spawnRunner(args: string[]): number;
  writeTicket(ticket: { supervisorPid: number; childPid: number; requestedAt: number }): void;
  signalSupervisor(supervisorPid: number): void;
  setDraining(value: boolean): void;
  recordJsonl(entry: Record<string, unknown>): void;
  /** node_modules 是否为软链（worktree 场景）——真机 P4 发现：此时 install 会试图重装主仓依赖，必须跳过。 */
  nodeModulesSymlinked(): boolean;
  /** 重启 pending（Task 0013）：杀进程前写，新实例启动时唤醒 life agent。 */
  writePendingRestart(pending: { task: string | null; initiator: { kind: "agent" | "user"; id: string }; oldPid: number | null; at: number; projectId?: string; featureId?: string; taskId?: string; initiatorAgentId?: string; initiatorSessionId?: string }): void;
}

export const WARMUP_TIMEOUT_MS = 20_000;

export async function executeRestart(io: RestartIo, input: { source: string; skipBuild: boolean; dryRun: boolean; port: number; repoRoot: string; task?: string | null; initiator?: { kind: "agent" | "user"; id: string }; projectId?: string; featureId?: string; taskId?: string; initiatorAgentId?: string; initiatorSessionId?: string }): Promise<RestartResult> {
  const mode = detectMode(io, input.port);
  const plan = buildRestartPlan({ mode, skipBuild: input.skipBuild, source: input.source });
  const startedAt = io.now();

  // —— 0 preflight ——（0014①：bare && !skipBuild 的计划里确有 build 步骤（step 3）→ D1「产物比进程新」
  // 是「刚 build 完还没 restart」的正常中间态，放行；其余 fail 照旧阻断。warn 不阻断。）
  const report = io.runDoctor();
  const gate = preflightAllows(report, { allowStaleBuild: mode === "bare" && !input.skipBuild });
  if (!gate.ok) {
    return { ok: false, mode, plan, message: `preflight 不通过：${gate.blockers.join(",")} 是 fail（warn 不阻断）。先处理再重启。`, detail: report.summary };
  }
  if (input.dryRun) {
    return {
      ok: true, mode, plan,
      message: `dryRun：preflight 通过（${report.summary}）。以下是将要执行的步骤，未做任何写操作：\n`
        + plan.map((s) => `${s.step}. [${s.kind}] ${s.description}`).join("\n"),
      detail: JSON.stringify(report.checks),
    };
  }

  const record = (step: string, detail: Record<string, unknown> = {}): void =>
    io.recordJsonl({ step, mode, startedAt, ...detail });

  // —— 1 merge（source=main 跳过）——
  if (input.source !== "main") {
    const branch = await io.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], input.repoRoot);
    if (!branch.ok || branch.output.trim() !== "main") {
      return { ok: false, mode, plan, message: `merge 前置失败：main worktree 不在 main 分支（${branch.output.trim() || "未知"}）。不自动切换。` };
    }
    const merge = await io.exec("git", ["merge", input.source, "--no-edit"], input.repoRoot);
    if (!merge.ok) {
      await io.exec("git", ["merge", "--abort"], input.repoRoot);
      return { ok: false, mode, plan, message: `merge 冲突：已回滚（不自动解）。输出尾部：${merge.output.slice(-400)}` };
    }
    record("merge", { source: input.source });
  }

  // —— 2 install ——
  // 真机发现（P4，0009）：worktree 的 node_modules 是指向主仓的软链，此时 pnpm install 会
  // 试图删掉主仓的依赖重装（对用户实例是事故）。软链 → 跳过 install 并留痕；
  // 生产路径（主仓实例）node_modules 是实体目录，install 照常。
  if (io.nodeModulesSymlinked()) {
    record("install-skipped", { reason: "node_modules 是软链（worktree）：install 会重装主仓依赖，已跳过" });
  } else {
    const install = await io.exec("pnpm", ["install", "--frozen-lockfile"], input.repoRoot);
    if (!install.ok) {
      return { ok: false, mode, plan, message: `install 失败（lock 不一致或依赖错误）：${install.output.slice(-400)}` };
    }
    record("install");
  }

  // —— 3 build（bare 才需要）——
  if (mode === "bare" && !input.skipBuild) {
    const build = await io.exec("pnpm", ["build"], input.repoRoot);
    if (!build.ok) {
      return { ok: false, mode, plan, message: `build 失败：${build.output.slice(-400)}` };
    }
    record("build");
  }

  // —— 4 warm-up（临时端口；失败不动旧实例）——
  const oldPid = io.pidOnPort(input.port);
  const tempPort = input.port + 1;
  const warmup = io.spawnWarmup({ mode, tempPort });
  const up = await io.waitForRuntime(tempPort, WARMUP_TIMEOUT_MS);
  warmup.stop();
  if (!up) {
    return {
      ok: false, mode, plan,
      message: `warm-up 失败：新代码在临时端口 ${tempPort} 未能在 ${WARMUP_TIMEOUT_MS / 1000}s 内起来——**旧实例未动**。日志尾部：\n${warmup.tail()}`,
    };
  }
  record("warm-up", { tempPort });

  // —— 5 drain ——
  /*
   * Task 0013（#210）：**杀进程前**把"还有一件事没交代"落盘（放在 drain 之前：drain 一开就是“准备走”）。
   * 旧实例即将消失，工具调用栈也一起消失——“我完成了”这句回执永远发不出去。
   * 新实例启动时扫它并主动唤醒 life agent（见 `instance-pending-wake.ts`）。
   * 写失败不阻断重启（回执是跳责用的，重启是用户等的事）。
   */
  try {
    io.writePendingRestart({
      task: input.task ?? null,
      initiator: input.initiator ?? { kind: "agent", id: "unknown" },
      oldPid: oldPid ?? null,
      at: io.now(),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.featureId !== undefined ? { featureId: input.featureId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.initiatorAgentId !== undefined ? { initiatorAgentId: input.initiatorAgentId } : {}),
      ...(input.initiatorSessionId !== undefined ? { initiatorSessionId: input.initiatorSessionId } : {}),
    });
    record("pending-written", { initiator: input.initiator ?? { kind: "agent", id: "unknown" }, oldPid: oldPid ?? null });
  } catch (error) {
    record("pending-write-failed", { message: error instanceof Error ? error.message : String(error) });
  }
  io.setDraining(true);
  record("drain");

  // —— 6-8 交接 ——
  if (mode === "bare") {
    const oldBootId = oldPid !== undefined ? io.runtimeBootId(input.port) : undefined;
    const runnerPid = io.spawnRunner([
      join(input.repoRoot, "scripts", "instance-restart-runner.mjs"), "--mode", "bare-restart",
      "--root", input.repoRoot, "--port", String(input.port),
      ...(oldPid !== undefined ? ["--old-pid", String(oldPid)] : []),
      ...(oldBootId !== undefined ? ["--expect-boot-id", oldBootId] : []),
      "--started-at", String(startedAt),
    ]);
    return {
      ok: true, mode, plan, ...(oldPid !== undefined ? { oldPid } : {}), runnerPid,
      message: `bare 模式：已交接 detached runner（pid ${runnerPid}）做 stop→start→verify。本进程即将被停——响应送达后重启开始；恢复后用 lifeos_instance_doctor 验 D1。`,
    };
  }
  // supervised：票据 → SIGHUP；runner 只做 verify
  if (oldPid === undefined) {
    io.setDraining(false);
    return { ok: false, mode, plan, message: "supervised 判据失效：端口上没有进程（preflight 后实例退出了？）。重跑 doctor。" };
  }
  const supervisorPid = io.supervisorPidOf(oldPid);
  if (supervisorPid === undefined) {
    io.setDraining(false);
    return { ok: false, mode, plan, message: "supervised 判据失效：读不到父进程（dev-supervisor）。重跑 doctor。" };
  }
  io.writeTicket({ supervisorPid, childPid: oldPid, requestedAt: io.now() });
  const runnerPid = io.spawnRunner([
    join(input.repoRoot, "scripts", "instance-restart-runner.mjs"), "--mode", "verify-supervised",
    "--root", input.repoRoot, "--port", String(input.port),
    "--supervisor-pid", String(supervisorPid), "--child-pid", String(oldPid),
    "--started-at", String(startedAt),
  ]);
  io.signalSupervisor(supervisorPid);
  record("sighup", { supervisorPid, childPid: oldPid, runnerPid });
  return {
    ok: true, mode, plan, oldPid, supervisorPid, runnerPid,
    message: `supervised 模式：已核票 + SIGHUP supervisor（pid ${supervisorPid}）。它会在本回合结束后 drain+wait+重启子进程；verify-only runner（pid ${runnerPid}）写四要素结果。恢复后用 lifeos_instance_doctor 验 D1。`,
  };
}

export function detectMode(io: { pidOnPort(port: number): number | undefined; parentCommandOf(pid: number): string | undefined }, port: number): RestartMode {
  const pid = io.pidOnPort(port);
  if (pid === undefined) return "bare";
  const parent = io.parentCommandOf(pid);
  return parent !== undefined && parent.includes("dev-supervisor") ? "supervised" : "bare";
}
