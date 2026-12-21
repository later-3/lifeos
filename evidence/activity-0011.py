#!/usr/bin/env python3
# 0011 活性：① 写根去掉 Task 工作区 → 用例①红；② 去掉 cwd 来源标记 → 用偋④红
import subprocess, sys
from pathlib import Path

PROFILE = Path("src/sandbox/profile.ts")
HOST = Path("src/agent-host.ts")

def run(pattern):
    r = subprocess.run(
        ["node", "--experimental-strip-types", "--test", "--test-force-exit",
         "--test-name-pattern", pattern, "test/sandbox-task-worktree.test.mjs"],
        capture_output=True, text=True,
    )
    out = r.stdout + r.stderr
    return ("✖ " in out), out

# ① 写根去掉 Task 工作区
orig = PROFILE.read_text()
try:
    broken = orig.replace(
        'if (worktree !== "") roots.push(worktree);',
        'if (false && worktree !== "") roots.push(worktree);   // 活性对照：不含本 Task 工作区',
        1,
    )
    assert broken != orig, "写根那行没找到"
    PROFILE.write_text(broken)
    failed, out = run("0011 ①")
    print("活性①（写根去掉 Task 工作区）→", "红（符合预期）" if failed else "仍绿（不符合预期！）")
finally:
    PROFILE.write_text(orig)
    print("已恢复 src/sandbox/profile.ts")

# ② 去掉来源标记（让 cwdInfoOf 在 fallback 时不再标 process-fallback）
orig2 = HOST.read_text()
try:
    broken2 = orig2.replace(
        'return { cwd: sessionCwd(agentId, sessionId) ?? resolveHome(), source: "process-fallback" };',
        'return { cwd: sessionCwd(agentId, sessionId) ?? resolveHome(), source: \"session-header\" as unknown as CwdSource };   // 活性对照：不标 fallback',
        1,
    )
    assert broken2 != orig2, "cwdInfoOf 的 fallback 那行没找到"
    HOST.write_text(broken2)
    failed2, _ = run("0011 cwdInfoOf")
    print("活性②（去掉来源标记）→", "红（符合预期）" if failed2 else "仍绿（不符合预期！）")
finally:
    HOST.write_text(orig2)
    print("已恢复 src/agent-host.ts")
