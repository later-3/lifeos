// 访客首屏装配（Task 0079）——「装配落定门 + 失败显式」的数据层契约。
//
// 锁三件事：
//   ① loadGuestWorkspace 可注入 transport：调用次数 / 映射 / 失败 reject / 空不 reject（UT 不起浏览器）；
//   ② guestAgentSurfaceOf：失败态与空态**可区分**（failed ≠ empty）——「改回静默」必红的一条；
//   ③ owner（boot: undefined）与直接 listSurfaceOf 同值——owner 零感知的回归锚。
// 活性（改坏必红）：
//   - 把 guestAgentSurfaceOf 里的 `boot === "failed"` 改成恒 false（静默）→ 本文件 ② 红；
//   - 把 paint 门摘掉（App.tsx）→ e2e A1 红（见 0079 04-plan P4，UT 层钉不住组件接线，e2e 钉）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { guestAgentSurfaceOf, listSurfaceOf } from "../frontend/src/api/boot-state.ts";
import { loadGuestWorkspace } from "../frontend/src/api/guest-workspace.ts";

const GUEST_PRINCIPAL = { kind: "guest", inviteCode: "TESTCODE", user: { id: "gu-1", username: "小明", email: "x@example.com", status: "active", createdAt: "2026-12-19T00:00:00.000Z" } };

/** fake transport：记录调用路径，按脚本返回。 */
function fakeTransport(script) {
  const calls = [];
  return {
    calls,
    kind: "guest",
    url: (path) => `/api/guest${path}`,
    fetchJson: async (path) => {
      calls.push(path);
      const step = script[path];
      if (step === undefined) throw new Error(`fakeTransport: 未编排的请求 ${path}`);
      if (step.reject) throw step.reject;
      return step.body;
    },
  };
}

// ---------- ① loadGuestWorkspace（注入 transport） ----------

test("loadGuestWorkspace：scopes+sessions 各调一次，scopes 映射出助手行（含 human）", async () => {
  const transport = fakeTransport({
    "/scopes": { body: { items: [
      { agentId: "lifeosagent", agentName: "Life Agent", projectId: "workspace", projectName: "workspace" },
      { agentId: "me", agentName: "我", projectId: "workspace", projectName: "workspace" },
    ] } },
    "/sessions": { body: { items: [] } },
  });
  const workspace = await loadGuestWorkspace(GUEST_PRINCIPAL, transport);
  assert.deepEqual(transport.calls, ["/scopes", "/sessions"], "恰好两条装配请求，不多不少");
  assert.deepEqual(workspace.agents.map((a) => a.id), ["lifeosagent", "me"], "human 行在助手列里（0074）");
  assert.equal(workspace.agents[1].name, "我", "名字用 scope 的 agentName，不猜");
});

test("loadGuestWorkspace：会话按 (agentId, projectId) 归组；空数据 = agents 空数组且不 reject（合法空态）", async () => {
  const empty = fakeTransport({ "/scopes": { body: { items: [] } }, "/sessions": { body: { items: [] } } });
  const emptyWorkspace = await loadGuestWorkspace(GUEST_PRINCIPAL, empty);
  assert.deepEqual(emptyWorkspace.agents, [], "真的没有助手 = 空数组，不抛错（与失败可区分的前提）");
  assert.deepEqual(emptyWorkspace.groupsByAgent, {});

  const transport = fakeTransport({
    "/scopes": { body: { items: [{ agentId: "me", agentName: "我", projectId: "p1", projectName: "P1" }] } },
    "/sessions": { body: { items: [{ sessionId: "s-1", agentId: "me", title: "你好", time: { createdAt: "2026-12-19T00:00:00.000Z" }, project: { id: "p1" } }] } },
  });
  const workspace = await loadGuestWorkspace(GUEST_PRINCIPAL, transport);
  assert.equal(workspace.groupsByAgent["me"]?.length, 1, "按 (agentId, projectId) 聚组");
  assert.equal(workspace.groupsByAgent["me"]?.[0]?.sessions?.[0]?.sessionId, "s-1");
});

test("loadGuestWorkspace：取数失败 → reject（boot 侧据此置 failed 显式态，不再静默）", async () => {
  const transport = fakeTransport({
    "/scopes": { reject: Object.assign(new Error("401 invalid_credentials"), { guestCode: "invalid_credentials" }) },
    "/sessions": { body: { items: [] } },
  });
  await assert.rejects(loadGuestWorkspace(GUEST_PRINCIPAL, transport), /401/);
});

// ---------- ②③ guestAgentSurfaceOf：失败 ≠ 空 ----------

test("guestAgentSurfaceOf：failed 与 empty 可区分（「改回静默」改这条必红）", () => {
  assert.equal(guestAgentSurfaceOf({ boot: "failed", ready: true, count: 0 }), "failed", "没内容 + 失败 = 不写「空」这个结论（Task 0054 第三态）");
  assert.equal(guestAgentSurfaceOf({ boot: "ok", ready: true, count: 0 }), "empty", "落定 + 真的没有 = 才允许「0」");
  assert.equal(guestAgentSurfaceOf({ boot: "ok", ready: true, count: 2 }), "ready", "内容优先");
  assert.equal(guestAgentSurfaceOf({ boot: "loading", ready: false, count: 0 }), "loading", "装配在飞 = 骨架语义（paint 门期间实际不渲染）");
});

test("guestAgentSurfaceOf：首帧不可能 ready 且空（放行条件③）——boot=loading 期间 ready 抢答无效", () => {
  /*
   * 0079 放行条件③：ready 标志在装配未落定前不得产生「empty」。
   * ready:true + count:0 正是 ：4367 抢答 ready 的形状——boot 是唯一事实源，
   * ready 在 loading 期间被谁提前置真都不能改写表面（骨架而非「0」）。
   * 活性对偶：把本函数的 boot 优先删掉（ready 接管）→ 本条红（即「:4367 抢答重新生效」的唯一形态）。
   */
  assert.equal(guestAgentSurfaceOf({ boot: "loading", ready: true, count: 0 }), "loading",
    "首帧不可能 ready 且空：抢答的 ready 不得判 empty");
  assert.equal(guestAgentSurfaceOf({ boot: "loading", ready: true, count: 2 }), "loading",
    "loading 期间不画内容（落定后由 ok 分支接管，内容优先不变）");
});

test("guestAgentSurfaceOf：owner（boot: undefined）与直接 listSurfaceOf 同值——owner 零感知", () => {
  for (const ready of [false, true]) {
    for (const count of [0, 3]) {
      const input = { ready, count, mode: /** @type {const} */ ("cold") };
      assert.equal(
        guestAgentSurfaceOf({ boot: undefined, ...input }),
        listSurfaceOf(input),
        `ready=${ready} count=${count}`,
      );
    }
  }
});
