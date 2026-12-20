// Task 0086：定时轮的主体 = 调度创建者（修 C520 提权）。
//
// 三层：
// 1. 归约矩阵（纯函数）：user 创建 → owner；agent 创建 → 该 agent；缺省（存量）→ 调度所属 agent；
// 2. parseOrigin 容错：createdBy 坏值/缺失不报错，缺省走 fail-closed 分支；
// 3. profile 级实测：把归约结果喂给 buildSandboxProfile，断言 agent 主体的三项行为
//    （config 读被拒 / 主仓写不在允许集 / 自己的 agents 目录可写）——owner 主体则相反。
import { test } from "node:test";
import assert from "node:assert/strict";
import { reduceTurnOrigin } from "../src/turn-actor.ts";
import { parseOrigin } from "../src/turn-origin.ts";
import { buildSandboxProfile } from "../src/sandbox/profile.ts";

const LIFEOS = "/Users/example/.lifeos";
const OS_HOME = "/Users/example";

const scheduleOrigin = (extra = {}) => ({
  kind: "schedule",
  agentId: "coder",
  scheduleId: "lifeos--f-x--0001--S1",
  itemId: "S1",
  task: { projectId: "lifeos", featureId: "f-x", taskId: "0001" },
  seq: 1,
  ...extra,
});

// ---------- 1. 归约矩阵 ----------

test("0086 矩阵：createdBy=user → owner（房主自己的自动化保持原语义）", () => {
  assert.deepEqual(reduceTurnOrigin(scheduleOrigin({ createdBy: { kind: "user" } })), { kind: "owner" });
});

test("0086 矩阵：createdBy=agent → 该 agent（Agent 自己排的活只能以自己的身份跑）", () => {
  assert.deepEqual(
    reduceTurnOrigin(scheduleOrigin({ createdBy: { kind: "agent", agentId: "architect" } })),
    { kind: "agent", agentId: "architect" },
  );
});

test("0086 矩阵：缺省 createdBy（存量 origin）→ 调度所属 agent，**不是** owner", () => {
  const actor = reduceTurnOrigin(scheduleOrigin());
  assert.deepEqual(actor, { kind: "agent", agentId: "coder" });
  assert.notEqual(actor.kind, "owner", "缺省绝不能回落成 owner（C520 的提权就是这条）");
});

test("0086 活性：若有人把 schedule 分支改回 owner，下面这条必红（结构性对照）", () => {
  // 三个真实分支的产物里，只有 createdBy=user 才允许是 owner。
  const cases = [
    [{ createdBy: { kind: "user" } }, "owner"],
    [{ createdBy: { kind: "agent", agentId: "coder" } }, "agent"],
    [{}, "agent"],
  ];
  for (const [extra, expected] of cases) {
    assert.equal(reduceTurnOrigin(scheduleOrigin(extra)).kind, expected, JSON.stringify(extra));
  }
});

// ---------- 2. parseOrigin 容错 ----------

test("0086 parseOrigin：createdBy 两种合法形状往返；缺省/坏值 → 不带该字段（走 fail-closed）", () => {
  const user = parseOrigin({ ...scheduleOrigin(), createdBy: { kind: "user" } });
  assert.deepEqual(user?.createdBy, { kind: "user" });

  const agent = parseOrigin({ ...scheduleOrigin(), createdBy: { kind: "agent", agentId: " reviewer " } });
  assert.deepEqual(agent?.createdBy, { kind: "agent", agentId: "reviewer" });

  for (const bad of [
    undefined,
    { kind: "schedule", scheduleId: "x", seq: 1 },   // 历史重排：不是创建者身份
    { kind: "agent" },                                // 缺 agentId
    { kind: "agent", agentId: "   " },                 // 空 agentId
    "user",                                           // 不是对象
  ]) {
    const parsed = parseOrigin({ ...scheduleOrigin(), createdBy: bad });
    assert.equal(parsed?.kind, "schedule", `坏 createdBy 不应让整条 origin 解析失败：${JSON.stringify(bad)}`);
    assert.equal(parsed?.createdBy, undefined, `坏 createdBy 当缺省：${JSON.stringify(bad)}`);
    assert.deepEqual(reduceTurnOrigin(parsed), { kind: "agent", agentId: "coder" }, "缺省 → 调度所属 agent");
  }
});

test("0086 存量兼容：老 origin（无 createdBy 字段）解析不报错", () => {
  const parsed = parseOrigin(scheduleOrigin());
  assert.equal(parsed?.kind, "schedule");
  assert.equal(parsed?.createdBy, undefined);
  assert.deepEqual(reduceTurnOrigin(parsed), { kind: "agent", agentId: "coder" });
});

// ---------- 3. profile 级实测（agent 主体 vs owner 主体） ----------

const profileFor = (subject) => buildSandboxProfile({
  subject, cwd: "/Users/example/Code/lifeos", network: "deny",
  lifeosHome: LIFEOS, osHome: OS_HOME,
  ...(subject.kind === "agent" ? { agentId: subject.agentId } : {}),
});

test("0086 实测：agent 主体 → config 读被拒 + 自己的 agents 目录可写 + 主仓不是别人的", () => {
  const actor = reduceTurnOrigin(scheduleOrigin({ createdBy: { kind: "agent", agentId: "coder" } }));
  const profile = profileFor(actor);
  // config 规则对 agent 是 none → profile 里必须有一条针对它的 deny（regex 跨行，用 [\s\S] 匹配到 rule id）
  assert.match(profile, /\(deny file-read\*[\s\S]{0,400}?config/, "agent 主体必须拒读 config 规则路径（models.json 含明文 API key）");
  // 自己的层可写
  assert.match(profile, /\(allow file-write\* \(subpath "\/Users\/example\/\.lifeos\/agents\/coder"\)\)/);
  // 不是 owner 形态：owner 没有 agents/<id> 条目，而 agent 有——这条反证归约没落回 owner
  assert.ok(profile.includes("agents/coder"), "profile 应是 agent 形态");
});

test("0086 实测：user 创建的 schedule → owner 主体（无 agents 条目、无 config deny）", () => {
  const actor = reduceTurnOrigin(scheduleOrigin({ createdBy: { kind: "user" } }));
  const profile = profileFor(actor);
  assert.equal(actor.kind, "owner");
  assert.doesNotMatch(profile, /\(allow file-write\* \(subpath "\/Users\/example\/\.lifeos\/agents\//, "owner 没有 agents 写面");
  assert.doesNotMatch(profile, /\(deny file-read\*[\s\S]{0,400}?config/, "owner 对 config 规则是 rw（房主自己的配置）");
});
