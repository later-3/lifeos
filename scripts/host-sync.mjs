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
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { DEFAULT_EXCLUSION, createExclusionProfile, planSync, readSnapshot, scanHome, writeSnapshot } from "./host-sync-core.mjs";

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
const API_A = flag("api") ?? "http://127.0.0.1:43120";
const API_B = "http://127.0.0.1:43120";
const NO_FREEZE = has("no-freeze");
// 首批轻量：在基础排除表上再加 `**` + `/tasks/*/home/`、`**` + `/tasks/*/evidence/`、`.git/`（从 6.6G 降到 1G 量级）。
// （写这两个模式时别在块注释里带那三个字符：`*` `*` `/` 就是注释终止符本身，案例 C001）
const LITE = has("lite");
/** 可重复的 `--exclude-extra <glob>`（临时再加几条，不改代码）。 */
const EXTRA_EXCLUDES = argv.reduce((list, arg, index) => (arg === "--exclude-extra" && argv[index + 1] !== undefined ? [...list, argv[index + 1]] : list), []);
const EXCLUSION = LITE || EXTRA_EXCLUDES.length > 0 ? createExclusionProfile({ lite: LITE, extra: EXTRA_EXCLUDES }) : DEFAULT_EXCLUSION;
const FROM = flag("from"); // "a" | "b"，给了就是单向镜像
const TO = flag("to");
const DETAIL_LIMIT = 40;

const SSH = {
  host: flag("remote-host") ?? "later@43.129.185.209",
  port: String(flag("remote-port") ?? "7022"),
  key: flag("remote-key") ?? join(homedir(), ".ssh", "id_ed25519_later_mesh"),
};
const REMOTE_TMP = "/tmp/host-sync";

if (/^(localhost|127\.0\.0\.1)$/.test(SSH.host)) {
  throw new Error("--remote-host 指向本机：两台机器互相镜像才有意义，拒绝执行（会自己覆盖自己）");
}
if (FROM !== undefined || TO !== undefined) {
  if (FROM === undefined || TO === undefined) throw new Error("--from 与 --to 必须同时给（取值 a / b）");
  if (FROM === TO) throw new Error("--from 与 --to 不能相同");
  if (FROM !== "a" && FROM !== "b") throw new Error("--from 只能是 a 或 b（a = 本机，b = 对端）");
}

// —— 进程工具 ——————————————————————————————————————————————————
const shq = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const sshArgs = (command) => [
  "-o", "BatchMode=yes", "-o", "ConnectTimeout=15",
  "-p", SSH.port, "-i", SSH.key, SSH.host, command,
];

function run(cmd, args, { input, cwd, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => { out += chunk; });
    proc.stderr.on("data", (chunk) => { err += chunk; });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0 && !allowFail) {
        const tail = err.trim().split("\n").slice(-3).join(" | ");
        reject(new Error(`${cmd} 失败（exit ${code}）：${tail || "无输出"}`));
        return;
      }
      resolve({ code, out, err });
    });
    proc.stdin.end(input ?? "");
  });
}

