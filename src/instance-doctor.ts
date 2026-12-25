// 实例体检（Task 0009）：7 项检查，每项 ok|warn|fail + 证据 + 建议。
//
// 本质：doctor 是 restart 的 preflight，也是独立的诊断入口。它**只读**——不改文件、
// 不 kill、不 install；全部外部观测经 `DoctorWorld` 注入（UT 换 fixtures，真机用 createDoctorWorld）。
//
// 复用关系（不复制第二份判定）：D1 bare 判据与 `scripts/instance-drift-core.mjs` 同源
// （进程启动时刻 vs 产物 mtime）；supervised 判据是它的孪生（进程启动 vs src mtime/HEAD——
// supervisor 直接执行 src，无产物可看）。
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pidOnPort } from "../scripts/instance-drift-core.mjs";
import { buildSandboxProfile } from "./sandbox/profile.ts";
import { resolveHome } from "./home.ts";
import { osHomeOf } from "./authorize/path.ts";

export type CheckState = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  state: CheckState;
  evidence: string;
  advice: string;
}

export interface DoctorReport {
  state: CheckState;
  checks: DoctorCheck[];
  summary: string;
}

/** 端口池（与 scripts/dev-ports-core.mjs 同源；只读它的常量，不引它的文件——避免 .mjs 侧再反向依赖）。 */
export const DEV_POOL = { backend: [43130, 43199] as const, web: [5174, 5199] as const };
/** 用户实例保留端口（instance-drift-core DEFAULT_PORT 同源）。 */
export const RESERVED_BACKEND_PORT = 43120;

/** supervisor 判据：父进程命令行含这个串（02-design §三模式分叉）。 */
export const SUPERVISOR_PATTERN = "dev-supervisor";
/** 本仓 server 的命令行特征（02-design §六 Q2：src/main.ts 优先——supervisor 子进程的实际形态）。 */
export const SERVER_PATTERNS = ["src/main.ts", "dist/server.mjs", "dev-supervisor.mjs"] as const;

export interface DoctorWorld {
  port: number;
  repoRoot: string;
  /** LIFEOS 家目录（D8 需要枚举 agents/ 并构造 profile）。 */
  lifeosHome: string;
  /** OS 家目录（profile 里的 ~ 展开目标）。 */
  osHome: string;
  now: number;
  pidOnPort(port: number): number | undefined;
  processStartOf(pid: number): number | undefined;
  fileMtime(path: string): number | undefined;
  srcLatestMtime(root: string): number | undefined;
  commandOf(pid: number): string | undefined;
  cwdOf(pid: number): string | undefined;
  /** 父进程命令行（supervised 判据）；缺省用真机 ps 实现。 */
  parentCommandOf?(pid: number): string | undefined;
  pathExists(path: string): boolean;
  listenersInRange(lo: number, hi: number): { port: number; pid: number }[];
  git(root: string, args: string[]): string | undefined;
  pnpmFrozenCheck(root: string): { supported: boolean; consistent: boolean | undefined; output: string };
  /** 读文本文件（D9 需要；读不到返回 undefined 而不是抛）。 */
  readTextFile?(path: string): string | undefined;
}

const adviceOf = {
  d1Supervised: "supervised 直接执行 src；这是 dev 流程常态，重启（SIGHUP）后生效",
  d1Bare: "需要重启实例（restart 工具或用户在同意的时间窗操作）",
  d2Foreign: "查清这个进程是谁的（ps + cwd）；不要 kill 不是本仓的进程",
  d3Orphan: "对应 Task 已收尾/工作区已删的实例该杀掉：确认后 kill（或用 restart 工具的残留清理）",
  d4Dead: "进程的 cwd 已不存在——残留实例，确认后 kill",
  d5: "在途工作不是故障；合并由 lifeos_merge/restart(source) 处理，不自动动分支",
  d6: "重启前人工确认：这些改动是要保留的工作，还是可丢弃的临时态。不自动 stash",
  d7: "lockfile 与 package.json 可能不同步：跑 pnpm install --frozen-lockfile 看结果（会写 node_modules，属写操作）",
  d9: "重启记录说这次重启**没成**：先看 jsonl 末行的 reason，再跑一次 restart（失败不影响在跑的旧实例？裸模式请先确认新实例是否起来）",
} as const;

