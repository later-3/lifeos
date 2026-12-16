// T1（f-97foptuixy5f/0003）：TurnOrigin 第五型 schedule。
//
// 纯函数穷举（backend 2.7 / testing 2.1）：只喂落盘形状，不碰家目录、不调模型。
// 验收对位：① 五型往返 ② 缺字段 undefined（不是 user）③ speakerSection 五支文案 ④ originLabel 可读名
//          ⑤ message-author 非 undefined（在 message-author.test.mjs）
import { test } from "node:test";
import assert from "node:assert/strict";

/** 一条合法 schedule origin 的落盘形状（与设计 v10 §2 / §4 的 deliver 同形）。 */
const stored = () => ({
  kind: "schedule",
  agentId: "coder",
  scheduleId: "lifeos--f-97foptuixy5f--0003--S1",
  itemId: "S1",
  task: { projectId: "lifeos", featureId: "f-97foptuixy5f", taskId: "0003" },
  seq: 3,
});

test("五型 parseOrigin 往返：schedule 全字段保留，其余四型不走新分支（验收 1）", async () => {
  const { parseOrigin } = await import("../src/turn-origin.ts");
  assert.deepEqual(parseOrigin(stored()), stored(), "schedule 原样往返");
  // 空白不改变语义（与 guest/agent 的 trim 同一口径）
  const trimmed = parseOrigin({
    ...stored(),
    agentId: " coder ",
    itemId: " S1 ",
    task: { ...stored().task, taskId: " 0003 " },
  });
  assert.deepEqual(trimmed, stored(), "trim 后与规范形状一致");
  // 四型对照：同一条入口，行为不变
  assert.deepEqual(parseOrigin({ kind: "user" }), { kind: "user" });
  assert.deepEqual(
    parseOrigin({ kind: "guest", userId: "g-1", inviteId: "i-1" }),
    { kind: "guest", userId: "g-1", inviteId: "i-1" },
  );
  assert.equal(parseOrigin({ kind: "agent", agentId: "coder" })?.kind, "agent");
  assert.equal(parseOrigin({ kind: "batch", origins: [{ kind: "user" }] })?.kind, "batch");
});

test("schedule 缺任一字段/坏类型 → undefined，绝不回落成 user（验收 2）", async () => {
  const { parseOrigin } = await import("../src/turn-origin.ts");
  // 缺任一字段（含 task 与 seq）：必须 undefined 且**不是** {kind:"user"}
  for (const field of ["agentId", "scheduleId", "itemId", "task", "seq"]) {
    const raw = stored();
    delete raw[field];
    assert.equal(parseOrigin(raw), undefined, `缺 ${field} 必须是 undefined（不是 {kind:"user"}）`);
  }
  // 坏类型：非字符串 / 空串 / 空白 / task 不是对象 / seq 不是正整数
  const bad = [
    { agentId: 42 },
    { scheduleId: "" },
    { itemId: "   " },
    { task: { projectId: "lifeos", featureId: "f-97foptuixy5f" } },   // 少 taskId
    { task: { projectId: "lifeos", featureId: "f", taskId: 3 } },      // taskId 非字符串
    { task: "lifeos/f/0003" },                                         // task 不是对象
    { seq: "3" },
    { seq: 0 },
    { seq: 1.5 },
  ];
  for (const patch of bad) {
    assert.equal(parseOrigin({ ...stored(), ...patch }), undefined, `坏形状必须 undefined：${JSON.stringify(patch)}`);
  }
  // 只有 kind、其余全缺（手改坏行）：同样 undefined，不猜
  assert.equal(parseOrigin({ kind: "schedule" }), undefined);
});

test("speakerSection 五型各一条；schedule 不说「另一个 Agent」、不渲染回执句（验收 3）", async () => {
  const { parseOrigin, speakerSection } = await import("../src/turn-origin.ts");
  const origin = parseOrigin(stored());
  assert.equal(origin?.kind, "schedule", "前置：合法形状能解析");
  const section = speakerSection(origin);
  assert.match(section, /<lifeos_current_speaker>/, "仍是同一条注入通道");
  assert.match(section, /定时任务 S1/, "事项编号可读");
  assert.match(section, /不是用户本人/, "明确不是用户");
  assert.match(section, /不要向发起方发回执/, "明确不发回执（没有回执地址）");
  assert.match(section, /schedules\.md/, "告诉模型按文档执行");
  assert.ok(!section.includes("另一个 Agent"), "不能被渲染成 Agent 派活（验收 3 的硬判据）");
  assert.ok(!section.includes("本条派活"), "定时任务不是派活，不能出现回执要求段");
  // 四型回归：第五支不能串味
  assert.match(speakerSection({ kind: "user" }), /本轮消息来自用户本人/);
  assert.match(speakerSection({ kind: "guest", userId: "g-1", inviteId: "i-1" }), /外部访客/);
  assert.match(speakerSection({ kind: "agent", agentId: "reviewer", via: "lifeos_send" }), /另一个 Agent/);
  assert.match(speakerSection({ kind: "batch", origins: [{ kind: "user" }] }), /队列合并/);
});

test("originLabel(schedule) 返回可读名，batch 来源清单同口径（验收 4）", async () => {
  const { originLabel, batchOriginLabels, parseOrigin } = await import("../src/turn-origin.ts");
  const origin = parseOrigin(stored());
  assert.equal(originLabel(origin), "定时任务 S1");
  assert.deepEqual(
    batchOriginLabels({ kind: "batch", origins: [origin] }),
    ["定时任务 S1"],
    "队列合并的作者行不能是 undefined",
  );
});
