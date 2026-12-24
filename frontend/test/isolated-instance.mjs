// 隔离测试实例（Task 0014 · 2026-12-13）。
//
// ## 为什么存在
//
// `test:ui` / `test:visual` 原来连外部 dev server（`APP_URL` 默认 `http://localhost:5173`）：
// 门禁的红绿取决于"那个实例的家目录里恰好有什么"——脏家目录会红、全新机器起不来、
// 证明"红不是我造成的"要 stash 复跑（Task 0012/0013 的病根）。
// 这里把实例的生灭收进测试进程：mkdtemp 家目录（落 `<LIFEOS_HOME>/tmp/ui-test/<YYYYMMDD>/`，
// 家内 tmp）+ 种子 + 随机端口 + 跑完即删，不读 `~/.lifeos` 的真实数据。
//
// ## 用法（一般经 `frontend/test/run-isolated.mjs`，不直接 import）
//
//   const instance = await launchIsolated({ seed: true, backend: true });
//   // instance.appUrl → 指给被测脚本；instance.home → 隔离家目录（排障时看）
//   await instance.cleanup();
//
// ## 端口与进程纪律
//
// - 端口用 `--port 0`（内核分配，天然不冲突）。**不走 dev-port 登记**：登记表管的是
//   长命开发实例的跨 Agent 协调；测试实例秒级生灭，登记只会积累幽灵条目
//   （dev-port 的 prune 就是靠"端口空闲"判幽灵——登记一个几秒后消失的端口没有信息价值）。
// - 清理只 kill **本模块 spawn 的子 pid**（精确 pid，符合"动进程只认登记键"规范的
//   "清理自己的进程用精确 pid"条款）；绝不按模式扫射。
import { spawn } from "node:child_process";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareSeedHome } from "./seed-home.mjs";
import { homeTmpDir } from "../../scripts/home-tmp-core.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));        // frontend/test
const ROOT = join(HERE, "..", "..");                          // 仓库根
const VITE_BIN = join(ROOT, "frontend", "node_modules", "vite", "bin", "vite.js");

const BACKEND_READY = /Life OS 后端已启动: http:\/\/127\.0\.0\.1:(\d+)/;
const VITE_READY = /Local:\s+https?:\/\/[^\s/]+:(\d+)\//;

/*
 * 探测一个空闲端口。为什么不用 `--port 0`：vite 7 把 `--port 0` 当"未指定"回落默认 5173
 * （实测 2026-12-13：`--port 0` 起在 5173）——那正是用户实例的默认端口，撞上就是事故。
 * 探测→释放→传给 vite 之间有毫秒级窗口，`--strictPort` 保证拿不到就报错而不是静默换端口。
 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 从子进程输出里等一个正则；超时抛错（带上已收集的输出，排障不用再跑一遍）。 */
function waitFor(child, stream, pattern, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const collected = [];
    const timer = setTimeout(() => {
      stream.off("data", onData);
      reject(new Error(`${label} ${timeoutMs}ms 内未就绪。已输出：\n${collected.join("").slice(-4000)}`));
    }, timeoutMs);
    // 正则可能跨 chunk（输出分行到达）：每次对**全量**再 match 一次。
    const onData = (chunk) => {
      const text = chunk.toString();
      collected.push(text);
      process.stderr.write(`[${label}] ${text}`);   // 全程转发，排障可见
      const match = collected.join("").match(pattern);
      if (match !== null) {
        clearTimeout(timer);
        stream.off("data", onData);
        resolve(Number(match[1]));
      }
    };
    stream.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} 提前退出（code=${code}）。已输出：\n${collected.join("").slice(-4000)}`));
    });
  });
}

/**
 * 起一个隔离实例。
 * @param {object} opts
 * @param {boolean} opts.seed    家目录里种 6 条固定会话（test:ui 要；纯前端页不需要）
 * @param {boolean} opts.backend 起隔离后端（vite 代理指向它；不起则 vite 无后端可用）
 * @param {(home: string) => void | Promise<void>} [opts.prepare]
 *   后端启动**前**的自定义播种（2026-12-21：会话索引在后端启动时扫描，启动后再写文件不进列表）。
 */
export async function launchIsolated({ seed = false, backend = false, prepare } = {}) {
  if (!existsSync(VITE_BIN)) {
    throw new Error(`找不到 vite：${VITE_BIN}（先在仓库根跑 pnpm install）`);
  }
  const tmpRoot = homeTmpDir("ui-test");
  mkdirSync(tmpRoot, { recursive: true });
  const home = mkdtempSync(join(tmpRoot, "lifeos-ui-test-"));
  const children = [];
  let cleaned = false;

  // 进程退出兜底：必须同步（exit 回调里不能 await）——SIGKILL 精确 pid + 删临时目录，best-effort。
  const exitCleanup = () => {
    if (cleaned) return;
    for (const child of children) { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } }
    try { rmSync(home, { recursive: true, force: true }); } catch { /* 已删 */ }
  };
  process.on("exit", exitCleanup);

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const child of children) {
      // 先摘输出转发：SIGTERM 后 vite/esbuild 的关闭噪音（throwClosedServerError）
      // 不再冲进测试输出；无害，但会淹没断言报告。
      child.stderr?.removeAllListeners();
      child.stdout?.removeAllListeners();
      try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
    }
    await Promise.race([
      Promise.all(children.map((child) => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", resolve);
        setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } resolve(); }, 3000);
      }))),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
    rmSync(home, { recursive: true, force: true });
    process.off("exit", exitCleanup);
  };

  try {
    if (seed) await prepareSeedHome(home);
    if (prepare !== undefined) await prepare(home);

    let backendPort = null;
    if (backend) {
      const child = spawn(process.execPath, ["--experimental-strip-types", "src/main.ts", "--port=0"], {
        cwd: ROOT,
        env: { ...process.env, LIFEOS_HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      child.stderr.on("data", (chunk) => process.stderr.write(`[backend] ${chunk}`));
      backendPort = await waitFor(child, child.stdout, BACKEND_READY, 30_000, "隔离后端");
    }

    // --host 127.0.0.1：vite 默认绑 localhost（macOS 解析到 ::1，IPv6），wrapper/浏览器都走 127.0.0.1，
    // 不显式指定就是 ERR_CONNECTION_REFUSED（实测 2026-12-13）。
    // 按**路径**调起 vite.js（与 scripts/build.mjs 同一模式）：.bin 的 sh wrapper 会硬编码 NODE_PATH
    // 指向主区 .pnpm（2026-12-14 实测：主区与工作区都卡死不退出；wrapper 是宿主 pnpm 产物，不能改）。
    const vite = spawn(process.execPath, [VITE_BIN, "--host", "127.0.0.1", "--port", String(await freePort()), "--strictPort"], {
      cwd: join(ROOT, "frontend"),
      env: {
        ...process.env,
        ...(backendPort !== null ? { VITE_DEV_API: `http://127.0.0.1:${backendPort}` } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(vite);
    vite.stderr.on("data", (chunk) => process.stderr.write(`[vite] ${chunk}`));
    const webPort = await waitFor(vite, vite.stdout, VITE_READY, 60_000, "vite");

    return {
      appUrl: `http://127.0.0.1:${webPort}`,
      backendUrl: backendPort === null ? null : `http://127.0.0.1:${backendPort}`,
      home,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
