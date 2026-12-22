// Task 0005：重启链路「可自证」的回归锁。
//
// 背景（两个真实缺口）：
// ① agent 主体读不到 state/**（PATH_RULES `state`：程序专属），而重启的 verify 结论/耗时/
//    interruptedTurns 全在那里 —— 于是“重启到底成没成”只能猜或问用户。D9 把这行只读回显出来。
// ② 旧唤醒文案要求 agent“读重启记录文件的最后一行”——它结构上做不到；文案必须与路径策略一致。
import { test } from "node:test";
import assert from "node:assert/strict";
import { restartRecordSummary } from "../src/instance-doctor.ts";
import { pendingWakeText } from "../src/instance-pending.ts";

const latest = (extra = {}) => JSON.stringify({
  mode: "bare-restart", state: "ok", startedAt: 1, finishedAt: 2,
  oldPid: 4602, newPid: 87193, interruptedTurns: 2, durationMs: 64850, ...extra,
});

test("0005 ① D9：有记录且 ok → ok，证据里必须带 pid/耗时/interruptedTurns/jsonl 末行", () => {
  const line = '{"step":"verify","state":"ok","detail":"新实例 87193 在 43120 上运行，D1 ok"}';
  const summary = restartRecordSummary(latest(), line);
  assert.equal(summary.state, "ok");
  assert.match(summary.evidence, /pid 4602→87193/);
  assert.match(summary.evidence, /耗时 65s/);
  assert.match(summary.evidence, /interruptedTurns=2/);
  assert.match(summary.evidence, /verify/);
});

test("0005 ② D9：state 不是 ok → **fail**（失败的重启必须可见，不能只是 warn）", () => {
  const summary = restartRecordSummary(latest({ state: "failed" }), undefined);
  assert.equal(summary.state, "fail");
  assert.match(summary.evidence, /state=failed/);
  assert.match(summary.evidence, /jsonl 无末行/);
});

test("0005 ③ D9：没有记录 / 记录损坏 → warn（不指控）", () => {
  assert.equal(restartRecordSummary(undefined, undefined).state, "warn");
  const broken = restartRecordSummary("{ not json", undefined);
  assert.equal(broken.state, "warn");
  assert.match(broken.evidence, /损坏/);
});

test("0005 ④ 唤醒文案：不得要求 agent 读 state/**，且必须指向 D9", () => {
  const text = pendingWakeText({
    task: "0004", initiator: { kind: "agent", id: "lifeosagent" }, oldPid: 4602, at: 1,
    projectId: "lifeos", featureId: "f-7oehg56ofam8", taskId: "0004", initiatorSessionId: "s-1",
  });
  assert.doesNotMatch(text, /读重启记录文件的最后一行/, "旧文案要求做一件结构上做不到的事");
  assert.match(text, /D9/, "重启终态必须指向 doctor 的 D9 回显");
  assert.match(text, /禁读/, "必须明说 state/** 对 agent 是禁读，避免再次踩空");
});
