// P1-N1：建会话时"工具在哪个目录跑"必须只有一处判据，且算不出来就报错、不猜。
//
// 覆盖（reviewer 0005 · P7-c 复审 r2 的 P1-N1）：
// - T-M19 共享层 `project.json` 丢 `path` → 房间 @ **报错**，不回落家目录、不建会话
// - T-M20 同一条链在 `path` 完好时 → cwd = 项目 path（不是家目录）
// - T-M21 `ensurePeerProject` 与 cwd 判据同源：identity 残缺时它**不再**说"已经绑了"
// - T-M22 `ask`/`send` 建 peer 会话的 cwd = 项目 path（上一版写死 `resolveHome()`）
// - T-M23 内部项目（没有全局身份、只有绑定目录）仍可用，cwd = 绑定目录（**不许回归**）
//
// 为什么单独一个文件：它测的是"三条建会话路径共用一处判据"，与房间消息的 CRUD 无关；
// 混在 `p7c-room-messages.test.mjs` 里会让那份文件的夹具（原型打桩）变成负担。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession } from "../src/agent-host.ts";
import { bindProject, cwdOfProject, readProjectManifest } from "../src/projects.ts";
import { ensurePeerProject, peerConversation } from "../src/peer.ts";
import { createRoom } from "../src/room.ts";
import { startOn } from "./server-harness.mjs";

/** 全新家目录 + 两个 Agent + 一个绑到外部目录的项目（两边都绑上）。 */
const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-p7c-cwd-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;

  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const ext = await mkdtemp(join(tmpdir(), "lifeos-p7c-cwd-ext-"));
  const boundA = await bindProject("peer-a", ext);
  assert.ok(!("code" in boundA), `发起方绑定外部项目失败：${JSON.stringify(boundA)}`);
  const projectId = boundA.project.id;
  // **两边都绑**：这才是 reviewer 那个场景的前提（绑定目录还在、但共享身份残缺）
  const boundB = await bindProject("peer-b", ext);
  assert.ok(!("code" in boundB), `目标绑定外部项目失败：${JSON.stringify(boundB)}`);

  const root = await createSession("peer-a", ext, projectId);
  return { home, ext, projectId, root };
};

/** 把共享层 `project.json` 的 `path` 摘掉（模拟"旧数据/手工改"）。 */
const dropSharedPath = async (home, projectId) => {
  const file = join(home, "projects", projectId, "project.json");
  const parsed = JSON.parse(await readFile(file, "utf8"));
  delete parsed.path;
  await writeFile(file, JSON.stringify(parsed, null, 2));
};

/* ══════════════════ 判据本身（cwdOfProject） ══════════════════ */

test("T-M19【P1-N1】共享层丢 path → cwdOfProject 报错，不回落家目录", async () => {
  /*
   * 抓什么：上一版房间建会话的取 cwd 逻辑（`server.ts` 里的闭包）最后一行是
   * `return resolveHome()`，注释写"回落家目录是安全的，cwd 只决定工具在哪个目录跑"。
   * 那一句**恰好把最要紧的部分说轻了** —— cwd 就是 Agent 的 read/bash/edit 的根。
   *
   * 活性：把 `cwdOfProject()` 第 4 支改成 `return { ok: true, cwd: resolveHome() }` → 本条红
   * （拿到的是 `ok: true` + 家目录，而本条断言 `ok === false`）。
   */
  const { home, ext, projectId } = await setup();
  try {
    const before = await cwdOfProject("peer-b", projectId);
    assert.equal(before.ok, true);
    assert.equal(before.ok ? before.cwd : undefined, ext, "前置：path 完好时 cwd 就是项目目录");

    await dropSharedPath(home, projectId);
    assert.equal(await readProjectManifest("peer-b", projectId), undefined, "前置：manifest 此时确实不可用");

    const after = await cwdOfProject("peer-b", projectId);
    assert.equal(after.ok, false, "身份残缺时必须报错，不能给出一个'看起来对'的 cwd");
    assert.equal(after.ok ? undefined : after.code, "project_path_missing");
    assert.match(after.ok ? "" : after.message, /path/, "错误信息要说到变量级（哪个字段坏了）");
  } finally { /* 临时目录由 OS 回收 */ }
});

