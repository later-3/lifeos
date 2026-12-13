#!/usr/bin/env node
// dev-port：开发实例的端口分配（Task 0016；登记键 `<agent>/<project>/<feature>/<NNNN>` 见 Task 0055）。
// 判定逻辑在 dev-ports-core.mjs（有测试），这里只做命令行。
//
//   node scripts/dev-port.mjs claim --worktree <Task 工作区路径>
//   node scripts/dev-port.mjs claim --agent coder --project lifeos --feature f-default --task 0032
//   node scripts/dev-port.mjs claim --key coder/lifeos/f-default/0032
//   node scripts/dev-port.mjs list [--prune]
//   node scripts/dev-port.mjs release --key coder/lifeos/f-default/0032
//   node scripts/dev-port.mjs release --worktree <路径>
//   node scripts/dev-port.mjs release --task 0032            # 登记表里唯一匹配时才释放（跨 feature 同号会列候选）
//
// 副作用：写 ~/.lifeos/state/dev-ports.json（原子写，全局唯一，与 LIFEOS_HOME 无关）。不杀进程、不改代码。
import { homedir } from "node:os";
import { join } from "node:path";
import { claimPorts, isPortBusy, listInstances, prune, releaseByTaskNumber, releasePorts } from "./dev-ports-core.mjs";

const argv = process.argv.slice(2);
const command = argv[0];
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
// 登记表必须全局唯一：用主家目录，**不读 LIFEOS_HOME**——否则每个开发实例各写一份，
// `list` 就看不到别人占的号（Task 0016 实测踩到：claim 跟着 LIFEOS_HOME 写进了 ~/.lifeos-dev/0016）。
const home = join(homedir(), ".lifeos");
// 空闲判定对 IPv4/IPv6 都成立，否则 Vite（[::1]）会被判成"已停"。
const portFree = async (port) => !(await isPortBusy(port));

const die = (message) => { console.error(message); process.exit(1); };
const refArgs = () => ({
  key: flag("key"), agentId: flag("agent"), projectId: flag("project"), featureId: flag("feature"),
  taskId: flag("task"), worktree: flag("worktree"),
});

if (command === "claim") {
  try {
    const result = await claimPorts({ home, ...refArgs() });
    console.log(JSON.stringify(result, null, 2));
    console.log(`\n后端：LIFEOS_HOME=<独立家目录> node scripts/dev-supervisor.mjs --port=${result.backend}`);
    console.log(`前端：VITE_DEV_API=http://127.0.0.1:${result.backend} pnpm --dir frontend exec vite --port ${result.web}`);
  } catch (error) {
    die(`分配失败：${error instanceof Error ? error.message : String(error)}`);
  }
} else if (command === "list") {
  if (argv.includes("--prune")) {
    const dropped = await prune({ home, probe: portFree });
    for (const key of dropped) console.log(`清理幽灵条目：${key}`);
  }
  const rows = await listInstances({ home, probe: portFree });
  if (rows.length === 0) console.log("没有登记的开发实例。");
  else {
    console.log(["Task", "Agent", "项目", "Feature", "后端", "前端", "活动", "Worktree", "家目录"].join("\t"));
    for (const row of rows) {
      const alive = row.backendAlive && row.webAlive ? "运行中" : row.backendAlive || row.webAlive ? "部分" : "已停";
      console.log([row.taskId, row.agentId, row.projectId, row.featureId, row.backend, row.web, alive, row.worktree, row.devHome].join("\t"));
    }
  }
} else if (command === "release") {
  const { key, agentId, projectId, featureId, taskId, worktree } = refArgs();
  try {
    // 三种说法：给全归属（或 key/worktree）就直接释放；只给 --task 时要求登记表里唯一匹配。
    const explicit = key !== undefined || worktree !== undefined || (agentId !== undefined && projectId !== undefined);
    if (explicit) {
      const existed = await releasePorts({ home, key, agentId, projectId, featureId, taskId, worktree });
      const name = key ?? worktree ?? `${agentId}/${projectId}${featureId !== undefined ? `/${featureId}` : ""}/${taskId}`;
      console.log(existed ? `已释放 ${name} 的端口登记（没有杀进程）` : `${name} 没有登记`);
    } else if (taskId !== undefined) {
      const result = await releaseByTaskNumber({ home, taskId });
      console.log(result.released ? `已释放 ${result.key} 的端口登记（没有杀进程）` : `${taskId} 没有登记`);
    } else {
      die("用法：dev-port release （--key <agent>/<project>/<feature>/<NNNN> | --agent A --project P --feature F --task NNNN | --worktree <路径> | --task NNNN）");
    }
  } catch (error) {
    die(`释放失败：${error instanceof Error ? error.message : String(error)}`);
  }
} else {
  die("用法：\n"
    + "  dev-port claim (--worktree <路径> | --agent A --project P --feature F --task NNNN | --key A/P/F/NNNN)\n"
    + "  dev-port list [--prune]\n"
    + "  dev-port release (--key A/P/F/NNNN | --agent A --project P [--feature F] --task NNNN | --worktree <路径> | --task NNNN)");
}
