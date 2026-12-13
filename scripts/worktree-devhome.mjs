#!/usr/bin/env node
// worktree:devhome —— Task 工作区的隔离环境一键预热（优化 #117 · Task 0030）。
//
//   pnpm worktree:devhome --task <Task 工作区路径（…/tasks/<NNNN>-标题[/repo]）>
//
// 做四件事（全部幂等，跑第二次不重复）：
//   1. dev-port claim 一对端口（后端 + vite）——池满明说 exit 1，不静默换号；
//   2. 隔离家目录 `~/.lifeos-dev/<agent>-<project>-<feature>-<NNNN>`：空则 install + 种 2 条带消息会话
//      （复用 `seed-dev-home.mjs --session`，固定 sessionId）；
//   3. 种 1 条访客会话（复用 guest 域函数，见 seed-guest-session.mts）；
//   4. 家目录路径写进 dev-port 登记（`dev-port list` 可见），幂等凭据 `.devhome-seeded.json`。
//
// 不做的事：不自动 pnpm install 项目依赖（那是建 Task 时 linkNodeModules 软链的事，主区没有就明说）；
// 不起进程（只分配端口与准备数据，起服务用 dev-supervisor，命令在输出里给出）。
//
// 判定逻辑在 worktree-devhome-core.mjs（有测试）；本文件只做命令行与真实副作用。
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claimPorts, isPortBusy } from "./dev-ports-core.mjs";
import { DEV_ROOT_DEFAULT, ensureDevhome, planDevhome } from "./worktree-devhome-core.mjs";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const die = (message) => { console.error(message); process.exit(1); };

const task = flag("task")?.trim();
if (task === undefined || task === "") {
  die("用法：pnpm worktree:devhome --task <Task 工作区路径（…/tasks/<NNNN>-标题[/repo]）>");
}

// dev-port 的登记表必须用主家目录（同 dev-port.mjs：跟着 LIFEOS_HOME 写会各写一份，list 看不到别人）。
const registryHome = join(homedir(), ".lifeos");

let plan;
try {
  plan = planDevhome({ task, devRoot: DEV_ROOT_DEFAULT });
} catch (error) {
  die(`定位 Task 工作区失败：${error instanceof Error ? error.message : String(error)}`);
}

// 副作用实现：种子走 seed-dev-home.mjs（空家目录自动 install）与 seed-guest-session.mts（域函数）。
const runSeed = (script, args) => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, LIFEOS_HOME: plan.devHome },
    stdio: "inherit",
  });
  if (result.status !== 0) die(`${script} 失败（exit ${result.status}）——见上方输出`);
};
// 空闲判定与 dev-port.mjs 同一语义：真探活（不探活会把别人正占着的端口分出去）；登记表用主家目录（同前注释）。
const portFree = async (port) => !(await isPortBusy(port));
const deps = {
  claim: async ({ devHome }) =>
    claimPorts({ home: registryHome, worktree: plan.repoPath, devHome, probe: portFree }),
  seedSessions: async (devHome) =>
    runSeed(join(REPO_ROOT, "scripts", "seed-dev-home.mjs"), ["--session", "--home", devHome, "--sessions", "2"]),
  seedGuest: async (devHome) =>
    runSeed(join(REPO_ROOT, "scripts", "seed-guest-session.mts"), ["--home", devHome]),
};

try {
  const result = await ensureDevhome(plan, deps);
  console.log(`\n预热完成：${result.devHome}`);
  for (const [step, detail] of Object.entries(result.steps)) console.log(`  ${step}: ${detail}`);
  console.log(`\n后端：LIFEOS_HOME=${result.devHome} node scripts/dev-supervisor.mjs --port=${result.backend}`);
  console.log(`前端：VITE_DEV_API=http://127.0.0.1:${result.backend} pnpm --dir frontend exec vite --port ${result.web}`);
  console.log(`登记：node scripts/dev-port.mjs list  （release：node scripts/dev-port.mjs release --worktree ${plan.repoPath}）`);
} catch (error) {
  die(`预热失败：${error instanceof Error ? error.message : String(error)}`);
}