/** 多段管道（tar | ssh 之类）：返回每一段的退出码，`failed` 是第一个非零段的下标。 */
function chain(stages) {
  return new Promise((resolve, reject) => {
    const procs = stages.map(([cmd, args]) => spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] }));
    const errs = procs.map(() => "");
    procs.forEach((proc, index) => {
      proc.stderr.on("data", (chunk) => { errs[index] += chunk; });
      proc.on("error", reject);
      if (index + 1 < procs.length) {
        proc.stdout.pipe(procs[index + 1].stdin);
        proc.stdout.on("error", () => {});   // 下游先退出会 EPIPE，属正常收尾
      }
    });
    const last = procs[procs.length - 1];
    let out = "";
    last.stdout.on("data", (chunk) => { out += chunk; });
    let remaining = procs.length;
    const codes = [];
    let failed;
    procs.forEach((proc, index) => {
      proc.on("close", (code) => {
        codes[index] = code;
        if (code !== 0 && failed === undefined) failed = index;
        remaining -= 1;
        if (remaining === 0) resolve({ codes, failed, out, errs });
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
    ["ssh", sshArgs(`mkdir -p ${REMOTE_TMP} && tar -C ${REMOTE_TMP} -xf -`)],
  ]);
  if (res.failed !== undefined) {
    throw new Error(`把扫描模块传到对端失败：${(res.errs[res.failed] ?? "").trim() || `第 ${res.failed + 1} 段退出码 ${res.codes[res.failed]}`}`);
  }
  toolsUploaded = true;
}

async function scanRemote() {
  await ensureRemoteTools();
  // 排除表必须与本地同一套：`--lite` / `--exclude-extra` 一并传过去（否则两侧扫的不是同一批文件）
  const flags = `${LITE ? " --lite" : ""}${EXTRA_EXCLUDES.map((pattern) => ` --exclude-extra ${shq(pattern)}`).join("")}`;
  const res = await run("ssh", sshArgs(`node ${REMOTE_TMP}/host-sync-scan.mjs --home ${shq(HOME_B)} --json${flags}`));
  // 对端的 stdout 只允许有一份 JSON：拿最后一行，且必须以 {"root" 开头（登录脚本的杂音在这里被抓住）
  const line = res.out.trim().split("\n").filter((item) => item.trim() !== "").pop() ?? "";
  if (!line.startsWith('{"root"')) {
    throw new Error(`对端扫描没有给出可用的 JSON（末尾输出：${line.slice(0, 200) || "空"}）`);
  }
  const scan = JSON.parse(line);
  // 两侧排除表对不上 = 扫的不是同一批文件，宁可停下也不做半套同步
  const remotePatterns = scan.stats?.exclusion ?? [];
  if (remotePatterns.length !== EXCLUSION.patterns.length || remotePatterns.some((pattern, index) => pattern !== EXCLUSION.patterns[index])) {
    throw new Error(`两侧排除表不一致（本机 ${EXCLUSION.patterns.length} 条 / 对端 ${remotePatterns.length} 条）：拒绝同步。对端跑的是旧版扫描模块？`);
  }
  return scan;
}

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
  const changes = plan.push.length + plan.pull.length + plan.deleteOnA.length + plan.deleteOnB.length;
  console.log(`  计划：推送 ${formatCount(plan.push.length)} (${formatBytes(pushBytes)}) · 拉取 ${formatCount(plan.pull.length)} (${formatBytes(pullBytes)})`
    + ` · 删除 B ${plan.deleteOnB.length} · 删除 A ${plan.deleteOnA.length}`
    + ` · 冲突 ${plan.conflicts.length} · 跳过 ${plan.skipped.length}（运行中的会话）· 未变 ${formatCount(plan.unchanged)}`);
  console.log(`  变化合计：${changes}（验收判据：apply 之后 dry-run 的这一个数应为 0）`);
  if (!detail) return;
  const show = (title, list, render) => {
    if (list.length === 0) return;
    console.log(`  ${title}（${list.length}）：`);
    for (const item of list.slice(0, DETAIL_LIMIT)) console.log(`    ${render(item)}`);
    if (list.length > DETAIL_LIMIT) console.log(`    … 另有 ${list.length - DETAIL_LIMIT} 条`);
  };
  show("冲突（没有覆盖，等你拍板）", plan.conflicts, (item) => `${item.p} — ${item.reason}`);
  show("→ 对端", plan.push, (item) => item.p);
  show("→ 本机", plan.pull, (item) => item.p);
  show("在 B 上删除", plan.deleteOnB, (p) => p);
  show("在 A 上删除", plan.deleteOnA, (p) => p);
  show("跳过", plan.skipped, (item) => `${item.p} — ${item.reason}`);
}

// —— 传输 ————————————————————————————————————————————————————
/** 单向镜像的计划（`--from` 给了时用；语义等同 rsync --delete，但作用在排除表过滤后的集合上）。 */
function planOneWay(a, b) {
  const plan = {
    push: [], pull: [], deleteOnA: [], deleteOnB: [], conflicts: [], skipped: [],
    unchanged: 0, pruned: 0, nextFiles: {},
  };
  for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const src = FROM === "a" ? a[p] : b[p];
    const dst = FROM === "a" ? b[p] : a[p];
    if (src === undefined) {
      if (dst !== undefined) (FROM === "a" ? plan.deleteOnB : plan.deleteOnA).push(p);
      continue;
    }
    plan.nextFiles[p] = src;
    if (dst === undefined || dst.h !== src.h) {
      (FROM === "a" ? plan.push : plan.pull).push({ p, s: src.s });
    } else {
      plan.unchanged += 1;
    }
  }
  return plan;
}