/** 读进程 cwd（lsof）；读不到 undefined（权限/已退出）。 */
function cwdOfReal(pid: number): string | undefined {
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" });
    const line = out.split("\n").find((l) => l.startsWith("n/"));
    return line === undefined ? undefined : line.slice(1);
  } catch {
    return undefined;
  }
}

function commandOfReal(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function fileMtimeReal(path: string): number | undefined {
  try {
    return Math.round(statSync(path).mtimeMs);
  } catch {
    return undefined;
  }
}

/** src/ 下最新文件的 mtime（递归；目录不存在 undefined）。 */
function srcLatestMtimeReal(root: string): number | undefined {
  const dir = join(root, "src");
  if (!existsSync(dir)) return undefined;
  let latest: number | undefined;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        const t = Math.round(st.mtimeMs);
        if (latest === undefined || t > latest) latest = t;
      }
    }
  };
  walk(dir);
  return latest;
}

function listenersInRangeReal(lo: number, hi: number): { port: number; pid: number }[] {
  try {
    const out = execFileSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" });
    const found: { port: number; pid: number }[] = [];
    for (const line of out.split("\n").slice(1)) {
      const m = /:(\d+)\s.*?\s(\d+)\s/.exec(line);
      if (m === null) continue;
      const port = Number.parseInt(m[1]!, 10);
      const pid = Number.parseInt(m[2]!, 10);
      if (port >= lo && port <= hi && Number.isInteger(pid)) found.push({ port, pid });
    }
    return found;
  } catch {
    return [];
  }
}


/**
 * 把 `pnpm install --frozen-lockfile` 的**失败**分成两类（Task 0018 · T1）：
 *
 * - **明确的锁不匹配** → `false`（D7 fail）：pnpm 报 lockfile 与 package.json 不一致；
 * - **其余**（ETIMEDOUT / ENOENT / spawn 失败 / 未知）→ `undefined`（D7 **warn**）。
 *
 * 旧行为：除 "Unknown option" 外一律 `false` → 一次 `spawnSync pnpm ETIMEDOUT`（比如 pnpm 卡住 60s）
 * 被判成"锁不一致"，doctor 于是 fail，重启被 preflight 拦住。
 */
export function classifyFrozenCheckFailure(message: string): boolean | undefined {
  if (/ERR_PNPM_OUTDATED_LOCKFILE|frozen-lockfile.*(not|in)?consistent|lockfile.*(outdated|not up to date)|Cannot install with "frozen-lockfile"/i.test(message)) {
    return false;
  }
  // 否定判断：超时/缺失/未知都不是"锁不匹配"的证据。
  if (/ETIMEDOUT|ENOENT|spawn|EACCES|EPERM|timed? ?out/i.test(message)) return undefined;
  return undefined;
}

function pnpmFrozenCheckReal(root: string): { supported: boolean; consistent: boolean | undefined; output: string } {
  try {
    const out = execFileSync("pnpm", ["install", "--frozen-lockfile", "--dry-run"], {
      cwd: root, encoding: "utf8", timeout: 60_000,
    });
    return { supported: true, consistent: true, output: out.slice(-400) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Unknown option|unknown option/.test(message)) {
      return { supported: false, consistent: undefined, output: "pnpm 不支持 --dry-run" };
    }
    return { supported: true, consistent: classifyFrozenCheckFailure(message), output: message.slice(-400) };
  }
}

/** 真机 world（全部直接观测）。 */
export function createDoctorWorld(input: { port?: number; repoRoot: string; now?: number; lifeosHome?: string; osHome?: string }): DoctorWorld {
  const repoRoot = input.repoRoot;
  return {
    port: input.port ?? RESERVED_BACKEND_PORT,
    repoRoot,
    lifeosHome: input.lifeosHome ?? resolveHome(),
    osHome: input.osHome ?? osHomeOf(),
    now: input.now ?? Date.now(),
    pidOnPort: (port) => pidOnPort(port),
    processStartOf: (pid) => {
      try {
        const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
        const parsed = Date.parse(out);
        return Number.isNaN(parsed) ? undefined : parsed;
      } catch {
        return undefined;
      }
    },
    fileMtime: fileMtimeReal,
    srcLatestMtime: srcLatestMtimeReal,
    commandOf: commandOfReal,
    cwdOf: cwdOfReal,
    parentCommandOf: parentCommandOfReal,
    pathExists: (path) => existsSync(path),
    listenersInRange: listenersInRangeReal,
    git: (root, args) => {
      try {
        return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      } catch {
        return undefined;
      }
    },
    pnpmFrozenCheck: pnpmFrozenCheckReal,
    readTextFile: (path) => {
      try { return readFileSync(path, "utf8"); } catch { return undefined; }
    },
  };
}

