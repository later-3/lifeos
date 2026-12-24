#!/usr/bin/env node
// host-switch：把手机入口 `lifeos.ai4child.asia` 的 `/api/*` 上游在两档之间切换（设计 0016 §3.2 + §9 v6；Task 0070 P2）。
//
//   node scripts/host-switch.mjs --show     # 现在指向谁（并核对公开入口实际由哪端在服务）
//   node scripts/host-switch.mjs ai         # 切到 pop-os（先冻住 Mac，不杀进程）
//   node scripts/host-switch.mjs mac        # 切回 Mac
//   node scripts/host-switch.mjs ai --dry-run   # 只算会改哪一行，不动 Caddy、不冻结
//
// 顺序是硬的（设计 §3.2）：
//   ① 目标端必须**先活着**（否则切过去就是 502，快速失败，不碰 Caddy）
//   ② 冻结旧端（`POST /api/runtime/freeze`：新回合被拒、调度不跑、dispatch 被拒；**进程不杀、端口在听**）
//   ③ 备份 Caddyfile → ④ 只换 `/api` 那一行的上游 → `systemctl reload caddy`
//   ⑤ 解冻新端 → ⑥ `https://lifeos.ai4child.asia/api/runtime` 的 bootId 必须等于新端 bootId（最多等 ~30s）
//   ⑦ 任何一步失败 → 写回备份 + reload + 恢复旧端的冻结状态，然后如实报错退出
//
// 判定（哪一行、怎么换、怎么换回来）全在 host-switch-core.mjs，有单测；这里只做编排。
// **三种执行环境**都支持（设计 §3.2 + 2026-12-18 用户要求）：
//   ① Mac 上（mac 端本机、ai 端 ssh 到 pop-os）；
//   ② hk 本机（`/etc/caddy/Caddyfile` 读得到 → 本机模式，两端都在 hk 上看得见）；
//   ③ **pop-os 上**（两跳都经 hk：mac 的 unix socket / ai 的 frpc 43130）——这样切到 AI 之后，
//      AI 那边的 Agent 自己就能切回 Mac，不依赖 Mac 活着。
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import {
  SITE, TARGETS, backupFileName, classifyUpstream, defaultEnds, ingressTargetOf, parseUpstream, replaceUpstream,
  singleWriterVerdict, syncGateVerdict,
} from "./host-switch-core.mjs";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const has = (name) => argv.includes(`--${name}`);

const TARGET = argv.find((arg) => arg === "mac" || arg === "ai");
const SHOW = has("show");
const DRY_RUN = has("dry-run");
const PUBLIC_URL = flag("public-url") ?? "https://lifeos.ai4child.asia";
const VERIFY_TIMEOUT_MS = Number(flag("timeout") ?? "30000") || 30000;
/**
 * 冻旧端时传的 TTL：**0 = 不自动过期**（2026-12-18 实测：默认 60 秒到期后旧端自己恢复受理 →
 * 切完一分钟就回落到两个写者，日志 `expireFreezeIfStale … {ttlMs: 60000}`）。
 * 代价是"可能永远冻住"——所以本工具同时提供反序解冻（`host-switch mac` 会 unfreeze 目标端）。
 * 旧版本后端会忽略这个字段（仍按 60 秒），此时模型会照旧过期，不报错。
 */
const DURABLE_FREEZE = { ttlMs: 0 };
/**
 * 「先同步，再切换」（多端规范 multi-host.md §3）：切换前跑一次同步的只读检查，普通文件有差异就中止。
 * 实现方式：起一个子进程跑 host-sync --dry-run（同机、同一套 core），解析它的「变化合计」行做判定。
 * **没有绕过口**（2026-12-18 用户拍板：不设 --force）——唯一出路是先同步。
 */
