#!/usr/bin/env node
/**
 * vpn-run — 按需启动 Clash Verge，用代理执行一条命令，然后恢复原状。
 *
 * 设计原则（道）：
 * - 只改**子进程**的代理环境，不改系统代理；
 * - 只启动/退出**我们自己启动的** Clash；用户已在用的 Clash 不动；
 * - 端口所有者必须确认是 Clash/mihomo，不是别的 VPN；否则失败，不猜。
 *
 * 用法：
 *   node vpn-run.mjs --check
 *   node vpn-run.mjs -- git clone --depth 1 https://github.com/org/repo.git /tmp/repo
 *   node vpn-run.mjs --keep -- curl -sI https://api.github.com
 */
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { statSync } from "node:fs";
import process from "node:process";

const DEFAULT_PROXY = "http://127.0.0.1:7898";
const DEFAULT_APP = "Clash Verge";
const DEFAULT_START_TIMEOUT = 20_000;
const QUIT_TIMEOUT = 5_000;

function usage() {
  console.error(`vpn-run — 按需启动 Clash Verge，用代理执行一条命令

用法：
  node vpn-run.mjs [options] -- <command...>
  node vpn-run.mjs --check [options]

选项：
  --proxy <url>          代理地址；默认 ${DEFAULT_PROXY}
  --app <name>           Clash 应用名；默认 "${DEFAULT_APP}"
  --start-timeout <ms>   等代理端口就绪的超时；默认 ${DEFAULT_START_TIMEOUT}
  --keep                 命令结束后保留 Clash（如果它是本次启动的）
  --force-stop           quit 失败时强杀 verge-mihomo/Clash Verge（最后手段）
  --check                只检查/启动代理并打印状态，不执行命令
  --dry-run              只打印计划，不启动/不执行
  --help                 显示本帮助

退出码：命令的退出码；环境错误 2；--check 成功 0。
`);
}

