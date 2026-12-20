// Task 0009 P4 真机驱动：在生产同一条路径（executeRestart + createNodeRestartIo）上跑一轮 restart。
// 用法：node --experimental-strip-types evidence/0009-restart-driver.mjs --port=43130 --home=<隔离家目录> [--source=main] [--skip-build]
import { executeRestart } from "../src/instance-lifecycle.ts";
import { createNodeRestartIo } from "../src/instance-restart-io.ts";
import { resolveHome } from "../src/home.ts";

const argv = process.argv.slice(2);
const flag = (name) => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq !== undefined) return eq.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};

const port = Number(flag("port"));
const home = flag("home") ?? resolveHome();
const repoRoot = process.cwd();
const source = flag("source") ?? "main";
const skipBuild = flag("skip-build") === "true";

if (!Number.isInteger(port) || !home) {
  console.error("用法：--port=<隔离端口> --home=<隔离家目录> [--source=分支] [--skip-build=true]");
  process.exit(2);
}

const io = createNodeRestartIo({ port, repoRoot, home });
const result = await executeRestart(io, { source, skipBuild, dryRun: false, port, repoRoot });
console.log("RESULT " + JSON.stringify({ ok: result.ok, mode: result.mode, oldPid: result.oldPid, supervisorPid: result.supervisorPid, runnerPid: result.runnerPid, message: result.message.slice(0, 300) }));
process.exit(result.ok ? 0 : 1);