const SYNC_SCRIPT = flag("sync-script") ?? join(dirname(fileURLToPath(import.meta.url)), "host-sync.mjs");
const HOME_ROOT = flag("sync-home") ?? process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos");
/**
 * 同步闸怎么连对端（2026-12-18 LAN 实测教训）：闸调的 host-sync 子进程**默认打公网 7022**，
 * 而家里公网隧道极慢且断（5MB 65s+reset）→ 闸报「没有同步检查报告」，看似玄学其实是参数没转发。
 * 所以把可达的远端参数转发给它：`--sync-remote-host/--sync-remote-port`（或直接复用 `--ai-host/--ai-port`）。
 */
const SYNC_REMOTE_HOST = flag("sync-remote-host") ?? flag("ai-host");
const SYNC_REMOTE_PORT = flag("sync-remote-port") ?? flag("ai-port");

/** 跑一次 host-sync 的只读检查，返回 {plainChanges, runtimeChanges, sqliteChanges, raw, stderrTail} 或 undefined。 */
async function runSyncGate() {
  const args = [SYNC_SCRIPT, "--dry-run", "--state", join(HOME_ROOT, "state", "host-sync-state.json")];
  // 转发远端可达性参数（LAN 内网直连 vs 公网隧道，由调用方决定）
  if (SYNC_REMOTE_HOST !== undefined) args.push("--remote-host", SYNC_REMOTE_HOST);
  if (SYNC_REMOTE_PORT !== undefined) args.push("--remote-port", SYNC_REMOTE_PORT);
  const res = await run(process.execPath, args, { allowFail: true });
  const line = (res.out + "\n" + res.err).split("\n").find((item) => item.includes("变化合计"));
  if (line === undefined) {
    // 读不到报告时**把子进程 stderr 尾部一并带出**——否则用户看到的只是模糊的「没跑或读不到」
    const errLines = (res.err || "").trim().split("\n").filter((item) => item.trim() !== "");
    const errorLine = errLines.find((item) => item.startsWith("Error:")) ?? errLines[0] ?? "";
    const stderrTail = errorLine.slice(0, 200);
    return { error: stderrTail === "" ? `子进程 exit ${res.code}，无输出` : stderrTail };
  }
  const m = /= 普通文件 (\d+) \+ 运行态 (\d+) \+ SQLite 组 (\d+)/.exec(line);
  if (m === null) return { error: `「变化合计」行格式不认识：${line.trim().slice(0, 160)}` };
  return { plainChanges: Number(m[1]), runtimeChanges: Number(m[2]), sqliteChanges: Number(m[3]), raw: line.trim() };
}

if (!SHOW && TARGET === undefined) {
  console.error("用法：node scripts/host-switch.mjs <mac|ai> [--dry-run]  或  --show");
  process.exit(2);
}

// —— Caddyfile 在哪、谁有 sudo ————————————————————————————————
const CADDY = {
  file: flag("caddyfile") ?? "/etc/caddy/Caddyfile",
  host: flag("caddy-host") ?? "ubuntu@43.129.185.209",
  port: String(flag("caddy-port") ?? "22"),
  key: flag("caddy-key") ?? join(homedir(), ".ssh", "id_ed25519_hk1"),
};
const LOCAL = flag("caddy-mode") === "local" || (flag("caddy-mode") === undefined && existsSync(CADDY.file));

// —— 两端的探测（按平台取默认，可覆盖）——————————————————————
const ENDS = defaultEnds(process.platform, { caddyLocal: LOCAL });
if (flag("mac-url") !== undefined) ENDS.mac = { kind: "local-http", url: flag("mac-url"), label: `Mac ${flag("mac-url")}（覆盖）` };
if (flag("ai-url") !== undefined) ENDS.ai = { kind: "local-http", url: flag("ai-url"), label: `pop-os ${flag("ai-url")}（覆盖）` };
const AI_SSH = {
  host: flag("ai-host") ?? "later@43.129.185.209",
  port: String(flag("ai-port") ?? "7022"),
  key: flag("ai-key") ?? join(homedir(), ".ssh", "id_ed25519_later_mesh"),
};

// —— 进程工具 ————————————————————————————————————————————————
const shq = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(cmd, args, { input, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => { out += chunk; });
    proc.stderr.on("data", (chunk) => { err += chunk; });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0 && !allowFail) {
        reject(new Error(`${cmd} 失败（exit ${code}）：${err.trim().split("\n").slice(-3).join(" | ") || "无输出"}`));
        return;
      }
      resolve({ code, out, err });
    });
    proc.stdin.end(input ?? "");
  });
}

