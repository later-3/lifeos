#!/usr/bin/env python3
# 0084：e2e 两条 sandbox.json 用例按语义反转重写（缺省=放行 / 显式 deny 仍生效）
from pathlib import Path

p = Path("test/sandbox-e2e.test.mjs")
s = p.read_text()

start = s.index('test("sandbox.json：network=allow')
end = s.index("// ---------- Task 0002：worktree")
old_block = s[start:end]

new_block = r'''test("sandbox.json（Task 0084 语义反转）：**缺省 = 放行** —— 无配置文件时 agent 有外网，guest 仍只 loopback", async (t) => {
  if (skipNote(t)) return;
  await rm(join(home, "config", "sandbox.json"), { force: true });
  // agent 的 profile 里应当出现 (allow network*)；用 wrapBashCommand 产出的命令间接验证：
  // 这里读 profile 文件内容（与执行同一条生成路径），避免依赖外网可达性。
  const command = wrapBashCommand({ command: "true", cwd: REPO, env: { PI_SESSION_ID: "s-default" } }, {
    agentId: "lifeosagent", lifeosHome: home, osHome, subjectOf: () => AGENT,
  });
  const match = /-f '([^']+\.sb)'/.exec(command);
  assert.ok(match !== null, `命令里要带 profile 文件：${command}`);
  const profile = await readFile(match[1], "utf8");
  assert.match(profile, /\(allow network\*\)/, "缺省（无 sandbox.json）= 放行：agent 应当有外网");

  const guestCommand = wrapBashCommand({ command: "true", cwd: REPO, env: {} }, {
    lifeosHome: home, osHome, subjectOf: () => GUEST,
  });
  const guestProfile = await readFile(/-f '([^']+\.sb)'/.exec(guestCommand)[1], "utf8");
  assert.doesNotMatch(guestProfile, /\(allow network\*\)/, "guest 永远只留 loopback（默认放行也不放它）");
});

test("sandbox.json（Task 0084）：显式 {network:deny} 仍能关掉 —— agent 也回到只有 loopback", async (t) => {
  if (skipNote(t)) return;
  await writeFile(join(home, "config", "sandbox.json"), JSON.stringify({ network: "deny" }));
  try {
    const command = wrapBashCommand({ command: "true", cwd: REPO, env: { PI_SESSION_ID: "s-deny" } }, {
      agentId: "lifeosagent", lifeosHome: home, osHome, subjectOf: () => AGENT,
    });
    const profile = await readFile(/-f '([^']+\.sb)'/.exec(command)[1], "utf8");
    assert.doesNotMatch(profile, /\(allow network\*\)/, "显式 deny 必须生效（不用改代码就能关）");
    assert.match(profile, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/, "loopback 仍在");
  } finally {
    await rm(join(home, "config", "sandbox.json"), { force: true });   // 回到缺省（放行）
  }
});

'''

s = s[:start] + new_block + s[end:]
p.write_text(s)
print("e2e block rewritten")
