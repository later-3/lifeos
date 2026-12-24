/**
 * room-env.mjs — 房间 E2E 共享环境骨架（e2e-tester/0009 从 room-r1.mjs 抽出）。
 *
 * 「环境三件」的唯一实现（同一样东西只有一个源头；0009 反串讲放行）：
 *   1. claim 端口（scripts/dev-ports-core，登记键 = agentKey，默认池 43130–43199 / web 5174–5199，保留 43120/5173 不碰）
 *   2. mktemp 临时家目录 + src/install.ts 安装（LIFEOS_MODELS_PATH/AUTH_PATH 只读引用真模型，不 mock）
 *   3. 起 scripts/dev-supervisor（LIFEOS_HOME 注入；detached 独立进程组，输出落 server.log；就绪判定 /api/rooms 200 + 首页 root div）
 * 收尾：停进程组 → 等端口释放 → release 登记 → 删临时家目录（精确 pid，禁 pkill -f 模式扫射）。
 *
 * 通用件：runNode / api / pollUntil / loadPlaywright / assert / short / makeRunner（步骤框架）/ snapshotRoomState。
 *
 * 消费者：scripts/e2e/room-r1.mjs（R1·E1）、scripts/e2e/room-r2.mjs（R2·双上下文）。
 * 改这份文件必须同时回归两条：pnpm e2e:room 与 pnpm e2e:r2。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { claimPorts, isPortBusy, releasePorts } from "../../dev-ports-core.mjs";
import { homeTmpDir } from "../../home-tmp-core.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

/**
 * dist 新鲜度闸（C-0009-4，architect 拍板：断言不自动 build）。
 * frontend/dist 是 gitignored 构建产物：不存在或比 frontend/src 旧 → 服务端会用旧前端应答，
 * 整套 E2E 测的是历史版本。失败报错带可复制命令。
 */
