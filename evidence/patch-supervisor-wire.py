#!/usr/bin/env python3
# 0009 P2：dev-supervisor.mjs 接 SIGHUP 控制通道
#   - 核票（sighupAccept）→ 置位（sighupGate：arm/refresh/expired）
#   - 绕主区守卫（显式请求 ≠ 误改），保留 decideRestart 的 drain+wait 链
#   - 等待超时（120s = 2×DRAIN_TTL）→ 放弃 + warn，不强杀
from pathlib import Path

p = Path("scripts/dev-supervisor.mjs")
src = p.read_text()

# 1) import 增加两个纯函数
old_import = 'import { decideRestart } from "./dev-supervisor-core.mjs";'
new_import = 'import { decideRestart, sighupAccept, sighupGate, SIGHUP_WAIT_DEADLINE_MS } from "./dev-supervisor-core.mjs";'
assert old_import in src, "import line not found"
src = src.replace(old_import, new_import)

# 2) 模块变量 + 读票函数 + SIGHUP handler，插在 `let drainRequested = false;` 之后
anchor = "let drainRequested = false;"
assert anchor in src, "drainRequested anchor not found"
sighup_block = anchor + '''

// —— SIGHUP 控制通道状态（Task 0009）——
// 票据：只有过双闸的 lifeos_instance_restart 工具会写（state/instance-restart-request.json）；
// 裸 SIGHUP 无票 → 忽略。armed：待重启态（幂等：再收只刷新时间戳）。
let sighupArmed = false;
let sighupArmedAt = undefined;

const restartTicketPath = () => {
  const home = process.env.LIFEOS_HOME ?? homedir() + "/.lifeos";
  return home + "/state/instance-restart-request.json";
};

function readRestartTicket() {
  try {
    return JSON.parse(readFileSync(restartTicketPath(), "utf8"));
  } catch {
    return undefined;
  }
}

process.on("SIGHUP", () => {
  const ticket = readRestartTicket();
  const verdict = sighupAccept({ ticket, selfPid: process.pid, childPid: child?.pid, now: Date.now() });
  if (!verdict.accept) {
    log("SIGHUP 忽略（" + verdict.reason + "）——没有有效的 restart 请求票据");
    return;
  }
  const gate = sighupGate({ pending: sighupArmed, armedAt: sighupArmedAt, now: Date.now(), deadlineMs: SIGHUP_WAIT_DEADLINE_MS });
  if (gate.action === "refresh") {
    sighupArmedAt = Date.now();
    log("SIGHUP：已在待重启态，仅刷新时间戳（幂等，不排队第二次）");
    return;
  }
  if (gate.action === "expired") {
    sighupArmed = false;
    log("SIGHUP：等待超时后再次收到——重新置位");
  }
  sighupArmed = true;
  sighupArmedAt = Date.now();
  log("SIGHUP：restart 工具请求重启（核票通过；绕主区守卫，保留 drain+wait 链）");
  changed = true;
  forceRestart = true;
  void tryRestart();
});'''
src = src.replace(anchor, sighup_block)

# 3) forceRestart 标志 + tryRestart 绕守卫
old_flag = "let drainRequested = false;"
# （anchor 已被替换，改用别的锚）—— 在 `const shutdown = async () => {` 前不加；
# forceRestart 声明放在 sighupArmed 旁边：
src = src.replace("let sighupArmed = false;", "let sighupArmed = false;\nlet forceRestart = false;   // SIGHUP 显式请求：绕过主区守卫（保留 decideRestart 链）")

old_guard = '  if (srcChangeAction({ kind, allowMainEdits: process.env.LIFEOS_SUPERVISOR_ALLOW_MAIN_EDITS === "1" }) === "guard") {'
new_guard = '  if (!forceRestart && srcChangeAction({ kind, allowMainEdits: process.env.LIFEOS_SUPERVISOR_ALLOW_MAIN_EDITS === "1" }) === "guard") {'
assert old_guard in src, "guard line not found"
src = src.replace(old_guard, new_guard)

# 4) 等待轮询里加超时放弃（decision==="wait" 分支）+ 重启完成后清标志
old_wait = '''    if (polling === undefined) {
      log(`源码已改动；有 ${running} 个回合在跑，等它们结束后再重启（不打断回合）`);
      polling = setInterval(() => { void tryRestart(); }, POLL_MS);
    }
    return;'''
new_wait = '''    if (polling === undefined) {
      log(`源码已改动；有 ${running} 个回合在跑，等它们结束后再重启（不打断回合）`);
      polling = setInterval(() => {
        // SIGHUP 请求的等待上限（H1）：超时放弃 + warn，不强杀（回合比重启贵）。
        if (forceRestart && sighupArmed && sighupArmedAt !== undefined && Date.now() - sighupArmedAt > SIGHUP_WAIT_DEADLINE_MS) {
          sighupArmed = false;
          forceRestart = false;
          changed = false;
          if (polling !== undefined) { clearInterval(polling); polling = undefined; }
          log("SIGHUP：等待 running 清零超过 " + (SIGHUP_WAIT_DEADLINE_MS / 1000) + "s，放弃本次重启（warn，不强杀；回合结束后可再次触发）");
          return;
        }
        void tryRestart();
      }, POLL_MS);
    }
    return;'''
assert old_wait in src, "wait branch not found"
src = src.replace(old_wait, new_wait)

old_restart = '''  if (decision === "restart") {
    clearInterval(polling); polling = undefined;
    changed = false;
    drainRequested = false;   // 新进程的排空标记自然为 false
    log("源码已改动，没有回合在跑，重启后端");
    await stopChild();
    start();
  }'''
new_restart = '''  if (decision === "restart") {
    clearInterval(polling); polling = undefined;
    changed = false;
    sighupArmed = false;      // 本轮 SIGHUP 请求已完成（Task 0009）
    forceRestart = false;
    drainRequested = false;   // 新进程的排空标记自然为 false
    log(forceRestart ? "重启后端（SIGHUP 请求）" : "源码已改动，没有回合在跑，重启后端");
    forceRestart = false;
    await stopChild();
    start();
  }'''
assert old_restart in src, "restart branch not found"
src = src.replace(old_restart, new_restart)

p.write_text(src)
print("patched dev-supervisor.mjs")
