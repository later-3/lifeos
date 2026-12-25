/**
 * 工具策略表（Task 0072 · 权限模型重做）——**唯一事实源**。
 *
 * 用户 2026-12-08/09 拍板：
 * - **只有一套机制 = 工具权限**；`capabilities`（`feature-admin` / `tool-admin`）**已删、不存在**（Task 0072，不要再加回来）；
 * - 每个工具声明 `access: "all" | "admin"`：`all` 默认全员可用，`admin` 默认只有超级管理员；
 * - **超级管理员不是能力位，就是"持有 `lifeos_agent_grant` 这个工具"**（模板里只有 Life Agent 有）；
 * - 三个场景：①开发时标 admin-only ②授予 ③收回（含默认 all 的工具）；
 * - `lifeos_agent_grant` **不可授出**（管理员唯一），不能改自己。
 *
 * ## 为什么是「策略表 + 有效集」而不是注册期删工具
 *
 * Pi 的 `deferred` / `codemode` 暴露级**无视 active set**（`agent-session.js:1228-1232`：注册即可调），
 * 用它表达「移除权限」是错的。正确路径：所有工具保持 `direct`，被移除 = **不在 active set**
 * （不进系统提示，`ctx.executeTool` 也调不了）。
 *
 * ## 缺省语义（老数据零影响）
 *
 * `agent.json` 没有 `tools` 字段 = 按策略表生效（`all` 全有、`admin` 只有管理员）。
 * `tools.granted` 给某个 Agent 额外开 `admin` 工具；`tools.denied` 关掉已有工具。
 */

export type ToolAccess = "all" | "admin";

export type ToolPolicy = {
  name: string;
  /** 来源：Pi 内置 / Life OS 自有。 */
  source: "pi" | "lifeos";
  access: ToolAccess;
  /** 一句话：为什么是这个档位（给人看，也防以后随手升/降）。 */
  why: string;
};

/** 出厂默认 Agent（Life Agent）的 id：**它就是超级管理员**（持有分配工具）。 */
export const LIFE_AGENT_ID = "lifeosagent";
/** 分配工具权限的工具名。它本身是 `admin`，且**不可授出**——管理员唯一是结构决定的。 */
export const GRANT_TOOL_NAME = "lifeos_agent_grant";

/** Pi 内置工具（8 个）。 */
export const PI_BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"] as const;

const all = (name: string, why = "默认全员可用（用户 2026-12-08：只有少数越权工具是 admin）"): ToolPolicy =>
  ({ name, source: "lifeos", access: "all", why });
const admin = (name: string, why: string): ToolPolicy =>
  ({ name, source: "lifeos", access: "admin", why });

