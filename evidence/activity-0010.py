#!/usr/bin/env python3
# 0010 活性对照：临时把 human 分支关掉 → 该用例必须红；跑完自动恢复
import subprocess, sys
from pathlib import Path

p = Path("src/projects.ts")
original = p.read_text()
patched = original.replace(
    'if (agentKindOf(agent) === "human") return await listHumanOwnedProjects(agent);',
    'if (false) return await listHumanOwnedProjects(agent);   // 活性对照：改回扫物化目录',
    1,
)
assert patched != original, "分支文本没找到"

try:
    p.write_text(patched)
    run = subprocess.run(
        ["node", "--experimental-strip-types", "--test", "--test-force-exit",
         "--test-name-pattern", "人的项目", "test/project-owner.test.mjs"],
        capture_output=True, text=True,
    )
    out = run.stdout + run.stderr
    failed = "✖ 0010 人的项目" in out
    print("活性对照（human 分支关掉）→", "红（符合预期）" if failed else "仍然绿（不符合预期！）")
    for line in out.splitlines():
        if line.startswith("ℹ pass") or line.startswith("ℹ fail") or "AssertionError" in line:
            print(" ", line.strip()[:120])
finally:
    p.write_text(original)
    print("已恢复 src/projects.ts")
