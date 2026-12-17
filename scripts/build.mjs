#!/usr/bin/env node
/**
 * 构建入口（Task 0002 · P1）：`pnpm build` = `node scripts/build.mjs`。
 *
 *   node scripts/build.mjs                 # 今天的行为：<仓>/dist/server.mjs + <仓>/frontend/dist
 *   node scripts/build.mjs --out <目录>    # 暂存构建：<目录>/dist/server.mjs + <目录>/frontend/dist
 *
 * 为什么要能换输出目录（architect 设计 §3.2 的 W1）：今天的构建直接写主实例正在读的两条路径，
 * vite 一开始就清空输出目录 → 在跑进程立刻看到半截产物。2026-12-09 18:41 实测：旧进程对新 hash
 * 的三个懒加载分片回 404，25 秒后才被新进程替换。宿主（P2）先把产物建到暂存目录，
 * 再在「旧进程已退出、新进程未启动」的窗口里换主路径。
 *
 * 为什么不依赖 PATH（设计 F6）：宿主由 launchd 拉起，PATH 很短。
 * 于是 esbuild 走 JS API（根 `package.json` 的 devDependency），
 * vite 用 `node <仓>/frontend/node_modules/vite/bin/vite.js build` 按路径调起。
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { USAGE, planBuild, runBuild, validateStagingDir } from "./build-staging-core.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FRONTEND_DIR = join(REPO_ROOT, "frontend");

/** 一句原因 + 非零退出（code/backend 2.9：错误必须可见）。 */
function fail(reason, showUsage = false) {
  console.error(`build: ${reason}`);
  if (showUsage) console.error(USAGE);
  process.exit(1);
}

/** 后端：esbuild JS API，参数与旧命令串逐项对应（bundle / platform=node / format=esm / packages=external / outfile）。 */
async function buildBackend(plan) {
  const { build } = await import("esbuild");
  await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [join(REPO_ROOT, "src", "main.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    outfile: plan.targets.backendFile,
  });
  /*
   * `/help` 的正文是 `src/help.md`（运行时读，见 src/help.ts）：bundle 只带 TS，不带非代码资源，
   * 所以构建时把它复制到后端产物旁（默认 `dist/help.md`；暂存构建 `<out>/dist/help.md`）。
   * 复制失败直接让构建失败 —— 产物缺正文时 `/help` 会 503，那是部署期就该拦住的事。
   */
  // 0064：`/help` 由两份单一来源拼成（用户使用规范 + 接入说明），两份都要随产物走。
  copyFileSync(join(REPO_ROOT, "src", "help.md"), join(dirname(plan.targets.backendFile), "help.md"));
  copyFileSync(join(REPO_ROOT, "src", "user-norms.md"), join(dirname(plan.targets.backendFile), "user-norms.md"));
}

/** 前端：按仓内路径调起 vite（cwd = frontend，与 `pnpm --dir frontend build` 相同）。 */
function buildFrontend(plan) {
  const viteBin = join(FRONTEND_DIR, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(viteBin)) {
    // 不回退到 PATH 上的 vite：宿主环境里没有它，回退只会把失败推迟成一句“command not found”
    return Promise.reject(new Error(`找不到 ${viteBin}（先在 ${FRONTEND_DIR} 装依赖：pnpm install）`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [viteBin, "build", "--outDir", plan.targets.frontendDir], {
      cwd: FRONTEND_DIR,
      // stderr 原样透出（任务书 §3.1）：宿主取尾部即可看到 vite 的失败原因
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal === null ? `vite 退出码 ${code}` : `vite 被信号 ${signal} 终止`));
    });
  });
}

const plan = planBuild({ argv: process.argv.slice(2), cwd: process.cwd(), repoRoot: REPO_ROOT });
if (!plan.ok) fail(plan.reason, true);

const clean = validateStagingDir(plan, { exists: existsSync });
if (!clean.ok) fail(clean.reason, true);

try {
  mkdirSync(plan.outDir, { recursive: true });
} catch (error) {
  fail(`无法创建输出目录 ${plan.outDir}：${error instanceof Error ? error.message : String(error)}`);
}

const result = await runBuild({ plan, buildBackend, buildFrontend });
if (!result.ok) fail(result.error);

console.log(`后端 ${result.backendMs} ms · 前端 ${result.frontendMs} ms`);
console.log(JSON.stringify({ ok: true, out: plan.outDir, backendMs: result.backendMs, frontendMs: result.frontendMs }));
