// Task 0088：写白名单的**正向**用例（"主体自己能写"）+ P1-b 的反向保护。
//
// 背景：既有用例几乎全是负向（"不放行别人"），于是"owner 主体的白名单里丢了 agents/<会话属主>"
// 这种**能力缺失**没有任何测试能发现（architect 实测全 EPERM 才暴露）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSandboxProfile, ruleWriteRootsOf } from "../src/sandbox/profile.ts";

const LIFEOS = "/Users/example/.lifeos";
const build = (subject, agentId) => buildSandboxProfile({
  subject, cwd: "/Users/example/Code/lifeos", network: "deny",
  lifeosHome: LIFEOS, osHome: "/Users/example",
  ...(agentId !== undefined ? { agentId } : {}),
});
const allowLine = (path) => `(allow file-write* (subpath "${path}"))`;

test("0088 正向：owner 主体（用户直接对话）可写该会话 Agent 的工作区", () => {
  const profile = build({ kind: "owner" }, "architect");
  assert.ok(profile.includes(allowLine(`${LIFEOS}/agents/architect`)),
    "owner 主体的写白名单必须含 agents/<会话属主>（否则用户对话的 Agent 写不了自己的工作区——0088 的 bug）");
});

test("0088 正向：agent 主体可写自己的工作区（派活轮）", () => {
  const profile = build({ kind: "agent", agentId: "coder" }, "coder");
  assert.ok(profile.includes(allowLine(`${LIFEOS}/agents/coder`)));
});

test("0088 正向：owner 与 agent 主体都可写外部工具状态目录（ext-state）", () => {
  for (const subject of [{ kind: "owner" }, { kind: "agent", agentId: "coder" }]) {
    const profile = build(subject, subject.kind === "agent" ? "coder" : "coder");
    assert.ok(profile.includes(allowLine(`${LIFEOS}/state/ext`)), `${subject.kind} 应可写 state/ext`);
  }
});

test("0088 反向保护（P1-b）：agent 主体 + 别的会话属主 → 不放行受害者目录", () => {
  const profile = build({ kind: "agent", agentId: "architect" }, "coder");
  assert.ok(profile.includes(allowLine(`${LIFEOS}/agents/architect`)), "自己的照旧可写");
  assert.ok(!profile.includes(allowLine(`${LIFEOS}/agents/coder`)),
    "不得因为会话属主是 coder 就把 coder 的目录放行（创建者 ≠ 属主时的提权形状）");
});

test("0088 反向：guest / none 既不写 agents 也不写 state/ext", () => {
  for (const subject of [{ kind: "guest" }, { kind: "none" }]) {
    const roots = ruleWriteRootsOf({
      subject, cwd: "/Users/example/Code/lifeos", network: "deny",
      lifeosHome: LIFEOS, osHome: "/Users/example", agentId: "coder",
    });
    assert.deepEqual(roots, [], `${subject.kind} 的可写根必须为空`);
  }
});

// 一切归家 C1（feat f-qaw5zxw33ft5）：家内临时根 `<home>/tmp` 进 owner/agent 的写允许集
// （测试入口 wrapper 把 TMPDIR 拨到 tmp/tests/<YYYYMMDD>/<runId>；沙箱层不放行就 EPERM）。
test("C1 正向：owner 与 agent 主体都可写家内 tmp（<home>/tmp）", () => {
  for (const subject of [{ kind: "owner" }, { kind: "agent", agentId: "coder" }]) {
    const profile = build(subject, "coder");
    assert.ok(profile.includes(allowLine(`${LIFEOS}/tmp`)), `${subject.kind} 应可写 <home>/tmp`);
  }
});

test("C1 反向：guest / none 不写 <home>/tmp（写根仍为空）", () => {
  for (const subject of [{ kind: "guest" }, { kind: "none" }]) {
    const profile = build(subject, "coder");
    assert.ok(!profile.includes(allowLine(`${LIFEOS}/tmp`)), `${subject.kind} 不得可写 <home>/tmp`);
  }
});

// 0016：参考克隆根进 owner/agent 的写允许集（同 tmp 口径；策略层 WRITABLE_PREFIXES:reference
// 早已放行，沙箱层漏同步 → git clone 到 ~/.lifeos/reference/ 永 EPERM，0015 实测）。
test("0016 正向：owner 与 agent 主体都可写参考克隆根（<home>/reference）", () => {
  for (const subject of [{ kind: "owner" }, { kind: "agent", agentId: "coder" }]) {
    const profile = build(subject, "coder");
    assert.ok(profile.includes(allowLine(`${LIFEOS}/reference`)), `${subject.kind} 应可写 <home>/reference`);
  }
});

test("0016 反向：guest / none 不写 <home>/reference", () => {
  for (const subject of [{ kind: "guest" }, { kind: "none" }]) {
    const profile = build(subject, "coder");
    assert.ok(!profile.includes(allowLine(`${LIFEOS}/reference`)), `${subject.kind} 不得可写 <home>/reference`);
  }
});