/** 判定注入（D1/D2 的核心逻辑抽出来可单测）。 */
export function runDoctor(world: DoctorWorld): DoctorReport {
  const checks: DoctorCheck[] = [];
  const pid = world.pidOnPort(world.port);

  // ---------- D1 版本错版 ----------
  if (pid === undefined) {
    checks.push({ id: "D1", state: "ok", evidence: `端口 ${world.port} 没有监听进程`, advice: "实例未在跑；restart 的 start 步骤会直接起新实例" });
  } else {
    const start = world.processStartOf(pid);
    const parent = (world.parentCommandOf ?? parentCommandOfReal)(pid);
    const supervised = parent !== undefined && parent.includes(SUPERVISOR_PATTERN);
    if (start === undefined) {
      checks.push({ id: "D1", state: "warn", evidence: `pid ${pid} 读不到启动时刻`, advice: "进程信息不可读（可能刚退出）；重跑 doctor" });
    } else if (supervised) {
      const srcNewest = world.srcLatestMtime(world.repoRoot);
      const drift = srcNewest !== undefined && srcNewest > start;
      checks.push({
        id: "D1", state: drift ? "warn" : "ok",
        evidence: drift
          ? `supervised（父=dev-supervisor）：进程 ${new Date(start).toISOString()}，src/ 最新改动 ${new Date(srcNewest!).toISOString()}——源码比进程新`
          : `supervised（父=dev-supervisor）：进程 ${new Date(start).toISOString()} 不晚于 src/ 最新改动——跑的就是当前源码`,
        advice: drift ? adviceOf.d1Supervised : "无需处理",
      });
    } else {
      const backend = world.fileMtime(join(world.repoRoot, "dist", "server.mjs"));
      const frontend = world.fileMtime(join(world.repoRoot, "frontend", "dist", "index.html"));
      const stale = (backend !== undefined && backend > start) || (frontend !== undefined && frontend > start);
      checks.push({
        id: "D1", state: stale ? "fail" : "ok",
        evidence: stale
          ? `bare：产物比进程新（backend=${fmt(backend)} frontend=${fmt(frontend)} > 进程 ${new Date(start).toISOString()}）——跑的是旧构建`
          : `bare：进程 ${new Date(start).toISOString()} 不早于产物——无错版`,
        advice: stale ? adviceOf.d1Bare : "无需处理",
      });
    }
  }

  // ---------- D2 端口占用 ----------
  if (pid === undefined) {
    checks.push({ id: "D2", state: "ok", evidence: `端口 ${world.port} 空闲`, advice: "—（实例没在跑是合法状态）" });
  } else {
    const cwd = world.cwdOf(pid);
    const command = world.commandOf(pid);
    const ours = cwd !== undefined && samePath(cwd, world.repoRoot);
    checks.push({
      id: "D2", state: ours ? "ok" : "fail",
      evidence: `pid=${pid} cwd=${cwd ?? "?"} command=${command ?? "?"}`,
      advice: ours ? "本仓实例正常占用" : adviceOf.d2Foreign,
    });
  }

  // ---------- D3 孤儿 worktree 实例 ----------
  const orphans: string[] = [];
  const lo = DEV_POOL.backend[0];
  const hi = DEV_POOL.backend[1];
  for (const { port: p, pid: lpid } of world.listenersInRange(lo, hi)) {
    const cwd = world.cwdOf(lpid);
    if (cwd === undefined) continue;
    const underTaskWorktree = /[\\\/](repo|worktree)([\\\/]|$)/.test(cwd) && cwd.includes(".lifeos");
    if (underTaskWorktree && !world.pathExists(cwd)) {
      orphans.push(`port=${p} pid=${lpid} cwd=${cwd}（目录已不存在）`);
    }
  }
  checks.push({
    id: "D3", state: orphans.length > 0 ? "fail" : "ok",
    evidence: orphans.length > 0 ? orphans.join("; ") : `dev 端口段 ${lo}-${hi} 无孤儿 worktree 实例`,
    advice: orphans.length > 0 ? adviceOf.d3Orphan : "无需处理",
  });

  // ---------- D4 残留进程（cwd 已不存在的本仓 node） ----------
  const dead: string[] = [];
  for (const { pid: lpid } of world.listenersInRange(30000, 65535)) {
    const command = world.commandOf(lpid);
    if (command === undefined || !SERVER_PATTERNS.some((pattern) => command.includes(pattern))) continue;
    const cwd = world.cwdOf(lpid);
    if (cwd !== undefined && !world.pathExists(cwd)) dead.push(`pid=${lpid} cwd=${cwd}`);
  }
  checks.push({
    id: "D4", state: dead.length > 0 ? "fail" : "ok",
    evidence: dead.length > 0 ? dead.join("; ") : "无 cwd 失效的本仓 server 进程",
    advice: dead.length > 0 ? adviceOf.d4Dead : "无需处理",
  });

  // ---------- D5 未合并的 dev/* 分支 ----------
  const noMerged = world.git(world.repoRoot, ["branch", "--no-merged", "main", "--format=%(refname:short)"]);
  const devBranches = (noMerged ?? "").split("\n").filter((l) => l.startsWith("dev/"));
  const ahead: string[] = [];
  for (const branch of devBranches) {
    const count = world.git(world.repoRoot, ["rev-list", "--count", `main..${branch}`]);
    ahead.push(`${branch}（领先 ${count ?? "?"}）`);
  }
  checks.push({
    id: "D5", state: ahead.length > 0 ? "warn" : "ok",
    evidence: ahead.length > 0 ? ahead.join(", ") : "dev/* 全部已合并进 main",
    advice: ahead.length > 0 ? adviceOf.d5 : "无需处理",
  });

  // ---------- D6 main 是否干净 ----------
  const status = world.git(world.repoRoot, ["status", "--porcelain"]);
  const dirtyCount = (status ?? "").split("\n").filter((l) => l.trim() !== "").length;
  checks.push({
    id: "D6", state: dirtyCount > 0 ? "warn" : "ok",
    evidence: dirtyCount > 0 ? `main 有 ${dirtyCount} 个未提交条目（不自动处理）` : "main 干净",
    advice: dirtyCount > 0 ? adviceOf.d6 : "无需处理",
  });

  // ---------- D7 依赖一致 ----------
  const frozen = world.pnpmFrozenCheck(world.repoRoot);
  if (!frozen.supported) {
    const pkg = world.fileMtime(join(world.repoRoot, "package.json"));
    const lock = world.fileMtime(join(world.repoRoot, "pnpm-lock.yaml"));
    const stale = pkg !== undefined && lock !== undefined && lock < pkg;
    checks.push({
      id: "D7", state: stale ? "warn" : "ok",
      evidence: `pnpm 无 --dry-run；mtime 启发：package.json=${fmt(pkg)} pnpm-lock.yaml=${fmt(lock)}${stale ? "（lock 比 package.json 旧——可能没跟上依赖改动）" : "（lock 不旧于 package.json）"}`,
      advice: stale ? adviceOf.d7 : "无需处理",
    });
  } else {
    checks.push({
      id: "D7",
      evidence: frozen.consistent === true
        ? "pnpm install --frozen-lockfile --dry-run 通过"
        : frozen.consistent === false
          ? `frozen-lockfile 校验失败（锁与 package.json 不一致）：${frozen.output}`
          : `无法判定锁是否一致（pnpm 未给出明确结论，保留原文）：${frozen.output}`,
      state: frozen.consistent === true ? "ok" : frozen.consistent === false ? "fail" : "warn",
      advice: frozen.consistent === true ? "无需处理" : adviceOf.d7,
    });
  }

  // ---------- D8 沙箱写面正向自检（Task 0088）----------
  // "不放行别人"的负向用例已经很多，但"主体自己能写"没有检查：0088 就是 owner 主体的写白名单
  // 丢了 agents/<会话属主>，四个 agent 全部写不了自己的工作区而没人发现。这里静态构造两种主体的 profile，
  // 断言每个 ai Agent 的目录确实在写允许集里（不跑命令、不需要主机重启）。
  const d8 = sandboxWriteSelfCheck(world);
  checks.push(d8);

  // ---------- D9 最近一次重启终态（Task 0005）----------
  checks.push(lastRestartCheck(world));

  const anyFail = checks.some((c) => c.state === "fail");
  const anyWarn = checks.some((c) => c.state === "warn");
  const state: CheckState = anyFail ? "fail" : anyWarn ? "warn" : "ok";
  return {
    state,
    checks,
    summary: anyFail
      ? `体检 fail（${checks.filter((c) => c.state === "fail").map((c) => c.id).join(",")}）；fail 未解决前 restart 不继续`
      : anyWarn
        ? `体检 warn（${checks.filter((c) => c.state === "warn").map((c) => c.id).join(",")}）；warn 不阻断，见各项建议`
        : "体检全 ok",
  };
}

