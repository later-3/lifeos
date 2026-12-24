#!/usr/bin/env node
// host-sync：Mac 的家目录 ↔ pop-os 的家目录，**双向对齐**（设计 0016 §9 v6；Task 0070 P2）。
//
//   node scripts/host-sync.mjs --status              # 两端对比（只读、不冻结）
//   node scripts/host-sync.mjs                       # 默认 dry-run：出计划，不冻结、不写
//   node scripts/host-sync.mjs --apply                # 真同步：冻结两端 → 扫 → 三方对齐 → 解冻
//   node scripts/host-sync.mjs --from a --to b --apply   # 单向镜像（一边明显权威时；极少用）
//
// 与 `pnpm home:sync` **不是一回事**：那条是「仓库模板 → 本机安装副本」（src/home-sync-cli.ts，Task 0065）；
// 这条是「两台机器的家目录互相对齐」（设计 §3.3 当初为避免重名把它叫 host-mirror，本 Task 按任务书沿用 host-sync）。
//
// 三条硬约束（都在代码里，不靠记性）：
// ① 不杀服务：同步前 `POST /api/runtime/freeze` 冻住两端，结束**无论成败都解冻**（try/finally + 信号）；
// ② 正在跑的会话文件不碰（freeze 后 running+starting 的 sessionId 对应那个 jsonl）——那是正在跟同步 Agent 说话的那段；
// ③ 两边都改过的文件不覆盖：只列出来，等用户拍板（判定全在 host-sync-core.mjs，有单测）。
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { DEFAULT_EXCLUSION, MINIMAL_ONLY, createExclusionProfile, createInclusionProfile, lockIsStale, missingPathsFromTarStderr, planOneWay, planSync, readSnapshot, scanHome, summarizeDeltas, writeSnapshot } from "./host-sync-core.mjs";
import { homeTmpDir } from "./home-tmp-core.mjs";

// —— 参数 ——————————————————————————————————————————————————————
const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const has = (name) => argv.includes(`--${name}`) || flag(name) !== undefined;

const MODE = has("apply") ? "apply" : has("status") ? "status" : "dry-run";
const HOME_A = flag("home") ?? process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos");
const HOME_B = flag("remote-home") ?? HOME_A;
const STATE_FILE = flag("state") ?? join(HOME_A, "state", "host-sync-state.json");
const LOCK_FILE = `${STATE_FILE}.lock`;
const API_A = flag("api") ?? "http://127.0.0.1:43120";
const API_B = "http://127.0.0.1:43120";
const NO_FREEZE = has("no-freeze");
/**
 * `--no-delete`：本轮**不删对端任何东西**（但仍然搬数据）。
 * 为什么要这个开关（2026-12-18 首次真跑前发现）：单向镜像的 `--delete` 会把「对端有、本端没有」的文件删掉；
 * 而这次实测发现对端那 27 个正是「仓库模板有、Mac 家目录没有」的新文档（Mac 的 install 停在 12-12）。
 * 删它们 = 删模板新增内容。第一次大同步不删东西，是"不可逆动作要人确认"的具体落法。
 */
const NO_DELETE = has("no-delete");
// 首批轻量：在基础排除表上再加 `**` + `/tasks/*/home/`、`**` + `/tasks/*/evidence/`、`.git/`（从 6.6G 降到 1G 量级）。
// （写这两个模式时别在块注释里带那三个字符：`*` `*` `/` 就是注释终止符本身，案例 C001）
const LITE = has("lite");
/** 可重复的 `--exclude-extra <glob>`（临时再加几条，不改代码）。 */
const EXTRA_EXCLUDES = argv.reduce((list, arg, index) => (arg === "--exclude-extra" && argv[index + 1] !== undefined ? [...list, argv[index + 1]] : list), []);
const EXCLUSION = LITE || EXTRA_EXCLUDES.length > 0 ? createExclusionProfile({ lite: LITE, extra: EXTRA_EXCLUDES }) : DEFAULT_EXCLUSION;
/** 白名单：`--only <glob>` 可重复；`--minimal` 是实测 3.28 MB 的骨架预设（见 MINIMAL_ONLY）。 */
const ONLY = argv.reduce((list, arg, index) => (arg === "--only" && argv[index + 1] !== undefined ? [...list, argv[index + 1]] : list), []);
const MINIMAL = has("minimal");
const INCLUSION = createInclusionProfile({ only: MINIMAL ? [...MINIMAL_ONLY, ...ONLY] : ONLY });
const FROM = flag("from"); // "a" | "b"，给了就是单向镜像
/**
 * `--first <a|b>`（权威端）：**只在解决冲突时生效**（其余仍走三方对齐）。
 * 首次同步（无快照）时「判不出谁改的」冲突按权威端解，冲突清单照出（可审计）。
 * 规范：multi-host.md §3——冲突不覆盖的原则不变，这是给「首次必须指定一边为权威」一个机器可执行的口。
 */