const sshCaddy = (command) => ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-p", CADDY.port, "-i", CADDY.key, CADDY.host, command];

/** Caddyfile 所在主机上的 shell 命令（sudo 一律带 -n：不能因为要密码就挂住）。 */
function caddy(command, options = {}) {
  if (LOCAL) return run("sh", ["-c", command], options);
  return run("ssh", sshCaddy(command), options);
}

async function caddyRead() {
  if (LOCAL) return readFile(CADDY.file, "utf8");
  const res = await run("ssh", sshCaddy(`cat ${shq(CADDY.file)}`));
  return res.out;
}

async function caddyWrite(text) {
  await caddy(`sudo -n tee ${shq(CADDY.file)} >/dev/null`, { input: text });
}

async function caddyBackup(name) {
  const path = join(dirname(CADDY.file), name);
  await caddy(`sudo -n cp -a ${shq(CADDY.file)} ${shq(path)}`);
  const check = await caddy(`sudo -n test -s ${shq(path)}`, { allowFail: true });
  if (check.code !== 0) throw new Error(`备份没有写成功：${path}`);
  return path;
}

async function caddyRestore(path) {
  await caddy(`sudo -n cp -a ${shq(path)} ${shq(CADDY.file)}`);
  await caddyReload();
}

/**
 * 候选配置先校验（`caddy validate`）：语法坏的新配置**永远不碰线上文件**。
 * 为什么值得多一步：改错一个括号的代价是整站 502，而这一步的代价是一次 local 解析。
 */
async function caddyValidate(text) {
  // 候选配置落 caddy 宿主家内 tmp（`$HOME` 在目标宿主 shell 展开；`shq` 是单引号不展开 → 用双引号）
  const dir = "$HOME/.lifeos/tmp/host-switch";
  const candidate = `${dir}/candidate-${process.pid}.caddy`;
  await caddy(`mkdir -p "${dir}" && cat > "${candidate}"`, { input: text });
  const res = await caddy(`caddy validate --config "${candidate}" --adapter caddyfile`, { allowFail: true });
  await caddy(`rm -f "${candidate}"`, { allowFail: true });
  if (res.code !== 0) {
    throw new Error(`候选配置没过 caddy validate，拒绝写入（线上文件没动）：${(res.err || res.out).trim().split("\n").slice(-4).join(" | ")}`);
  }
}

async function caddyReload() {
  await caddySlow("sudo -n systemctl reload caddy");
  const active = await caddy("sudo -n systemctl is-active caddy", { allowFail: true });
  if (active.out.trim() !== "active") throw new Error(`reload 之后 caddy 不是 active 状态：${active.out.trim() || active.err.trim()}`);
}

/** reload/备份这类可能慢一点（hk 是远端的），给一个更宽的超时。 */
async function caddySlow(command) {
  if (LOCAL) {
    const res = await run("sh", ["-c", command], { allowFail: true });
    if (res.code !== 0) throw new Error(`「${command}」失败：${res.err.trim().slice(-300)}`);
    return res;
  }
  const res = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=10", "-p", CADDY.port, "-i", CADDY.key, CADDY.host, command], { allowFail: true });
  if (res.code !== 0) throw new Error(`「${command}」在 ${CADDY.host} 上失败：${res.err.trim().slice(-300)}`);
  return res;
}

// —— 一端的运行态 ————————————————————————————————————————————
function aiSsh(command) {
  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-p", AI_SSH.port, "-i", AI_SSH.key, AI_SSH.host, command];
}

/**
 * 打一端的运行态。**curl 那几条只是"在哪台机器上跑 curl"不同**：
 * - `local-http`：本进程 fetch（Mac 上的 43120）；
 * - `ai-ssh-http`：经 ssh 到 pop-os 打它本机；
 * - `local-unix` / `caddy-unix`：unix socket（hk 上的反隧道），本机跑 / 经 ssh 到 hk 跑；
 * - `caddy-http` / `local-http`：经 hk 的本机端口（frpc 43130）。
 * 为什么必须在"正确的机器上"打：frpc 与反隧道都只在 hk 上监听，pop-os 自己看不见它们。
 */