export const TOOL_POLICY: readonly ToolPolicy[] = [
  // ── Pi 内置 8 个 ────────────────────────────────────────────────────────
  ...PI_BUILTIN_TOOL_NAMES.map((name): ToolPolicy => ({ name, source: "pi", access: "all", why: "Pi 内置工具；默认全员可用" })),
  // ── Agent 管理 ──────────────────────────────────────────────────────────
  all("lifeos_agent_create"),
  all("lifeos_agent_delete"),
  // ── 任务 ────────────────────────────────────────────────────────────────
  all("lifeos_task_create", "建自己的 task 是默认能力；跨 Agent 建 task 是独立的 lifeos_task_create_other（admin 档、可授予）"),
  admin("lifeos_task_create_other", "跨 Agent 建 task 是越权动作 → 独立工具，默认只有管理员能用"),
  admin("lifeos_merge", "把工作区合回 main 并删工作区——对「合并只由用户触发」的受控例外"),
  // P2′（feature f-b75pwn5nnrer）：只删 + 提交，**不合并**。作用域限在某个 Task 目录内（工具内第二道闸）。
  admin("lifeos_git_rm", "删掉某个 Task 目录内的误收/残留路径并提交（不合并）——删的是版本内容，属特权动作"),
  // P3′（feature f-b75pwn5nnrer）：全量复制四类运行数据 + 五步换链发布 latest（dry-run 缺省）。
  // 快照里含 sessions 原文与 config/（明文 key）的副本 → 与 lifeos_merge 同档，默认只给出厂 Life Agent。
  admin("lifeos_snapshot", "备份运行数据（sessions/state/memory/config）：产物里含会话原文与 config 副本，属特权动作"),
  // P4′+P5′（feature f-b75pwn5nnrer）：删运行产物（tmp / rehearsal / backups）。不可逆，且能删掉历史备份
  // （latest 指向的那份另拒删）→ admin 档、默认 dry-run，`keep` / `olderThanDays` 无默认值。
  admin("lifeos_reclaim", "删运行产物（tmp / rehearsal / backups）：不可逆，且能删掉历史备份——admin 档、默认 dry-run"),
  admin("lifeos_home_install", "家目录同步（模板 → 家目录）：默认 dry-run、单向；执行层另有 life agent 硬校验（Task 0015）"),
  admin("lifeos_instance_doctor", "实例体检（只读）：错版/端口/孤儿实例/残留进程——restart 的 preflight（Task 0009）"),
  admin("lifeos_instance_restart", "重启用户实例：能 kill 进程、能停服——执行层另有 life agent 硬校验（Task 0009）"),
  all("lifeos_task_list"),
  all("lifeos_task_enter"),
  // ── 项目：改共享注册表（所有 Agent 可见）→ admin ─────────────────────────
  admin("lifeos_project_add", "改共享项目注册表（所有 Agent 可见）"),
  admin("lifeos_project_remove", "改共享项目注册表（所有 Agent 可见）"),
  all("lifeos_project_list"),
  // ── 记忆 ────────────────────────────────────────────────────────────────
  all("lifeos_memory_search"),
  all("lifeos_memory_record"),
  all("lifeos_memory_delete"),
  // ── 多 Agent 协作 ───────────────────────────────────────────────────────
  all("lifeos_send"),
  all("lifeos_delegate"),
  all("lifeos_receipts", "只读：查自己欠的回执与在等的 delegate 子任务（R1-126）"),
  all("lifeos_agent_list"),
  all("lifeos_ask_list"),
  // ── 检视 ────────────────────────────────────────────────────────────────
  all("lifeos_review_state"),
  all("lifeos_review_open"),
  all("lifeos_review_comments"),
  all("lifeos_review_comment_add"),
  all("lifeos_review_comment_reply"),
  all("lifeos_review_comment_resolve"),
  // ── 会话 / 媒体 ─────────────────────────────────────────────────────────
  all("lifeos_session_read"),
  all("lifeos_session_list", "只读：列自己的会话（state+task+大小）——派活前挑空闲会话复用，而不是每次新建（Task 0048）"),
  all("lifeos_session_attach"),
  all("lifeos_session_abort", "打断一个会话的当前轮并清它的队列（f-zdtamigmw11n C1）：档 all 因为四类主体都可能有权（判据在工具内按 L1 发起者/L2 派活方/L3 归属者/L4 管理员鉴权，无关 Agent 拒）；HTTP abort 只留给主人，Agent 一律走本工具"),
  all("lifeos_room_dm", "房间私聊：给同房成员建/复用一条私聊并发一句话（与 POST /api/rooms/:id/dm 同一实现，R3-P2）"),
  all("lifeos_media_catalog"),
  all("lifeos_media_avatar_set"),
  // ── feature（需求）：跨 Agent → admin ────────────────────────────────────
  admin("lifeos_feature_create", "feature 跨 Agent（建一个跨 Agent 的需求）"),
  admin("lifeos_feature_add_member", "往需求里拉别的 Agent"),
  admin("lifeos_feature_add_task", "把别人的 task 登记进需求"),
  // ── 小组（协议 §3.15）：读全员；写只有 task owner（判据在工具内，owner = 定位到的 task 所属 Agent）──
  all("lifeos_group_show", "只读：看一个 task 的小组（Task 0006a）"),
  all("lifeos_group_create", "改自己 task 的小组（组长 = task owner，写别人的 task → 工具内 403）"),
  all("lifeos_group_list", "只读：读自己的分组分片（我在哪些组），不扫全库（Task 0006b）"),
  admin("lifeos_group_rebuild", "扫全库重建分片索引；非 admin 只能重建自己参与的那份（工具内降级）"),
  // ── 定时（v10 §7）：自用 7 个 all；跨 Agent 1 个 admin ────────────────────
  all("lifeos_schedule_create", "给自己挂到点唤醒是默认能力；跨 Agent 是独立的 lifeos_schedule_other（admin 档、可授予）"),
  all("lifeos_schedule_list"),
  all("lifeos_schedule_show"),
  all("lifeos_schedule_history"),
  all("lifeos_schedule_update"),
  all("lifeos_schedule_delete"),
  all("lifeos_schedule_run"),
  admin("lifeos_schedule_other", "跨 Agent 建/改/停别人的定时任务 → 独立工具（schema 带 agent），默认只有管理员能授予"),
  // ── 访客运营（0059）：两件**具体场景**工具（不是"审批"；审批卡片 UI 是 todo #161）──
  all("lifeos_guest_approve_user", "同意访客注册（pending → active）：与 POST /api/guest/users/:id/approve 同一函数；guest 轮由 tool-guard 拦"),
  all("lifeos_guest_extend_token", "延长访客 token 有效期：与 POST /api/guest/users/:id/extend-token 同一实现（extendUserTokens）；guest 轮由 tool-guard 拦"),
  // ── 消息通路（T3 · 0062）：AI → owner 人实体（单向，不跑模型；guest 轮由 tool-guard 拦）──
  all("lifeos_ext_agent_reach", "外部工具包装层（Task 0085）：agent-reach 经 Life OS 调用——状态在 Life OS、审计留痕、白名单不含 login/add/update"),
  all("lifeos_message_owner", "给主人留消息：落到「该 Agent ↔ owner」的常设线程（只追加、不跑模型、记未读）；与 lifeos_send 分开（人没有回执/lane 参数）"),
  // ── 代我回复（T5b · 0075）：代替 owner 在「访客↔owner（human）」会话里以人的身份发言（对外只显「我」）──
  all("lifeos_bridge_reply", "代我回复：在「访客 ↔ 我的 human 实体」的会话里以人的身份发言（user 侧、无 turn）；判据 = 会话属主是自己的 human 实体；与 lifeos_message_owner 方向相反"),
  // 改名（Task 0006）：self-only——工具没有 targetId 参数（owner 改别人走 PUT /api/agents/:id 界面）。
  all("lifeos_agent_rename"),
  // ── 分配工具本身（放最后：既有工具的位置索引不变）─────────────────────
  admin(GRANT_TOOL_NAME, "分配工具权限：分配权只属超级管理员，且不可授出"),
];