const FIRST = flag("first");
const TO = flag("to");
const DETAIL_LIMIT = 40;
/**
 * 每批传多少个文件。为什么要分批（2026-12-18 实测）：上行只有 ~27 KB/s（热点），
 * 1.2 GB 一趟跑不完；分批后每批有进度、被中断也只丢掉当前批——**重跑时已传的文件会自然变成"未变"**，
 * 这就是这套设计里的"续传"（不需要 rsync 的 --partial）。
 */
const BATCH_SIZE = Math.max(1, Number(flag("batch") ?? "400") || 400);

const SSH = {
  host: flag("remote-host") ?? "later@43.129.185.209",
  port: String(flag("remote-port") ?? "7022"),
  key: flag("remote-key") ?? join(homedir(), ".ssh", "id_ed25519_later_mesh"),
};
/**
 * 远端 staging 目录：**每轮独立**（含 pid），用完在 finally 里删。
 * 为什么不能复用固定目录（2026-12-19 LAN 全量实测）：旧清单残留 + 新旧标志错配会让
 * tar 把整个换行文件当成一个巨型文件名（"File name too long"）→ 报错是「被截断的中间串」，
 * 看起来像串批/串行，实际是上一轮的 pull.txt 被本轮 --null 读进来了。
 *
 * 落**对端家内 tmp**（`$HOME/.lifeos/tmp/…`；tmp/ 在排除表、不被扫描/同步，对端也不需要仓库）：
 * `$HOME` 要在对端 shell 展开 → 下面每个使用点都必须用**双引号**包住（`shq` 是单引号，不展开）。
 */
const REMOTE_TMP = `$HOME/.lifeos/tmp/host-sync-${process.pid}`;

if (/^(localhost|127\.0\.0\.1)$/.test(SSH.host)) {
  throw new Error("--remote-host 指向本机：两台机器互相镜像才有意义，拒绝执行（会自己覆盖自己）");
}
if (FIRST !== undefined && FIRST !== "a" && FIRST !== "b") {
  throw new Error(`--first 只能是 a 或 b（a = 本机 Mac，b = 对端 pop-os），收到 ${FIRST}`);
}
if (FROM !== undefined || TO !== undefined) {
  if (FROM === undefined || TO === undefined) throw new Error("--from 与 --to 必须同时给（取值 a / b）");
  if (FROM === TO) throw new Error("--from 与 --to 不能相同");
  if (FROM !== "a" && FROM !== "b") throw new Error("--from 只能是 a 或 b（a = 本机，b = 对端）");
}

// —— 进程工具 ——————————————————————————————————————————————————
const shq = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const sshArgs = (command) => [
  // keepalive：实测长时间 tar 流与 30 秒级扫描都会碰到"Connection closed"——不加它只能靠运气
  "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
  "-p", SSH.port, "-i", SSH.key, SSH.host, command,
];

function run(cmd, args, { input, cwd, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    // **必须按 Buffer 累积、结束时一次解码**：ssh 输出是大段中文路径的 JSON，
    // 逐块 `out += chunk` 会把恰好横跨块边界的多字节字符截成 U+FFFD——
    // 每轮块边界不同 → 损坏位置每轮不同 → 扫描结果「漂移」（2026-12-19 LAN 实测 8 轮不收敛的根因）。
    const out = [];
    const err = [];
    proc.stdout.on("data", (chunk) => out.push(chunk));
    proc.stderr.on("data", (chunk) => err.push(chunk));
    proc.on("error", reject);
    proc.on("close", (code) => {
      const outText = Buffer.concat(out).toString("utf8");
      const errText = Buffer.concat(err).toString("utf8");
      if (code !== 0 && !allowFail) {
        const tail = errText.trim().split("\n").slice(-3).join(" | ");
        reject(new Error(`${cmd} 失败（exit ${code}）：${tail || "无输出"}`));
        return;
      }
      resolve({ code, out: outText, err: errText });
    });
    proc.stdin.end(input ?? "");
  });
}