async function endRequest(name, path, method = "GET", body = undefined) {
  const end = ENDS[name];
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (end.kind === "local-http") {
    try {
      const response = await fetch(`${end.url}${path}`, {
        method,
        signal: AbortSignal.timeout(8000),
        ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: payload }),
      });
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(`${end.label} 的 ${path} 返回 ${response.status}`);
      return body;
    } catch (err) {
      const code = err?.cause?.code ?? err?.code;
      if (code === "ECONNREFUSED" || code === "ECONNRESET" || err?.name === "TimeoutError" || err?.name === "AbortError") return undefined;
      throw err;
    }
  }
  const bodyArgs = payload === undefined ? "" : ` -H 'content-type: application/json' -d ${shq(payload)}`;
  const command = end.kind.endsWith("unix")
    ? `curl -s -m 8 -X ${method}${bodyArgs} --unix-socket ${shq(end.url)} http://localhost${path}`
    : `curl -s -m 8 -X ${method}${bodyArgs} ${shq(`${end.url}${path}`)}`;
  const res = end.kind.startsWith("caddy-")
    ? await caddy(command, { allowFail: true })                          // 经 ssh 到 hk（或在 hk 本机）
    : end.kind === "local-unix"
      ? await run("sh", ["-c", command], { allowFail: true })            // 本机 unix socket
      : await run("ssh", aiSsh(command), { allowFail: true });           // 经 ssh 到 pop-os
  const text = res.out.trim();
  if (res.code !== 0 || text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${end.label} 的 ${path} 不是 JSON：${text.slice(0, 200)}`);
  }
}

// 公开入口的运行态。失败时**带上原因**（-f 会把 4xx/5xx 也变成非零退出，只报"取不到"等于把线索丢了）。
async function publicRuntime() {
  const res = await run("curl", ["-fsS", "-m", "10", `${PUBLIC_URL}/api/runtime`], { allowFail: true });
  if (res.code !== 0) return { error: `curl exit ${res.code}：${(res.err || res.out).trim().slice(0, 200) || "无输出"}` };
  try {
    return { runtime: JSON.parse(res.out) };
  } catch {
    return { error: `响应不是 JSON：${res.out.trim().slice(0, 160)}` };
  }
}

const say = (line) => console.log(line);
const short = (bootId) => String(bootId).slice(0, 8);

/**
 * 入口链路探活：**从 Caddy 那一台出发**打目标端，返回它看到的 bootId。
 *
 * 为什么不直接用 endRequest：那个探的是“目标端本体”。ai 档本体在 pop-os（ssh 直连 43120），
 * 而手机走的是 hk 本机 127.0.0.1:43130（frpc 隔开的一跳）——frpc 掉了本体照样活着，
 * 只验本体就会“预检通过、切过去 502”（43130 就绪那天发现的判据缺口）。
 */
async function ingressProbe(target) {
  const ingress = ingressTargetOf(TARGETS[target].upstream);
  if (ingress.kind === "unknown") return { error: `上游 ${TARGETS[target].upstream} 不是 unix/… 或 host:port 形态，没法探入口链路` };
  const command = ingress.kind === "unix"
    ? `curl -s -m 8 --unix-socket ${shq(ingress.socket)} http://localhost/api/runtime`
    : `curl -s -m 8 ${shq(`${ingress.base}/api/runtime`)}`;
  const res = await caddy(command, { allowFail: true });
  const text = res.out.trim();
  if (res.code !== 0 || text === "") {
    const where = LOCAL ? "本机" : CADDY.host;
    return { error: `从 ${where} 打 ${TARGETS[target].upstream} 没有响应（curl exit ${res.code}${res.err.trim() ? `：${res.err.trim().slice(0, 120)}` : ""}）` };
  }
  try {
    return { bootId: JSON.parse(text).bootId };
  } catch {
    return { error: `返回不是 JSON：${text.slice(0, 120)}` };
  }
}

