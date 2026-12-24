// Task 0006 · 改名工具（self-only）+ isSelf + 广播 + 审计 三项 + 头像 self-only。
//
// 权限矩阵 4×4（reviewer P0-4 落地点）：调用者 ∈ {life agent 工具, 其他 AI 工具, owner 界面, 访客} ×
// 目标 ∈ {自己, 别的 AI, owner 实体, 用户 profile}。
// 两条升级攻击：① 伪造 targetId（avatar 的 agentId 参数 → forbidden；rename 工具无该参数=结构性不可能）；
// ② 访客 Bearer 打 owner 端点 → 403。
// 闸的位置（0006 §7 拍板）：PUT /api/agents/:id 的闸在 authorize/routes.ts 默认 owner 分类
// （apiAccessOf），处理器不重复判——用例直接钉 apiAccessOf 的返回值。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { flushLogs } from "../src/logging.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { ensureOwnerEntity, readAgent } from "../src/agents.ts";
import { defaultProfileName } from "../src/profile.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { apiAccessOf } from "../src/authorize/routes.ts";
import { recordAudit, listAudit } from "../src/guest/audit.ts";
import { createAgent } from "../src/agents.ts";

const tool = (ctx, name) => createAgentTools(ctx).find((item) => item.name === name);

test("矩阵·工具行：life agent 用 lifeos_agent_rename 改自己 → 成功 + 审计 + 人格段替换", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ren-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  try {
    const created = await createAgent({ name: "Life Agent" });
    assert.ok("id" in created);
    const ctx = { agentId: created.id, projectId: "workspace" };
    const rename = tool(ctx, "lifeos_agent_rename");
    const result = await rename.execute("r1", {
      name: "Life Agent II", description: "新描述",
      personality: "冷静、简洁、先给结论。",
    });
    assert.notEqual(result.isError, true, `工具应成功：${JSON.stringify(result.content)}`);
    const entity = await readAgent(created.id);
    assert.equal(entity?.name, "Life Agent II", "实体 name 已改");
    assert.equal(entity?.description, "新描述", "description 已改");
    // 人格段替换（段级，不整文件重写）
    const identity = await readFile(join(home, "agents", created.id, "identity.md"), "utf8");
    assert.match(identity, /## 人格\n\n- 冷静、简洁、先给结论。/, "人格段被替换");
    assert.match(identity, /^# 身份$/m, "其余段保留（段级替换非整文件重写；首行仍是 `# 身份`）");
    // 审计：actor = 执行 agentId，detail old→new
    const rows = listAudit({ action: "agent_renamed" });
    assert.equal(rows.length, 1, "审计恰一行");
    assert.equal(rows[0].actor, "lifeosagent");
    assert.match(rows[0].detail ?? "", /old=Life Agent,new=Life Agent II/);
  } finally { await flushLogs().catch(() => undefined); await rmTree(home); }
});

test("矩阵·工具行：human 实体不可经工具改名（not_ai_entity → 走 /api/profile）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ren-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  try {
    const owner = await ensureOwnerEntity(); // human 实体
    const before = await readAgent(owner.id);
    const ctx = { agentId: owner.id, projectId: "workspace" };
    const rename = tool(ctx, "lifeos_agent_rename");
    // not_ai_entity 由工具校验抛出（execute throw → pi 层报错）——断言抛错内容
    await assert.rejects(
      () => rename.execute("r2", { name: "试试改人" }),
      /not_ai_entity/,
      "human 实体的改名走 /api/profile（owner），工具拒绝",
    );
    // 实体名未被改
    const after = await readAgent(owner.id);
    assert.equal(after?.name, before?.name, "实体名保持不变（未被工具改掉）");
  } finally { await flushLogs().catch(() => undefined); await rmTree(home); }
});

test("矩阵·升级攻击①：avatar 工具伪造 agentId（改别人的头像）→ forbidden", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ren-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  try {
    const other = await createAgent({ name: "Other" });
    assert.ok("id" in other);
    const ctx = { agentId: "lifeosagent", projectId: "workspace" };
    const avatarSet = tool(ctx, "lifeos_media_avatar_set");
    await assert.rejects(
      () => avatarSet.execute("a1", { mediaId: "calm-otter", agentId: other.id }),
      /forbidden.*self-only/,
      "伪造 agentId（改别人的头像）必须被拒",
    );
    // 自己的 mediaId 不合法仍然走原校验（参数校验顺序不回归）
    await assert.rejects(() => avatarSet.execute("a2", { mediaId: "bad-media", agentId: ctx.agentId }), /Invalid media id|No media/);
  } finally { await flushLogs().catch(() => undefined); await rmTree(home); }
});