/** 多段管道（tar | ssh 之类）：返回每一段的退出码，`failed` 是第一个非零段的下标。 */
function chain(stages) {
  return new Promise((resolve, reject) => {
    const procs = stages.map(([cmd, args]) => spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] }));
    const errs = procs.map(() => []);
    procs.forEach((proc, index) => {
      proc.stderr.on("data", (chunk) => errs[index].push(chunk));
      // 对端断开时写 stdin 会 EPIPE——这是"链路断了"的正常信号，不是崩溃理由（2026-12-18 实测崩过一次）
      proc.stdin.on("error", (err) => { if (err.code !== "EPIPE") reject(err); });
      proc.on("error", reject);
      if (index + 1 < procs.length) {
        proc.stdout.pipe(procs[index + 1].stdin);
        proc.stdout.on("error", () => {});   // 下游先退出会 EPIPE，属正常收尾
      }
    });
    const last = procs[procs.length - 1];
    const out = [];
    last.stdout.on("data", (chunk) => out.push(chunk));
    let remaining = procs.length;
    const codes = [];
    let failed;
    procs.forEach((proc, index) => {
      proc.on("close", (code) => {
        codes[index] = code;
        if (code !== 0 && failed === undefined) failed = index;
        remaining -= 1;
        if (remaining === 0) {
          resolve({
            codes, failed,
            out: Buffer.concat(out).toString("utf8"),
            errs: errs.map((chunks) => Buffer.concat(chunks).toString("utf8")),
          });
        }
      });
    });
  });
}

// —— 两端的运行态（freeze / unfreeze / running 列表）————————————————
/** 打一端的 /api/runtime；该端没在跑 → undefined（不是错误：另一台本来就可以是停的）。 */
async function endRequest(which, path, method = "GET") {
  if (which === "a") {
    try {
      const response = await fetch(`${API_A}${path}`, { method, signal: AbortSignal.timeout(8000) });
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(`本机 ${path} 返回 ${response.status}：${JSON.stringify(body)}`);
      return body;
    } catch (err) {
      const code = err?.cause?.code ?? err?.code;
      if (code === "ECONNREFUSED" || code === "ECONNRESET" || err?.name === "TimeoutError" || err?.name === "AbortError") return undefined;
      throw err;
    }
  }
  const res = await run("ssh", sshArgs(`curl -s -m 8 -X ${method} ${API_B}${path}`), { allowFail: true });
  const text = res.out.trim();
  if (res.code !== 0 || text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`对端 ${path} 返回的不是 JSON：${text.slice(0, 200)}`);
  }
}

const busyIds = new Set();
const collectBusy = (runtime) => {
  for (const item of runtime?.running ?? []) busyIds.add(item.sessionId);
  for (const item of runtime?.starting ?? []) busyIds.add(item.sessionId);
};

// —— 对端的扫描模块 ————————————————————————————————————————————
let toolsUploaded = false;
async function ensureRemoteTools() {
  if (toolsUploaded) return;
  const here = dirname(fileURLToPath(import.meta.url));
  const res = await chain([
    ["tar", ["-C", here, "-cf", "-", "host-sync-core.mjs", "host-sync-scan.mjs"]],
    ["ssh", sshArgs(`mkdir -p "${REMOTE_TMP}" && tar -C "${REMOTE_TMP}" -xf -`)],
  ]);
  if (res.failed !== undefined) {
    throw new Error(`把扫描模块传到对端失败：${(res.errs[res.failed] ?? "").trim() || `第 ${res.failed + 1} 段退出码 ${res.codes[res.failed]}`}`);
  }
  toolsUploaded = true;
}