async function describeBoth() {
  const ends = {};
  for (const name of ["mac", "ai"]) {
    const runtime = await endRequest(name, "/api/runtime");
    if (runtime === undefined) {
      ends[name] = { reachable: false };
      say(`  ${name}：不可达（${ENDS[name].label}）`);
      continue;
    }
    ends[name] = { reachable: true, frozen: runtime.frozen === true, bootId: runtime.bootId };
    say(`  ${name}：bootId=${short(runtime.bootId)}…  frozen=${runtime.frozen === true}  running=${(runtime.running ?? []).length}  （${ENDS[name].label}）`);
  }
  return ends;
}

/** 打印单写者判定（active 必须 unfrozen；其余在跑的端必须 frozen）。 */
async function reportSingleWriter(active) {
  const ends = await describeBoth();
  const verdict = singleWriterVerdict(active, ends);
  say(`  单写者：${verdict.state}${verdict.state === "single-writer" ? "" : " ⚠"} —— ${verdict.detail}`);
  return verdict;
}

// —— --show ————————————————————————————————————————————————————
async function show() {
  say(`Caddyfile：${LOCAL ? "本机" : `${CADDY.host}（ssh）`} ${CADDY.file}`);
  const parsed = parseUpstream(await caddyRead());
  if (parsed === undefined) {
    say("当前上游：**解析不出来**（结构不认识，--show 到此为止；先人工看一眼 Caddyfile）");
  } else {
    const which = classifyUpstream(parsed.upstream);
    say(`当前上游：${parsed.upstream} → ${which === "unknown" ? "未知端（不是 mac/ai 两档之一）" : which}   （第 ${parsed.line + 1} 行，matcher @${parsed.matcher}）`);
  }
  say("两档：mac = " + TARGETS.mac.upstream + " · ai = " + TARGETS.ai.upstream);
  say("");
  say("入口链路（从 Caddy 那台出发——切换后手机走的就是这一跳）：");
  for (const name of ["mac", "ai"]) {
    const probe = await ingressProbe(name);
    if (probe.error !== undefined) {
      say(`  ${name}：✗ ${probe.error}`);
      continue;
    }
    const own = await endRequest(name, "/api/runtime");
    const verdict = own === undefined
      ? "本体不可达，无法比对 ✗"
      : own.bootId === probe.bootId ? "与本体一致 ✓" : `与本体不一致 ✗（本体 ${short(own.bootId)}…）`;
    say(`  ${name}：${TARGETS[name].upstream} → bootId=${short(probe.bootId)}… ${verdict}`);
  }
  say("");
  say("两端本体：");
  await describeBoth();
  const pub = await publicRuntime();
  if (pub.runtime === undefined) {
    say(`\n公开入口：${PUBLIC_URL}/api/runtime 取不到 —— ${pub.error}`);
    return;
  }
  let servedBy = "未知（两端 bootId 都对不上）";
  for (const name of ["mac", "ai"]) {
    const runtime = await endRequest(name, "/api/runtime");
    if (runtime !== undefined && runtime.bootId === pub.runtime.bootId) servedBy = name;
  }
  say(`\n公开入口实际由 **${servedBy}** 服务（bootId=${short(pub.runtime.bootId)}…）——这是最硬的事实：Caddyfile 说的与它不一致就说明中间还有一层`);
  // 单写者（设计 §2.3 v6 的实操口径）：active 必须 unfrozen，其余在跑的端必须 frozen
  const active = parsed === undefined ? "unknown" : classifyUpstream(parsed.upstream);
  say("");
  await reportSingleWriter(active);
}