function parseArgs(argv) {
  const opts = {
    proxy: DEFAULT_PROXY,
    app: DEFAULT_APP,
    startTimeout: DEFAULT_START_TIMEOUT,
    keep: false,
    forceStop: false,
    check: false,
    dryRun: false,
    command: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { opts.command = argv.slice(i + 1); break; }
    if (a === "--help" || a === "-h") { usage(); process.exit(0); }
    if (a === "--keep") { opts.keep = true; continue; }
    if (a === "--force-stop") { opts.forceStop = true; continue; }
    if (a === "--check") { opts.check = true; continue; }
    if (a === "--dry-run") { opts.dryRun = true; continue; }
    const need = ["--proxy", "--app", "--start-timeout"];
    if (need.includes(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 需要一个值`);
      if (a === "--proxy") opts.proxy = v;
      if (a === "--app") opts.app = v;
      if (a === "--start-timeout") {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) throw new Error(`--start-timeout 非法：${v}`);
        opts.startTimeout = n;
      }
      continue;
    }
    if (a.startsWith("-")) throw new Error(`未知参数：${a}（命令请放在 -- 之后）`);
    throw new Error(`命令请放在 -- 之后（收到 ${a}）`);
  }
  if (!opts.check && opts.command.length === 0) throw new Error("缺少命令：在 -- 之后给要执行的命令");
  return opts;
}

function parseProxy(raw) {
  const u = new URL(raw);
  if (u.protocol !== "http:") throw new Error(`只支持 http:// 代理，收到 ${u.protocol}`);
  const port = Number(u.port || 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`代理端口非法：${u.port}`);
  return { url: `http://${u.hostname}:${port}`, host: u.hostname, port };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPortListening(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; socket.destroy(); resolve(v); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function portOwner(port) {
  try {
    const pid = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0];
    if (pid === "") return null;
    const command = execFileSync("ps", ["-p", pid, "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { pid, command };
  } catch {
    return null;
  }
}

function isClashOwner(command) {
  if (command === undefined || command === "") return false;
  if (/iKuuu|VPNC|openvpn|wireguard|tailscale/i.test(command)) return false;
  return /clash|mihomo|verge/i.test(command);
}

function appInstalled(app) {
  try { statSync(`/Applications/${app}.app`); return true; } catch { return false; }
}

function appRunning(app) {
  try {
    execFileSync("pgrep", ["-f", `${app}.app/Contents/MacOS/clash-verge`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function assertProxyPort(host, port) {
  const up = await isPortListening(host, port);
  if (!up) return { up: false, owner: null };
  const owner = portOwner(port);
  if (owner === null) throw new Error(`端口 ${port} 有监听，但查不到进程；拒绝猜测。请用 --proxy 指定 Clash 端口。`);
  if (!isClashOwner(owner.command)) throw new Error(`端口 ${port} 被非 Clash 进程占用：${owner.command}\n换 --proxy 到 Clash 的端口，或先处理该进程。`);
  return { up: true, owner };
}

async function startClash(opts, host, port) {
  if (!appInstalled(opts.app)) throw new Error(`找不到 /Applications/${opts.app}.app；请安装 Clash Verge 或用 --app 指定。`);
  const wasRunning = appRunning(opts.app);
  if (!wasRunning) {
    console.error(`[vpn-run] 启动 ${opts.app} ...`);
    execFileSync("open", ["-a", opts.app], { stdio: "ignore" });
  } else {
    console.error(`[vpn-run] ${opts.app} 已在运行，但 ${port} 未监听；尝试激活/等待 ...`);
    try { execFileSync("osascript", ["-e", `tell application "${opts.app}" to activate`], { stdio: "ignore" }); } catch { /* ignore */ }
  }
  const deadline = Date.now() + opts.startTimeout;
  while (Date.now() < deadline) {
    if (await isPortListening(host, port)) {
      const owner = portOwner(port);
      if (owner === null || !isClashOwner(owner.command)) {
        throw new Error(`端口 ${port} 起来了，但不是 Clash：${owner?.command ?? "未知进程"}；拒绝使用。`);
      }
      return { startedByUs: !wasRunning, wasRunning, owner };
    }
    await sleep(250);
  }
  throw new Error(`等了 ${opts.startTimeout}ms，${opts.app} 的代理端口 ${port} 仍未监听。请打开 Clash 检查内核/混合端口设置，或用 --proxy 指定。`);
}

async function stopClash(opts, host, port) {
  console.error(`[vpn-run] 退出 ${opts.app} ...`);
  try { execFileSync("osascript", ["-e", `tell application "${opts.app}" to quit`], { stdio: "ignore" }); } catch { /* ignore */ }
  const deadline = Date.now() + QUIT_TIMEOUT;
  while (Date.now() < deadline) {
    if (!(await isPortListening(host, port, 300))) return true;
    await sleep(250);
  }
  if (opts.forceStop) {
    console.error("[vpn-run] quit 超时，--force-stop 强杀 Clash 进程 ...");
    try { execFileSync("pkill", ["-f", `${opts.app}.app/Contents/MacOS/clash-verge`], { stdio: "ignore" }); } catch { /* ignore */ }
    try { execFileSync("pkill", ["-f", "verge-mihomo"], { stdio: "ignore" }); } catch { /* ignore */ }
    await sleep(1000);
    if (!(await isPortListening(host, port, 300))) return true;
  }
  console.error(`[vpn-run] 警告：${opts.app} 退出后 ${port} 仍在监听；可能还有其他 Clash 实例。未强杀（需要时加 --force-stop）。`);
  return false;
}

function proxyEnv(proxyUrl) {
  return {
    ...process.env,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
  };
}

function runCommand(command, env) {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { stdio: "inherit", env });
    child.once("error", (error) => { console.error(`[vpn-run] 启动命令失败：${error.message}`); resolve(2); });
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const proxy = parseProxy(opts.proxy);
  const initial = await assertProxyPort(proxy.host, proxy.port);

  if (opts.dryRun) {
    console.error(`[vpn-run] dry-run: proxy=${proxy.url} up=${initial.up} app=${opts.app} keep=${opts.keep} forceStop=${opts.forceStop}`);
    if (!initial.up) console.error(`[vpn-run] dry-run: 将启动 ${opts.app} 并等待 ${proxy.port}`);
    if (!opts.check) console.error(`[vpn-run] dry-run: 将执行 ${opts.command.join(" ")}`);
    return 0;
  }

  let started = { startedByUs: false, wasRunning: true };
  if (!initial.up) {
    started = await startClash(opts, proxy.host, proxy.port);
    if (started.startedByUs) console.error(`[vpn-run] Clash 已启动（本次由 vpn-run 启动，结束后会退出）`);
    else console.error(`[vpn-run] Clash 原本已在运行；结束后不退出`);
  } else {
    console.error(`[vpn-run] 代理已在监听：${proxy.url}（${initial.owner?.command ?? "clash"}）`);
  }

  let code = 0;
  if (opts.check) {
    console.error(`[vpn-run] check ok: ${proxy.url}`);
  } else {
    console.error(`[vpn-run] 执行：${opts.command.join(" ")}`);
    code = await runCommand(opts.command, proxyEnv(proxy.url));
    console.error(`[vpn-run] 命令退出码：${code}`);
  }

  if (started.startedByUs && !opts.keep) await stopClash(opts, proxy.host, proxy.port);
  else if (opts.keep) console.error(`[vpn-run] --keep：保留 Clash 运行`);
  return code;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(`[vpn-run] 环境错误：${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
});