test("矩阵·升级攻击②+闸：访客 Bearer 打 PUT /api/agents/:id → 403；apiAccessOf 钉默认 owner", async () => {
  // 闸的位置（0006 §7 拍板）：authorize/routes.ts 的默认 owner 分类，处理器不重复判。
  // apiAccessOf 直断（强断言）：谁把这条路由加进 PRINCIPAL_SCOPED，用例立刻红。
  assert.equal(apiAccessOf("PUT", "/api/agents/lifeosagent"), "owner",
    "PUT /api/agents/:id 的闸 = 默认 owner（authorize/routes.ts）——不在 PRINCIPAL_SCOPED");
  assert.equal(apiAccessOf("PUT", "/api/profile"), "owner", "PUT /api/profile 同为默认 owner");
  // 访客 Bearer 403 的端到端证据在 guest-api 既有闸用例里；此处钉住路由分类这一层。
});

test("审计：agent_renamed 在闭集里（写进库、读得出——覆盖闭集不一致静默丢）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ren-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  try {
    recordAudit({ action: "agent_renamed", actor: "lifeosagent", agentId: "lifeosagent", detail: "old=a,new=b" });
    const rows = listAudit({ action: "agent_renamed" });
    assert.equal(rows.length, 1, "写进库后读得出（闭集若不一致会静默丢）");
    assert.equal(rows[0].actor, "lifeosagent", "actor 列读回");
  } finally { await flushLogs().catch(() => undefined); await rmTree(home); }
});

test("normalizeAgentName：32/60 截断一致 + 空白折叠", async () => {
  const { normalizeAgentName } = await import("../src/profile.ts");
  const long = "a".repeat(80);
  assert.equal(normalizeAgentName(long, 32).length, 32, "profile 侧 32 截断");
  assert.equal(normalizeAgentName(long, 60).length, 60, "agent 侧 60 截断");
  assert.equal(normalizeAgentName("  a   b  ", 60), "a b", "空白折叠与 normalizeName 同口径");
  assert.equal(normalizeAgentName("", 32), undefined, "空 → undefined");
  assert.equal(normalizeAgentName(undefined, 32), undefined, "非字符串 → undefined");
});