async function scanRemote() {
  await ensureRemoteTools();
  // 排除表必须与本地同一套：`--lite` / `--exclude-extra` 一并传过去（否则两侧扫的不是同一批文件）
  const flags = `${LITE ? " --lite" : ""}${MINIMAL ? " --minimal" : ""}${EXTRA_EXCLUDES.map((pattern) => ` --exclude-extra ${shq(pattern)}`).join("")}${ONLY.map((pattern) => ` --only ${shq(pattern)}`).join("")}`;
  // 远端扫描是长任务（十万级文件）；链路抖一下就断 → 同一参数重试一次，还断就报
  let res;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    res = await run("ssh", sshArgs(`node "${REMOTE_TMP}/host-sync-scan.mjs" --home ${shq(HOME_B)} --json${flags}`), { allowFail: true });
    if (res.code === 0) break;
    console.log(`  ⟳ 对端扫描第 ${attempt} 次失败（${(res.err || "").trim().slice(-80) || "exit " + res.code}），重试 …`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  // 对端的 stdout 只允许有一份 JSON：拿最后一行，且必须以 {"root" 开头（登录脚本的杂音在这里被抓住）
  const line = res.out.trim().split("\n").filter((item) => item.trim() !== "").pop() ?? "";
  if (!line.startsWith('{"root"')) {
    throw new Error(`对端扫描没有给出可用的 JSON（末尾输出：${line.slice(0, 200) || "空"}）`);
  }
  // 截断的 JSON（链路断在中途，res.code 可能仍为 0）→ 同样按「这次没扫到」处理，不静默当空
  let scan;
  try {
    scan = JSON.parse(line);
  } catch {
    throw new Error(`对端扫描的 JSON 被截断（长度 ${line.length}，链路中途断开）：重跑一次即可`);
  }
  // 两侧排除表/白名单对不上 = 扫的不是同一批文件，宁可停下也不做半套同步
  const remotePatterns = scan.stats?.exclusion ?? [];
  const remoteOnly = scan.stats?.only ?? [];
  if (remotePatterns.length !== EXCLUSION.patterns.length || remotePatterns.some((pattern, index) => pattern !== EXCLUSION.patterns[index])) {
    throw new Error(`两侧排除表不一致（本机 ${EXCLUSION.patterns.length} 条 / 对端 ${remotePatterns.length} 条）：拒绝同步。对端跑的是旧版扫描模块？`);
  }
  if (remoteOnly.length !== INCLUSION.patterns.length || remoteOnly.some((pattern, index) => pattern !== INCLUSION.patterns[index])) {
    throw new Error(`两侧白名单不一致（本机 ${INCLUSION.patterns.length} 条 / 对端 ${remoteOnly.length} 条）：拒绝同步。`);
  }
  return scan;
}

/** 从 tar/ssh 的 stderr 里取有信息量的行（Error 行优先），不再 slice(-300)——截断观感的来源。 */
const errorLineOf = (stderr) => {
  const lines = String(stderr ?? "").trim().split("\n").filter((item) => item.trim() !== "");
  const errorLine = lines.find((item) => item.startsWith("tar:") && item.includes("Cannot stat"))
    ?? lines.find((item) => item.startsWith("Error:") || item.startsWith("tar:"))
    ?? lines[0] ?? "";
  return errorLine.trim().slice(0, 260) || "无输出";
};

const chunkOf = (list, size) => {
  const chunks = [];
  for (let index = 0; index < list.length; index += size) chunks.push(list.slice(index, index + size));
  return chunks;
};

// —— 报告 ————————————————————————————————————————————————————
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}
const formatCount = (n) => n.toLocaleString("en-US");

function printSide(label, scan, seconds) {
  console.log(`  ${label}：${formatCount(scan.stats.files)} 文件 · ${formatBytes(scan.stats.bytes)} · 排除 ${formatCount(scan.stats.excluded)} 条 · ${seconds.toFixed(1)}s`);
  if (scan.stats.unsupported.length > 0) {
    console.log(`    不支持 ${scan.stats.unsupported.length} 条（未同步，需人工看一眼）：`);
    for (const item of scan.stats.unsupported.slice(0, 5)) console.log(`      - ${item.p}（${item.why}）`);
    if (scan.stats.unsupported.length > 5) console.log(`      … 另有 ${scan.stats.unsupported.length - 5} 条`);
  }
}

