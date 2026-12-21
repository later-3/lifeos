#!/usr/bin/env python3
# 0084：sandbox-profile 追加"外部工具状态目录进写允许集"两条
from pathlib import Path

p = Path("test/sandbox-profile.test.mjs")
s = p.read_text()

addition = '''

// ---------- Task 0084：外部工具状态目录进写允许集 ----------

test("0084：agent 主体的写允许集包含 LIFEOS 家目录下的 state/ext（外部工具的 HOME）", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "allow",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  assert.ok(profile.includes(join(LIFEOS, "state", "ext")), "agent 的写允许集要含 state/ext");
});

test("0084：guest 主体的写允许集不含 state/ext（guest 用不了外部工具状态）", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "guest" }, cwd: CWD, network: "allow",
    lifeosHome: LIFEOS, osHome: OS_HOME,
  });
  assert.ok(!profile.includes(join(LIFEOS, "state", "ext")), "guest 不得写 state/ext");
});
'''

if "Task 0084：外部工具状态目录进写允许集" in s:
    print("already present")
else:
    p.write_text(s.rstrip() + "\n" + addition)
    print("appended")