// 端到端（HTTP 层）：访客 Bearer 打 owner 端点 → 403（矩阵·访客行 + 升级攻击②的实网证据）。
// 夹具同 guest-api：loopback = owner；邀请码 + 注册 → Bearer token。
test("矩阵·访客行（HTTP）：访客 Bearer PUT /api/agents/:id → 403；PUT /api/profile → 403", async () => {
  const { start } = await import("./server-harness.mjs");
  const { server, base, home } = await start();
  try {
    const api = async (path, init = {}, token) => {
      const response = await fetch(`${base}${path}`, {
        ...init,
        headers: { "content-type": "application/json", ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
      });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    };
    // owner（loopback）开对外开关 → 造邀请码 → 访客注册拿 Bearer
    await api(`/api/agents/lifeosagent/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
    const invite = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], requireApproval: false }) });
    assert.equal(invite.status, 201, JSON.stringify(invite.body));
    const reg = await api("/api/guest/register", { method: "POST", body: JSON.stringify({ code: invite.body.code, username: "访客甲", email: "ji@example.com" }) });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const guestToken = reg.body.token;

    // 升级攻击②：访客 Bearer 打 owner 端点 → 403（不是 401/404，闸的语义是"你是访客"）
    const putAgent = await api(`/api/agents/lifeosagent`, { method: "PUT", body: JSON.stringify({ name: "访客改的" }) }, guestToken);
    assert.equal(putAgent.status, 403, `访客 PUT agent → 403：${JSON.stringify(putAgent.body)}`);
    const putProfile = await api(`/api/profile`, { method: "PUT", body: JSON.stringify({ name: "访客改的" }) }, guestToken);
    assert.equal(putProfile.status, 403, `访客 PUT profile → 403：${JSON.stringify(putProfile.body)}`);

    // 对照：owner（loopback，无 Bearer）PUT 同一端点 → 200（闸不误伤 owner）
    const ownerPut = await api(`/api/agents/lifeosagent`, { method: "PUT", body: JSON.stringify({ name: "Owner Renamed" }) });
    assert.equal(ownerPut.status, 200, `owner 不受影响：${JSON.stringify(ownerPut.body)}`);
    void home;
  } finally { await server.close(); await rmTree(home); }
});

// 单次广播回归用例（architect 拍板）：新建 owner 实体 → **恰一次** agents_changed（防双广播回归）。
// 对照：0006 中途形态（writeAgent 内置广播 + ensureOwnerEntity 显式）会发两次——该形态已被否。
test("单次广播：新建 owner 实体恰一次 agents_changed；重复调用不再广播", async () => {
  const { subscribeBus } = await import("../src/events.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-bcast-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  const events = [];
  const bus = subscribeBus({
    id: "agent-rename-bcast",
    offer: (event) => { if (event.type === "agents_changed") events.push(event); return true; },
    overflowed: () => undefined,
  });
  bus.ready();
  try {
    const owner = await ensureOwnerEntity(); // 首建（含 writeAgent）
    assert.equal(events.length, 1, `首建恰一次广播（实得 ${events.length}）`);
    const again = await ensureOwnerEntity(); // 已存在：原样返回，不再广播
    assert.equal(again.created, false);
    assert.equal(events.length, 1, "重复调用不广播");
    assert.equal(owner.name, await defaultProfileName(), "全新家目录显示名取系统名（T3：不是占位 owner）");
  } finally { bus.close(); await rmTree(home); }
});


// ---------- Task 0006 · architect 追加：「工具接上了」的判据 ----------
// TOOL_POLICY 含 lifeos_agent_rename → effectiveToolsOf 对 lifeosagent 含它 →
// guest 轮不含（guest 不是 admin 也没 grant，且 lifeos_agent_rename 是 all 档——
// 但 guest 走 guest 域端点，不走 agent 工具集；此处钉的是 agent 轮的 effectiveToolsOf）。

test("0006 工具接上：effectiveToolsOf(lifeosagent) 含 lifeos_agent_rename（TOOL_POLICY → 装配）", async () => {
  const { effectiveToolsOf } = await import("../src/tool-policy.ts");
  const tools = effectiveToolsOf({ id: "lifeosagent" }); // isToolAdmin：id === lifeosagent
  assert.ok(tools.includes("lifeos_agent_rename"), "agent 轮的工具集必须含 lifeos_agent_rename（否则工具定义是死代码）");
});

test("0006 工具接上：非 admin agent（无 grant）不含 admin 档工具——rename 是 all 档不受影响", async () => {
  const { effectiveToolsOf } = await import("../src/tool-policy.ts");
  const tools = effectiveToolsOf({ id: "non-admin-agent" }); // 非 admin、无 grant
  assert.ok(tools.includes("lifeos_agent_rename"), "lifeos_agent_rename 是 all 档：非 admin 也有");
  assert.ok(!tools.includes("lifeos_agent_grant"), "admin 档工具非 admin 不出现（对照组）");
});

test("0006 工具接上：TOOL_POLICY 策略表本身含 lifeos_agent_rename（否则装配源头就没了）", async () => {
  const { TOOL_POLICY } = await import("../src/tool-policy.ts");
  assert.ok(TOOL_POLICY.some((entry) => entry.name === "lifeos_agent_rename"),
    "TOOL_POLICY 是装配的源头——缺了这条工具永远不会进装配");
});


// ---------- Task 0006 · architect 追加：可见性三条（结构性免疫的用例钉） ----------
//
// tool-guard 对 guest 只放 TOOL_SETS[角色]（内置文件工具），lifeos_* 一律拦；
// agent/owner 轮走 effectiveToolsOf（agent 的策略集）。两层的安全边界来源不同：
// ① guest 层的结构性安全 = TOOL_SETS 每个角色都不含 lifeos_*（有人在 TOOL_SETS 加 → ③红）；
// ② agent 层的装配安全 = TOOL_POLICY 含 lifeos_agent_rename + access="all"（有人在策略表删 → ④红）；
// ③ 处理器不重复判（闸在 authorize/routes.ts 默认 owner 分类）——apiAccessOf 断言钉住（已有用例）。

import { TOOL_SETS, toolNamesForRole } from "../src/authorize/tool.ts";
import { rmTree } from "./helpers/rm-tree.mjs";

test("0006 可见性①：TOOL_SETS 每个角色都不含 lifeos_agent_rename（guest 结构性免疫的用例钉）", () => {
  for (const role of Object.keys(TOOL_SETS)) {
    assert.ok(!TOOL_SETS[role].includes("lifeos_agent_rename"),
      `TOOL_SETS[${role}] 不得含 lifeos_* 工具（guest 轮靠这层拦）——有人在 TOOL_SETS 加了就破坏 guest 隔离`);
  }
});

test("0006 可见性②：agent 轮 effectiveToolsOf 含 lifeos_agent_rename（TOOL_POLICY → 装配）", async () => {
  const { effectiveToolsOf } = await import("../src/tool-policy.ts");
  const tools = effectiveToolsOf({ id: "lifeosagent" });
  assert.ok(tools.includes("lifeos_agent_rename"),
    "agent 轮的装配集必须含 lifeos_agent_rename（否则工具定义是死代码——TOOL_POLICY 有但装配没有）");
  // 非 admin 也含（access = "all"）
  const nonAdmin = effectiveToolsOf({ id: "non-admin-agent" });
  assert.ok(nonAdmin.includes("lifeos_agent_rename"), "all 档：非 admin 也有");
});

test("0006 可见性③：TOOL_POLICY 策略表含 lifeos_agent_rename（装配源头钉）", async () => {
  const { TOOL_POLICY } = await import("../src/tool-policy.ts");
  const entry = TOOL_POLICY.find((e) => e.name === "lifeos_agent_rename");
  assert.ok(entry !== undefined, "TOOL_POLICY 策略表必须有 lifeos_agent_rename（否则装配源头就没了）");
  assert.equal(entry.access, "all", "access = all（非 admin 也有）");
});