function printPlan(plan, { detail }) {
  const pushBytes = plan.push.reduce((sum, item) => sum + item.s, 0);
  const pullBytes = plan.pull.reduce((sum, item) => sum + item.s, 0);
  const changeCount = plan.push.length + plan.pull.length + plan.deleteOnA.length + plan.deleteOnB.length;
  const held = NO_DELETE ? plan.deleteOnA.length + plan.deleteOnB.length : 0;
  console.log(`  计划：推送 ${formatCount(plan.push.length)} (${formatBytes(pushBytes)}) · 拉取 ${formatCount(plan.pull.length)} (${formatBytes(pullBytes)})`
    + ` · 删除 B ${NO_DELETE ? `0（--no-delete：${plan.deleteOnB.length} 条保留）` : plan.deleteOnB.length}`
    + ` · 删除 A ${NO_DELETE ? `0（--no-delete：${plan.deleteOnA.length} 条保留）` : plan.deleteOnA.length}`
    + ` · 冲突 ${plan.conflicts.length} · 跳过 ${plan.skipped.length}（运行中的会话）· 未变 ${formatCount(plan.unchanged)}`);
  const changes = changeCount - held;
  const deltas = summarizeDeltas(plan);
  console.log(`  变化合计：${changes} = 普通文件 ${deltas.plainChanges} + 运行态 ${deltas.runtimeChanges} + SQLite 组 ${deltas.sqliteChanges}`);
  console.log("  验收判据：apply 之后 **普通文件应为 0**；运行态与 SQLite 是活着的服务在写，恒有变动（单列、不判失败）");
  if (!detail) return;
  const show = (title, list, render) => {
    if (list.length === 0) return;
    console.log(`  ${title}（${list.length}）：`);
    for (const item of list.slice(0, DETAIL_LIMIT)) console.log(`    ${render(item)}`);
    if (list.length > DETAIL_LIMIT) console.log(`    … 另有 ${list.length - DETAIL_LIMIT} 条`);
  };
  show("冲突（没有覆盖，等你拍板）", plan.conflicts, (item) => `${item.p} — ${item.reason}`);
  show(`已按权威端解（--first ${FIRST ?? ""}）`, plan.resolvedByFirst, (item) => `${item.p} — 取 ${item.winner === "a" ? "本机" : "对端"}，覆盖 ${item.loserSide}`);
  show("→ 对端", plan.push, (item) => item.p);
  show("→ 本机", plan.pull, (item) => item.p);
  show(NO_DELETE ? "本会删、--no-delete 保留在 B 上（需人工确认）" : "在 B 上删除", plan.deleteOnB, (p) => p);
  show(NO_DELETE ? "本会删、--no-delete 保留在 A 上（需人工确认）" : "在 A 上删除", plan.deleteOnA, (p) => p);
  show("跳过", plan.skipped, (item) => `${item.p} — ${item.reason}`);
}

