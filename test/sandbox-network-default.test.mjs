// Task 0084：沙箱网络默认放开（用户 2026-12-20 拍板）。
//
// 语义：`config/sandbox.json` **缺省 = allow**；只有显式 `{"network":"deny"}` 才关；
// 文件不存在 / 坏 JSON / 值不认识 / 空对象 → 一律 allow（与旧语义相反，旧的是 deny + fail-closed）。
// 为什么反转：外部工具（agent-reach / gh / pnpm / git push / yt-dlp）全要出网，
// 默认拒等于每个 Agent 的每个外部工具都要先去改配置；guest/none 仍只有 loopback（profile.ts 不变）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSandboxConfig } from "../src/sandbox/wrap.ts";
import { buildSandboxProfile } from "../src/sandbox/profile.ts";

const withHome = async (sandboxJson) => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-net-default-"));
  await mkdir(join(home, "config"), { recursive: true });
  if (sandboxJson !== undefined) await writeFile(join(home, "config", "sandbox.json"), sandboxJson);
  return home;
};

test("0084 默认放行：文件不存在 → allow", async () => {
  const home = await withHome(undefined);
  try {
    assert.deepEqual(readSandboxConfig(home), { network: "allow" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0084 显式关闭仍生效：{network:deny} → deny（不用改代码就能关）", async () => {
  const home = await withHome(JSON.stringify({ network: "deny" }));
  try {
    assert.deepEqual(readSandboxConfig(home), { network: "deny" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0084 显式放行：{network:allow} → allow（与默认同值，保兼容）", async () => {
  const home = await withHome(JSON.stringify({ network: "allow" }));
  try {
    assert.deepEqual(readSandboxConfig(home), { network: "allow" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0084 容错：坏 JSON / 值不认识 / 空对象 → allow（不因配置写坏而挡住所有外部工具）", async () => {
  for (const text of ["{ not json", JSON.stringify({ network: "maybe" }), JSON.stringify({}), JSON.stringify({ network: 123 })]) {
    const home = await withHome(text);
    try {
      assert.deepEqual(readSandboxConfig(home), { network: "allow" }, `输入：${text}`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});

test("0084 不放水：guest/none 即使 network=allow 也只留 loopback（profile.ts 的 !guestLike 不动）", () => {
  const build = (subject, network) => buildSandboxProfile({
    subject, cwd: "/repo", network, lifeosHome: "/lifeos", osHome: "/home",
    ...(subject.kind === "agent" ? { agentId: subject.agentId } : {}),
  });
  for (const subject of [{ kind: "guest" }, { kind: "none" }]) {
    assert.doesNotMatch(build(subject, "allow"), /\(allow network\*\)/, `${subject.kind} 不得有外网通配`);
  }
  assert.match(build({ kind: "agent", agentId: "coder" }, "allow"), /\(allow network\*\)/);
});