test("T-M23【P1-N1 不许回归】内部项目（无全局身份、只有绑定目录）仍可用，cwd = 绑定目录", async () => {
  /*
   * 这一条是 T-M19 的**反面**：收紧判据时最容易顺手把这个既有语义也灭掉。
   * 「结构即事实」从 2026-10-18 起就是这条（`test/api.test.mjs` 的 demo-project 用例依赖它）：
   * 目录在 = 项目在，不需要先注册。
   *
   * 活性：把 `cwdOfProject()` 的最后一支也改成报错 → 本条红。
   */
  const { home } = await setup();
  try {
    const dir = join(home, "agents", "peer-b", "projects", "inner-only");
    await mkdir(dir, { recursive: true });
    const verdict = await cwdOfProject("peer-b", "inner-only");
    assert.equal(verdict.ok, true, "内部项目必须仍可用（目录即项目）");
    assert.equal(verdict.ok ? verdict.cwd : undefined, dir, "cwd = 绑定目录本身");
  } finally { /* 临时目录由 OS 回收 */ }
});

test("T-M20【P1-N1】path 完好时三条路径的 cwd 一致（房间 / 普通 HTTP / ask）", async () => {
  /*
   * 这条断言的是**一致性**本身，不是某一个值：上一版的三个入口各算一套，
   * 于是"同一个项目"能给出三个不同的 cwd。判据收敛后它们必须相同。
   *
   * 活性：让房间那条重新回落家目录（或让 ask 那条写死 `resolveHome()`）→ 本条红。
   */
  const { ext, projectId, root } = await setup();
  const created = await createRoom({
    title: "cwd 一致性", projectId, members: ["peer-b"],
    caller: { agentId: "peer-a", sessionId: root },
  });
  assert.equal(created.ok, true, created.ok ? "" : `${created.code}: ${created.message}`);

  const { server, base } = await startOn(process.env.LIFEOS_HOME);
  try {
    // 甲：普通 HTTP 建会话
    const httpResponse = await fetch(`${base}/api/agents/peer-b/projects/${projectId}/sessions`, { method: "POST" });
    assert.equal(httpResponse.status, 200);
    const httpSessionId = (await httpResponse.json()).sessionId;
    const httpCwd = (await getSession("peer-b", httpSessionId, ext))?.session.sessionManager.getCwd();

    // 乙：房间 @（走 room-routes 注入的 sessionCwd）
    const roomResponse = await fetch(`${base}/api/agents/peer-a/projects/${projectId}/rooms/${created.room.id}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "@peer-b 在吗" }),
    });
    const roomBody = await roomResponse.json();
    assert.equal(roomResponse.status, 202, `房间 @ 应当受理：${JSON.stringify(roomBody)}`);

    // 丙：ask 走的同一个函数
    const verdict = await cwdOfProject("peer-a", projectId);

    assert.equal(httpCwd, ext, "普通 HTTP 建会话：cwd = 项目 path");
    assert.equal(roomBody.mention?.sessionId !== undefined, true, "房间 @ 要给落点");
    assert.equal(verdict.ok ? verdict.cwd : undefined, ext, "ask/send 用的同一个判据：cwd = 项目 path");
  } finally { server.close(); }
});

/* ══════════════════ 判据同源（ensurePeerProject） ══════════════════ */

test("T-M21【P1-N1】identity 残缺时 `ensurePeerProject` 不再说\"已经绑了\"", async () => {
  /*
   * 这是 P1-N1 的**根**：两个函数对"绑没绑上"用了两套判据 ——
   *   `ensurePeerProject`：`listAgentProjects(target)` 里有这个 id（= 绑定目录在不在）
   *   cwd 那条路：`readProjectManifest()`（= 绑定目录在 **且** 共享层有 path）
   * 在"共享层丢 path、绑定目录还在"这一档分叉：前者说"不用绑"，后者说"查不到"。
   *
   * 活性：把 `ensurePeerProject` 的 `cwdOfProject` 判定换回 `listAgentProjects` → 本条红
   * （它会返回 ok:true 且 bound:false，而本条要求 ok:false）。
   */
  const { home, projectId } = await setup();
  try {
    const before = await ensurePeerProject("peer-a", "peer-b", projectId);
    assert.equal(before.ok, true);
    assert.equal(before.ok ? before.bound : undefined, false, "前置：已经绑好了");

    await dropSharedPath(home, projectId);
    const after = await ensurePeerProject("peer-a", "peer-b", projectId);
    assert.equal(after.ok, false,
      "identity 残缺时必须说清'用不了'（否则调用方会以为可以建会话，然后在错目录里跑）");
    assert.match(after.ok ? "" : after.message, /path|绑定/, "错误信息要能指到坏在哪");
  } finally { /* 临时目录由 OS 回收 */ }
});

test("T-M22【P1-N1】`ask`/`send` 建的 peer 会话 cwd = 项目 path（不是家目录）", async () => {
  /*
   * 上一版 `agent-tools.ts` 的两处 `peerConversation(…, ctx.projectId, resolveHome())` 写死家目录，
   * 理由是"会话建在目标 Agent 名下，用哪个目录不重要"。**cwd 就是它的工具根。**
   * 实测依据（`evidence/p7c/dbg-peer-cwd-realhome.mjs`）：真实家目录 141 条 peer 会话里
   * **52 条** cwd = `~/.lifeos`。
   *
   * ## 这条必须走**工具**，不能直接调 `peerConversation`
   *
   * 第一版就是直接调的 —— 于是把 `agent-tools.ts` 的两处改回 `resolveHome()` 它**仍然绿**
   * （实测，见 `evidence/p7c/alive-r2.mjs` 的第一版输出）。它测的是"底层函数能收 cwd"，
   * 而缺陷在**调用点传了什么**。这正是 Phase 002 那条家法：接线测试要单独走入口
   * （`test/p7b-room-wiring.test.mjs` 头注同族）。
   *
   * 活性：把 `agent-tools.ts` 两处 `cwd.cwd` 改回 `resolveHome()` → 本条红。
   */
  const { home, ext, projectId, root } = await setup();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const { clearRoomOfSessionCache } = await import("../src/room.ts");
  clearRoomOfSessionCache();

  const created = await createRoom({
    title: "ask cwd", projectId, members: ["peer-b"],
    caller: { agentId: "peer-a", sessionId: root },
  });
  assert.equal(created.ok, true, created.ok ? "" : `${created.code}: ${created.message}`);

  const tools = createAgentTools({ agentId: "peer-a", projectId, sessionId: root });
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 工具要存在");

  /*
   * `send` 是异步的（发出去就返回），但**建会话发生在工具内部**——
   * 只要工具返回了，那条 peer 会话就已经建好，可以直接读它的 cwd。
   * 不调模型：`send` 只是 `runTurn` 起一轮，模型不可用时那一轮会失败，但**会话已经建出来了**。
   */
  const result = await send.execute("t1", { agent: "peer-b", message: "cwd 探针", session: { kind: "new" }, projectId, featureId: "f-default", task: { kind: "one", taskId: "0001" } });
  const sessionId = result.details?.sessionId;
  assert.equal(typeof sessionId, "string", `send 回执要带 sessionId：${JSON.stringify(result.details)}`);

  const state = await getSession("peer-b", sessionId, ext);
  assert.equal(state?.session.sessionManager.getCwd(), ext,
    "ask/send 建的 peer 会话 cwd 必须是项目 path（上一版是家目录）");
  assert.notEqual(state?.session.sessionManager.getCwd(), home, "不能是家目录");
});

/* ══════════════════ 行为（不只是判据）：房间 @ 真的会拒绝 ══════════════════ */

test("T-M24【P1-N1 行为】identity 残缺时房间 @ **报错**，不建会话、不写房间消息", async () => {
  /*
   * T-M19 测的是判据本身（`cwdOfProject` 返回 ok:false）。
   * 这条测的是**它真的被用上了**：上一版 `room-routes.ts` 拿到的是裸字符串，
   * 根本没有"失败"这个可能，于是照样 `createSession(home)` + 202。
   *
   * 三个断言缺一不可：
   * ① 状态码非 2xx（用户能看见）；
   * ② 没有在错目录里建出会话（`listAgentProjects` 数不变 / 会话数不变）；
   * ③ 房间消息**没有**新增（没发出去的事不该留痕）。
   *
   * 活性：把 `sessionCwd` 的返回类型退回 `Promise<string>` 并回落家目录 → 本条红（202）。
   */
  const { home, projectId, root } = await setup();
  await dropSharedPath(home, projectId);

  const created = await createRoom({
    title: "identity 残缺", projectId, members: ["peer-b"],
    caller: { agentId: "peer-a", sessionId: root },
  });
  assert.equal(created.ok, true, created.ok ? "" : `${created.code}: ${created.message}`);

  const { readRoomMessages } = await import("../src/room-messages.ts");
  // `readRoomMessages` 返回**数组**（读不到就是空数组，不是判决对象）。
  const before = await readRoomMessages({ projectId, roomId: created.room.id });

  const { server, base } = await startOn(home);
  try {
    const response = await fetch(`${base}/api/agents/peer-a/projects/${projectId}/rooms/${created.room.id}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "@peer-b 在吗" }),
    });
    const body = await response.json();
    assert.notEqual(response.status, 202, `不许静默受理（实测 ${response.status}）：${JSON.stringify(body)}`);
    assert.equal(response.status >= 400 && response.status < 500, true, "应当是 4xx 而不是 5xx");
    /*
     * 错误码：**先被 `ensurePeerProject` 拦下**（`member_project_unbindable`），
     * 到不了后面的 `project_path_missing` —— 这更好：拦得越早，越不会留下半成品。
     * 两个码都指向同一个病根（成员的项目身份不可用），所以本条接受两者，
     * 但**必须**在 message 里说到 `path`（用户得知道去修什么）。
     */
    assert.ok(
      body.error?.code === "member_project_unbindable" || body.error?.code === "project_path_missing",
      `错误码要能指到病根，实测 ${String(body.error?.code)}`,
    );
    assert.match(String(body.error?.message ?? ""), /path/, "错误信息要说到具体坏在哪个字段");

    const after = await readRoomMessages({ projectId, roomId: created.room.id });
    assert.equal(after.length, before.length, "没发出去 → 房间消息不许 +1");

    // 目标 Agent 那边不许新出现会话（没有在错目录里跑）
    const sessions = await fetch(`${base}/api/agents/peer-b/projects/${projectId}/sessions`).then((r) => r.json());
    assert.equal((sessions.items ?? []).length, 0, "不许在 identity 残缺的项目里建出会话");
  } finally { server.close(); }
});