// —— 传输 ————————————————————————————————————————————————————
async function transfer(plan, workDir) {
  const failures = new Map(); // p → 原因（这些路径的快照保持旧值，下次重试）

  const batches = chunkOf(plan.push, BATCH_SIZE);
  for (const [index, batch] of batches.entries()) {
    const list = join(workDir, `push-${index}.nul`);
    await writeFile(list, `${batch.map((item) => item.p).join("\0")}\0`);
    const bytes = batch.reduce((sum, item) => sum + item.s, 0);
    const started = Date.now();
    console.log(`  推送批次 ${index + 1}/${batches.length}：${batch.length} 个文件 / ${formatBytes(bytes)} …`);
    let res;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      res = await chain([
        // -z：实测上行 ~27 KB/s，压缩是唯一能把它救回来的一招（JSONL 压缩率高）
        // --no-mac-metadata：不加它，macOS 的 bsdtar 会在 Linux 侧生成 `._*` 伴生文件（实测 166 个）
        // --null：清单是 NUL 分隔的（见上）；本机 bsdtar 同样支持
        ["tar", ["-C", HOME_A, "--no-mac-metadata", "--null", "-czf", "-", "-T", list]],
        ["ssh", sshArgs(`mkdir -p ${shq(HOME_B)} && tar -C ${shq(HOME_B)} -xzf -`)],
      ]);
      if (res.failed === undefined) break;
      console.log(`  ⟳ 批次 ${index + 1} 第 ${attempt} 次失败，重试 …`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    if (res.failed !== undefined) {
      // bsdtar 对单条缺失：Warning + 继续打包其余、exit 1。把缺失条目逐条记账，
      // 其余视为已交付——否则一个活文件系统里的正常变动会把整批几百条全判死。
      const missing = new Set(missingPathsFromTarStderr(res.errs[0]));
      if (missing.size > 0 && res.failed === 0) {
        for (const item of batch) {
          if (missing.has(item.p)) failures.set(item.p, "推送时本端已没有该文件（扫描与传输之间被移动/删除；下轮收敛）");
        }
        console.log(`  ⚠ 批次 ${index + 1} 有 ${missing.size} 条在打包时已不存在（其余照常交付）`);
        continue;
      }
      const why = `${res.failed === 0 ? "打 tar 包" : "对端解包"}失败：${errorLineOf(res.errs[res.failed])}`;
      for (const item of batch) failures.set(item.p, why);
      console.log(`  ✖ 批次 ${index + 1} 失败（${seconds}s）：${why}`);
      break; // 链路已经坏了，后面的批次不再试（重跑会从剩下的继续）
    }
    console.log(`  ✓ 批次 ${index + 1} 完成（${seconds}s）`);
  }

  if (plan.pull.length > 0) {
    // 清单用 **NUL 分隔**写到对端，tar 端 `--null -T -` 读：全角括号/空格/超长中文路径都安全
    // （换行清单在「文件名本身可能含任何字符」的前提下永远不安全；2026-12-18 全量同步 126 个
    //  "Cannot stat" 的根因就是 tar -T 按行解析时把超长行/含特殊字节行错位截断）
    const listText = `${plan.pull.map((item) => item.p).join("\0")}\0`;
    await run("ssh", sshArgs(`mkdir -p "${REMOTE_TMP}" && cat > "${REMOTE_TMP}/pull.nul"`), { input: listText });
    console.log(`  从对端拉取 ${plan.pull.length} 个文件 …（这一步可能是分钟级）`);
    // --ignore-failed-read：pop-os 是 active 后端，扫描与打包之间它的文件可能被移动/重命名
    // （实测 04-plan.md）。该标志让 tar **跳过缺失条目、照常打包其余**（exit 0），缺失的从
    // stderr 解析出来逐条记账——不再整批判死（否则未完成数永远是几百条、永不收敛）。
    const res = await chain([
      ["ssh", sshArgs(`tar -C ${shq(HOME_B)} --null --ignore-failed-read -czf - -T "${REMOTE_TMP}/pull.nul"`)],
      ["tar", ["-C", HOME_A, "-xzf", "-"]],
    ]);
    for (const missing of missingPathsFromTarStderr(res.errs[0])) {
      failures.set(missing, "拉取时对端已没有该文件（扫描与传输之间被对端移动/删除；下轮按新状态收敛）");
    }
    if (res.failed !== undefined && res.failed !== 0) {
      const why = `对端打包失败：${errorLineOf(res.errs[0])}`;
      const missing = new Set(missingPathsFromTarStderr(res.errs[0]));
      for (const item of plan.pull) if (!missing.has(item.p)) failures.set(item.p, why);
    }
  }

  if (plan.deleteOnB.length > 0 && !NO_DELETE) {
    console.log(`  在对端删除 ${plan.deleteOnB.length} 个文件 …`);
    const res = await run("ssh", sshArgs(`cd ${shq(HOME_B)} && xargs -0 rm -f`), {
      input: `${plan.deleteOnB.join("\0")}\0`, allowFail: true,
    });
    if (res.code !== 0) for (const p of plan.deleteOnB) failures.set(p, `对端删除失败：${res.err.trim().slice(-200)}`);
  }

  if (plan.deleteOnA.length > 0 && !NO_DELETE) {
    console.log(`  在本机删除 ${plan.deleteOnA.length} 个文件 …`);
    const res = await run("xargs", ["-0", "rm", "-f"], {
      cwd: HOME_A, input: `${plan.deleteOnA.join("\0")}\0`, allowFail: true,
    });
    if (res.code !== 0) for (const p of plan.deleteOnA) failures.set(p, `本机删除失败：${res.err.trim().slice(-200)}`);
  }

  return failures;
}

// —— 主流程 ————————————————————————————————————————————————————
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM"; // 权限不足也能说明进程在
  }
};