// —— 切换 ————————————————————————————————————————————————————
async function waitForBoot(expectedBootId) {
  const deadline = Date.now() + VERIFY_TIMEOUT_MS;
  let last = "还没有成功请求";
  while (Date.now() < deadline) {
    const res = await run("curl", ["-fsS", "-m", "10", `${PUBLIC_URL}/api/runtime`], { allowFail: true });
    if (res.code === 0) {
      try {
        const runtime = JSON.parse(res.out);
        if (runtime.bootId === expectedBootId) return { ok: true, bootId: runtime.bootId };
        last = `bootId=${String(runtime.bootId).slice(0, 8)}…（期望 ${String(expectedBootId).slice(0, 8)}…）`;
      } catch {
        last = `响应不是 JSON：${res.out.slice(0, 120)}`;
      }
    } else {
      last = `curl exit ${res.code}：${res.err.trim().slice(0, 120)}`;
    }
    await sleep(1500);
  }
  return { ok: false, last };
}

async function switchTo(target) {
  // —— 同步闸（规范 multi-host.md §3「必须先同步，再切换」；没有绕过口）——
  say("⏳ 先同步，再切换：跑一次 host-sync 只读检查 …");
  const report = await runSyncGate();
  const verdict = syncGateVerdict(report);
  if (report !== undefined && report.raw !== undefined) say("   " + report.raw);
  if (verdict.ok !== true) {
    say("✖ 同步闸拦下：" + verdict.reason);
    if (report?.error !== undefined) say("   host-sync 尾部输出：" + report.error);
    process.exitCode = 1;
    return;
  }
  say("   " + verdict.reason);

  const text = await caddyRead();
  const parsed = parseUpstream(text);
  if (parsed === undefined) throw new Error(`在 ${CADDY.file} 里解析不出 ${SITE} 的 /api 上游，拒绝改动（先 --show 看结构）`);
  const currentEnd = classifyUpstream(parsed.upstream);
  say(`当前上游：${parsed.upstream}（${currentEnd}）→ 目标：${target}（${TARGETS[target].upstream}）`);

  // 已经是目标端：只保证它没被冻着（幂等；第二次跑就是纯 no-op）
  if (currentEnd === target) {
    const runtime = await endRequest(target, "/api/runtime");
    if (runtime === undefined) throw new Error(`Caddyfile 已指向 ${target}，但那一端不可达（${ENDS[target].label}）：先把它起起来`);
    if (runtime.frozen === true) {
      await endRequest(target, "/api/runtime/unfreeze", "POST");
      say(`入口已经是 ${target}；只是它被冻结着，已解冻`);
    } else {
      say(`入口已经是 ${target}，无需改动（幂等 no-op）`);
    }
    return;
  }

  // ① 目标端先活着
  const targetRuntime = await endRequest(target, "/api/runtime");
  if (targetRuntime === undefined) throw new Error(`目标端 ${target} 不可达（${ENDS[target].label}）：切换过去只会得到 502，已中止（Caddyfile 没动）`);
  const targetBootId = targetRuntime.bootId;
  // 本体可达 ≠ 入口链路可达：还要验 Caddy 实际会走的那一跳（frpc 是单独会断的环节）
  const ingress = await ingressProbe(target);
  if (ingress.error !== undefined) throw new Error(`入口链路不通：${ingress.error}——Caddy 切过去只会 502，已中止（Caddyfile 没动）`);
  if (ingress.bootId !== targetBootId) {
    throw new Error(`入口链路到达的不是 ${target} 本体（入口 bootId=${short(ingress.bootId)}… vs 本体 ${short(targetBootId)}…），已中止（Caddyfile 没动）`);
  }
  say(`① 目标端 ${target} 本体可达，且入口链路（${TARGETS[target].upstream}）到了同一个进程：bootId=${short(targetBootId)}…  frozen=${targetRuntime.frozen === true}`);

  if (DRY_RUN) {
    const replaced = replaceUpstream(text, SITE, TARGETS[target].upstream);
    say(`② dry-run：只改第 ${parsed.line + 1} 行 —— ${parsed.upstream} → ${replaced.after}`);
    await caddyValidate(replaced.text);
    say("③ dry-run：候选配置已过 caddy validate（真跑时先写备份，再写线上）");
    say("   没有备份、没有写、没有 reload、没有冻结。去掉 --dry-run 才执行。");
    return;
  }

  // ② 冻结旧端（不杀进程）
  let frozeOld = false;
  if (currentEnd === "unknown") {
    say("② 旧端认不出（上游不是两档之一）：跳过冻结，切换后请留意旧端是否还在写");
  } else {
    const oldRuntime = await endRequest(currentEnd, "/api/runtime");
    if (oldRuntime === undefined) {
      say(`② 旧端 ${currentEnd} 不可达：跳过冻结`);
    } else if (oldRuntime.frozen === true) {
      say(`② 旧端 ${currentEnd} 本来就是冻结的（进程活着，事后保持冻结）`);
    } else {
      const frozen = await endRequest(currentEnd, "/api/runtime/freeze", "POST", DURABLE_FREEZE);
      frozeOld = true;
      const ttl = frozen?.ttlMs;
      say(`② 旧端 ${currentEnd} 已冻结（新回合/调度/dispatch 都会被拒；进程没杀）`
        + (ttl === undefined ? "；⚠ 这端后端不认识 ttlMs，仍会 60 秒后自动解冻（需重启该端才能长期冻结）" : `；ttlMs=${ttl}${ttl === 0 ? "（不自动过期）" : ""}`));
    }
  }

  let backupPath;
  try {
    // ③ 备份 + ④ 写 + reload
    backupPath = await caddyBackup(backupFileName());
    say(`③ 备份：${backupPath}`);
    const replaced = replaceUpstream(text, SITE, TARGETS[target].upstream);
    await caddyValidate(replaced.text);
    await caddyWrite(replaced.text);
    await caddyReload();
    say(`④ 上游已改为 ${replaced.after}，caddy reload 完成（第 ${parsed.line + 1} 行）`);

    // ⑤ 解冻新端
    const afterSwitch = await endRequest(target, "/api/runtime");
    if (afterSwitch?.frozen === true) {
      await endRequest(target, "/api/runtime/unfreeze", "POST");
      say(`⑤ 新端 ${target} 已解冻`);
    }

    // ⑥ 验证 bootId 属新端
    const verified = await waitForBoot(targetBootId);
    if (verified.ok !== true) {
      throw new Error(`切过去了但公开入口没指向新端（${verified.last}）`);
    }
    say(`⑥ 验证：${PUBLIC_URL}/api/runtime = 200，bootId 属 ${target} ✓`);
    say("");
    say(`完成：手机入口现在指向 **${target}**；旧端 ${currentEnd === "unknown" ? "（未知端）" : currentEnd} 已冻结、进程未杀（单写者：切完旧端保持冻结，切回时再反序）。`);
    say("记住：freeze 是内存态——旧端重启后要重新冻（设计 §2.3 的边界）。");
    say("切完的实际状态：");
    const verdict = await reportSingleWriter(target);
    if (verdict.state === "two-writers") say("  提示：两端都能写。旧端冻结失败/被重启过？重跑一次本命令（幂等）会把目标端确认成活。");
  } catch (err) {
    // ⑦ 失败还原（备份 → reload；旧端恢复它原来的冻结状态）
    say(`✖ 失败：${err instanceof Error ? err.message : String(err)}`);
    if (backupPath !== undefined) {
      await caddyRestore(backupPath).then(
        () => say(`  已写回备份并 reload：${backupPath}`),
        (restoreErr) => say(`  ✖ 还原也失败了（需要人工处理）：${restoreErr.message}；备份在 ${backupPath}`),
      );
    }
    if (frozeOld && currentEnd !== "unknown") {
      await endRequest(currentEnd, "/api/runtime/unfreeze", "POST").catch(() => {});
      say(`  已解冻旧端 ${currentEnd}（它重新接收新回合）`);
    }
    // 还原后把前半段工序的结论也报出来，便于用户判断现在停在哪
    const pub = await publicRuntime();
    say(pub.runtime === undefined
      ? `  现在公开入口取不到：${pub.error}`
      : `  现在公开入口 bootId=${String(pub.runtime.bootId).slice(0, 8)}…（用于确认回到了哪一端）`);
    process.exitCode = 1;
  }
}

if (SHOW) await show();
else await switchTo(TARGET);