const POLICY_BY_NAME: ReadonlyMap<string, ToolPolicy> = new Map(TOOL_POLICY.map((entry) => [entry.name, entry]));

/** 全部工具名（allowlist）。从策略表派生——不存在第二份清单（api 2.7）。 */
export const ALL_TOOL_NAMES: readonly string[] = TOOL_POLICY.map((entry) => entry.name);
/** Life OS 自有工具名（从策略表派生）。 */
export const LIFEOS_TOOL_NAMES: readonly string[] = TOOL_POLICY
  .filter((entry) => entry.source === "lifeos")
  .map((entry) => entry.name);

export function policyOf(name: string): ToolPolicy | undefined {
  return POLICY_BY_NAME.get(name);
}

/**
 * 谁可以分配工具权限：**只有持有 `lifeos_agent_grant` 的那个 Agent**（= Life Agent）。
 * 不再是能力位——没有 `capabilities` 这个概念了。
 */
export function isToolAdmin(agent: { id: string }): boolean {
  return agent.id === LIFE_AGENT_ID;
}

/** `agent.json.tools` 的存储形状。 */
export type AgentToolSettings = { granted?: string[]; denied?: string[] };

export type NormalizedToolSettings = {
  granted: string[];
  denied: string[];
  unknownDenied: string[];
  unknownGranted: string[];
  meaninglessGranted: string[];
};

const stringArrayOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter((item) => item !== "")
    : [];

/** 归一化 `agent.json` 的 `tools` 字段；不抛错（配置是数据，坏了按缺省处理）。 */
export function normalizeToolSettings(raw: unknown): NormalizedToolSettings {
  const source = raw !== null && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const out: NormalizedToolSettings = { granted: [], denied: [], unknownDenied: [], unknownGranted: [], meaninglessGranted: [] };
  const seen = { granted: new Set<string>(), denied: new Set<string>() };
  for (const name of stringArrayOf(source.granted)) {
    if (seen.granted.has(name)) continue;
    seen.granted.add(name);
    const policy = policyOf(name);
    if (policy === undefined) out.unknownGranted.push(name);
    else if (policy.access === "all") out.meaninglessGranted.push(name);
    else out.granted.push(name);
  }
  for (const name of stringArrayOf(source.denied)) {
    if (seen.denied.has(name)) continue;
    seen.denied.add(name);
    if (policyOf(name) === undefined) out.unknownDenied.push(name);
    else out.denied.push(name);
  }
  return out;
}

/**
 * 一个 Agent 的有效工具集（按策略表顺序）。
 *
 * `(all 档 − denied) ∪ (admin 档里 granted 或 管理员) − denied`
 * —— `denied` 优先于 `granted`。
 */
export function effectiveToolsOf(agent: { id: string; tools?: unknown }): string[] {
  const settings = normalizeToolSettings(agent.tools);
  const denied = new Set(settings.denied);
  const granted = new Set(settings.granted);
  const adminAllowed = isToolAdmin(agent);
  return TOOL_POLICY
    .filter((entry) => !denied.has(entry.name) && (entry.access === "all" || adminAllowed || granted.has(entry.name)))
    .map((entry) => entry.name);
}

/** 两组工具名是否相同（与顺序无关）。 */
export function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const name of left) if (!right.has(name)) return false;
  return true;
}