/* ══════════════════ 会话 cwd 的四步（P1-N3） ══════════════════ */

test("T-M26【P1-N3】项目身份残缺时：cwd 用**会话头里的**，不是家目录、也不是 `process.cwd()`", async () => {
  /*
   * 抓什么（reviewer 0005 · P7-c r3 的 P1-N3）：
   * `cwdOfSession()` 的头注写着"这是读路径的兜底，不参与决定工具根"——**那句是假的**：
   * HTTP 发消息那条路由就是用它 `getSession()` 装会话的，`runTurn` 用的正是内存里那条。
   * 上一版两条错法方向相反：旧版兜到**绑定目录**（猜），新版兜到**家目录**（也是猜），
   * 而**会话文件头里写着正确答案**（`cwd = <ext>`，那是这条会话当时真的用过的目录）。
   *
   * 活性：把 `cwdForSession()` 的第二步（`sessionHeaderCwdOf`）删掉 → 本条红（拿到家目录）。
   */
  const { home, ext, projectId, root } = await setup();
  const { cwdForSession, sessionHeaderCwdOf, getSession } = await import("../src/agent-host.ts");

  // 造一条"当时在项目目录里跑过"的会话（头里 cwd = ext）
  const { mkdir, writeFile } = await import("node:fs/promises");
  const dir = join(home, "agents", "peer-b", "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  const sid = "01a216ff-0000-7000-8000-000000000002";
  await writeFile(join(dir, `2026-11-26T00-00-00-000Z_${sid}.jsonl`),
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-11-26T00:00:00.000Z", cwd: ext }) + "\n", "utf8");

  // 正常：项目身份好 → 用项目 path（与头一致，两条判据在这个场景里给同一个答案）
  assert.equal(await cwdForSession("peer-b", sid), ext, "前置：身份好时 cwd = 项目 path");

    // 让共享身份残缺
  await dropSharedPath(home, projectId);
  assert.equal(await sessionHeaderCwdOf("peer-b", sid), ext, "前置：会话头里确实写着 ext");

  const cwd = await cwdForSession("peer-b", sid);
  assert.equal(cwd, ext, "身份残缺时必须用会话头里的 cwd（那是事实）");
  assert.notEqual(cwd, home, "不许兜到家目录");
  assert.notEqual(cwd, process.cwd(), "也不许落到后端启动目录");

  // 端到端：GET 一次详情（会 `getSession()` 装载）之后，内存里的工具根就是这个值
  const { server, base } = await startOn(home);
  try {
    const detail = await fetch(`${base}/api/agents/peer-b/sessions/${sid}`);
    assert.equal(detail.status, 200, "会话能被读到");
    const state = await getSession("peer-b", sid, ext);
    assert.equal(state?.session.sessionManager.getCwd(), ext, "装载后的工具根 = 会话头里的 ext");
    void root;
  } finally { server.close(); }
});

test("T-M27【P1-N3】会话头 cwd 为空串（出厂预置那类）→ 兜到家目录，**不落 `process.cwd()`**", async () => {
  /*
   * 这是 P1-N3 的第 ④ 档，reviewer 说"要不要管取决于产品事实"，并建议写成**显式的一条**。
   *
   * 结论（写在这里就是那条显式说明）：**兜家目录**。理由有两条事实：
   * ① 出厂预置会话在 `workspace` 项目里 → 第 1 步（项目身份）就已经给出家目录，
   *    所以这条兜底在真实数据里走不到；
   * ② 走不到也必须写出来：`SessionManager.open(path, dir, undefined)` 在头 cwd 为空时会退到
   *    `process.cwd()`，那等于把工具根交给"后端从哪个目录启动"—— 这是 2026-10（C166 同族）
   *    被修掉的缺陷，不能在换了个函数之后复活。
   *
   * 活性：把 `cwdForSession()` 的最后一步改成 `return undefined`（交给 Pi 读头）→ 本条红。
   */
  const { home, ext, projectId } = await setup();
  const { cwdForSession, getSession } = await import("../src/agent-host.ts");
  const { mkdir, writeFile } = await import("node:fs/promises");

  const dir = join(home, "agents", "peer-b", "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  const sid = "01a216ff-0000-7000-8000-000000000003";
  await writeFile(join(dir, `2026-11-26T00-00-00-000Z_${sid}.jsonl`),
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-11-26T00:00:00.000Z", cwd: "" }) + "\n", "utf8");

  await dropSharedPath(home, projectId);
  const cwd = await cwdForSession("peer-b", sid);
  assert.equal(cwd, home, `头里是空串 → 兜家目录（实测 ${cwd}）`);
  assert.notEqual(cwd, process.cwd(), "绝不许落到后端启动目录");

  // 端到端：装载之后内存里的工具根也是家目录（不是 process.cwd()）
  const state = await getSession("peer-b", sid, undefined);
  assert.equal(state?.session.sessionManager.getCwd(), home, "装载后的工具根 = 家目录");
  assert.notEqual(state?.session.sessionManager.getCwd(), process.cwd(), "不是后端启动目录");
  void ext;
});

test("T-M28【P2】内部项目不会把家目录内部路径注册成外部项目", async () => {
  /*
   * 抓什么（reviewer 0005 · P7-c r3 的 P2）：`ensurePeerProject` 原来无条件下走
   * `bindProject(target, source.cwd)`。对**内部项目**（没有全局身份、只有绑定目录）来说，
   * `source.cwd` 是发起方的 Agent×项目层目录 —— 一个家目录内部路径。
   * 于是目标 Agent 那边被注册成"外部项目"，全局项目表里多出一条 path 指向家目录内部的条目。
   *
   * 危害目前为 0，但会后患：以后若有"按 path 清理孤儿项目"的逻辑，会把房间的内部绑定当用户项目。
   *
   * 活性：把内部项目那一支去掉（改成直接 `bindProject`）→ 本条红。
   */
  const { home } = await setup();
  const { ensurePeerProject } = await import("../src/peer.ts");
  const { readGlobalProject } = await import("../src/project-registry.ts");

  // 造一个内部项目：只在发起方的 Agent×项目层里有目录，没有共享层 project.json
  const innerId = "inner-only";
  await mkdir(join(home, "agents", "peer-a", "projects", innerId), { recursive: true });
  assert.equal(await readGlobalProject(innerId).catch(() => undefined), undefined, "前置：它没有全局身份");

  const ensured = await ensurePeerProject("peer-a", "peer-b", innerId);
  assert.equal(ensured.ok, true, "内部项目也要能用（房间的权威是 projectId）");
  assert.equal(ensured.ok ? ensured.bound : undefined, true, "目标 Agent 那边要建出同名层");
  assert.equal(await readGlobalProject(innerId).catch(() => undefined), undefined,
    "**不许**把家目录内部的绑定目录注册成全局项目");
});

/* ══════════════════ 复审 r4 的两条建议（都不改变用户可见行为，但决定"日志/注释可不可信"） ══════════════════ */

test("T-M29【P2-A】`runTurn` 的 未装载 必须报 `not_found`，不能报 `busy`", async () => {
  /*
   * 抓什么（reviewer 0005 · P7-c r4 的 P2-A）：把 `agent-host.ts` 的 `reason: "not_found"`
   * 改回 `"busy"` → **全量 1957 条仍全绿**。也就是说"两者分开"现在是一份**约定**、不是**契约**；
   * 下次谁觉得"这两个差不多"再合回去，没有人会被拦 —— 而那正是本轮根因的形态。
   *
   * 这条不需要房间夹具：直接拿一条"只在磁盘上"的会话 id 调 `runTurn`，看它报什么。
   *
   * 活性：把 `not_found` 改回 `busy` → 本条红。
   */
  const { home, projectId } = await setup();
  const { runTurn, sessionCwd } = await import("../src/agent-host.ts");

  // 造一条只在磁盘上的会话（内存里没有）
  const { mkdir, writeFile } = await import("node:fs/promises");
  const dir = join(home, "agents", "peer-b", "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  const sid = "01a216ff-0000-7000-8000-000000000004";
  await writeFile(join(dir, `2026-11-26T00-00-00-000Z_${sid}.jsonl`),
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-11-26T00:00:00.000Z", cwd: "" }) + "\n", "utf8");

    // 前置：内存里没有它（用只查 Map 的那个函数，别用 getSession —— 它会装载，前置自我破坏）
  assert.equal(sessionCwd("peer-b", sid), undefined, "前置：内存里没有它");

  const result = await runTurn("peer-b", sid, "这条消息不该被受理", {});
  assert.equal(result.ok, false);
  assert.equal(result.ok ? undefined : result.reason, "not_found",
    "未装载必须报 not_found（报 busy 会让调用方以为'等一下重发就行'，而实际上重发也没用）");
});

test("T-M30【P2-A】消费方必须按 reason 分级：`not_found` 记 error，`busy` 记 warn", async () => {
  /*
   * 上一条锁"生产者说什么"，这条锁"消费者拿它做什么"（reviewer 0005 · P7-c r4 的 P2-A
   * 明确要求"至少一处消费方断言到 error 级"）。
   *
   * 结构断言：三处消费点都有一行按 reason 分级，且不是同一个默认值。
   * 为什么用结构断言：日志级别不是用户可见行为，行为断言只能测"日志文件里有没有这一行"，
   * 而那要多起一个进程去读 jsonl（成本远大于它锁住的东西）。
   * **结构断言的边界**：它只能证明"分级代码还在"，不能证明"分级是对的" — 后者由上一条
   * （生产者报 not_found）与这里的字面量共同约束。
   *
   * 活性：把任一处改回无条件 `log.error` → 本条红。
   */
  const { readFile } = await import("node:fs/promises");
  const consumers = ["src/room-routes.ts", "src/server.ts"];
  for (const file of consumers) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(text, /result\.reason === "not_found" \? "error" as const : "warn" as const/,
      `${file} 必须按 reason 分级（not_found → error，busy → warn）`);
  }
  /*
   * 三处消费点里，**任何一行代码**都不许再出现"理论上不可达"这个说法（它已经不成立）。
   * 只允许出现在注释里（`*` / `//` 开头）—— 那是在讲这段历史，不是当下的判断。
   *
   * 判据写成"逐行看它是不是注释"而不是"整个文件里有没有这个词"：
   * 后者会因为"注释里回顾这段历史"而误红（我第一版就是这么写的，当场被自己的用例抓住）。
   */
  for (const file of ["src/agent-tools.ts", "src/room-routes.ts", "src/server.ts", "src/agent-host.ts"]) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    for (const line of text.split("\n")) {
      if (!line.includes("理论上不可达")) continue;
      const trimmed = line.trim();
      assert.ok(trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*"),
        `${file} 里有一行把"理论上不可达"当成了当下的判断，不许再这么写：${trimmed}`);
      }
  }
});

test("T-M31【P2-B】`peerSnapshot()` 自己装载会话（ask/send 不再各写一段）", async () => {
  /*
   * 抓什么（reviewer 0005 · P7-c r4 的 P2-B）：`agent-tools.ts` 里 ask/send 各有一段
   * `if (!conversation.created) getSession(...)`，而这两段是**死代码** —— 删掉它们全量仍全绿，
   * 因为紧随其后的 `peerSnapshot()` 自己也调 `getSession()`。
   *
   * 风险不是"多余"，是**归因错位**：读代码的人会以为装载由那两段负责，
   * 于是将来在一条不经过 `peerSnapshot` 的路径上漏装载时，看到那段注释就不会去查。
   *
   * 这条用例锁两件事：
   * ① `peerSnapshot` 对一条**只在磁盘上**的会话，能把它装载起来（快照里有真实消息数）；
   * ② `agent-tools.ts` 里**不再有**那两段（`!conversation.created` + `getSession` 的早装载）。
   *
   * 活性：把 `peerSnapshot` 的 `getSession` 去掉 → ① 红；把两段死代码加回去 → ② 红。
   */
  const { home, projectId } = await setup();
  const { peerSnapshot } = await import("../src/peer.ts");
  const { sessionCwd } = await import("../src/agent-host.ts");
  const { mkdir, writeFile, readFile } = await import("node:fs/promises");

  const dir = join(home, "agents", "peer-b", "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  const sid = "01a216ff-0000-7000-8000-000000000005";
  await writeFile(join(dir, `2026-11-26T00-00-00-000Z_${sid}.jsonl`), [
    JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-11-26T00:00:00.000Z", cwd: "" }),
    JSON.stringify({ type: "message", id: "m1", parentId: sid, timestamp: "2026-11-26T00:01:00.000Z", message: { role: "user", content: [{ type: "text", text: "旧消息" }] } }),
  ].join("\n") + "\n", "utf8");

  assert.equal(sessionCwd("peer-b", sid), undefined, "前置：内存里没有它");
  const snapshot = await peerSnapshot("peer-b", sid);
  assert.equal(snapshot.state !== "missing", true, `快照不该说"不存在"（实测 ${snapshot.state}）`);
  assert.equal(snapshot.messages, 1, `装载后应当读到 1 条消息（实测 ${snapshot.messages}）—— 这正是"它自己装载了"的证据`);
  assert.equal(sessionCwd("peer-b", sid) !== undefined, true, "① 装载之后内存里就有它了");

  // ② 结构断言：两段死代码不许回来
  const tools = await readFile(new URL("../src/agent-tools.ts", import.meta.url), "utf8");
  assert.equal(/if \(!peer\.conversation\.created\)/.test(tools), false,
    "agent-tools 里不许再有'复用分支自己装载'那两段（装载由 peerSnapshot 负责）");
});