async function transfer(plan, workDir) {
  const failures = new Map(); // p → 原因（这些路径的快照保持旧值，下次重试）

  if (plan.push.length > 0) {
    const list = join(workDir, "push.txt");
    await writeFile(list, `${plan.push.map((item) => item.p).join("\n")}\n`);
    console.log(`  推送 ${plan.push.length} 个文件到对端 …（这一步可能是分钟级）`);
    const res = await chain([
      ["tar", ["-C", HOME_A, "-cf", "-", "-T", list]],
      ["ssh", sshArgs(`mkdir -p ${shq(HOME_B)} && tar -C ${shq(HOME_B)} -xpf -`)],
    ]);
    if (res.failed !== undefined) {
      const why = `${res.failed === 0 ? "打 tar 包" : "对端解包"}失败：${(res.errs[res.failed] ?? "").trim().slice(-300) || `exit ${res.codes[res.failed]}`}`;
      for (const item of plan.push) failures.set(item.p, why);
    }
  }

  if (plan.pull.length > 0) {
    const listText = `${plan.pull.map((item) => item.p).join("\n")}\n`;
    await run("ssh", sshArgs(`mkdir -p ${REMOTE_TMP} && cat > ${REMOTE_TMP}/pull.txt`), { input: listText });
    console.log(`  从对端拉取 ${plan.pull.length} 个文件 …（这一步可能是分钟级）`);
    const res = await chain([
      ["ssh", sshArgs(`tar -C ${shq(HOME_B)} -cf - -T ${REMOTE_TMP}/pull.txt`)],
      ["tar", ["-C", HOME_A, "-xpf", "-"]],
    ]);
    if (res.failed !== undefined) {
      const why = `${res.failed === 0 ? "对端打包" : "本机解包"}失败：${(res.errs[res.failed] ?? "").trim().slice(-300) || `exit ${res.codes[res.failed]}`}`;
      for (const item of plan.pull) failures.set(item.p, why);
    }
  }

  if (plan.deleteOnB.length > 0) {
    console.log(`  在对端删除 ${plan.deleteOnB.length} 个文件 …`);
    const res = await run("ssh", sshArgs(`cd ${shq(HOME_B)} && xargs -0 rm -f`), {
      input: `${plan.deleteOnB.join("\0")}\0`, allowFail: true,
    });
    if (res.code !== 0) for (const p of plan.deleteOnB) failures.set(p, `对端删除失败：${res.err.trim().slice(-200)}`);
  }

  if (plan.deleteOnA.length > 0) {
    console.log(`  在本机删除 ${plan.deleteOnA.length} 个文件 …`);
    const res = await run("xargs", ["-0", "rm", "-f"], {
      cwd: HOME_A, input: `${plan.deleteOnA.join("\0")}\0`, allowFail: true,
    });
    if (res.code !== 0) for (const p of plan.deleteOnA) failures.set(p, `本机删除失败：${res.err.trim().slice(-200)}`);
  }

  return failures;
}

// —— 主流程 ————————————————————————————————————————————————————
async function main() {
  const hasA = await stat(HOME_A).then((info) => info.isDirectory(), () => false);
  if (!hasA) throw new Error(`本机家目录不存在：${HOME_A}`);
  console.log(`host-sync（${MODE}${FROM === undefined ? "" : ` · 单向 ${FROM}→${TO}`}${LITE ? " · 轻量" : ""}）`);
  console.log(`  A（本机）= ${HOME_A}`);
  console.log(`  B（对端）= ${SSH.host}:${HOME_B}（ssh -p ${SSH.port}）`);
  if (EXCLUSION !== DEFAULT_EXCLUSION) {
    const added = EXCLUSION.patterns.slice(DEFAULT_EXCLUSION.patterns.length);
    console.log(`  排除表：基础 ${DEFAULT_EXCLUSION.patterns.length} 条 + 本轮追加 ${added.length} 条（${added.join("、")}）`);
  }

  const snapshot = await readSnapshot(STATE_FILE);
  console.log(`  快照 = ${STATE_FILE}（${snapshot === undefined ? "没有：首次同步，两边都有且不同的文件会全部报冲突" : `${formatCount(Object.keys(snapshot.files).length)} 条 · 上次 ${snapshot.updatedAt ?? "未知"}`}）`);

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
    const aScan = await scanHome(HOME_A, { hash: true, exclusion: EXCLUSION });
    const secondsA = (Date.now() - started) / 1000;
    started = Date.now();
    const bScan = await scanRemote();
    const secondsB = (Date.now() - started) / 1000;

    console.log("");
    printSide("A（本机）", aScan, secondsA);
    printSide("B（对端）", bScan, secondsB);

    // ③ 三方对齐（或单向镜像）
    const plan = FROM === undefined
      ? planSync({ a: aScan.files, b: bScan.files, snapshot: snapshot?.files ?? {}, busySessionIds: busyIds, exclusion: EXCLUSION })
      : planOneWay(aScan.files, bScan.files);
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
    const workDir = await mkdtemp(join(tmpdir(), "host-sync-"));
    let failures;
    try {
      failures = await transfer(plan, workDir);
    } finally {
      await rm(workDir, { recursive: true, force: true });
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
  }
}

await main();