/** 单实例锁：两个同步同时跑会让两端 freeze/unfreeze 互相打架（2026-12-18 实测过一次）。 */
async function acquireLock() {
  const lock = { pid: process.pid, startedAt: Date.now(), a: HOME_A, b: `${SSH.host}:${HOME_B}` };
  const existing = await readFile(LOCK_FILE, "utf8").then((text) => JSON.parse(text), () => undefined);
  if (existing !== undefined && !lockIsStale(existing, { isAlive: pidAlive })) {
    throw new Error(`已有同步在跑（pid ${existing.pid}，${new Date(existing.startedAt).toLocaleString("zh-CN", { hour12: false })} 起）：等它结束再来，或确认它已死再删 ${LOCK_FILE}`);
  }
  await mkdir(dirname(LOCK_FILE), { recursive: true, mode: 0o700 });
  await writeFile(LOCK_FILE, `${JSON.stringify(lock)}\n`, { mode: 0o600 });
  return async () => unlink(LOCK_FILE).catch(() => {});
}

async function main() {
  const hasA = await stat(HOME_A).then((info) => info.isDirectory(), () => false);
  if (!hasA) throw new Error(`本机家目录不存在：${HOME_A}`);
  console.log(`host-sync（${MODE}${FROM === undefined ? "" : ` · 单向 ${FROM}→${TO}`}${LITE ? " · 轻量" : ""}${FIRST !== undefined ? ` · 权威端 ${FIRST === "a" ? "本机" : "对端"}` : ""}）`);
  console.log(`  A（本机）= ${HOME_A}`);
  console.log(`  B（对端）= ${SSH.host}:${HOME_B}（ssh -p ${SSH.port}）`);
  if (EXCLUSION !== DEFAULT_EXCLUSION) {
    const added = EXCLUSION.patterns.slice(DEFAULT_EXCLUSION.patterns.length);
    console.log(`  排除表：基础 ${DEFAULT_EXCLUSION.patterns.length} 条 + 本轮追加 ${added.length} 条（${added.join("、")}）`);
  }
  if (INCLUSION.isEmpty !== true) {
    console.log(`  白名单：${INCLUSION.patterns.length} 条（${MINIMAL ? "--minimal 骨架" : "--only"}）——不在里面的文件本轮不参与（也不会被删）`);
  }

  const snapshot = await readSnapshot(STATE_FILE);
  console.log(`  快照 = ${STATE_FILE}（${snapshot === undefined ? "没有：首次同步，两边都有且不同的文件会全部报冲突" : `${formatCount(Object.keys(snapshot.files).length)} 条 · 上次 ${snapshot.updatedAt ?? "未知"}`}）`);

  const releaseLock = MODE === "apply" ? await acquireLock() : async () => {};
  const frozen = [];
  const unfreezeAll = async () => {
    for (const item of frozen) {
      if (item.wasFrozen) continue;
      const result = await endRequest(item.which, "/api/runtime/unfreeze", "POST").catch(() => undefined);
      console.log(`  ${item.which === "a" ? "本机" : "对端"}解冻：${result === undefined ? "没回应（可能已停）" : "ok"}`);
    }
    frozen.length = 0;
  };
  process.once("SIGINT", async () => { await unfreezeAll(); process.exit(130); });
  process.once("SIGTERM", async () => { await unfreezeAll(); process.exit(143); });

  try {
    // ① 运行态：apply 时冻结两端（不杀进程）；dry-run/status 只读，不改变任何状态
    for (const which of ["a", "b"]) {
      const label = which === "a" ? "本机" : "对端";
      const runtime = await endRequest(which, "/api/runtime");
      if (runtime === undefined) {
        console.log(`  ${label} Life OS 没在跑：不冻、也不用跳过任何会话`);
        continue;
      }
      if (MODE === "apply" && !NO_FREEZE) {
        const wasFrozen = runtime.frozen === true;
        if (!wasFrozen) {
          const after = await endRequest(which, "/api/runtime/freeze", "POST");
          if (after === undefined) throw new Error(`${label} 冻结失败（接口没回应），已中止：不能在没冻住的情况下同步`);
        }
        frozen.push({ which, wasFrozen });
        collectBusy(await endRequest(which, "/api/runtime"));
        console.log(`  ${label} 已冻结${wasFrozen ? "（原本就是冻结的，结束后保持）" : ""}`);
        continue;
      }
      collectBusy(runtime);
      console.log(`  ${label}：frozen=${runtime.frozen === true}（${MODE === "apply" ? "--no-freeze" : MODE + " 不冻结"}）`);
    }
    if (busyIds.size > 0) console.log(`  运行中的会话 ${busyIds.size} 条：它们的 session 文件本轮不碰`);

    // ② 扫两端（冻结之后再扫，减少"扫完又在变"的窗口）
    let started = Date.now();
    const aScan = await scanHome(HOME_A, { hash: true, exclusion: EXCLUSION, inclusion: INCLUSION });
    const secondsA = (Date.now() - started) / 1000;
    started = Date.now();
    const bScan = await scanRemote();
    const secondsB = (Date.now() - started) / 1000;

    console.log("");
    printSide("A（本机）", aScan, secondsA);
    printSide("B（对端）", bScan, secondsB);

    // ③ 三方对齐（或单向镜像）
    const plan = FROM === undefined
      ? planSync({ a: aScan.files, b: bScan.files, snapshot: snapshot?.files ?? {}, busySessionIds: busyIds, exclusion: EXCLUSION, first: FIRST })
      : planOneWay({ from: FROM, a: aScan.files, b: bScan.files, busySessionIds: busyIds, exclusion: EXCLUSION });
    console.log("");
    printPlan(plan, { detail: MODE !== "status" });

    if (MODE !== "apply") {
      console.log("");
      console.log(MODE === "status"
        ? "只读：没有冻结、没有写入。"
        : "dry-run：没有冻结、没有写入（所以正在写的文件不会被标成跳过）。加 --apply 真同步。");
      return;
    }

    // ④ 执行 + 写快照（失败的路径保留旧快照 → 下次重试）
    const tmpRoot = homeTmpDir("host-sync", { home: HOME_A });
    await mkdir(tmpRoot, { recursive: true });
    const workDir = await mkdtemp(join(tmpRoot, "host-sync-"));
    let failures;
    try {
      failures = await transfer(plan, workDir);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
    if (NO_DELETE && (plan.deleteOnA.length + plan.deleteOnB.length) > 0) {
      console.log(`  --no-delete：${plan.deleteOnA.length + plan.deleteOnB.length} 条"对端多出来"的文件原样保留（不删）`);
    }
    const files = { ...(snapshot?.files ?? {}), ...plan.nextFiles };
    for (const p of [...plan.deleteOnA, ...plan.deleteOnB, ...plan.prunedPaths]) delete files[p];
    for (const p of failures.keys()) {
      const old = snapshot?.files?.[p];
      if (old === undefined) delete files[p];
      else files[p] = old;
    }
    await writeSnapshot(STATE_FILE, { a: HOME_A, b: `${SSH.host}:${HOME_B}`, files });

    console.log("");
    console.log(`  快照已写：${STATE_FILE}（${formatCount(Object.keys(files).length)} 条）`);
    if (failures.size > 0) {
      console.log(`  未完成 ${failures.size} 个文件（快照保持旧值，下次会重试）：`);
      for (const [p, why] of [...failures].slice(0, 10)) console.log(`    - ${p} — ${why}`);
      process.exitCode = 1;
    } else {
      console.log("  验收：再跑一次 dry-run，「变化合计」应为 0（运行中的会话会记为跳过）。");
    }
  } finally {
    await unfreezeAll();
    await releaseLock();
    // staging 是每轮独立的：无论成败都清掉（清单文件残留是本轮排查的根因）
    await run("ssh", sshArgs(`rm -rf "${REMOTE_TMP}"`), { allowFail: true }).catch(() => {});
  }
}

await main();