/**
 * preflight 门：fail 阻断；warn（D5 在途分支 / D6 脏 main 等）只提示不阻断（02-design §五）。
 *
 * 0014① 自愈：D1「产物比进程新」是「刚 pnpm build 完、还没 restart」的**正常中间态**——bare restart
 * 自己就会 build（buildRestartPlan 的 step 3），旧产物会在本次重启里被覆盖。所以当重启计划里
 * **确实有 build 步骤**（`allowStaleBuild: true`，由调用方按 `bare && !skipBuild` 传入）时，这个
 * 形态的 D1 fail 降为 warn 放行；**其它 fail（含非该形态的 D1）照旧阻断**。
 * 不带 opts 的调用（doctor 工具）行为不变——仍报 fail，不全局降级。
 */
export function preflightAllows(report: DoctorReport, opts?: { allowStaleBuild?: boolean }): { ok: boolean; blockers: string[]; warns: string[] } {
  const blockers: string[] = [];
  const warns = report.checks.filter((c) => c.state === "warn").map((c) => c.id);
  for (const c of report.checks) {
    if (c.state !== "fail") continue;
    if (opts?.allowStaleBuild === true && c.id === "D1" && c.evidence.includes("产物比进程新")) {
      if (!warns.includes("D1")) warns.push("D1");
      continue;
    }
    if (!blockers.includes(c.id)) blockers.push(c.id);
  }
  return { ok: blockers.length === 0, blockers, warns };
}

