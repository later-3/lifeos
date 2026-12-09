// 暂存构建的判定与两段编排（Task 0002 · P1；任务书 §3、§6）。
//
// 这里只放**不碰磁盘**的判定（参数解析 / 布局 / 脏目录 / 两段顺序），
// 于是 T1-1 / T1-4 / T1-5 不跑真构建；真正的 esbuild / vite 调用在 `scripts/build.mjs`。
// 拆法与 `instance-drift-core.mjs` / `dev-ports-core.mjs` 同形：判定可穷举，动作留薄壳。
import { join, resolve } from "node:path";

export const USAGE = "用法：node scripts/build.mjs [--out <目录>]";

/**
 * 解析命令行。只认一个开关 `--out <目录>`：
 * - 无参数 = 今天的构建（写仓内主路径）；
 * - 多余参数一律拒绝（不静默忽略，避免宿主把 `--out` 拼错时写回主路径）。
 * @param {string[]} argv 不含 `node` 与脚本路径
 * @returns {{ ok: true, out: string | null } | { ok: false, reason: string }}
 */
export function parseBuildArgs(argv) {
  let out = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== "--out") return { ok: false, reason: `未知参数 "${arg}"` };
    const value = argv[index + 1];
    // `--out --foo` 视为缺值：把下一个开关当目录会建出一个叫 `--foo` 的目录
    if (value === undefined || value === "" || value.startsWith("--")) {
      return { ok: false, reason: "--out 需要一个目录参数" };
    }
    if (out !== null) return { ok: false, reason: "--out 只能给一次" };
    out = value;
    index += 1;
  }
  return { ok: true, out };
}

/** 产物布局（给 P2 宿主的契约，设计 §3.3）：镜像仓内布局。 */
export function buildTargetsOf(outDir) {
  return {
    backendFile: join(outDir, "dist", "server.mjs"),
    frontendDir: join(outDir, "frontend", "dist"),
  };
}

/**
 * argv → 构建计划。`--out` 的相对路径按**调用时的 cwd** 解析（任务书 §3.1）；
 * 不带 `--out` 时输出目录就是仓根——与今天的 `pnpm build` 同一个落点。
 * @param {{ argv: string[], cwd: string, repoRoot: string }} input
 * @returns {{ ok: true, staging: boolean, outDir: string, targets: { backendFile: string, frontendDir: string } } | { ok: false, reason: string }}
 */
export function planBuild({ argv, cwd, repoRoot }) {
  const parsed = parseBuildArgs(argv);
  if (!parsed.ok) return parsed;
  const staging = parsed.out !== null;
  const outDir = staging ? resolve(cwd, parsed.out) : repoRoot;
  return { ok: true, staging, outDir, targets: buildTargetsOf(outDir) };
}

/**
 * 暂存目录必须是干净的：`<目录>/dist` 或 `<目录>/frontend/dist` 已存在就拒绝，
 * 否则两份构建会混在一起（任务书 §3.1）。不带 `--out` 的默认构建不查（覆盖是今天的行为）。
 * `exists` 注入是为了纯函数测试（T1-4）。
 * @param {{ staging: boolean, outDir: string, targets: { backendFile: string, frontendDir: string } }} plan
 * @param {{ exists: (path: string) => boolean }} deps
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateStagingDir(plan, { exists }) {
  if (!plan.staging) return { ok: true };
  for (const dir of [join(plan.outDir, "dist"), plan.targets.frontendDir]) {
    if (exists(dir)) {
      return { ok: false, reason: `暂存目录不干净：${dir} 已存在（暂存目录必须新建；换一个目录或先删掉它）` };
    }
  }
  return { ok: true };
}

/**
 * 两段顺序：后端先、前端后；任一段失败即停（任务书 §3.1「先失败先停」）。
 * builder 注入，于是 T1-5 能用假 builder 验证「后端失败不跑前端」而不跑真构建。
 * @param {{
 *   plan: unknown,
 *   buildBackend: (plan: unknown) => Promise<void>,
 *   buildFrontend: (plan: unknown) => Promise<void>,
 *   now?: () => number,
 * }} input
 * @returns {Promise<
 *   | { ok: true, backendMs: number, frontendMs: number }
 *   | { ok: false, stage: "backend" | "frontend", backendMs?: number, error: string }
 * >}
 */
export async function runBuild({ plan, buildBackend, buildFrontend, now = () => globalThis.performance.now() }) {
  const backendStart = now();
  try {
    await buildBackend(plan);
  } catch (error) {
    return { ok: false, stage: "backend", error: `后端构建失败：${messageOf(error)}` };
  }
  const backendMs = Math.round(now() - backendStart);

  const frontendStart = now();
  try {
    await buildFrontend(plan);
  } catch (error) {
    return { ok: false, stage: "frontend", backendMs, error: `前端构建失败：${messageOf(error)}` };
  }
  return { ok: true, backendMs, frontendMs: Math.round(now() - frontendStart) };
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
