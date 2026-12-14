/**
 * 房间视图（R1 · F2）纯函数的穷举测试：合并 / mention 芯片 / 排队-在跑-失败的状态转移 / 发送失败文案。
 *
 * 为什么要这组：这三件事都由事件与回包共同驱动，界面上"偶尔重复一条""排队位次不消失"
 * 肉眼很难复现；把规则钉在纯函数上，组件只做渲染。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyRoomTurn, isSoloRoomOf, memberDisplayNameOf, membersSummaryOf, mentionChipsOf, mentionDisplayOf, mergeRoomMessages, presenceOf, sendFailureTextOf,
} from "../src/api/room-view-lib.ts";

const message = (id, seq, extra = {}) => ({
  id, roomId: "r1", seq, authorType: "user", authorId: "u1", text: `#${seq}`,
  state: "logged", createdAt: `2026-12-13T00:00:0${seq}.000Z`, ...extra,
});

test("合并：按 id 去重（事件与 POST 回包同一条）并按 seq 升序", () => {
  const existing = [message("a", 1), message("b", 2)];
  const incoming = [message("c", 3), message("b", 2), message("a", 1)];
  const merged = mergeRoomMessages(existing, incoming);
  assert.deepEqual(merged.map((item) => item.id), ["a", "b", "c"]);
  // 同一 id 以**后到的**为准（服务端事实更新，例如 no_text 状态被补上）
  const updated = mergeRoomMessages(existing, [message("b", 2, { state: "no_text" })]);
  assert.equal(updated.find((item) => item.id === "b")?.state, "no_text");
});

test("合并：乱序到达也按 seq 排（服务端 seq 单调，不用时间戳）", () => {
  const merged = mergeRoomMessages([], [message("c", 3), message("a", 1), message("b", 2)]);
  assert.deepEqual(merged.map((item) => item.seq), [1, 2, 3]);
});

test("mention 芯片：以后端解析结果为准，顺序 agents → users → all → unknown", () => {
  const chips = mentionChipsOf(
    { agents: ["a1"], users: ["u1"], all: true, unknown: ["nobody"] },
    (kind, id) => (kind === "agent" ? `Agent ${id}` : `User ${id}`),
  );
  assert.deepEqual(chips.map((chip) => chip.kind), ["agent", "user", "all", "unknown"]);
  assert.equal(chips[0].name, "Agent a1");
  assert.equal(chips[1].name, "User u1");
  assert.equal(chips[2].name, "全体成员");
  assert.equal(chips[3].name, "nobody");
  assert.deepEqual(mentionChipsOf(undefined, () => ""), []);
});

test("mention 展示（R2.1-132 + 0027 收窄）：用户消息只提示「像打错」的词；Agent 消息全滤，真实芯片不误伤", () => {
  const chips = mentionChipsOf(
    { agents: ["a1"], users: [], all: false, unknown: ["了我"] },
    (kind, id) => (kind === "agent" ? `Agent ${id}` : id),
  );
  const names = ["coder", "小明"];
  // 用户消息 + 非前缀词（@了你）：静默——unknown 与红芯片一起消失（0027 收窄的主场景）
  const typoSilent = mentionDisplayOf({ authorType: "user" }, chips, ["了我"], names);
  assert.deepEqual(typoSilent.chips.map((chip) => chip.kind), ["agent"]);
  assert.deepEqual(typoSilent.unknown, []);
  // 用户消息 + 前缀词（cod → coder）：保留红芯片 + 红字（真打错的特征）
  const chipsCod = mentionChipsOf({ agents: [], users: [], all: false, unknown: ["cod"] }, () => "");
  const typoKept = mentionDisplayOf({ authorType: "user" }, chipsCod, ["cod"], names);
  assert.deepEqual(typoKept.chips.map((chip) => chip.kind), ["unknown"]);
  assert.deepEqual(typoKept.unknown, ["cod"]);
  // 大小写故意不敏感（@COD → coder）：提示层比解析层宽，是有意的，见 mentionDisplayOf 注释
  const chipsUpper = mentionChipsOf({ agents: [], users: [], all: false, unknown: ["COD"] }, () => "");
  const upperKept = mentionDisplayOf({ authorType: "user" }, chipsUpper, ["COD"], names);
  assert.deepEqual(upperKept.unknown, ["COD"]);
  // 成员名集合为空（访客降级态）：全静默且不崩——宁可不提示，也不报「没有叫…的成员」噪音
  const empty = mentionDisplayOf({ authorType: "user" }, chipsCod, ["cod"], []);
  assert.deepEqual(empty, { chips: [], unknown: [] });
  // Agent 消息：unknown 芯片滤掉、unknown 归零（红字块失去输入）；已解析的真实芯片保留
  const agentShown = mentionDisplayOf({ authorType: "agent" }, chips, ["了我"], names);
  assert.deepEqual(agentShown.chips.map((chip) => chip.kind), ["agent"]);
  assert.deepEqual(agentShown.unknown, []);
  // mentions 缺失（旧消息）时两分支都安全
  assert.deepEqual(mentionDisplayOf({ authorType: "agent" }, [], [], names), { chips: [], unknown: [] });
  // 同批混合：前缀词与非前缀词共存，只留前缀词
  const mixed = mentionDisplayOf(
    { authorType: "user" },
    mentionChipsOf({ agents: [], users: [], all: false, unknown: ["cod", "了你"] }, () => ""),
    ["cod", "了你"],
    names,
  );
  assert.deepEqual(mixed.unknown, ["cod"]);
});

test("状态：state 读 → presence（running 第一个、pending 保序）", () => {
  const presence = presenceOf({
    members: [], cursors: [],
    running: [{ agentId: "a1", triggerSeq: 3 }],
    pending: [{ agentId: "a2", triggerSeq: 4 }, { agentId: "a3", triggerSeq: 5 }],
  });
  assert.deepEqual(presence.running, { agentId: "a1", triggerSeq: 3 });
  assert.deepEqual(presence.pending.map((item) => item.agentId), ["a2", "a3"]);
  assert.deepEqual(presence.errors, {});
  // B1 时代的响应没有这两个字段：按空数组兼容，不把"没给"读成"没有"
  const legacy = presenceOf({ members: [], cursors: [] });
  assert.equal(legacy.running, undefined);
  assert.deepEqual(legacy.pending, []);
});

test("状态：queued → running → done，另一 agent 的排队不被挤掉", () => {
  let presence = presenceOf({
    members: [], cursors: [],
    pending: [{ agentId: "a1", triggerSeq: 3 }, { agentId: "a2", triggerSeq: 4 }],
  });
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 3, state: "running" });
  assert.deepEqual(presence.running, { agentId: "a1", triggerSeq: 3 });
  assert.deepEqual(presence.pending.map((item) => item.agentId), ["a2"]);
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 3, state: "done" });
  assert.equal(presence.running, undefined);
  assert.deepEqual(presence.errors, {});
});

test("状态：error 记行内错误；下一条 running 清掉它（B2）；旧 triggerSeq 的终态不误清新的 running", () => {
  let presence = presenceOf({ members: [], cursors: [], running: [{ agentId: "a1", triggerSeq: 9 }] });
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 9, state: "error" });
  assert.deepEqual(presence.errors, { a1: 9 });
  assert.equal(presence.running, undefined);

  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 11, state: "running" });
  assert.deepEqual(presence.errors, {});
  // 迟到的 seq=9 的 done 不该清掉 seq=11 的 running
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 9, state: "done" });
  assert.deepEqual(presence.running, { agentId: "a1", triggerSeq: 11 });

  presence = applyRoomTurn(presence, { agentId: "a2", triggerSeq: 12, state: "error" });
  assert.deepEqual(presence.errors, { a2: 12 });
});

test("状态（R2.1-132 · B1）：error 后该 agent 的 done 清掉错误（横幅不再永久挂着）；skipped 同；别的 agent 的终态不误清", () => {
  // B1 主场景：一轮失败（横幅挂着）→ 事件丢失后只收到 done → 错误被清，横幅消失
  let presence = presenceOf({ members: [], cursors: [] });
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 9, state: "error" });
  assert.deepEqual(presence.errors, { a1: 9 });
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 9, state: "done" });
  assert.deepEqual(presence.errors, {});
  // skipped（成员被移出结算）同样落终态：错误一并清
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 10, state: "error" });
  assert.deepEqual(presence.errors, { a1: 10 });
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 10, state: "skipped" });
  assert.deepEqual(presence.errors, {});
  // 边界：a2 的 done 只清 a2 自己的 key，不碰 a1 的错误
  presence = applyRoomTurn(presence, { agentId: "a1", triggerSeq: 11, state: "error" });
  presence = applyRoomTurn(presence, { agentId: "a2", triggerSeq: 12, state: "done" });
  assert.deepEqual(presence.errors, { a1: 11 });
});

test("发送失败文案：超时/网络/5xx/4xx 各说各的，不把 5xx 说成不存在", () => {
  assert.match(sendFailureTextOf({ kind: "timeout" }), /超时/);
  assert.match(sendFailureTextOf({ kind: "network" }), /连不上/);
  assert.match(sendFailureTextOf({ kind: "http", status: 500 }), /后端报错/);
  assert.match(sendFailureTextOf({ kind: "http", status: 403, message: "只有主人能发言" }), /被拒绝.*只有主人能发言/);
});

// —— R1·B5：成员显示名只认后端 displayName（与 @解析同一函数），没有才回落 ——
test("成员显示名：displayName 优先（人/Agent 同一处），空或缺失才用宿主回落", () => {
  assert.equal(memberDisplayNameOf({ displayName: "Xu Later" }, "owner"), "Xu Later");
  assert.equal(memberDisplayNameOf({ displayName: "Life Agent" }, "Life Agent"), "Life Agent");
  assert.equal(memberDisplayNameOf({}, "Life Agent"), "Life Agent");
  assert.equal(memberDisplayNameOf({ displayName: "" }, "u-42"), "u-42");
});

// —— R2·0017：成员面板的纯逻辑（汇总文案 / 单人房判定）——
test("成员面板汇总：「N 位成员 · M 个 Agent」按 principalType 数 Agent", () => {
  assert.equal(membersSummaryOf([
    { principalType: "user", principalId: "u1", role: "owner", joinedAt: "2026-12-14T00:00:00Z" },
    { principalType: "agent", principalId: "a1", role: "member", joinedAt: "2026-12-14T00:00:00Z" },
    { principalType: "agent", principalId: "a2", role: "member", joinedAt: "2026-12-14T00:00:00Z" },
  ]), "3 位成员 · 2 个 Agent");
  assert.equal(membersSummaryOf([]), "0 位成员 · 0 个 Agent");
});

test("成员面板单人房：0 或 1 个成员都算「只有你」；两个成员起显示列表", () => {
  const owner = { principalType: "user", principalId: "u1", role: "owner", joinedAt: "2026-12-14T00:00:00Z" };
  assert.equal(isSoloRoomOf([owner]), true);
  assert.equal(isSoloRoomOf([]), true);
  assert.equal(isSoloRoomOf([owner, { principalType: "agent", principalId: "a1", role: "member", joinedAt: "2026-12-14T00:00:00Z" }]), false);
});