/**
 * D9 最近一次重启终态（Task 0005）。
 *
 * 为什么需要：agent 主体**读不到** `state/**`（PATH_RULES `state`：程序专属），而重启的
 * verify 结论 / 耗时 / interruptedTurns 全在那里——于是“重启到底成没成”只能猜或问用户。
 * doctor 跑在服务进程里（能读），把结果**只读回显**出来，agent 就有正当入口自证。
 */
export function restartRecordSummary(latestText: string | undefined, lastLine: string | undefined): { state: CheckState; evidence: string } {
  if (latestText === undefined) return { state: "warn", evidence: "没有重启记录（从未用 restart 工具重启过）" };
  let latest: { state?: unknown; oldPid?: unknown; newPid?: unknown; durationMs?: unknown; interruptedTurns?: unknown };
  try {
    latest = JSON.parse(latestText) as typeof latest;
  } catch {
    return { state: "warn", evidence: "重启记录损坏：instance-restart-latest.json 不是合法 JSON" };
  }
  const st = typeof latest.state === "string" ? latest.state : "unknown";
  const seconds = typeof latest.durationMs === "number" ? `${Math.round(latest.durationMs / 1000)}s` : "?";
  const tail = lastLine === undefined ? "（jsonl 无末行）" : lastLine.trim().slice(0, 300);
  return {
    state: st === "ok" ? "ok" : "fail",
    evidence: `state=${st} · pid ${String(latest.oldPid ?? "?")}→${String(latest.newPid ?? "?")} · 耗时 ${seconds} · interruptedTurns=${String(latest.interruptedTurns ?? "?")} · jsonl 末行：${tail}`,
  };
}

/** jsonl 末行（文件几 KB，读整文件取最后一个非空行）。 */
function lastLineOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.split("\n").filter((line) => line.trim() !== "").at(-1);
}

function lastRestartCheck(world: DoctorWorld): DoctorCheck {
  const read = world.readTextFile;
  if (read === undefined || !world.lifeosHome) {
    return { id: "D9", state: "ok", evidence: "未提供家目录/读能力，跳过重启终态自检", advice: "—" };
  }
  const stateDir = join(world.lifeosHome, "state");
  const summary = restartRecordSummary(
    read(join(stateDir, "instance-restart-latest.json")),
    lastLineOf(read(join(stateDir, "instance-restarts.jsonl"))),
  );
  return { id: "D9", state: summary.state, evidence: summary.evidence, advice: summary.state === "ok" ? "无需处理" : adviceOf.d9 };
}

