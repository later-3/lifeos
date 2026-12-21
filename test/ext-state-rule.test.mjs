// Task 0084：`ext-state` 规则（外部工具状态目录）的行为——agent/owner 可写、guest 一律 none。
//
// 为什么必须显式测"agent 能写"：这是**第一条对 agent 开放写的家目录路径**（此前 agent 对 LIFEOS 只有
// `agents/<自己>`）。只测"不 deny"不够——`pathPolicy` 放行 ≠ 沙箱写允许集里有它（profile 的写是 allow-only，
// 所以 writeAllowPaths 也补了 `state/ext`，那一条由 sandbox-profile.test 的 profile 断言兜住）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathPolicy } from "../src/authorize/path.ts";

const AGENT = { kind: "agent", agentId: "coder" };
const OWNER = { kind: "owner" };
const GUEST = { kind: "guest", userId: "gu-1", inviteId: "inv-1" };

const probe = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ext-state-"));
  return { home, target: join(home, "state", "ext", "agent-reach", ".agent-reach", "config.json") };
};

test("0084 ext-state：agent 可读写（外部工具把它当 HOME）", async () => {
  const { home, target } = await probe();
  for (const action of ["read", "write"]) {
    const decision = pathPolicy(AGENT, action, { path: target }, { home });
    assert.equal(decision.allowed, true, `agent ${action} ${target} 应当放行：${decision.reason}`);
  }
});

test("0084 ext-state：owner 可读写", async () => {
  const { home, target } = await probe();
  assert.equal(pathPolicy(OWNER, "write", { path: target }, { home }).allowed, true);
});

test("0084 ext-state：guest 一律 none（理由点名规则 id）", async () => {
  const { home, target } = await probe();
  for (const action of ["read", "write"]) {
    const decision = pathPolicy(GUEST, action, { path: target }, { home });
    assert.equal(decision.allowed, false, `guest ${action} 必须被拒`);
    assert.match(decision.reason, /ext-state/, "拒绝理由要点名规则");
  }
});

test("0084 不放水：state/ 其余部分对 agent 仍是 none（具体度更高不代表放宽邻居）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ext-state-neighbor-"));
  const neighbor = join(home, "state", "dev-ports.json");
  assert.equal(pathPolicy(AGENT, "read", { path: neighbor }, { home }).allowed, false);
  assert.equal(pathPolicy(AGENT, "write", { path: neighbor }, { home }).allowed, false);
});