function assertDistFresh() {
  const distIndex = join(REPO_ROOT, "frontend", "dist", "index.html");
  const buildHint = "先构建：cd " + join(REPO_ROOT, "frontend") + " && pnpm build（约 5s），再跑本脚本";
  if (!existsSync(distIndex)) {
    throw new Error("[dist 闸] frontend/dist/index.html 不存在——服务端会 404。" + buildHint);
  }
  const distMtime = statSync(distIndex).mtimeMs;
  let newestSrc = 0;
  let newestSrcPath = "";
  const srcRoot = join(REPO_ROOT, "frontend", "src");
  for (const rel of readdirSync(srcRoot, { recursive: true })) {
    const full = join(srcRoot, String(rel));
    const st = statSync(full);
    if (st.isFile() && st.mtimeMs > newestSrc) {
      newestSrc = st.mtimeMs;
      newestSrcPath = String(rel);
    }
  }
  if (newestSrc > distMtime) {
    throw new Error("[dist 闸] frontend/dist 过期：dist/index.html " + new Date(distMtime).toISOString()
      + " 早于 src 最新文件 " + newestSrcPath + "（" + new Date(newestSrc).toISOString() + "）。继续跑会测旧前端。" + buildHint);
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

export const short = (value, max = 300) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined || text === "" ? "（空）" : text.length > max ? `${text.slice(0, max)}…` : text;
};

export const assert = (condition, message) => {
  if (!condition) throw new Error(`断言失败：${message}`);
};

export async function runNode(args, { env = {}, cwd = resolve(import.meta.dirname, "..", "..", ".."), timeoutMs = 120_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`命令超时（${timeoutMs}ms）：node ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer); rejectPromise(error); });
    child.on("close", (code) => { clearTimeout(timer); resolvePromise({ code, stdout, stderr }); });
  });
}

export async function api(base, path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed;
  try { parsed = text === "" ? undefined : JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}

/** 轮询到上限：直到 fn 不再抛出（返回值即结果）；超时抛最后一个错误。 */
export async function pollUntil(timeoutMs, intervalMs, fn) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastError = undefined;
  while (Date.now() < deadline) {
    try { return await fn(); } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  const waited = Math.round((Date.now() - startedAt) / 1000);
  // 失败信息带「等了多久 / 上限多少」：区分「产品慢」（一直报同一个错）与「模型慢」（迟迟不返回）
  throw lastError === undefined
    ? new Error(`轮询超时：已等 ${waited}s（上限 ${Math.round(timeoutMs / 1000)}s）`)
    : new Error(`${String(lastError?.message ?? lastError)}；已轮询 ${waited}s / 上限 ${Math.round(timeoutMs / 1000)}s`);
}

// Playwright（零安装；候选：环境变量 → 本仓 frontend → Codex 缓存）
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(import.meta.dirname, "..", "..", "..", "frontend", "node_modules", "playwright-core", "index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

export async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error(`找不到 playwright-core（试过：${PLAYWRIGHT_CANDIDATES.join("；")}）`);
}

// ---------------------------------------------------------------------------
// 环境三件 + 收尾
// ---------------------------------------------------------------------------

/**
 * 创建一份隔离环境句柄。参数：
 *   agentKey   — dev-port 登记键 { agentId, projectId, featureId, taskId }（**必传**；r1=0008，r2=0009，不得共用）
 *   outDir     — 运行产物目录（server.log / 截图 / report）
 *   tmpPrefix  — 临时家目录前缀（mkdtemp；落 `<LIFEOS_HOME>/tmp/e2e/<YYYYMMDD>/`）
 *   keep       — true 时保留临时家目录（--keep 调试）
 *   readyTimeoutMs — 服务就绪等待上限（默认 90s）
 */
export function createEnv({ agentKey, outDir, tmpPrefix = "lifeos-room-e2e-", keep = false, readyTimeoutMs = 90_000 }) {
  if (agentKey?.taskId === undefined) throw new Error("createEnv：agentKey.taskId 必传（dev-port 登记键不得共用）");
  mkdirSync(outDir, { recursive: true });

  let serverProc = undefined;
  let tmpHome = undefined;
  let port = undefined;
  const envSummary = { port: undefined, home: undefined, cleanup: "未开始" };
  let backendDiedAt = undefined; // 后端存活看门狗：就绪后若端口无监听，记下时刻（区分「服务死了」和「产品缺陷」）

  async function boot() {
    assertDistFresh(); // C-0009-4：起服务前先验 dist 新鲜度，不许静默测旧前端
    const claimed = await claimPorts({ home: join(homedir(), ".lifeos"), ...agentKey });
    port = claimed.backend;
    const tmpRoot = homeTmpDir("e2e");
    mkdirSync(tmpRoot, { recursive: true });
    tmpHome = mkdtempSync(join(tmpRoot, tmpPrefix));
    envSummary.port = port;
    envSummary.home = tmpHome;
    envSummary.cleanup = keep ? "--keep：保留临时家目录" : "停进程组→等端口释放→release 登记→删临时家目录";
    console.log(`[env] 端口 ${port}（dev-port 登记 ${agentKey.agentId}/${agentKey.projectId}/${agentKey.featureId}/${agentKey.taskId}）`);
    console.log(`[env] 临时家目录 ${tmpHome}`);

    const installEnv = {
      LIFEOS_HOME: tmpHome,
      LIFEOS_MODELS_PATH: join(homedir(), ".lifeos", "config", "models.json"),
      LIFEOS_AUTH_PATH: join(homedir(), ".lifeos", "config", "auth.json"),
    };
    const installed = await runNode(["--experimental-strip-types", join("src", "install.ts")], { env: installEnv, timeoutMs: 120_000 });
    if (installed.code !== 0) throw new Error(`临时家目录安装失败：${short(installed.stderr, 800)}`);

    // supervisor 与后端的输出统一落 server.log（后端 stdio inherit 到 supervisor 的 stdout）
    const serverLogFd = openSync(join(outDir, "server.log"), "a");

    serverProc = spawn(process.execPath, ["scripts/dev-supervisor.mjs", `--port=${port}`], {
      cwd: join(import.meta.dirname, "..", "..", ".."), // 仓根
      detached: true, // 独立进程组：收尾整组停掉（supervisor + 它 spawn 的 main.ts）
      stdio: ["ignore", serverLogFd, serverLogFd], // supervisor 与后端（inherit）的输出都落 server.log
      env: {
        ...process.env,
        ...installEnv,
        LIFEOS_SUPERVISOR_LOG: join(outDir, "server.log"),
      },
    });

    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + readyTimeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const rooms = await api(base, "/api/rooms"); // owner-only 路由：200 = 服务起且本机 owner 可用
        if (rooms.status === 200) {
          const page = await api(base, "/");
          if (page.status === 200 && String(page.text).includes("<div id=\"root\">")) {
            console.log(`[env] 就绪：${base}（等待 ${Math.round((readyTimeoutMs - (deadline - Date.now())) / 1000)}s）`);
            setInterval(() => {
              api(base, "/api/rooms").catch(() => {
                backendDiedAt ??= new Date().toISOString();
              });
            }, 1_000).unref();
            return base;
          }
        }
        lastError = `GET /api/rooms → ${rooms.status}`;
      } catch (error) {
        lastError = String(error?.cause?.code ?? error.message ?? error);
      }
      await sleep(1_000);
    }
    throw new Error(`服务 ${Math.round(readyTimeoutMs / 1000)}s 内未就绪（最后状态：${lastError}；日志 ${join(outDir, "server.log")}）`);
  }

  async function cleanup() {
    const steps = [];
    if (serverProc?.pid) {
      try { process.kill(-serverProc.pid, "SIGTERM"); steps.push("SIGTERM 进程组"); } catch { /* 已退 */ }
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try { process.kill(-serverProc.pid, 0); } catch { break; }
        await sleep(500);
      }
      try { process.kill(-serverProc.pid, "SIGKILL"); steps.push("SIGKILL 兜底"); } catch { /* 已退 */ }
    }
    if (port !== undefined) {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (await isPortBusy(port))) await sleep(500);
      await releasePorts({ home: join(homedir(), ".lifeos"), ...agentKey });
      steps.push(`release 端口 ${port}`);
    }
    if (tmpHome !== undefined && !keep) {
      rmSync(tmpHome, { recursive: true, force: true });
      steps.push("删临时家目录");
    }
    envSummary.cleanup = steps.length > 0 ? steps.join("；") : "无事可清";
    console.log(`[cleanup] ${envSummary.cleanup}`);
  }

  return {
    boot,
    cleanup,
    get port() { return port; },
    get tmpHome() { return tmpHome; },
    get envSummary() { return envSummary; },
    get backendDiedAt() { return backendDiedAt; },
  };
}

// ---------------------------------------------------------------------------
// 步骤框架（runStep）与失败快照
// ---------------------------------------------------------------------------

/**
 * 步骤框架：每步有断言名 + 耗时 + 单步预算；失败记 stateAtFailure 与看门狗标注。
 * snapshotState(base) 由调用方提供（读业务现场）；backendDiedAt 来自 env。
 */
export function makeRunner({ snapshotState, backendDiedAt }) {
  const checks = [];
  let budgetStart = 0;

  async function runStep(base, id, name, budgetMs, fn) {
    const t0 = performance.now();
    const record = { id, name, status: "fail", durationMs: 0, detail: "" };
    console.log(`\n[step ${id}] ${name}（预算 ${Math.round(budgetMs / 1000)}s）`);
    try {
      const result = await Promise.race([
        fn(),
        sleep(budgetMs).then(() => { throw new Error(`单步超时（>${Math.round(budgetMs / 1000)}s）`); }),
      ]);
      record.status = "pass";
      record.detail = typeof result === "string" ? result : "";
    } catch (error) {
      record.durationMs = Math.round(performance.now() - t0);
      record.detail = `${String(error?.message ?? error)}；本步用时 ${Math.round(record.durationMs / 1000)}s / 上限 ${Math.round(budgetMs / 1000)}s`;
      const diedAt = typeof backendDiedAt === "function" ? backendDiedAt() : backendDiedAt;
      if (diedAt !== undefined) record.detail += `；⚠ 后端已于 ${diedAt} 死亡（看门狗）`;
      record.stateAtFailure = await snapshotState(base).catch(() => undefined);
    }
    record.durationMs = Math.round(performance.now() - t0);
    checks.push(record);
    console.log(`[step ${id}] ${record.status.toUpperCase()}（${record.durationMs}ms）${record.detail === "" ? "" : ` — ${short(record.detail, 200)}`}`);
    return record;
  }

  return {
    runStep,
    checks,
    markBudgetStart: () => { budgetStart = performance.now(); },
    elapsedMs: () => Math.round(performance.now() - budgetStart),
  };
}

/** 失败快照的共享部分：房间消息数 / running / pending + 两个错误通道计数（ roomId 可为 undefined）。 */
export async function snapshotRoomState(base, roomId, counters = {}) {
  const out = {};
  if (roomId !== undefined) {
    const messages = await api(base, `/api/rooms/${roomId}/messages`).catch(() => undefined);
    const state = await api(base, `/api/rooms/${roomId}/state`).catch(() => undefined);
    out.roomMessages = messages?.body?.items?.length;
    out.running = state?.body?.state?.running?.length;
    out.pending = state?.body?.state?.pending?.length;
  }
  out.consoleErrors = counters.consoleErrors?.length;
  out.pageErrors = counters.pageErrors?.length;
  return out;
}

// ---------------------------------------------------------------------------
// 时间线 DOM 提取（房主侧与访客侧行结构同形：data-seq + data-author-type）
// ---------------------------------------------------------------------------

/** 通用行提取：rowSelector 定位行，textSelector 可选（缺省取整行文本）。 */
export async function domRows(page, rowSelector, textSelector) {
  return page.evaluate(([rowSel, textSel]) =>
    [...document.querySelectorAll(rowSel)].map((row) => ({
      seq: Number(row.dataset.seq),
      authorType: row.dataset.authorType ?? "",
      text: textSel
        ? (row.querySelector(textSel)?.textContent ?? "")
        : (row.textContent ?? ""),
    })),
  [rowSelector, textSelector]);
}

/** 房主房间时间线（room-view）：room-message 行 + message-text 子元素（room-view.tsx:493）。 */
export const roomTimelineDom = (page) => domRows(page, '[data-testid="room-message"]', '[data-testid="message-text"]');

/** 访客房间时间线（guest-room）：guest-room-message 行（guest-room.tsx:290；乐观条目是另一个 testid，不在此列）。 */
export const guestTimelineDom = (page) => domRows(page, '[data-testid="guest-room-message"]', null);