/** 进程模式判定：supervised（父是 dev-supervisor）| bare。 */
export function modeOf(world: DoctorWorld, pid: number): "supervised" | "bare" {  const parent = (world.parentCommandOf ?? parentCommandOfReal)(pid);
  return parent !== undefined && parent.includes(SUPERVISOR_PATTERN) ? "supervised" : "bare";
}

function parentCommandOfReal(pid: number): string | undefined {
  try {
    const ppid = Number.parseInt(execFileSync("ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8" }).trim(), 10);
    if (!Number.isInteger(ppid) || ppid <= 0) return undefined;
    return commandOfReal(ppid);
  } catch {
    return undefined;
  }
}

function samePath(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/**
 * D8（Task 0088）：**沙箱写面的正向自检** —— 每个 ai Agent 的目录必须在两种主体形态下都可写：
 * ① `{kind:"agent", agentId: 自己}`（派活轮）；② `{kind:"owner"}` + `agentId: 自己`（用户直接对话轮）。
 *
 * 为什么需要：所有既有用例都是"不放行别人"的负向；"主体自己能写"没人测过，
 * 于是 0088 那种整类能力丢失（四个 Agent 全 EPERM）只能靠人报。
 * 它不需要重启、不跑命令：直接构造 profile 文本断言（与执行同一条生成路径）。
 */
function sandboxWriteSelfCheck(world: DoctorWorld): DoctorCheck {
  // 测试夹具有时不带家目录（只测 D1–D7）：跳过而不是谎报 ok。
  if (!world.lifeosHome) {
    return { id: "D8", state: "ok", evidence: "未提供 LIFEOS 家目录，跳过写面自检", advice: "—" };
  }
  const agentsDir = join(world.lifeosHome, "agents");
  let ids: string[] = [];
  try { ids = readdirSync(agentsDir); } catch { ids = []; }
  const broken: string[] = [];
  for (const id of ids) {
    if (id.startsWith(".")) continue;
    const manifest = (() => { try { return readFileSync(join(agentsDir, id, "agent.json"), "utf8"); } catch { return undefined; } })();
    if (manifest === undefined) continue;
    // 只查 ai 实体（人的会话不建 Task、也不靠沙箱写自己的层，但给了也无害；这里按 ai 报）。
    const isAi = !/"kind"\s*:\s*"human"/.test(manifest);
    if (!isAi) continue;
    const expected = `(allow file-write* (subpath "${join(agentsDir, id)}"))`;
    // Task 0011：本 Task 工作区也必须在写根里（有 Task 的轮次）；用固定形状的合成路径即可检出派生缺失。
    const taskWorktree = join(agentsDir, id, "projects", "workspace", "features", "f-default", "tasks", "0001-default", "repo");
    const expectedTask = `(allow file-write* (subpath "${taskWorktree}"))`;
    for (const [label, subject] of [
      ["派活轮", { kind: "agent", agentId: id }],
      ["用户对话轮", { kind: "owner" }],
    ] as const) {
      const profile = buildSandboxProfile({
        subject, cwd: world.repoRoot, network: "allow",
        lifeosHome: world.lifeosHome, osHome: world.osHome,
        agentId: id,
        taskWorktree,
      });
      if (!profile.includes(expected)) broken.push(`${id}（${label}）`);
      if (!profile.includes(expectedTask)) broken.push(`${id}（${label}·Task 工作区）`);
    }
  }
  return broken.length === 0
    ? { id: "D8", state: "ok", evidence: `所有 ai Agent 的写面在两种主体下都在（${ids.length} 个目录）`, advice: "无需处理" }
    : { id: "D8", state: "fail", evidence: `以下 Agent 在对应轮型下写不了自己的工作区：${broken.join("、")}`, advice: "这是能力缺失（不是安全放宽）：检查 writeAllowPaths / ruleWriteRootsOf 是否按会话属主派生" };
}

function fmt(ms: number | undefined): string {
  return ms === undefined ? "—" : new Date(ms).toISOString();
}
