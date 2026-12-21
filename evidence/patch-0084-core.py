#!/usr/bin/env python3
# 0084：PATH_RULES 加 ext-state + writeAllowPaths 加 state/ext + main.ts 启动日志
from pathlib import Path

# 1) PATH_RULES 加 ext-state（放 state 规则之后）
p = Path("src/authorize/path.ts")
s = p.read_text()
anchor = '''  {
    id: "state", pattern: "state/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "运行状态目录（数据库、索引、审计）：程序专属",
  },'''
addition = anchor + '''
  {
    id: "ext-state", pattern: "state/ext/**",
    allow: { owner: "rw", agent: "rw", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "外部工具状态目录（agent-reach/gh/yt-dlp 的 HOME 重定向落点，Task 0084）：各工具互不干扰、统一在 Life OS 下；位置 state/ext/ 与 0085 包装层共用（具体度高于 state/**，匹配按具体度优先，表内顺序无关）",
  },'''
assert anchor in s, "state rule anchor missing"
s = s.replace(anchor, addition)
p.write_text(s)

# 2) profile.ts writeAllowPaths：agent 加 state/ext
q = Path("src/sandbox/profile.ts")
t = q.read_text()
old = '''  if (input.subject.kind === "agent" && input.agentId !== undefined && input.agentId !== "") {
    paths.push(canonical(resolve(input.lifeosHome, "agents", input.agentId)));
  }'''
new = '''  if (input.subject.kind === "agent" && input.agentId !== undefined && input.agentId !== "") {
    paths.push(canonical(resolve(input.lifeosHome, "agents", input.agentId)));
    // Task 0084：外部工具状态目录（ext-state 规则的写侧落点）——"不 deny"不够，写允许集要显式包含。
    paths.push(canonical(resolve(input.lifeosHome, "state", "ext")));
  }'''
assert old in t, "writeAllowPaths agent block missing"
t = t.replace(old, new)
q.write_text(t)

# 3) main.ts 启动日志
m = Path("src/main.ts")
u = m.read_text()
old2 = 'import { startScheduleRunner } from "./schedule-runner.ts";'
new2 = 'import { startScheduleRunner } from "./schedule-runner.ts";\nimport { readSandboxConfig } from "./sandbox/wrap.ts";'
assert old2 in u
u = u.replace(old2, new2)
old3 = '''if (process.env.LIFEOS_WARMUP === "1") {
  console.log("[warm-up] LIFEOS_WARMUP=1：跳过定时执行器（验活实例不跑定时任务）");
} else {
  startScheduleRunner();
}'''
new3 = old3 + '''
// 沙箱网络状态可查（Task 0084）：默认放开（agent/owner；guest 永远只有 loopback），显式 deny 才关。
{
  const sandboxNetwork = readSandboxConfig().network;
  void log.info("sandbox", "startup", sandboxNetwork === "allow" ? "沙箱网络=放开（默认）" : "沙箱网络=关闭（config/sandbox.json 显式 deny）");
}'''
assert old3 in u
u = u.replace(old3, new3)
m.write_text(u)
print("all three patched")
