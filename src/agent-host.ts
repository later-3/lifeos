// 进程内 Agent 宿主：会话 id 用 Pi 生成的 id；一轮的输出进“按 Agent 的事件流”（带序号，可续传）。
// 默认会话不是运行时生成的：出厂即随模板预置在 workspace/sessions/（协议 §12.2），这里只负责加载。
import { statSync, existsSync } from "node:fs";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, sessionEntryToContextMessages, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { planElision } from "./image-budget.ts";
import { isSlimmable, slimArguments } from "./tool-payload.ts";
import { appendAttachmentRefs, attachmentFileSizeCached, gcAttachments, imageBlocksOfRefs, imageRefBlocksOf, toolResultImageRefs } from "./attachments.ts";
import { parseImageRefs } from "./image-note.ts";
import type { ImageAttachment } from "./image-input.ts";
import { readLimits, recordObservedToFile, resolveBudget, type Budget } from "./payload-limit.ts";
import { buildPromptParts, createLifeOsImageBudgetExtension, createLifeOsPromptExtension, createLifeOsReadPathExtension, resolveModelChoice } from "./assembly.ts";

import { ensureDailyShard, ensureDefaultTask, listTasks, resolveTaskDir } from "./tasks.ts";
import { cwdOfProject, readProjectManifests } from "./projects.ts";
import { ensureAgentProjectLayer } from "./project-skeleton.ts";
import { guestOwnerPrincipals } from "./guest/session-ids.ts";
import { log } from "./logging.ts";
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { resolveHome } from "./home.ts";
import { createAgentTools, deliverBatchReceipts, settleBatchDelegateChildren, flushPendingReceipts, settleMarkersForFanout } from "./agent-tools.ts";
import { recordPendingReceipt, type PendingReceiptMarker } from "./receipt-ledger.ts";
import { createLifeOsWriteGuardExtension } from "./write-guard.ts";
import { sandboxedBashToolDefinition } from "./sandbox/wrap.ts";
import { createLifeOsToolGuardExtension } from "./tool-guard.ts";
import { userRoleOf } from "./guest/users.ts";
import { ALL_TOOL_NAMES, effectiveToolsOf, LIFEOS_TOOL_NAMES } from "./tool-policy.ts";
import { agentKindOf, readAgent } from "./agents.ts";
import { createLifeOsToolLoadoutExtension } from "./tool-loadout.ts";
import { peerSessionIdOf, toolResultImages, toStreamEvent, type StreamEvent } from "./stream-events.ts";
import { peerCallsOf } from "./peer-call.ts";
import { ROOM_SESSION_ENTRY } from "./rooms/session-entry.ts";
import { phaseOfStreamEvent, rowPatches } from "./row-patch.ts";
import { displayTitleOf } from "./row-activity.ts";
import { classifyFailure, type FailureKind } from "./failure.ts";
import { envRefsOf, envRefState, isCommandConfigValue } from "./env-refs.ts";
import { reloadEnvFromShellConfigs } from "./env-reload.ts";
import { decideRestoreModel, decideRestoreThinking } from "./model-follow.ts";
import type { ModelRef } from "./model-follow-types.ts";
// 事件总线独立成模块（events.ts）：写操作（agents/projects/任务）在**共享实现**里广播，
// 不再依赖调用方传 notify，也不再产生 agents → agent-host 的循环 import（2026-10-20）。
import { broadcast, isOnSession, publish, type AgentEvent } from "./events.ts";
import { sessionViewsOf, sessionViewsReady, type TurnOutcome } from "./session-views.ts";
import { dispatchPendingAfterTurn, dispatchQueuedItem, setQueueBudget, setQueueDispatcher } from "./queue-dispatch.ts";
import { clearQueued, enqueue, setQueueChangeListener } from "./session-queue.ts";
import { appendNotice, readNotices, setNoticeChangeListener, unreadCountOf } from "./notices.ts";
import { titleFromFirstMessage } from "./session-title.ts";
import {
  lastOriginOf, parseOrigin, speakerSection, TURN_ORIGIN_ENTRY, USER_ORIGIN, type TurnOrigin,
} from "./turn-origin.ts";
import { clearRunning, isFrozen, isRunning, markRunning, runningAll, runningOf, type RunSnapshot } from "./session-runtime.ts";
import { randomBytes } from "node:crypto";
import { readTurnVerdict, type TurnVerdict } from "./turn-verdict.ts";
export { broadcast } from "./events.ts";
export type { AgentEvent } from "./events.ts";
export type { RunSnapshot } from "./session-runtime.ts";

import { activeScopeOf, activeTaskIdOf, setSessionScope, type SessionScope } from "./session-scope.ts";
import { pauseScheduleWake, settleScheduleLaunchFailed, settleScheduleTurn } from "./schedule-settle.ts";
import { inviteRoleOf, readInvite as readGuestInvite } from "./guest/invites.ts";
import { DEFAULT_FEATURE_ID, readFeatureTitle } from "./feature.ts";
import { readTaskGroupId } from "./group.ts";

/**
 * 会话允许的工具集（D2/C3）：**落盘**，恢复时读回。
 *
 * 为什么必须落盘：`createHostedSession(..., toolNames)` 只在**创建**时生效；恢复路径原来不传 →
 * 缺省 `ALL_TOOL_NAMES`，于是"访客会话重启后拿到 bash/write"（reviewer C3 实测）。
 * 条目是 plain custom（不进模型上下文、不进界面消息），与 `lifeos_guest` / `lifeos_turn_origin` 同一手法。
 */
const ALLOWED_TOOLS_ENTRY = "lifeos_allowed_tools";
/*
 * 访客标记与"访客默认工具集"：**值**与 `src/guest/sessions.ts` 的 `GUEST_SESSION_ENTRY` / `GUEST_TOOL_NAMES` 相同，
 * 但这里不 import 它们 —— guest/sessions 依赖 agent-host，反向 import 会成环。
 * 一致性由 `test/guest-tools-persist.test.mjs` 断言（两处值漂了会红）。
 */
const GUEST_SESSION_MARKER = "lifeos_guest";
const GUEST_DEFAULT_TOOLS = ["read", "grep", "find", "ls"] as const;

/** 会话当前选中的 Task（自定义条目；不参与模型上下文）。存量兼容读，写侧用 session-scope。 */
const ACTIVE_TASK_ENTRY = "lifeos_active_task";

type HostedSession = Awaited<ReturnType<typeof createAgentSession>>["session"];
type ModelRuntimeInstance = Awaited<ReturnType<typeof ModelRuntime.create>>;
/**
 * 内存中的会话态。
 *
 * T0（2026-12-11）：曾有的 `taskId` 内存腿已删除——它与持久指针 `lifeos_active_scope`
 * 是「同一个事实两个写者」：跨 Agent 派活只写指针，内存腿只在 createSession/恢复/setSessionTask
 * 三条路径写，两边分叉且分叉无报错（reviewer 实测：指针 0003、守卫 0001）。
 * 现在「会话当前 Task」只有一个事实源（指针），读点统一走 `activeTaskIdOf()`。
 */
type SessionState = { session: HostedSession; modelRuntime: ModelRuntimeInstance };
type AgentState = {
  sessions: Map<string, SessionState>;
  /** 已创建但尚未落盘的会话（Pi 对无消息会话延迟写文件）——列表必须包含它们，否则“新建会话”隐身。 */
  pending: Map<string, { projectId: string; at: string; taskId?: string }>;
};

// 状态以「家 + agentId」为键：测试/引导切换 LIFEOS_HOME 后不串状态（同 id 会话可能存在于不同家）。
const agents = new Map<string, AgentState>();
const stateKey = (agentId: string) => `${resolveHome()}\u0000${agentId}`;

function stateOf(agentId: string): AgentState {
  const key = stateKey(agentId);
  const existing = agents.get(key);
  if (existing !== undefined) return existing;
  const created: AgentState = { sessions: new Map(), pending: new Map() };
  agents.set(key, created);
  return created;
}

/**
 * 全局快照（任务 0007）：跨 Agent 的运行中会话（带当前 turnId）、服务端未读、最近回合账本。
 * 必须与 subscribeBus 在同一个同步块里生成（HTTP 层保证），否则快照与缓冲会重复一条终态。
 */
/**
 * 跨 Agent 的三计数聚合（Task 0005 · P8-3）。
 *
 * 回答："每个 Agent 的每个项目，各有几个会话在跑 / 已正常结束 / 异常结束"。
 * 左侧助手列与项目行靠它显示数字——不点进去也要能看到。
 *
 * ## 为什么在服务端算（而不是把逐会话状态推给前端让它数）
 *
 * **计数规则只能有一处实现**。前端自己数就得重写"谁算在跑、谁算完成、谁算失败"，
 * 那是 C163 那个反例（同一事实多份表达）。服务端算完发数，前端只读 + 做减法（扣焦点会话）。
 *
 * ## 为什么不走四态（`rowActivityOf`）
 *
 * 四态是**为一个会话行挑"显示哪一个信号"**（running > failure > unread > idle，互斥）。
 * 而这里要的是**三个独立的计数** —— 它们不是互斥选择，是三个维度各数各的。
 * 尤其"正常结束"在四态里根本不存在：已读的完成态归 `idle`，与"从没跑过"无法区分。
 * 所以直接数 `lastState`，不经过四态。四态仍是**会话行**的唯一判据，职责不混。
 *
 * ## 为什么不会慢
 *
 * 两个事实源都是**索引**，不扫会话文件：
 *   · 正在跑 → `runningAll()` 内存，O(1)
 *   · 终态     → `sessionViewsOf().states()` 索引，实测 0.3ms
 * 对照：靠 sessionRowsOf 扫 69 个文件实测 156ms（全链路 532ms），差三个数量级。
 *
 * 只统计**项目归属已知**的会话：没有 projectId 的进不了项目行；但助手层仍然要计入，
 * 因此这类记录用空 projectId 归到助手层（前端按 `projectId === undefined` 处理）。
 */
/**
 * 一个 Agent × 项目的三个数量（Task 0005 · P8，2026-11-04 定稿）。
 *
 * 用户裁决：助手列与项目行各显示**三个徽标** ——
 *   ① `running` 正在跑（呼吸绿）
 *   ② `completed` 已正常结束（固定绿）
 *   ③ `failed` 异常结束（固定红）
 *
 * **三者都不看"已读"**。这是关键决定：徽标回答「发生过什么」，不回答「我看没看」。
 * 早期实现把 ② 做成 `unread`（只看未读），后果是用户点开一个完成的会话后数字从 6 掉到 5
 * —— 一个历史事实不该因为"我读过了"而消失。而 ③ 一直没看已读，两者行为不对称更难解释。
 * 「有没有新东西没看」是另一个信号，由会话行的绿点表达（那里才需要已读语义）。
 */
export type AgentProjectCount = {
  agentId: string;
  projectId?: string;
  running: number;
  unreadDone: number;
  unreadError: number;
};

/**
 * 一个 Agent × 项目的三个数量（用户 2026-11-04 最终裁决）。
 *
 * **未读只有一种概念**：一次回合结束了、用户还没看过。它有两个结果 ——
 * 正常结束（绿）与异常结束（红）。两者规则**完全相同**：看过就消失，不持久记录。
 *
 * 所以徽标回答的是「**有几件事要你看**」，不是「历史发生过几次」。
 * 会话行的点与这里的数字**永远同步**：点进去了，点和数字一起减。
 * （早期版本把两者拆开——数字不看已读、点看已读——用户反问"你会话红点取消，
 *  那我去哪儿找失败的？"那句话是对的：同一件事不能给两套规则。）
 */
/** 终态 → 聚合里的哪一格。`done`/`error` 之外（缺失）→ undefined，交给调用方决定不计。 */
function slotOf(lastState: "done" | "error" | undefined): "unreadDone" | "unreadError" | undefined {
  if (lastState === "done") return "unreadDone";
  if (lastState === "error") return "unreadError";
  return undefined;
}

/**
 * 一条会话**此刻**在聚合里占哪一格（Task 0005 · P8 补）。
 *
 * 删除时要告诉客户端"该减掉哪一格" —— 而这个判断必须与 `aggregateStatus()` **完全一致**，
 * 否则删完之后数字会对不上（删了一个未读，客户端减错格或没减）。
 * 所以两者共用同一套规则：在跑 > 未读（看是否已读）> 不计。
 */
export function aggregateSlotOf(agentId: string, sessionId: string): "running" | "unreadDone" | "unreadError" | undefined {
  if (isRunning(agentId, sessionId)) return "running";
  const item = sessionViewsOf().unread().find((u) => u.agentId === agentId && u.sessionId === sessionId);
  if (item === undefined) return undefined;
  return item.state === "error" ? "unreadError" : item.state === "done" ? "unreadDone" : undefined;
}

export function aggregateStatus(): AgentProjectCount[] {
  const buckets = new Map<string, AgentProjectCount>();
  const bucketOf = (agentId: string, projectId: string | undefined): AgentProjectCount => {
    const key = `${agentId}\u0000${projectId ?? ""}`;
    let entry = buckets.get(key);
    if (entry === undefined) {
      entry = { agentId, ...(projectId !== undefined && projectId !== "" ? { projectId } : {}), running: 0, unreadDone: 0, unreadError: 0 };
      buckets.set(key, entry);
    }
    return entry;
  };

  // ① 正在跑：运行注册表（内存），最即时
  const runningKeys = new Set<string>();
  for (const entry of runningAll()) {
    runningKeys.add(`${entry.agentId}\u0000${entry.sessionId}`);
    bucketOf(entry.agentId, entry.projectId).running += 1;
  }

  // ②③ 未读：**直接用 unread() 的结果**（它已经把"失败"与"成功"分别判过已读，
  // 所以"失败后被成功覆盖"的会话仍会以 error 出现 —— 用户实测要求的行为）。
  for (const item of sessionViewsOf().unread()) {
    const key = `${item.agentId}\u0000${item.sessionId}`;
    if (runningKeys.has(key)) continue;        // 在跑的不重复计（四态互斥）
    const slot = item.state === "error" ? "unreadError" : item.state === "done" ? "unreadDone" : undefined;
    if (slot === undefined) continue;          // 不知道它怎么结束的，就不编一个
    bucketOf(item.agentId, item.projectId)[slot] += 1;
  }
  return [...buckets.values()].filter((entry) => entry.running + entry.unreadDone + entry.unreadError > 0);
}

export function globalSnapshot(): {
  running: Array<RunSnapshot & { agentId: string; turnId?: string }>;
  unread: Array<{ agentId: string; sessionId: string; completedAt: string }>;
  turns: Array<TurnRecord & { agentId: string }>;
  /** 跨 Agent 的数量聚合：左侧助手列与项目行直接吃它，不再前端自己数（P8-3）。 */
  aggregate: AgentProjectCount[];
} {
  const running = runningAll().map((entry) => {
    const record = turnLedger.get(`${entry.agentId}\u0000${entry.sessionId}`);
    return record !== undefined && record.state === "running"
      ? { ...entry, turnId: record.turnId }
      : entry;
  });
  // unread 只取一次：这既是快照字段，也是前端判"未读"的唯一来源（不再被 aggregate 顺手算第二遍）
  const unread = sessionViewsOf().unread();
  return { running, unread, turns: turnSnapshotAll(), aggregate: aggregateStatus() };
}

// 装配常量（2026-10-18/19 用户拍板）：工具**显式钉死**，不依赖 Pi 的隐式默认——
// 8 个内置 + 10 个 Life OS 自有工具（agent、task、project、memory；见 src/agent-tools.ts）。
// 注意：createAgentSession 的 tools 是**白名单**（只允许列出的工具启用），新工具必须写进来。
/** 全部工具名（allowlist）。**导出**：写入守卫的 wiring 测试要盯住它（`test/write-guard-wiring.test.mjs` W4）。 */
export { ALL_TOOL_NAMES, LIFEOS_TOOL_NAMES } from "./tool-policy.ts";

type CreateOptions = NonNullable<Parameters<typeof createAgentSession>[0]>;
type ThinkingOption = NonNullable<CreateOptions["thinkingLevel"]>;
type ModelOption = NonNullable<CreateOptions["model"]>;

/**
 * 资源加载器（装配点）：
 * - **显式关闭 Pi 的上下文文件**（`noContextFiles: true`）：Pi 默认会把 cwd **及其所有父目录**的
 *   `AGENTS.md`/`CLAUDE.md` 读进 `<project_context>` 区——"向上继承父目录规范"不是我们的设计（2026-10-18 用户确认），
 *   所以我们关掉它；要项目规范时走我们自己的通道：`agents/<id>/projects/<pid>/AGENTS.md` → harness 区（有出处、可反查）。
 * - 方案 E 的内联 extension：preamble 换 identity + 回填 Pi 的 tools/rules + 独立 harness 区。
 */
export async function createHostedResourceLoader(input: {
  cwd: string; configDir: string; settingsManager: SettingsManager; parts: Awaited<ReturnType<typeof buildPromptParts>>;
  /** 每次 run 重新装配（用于会话中途切换 Task）；不传则用固定 parts。 */
  getParts?: () => Promise<Awaited<ReturnType<typeof buildPromptParts>>>;
  /** 写入守卫的作用域与「当前 Task」来源（Task 0004 · P4）；不传则不挂守卫（离线测试用）。 */
  writeGuard?: { agentId: string; projectId: string; getTaskId: () => string | undefined; getFeatureId?: () => string | undefined };
  /** 本会话的 Agent id（工具权限兜底要用，Task 0072）。 */
  agentId?: string;
}): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: input.configDir,
    settingsManager: input.settingsManager,
    noContextFiles: true,
    extensionFactories: [
      createLifeOsPromptExtension(input.getParts ?? input.parts),
      createLifeOsImageBudgetExtension(),
      createLifeOsReadPathExtension(),
      // 工具权限兜底（Task 0072）：每轮对齐 active set，兜住重启恢复/手工改配置/写侧漏推送
      ...(input.agentId !== undefined ? [createLifeOsToolLoadoutExtension(input.agentId)] : []),
      // 写入守卫（Task 0004 · P4 · L2）：Agent 的 write/edit/bash 只能落在**当前 Task 的工作区**里。
      // 挂在这里而不是文件系统层：`git merge` 不经过工具层 → "合并写入主区"自动合法，条文才落得下去。
      ...(input.writeGuard !== undefined ? [createLifeOsWriteGuardExtension(input.writeGuard)] : []),
      // 身份级工具守卫（R3-P1 · Task 0049）：按本会话当前 turn origin 降权 + 会话文件程序专属。
      // 无条件挂：它不需要任何外部作用域（origin/房标记都从 `ctx.sessionManager` 现读），
      // 少挂一处就是一次真实的洞（房间公屏会话全工具，`bash cat` 就能读出别人的会话）。
      createLifeOsToolGuardExtension(input.agentId),
    ],
  });
  await loader.reload();
  return loader;
}

/**
 * 统一创建 Agent 会话（装配层，事实见 .lifeos/projects/lifeos/knowledge/architecture/agent.md §9.4）：
 * - agentDir = ~/.lifeos/config（Pi 由此读 models.json/auth.json/settings.json——界面里配的模型才真正生效）；
 * - customPrompt = agent.json 基本信息一行 + identity（替换 Pi 默认“编码 agent”前言）+ harness 独立区；Pi 的 tools/rules 原样回填；
 * - tools = 全部 8 个内置工具（显式，不随隐式默认漂移）；Pi 的上下文文件读取已关闭（见 createHostedResourceLoader）；
 * - 新建会话：按优先级 A 显式选模型；恢复会话：不传 model，尊重会话内 model_change。
 */
async function createHostedSession(
  agentId: string,
  sessionManager: ReturnType<typeof SessionManager.create>,
  mode: "new" | "restored",
  taskId?: string,
  toolNames?: readonly string[],
): Promise<{ session: SessionState["session"]; modelRuntime: ModelRuntimeInstance; modelLabel: string | undefined }> {
  const cwd = sessionManager.getCwd();
  const configDir = join(resolveHome(), "config");
  // 模型凭据/清单默认走本家目录；开发实例可用路径级覆盖指向真实配置（只读路径，不复制凭据）。
  const modelRuntime = await ModelRuntime.create({
    authPath: process.env.LIFEOS_AUTH_PATH?.trim() || join(configDir, "auth.json"),
    modelsPath: process.env.LIFEOS_MODELS_PATH?.trim() || join(configDir, "models.json"),
  });
  const settingsManager = SettingsManager.create(cwd, configDir);

  const projectId = projectOfSessionDir(sessionManager.getSessionDir());
  const parts = await buildPromptParts(agentId, projectId, taskId);
  // Task 在会话中途可切换：每次 run 从会话的最后一条 active_task 条目重新装配，而不是把 task.md 固定死在创建时。
  // 身份同理（Task 0014 · D8′）：每轮从最新的 `lifeos_turn_origin` 重算，不把上一轮的身份漏到这一轮。
  const getParts = async (): Promise<Awaited<ReturnType<typeof buildPromptParts>>> => {
    const scope = activeScopeOf(sessionManager, projectId);
    const origin = currentOriginOf(sessionManager);
    /*
     * 定时任务轮（T4 · v10 §9 读点 1）：装配按**被调度的 Task**，不是会话指针。
     * 只认严格的 `kind === "schedule"` —— `batch` origin 没有 task 字段（读它会拿到 undefined 再拼出坏路径），
     * 其余四种（user/guest/agent）继续读指针（同一会话的普通轮行为不变）。
     */
    const scheduled = origin?.kind === "schedule" ? origin.task : undefined;
    const currentTaskId = scheduled !== undefined
      ? scheduled.taskId
      : scope.taskId !== "" ? scope.taskId : activeTaskOf(sessionManager) ?? taskId;
    const base = await buildPromptParts(
      agentId,
      scheduled !== undefined ? scheduled.projectId : projectId,
      currentTaskId,
      scheduled !== undefined ? scheduled.featureId : scope.featureId,
    );
    /*
     * 访客轮要带上**这个访客的角色**（W6）：身份段的措辞随角色变，
     * viewer 说"不能写"、editor 说"可以写（限授权目录）"—— 不能一律说"只读"。
     * 角色来源与工具下发同源（邀请码的 role），读不到就按 viewer 说（最保守）。
     */
    const role = origin?.kind === "guest" ? userRoleOf(origin.userId) : undefined;
    return {
      ...base,
      ...(origin !== undefined ? { speakerSection: speakerSection(origin, role !== undefined ? { role } : {}) } : {}),
    };
  };
  const resourceLoader = await createHostedResourceLoader({
    cwd, configDir, settingsManager, parts, getParts, agentId,
    // 当前 Task 必须**实时读**：会话可以中途切 Task；创建时取一次会永久滞后（与 customTools 同一口径）。
    // T0：读点唯一来源 = 会话指针（与 getFeatureId 同一手法）。跨 Agent 派活只写指针也能立刻生效。
    // T4（v10 §9）：定时轮按 origin.task 读——唤醒轮要能写**被调度 Task** 的文档，
    // 而 `sessionMeta.activeTaskId`（界面头部）继续读指针（用户看到的是他自己停在哪，不是定时任务的 Task）。
    writeGuard: {
      agentId, projectId,
      getTaskId: () => {
        const origin = currentOriginOf(sessionManager);
        if (origin?.kind === "schedule") return origin.task.taskId;
        return activeTaskIdOf(sessionManager, projectId) ?? activeTaskOf(sessionManager);
      },
      // 同号 Task 消歧（Task 0066）：守卫要按**会话自己的 feature** 解析"本 Task"，否则取错文档根。
      getFeatureId: () => {
        const origin = currentOriginOf(sessionManager);
        if (origin?.kind === "schedule") return origin.task.featureId;
        return activeScopeOf(sessionManager, projectId).featureId;
      },
    },
  });

  const resolution = await resolveModelChoice(agentId);
  let model: ModelOption | undefined;
  let thinkingLevel: ThinkingOption | undefined;
  let modelLabel: string | undefined;
  if (mode === "new" && resolution !== undefined) {
    const found = modelRuntime.getModel(resolution.choice.defaultProvider, resolution.choice.defaultModel);
    if (found !== undefined) {
      model = found;
      const sourceLabel = resolution.source === "agent" ? "Agent 个人配置"
        : resolution.source === "settings" ? "系统 settings" : "模型清单默认";
      modelLabel = `${resolution.choice.defaultProvider}/${resolution.choice.defaultModel}（来源 ${sourceLabel}）`;
      if (resolution.choice.defaultThinkingLevel !== undefined) {
        thinkingLevel = resolution.choice.defaultThinkingLevel as ThinkingOption;
      }
    }
  }

  const { session } = await createAgentSession({
    sessionManager,
    cwd,
    agentDir: configDir,
    modelRuntime,
    settingsManager,
    resourceLoader,
    // 会话级白名单（缺省 = 全部）：访客会话由 `createSession(…, toolNames)` 收窄到只读四件。
    tools: [...(toolNames ?? ALL_TOOL_NAMES)],
    // 工具绑定会话上下文（谁 / 哪个项目），模型不用传：agentId + projectId 都从会话自身推导
    customTools: [
      // 0068 · P2：bash 换成"沙箱里的 bash"（同名的 custom tool 覆盖内置定义）。
      // 平台不支持时返回 undefined（已 warn），退化为内置 bash —— 与 channels.sandbox=planned 同一口径。
      ...(sandboxedBashToolDefinition(cwd, { agentId }) !== undefined ? [sandboxedBashToolDefinition(cwd, { agentId })!] : []),
      ...createAgentTools({
      agentId,
      projectId,
      // 会话 id：稳定，创建后不变（send 的完成回流要知道"回流到哪"）
      sessionId: sessionManager.getSessionId(),
      // 当前 Task 必须**实时读**：会话可以中途切 Task（/task、lifeos_task_enter），
      // 在创建时取一次会永久滞后。用 getter 每次调用现读（Task 0015 · T1 的 lane 维度）。
      // T0：读点唯一来源 = 会话指针（`activeTaskIdOf`），内存腿已删。
      // T4（v10 §9）：定时轮按 origin.task（ask_list 的 lane 与写守卫同源）。
      get taskId(): string | undefined {
        const origin = currentOriginOf(sessionManager);
        if (origin?.kind === "schedule") return origin.task.taskId;
        return activeTaskIdOf(sessionManager, projectId) ?? activeTaskOf(sessionManager);
      },
      // 当前 Task 的 feature（定时 T5）：`schedule.task` 是三元组。与 taskId **同一来源**——
      // 定时轮按 origin（否则同号 Task 消歧会拿到会话指针的 feature，与 taskId 分叉）；其余轮读指针。
      get featureId(): string | undefined {
        const origin = currentOriginOf(sessionManager);
        if (origin?.kind === "schedule") return origin.task.featureId;
        return activeScopeOf(sessionManager, projectId).featureId;
      },
      // 本会话的条目写入器（Task 0034 · P1 · P0-1）：ask/send 要用它落 `lifeos_peer_call`，
      // 否则刷新/切回后运行中的那条 ask 读不到句柄。
      sessionEntries: sessionManager,
      // 建 Task 即进入它：会话指针指向新 Task（下一轮装配读取），与用户在界面里 /task 切换是同一件事
      // 进入即切换（协议 §7）：写会话指针，下一轮装配生效；校验与写指针共用 setSessionTask
      onEnterTask: async (taskId, featureId) => {
        // featureId 必须穿下来：同号 Task 只靠 id 会 task_ambiguous（Task 0074）
        const result = await setSessionTask(agentId, sessionManager.getSessionId(), taskId, featureId);
        if (!result.ok) {
          throw new Error(`无法进入 Task ${taskId}${featureId === undefined ? "" : `（feature ${featureId}）`}：${result.reason}`);
        }
      },
      }),
    ],
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  });
  /*
   * 工具权限（Task 0072）： 是 Pi 的 **allowlist**（只注册列出的工具），
   * 而「这个 Agent 能不能用」由策略表 + tools.granted/denied 决定 → 用 active set 表达。
   * 注册全部、只激活有效集：这样授予/收回只是 active set 变化，不重建会话。
   */
  {
    const record = await readAgent(agentId).catch(() => undefined);
    const registered = new Set(ALL_TOOL_NAMES);
    const wanted = effectiveToolsOf(record ?? { id: agentId }).filter((name) => registered.has(name));
    session.setActiveToolsByName(wanted);
  }
  if (mode !== "new") {
    await adoptAgentDefault(session, sessionManager, modelRuntime, agentId);
  } else {
    // 新建会话（Task 0017）：Pi 拿不到指定模型的凭据时会**静默**换成另一个有凭据的模型
    // （pi/packages/coding-agent/src/core/sdk.ts:224-249 的 findInitialModel）。
    // 我们传了 model 却没得到它，说明用户选的那个用不了——必须当场报错，
    // 否则用户看到的界面与实际请求会分叉。
    if (model !== undefined) {
      const actual = session.model;
      if (actual === undefined || actual.provider !== model.provider || actual.id !== model.id) {
        await session.abort().catch(() => undefined);
        const detail = describeModelUnavailable(model, await readProvidersConfig());
        throw new Error(formatModelUnavailable(model, detail));
      }
    }
  }
  return { session, modelRuntime, modelLabel };
}

/** 从会话目录反推 projectId：…/agents/<id>/projects/<pid>/sessions → <pid>。 */
function projectOfSessionDir(dir: string): string {
  const marker = `${sep}projects${sep}`;
  const index = dir.lastIndexOf(marker);
  if (index === -1) return "workspace";
  return dir.slice(index + marker.length).split(sep)[0] ?? "workspace";
}

/** 会话物理落在所属 project 的 sessions/ 下（协议 §12.1 结构即事实；默认 workspace）。 */
export function sessionDir(agentId: string, projectId = "workspace"): string {
  return join(resolveHome(), "agents", agentId, "projects", projectId, "sessions");
}

/** 读会话原始条目（会话历史的事实源）：文件里的 session 头 + 每条 append-only 条目，不做任何投影/裁剪。 */
export async function readSessionEntries(agentId: string, sessionId: string): Promise<{
  header: Record<string, unknown>;
  entries: Array<Record<string, unknown>>;
} | undefined> {
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return undefined;
  const text = await readFile(found.path, "utf8");
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const parsed: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try { parsed.push(JSON.parse(line) as Record<string, unknown>); } catch { /* 坏行跳过（如实跳过，不补造） */ }
  }
  const header = parsed[0]?.type === "session" ? parsed[0] : undefined;
  if (header === undefined) return undefined;
  return { header, entries: parsed.slice(1) };
}

/** 跨 project 定位会话文件（会话可能在任一已绑定项目的 sessions/ 里）。 */
export async function findSessionFile(agentId: string, sessionId: string): Promise<{ path: string; dir: string } | undefined> {
  const root = join(resolveHome(), "agents", agentId, "projects");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  /* 同 sessionId 可能有多份文件（Pi 轮转/中断残留）：readdir 顺序不保证，
   * 必须选 mtime 最新的（主文件）——选错空文件会把整个会话读成空/旧内容
   * （0058 · 用户实测：fd 0002 的消息全在 123Z 主文件，151Z 空文件被 readdir 顺序选中时前端只显示到旧消息）。 */
  let best: { path: string; dir: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name, "sessions");
    const candidates = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(`_${sessionId}.jsonl`));
    for (const name of candidates) {
      const full = join(dir, name);
      const mtimeMs = statSync(full).mtimeMs;
      if (best === undefined || mtimeMs > best.mtimeMs) best = { path: full, dir, mtimeMs };
    }
  }
  return best === undefined ? undefined : { path: best.path, dir: best.dir };
}

/** 旧 URL 的 uuid 可能已被懒迁移成可读目录：入口先解析到当前绑定 id（会话/任务不能落旧目录）。 */
async function canonicalProjectId(agentId: string, projectId: string): Promise<string> {
  if (projectId === "workspace") return projectId;
  const manifests = await readProjectManifests(agentId);
  if (manifests.has(projectId)) return projectId;
  for (const manifest of manifests.values()) if (manifest.legacyId === projectId) return manifest.id;
  return projectId;
}

/**
 * 新建会话到指定 project（cwd 由调用方按项目定：workspace=~/.lifeos，外部=项目 path）。
 *
 * `toolNames` 是**会话级**工具白名单（场景一 M2a：访客会话只给 `read/grep/find/ls`）。
 * 缺省 = `ALL_TOOL_NAMES`（普通会话行为不变）；它只影响这一条会话，不动全局工具集。
 *
 * `scope`（T4 · v10 §4）：调用方已经知道新会话该落在哪个 feature/task 时传它——
 * 定时任务的 `{kind:"new"}` 首次唤醒必须落**被调度的 Task**，而不是默认的 `f-default/默认 task`。
 * 不传 = 与改动前逐字一致（旧调用方零改动）；传了但校验不过 → throw（会话建了但指针没落对是静默错误，不能吞）。
 */
/**
 * 人的会话 scope 占位 Task id（Task 0010 · docs/07 §2）：**只是指针**（`f-default` + `0001`），
 * 不物化 `tasks/`；`taskIndexOf` 对 human 也不查盘——两处同一判据（实体 kind）。
 */
const HUMAN_SCOPE_TASK_ID = "0001";

export async function createSession(
  agentId: string,
  cwd: string,
  projectIdInput = "workspace",
  toolNames?: readonly string[],
  scope?: Pick<SessionScope, "featureId" | "taskId">,
): Promise<string> {
  const projectId = await canonicalProjectId(agentId, projectIdInput);
  if (projectId === "workspace") {
    // 内置 workspace 兜底注册（每个 Agent 天然有默认 project，agent.md §5.6）；外部项目 manifest 在共用层，不在此处理。
    await ensureAgentProjectLayer(join(resolveHome(), "agents", agentId, "projects", "workspace"));
  }
  // 默认 Task（协议 §6.1）：每个 **Agent** × 项目一个。分片不在这里建：只有真正发起对话（每轮）才按当天日期建。
  // 传了 scope 时仍调用：它幂等，且默认 Task 的登记/骨架也要齐（不因定时任务绕过结构）。
  /*
   * Task 0010（docs/06 §7.2 ②）：**人**不建 daily Task——人的会话只需要 scope 指针（f-default + 占位 id），
   * 不需要一个 `tasks/0001-default/` 的目录骨架。判据是实体 kind（不是调用方），所有建会话入口一致。
   */
  const ownerAgent = await readAgent(agentId).catch(() => undefined);
  const isHumanOwner = ownerAgent !== undefined && agentKindOf(ownerAgent) === "human";
  const task = isHumanOwner ? undefined : await ensureDefaultTask({ agentId, projectId });
  const initialTaskId = scope?.taskId ?? task?.id ?? HUMAN_SCOPE_TASK_ID;
  const manager = SessionManager.create(cwd, sessionDir(agentId, projectId));
  // 落盘工具集（C3）：恢复时靠它还原，而不是靠"创建时传没传"。
  if (toolNames !== undefined) {
    manager.appendCustomEntry(ALLOWED_TOOLS_ENTRY, { tools: [...toolNames] });
  }
  const { session, modelRuntime, modelLabel } = await createHostedSession(agentId, manager, "new", initialTaskId, toolNames);
  const sessionId = manager.getSessionId();
  // 持久化 scope（协议 §3.7）：默认落到 f-default + 默认 task；一条原子写。
  // 校验：默认 task 豁免 tasks[] 登记，validateScope 对 f-default 直接放行。
  const written = await setSessionScope(manager, {
    projectId, featureId: scope?.featureId ?? DEFAULT_FEATURE_ID, taskId: initialTaskId,
  }, agentId);
  if (!written.ok && scope !== undefined) {
    // 显式传了 scope 却没落上：会话已建、指针却没对准——后续装配/写守卫会落到错的 Task（静默错误）。
    throw new Error(`新建会话的 scope 落盘失败：${written.message}`);
  }
  if (modelLabel !== undefined) console.log(`[assembly] 新建会话 ${sessionId} · 模型 ${modelLabel} · Task ${initialTaskId}`);
  // T0：内存腿已删。createSession 之前已写指针（上面 setSessionScope），读点从指针现读。
  stateOf(agentId).sessions.set(sessionId, { session, modelRuntime });
  stateOf(agentId).pending.set(sessionId, { projectId, at: new Date().toISOString(), taskId: initialTaskId });
  return sessionId;
}

/**
 * 内存会话的房间归属（lifeos_room custom entry 的 roomId；非房间会话/形状不对 → undefined，不猜）。
 * 列表合并（pendingSessions）与回合事件下发（runTurn 的 turn/done）共用这一个实现 —— backend 2.7。
 */
function roomIdOfSessionState(state: SessionState): string | undefined {
  for (const entry of state.session.sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === ROOM_SESSION_ENTRY
      && typeof (entry.data as { roomId?: unknown } | undefined)?.roomId === "string"
      && (entry.data as { roomId: string }).roomId !== "") {
      return (entry.data as { roomId: string }).roomId;
    }
  }
  return undefined;
}

/**
 * 待落盘会话清单（供列表合并；含展示名，改名在未落盘阶段也不丢）。
 *
 * 任务 0005：**同时给出内存里的消息角色计数**。为什么需要：
 * 会话文件还没落盘时，若只给名字，行对象里的 `counts` 只能是 0 ——
 * 而标题明明已经有了（首条消息已发出），用户看到的就是"有标题、0 条消息"的自相矛盾
 * （2026-11-03 在开发实例实测到）。这里用与落盘后**同一个** `messagesOf()` 取数，不另写一套。
 */
export function pendingSessions(
  agentId: string,
): Array<{ sessionId: string; projectId: string; at: string; taskId?: string; name?: string; counts?: { user: number; assistant: number; toolResult: number; system: number }; roomId?: string }> {
  const state = stateOf(agentId);
  return [...state.pending.entries()].map(([sessionId, meta]) => {
    const session = state.sessions.get(sessionId);
    const name = session?.session.sessionManager.getSessionName();
    const counts = session === undefined ? undefined : countsOfMessages(session);
    // 房间标记（R1-B4）：从内存会话的 custom entry 读（与落盘文件是同一个 sessionManager 的同一份状态）。
    const roomId = session !== undefined ? roomIdOfSessionState(session) : undefined;
    return {
      sessionId, ...meta,
      ...(name !== undefined && name !== "" ? { name } : {}),
      ...(counts !== undefined ? { counts } : {}),
      ...(roomId !== undefined ? { roomId } : {}),
    };
  });
}

/** 内存会话的消息角色计数（与落盘扫描同一口径：只数 message 条目，按 role 归类）。 */
function countsOfMessages(state: SessionState): { user: number; assistant: number; toolResult: number; system: number } {
  const counts = { user: 0, assistant: 0, toolResult: 0, system: 0 };
  for (const message of displayMessagesOf(state)) {
    if (message.role === "user") counts.user += 1;
    else if (message.role === "assistant") counts.assistant += 1;
    else if (message.role === "toolResult") counts.toolResult += 1;
    else if (message.role === "system") counts.system += 1;
  }
  return counts;
}

/** 内存态会话的 cwd（刚创建还没落盘时是唯一来源）。 */
export function sessionCwd(agentId: string, sessionId: string): string | undefined {
  return stateOf(agentId).sessions.get(sessionId)?.session.sessionManager.getCwd();
}

/**
 * 这条会话的工具根（cwd）—— **唯一实现**。
 *
 * 判据与 `cwdOfProject()` 同一套：会话落在哪个 project 由**文件位置**决定（`projectIdOfSession`），
 * 那个 project 的 cwd 由它自己的身份决定。
 *
 * 算不出来时返回 `undefined`，**不猜家目录** —— 猜错的代价是"Agent 在错的目录里读写用户文件"
 * （reviewer 0005 · P7-c 的 P1-N1）。调用方应当改用 `cwdForSession()`（四步：项目身份 → 会话头 →
 * 内存态 → 家目录）；**别把 `undefined` 交给 Pi** —— 那会让头 cwd 为空的会话落到 `process.cwd()`。
 */
export async function resolveSessionCwd(agentId: string, sessionId: string): Promise<string | undefined> {
  const pid = await projectIdOfSession(agentId, sessionId);
  if (pid === undefined) return undefined;
  const verdict = await cwdOfProject(agentId, pid);
  return verdict.ok ? verdict.cwd : undefined;
}

/**
 * 会话文件**头**里的 cwd（原样返回；出厂预置那类会话写的是空串）。
 *
 * 为什么需要它：项目身份算不出 cwd 时，唯一的事实来源就是这条会话**当时真的用过**哪个目录
 * （reviewer 0005 · P7-c r3 的 P1-N3：那时 Pi 的 `SessionManager.open(path, dir, undefined)`
 * 会读头 —— 头里是空串时它会退到 `process.cwd()`，等于把工具根交给"后端从哪个目录启动"）。
 *
 * 只读前 64KB：我们自己的会话文件头永远是**第一行**。
 */
const SESSION_HEADER_SCAN_BYTES = 64 * 1024;

export async function sessionHeaderCwdOf(agentId: string, sessionId: string): Promise<string | undefined> {
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return undefined;
  const handle = await open(found.path, "r").catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(SESSION_HEADER_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (line.trim() === "") continue;
      let entry: { type?: unknown; cwd?: unknown };
      try { entry = JSON.parse(line) as { type?: unknown; cwd?: unknown }; } catch { return undefined; }
      if (entry.type !== "session") return undefined;
      return typeof entry.cwd === "string" ? entry.cwd : undefined;
    }
    return undefined;
  } finally { await handle.close(); }
}

/**
 * 这条会话的 cwd：**项目身份 → 会话头 → 内存态 → 家目录**，四步都是确定值，永不落到 `process.cwd()`。
 *
 * ## 为什么要分四步（reviewer 0005 · P7-c r3 的 P1-N3）
 *
 * 上一版写的是 `resolveSessionCwd() ?? sessionCwd() ?? resolveHome()`，头注却说"这是读路径的兜底、
 * 不参与决定工具根"—— **那句话是假的**：HTTP 发消息那条路由就是用它 `getSession()` 装会话的，
 * 而 `runTurn` 用的正是内存里那条会话的 cwd。两条错法：
 * - 身份残缺时 `resolveSessionCwd()` 返回 `undefined` → 旧代码兜到了**家目录**；
 * - 什么都不给、让 Pi 自己读头 → 头里 `cwd` 为空串时 Pi 退到 `process.cwd()`（后端启动目录）。
 *
 * 所以这里把每步都写出来，且**最后一步兜到一个确定值**（家目录），不让任何一条路落到启动目录：
 * 1. 项目身份给出 cwd（正常路径，`workspace` 也是这一步 → 家目录）；
 * 2. 身份残缺 → **会话文件头里的 cwd**（那是"当时真的用过哪个目录"的事实）；
 * 3. 还没落盘（新建、内存里才有）→ 内存态（`sessionCwd`）；
 * 4. 会话头 cwd 为空串（**只有出厂预置的欢迎会话**，模板里写的就是 `""`）→ 家目录。
 *
 * 第 4 步是**显式的一条**，不是"应该不会发生"：预置会话在 `workspace` 项目里，而第 1 步
 * 就能给出家目录，所以真实数据里第 4 步实际上走不到 —— 但写出来才能在下次改动时不被静默改错。
 */
export async function cwdForSession(agentId: string, sessionId: string): Promise<string> {
  const info = await cwdInfoOf(agentId, sessionId);
  return info.cwd;
}

/**
c * cwd 的**来源**（Task 0011）：`task-worktree` / `session-header` / `process-fallback`。
 *
 * 为什么必须可见：上一版是多级回落，落到最后一档（启动目录/家目录）**没有任何信号**——
 * 0082 的定位里我读了 4 份 profile 全对不上，就是因为在查一份"未被采用"的 profile。
 * 落到 `process-fallback` 一律 **warn**：那是“没算出来”，不是“算出来就是家目录”。
 */
export type CwdSource = "task-worktree" | "project" | "session-header" | "process-fallback";

export async function cwdInfoOf(agentId: string, sessionId: string): Promise<{ cwd: string; source: CwdSource }> {
  // ① 本 Task 工作区（有指针且真的存在）
  const loaded = stateOf(agentId).sessions.get(sessionId);
  if (loaded !== undefined) {
    try {
      const scope = activeScopeOf(loaded.session.sessionManager, projectIdOf(loaded));
      if (scope.taskId !== undefined && scope.taskId !== "") {
        const taskDir = await resolveTaskDir({ agentId, projectId: scope.projectId }, scope.taskId, scope.featureId);
        if (taskDir !== undefined) {
          /*
           * 只有**真有工作区**的 Task 才改 cwd/写根（`repo/` 或 `home/` 存在）。
           * 默认 Task（`0001-default`）只有骨架、没有工作区，它不是“在哪个目录干活”的答案——
           * 否则所有普通会话的 cwd 都会变成 task 目录（既有契约：外部项目 = manifest.path）。
           */
          const repo = join(taskDir, "repo");
          const homeWt = join(taskDir, "home");
          const worktree = existsSync(repo) ? repo : existsSync(homeWt) ? homeWt : undefined;
          if (worktree !== undefined) return { cwd: worktree, source: "task-worktree" };
        }
      }
    } catch { /* 下面继续回落（不把异常当“算出来了”） */ }
  }
  // ② 项目身份（既有契约：外部项目 = manifest.path，workspace = 家目录）——**保持它在会话头之前**，
  //    否则“会话头里的旧目录”会盖过项目当前的真实目录（既有用例：与后端启动目录无关）。
  const fromProject = await resolveSessionCwd(agentId, sessionId).catch(() => undefined);
  if (fromProject !== undefined) return { cwd: fromProject, source: "project" };
  // ③ 会话头里的 cwd（“当时真的用过哪个目录”的事实）
  const header = await sessionHeaderCwdOf(agentId, sessionId).catch(() => undefined);
  if (header !== undefined && header !== "") return { cwd: header, source: "session-header" };
  // ④ 回落：显式标出来 + warn（这是“没算出来”，不是正常路径）
  void log.warn("agent-host", "cwdInfo", "会话 cwd 落到 process-fallback（未能解析出项目/Task/会话头）", {
    agentId, sessionId,
  });
  return { cwd: sessionCwd(agentId, sessionId) ?? resolveHome(), source: "process-fallback" };
}

/** 内存态里这条会话属于哪个项目（没落盘时用 pending；已加载时用会话目录）。 */
function projectIdOf(loaded: { session: { sessionManager: { getSessionDir(): string } } }): string {
  return projectOfSessionDir(loaded.session.sessionManager.getSessionDir()) ?? "workspace";
}

/** 会话所属项目：由会话文件所在目录决定（`agents/<id>/projects/<pid>/sessions/*.jsonl`）—— 文件位置即事实。 */
export async function projectIdOfSession(agentId: string, sessionId: string): Promise<string | undefined> {
  // 先看内存：**新会话还没落盘时**（Pi 要等助手回复才写文件），`findSessionFile` 找不到它，
  // 于是补丁/事件会缺 `projectId` —— 前端就不知道该把这个数字加到哪一个项目行上。
  // 实测症状：新会话开跑，助手行有「正在跑 1」但项目行没有。
  const pending = stateOf(agentId).pending.get(sessionId);
  if (pending !== undefined) return pending.projectId;
  const found = await findSessionFile(agentId, sessionId);
  return found === undefined ? undefined : projectOfSessionDir(found.dir);
}


/* ============================================================
   批注（Task 0003 · P5）
   ------------------------------------------------------------
   存储：会话 custom entry（第 5 种，与 lifeos_active_task / lifeos_model_override /
   lifeos_thinking_override / lifeos_peer 同族），`appendCustomEntry` 追加写。

   为什么是"事件流"而不是"快照"：与 Pi 自己的落盘方式一致（只落变化）；
   追加写不破坏已有条目（`peer.ts` 注释写明这一点）。

   为什么 ui（展开/钉住/拖动偏移）不落盘：那是"当下正在看"的状态，
   刷新后按默认（展开、未钉住、默认位置）摆更干净。存了反而会"框漂在奇怪的位置"。
   ============================================================ */

export const ANNOTATION_ENTRY = "lifeos_annotation";

/**
 * 一条批注（服务端视角：只关心落盘的字段，ui 是纯前端展示态）。
 *
 * **生命周期**（2026-11-04 用户定案）：`pending` → 发送成功 → `consumed`。
 * 状态**跟着记录走、不跟内容走**——用户重新编辑会产生一条**新记录**，
 * 即使文字与旧记录一模一样，它也是 `pending`，必须能再发。
 */
export type StoredAnnotation = {
  id: string;
  author: { kind: "user" | "agent"; id: string };
  messageId: string;
  blockIndex: number;
  start: number;
  end: number;
  quote: string;
  marks: string[];
  note: string;
  /**
   * 已被哪一轮消费（= 该轮**用户消息**的 messageId）。`undefined` = 待发送。
   *
   * 为什么锚在"用户消息"而不是 `turnId`：`turnId` 只活在内存账本里
   * （`turnLedger`，每会话一条、后端重启即丢），历史消息上根本没有它。
   * 用户消息 id 已落盘、全局唯一、永不变，且"一轮"本来就按用户消息切分（`turn-group.ts`）。
   */
  consumedBy?: string;
  /**
   * 被哪条新记录取代（新版本的 id）。`undefined` = 它是最新版本。
   *
   * 编辑已发送的批注 = **产生一条新记录**，旧记录留在这里做历史——
   * 已发出的消息不能改，必须留得下"Agent 当初收到的是什么"。
   */
  supersededBy?: string;
};

export type AnnotationOp = "add" | "update" | "remove" | "consume";

/** 读会话里的批注：按顺序重放 op，得到当前集合。
 *  坏条目（字段缺失/类型不对）**跳过**，不拖垮整个会话——批注丢失可接受，会话读不出来不可接受。 */
export function annotationsOf(manager: ReturnType<typeof SessionManager.open>): StoredAnnotation[] {
  const byId = new Map<string, StoredAnnotation>();
  const order: string[] = [];
  for (const entry of manager.getBranch()) {
    if (entry?.type !== "custom" || entry.customType !== ANNOTATION_ENTRY) continue;
    // 三种事件形状：add/update/remove 带 `annotation`；consume 带 `ids` + `consumedBy`
    const data = entry.data as { op?: unknown; annotation?: unknown; ids?: unknown; consumedBy?: unknown } | undefined;
    const op = data?.op;

    // 批量消费：一条事件把 N 条 pending 标成已发送。
    // **必须在 `annotation` 的校验之前**——consume 事件只带 `ids`，没有 `annotation`，
    // 走下面那个守卫会被当成坏条目直接跳过（这条分支就是这样被自己测出来的）。
    // 为什么批量而不是 N 条 update：标记总是一批一起发生（一次发送带走的全部批注），
    // N 条 update 会产生 N 次写盘 + N 个 HTTP 请求，且中途失败会留下"半发送"的坏状态。
    if (op === "consume") {
      const ids = data?.ids;
      const by = data?.consumedBy;
      if (!Array.isArray(ids) || typeof by !== "string" || by === "") continue;
      for (const each of ids) {
        if (typeof each !== "string") continue;
        const current = byId.get(each);
        if (current === undefined) continue;             // 已被删掉的 id：忽略（不拖垮整批）
        byId.set(each, { ...current, consumedBy: by });
      }
      continue;
    }

    const raw = data?.annotation as Record<string, unknown> | undefined;
    if (raw === undefined || typeof raw.id !== "string" || raw.id === "") continue;
    if (op === "remove") {
      if (byId.delete(raw.id)) order.splice(order.indexOf(raw.id), 1);
      continue;
    }
    if (op !== "add" && op !== "update") continue;
    const anno = toStoredAnnotation(raw);
    if (anno === undefined) continue;
    if (!byId.has(anno.id)) order.push(anno.id);
    byId.set(anno.id, anno);
  }
  return order.flatMap((id) => { const a = byId.get(id); return a === undefined ? [] : [a]; });
}

/** 校验并归一化一条批注；不合法返回 undefined（调用方跳过）。 */
export function toStoredAnnotation(raw: Record<string, unknown>): StoredAnnotation | undefined {
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const id = str(raw.id);
  const messageId = str(raw.messageId);
  const blockIndex = num(raw.blockIndex);
  const start = num(raw.start);
  const end = num(raw.end);
  const quote = str(raw.quote);
  const note = str(raw.note);
  if (id === undefined || id === "" || messageId === undefined || messageId === "") return undefined;
  if (blockIndex === undefined || blockIndex < 0) return undefined;
  if (start === undefined || end === undefined || start < 0 || end <= start) return undefined;
  if (quote === undefined || note === undefined) return undefined;
  const marksRaw = raw.marks;
  const marks = Array.isArray(marksRaw) ? marksRaw.filter((m): m is string => typeof m === "string" && m !== "") : [];
  if (marks.length === 0) return undefined;

  const authorRaw = raw.author as { kind?: unknown; id?: unknown } | undefined;
  const kind = authorRaw?.kind === "agent" ? "agent" : "user";
  const authorId = typeof authorRaw?.id === "string" ? authorRaw.id : "";

  // 生命周期字段：空串/非字符串一律视为"没有"（不能污染 state）
  const consumedBy = str(raw.consumedBy);
  const supersededBy = str(raw.supersededBy);

  return {
    id, author: { kind, id: authorId }, messageId, blockIndex, start, end, quote, marks, note,
    ...(consumedBy !== undefined && consumedBy !== "" ? { consumedBy } : {}),
    ...(supersededBy !== undefined && supersededBy !== "" ? { supersededBy } : {}),
  };
}

/** 把一条批注变更写进会话（追加，不改写历史）。 */
export function appendAnnotation(
  manager: ReturnType<typeof SessionManager.open>,
  op: AnnotationOp,
  annotation: StoredAnnotation,
): void {
  manager.appendCustomEntry(ANNOTATION_ENTRY, { op, annotation, at: new Date().toISOString() });
}

/**
 * 把一批批注标记为"已被某一轮消费"——**一次落盘**。
 *
 * @param ids      要标记的批注 id（不存在的会被重放时忽略）
 * @param consumedBy 消费它们的**用户消息 id**
 *
 * 为什么单开一个函数而不是复用 appendAnnotation：
 * `appendAnnotation` 收的是完整 `StoredAnnotation`，而打标记只需要 id。
 * 让调用方先把 N 条完整对象读出来再逐条回写，既多一次读、又允许多字段被意外覆盖。
 */
export function consumeAnnotations(
  manager: ReturnType<typeof SessionManager.open>,
  ids: readonly string[],
  consumedBy: string,
): void {
  if (ids.length === 0) return;
  manager.appendCustomEntry(ANNOTATION_ENTRY, {
    op: "consume",
    ids: [...ids],
    consumedBy,
    at: new Date().toISOString(),
  });
}

/** 会话里最后一次选中的 Task（自定义条目；旧会话没有 → undefined）。 */
export function activeTaskOf(manager: ReturnType<typeof SessionManager.open>): string | undefined {
  const branch = manager.getBranch();
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== ACTIVE_TASK_ENTRY) continue;
    const data = entry.data as { taskId?: unknown } | undefined;
    return typeof data?.taskId === "string" && data.taskId !== "" ? data.taskId : undefined;
  }
  return undefined;
}

/** 取会话：内存没有就从会话文件恢复（重启后也能续接；出厂默认会话也走这条路）。
 * 按文件名 `<ts>_<id>.jsonl` 匹配而不是 findById：出厂文件 header 的 cwd 为空，
 * findById 的 cwd 过滤会把它拒掉（换机器/换目录就 404）；open() 带 cwdOverride 即可绕开。 */
export async function getSession(agentId: string, sessionId: string, cwd?: string) {
  const state = stateOf(agentId);
  const existing = state.sessions.get(sessionId);
  if (existing !== undefined) return existing;
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return undefined;
  /*
   * **不传 cwd 时由这里决定**，且绝不把 `undefined` 交给 Pi（reviewer 0005 · P7-c r3 的 P1-N3）：
   * `SessionManager.open(path, dir, undefined)` 会读会话头，而头里 `cwd` 为空串时它退到
   * `process.cwd()` —— 那等于把工具根交给"后端从哪个目录启动"。
   * `cwdForSession()` 的四步每一步都是确定值（详见它的头注）。
   */
  const effectiveCwd = cwd ?? await cwdForSession(agentId, sessionId);
  const manager = SessionManager.open(found.path, found.dir, effectiveCwd);
  const projectId = projectOfSessionDir(found.dir);
  /*
   * 读作用域（阶段 B）：**已经有 scope 就什么都不写**——读一条会话不该改它的文件。
   * 只有"确实没有"（fallback：新会话/出厂会话/极老的会话）才补默认值，
   * 否则每打开一次就追加一条条目（D-4 实测抓到：3 条变 4 条）。
   *
   * 注意读的是 `activeScopeOf`（新指针 + 旧 active_task 兼容），不是只读旧的 `activeTaskOf`：
   * 只读旧的话，一条只有新 scope 的会话会被当成"没有指针"，于是被补一条新的 —— 越读越脏。
   */
  const existingScope = activeScopeOf(manager, projectId);
  let taskId: string | undefined = existingScope.source === "fallback" ? undefined : existingScope.taskId;
  if (taskId === undefined || taskId === "") {
    // 旧会话/预置默认会话：首次打开时补当天默认 Task；旧文件没有指针时也不伪造成别的 Task。
    try {
      const task = await ensureDefaultTask({ agentId, projectId });
      taskId = task.id;
      await setSessionScope(manager, { projectId, featureId: DEFAULT_FEATURE_ID, taskId: task.id }, agentId);
    } catch { /* 项目已被移除等：保持无 Task，不阻断会话读取 */ }
  }
  const { session, modelRuntime } = await createHostedSession(
    agentId, manager, "restored", taskId, allowedToolsOf(manager),
  );
  // T0：内存腿已删。恢复时 taskId 只作为装配初值传给 createHostedSession；
  // 每个读点都从会话指针现读，这里不再在 SessionState 里存一份副本。
  const restored: SessionState = { session, modelRuntime };
  state.sessions.set(sessionId, restored);
  state.pending.delete(sessionId);
  return restored;
}

/**
 * 一轮交互的日期分片（协议 §6.1）：按本地日期取/建默认 Task 的 `daily/<日期>.md`。
 * 没有交互的日子不建分片；跨天的会话仍指向默认 Task，新的一天写进新的分片。
 * `date` 只给测试用（模拟跨天），正常调用不传。
 */
export async function ensureTurnShard(agentId: string, sessionId: string, date?: string): Promise<{ file: string } | undefined> {
  // 新会话在第一条消息落盘前只存在于内存：项目以内存里会话的目录为准，落盘后再看文件位置
  const live = stateOf(agentId).sessions.get(sessionId)?.session.sessionManager.getSessionDir();
  const projectId = live !== undefined ? projectOfSessionDir(live) : await projectIdOfSession(agentId, sessionId);
  if (projectId === undefined) return undefined;
  const { file } = await ensureDailyShard({ agentId, projectId }, date);
  return { file };
}

// 回合账本（协议 P1·1.2）：每 (Agent, 会话) 一条"最近回合"——running / done / error / lost。
// 事件里的 turnId 以它为宗；同一会话同一毫秒只受理一个回合，键冲突可忽略。
export type TurnState = "running" | "done" | "error" | "lost";
export type TurnRecord = { turnId: string; state: TurnState; at: string; sessionId: string };
const turnLedger = new Map<string, TurnRecord>();   // key = agent\u0000 session（\u0000 不可能与 id 相撞）

/** turnId：turn-<时间36>-<4hex>；P2 界面短 id = 末尾 4hex。 */
export function newTurnId(): string {
  return `turn-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
}

export function startTurn(agentId: string, sessionId: string, turnId: string): void {
  turnLedger.set(`${agentId}\u0000${sessionId}`, { sessionId, turnId, state: "running", at: new Date().toISOString() });
}

export function finishTurn(agentId: string, sessionId: string, turnId: string, state: "done" | "error"): void {
  turnLedger.set(`${agentId}\u0000${sessionId}`, { sessionId, turnId, state, at: new Date().toISOString() });
}

/**
 * 该会话最近一轮的 turnId（内存账本；重启后为 undefined）。
 * R1-126：stale 判据用——marker.turnId ≠ 它 → stale（重启后 undefined，
 * 一切未结算都算 stale：语义正确，重启后它就是“上一轮的残留”）。
 */
export function currentTurnIdOf(agentId: string, sessionId: string): string | undefined {
  return turnLedger.get(`${agentId}\u0000${sessionId}`)?.turnId;
}

/** 跨 Agent 的最近回合账本（全局快照用）：key 解析出 agentId。 */
export function turnSnapshotAll(): Array<TurnRecord & { agentId: string }> {
  const out: Array<TurnRecord & { agentId: string }> = [];
  for (const [key, record] of turnLedger) {
    const sep = key.indexOf("\u0000");
    out.push({ agentId: key.slice(0, sep), ...record });
  }
  return out;
}

/**
 * 回合结束的服务端事实（任务 0007 P2）：完成即记未读；若此刻有人正在看这个会话，同时记为已读。
 * 被用户打断（aborted）的回合不算"完成"——pi-web 旧版同样不对打断的回合发完成通知（rpc-manager.ts:510）。
 */
/**
 * 标记已读 —— **两处调用必须走这一个函数**（`recordCompletion` 与 `server.ts` 的 focus 端点）。
 *
 * 为什么不各自调 `sessionViewsOf().markViewed()`：标已读有两个后果，必须一起发生
 *   ① 服务端未读事实变化（`session-views.json`）；
 *   ② 前端行的 `activity.unread` 消失、聚合层的"待查看"数减一。
 * 只做①不做②，行上的绿点会一直留到下次全量重取列表 —— 这是 Task 0005 实测到的缺口。
 */
export function markSessionViewed(
  agentId: string, sessionId: string, at: string, projectId: string | undefined,
  /** 当前查看者主体串（`principalLabel`）。缺省 = 没有查看者身份（完成侧）；见下方写侧收口。 */
  viewer?: string,
): void {
  /*
   * 写侧收口（R3-P2 · Task 0050，设计 §12.4 / §13.1）：**只有该会话的 owner 能清自己的未读**。
   * - 访客会话：`viewer` 必须等于 `guest_sessions.owner_principal`；房主读别人的私聊
   *   （canSee 走 owner 快速通道）**什么都不写**，否则 A 的未读被房主看一次就清掉；
   * - 完成侧（`viewer` 缺省）拿不到 principal → 访客会话不标（房主会话维持现状，见 recordCompletion）。
   * 判据只读 `guest/session-ids.ts`（只依赖 db，不成环）。
   */
  const owner = guestOwnerPrincipals().get(sessionId);
  if (owner !== undefined && owner !== viewer) return;
  // **没有未读就不要推补丁**（2026-11-05 修）：一个正在跑的会话没有任何未读可清，
  // 原来照样推 `{ unread: null }` —— 前端把它当"清状态"，把 running 槽位一起删了，
  // 于是"行上蓝点在呼吸、项目/助手没有数字"（用户截图报告的 bug）。
  // 这一层是兜底：即使调用方乱调，也不会发出会误导前端的补丁。
  const before = sessionViewsOf().unread().some((item) => item.agentId === agentId && item.sessionId === sessionId);
  sessionViewsOf().markViewed(agentId, sessionId, at);
  if (!before) return;
  // `failure: null`（Task 0025）：失败展示挂在**同一个已读窗口**上（row-activity：
  // failure + 未看才显示，看过即无）—— 服务端此刻的行是 idle，校准补丁必须把两件事都说清；
  // 只发 `unread: null` 会让前端留着 failure、红点残留到下次重取列表
  // （真机复现：evidence/probe/repro-row-update.mjs 第 ③ 段）。前端对 failure:null 的合并
  // 已有（applyRowPatch）；槽位判定不受影响（unread:null 已决定出格，session-slots）。
  rowPatches().pushNow(agentId, sessionId, projectId, { unread: null, failure: null });
}

/**
 * 一次**送达**给人的会话（T3 · 0062）：记未读事实 + **发终端行补丁**。
 *
 * 为什么不能只调 `recordCompletion`：它只写 `session-views` 与日志，**不发事件**；
 * AI 路径是在 `runTurn` 的完成分支里另发一条 `rowPatches().pushTerminal(... { unread })`
 * 才有"刷新前就能看到绿点/数字"。送达没有回合，所以这里补上同一条终端补丁
 * （`unread` + `lastActivityAt`，口径与 runTurn 的完成补丁一致）。
 *
 * `onSession`（发送者/主人此刻正停在该会话）= 已完成即为已读 → 补丁发 `unread: null`
 * （与 runTurn 的"不推假未读"同一理由，2026-11-08）。
 */
export function recordDeliveryUnread(
  agentId: string, sessionId: string, projectId: string | undefined,
): { onSession: boolean } {
  const { onSession } = recordCompletion(agentId, sessionId, false, projectId);
  const at = new Date().toISOString();
  rowPatches().pushTerminal(agentId, sessionId, projectId, {
    ...(onSession ? { unread: null } : { unread: { since: at } }),
    lastActivityAt: at,
  });
  return { onSession };
}

/**
 * 记一次回合终态：未读事实 + 终态索引（Task 0005 · P8-2）。
 *
 * `failureKind` 只有失败时有。**顺手写进这里**而不是让聚合层回扫会话文件 ——
 * 扫 69 个文件实测 156ms（经 sessionRowsOf 全链路 532ms），而这一步本来就是终态发生时，
 * 信息在手（`classifyFailure` 的返回值），零额外成本。
 */
function recordCompletion(agentId: string, sessionId: string, aborted: boolean, projectId: string | undefined, failureKind?: FailureKind, failureDetail?: string): { onSession: boolean } {
  const at = new Date().toISOString();
  // 被打断不算"完成"（既有语义）：不写未读、也不写终态，避免把一个中断的回合报成 done/error
  if (!aborted) {
    sessionViewsOf().markCompleted(agentId, sessionId, at, projectId,
      failureKind !== undefined
        ? { state: "error", failureKind, ...(failureDetail !== undefined ? { failureDetail } : {}) }
        : { state: "done" });
  }
  // 「停在哪个会话」= 看过（不看标签页可见性；用户在 2026-11-08 明确了这个判据）
  //
  // 这条日志是排查"绿点该不该有"的**唯一判据**：回合结束时到底有没有人在这个会话上。
  // 用户报"我明明在这个会话里却有绿点"时，先看这一行：
  //   onSession=false → 那一刻服务端认为没人在这个会话上（前端没上报 / 上报丢了 / 切走时机）
  //   onSession=true  → 不该有绿点，有就是下游（索引 / 补丁 / 渲染）的问题
  const onSession = isOnSession(agentId, sessionId);
  void log.info("agent-host", "recordCompletion", "回合终态与已读判定", {
    sessionId, agentId, projectId,
    details: { aborted, onSession, state: failureKind !== undefined ? "error" : "done" },
  });
  if (onSession) markSessionViewed(agentId, sessionId, at, projectId);
  return { onSession };
}

/** 用户主动打断的会话键（runTurn 结束时取走；不打断的回合不会留下记录）。 */
const abortRequested = new Set<string>();

/** 对账（server 端点用）：先内存账本，miss 再读会话 JSONL 尾条（重启兜底，T9）。 */
export async function turnLastOf(agentId: string, sessionId: string): Promise<{ turn: TurnRecord | null }> {
  const record = turnLedger.get(`${agentId}\u0000${sessionId}`);
  if (record !== undefined) {
    return { turn: record };
  }
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return { turn: null };
  const verdict: TurnVerdict = await readTurnVerdict(found.path);
  if (verdict === null) return { turn: null };
  return { turn: { sessionId, turnId: verdict.turnId, state: verdict.state, at: new Date().toISOString() } };
}

/** 引用完整性（2026-10-24 C117）：检查 parentId 指向的条目是否存在；断裂会让消息"消失"（branch 变短）。 */
export async function sessionIntegrity(agentId: string, sessionId: string): Promise<{ orphanParents: number } | undefined> {
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return undefined;
  const text = await readFile(found.path, "utf8").catch(() => "");
  if (text.trim() === "") return { orphanParents: 0 };
  const entries: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try { entries.push(JSON.parse(trimmed) as Record<string, unknown>); } catch { /* 坏行跳过 */ }
  }
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = entry.id;
    if (typeof id === "string" && id !== "") ids.add(id);
  }
  let orphanParents = 0;
  for (const entry of entries) {
    const parent = entry.parentId;
    if (typeof parent === "string" && parent !== "" && !ids.has(parent)) orphanParents += 1;
  }
  return { orphanParents };
}

/** 会话是否实质存在（账本为空 + 磁盘没有文件 → 404 依据）。 */
export async function sessionExists(agentId: string, sessionId: string): Promise<boolean> {
  if (stateOf(agentId).sessions.has(sessionId)) return true;
  return (await findSessionFile(agentId, sessionId)) !== undefined;
}

/**
 * 首条消息发出即命名（会话维护，提交 a08a21e）：Pi 要等助手回复才把会话落盘，而列表标题读的是落盘后的文件，
 * 所以这里把标题写进内存会话名（与重命名同一个 SDK 方法，落盘时写入的内容与之一致）。
 * 必须在 POST 返回前同步完成，调用方（路由）保证：新发出的第一条消息才命名；已有名字的（重命名过）不覆盖。
 */
export function nameSessionFromFirstMessage(agentId: string, sessionId: string, text: string): boolean {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return false;
  const sessionManager = state.session.sessionManager;
  if (sessionManager.getSessionName()) return false;
  const title = titleFromFirstMessage(text);
  if (title === "") return false;
  sessionManager.appendSessionInfo(title);
  broadcast({ type: "agents_changed" });   // 侧栏重取列表：标题立刻可见
  return true;
}

/** 网关"请求体过大"的错误族（不绑单个 provider 的文案；P5 会归因到 FailureKind）。 */
const PAYLOAD_TOO_LARGE = /payload.?too.?large|request body.{0,20}(too large|exceed)|413/i;

/**
 * 观测记账（Task 0012 · P3）：用本轮估算的 body 字节更新 state/payload-limits.json。
 * 失败不阻断对话——观测只是"下一次更准"，不是功能本身。
 */
async function recordPayloadObservation(target: SessionState, outcome: "ok" | "too_large"): Promise<void> {
  const providerId = target.session.model?.provider ?? "";
  if (providerId === "") return;
  const bodyBytes = payloadEstimateOf(target).estimated;
  if (bodyBytes <= 0) return;
  await recordObservedToFile(resolveHome(), { providerId, bodyBytes, outcome }).catch(() => undefined);
}

// 准入窗口：`runTurn` 从"受理"到 `markRunning` 之间有两个 await（分片创建、项目解析），
// 只查 `isRunning` 会在这段留出"两个请求都通过"的缝。所以先用一个同步集合占位。
// 参考 Pi Web `lib/rpc-manager.ts:216`：它把 `pendingPromptCount > 0`（已受理未开始）也算运行中。
const startingTurns = new Set<string>();
// 键里带家目录：与 `session-runtime.ts:10` 的 `keyOf` 同口径。
// 为什么必须带——单进程里可能同时存在多个家（开发实例 + 测试的临时家 + 引导切换），
// 只靠 agentId/session 会让"另一个家的同名会话"把这一家的占位判成忙。
const busyKey = (agentId: string, sessionId: string): string => `${resolveHome()}\u0000${agentId}\u0000${sessionId}`;

/**
 * 这个会话此刻能不能再起一轮？
 *
 * **唯一判定**：调用方（HTTP / `lifeos_ask` / `lifeos_send`）都消费它或 `runTurn()` 的返回值，
 * 不各自再判一套（`specs/code/backend/code.md` 2.6）。
 *
 * 注意它**不看会话来源**：普通会话与 Agent↔Agent 会话同一条规则（Task 0014 · D4/D6）。
 * 它也**不看冻结**：冻结是"此刻谁都不行"（全局事实），忙是"这条会话不行"（会话事实），
 * 两者对调用方的意思不同，所以冻结判断只在准入点 `reserveTurn()` 第一行，不污染这里的语义。
 */
export function sessionBusyOf(agentId: string, sessionId: string): boolean {
  return startingTurns.has(busyKey(agentId, sessionId)) || isRunning(agentId, sessionId);
}

/** 「已受理、还没开跑」的回合（冻结接口与 `/api/runtime` 用）。 */
export type StartingEntry = { agentId: string; sessionId: string };

/**
 * 跨 Agent：当前家目录下所有「已受理未开跑」的回合。
 *
 * 数据源就是 `startingTurns` 本身（**不新增第二份计数**）；键的拆法与 `runningAll()` 同口径
 *（带家目录前缀，别的家不算）。为什么必须把它算进去：`runningAll()` 只统计已经 `markRunning`
 * 的回合，而界面在"已受理未开跑"时已经显示「已受理」——宿主若只等在跑数归零，就会杀掉这一轮，
 * 用户看到「已受理」却永远没有结果（P0 §3.2、F8）。
 */
export function startingAll(): StartingEntry[] {
  const prefix = `${resolveHome()}\u0000`;
  const out: StartingEntry[] = [];
  for (const key of startingTurns) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const separator = rest.indexOf("\u0000");
    if (separator <= 0) continue;
    out.push({ agentId: rest.slice(0, separator), sessionId: rest.slice(separator + 1) });
  }
  return out;
}

/** `runTurn` 的受理结果：`busy` 表示这一轮**没有**开始（调用方负责给出可行动的拒绝）。 */
/**
 * `runTurn` 的受理结果。
 *
 * `busy` 与 `not_found` **必须分开**（reviewer 0005 · P7-c r3 的 P1-N2）：上一版把
 * "会话不在内存里"也报成 `busy`，于是三个调用点都在日志里写"理论上不可达"——
 * 而在"重启后第一次 @ 一条已有会话"这个**常态**下，它是必然发生的。
 * 两者对调用方的意思完全不同：`busy` = 等一下再发就能成；`not_found` = 重发也没用，得换会话。
 */
export type RunTurnResult = { ok: true; turnId: string } | { ok: false; reason: "busy" | "not_found" };

/**
 * 准入占位（Task 0014 · L1/L2）。
 *
 * 为什么要把"占位"和"跑起来"分开：HTTP 需要**立刻**知道这一轮有没有被受理（202 还是 409），
 * 而后端要**异步**跑完整个回合。`runTurn` 是 async 函数，只 `await` 它会连带等整轮结束
 * （实测：HTTP 请求 300s 超时，202 一直不返回）。
 *
 * 用法（唯一正确顺序）：
 * ```ts
 * const slot = reserveTurn(agentId, sessionId);
 * if (slot === undefined) return busy();           // 立刻回 409
 * void runTurn(agentId, sessionId, text, { reserved: true, ... });  // 后台跑，finally 里释放
 * return accepted();                                // 立刻回 202
 * ```
 */
export type TurnReservation = {
  /** 这一轮的 turnId。**在占位时就生成**：HTTP 的 202 要立刻把它带回给调用方（排查与回流绑定都要它），
   *  而 `runTurn` 内部还有两个 await 才轮到生成——那时 202 早发出去了。 */
  turnId: string;
  release: () => void;
};

/** 同步占位：成功返回释放器与 turnId，失败返回 undefined（**已被占 / 正在跑 / 已冻结**）。 */
export function reserveTurn(agentId: string, sessionId: string): TurnReservation | undefined {
  /*
   * 冻结闸（f-f3audtcicjkp/0001 · P0 §3.2）：它是**全部回合的唯一准入点**——
   * 三个入口（HTTP 发送 / Agent 间投递 / 队列下发）都经过这里，所以闸只装这一行。
   *
   * 同步判断（本函数本来就是同步的，且在任何 await 之前）：冻结生效之后不再受理任何新回合；
   * 在跑的回合不受影响——它们已经过了这道门，`runTurn` 的收尾也不会回头问准入。
   */
  if (isFrozen()) return undefined;
  const key = busyKey(agentId, sessionId);
  if (sessionBusyOf(agentId, sessionId)) return undefined;
  startingTurns.add(key);
  let released = false;
  return {
    turnId: newTurnId(),
    release: () => {
      if (released) return;
      released = true;
      startingTurns.delete(key);
    },
  };
}

/** `runTurn` 的可选参数：这一轮是谁发起的（Task 0014 · D8′）+ 是否已由调用方占位。 */
export type RunTurnOptions = {
  images?: ImageAttachment[];
  /** 发起方；不传 = 用户（HTTP 发送的默认事实）。 */
  origin?: TurnOrigin;
  /** 调用方已经 `reserveTurn()` 成功时传它的结果：`runTurn` 不再自行检查、并用它生成的 turnId。 */
  reserved?: TurnReservation;
  /**
   * 队列批（0019「一次吃完」）：这一轮是队列合并轮时的批事实。
   * `size` = 批内总条数；`receiptTargets` = 批内 agent 来源的回执地址（服务端扇出用）；
   * `delegateTargets` = 批内 delegate 派活项（B9 · #107，服务端核销用，与 receiptTargets 互斥）。
   * 回合**正常完成**（failedKind 与 aborted 都不是）后逐条代发回执/逐条核销；
   * 不完成不发（失败不叫醒，与单条路径同口径）。
   */
  batch?: { size: number; receiptTargets: TurnOrigin[]; delegateTargets?: TurnOrigin[] };
};

/** 写一条 `lifeos_turn_origin`：plain custom 条目，立即落盘、不进上下文（见 turn-origin.ts 头注）。 */
export function appendTurnOrigin(
  manager: ReturnType<typeof SessionManager.open>,
  origin: TurnOrigin,
  turnId?: string,
): void {
  manager.appendCustomEntry(TURN_ORIGIN_ENTRY, {
    ...origin,
    ...(turnId !== undefined ? { turnId } : {}),
    at: new Date().toISOString(),
  });
}

/** 访客的角色（邀请码上的 `role`；读不到按 viewer）。
 *
 * R3-P1（Task 0049）：单一来源搬到 `guest/invites.inviteRoleOf`——工具守卫要用同一判据，
 * 不许两处各写一份（一处改口径、另一处忘改 = 安判据漂移）。
 */
// 0073 · B2：访客角色下沉到用户 grants（userRoleOf）；`inviteRoleOf` 只剩注册默认值。

/**
 * 会话落盘的工具集 → 数组；没有条目时返回 `undefined`（= 走 `ALL_TOOL_NAMES`）。
 *
 * **访客会话的兜底**：老会话（C3 之前建的）没有这个条目，但它有 `lifeos_guest` 标记 ——
 * 那就按 viewer 的只读四件收窄（宁可少给，不可多给）。主人会话没有条目 → `undefined` → 全集（行为不变）。
 */
export function allowedToolsOf(manager: ReturnType<typeof SessionManager.open>): string[] | undefined {
  const branch = manager.getBranch() as ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== ALLOWED_TOOLS_ENTRY) continue;
    const tools = (entry.data as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) continue;
    const list = tools.filter((item): item is string => typeof item === "string" && item !== "");
    return list.length > 0 ? list : undefined;
  }
  const isGuest = branch.some((entry) => entry?.type === "custom" && entry.customType === GUEST_SESSION_MARKER);
  return isGuest ? [...GUEST_DEFAULT_TOOLS] : undefined;
}

/**
 * **仅测试用**：把会话从内存态摘掉，模拟"进程重启后第一次打开"（走 `getSession()` 的恢复分支）。
 *
 * 生产路径没有任何调用点；之所以需要它：进程内的 `stateOf()` 映射跨测试共享，
 * 不摘掉的话 `getSession()` 会直接命中内存态，测不到"落盘 → 恢复"这条链路。
 */
export function forgetSessionForRestartTest(agentId: string, sessionId: string): void {
  stateOf(agentId).sessions.delete(sessionId);
  stateOf(agentId).pending.delete(sessionId);
}

/**
 * **仅测试用**：把该会话的全部进程内运行态摘掉（与 `forgetSessionForRestartTest` 同段同理由）——
 * 会话内存、待落盘登记、回合账本、准入窗口、running 标记。模拟"进程重启后全部内存归零"：
 * 真重启后占位/running/账本都是进程内存，全空；不摘的话 T6 测不到 stale 派生与重启补发。
 * 生产路径零调用。
 */
export function forgetAgentRuntimeForRestartTest(agentId: string, sessionId: string): void {
  stateOf(agentId).sessions.delete(sessionId);
  stateOf(agentId).pending.delete(sessionId);
  turnLedger.delete(`${agentId}\u0000${sessionId}`);
  startingTurns.delete(busyKey(agentId, sessionId));
  clearRunning(agentId, sessionId);
}

/** 会话当前这一轮的发起方（从分支末尾往前找，与 `activeTaskOf()` 同一手法）。 */
export function currentOriginOf(manager: ReturnType<typeof SessionManager.open>): TurnOrigin | undefined {
  return lastOriginOf(manager.getBranch() as ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>);
}

/** 跑一轮：把 Pi 的文本增量发布成事件。 */
export async function runTurn(agentId: string, sessionId: string, text: string, options: RunTurnOptions = {}): Promise<RunTurnResult> {
  const images = options.images;
  const origin: TurnOrigin = options.origin ?? USER_ORIGIN;
  const state = stateOf(agentId);
  const target = state.sessions.get(sessionId);
  if (target === undefined) {
    /*
     * 会话**没有装载进内存**（不是"正在跑"）。
     *
     * 上一版这里也返回 `busy`，于是三个调用点的日志都写着"占位成功但 runTurn 回报 busy：
     * 理论上不可达"—— 而它其实是**必然**的：`reserveTurn` 只查内存忙标记，
     * 而一条"上一次进程建的、本进程还没读过"的会话对它来说永远是空闲的。
     *
     * 现在如实报 `not_found`；**装载的责任在调用方**（谁要跑一轮，谁先 `getSession()` 装载）。
     * 这里不自己装载：本函数必须在**第一个 await 之前**同步完成准入判定，
     * 中间插一个磁盘读就破坏了那条纪律（两个并发请求会同时通过）。
     * 已占位的话要交还，否则会话永远"在跑"。
     */
    options.reserved?.release();
    return { ok: false, reason: "not_found" };
  }
  // 准入：必须在**第一个 await 之前**同步占位，否则两个并发请求都会通过检查。
  // 调用方已占位（HTTP：先 `reserveTurn()` 拿到 202/409 的判决）时不重复检查，只负责在 finally 释放。
  const key = busyKey(agentId, sessionId);
  let slot: TurnReservation;
  if (options.reserved !== undefined) {
    slot = options.reserved;
  } else {
    const acquired = reserveTurn(agentId, sessionId);
    if (acquired === undefined) return { ok: false, reason: "busy" };
    slot = acquired;
  }
  // 房间会话的回合事件带 roomId（R1·B5）：前端据此抑制“会话已完成”toast（房间会话是隐藏会话，
  // 点开只会让人误解）。在内存里读 lifeos_room 标记；没有标记 = 普通会话，不带字段。
  // 同步读内存，不碰磁盘 —— 不影响上面“准入先于 await”的纪律。
  const roomId = roomIdOfSessionState(target);
  // 发起对话才有分片（协议 §6.1）：本轮的日期分片在这里建；失败不阻断对话。
  await ensureTurnShard(agentId, sessionId).catch((error) => {
    console.error(`[tasks] 当天分片创建失败：${error instanceof Error ? error.message : String(error)}`);
    void log.error("agent-host", "ensureTurnShard", "当天分片创建失败", { agentId, details: { message: error instanceof Error ? error.message : String(error) } });
  });
  // 回合账本（turnId）：受理即开账；SSE turn 事件（running），终态在 try/catch 里补（协议 P1·1.2）
  const projectIdForLog = await projectIdOfSession(agentId, sessionId);
  // turnId 用占位时生成的那个（HTTP 的 202 已经把它带给调用方）。缺省（内部直调）才现生成。
  const turnId = options.reserved?.turnId ?? newTurnId();
  startTurn(agentId, sessionId, turnId);
  publish(agentId, { sessionId, projectId: projectIdForLog, ...(roomId !== undefined ? { roomId } : {}), type: "turn", turnId, state: "running" });  void log.info("agent-host", "runTurn", "受理回合", { sessionId, turnId, agentId, projectId: projectIdForLog });
  const startedAtIso = new Date().toISOString();
  markRunning(agentId, { sessionId, projectId: projectIdForLog, startedAt: startedAtIso });
  // 一开跑就推一条（`phase: "waiting"` = 等模型），让列表立刻显示"在跑 + 计时开始"，
  // 而不是等第一个 thinking/text 事件才亮（那之前有网络往返的空白期）。
  rowPatches().pushRunning(agentId, sessionId, projectIdForLog, { since: startedAtIso, phase: "waiting" });
  const unsubscribe = target.session.subscribe((event: unknown) => {
    /*
     * `origin` 传给映射（Task 0030）：`user_message` 事件的 speaker = 本轮发起者。
     * 时序上必然已就位：`appendTurnOrigin`（本轮 origin 落盘）在 `session.prompt()` 之前，
     * 而 user 的 `message_start` 是 prompt 里才发的事件。
     */
    const mapped = toStreamEvent(event, origin);
    if (mapped !== undefined) {
      publish(agentId, { sessionId, ...mapped });
      // 列表的动态信息（任务 0005）：只推"状态切换"，正文 delta/thinking 增量不推。
      // 节流与去重都在 rowPatches() 里（每会话 ≥1000ms 至多一条 + 只在 phase/tool 变化时发）。
      const phase = phaseOfStreamEvent(mapped);
      if (phase !== undefined) {
        rowPatches().pushRunning(agentId, sessionId, projectIdForLog, {
          since: startedAtIso,
          ...(phase.phase !== undefined ? { phase: phase.phase } : {}),
          ...(phase.tool !== undefined ? { tool: phase.tool } : {}),
        });
      }
    }
  });
  const requestKey = `${agentId}\u0000${sessionId}`;
  abortRequested.delete(requestKey);
  // 身份先落盘（在 prompt 之前）：即使用户看到's 回合最终失败，这一次"谁发起的"也是确定的事实。
  // 写入不抛：身份缺一条不能阻断对话（读侧无 origin 时回落成用户）。
  try {
    appendTurnOrigin(target.session.sessionManager, origin, turnId);
  } catch (error) {
    void log.warn("agent-host", "runTurn", "写 turn origin 失败（不阻断回合）", { sessionId, turnId, details: { message: error instanceof Error ? error.message : String(error) } });
  }
  /*
   * 回执兜底的未清标识（R1-126 · 设计 §4.2）：**在 origin 落盘之后建**——
   * 事实已定（这笔派活真的开跑了），兜底才有依据。建标不抛（缺一条兜底不能阻断对话）。
   * 判据：agent 轮看本轮 origin（receipt !== true 才是派活，expectsReceipt === "required" 才建，
   * dispatch 按 origin.via 分——send 也带 callId，判 via 不判 callId，N11）；
   * batch 轮看两个列表的成员资格（每个 required 目标一条；字段是 expectsReceipt 不是 receipt——
   * receipt:true = "这一轮是回执到达"，按 receipt 判会一条都不建，终审③）。
   * 房间轮不建：batch 只由队列下发器注入，房间轮 options.batch 为 undefined，天然落不进下面的分支（§3 第 6 行）。
   * managerForMarkers 提到 try 外：done 分支的扇出结算也要用它（同一会话同一写者）。
   */
  const managerForMarkers = target.session.sessionManager as unknown as Parameters<typeof recordPendingReceipt>[0];
  try {
    const executorName = ((await readAgent(agentId).catch(() => undefined))?.name ?? "").trim();
    if (origin.kind === "agent" && origin.receipt !== true && origin.expectsReceipt === "required") {
      const routeSessionId = origin.initiatorSessionId ?? "";
      if (routeSessionId !== "") {
        const marker: PendingReceiptMarker = {
          callId: origin.callId ?? "",
          fromAgentId: agentId,
          ...(executorName !== "" ? { fromName: executorName } : {}),
          dispatch: origin.via === "lifeos_delegate" ? "delegate" : "send",
          route: { agentId: origin.agentId, sessionId: routeSessionId },
          turnId,
          createdAt: new Date().toISOString(),
        };
        if (marker.callId !== "") recordPendingReceipt(managerForMarkers, marker);
      }
    } else if (options.batch !== undefined) {
      for (const targetOrigin of options.batch.receiptTargets) {
        if (targetOrigin.kind !== "agent" || targetOrigin.expectsReceipt !== "required") continue;
        const routeSessionId = targetOrigin.initiatorSessionId ?? "";
        const callId = typeof targetOrigin.callId === "string" ? targetOrigin.callId : "";
        if (routeSessionId === "" || callId === "") continue;
        recordPendingReceipt(managerForMarkers, {
          callId,
          fromAgentId: agentId,
          ...(executorName !== "" ? { fromName: executorName } : {}),
          dispatch: "send",
          route: { agentId: targetOrigin.agentId, sessionId: routeSessionId },
          turnId,
          createdAt: new Date().toISOString(),
        });
      }
      for (const targetOrigin of options.batch.delegateTargets ?? []) {
        if (targetOrigin.kind !== "agent" || targetOrigin.expectsReceipt !== "required") continue;
        const routeSessionId = targetOrigin.initiatorSessionId ?? "";
        const callId = typeof targetOrigin.callId === "string" ? targetOrigin.callId : "";
        if (routeSessionId === "" || callId === "") continue;
        recordPendingReceipt(managerForMarkers, {
          callId,
          fromAgentId: agentId,
          ...(executorName !== "" ? { fromName: executorName } : {}),
          dispatch: "delegate",
          route: { agentId: targetOrigin.agentId, sessionId: routeSessionId },
          turnId,
          createdAt: new Date().toISOString(),
        });
      }
    }
  } catch (error) {
    void log.warn("agent-host", "runTurn", "建未清回执标识失败（不阻断回合）", { sessionId, turnId, details: { message: error instanceof Error ? error.message : String(error) } });
  }
  /*
   * 队列下发（E-4）的结局：由成功/失败分支各写一次，**等 finally 释放占位之后**才执行。
   *
   * 为什么不在分支里直接下发：下发 = 起新的一轮 = 要 `reserveTurn` 占位，
   * 而这一轮的占位要到 finally 才 `slot.release()`；在分支里调必然拿到 failed
   * （实测：E-7「自动发下一条」永远等不到）。这是"顺序依赖"而不是"逻辑错"。
   */
  let queueEnding: "done" | "aborted" | "error" | undefined;
  // R1-126：失败种类也是 try/catch 的局部变量（成功分支的 failedKind / catch 里的 kind），
  // finally 里的兜底 sweep 要用它选拼兜底文案——不 hoist 读不到（N14，终审④：两个参数都从外面传）。
  let failureKind: string | undefined;
  try {
    // 发送前守卫（Task 0017）：会话可能是在凭据还正常时打开的，之后 key 被削/被改；
    // 也可能因为历史原因带着 Pi 偷换的模型。发请求前再验一次，不把用户的钱花在
    // “他不知道发生了替换”的请求上。checkAuth 实测 0.008ms/次，不需要缓存。
    const running = target.session.model;
    if (running !== undefined) {
      // 环境变量是唯一事实源，但本进程可能在变量写入 rc 之前就启动了（实测真实现场）：
      // 每次发送前都去 shell 配置文件里补一次缺失的变量（0.01-0.04ms，不执行任何命令），
      // 这样用户改好 key 后不用重启后端。已存在的值不会被覆盖。
      await reloadEnvFromShellConfigs().catch(() => undefined);
      if ((await target.modelRuntime.checkAuth(running.provider)) === undefined) {
        const detail = describeModelUnavailable(running, await readProvidersConfig());
        throw new Error(formatModelUnavailable(running, detail));
      }
    }
    // P7b / D7：用户图先落盘，**发出去的消息只带引用行**（历史里没有 base64 → 压缩路径也不会带大图）；
    // 当轮可见性由 context 钩子的重注入保证（引用行在最后一条 user 消息里，走 A 段全量）。
    // 落盘失败 → 该张回退成 inline，功能降级但不丢图。
    const attachments = images !== undefined && images.length > 0
      ? await appendAttachmentRefs(resolveHome(), text, images)
      : undefined;
    const promptText = attachments?.text ?? text;
    const fallbackImages = attachments !== undefined && attachments.failed.length > 0 ? attachments.failed : undefined;
    await target.session.prompt(promptText, fallbackImages !== undefined && fallbackImages.length > 0 ? { images: fallbackImages } : undefined);
    // 观测记账（Task 0012 · P3）：成功发出去的 body 字节 = 上限的下界。只在"更大"时写盘。
    await recordPayloadObservation(target, "ok");
    const aborted = abortRequested.delete(requestKey);
    // **prompt() 正常返回 ≠ 回复成功**（2026-11-04 实测）：模型不可用时 Pi 不抛异常，
    // 而是把结果写进会话文件（`stopReason: "error"`）。只看"没抛异常"会把它记成 done，
    // 于是行上显示红点（文件说失败）、数字却进了"已完成"（事件说成功）—— 两边对不上。
    // 所以这里回头看一眼最后一条 assistant 的真实终态。
    const settled = await outcomeOfSessionFile(agentId, sessionId).catch(() => undefined);
    const failedKind = settled?.outcome?.state === "error" ? settled.outcome.failureKind : undefined;
    const failedDetail = settled?.outcome?.state === "error" ? settled.outcome.failureDetail : undefined;
    if (failedKind !== undefined) failureKind = failedKind;
    // 回合账本 done（turn 终态先到位，再发收尾事件）；未读事实先于事件落定，断线重连的快照一定包含它
    finishTurn(agentId, sessionId, turnId, failedKind !== undefined ? "error" : "done");
    // `onSession` = 用户此刻停在这个会话上 → 已记为已读 → **补丁不能再发「未读」**
    // （2026-11-08 修）：原来无条件发 `{ unread: { since } }`，于是一个"刚被标成已读"的回合
    // 又给前端推了一条"它未读了"——行上闪出绿点、数字 +1，然后 refresh-groups 重取把行刷回 idle，
    // 但 `sessionSlots` 没人减 → **永久残留一个绿色数字，没有绿点**（用户截图）。
    const { onSession } = recordCompletion(agentId, sessionId, aborted, projectIdForLog, failedKind, failedDetail);
    /*
     * 完成不再自动叫醒发起方（Task 0051 · 用户 2026-12-04 拍板）：回执改由执行者
     * 自己调 `lifeos_send({kind:"back"})` 发——send 返回值即送达确认；
     * 执行者忘了发时，调度者不会被叫醒，兜底是下面的通知中心（用户能看到「完成了」）。
     */
    void log.info("agent-host", "runTurn", "回合完成", { sessionId, turnId, agentId, projectId: projectIdForLog, details: { aborted } });
    // 队列下发的结局先记下来，**真正下发在 finally 之后**（见下方）：下发要占位，
    // 而这一轮的占位还没释放 —— 在这里发会必然拿到 failed。
    // D5（决策 44-r1-b3-taskbook.md）：prompt 没抛但回复本身失败（文件里 stopReason=error）
    // 同样是「异常结束」——三结局表 2026-11-30 拍板：异常 → 不发、保留（出错后继续跑只会放大错误）。
    queueEnding = aborted ? "aborted" : failedKind !== undefined ? "error" : "done";
    publish(agentId, { sessionId, projectId: projectIdForLog, ...(roomId !== undefined ? { roomId } : {}), type: "turn", turnId, state: "done" });
    // 列表行补丁（任务 0005）：终态立即发、不节流 —— 用户最需要立刻看到"完了"
    rowPatches().pushTerminal(agentId, sessionId, projectIdForLog, {
      // 被打断不算完成；或用户就停在这个会话上（已标已读）→ 两者都**不发**未读。
      // 显式发 `unread: null` 而不是"省略这个字段"：省略会让前端保留旧值。
      ...(aborted || onSession ? { unread: null } : { unread: { since: new Date().toISOString() } }),
      // 回合"正常返回"但回复本身失败（模型不可用等）→ 补丁要带 failure，
      // 否则前端只能把它当 unreadDone，数字与行上的红点对不上。
      ...(failedKind !== undefined ? { failure: { kind: failedKind, detail: failedDetail ?? "", at: new Date().toISOString() } } : {}),
      lastActivityAt: new Date().toISOString(),
    });
    if (failedKind !== undefined) {
      publish(agentId, { sessionId, projectId: projectIdForLog, ...(roomId !== undefined ? { roomId } : {}), type: "error", message: failedDetail ?? "", kind: failedKind, turnId });
    } else {
      publish(agentId, { sessionId, projectId: projectIdForLog, ...(roomId !== undefined ? { roomId } : {}), type: "done", turnId, aborted });
      /*
       * 批回执扇出（0019）+ 批内 delegate 核销（B9 · #107）：队列合并轮正常完成 →
       * 给批内每个 agent 来源各代发一条回执；delegate 派活项另逐条核销（全部终态时恰一次汇合）。
       * 都挂在**真 done**（failedKind/aborted 都不是）：失败不叫醒发起方，与单条路径同口径。
       * 投递器/核销器永不抛（内部逐目标 catch）；await 是为了它们先于下一批下发（回合收尾顺序）。
       * 直接调 agent-tools 的实现（与 createAgentTools 同一 import 面；环已受控存在）。
       */
      if (options.batch !== undefined && (options.batch.receiptTargets.length > 0 || (options.batch.delegateTargets?.length ?? 0) > 0)) {
        // #144 刀 2「正文有界」：这段文本会被投给其他 Agent（回执扇出 + 批内 delegate 汇合共用），
        // 不是给用户看的回复——整段搬运会把写给用户的话泄漏给第三方（2026-12-15 实测）。
        const conclusion = boundedReceiptText(lastAssistantTextOf(target.session.sessionManager), sessionId);
        if (options.batch.receiptTargets.length > 0) {
          /*
           * #144 刀 1「只给要求回执的来源」：`expectsReceipt === "required"` 才代发——
           * none 派活、老数据（缺字段）、**回执到达轮**（receipt:true 按命名纪律不带该字段，
           * turn-origin.ts）一律不发。乒乓第三跳的引擎正是最后一类：B 的回复/回执排进 A 的
           * 队列 → A 批轮 → 收尾把 A 的文本原样投回 B → 永不停止（0043 入队去重拦不住，每轮是新话）。
           * 判据与上方建标处（expectsReceipt === "required"）同族，两处读同一字段。
           * R1-126（终审①）：扇出**返回逐目标成败**，await 之后**就地逐目标结算**——
           * 不进 finally、不整批结算（N12：deliverBatchReceipts 内部逐目标 catch，
           * 整批结算会把投递失败的目标也标成 batch_fanout，兜底就不补了）。
           * 结算后 finally 的 sweep 只看还没结算的（扇出失败的、非批轮的）。
           */
          const receiptTargets = options.batch.receiptTargets.filter((t) => t.kind === "agent" && t.expectsReceipt === "required");
          if (receiptTargets.length > 0) {
            const fanout = await deliverBatchReceipts({
              agentId, sessionId,
              conclusion,
              targets: receiptTargets,
              batchSize: options.batch.size,
            }).catch((error: unknown) => {
              void log.error("agent-host", "runTurn", "批回执扇出失败（不影响回合收尾）", {
                agentId, sessionId, details: { message: error instanceof Error ? error.message : String(error) },
              });
              return undefined;
            });
            if (fanout !== undefined) settleMarkersForFanout(managerForMarkers, fanout, "batch_fanout");
          }
        }
        const delegateTargets = options.batch.delegateTargets ?? [];
        if (delegateTargets.length > 0) {
          const settledBatch = await settleBatchDelegateChildren({
            agentId, sessionId,
            conclusion,
            targets: delegateTargets,
            batchSize: options.batch.size,
          }).catch((error: unknown) => {
            void log.error("agent-host", "runTurn", "批内 delegate 核销失败（不影响回合收尾）", {
              agentId, sessionId, details: { message: error instanceof Error ? error.message : String(error) },
            });
            return undefined;
          });
          if (settledBatch !== undefined) settleMarkersForFanout(managerForMarkers, settledBatch, "delegate_ledger");
        }
      }
    }
    /*
     * 通知中心（E2）：用户**不在看这个会话**时留一条可查的历史。
     *
     * 为什么判 `onSession` 而不是"一律写"：用户正看着这个会话时 toast 与界面本身已经告诉他了，
     * 再往中心里塞一条就是重复（而且他下次打开抽屉会看到一堆"我当时就看见了"的记录）。
     * 判据与"发不发未读"共用一个 `onSession` —— 同一个问题只有一个答案。
     */
    if (!onSession) {
      void appendNotice(agentId, {
        kind: failedKind !== undefined ? "peer_error" : "peer_done",
        sessionId,
        ...(projectIdForLog !== undefined ? { projectId: projectIdForLog } : {}),
        text: failedKind !== undefined
          ? `这个会话的一轮失败了（${failedDetail ?? failedKind}）`
          : "这个会话的一轮已完成",
      });
    }
  } catch (error) {
    abortRequested.delete(requestKey);
    const message = error instanceof Error ? error.message : String(error);
    // 被网关以"请求体过大"拒过 → 记上界，下一次解析会自动降到 0.8× 该值
    if (PAYLOAD_TOO_LARGE.test(message)) await recordPayloadObservation(target, "too_large");
    finishTurn(agentId, sessionId, turnId, "error");
    // 先算出分类：终态索引要它（recordCompletion），行补丁也要它——只算一次，两处用同一个值；
    // R1-126：同时 hoist 给 finally 的兜底 sweep（failureKind 进兜底文案，终审④）。
    const kind = classifyFailure({ errorMessage: message, hasContent: false }) ?? "unknown";
    failureKind = kind;
    const { onSession: failedOnSession } = recordCompletion(agentId, sessionId, false, projectIdForLog, kind, message);
    // 失败同样不自动叫醒（Task 0051）：用户通知（下面 appendNotice）是唯一兜底。
    void log.error("agent-host", "runTurn", "回合失败", { sessionId, turnId, agentId, projectId: projectIdForLog, details: { message } });
    // 队列下发（E-4）：异常结束 → **不自动发**，队列保留（结局记下来，finally 之后处理）。
    queueEnding = "error";
    publish(agentId, { sessionId, projectId: projectIdForLog, ...(roomId !== undefined ? { roomId } : {}), type: "turn", turnId, state: "error" });
    // 列表行补丁：失败态 + 原文（用户裁决不脱敏）+ 未读
    rowPatches().pushTerminal(agentId, sessionId, projectIdForLog, {
      // 同成功分支：用户停在这个会话上 → 已记已读 → 不发未读
      ...(failedOnSession ? { unread: null } : { unread: { since: new Date().toISOString() } }),
      failure: { kind, detail: message, at: new Date().toISOString() },
      lastActivityAt: new Date().toISOString(),
    });
    publish(agentId, { sessionId, projectId: projectIdForLog, ...(roomId !== undefined ? { roomId } : {}), type: "error", message, kind, turnId });
    // 通知中心（E2）：异常一律留痕（哪怕用户正看着 —— 失败原因常常要回头再查一次）
    void appendNotice(agentId, {
      kind: "turn_error", sessionId,
      ...(projectIdForLog !== undefined ? { projectId: projectIdForLog } : {}),
      text: `这个会话的一轮失败了（${message.slice(0, 120)}）`,
    });
  } finally {
    unsubscribe();
    clearRunning(agentId, sessionId);
    /*
     * 回执兜底 sweep（R1-126）：本轮事实（账本/事件/补丁）已落定 →
     * 检查未清标识，逐条补发（G1“至少一次”的最后一道；单条路径的扇出/核销都挂在 done 分支，
     * error/aborted 时只有这里能兜住——批轮 error 分支扇出不跑，批项已被取走且不回队，N2）。
     *
     * **位置在 slot.release() 之前（检视 P2-3 拍板）**：兜底下发到的是 marker.route（派活方）的会话，
     * 占的是**对方**的位，与本会话的 slot 无关——所以“下发要占位、释放前发必然 failed”那条理由
     * 对兜底不成立（那是 queueEnding 下发的约束，见下方）。真正的理由是**互斥**：
     * release 之后本会话对外已“空闲”，新一轮可以在 sweep 进行中被准入；若它很快走到自己的 finally，
     * 两个 sweep 会读到同一批未结算 marker 并各发一次兜底。release 前跑 = 同一会话天然串行，
     * 杜绝这个窗口（会话动作的发言权只有一处判定，backend 2.18 同一纪律）。
     *
     * **整段 try/catch，永不抛**（reviewer 三条之二）：finally 抛错会覆盖 try 的结局——
     * 一轮成功的回合会被记成 error，且下面 finally 之后的 dispatchPendingAfterTurn 也不会跑。
     * 失败只 log + 记 deliveryFailedAt（flushPendingReceipts 内部也是吞错的，这里是双保险）。
     */
    try {
      await flushPendingReceipts({
        agentId, sessionId,
        manager: managerForMarkers,
        ending: queueEnding ?? "error",
        ...(failureKind !== undefined ? { failureKind } : {}),
      });
    } catch (error: unknown) {
      void log.error("agent-host", "runTurn", "兜底 sweep 抛错（已吞掉，不改回合结局）", {
        sessionId, turnId, details: { message: error instanceof Error ? error.message : String(error) },
      });
    }
    /*
     * 定时任务轮结算（T4 · v10 §5）：与回执兜底**同级**、`slot.release()` **之前**。
     *
     * 为什么要在这里、为什么不直接 await 裸放：
     * - 位置：release 之后本会话对外已“空闲”，下一轮可被准入；结算要按 seq 对位写运行记录，
     *   与“新一轮已经开始”交错不会损坏数据，但会让“这一轮的结局”晚于下一轮的事实，排查时反直觉；
     *   与 flushPendingReceipts 同理：release 前跑 = 同一会话天然串行。
     * - try/catch：finally 抛错会**覆盖 try 的结局**（成功轮被记成 error），且阻断 `slot.release()`
     *   与 finally 之后的 `dispatchPendingAfterTurn`（队列永远不再往下发）。
     *   `queueEnding ?? "error"` 一处覆盖三条路：成功 / 异常 / `runTurn` 抛错前的缺值。
     */
    try {
      const ending = queueEnding ?? "error";
      if (origin.kind === "schedule") await settleScheduleTurn(origin, ending, turnId);
    } catch (error: unknown) {
      void log.error("agent-host", "runTurn", "定时任务结算抛错（已吞掉，不改回合结局）", {
        sessionId, turnId, details: { message: error instanceof Error ? error.message : String(error) },
      });
    }
    slot.release();
    // 待落盘登记：只有文件真的落盘了才交给文件列表接管。首轮失败时 Pi 不会落盘（要等助手回复），
    // 直接删登记会让会话从列表消失（2026-10-25 实测：模型不可用时新会话隐身，标题也丢）。
    if (await findSessionFile(agentId, sessionId) !== undefined) state.pending.delete(sessionId);
  }
  /*
   * 队列下发（E-4 / 0019「一次吃完」）：占位已释放、running 已清、这一轮的事实（账本/未读/事件）都已落定
   * → 这时候才谈"要不要把队列里的消息发出去"。批回执扇出在这**之前**（done 分支里）已完成。
   * 正常完成一次吃完（受预算约束）；打断/异常（含回复失败 failedKind）保留不发（由 `dispatchPendingAfterTurn` 一处判定）。
   * 它**永不抛**：下发失败不能改变这一轮的结局。
   */
  if (queueEnding !== undefined) await dispatchPendingAfterTurn({ agentId, sessionId, ending: queueEnding });
  return { ok: true, turnId };
}

/**
 * 批回执/批内 delegate 汇合的结论文本（#144 刀 2「正文有界」）。
 *
 * 为什么截断在调用点共用：这段文本会被**投给其他 Agent**，它不是给用户看的回复——
 * 整段搬运会把写给用户的话泄漏给第三方（2026-12-15 实测：写给用户的三条状态汇报被
 * 原样投进 coder 的收件）——“让整段搬运在结构上不可能”。
 * 上限 200 = architect 拍板（01-background「要做什么」第 2 刀），不是测出来的值。
 */
function boundedReceiptText(text: string, sessionId: string): string {
  if (text.trim() === "") return "本轮已结束";
  if (text.length > 200) return `${text.slice(0, 200)}……（详见会话 ${sessionId}）`;
  return text;
}

/** 会话分支里最后一条 assistant 消息的文本（批回执的结论文本）；没有 → 空串（回执降级为通知句，不编）。 */
function lastAssistantTextOf(manager: ReturnType<typeof SessionManager.open>): string {
  const entries = manager.getEntries() as ReadonlyArray<{ type?: string; message?: { role?: string; content?: unknown } }>;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const text = textOf(entry.message);
    if (text.trim() !== "") return text;
  }
  return "";
}

type UsageSnapshot = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; totalTokens: number };
type UsageLike = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
const emptyUsage = (): UsageSnapshot => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 });
function addUsage(totals: UsageSnapshot, usage: UsageLike): void {
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.cost += usage.cost.total;
  totals.totalTokens += usage.totalTokens;
}

/** 会话累计 usage：assistant / toolResult / usage / compaction / branch_summary。 */
function sessionUsage(state: SessionState): UsageSnapshot {
  const totals = emptyUsage();
  for (const entry of state.session.sessionManager.getEntries()) {
    if (entry.type === "message") {
      if (entry.message.role === "assistant" && entry.message.usage !== undefined) {
        addUsage(totals, entry.message.usage);
      } else if (entry.message.role === "toolResult" && entry.message.usage !== undefined) {
        addUsage(totals, entry.message.usage);
      }
    } else if ((entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") && entry.usage !== undefined) {
      addUsage(totals, entry.usage);
    }
  }
  return totals;
}

/** 会话当前用的模型与思考级别（内存态才有；界面用来显示"到底在用哪个模型"）。 */
export function sessionMeta(agentId: string, state: SessionState): {
  model: { provider: string; id: string } | null;
  thinkingLevel: string;
  /** 这一轮是否正在跑：前端判断"跑丢了"之前先看它（避免把"模型很慢"误判成中断） */
  running: boolean;
  /** 是否用过 `/model`（显式覆盖）：决定默认模型变更后要不要跟随 */
  modelOverridden: boolean;
  /** 当前会话引用的 Task（可切换；不是绑定） */
  activeTaskId: string | null;
  usage: UsageSnapshot;
  context: { percent: number | null; window: number } | null;
} {
  const model = state.session.model;
  const context = state.session.getContextUsage();
  // T0：读点唯一来源 = 会话指针（与会话列表 `session-rows.ts` 同源同值）。内存腿已删。
  const activeTaskId = activeTaskIdOf(state.session.sessionManager, projectOfSessionDir(state.session.sessionManager.getSessionDir()));
  return {
    model: model === undefined ? null : { provider: model.provider, id: model.id },
    thinkingLevel: state.session.thinkingLevel,
    running: isRunning(agentId, state.session.sessionManager.getSessionId()),
    modelOverridden: hasModelOverride(state.session),
    activeTaskId: activeTaskId ?? null,
    usage: sessionUsage(state),
    context: context === undefined ? null : { percent: context.percent, window: context.contextWindow },
  };
}

/**
 * 请求体字节估算（Task 0012 · P1）：**图片 base64 编码后字节 + 文本 UTF-8 字节**。
 * 图片必须按**编码后**长度算（base64 比二进制大 1/3，网关限的是编码后的请求体）——
 * 按解码字节算会少算 25%，正因如此 0010 那套估算一直看着"还有余量"。
 * 只估算"随请求重发的全部历史"，不含系统提示与工具 schema（那部分留在 reserve 里）。
 * 这是观测值，不是策略：淘汰在 P3 才接。
 */
export function payloadEstimateOf(state: SessionState, projection?: ReturnType<SessionState["session"]["sessionManager"]["buildSessionProjection"]>): { images: number; text: number; estimated: number } {
  let images = 0;
  let text = 0;
  for (const message of (projection ?? state.session.sessionManager.buildSessionProjection()).messages) {
    // AgentMessage 是联合类型（含没有 content 的 bash 执行消息），按字段探测而不是强转
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") { text += Buffer.byteLength(content, "utf8"); continue; }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const block = part as { type?: string; data?: unknown; text?: unknown };
      if (block.type === "image" && typeof block.data === "string") images += block.data.length;
      else if (block.type === "text" && typeof block.text === "string") {
        let textBytes = Buffer.byteLength(block.text, "utf8");
        // P7b：引用化后，"会重注入的附件"按 base64 后字节计入（≈ 重注入后真正上线的尺寸）
        for (const ref of parseImageRefs(block.text)) {
          const fileBytes = attachmentFileSizeCached(ref);
          if (fileBytes > 0) images += Math.ceil(fileBytes / 3) * 4;
        }
        text += textBytes;
      }
    }
  }
  return { images, text, estimated: images + text };
}

/**
 * 会话的请求体画像（Task 0012 · P1）：估算 + 上限从哪来。
 * `limit === null` 表示没有任何来源 ⇒ P3 不会启用淘汰（宁可回落 token 压缩，也不猜数字）。
 */
export async function payloadMetaOf(state: SessionState): Promise<{
  images: number; text: number; estimated: number;
  /** 淘汰之后真正会发出去的估算（`estimated` 是存储量；两者不同，界面要显示这个） */
  effective: number;
  limit: number | null; source: Budget["source"] | null; triggerBytes: number | null; targetBytes: number | null;
}> {
  const model = state.session.model;
  const limits = await readLimits(resolveHome());
  const budget = resolveBudget({
    providerId: model?.provider ?? "",
    modelLimit: model?.inputLimits?.maxRequestBytes,
    config: limits.config,
    state: limits.state,
  });
  // 同一次投影复用（估算 + 淘汰各扫一遍即可，不重复构建）
  const projection = state.session.sessionManager.buildSessionProjection();
  const estimate = payloadEstimateOf(state, projection);
  const effectiveImages = budget === undefined
    ? estimate.images
    : planElision(imageSizesOf(projection.messages), budget).kept;
  return {
    ...estimate,
    effective: effectiveImages + estimate.text,
    limit: budget?.limit ?? null,
    source: budget?.source ?? null,
    triggerBytes: budget?.triggerBytes ?? null,
    targetBytes: budget?.targetBytes ?? null,
  };
}

/** 会话文件里最后一次 model_change（恢复时用它判断"模型是不是还是默认"）。 */
function sessionModelOf(manager: SessionManager): { provider: string; id: string } | undefined {
  const branch = manager.getBranch();
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === "model_change") return { provider: entry.provider, id: entry.modelId };
  }
  return undefined;
}

/** 标记"用户显式换过模型"的 Pi 自定义条目（不参与模型上下文；只用于区分默认/覆盖）。 */
const MODEL_OVERRIDE_ENTRY = "lifeos_model_override";
/** 标记"用户显式换过思考级别"（`/thinking`）：没有它才跟随 Agent 默认（C120）。 */
const THINKING_OVERRIDE_ENTRY = "lifeos_thinking_override";

type SessionManagerLike = ReturnType<typeof SessionManager.create>;

/** 只认 `/model` 写的标记；`legacy` 标记是早期错误逻辑补的，不再算数（否则默认永远跟不上）。 */
function hasOverrideIn(manager: SessionManagerLike): boolean {
  return manager.getBranch().some((entry) => {
    if (entry.type !== "custom" || entry.customType !== MODEL_OVERRIDE_ENTRY) return false;
    const data = entry.data as { legacy?: unknown } | undefined;
    return data?.legacy !== true;
  });
}

function hasModelOverride(session: HostedSession): boolean {
  return hasOverrideIn(session.sessionManager);
}

function hasThinkingOverrideIn(manager: SessionManagerLike): boolean {
  return manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === THINKING_OVERRIDE_ENTRY);
}

/**
 * 说清楚"这个模型为什么不能用"（Task 0017）。
 *
 * 为什么要这么麻烦：Pi 的原始错误是
 *   `Failed to resolve API key for provider "amr-link" from environment variable: AMR_LINK_API_KEY`
 * 混在多层错误里。用户看到的必须是“缺 AMR_LINK_API_KEY”，而不是“模型调用失败”。
 *
 * 变量名从**哪里**来：`models.json` 的 `apiKey` 字段（唯一事实源）。
 * 不用 `runtime.getRegisteredProviderConfig()`（那是给扩展注册用的，实测回落到 undefined），
 * 也不用 `runtime.config.getProvider()`（不在公开 `.d.ts` 上）。
 *
 * 只报“缺什么 + 怎么补”，不报值（凭据零泄露，`backend/code.md` §2.10）。
 */
function describeModelUnavailable(
  model: { provider: string; id: string },
  modelsConfig: Record<string, unknown>,
): string {
  const provider = modelsConfig[model.provider] as { apiKey?: unknown; name?: unknown } | undefined;
  const rawKey = typeof provider?.apiKey === "string" ? provider.apiKey : undefined;
  const label = `${model.provider}/${model.id}`;
  if (isCommandConfigValue(rawKey)) {
    return `${label} 的 API key 由命令提供（models.json 里 ! 开头的配置），命令执行失败或没返回内容`;
  }
  const refs = envRefsOf(rawKey);
  if (refs.length === 0) {
    // 明文 key 或 provider 自带的 env 约定：我们没有可指名的变量，只能报结果
    return rawKey === undefined ? `${label} 在 models.json 里没有配 apiKey` : `${label} 有 apiKey 但无法解析`;
  }
  const bad = refs
    .map((name) => ({ name, state: envRefState(process.env, name) }))
    .filter((item) => item.state.kind !== "ok");
  if (bad.length === 0) {
    // 变量都在且格式正常，但仍被拒：不是缺变量（可能被删了、或 Pi 判定更严）
    return `${label} 的凭据无法解析（环境变量 ${refs.join("、")} 看起来是设置了的）`;
  }
  return bad.map(({ name, state }) => {
    if (state.kind === "missing") return `缺少环境变量 ${name}`;
    if (state.kind === "empty") return `环境变量 ${name} 已设置但为空`;
    if (state.kind !== "malformed") return `环境变量 ${name} 不可用`;
    const why = state.reason === "quoted" ? "带了引号" : state.reason === "newline" ? "带了换行符" : "首尾有空格";
    return `环境变量 ${name} ${why}`;
  }).join("；");
}

/** 读 models.json 的 providers（唯一事实源；读不到就当空，不猜）。 */
async function readProvidersConfig(): Promise<Record<string, unknown>> {
  const path = process.env.LIFEOS_MODELS_PATH?.trim() || join(resolveHome(), "config", "models.json");
  const text = await readFile(path, "utf8").catch(() => "");
  if (text === "") return {};
  try {
    const data = JSON.parse(text) as { providers?: unknown };
    return typeof data.providers === "object" && data.providers !== null
      ? (data.providers as Record<string, unknown>)
      : {};
  } catch { return {}; }
}

/** 拼成给用户看的一句话（带“怎么补”的下一步）。 */
function formatModelUnavailable(
  model: { provider: string; id: string },
  detail: string,
  error?: unknown,
): string {
  const raw = error instanceof Error ? error.message.trim() : "";
  const head = `${model.provider}/${model.id} 不可用：${detail}`;
  // 补得上就告诉他怎么补；补不上（明文 key / 命令式）就把 Pi 原话附在后面
  const hint = detail.startsWith("缺少环境变量") || detail.startsWith("环境变量")
    ? "。请在 ~/.zshenv 里配置好这个变量后重启后端"
    : "";
  return raw === "" ? `${head}${hint}` : `${head}${hint}\n（原始错误：${raw.slice(0, 300)}）`;
}

/**
 * 会话启动失败（凭据不可用）：不让会话存在，否则后端会拿 Pi 偷换的模型继续跑。
 *
 * 这里抛出的错误最终落到 HTTP 400 或回合 error，两者都会把 message 显示给用户。
 */
async function adoptAgentDefault(
  session: HostedSession,
  manager: SessionManagerLike,
  modelRuntime: ModelRuntimeInstance,
  agentId: string,
): Promise<void> {
  const resolution = await resolveModelChoice(agentId);
  const agentDefault: ModelRef | undefined = resolution === undefined ? undefined
    : { provider: resolution.choice.defaultProvider, id: resolution.choice.defaultModel };
  const overridden = hasOverrideIn(manager);
  const decision = decideRestoreModel({
    stored: sessionModelOf(manager),
    agentDefault,
    overridden,
  });

  // "期望模型"分两种情况（Task 0017）：
  //   1. 用户用 /model 显式覆盖过 → 期望 = 覆盖的那个（`stored`）；
  //   2. 没覆盖过 → 期望 = Agent 默认。
  //
  // ⚠ 本次静默换模型的根因：以前只在 decision === "follow" 时调 setModel，
  // 而 decideRestoreModel 比较的是「文件里的 model_change」与「Agent 默认」——
  // 两者都是 amr-link 时判 "keep"（值相同，没必要跟随），于是**没有任何一行代码
  // 去看 session.model 到底是什么**。Pi 已经因为 amr-link 缺凭据把它偷偷换成了
  // deepseek-v4-pro（sdk.ts:224-249 的 findInitialModel），而我们一无所知。
  //
  // 所以：只要决定了"期望是谁"，就必须让**实际**等于它；不等就切回去，切不回去就报错。
  const expected = overridden ? sessionModelOf(manager) : agentDefault;
  if (expected === undefined) {
    // 既没覆盖也没默认：无可期望，交给 Pi 的回落（此时没有"用户的选择"可违背）
  } else {
    const wanted = modelRuntime.getModel(expected.provider, expected.id);
    if (wanted !== undefined) {
      const actual = session.model;
      const same = actual !== undefined && actual.provider === wanted.provider && actual.id === wanted.id;
      // decision 只决定"要不要主动跟随默认"，不决定"要不要保证实际=期望"：
      // 显式覆盖的会话已不等于默认，decision 是 keep，但实际仍可能被 Pi 换掉了。
      if (!same || decision === "follow") {
        try {
          await session.setModel(wanted);
        } catch (error) {
          // 切不回去 ⇒ 用户选的模型真的不可用。如实报，绝不留一个
          // "界面写 A、实际跑 B"的会话继续花钱。
          const detail = describeModelUnavailable(wanted, await readProvidersConfig());
          throw new Error(formatModelUnavailable(wanted, detail, error));
        }
      }
    }
  }

  // 思考级别同规则（C120）：没被 `/thinking` 覆盖过 → 跟随配置；覆盖过 → 保留。
  const wantThinking = resolution?.choice.defaultThinkingLevel;
  const thinkingDecision = decideRestoreThinking({
    stored: session.thinkingLevel,
    agentDefault: wantThinking,
    overridden: hasThinkingOverrideIn(manager),
  });
  if (thinkingDecision === "follow" && wantThinking !== undefined) {
    try { session.setThinkingLevel(wantThinking as ThinkingOption); } catch { /* 不支持该档位：保持原样 */ }
  }
}

/** 把新的默认思考级别同步给"没被 `/thinking` 覆盖过、且不在跑"的会话；返回改了几个。 */
export function applyAgentDefaultThinking(agentId: string, level: string): number {
  let applied = 0;
  for (const [sessionId, state] of stateOf(agentId).sessions) {
    if (isRunning(agentId, sessionId)) continue;
    if (hasThinkingOverrideIn(state.session.sessionManager)) continue;
    if (state.session.thinkingLevel === level) continue;
    try { state.session.setThinkingLevel(level as ThinkingOption); applied += 1; } catch { /* 不支持：跳过 */ }
  }
  return applied;
}

/** 把 Agent 的新默认模型同步给"没被 `/model` 覆盖过"的会话；返回实际改了几个。 */
export async function applyAgentDefaultModel(agentId: string, provider: string, modelId: string): Promise<number> {
  let applied = 0;
  for (const [sessionId, state] of stateOf(agentId).sessions) {
    if (hasModelOverride(state.session)) continue;
    // 正在跑的会话不在半路换模型（下一轮/重开时再跟随），避免一轮之内模型突变
    if (isRunning(agentId, sessionId)) continue;
    const model = state.modelRuntime.getModel(provider, modelId);
    if (model === undefined) continue;
    try {
      await state.session.setModel(model);
      applied += 1;
    } catch {
      // 不能切（比如 key 缺失）就保持原样：配置保存本身不应因为某个会话失败而失败
    }
  }
  return applied;
}

// —— 会话内的 Pi 原生能力（2026-10-19：全部对接 Pi AgentSession 的公开方法，不自己造）——

/**
 * 打断当前 run（`abort()` 会等 idle；runTurn 的 finally 照常发 done）。
 *
 * ## 返回值必须回答"真的打断了吗"（Task 0047）
 *
 * 旧实现只要会话在内存就 `return true`，于是**空闲会话**上的 abort 也说成功：
 * 用户点了停止 → 服务端 200 → 界面写「已请求打断」，可那一轮 30 秒前就结束了，
 * 用户又点又点（`evidence/backend-timeline.txt`：10:37:28/:33/:38 三次 200，之后没有新回合）。
 *
 * Pi 自己分得清这件事（`agent-session.js:1135` 的 `isStreaming` / `:1139` 的 `isIdle`，
 * 且 `abort()` 在空闲时是 no-op），我们却把这个事实丢了。
 * 这里用本模块**已有的唯一判据** `sessionBusyOf`（占位 ∪ isRunning，
 * `specs/code/backend/code.md` 2.18）——"有没有可打断的东西"与会话能否再起一轮是同一件事。
 *
 * 三种结局分开返回，调用方据此回 200/404 与真实的 `aborted` 布尔：
 * - `not-found`：会话不在内存（404）；
 * - `idle`：会话在、但此刻没有在跑的回合（200 + `aborted: false`，不是错误）；
 * - `aborted`：真的打断了一个在跑的回合。
 */
export type AbortResult = "aborted" | "idle" | "not-found";

export async function abortSession(agentId: string, sessionId: string): Promise<AbortResult> {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return "not-found";
  /*
   * 判据必须在 `abort()` **之前**取：`abort()` 会 `await waitForIdle()`，
   * 回来时 running 一定已经是 false，那时再判永远是 "idle"。
   */
  const wasRunning = sessionBusyOf(agentId, sessionId);
  if (!wasRunning) return "idle";
  abortRequested.add(`${agentId}\u0000${sessionId}`);
  await state.session.abort();
  return "aborted";
}

/**
 * 只取消"正在进行中的自动重试"，不打断整轮（Task 0007 · A2）。
 *
 * 为什么单独出来：Pi CLI 在重试退避期间按 Esc 调的是 `session.abortRetry()`
 * （pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts:3749-3752），
 * 不是 `abort()`。两者语义不同：取消重试 = "别试了，我要自己处理"；
 * abort = "整轮别跑了"。我们此前只有后者，用户在 7 秒倒计时里按 Esc 会把整轮打断。
 *
 * 返回 false 表示当前没有在重试（调用方据此决定是否退回到 abort 语义）。
 */
export function abortRetryOf(agentId: string, sessionId: string): boolean {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return false;
  if (!state.session.isRetrying) return false;
  state.session.abortRetry();
  return true;
}

/**
 * 生成中投入输入 → **进我们自己的队列**（E 阶段，用户 2026-11-30 拍板）。
 *
 * 与旧实现的区别：以前走 Pi 原生 `steer()` / `followUp()`，那是 `string[]`——
 * 没有 id、不能单条改/删/调序、重启就丢。现在写到 state/queued 下（见 session-queue.ts），
 * 由 `queue-dispatch.ts` 在回合结束时按顺序下发。
 *
 * 语义（三条）：
 * - 会话不在内存 → `session_not_found`；
 * - 会话**空闲** → `session_idle`（调用方改发新回合，不入队）；
 * - 会话**在跑** → 入队，返回 `queued`。
 *
 * 没有 `behavior` 参数：不存在"插话"这个概念（用户 2026-11-30：只有"发消息"和"打断"两个动作）。
 */
export type QueueVerdict = { queued: true } | { code: "session_idle" | "session_not_found" } | { code: "error"; message: string };

/** `queueSessionInput` 的空闲出口（缺省：`session_idle`）。 */
export type QueueSessionOptions = {
  /**
   * 空闲时也入队（`dispatchPeerTurn` 的占位失败补偿分支用）。
   * 那里已经确定这一轮起不来（在跑 / 已受理未开跑 / 冻结），消息只能落盘进队列；
   * 若仍回 `session_idle`，调用方会以为消息已送达，而它其实什么都没做。
   */
  whenIdle?: "enqueue";
};

export async function queueSessionInput(
  agentId: string,
  sessionId: string,
  text: string,
  origin: TurnOrigin = USER_ORIGIN,
  images: ImageAttachment[] = [],
  options: QueueSessionOptions = {},
): Promise<QueueVerdict> {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return { code: "session_not_found" };
  /*
   * 空闲 → 缺省当"新回合"处理（调用方回 session_idle）。
   * `whenIdle: "enqueue"` = 即使空闲也入队：`dispatchPeerTurn` 的**占位失败补偿分支**用它——
   * 那里已经确定这一轮起不来（在跑 / 已受理 / 冻结），消息只能落盘进队列；
   * 回 session_idle 会让调用方以为"改走新回合"，而它其实什么也没发（谎报已投递）。
   */
  if (!sessionBusyOf(agentId, sessionId) && options.whenIdle !== "enqueue") return { code: "session_idle" };
  try {
    /*
     * 来源记**完整 origin**（含 `initiatorSessionId` / `callId`）：`lifeos_send` 撞上目标在跑时，
     * 这两个字段是"完成 → 叫醒发起方"的唯一地址；只存 `{kind, agentId}` 会让排队这条路径断掉。
     * `lifeos_turn_origin` 条目仍然不写：队列项不是一轮，等真正下发时 `runTurn` 会写。
     *
     * `images` 随消息排队（2026-12-02 缺陷修复）：之前这里只收 text，
     * 用户附图排队后图被静默丢弃（前端清了附件、后端没存、下发没传）。
     */
    await enqueue(agentId, sessionId, { text, from: origin, ...(images.length > 0 ? { images } : {}) });
    return { queued: true };
  } catch (error) {
    return { code: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

/** 手动触发下发（打断之后用）：把队列里积的一次吃完（0019；单条时退化成旧的单条下发）。 */
export async function resumeQueue(agentId: string, sessionId: string): Promise<{ ok: true; sent: boolean } | { ok: false; code: string; message: string }> {
  if (sessionBusyOf(agentId, sessionId)) return { ok: false, code: "session_running", message: "会话正在跑，等它结束或先打断" };
  const sent = await dispatchPendingAfterTurn({ agentId, sessionId, ending: "done" });
  return { ok: true, sent: sent > 0 };
}

/**
 * 手动下发**指定的那一条**（Task 0029 单条立即发送）：用户心智在气泡上找发送 ——
 * 点哪条发哪条，其余顺序不变。忙判定与 `resumeQueue` 共用 `sessionBusyOf`
 * （backend 2.18：发言权只有一处判定）；下发走 `dispatchQueuedItem`（失败放回原位置）。
 */
export async function sendQueuedItemNow(agentId: string, sessionId: string, itemId: string): Promise<{ ok: true; sent: boolean } | { ok: false; code: string; message: string }> {
  if (sessionBusyOf(agentId, sessionId)) return { ok: false, code: "session_running", message: "会话正在跑，等它结束或先打断" };
  const result = await dispatchQueuedItem({ agentId, sessionId, itemId });
  if (!result.ok) return { ok: false, code: "queue_item_not_found", message: "找不到这条排队消息" };
  return { ok: true, sent: result.sent };
}

/** 压缩上下文（Pi `compact()`：会先 abort 当前 run）。 */
export async function compactSession(agentId: string, sessionId: string): Promise<{ ok: true; summary: string } | { ok: false; message: string }> {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) {
    // 失败留痕（Task 0041 · P3）：以前这里只有一句返回值，事后查不到“为什么没压成功”。
    void log.warn("agent-host", "compactSession", "压缩失败：会话不在内存态", { sessionId, agentId });
    return { ok: false, message: "找不到这个会话" };
  }
  try {
    const result = await state.session.compact();
    return { ok: true, summary: result.summary };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 失败必须可观察（backend/code.md 2.9）：
    //   · 实测代价（01-background §2）：一个会话因为压缩没发生 / 压不动，连续 6 轮回复被截断，
    //     而日志里**一条都没有**——事后完全无法定位。
    //   · 只写事实与 ID，不写摘要正文 / 凭据（backend/code.md 2.10）。
    void log.warn("agent-host", "compactSession", "压缩失败", {
      sessionId, agentId, details: { message },
    });
    return { ok: false, message };
  }
}

export type SetTaskResult =
  | { ok: true; taskId: string }
  | { ok: false; reason: "session_not_found" | "task_not_found" | "task_ambiguous" };

/** 切换会话当前 Task：只影响下一轮；当前正在跑的轮次已装配完，不会被中途改写。 */
export async function setSessionTask(agentId: string, sessionId: string, taskId: string, featureId?: string): Promise<SetTaskResult> {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return { ok: false, reason: "session_not_found" };
  const projectId = projectOfSessionDir(state.session.sessionManager.getSessionDir());
  const tasks = await listTasks({ agentId, projectId });
  /*
   * 同号消歧（Task 0066）：Task ID 只在 feature 内唯一（协议 §3.7）。
   * 改前用 `find()` 取第一条 —— coder 有两条 `0034`、frontend-developer 有 `0001`–`0009` 两套，
   * 于是“切 Task”可能切到**另一个 feature 的同号 task**，并把错的 scope 写进会话（脏数据，不可逆）。
   * 规则：给了 featureId 就只在该 feature 里找；没给且命中多条 → 报 `task_ambiguous`，**不猜**。
   */
  const candidates = tasks.filter((item) => item.id === taskId && (featureId === undefined || item.featureId === featureId));
  if (candidates.length === 0) return { ok: false, reason: "task_not_found" };
  if (candidates.length > 1) return { ok: false, reason: "task_ambiguous" };
  const target = candidates[0]!;
  // 切 Task → 整条替换 scope（feature 跟着 task 走，不出现两个字段各写各的）。
  await setSessionScope(state.session.sessionManager, {
    projectId, featureId: target.featureId, taskId,
  }, agentId);
  // T0：不再写 state.taskId——指针（上一行）是唯一事实源，四个读点都从它现读。
  /*
   * 切 Task → 推一行补丁（同理不 broadcast 让所有人重取整个列表）。
   * **必须带 `featureTitle`**（Task 0009）：补丁里的 `task` 是整块替换，漏一个字段 =
   * 切完 Task 行上的 feature 名回退成裸 id，直到下一次刷新（0005 · P1-1 踩过同一个坑）。
   */
  const featureTitle = await readFeatureTitle(projectId, target.featureId);
  // 0006c4：补丁里的 `task` 是整块替换 → groupId 也要跟着（无组/损坏缺席，不落键）。
  const groupId = await readTaskGroupId(target.docPath);
  rowPatches().pushNow(agentId, sessionId, projectId, {
    task: {
      id: target.id, title: target.title, status: target.status, type: target.type, featureId: target.featureId,
      ...(featureTitle !== undefined ? { featureTitle } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
    },
  });
  return { ok: true, taskId };
}

/** Pi 的思考档位（agent 包 types.ts）：路由用它做入参校验，界面用同一份。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

/** 切模型的结果：三种失败要分开报（会话不在 / 清单里没有 / Pi 拒绝，含无 API key）。 */
export type SetModelResult =
  | { ok: true }
  | { ok: false; reason: "session_not_found" }
  | { ok: false; reason: "model_not_found" }
  | { ok: false; reason: "rejected"; message: string };

/** 会话级切模型（Pi `setModel()`，ModelRuntime 解析出 Model）。 */
export async function setSessionModel(agentId: string, sessionId: string, provider: string, modelId: string): Promise<SetModelResult> {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return { ok: false, reason: "session_not_found" };
  const model = state.modelRuntime.getModel(provider, modelId);
  if (model === undefined) return { ok: false, reason: "model_not_found" };
  try {
    await state.session.setModel(model);
    // 显式覆盖标记：之后 Agent 默认变化时，这个会话不跟随（Pi 的 model_change 不区分"默认/覆盖"）
    state.session.sessionManager.appendCustomEntry(MODEL_OVERRIDE_ENTRY, { provider, modelId, at: new Date().toISOString() });
    return { ok: true };
  } catch (error) {
    // Pi 在 provider 没配 key 时抛 "No API key for provider/model"：原样带回界面，不吞成"找不到"
    return { ok: false, reason: "rejected", message: error instanceof Error ? error.message : String(error) };
  }
}

/** 会话级思考级别（Pi `setThinkingLevel()` 会把不支持的值夹取到可用档位）。 */
export function setSessionThinking(agentId: string, sessionId: string, level: ThinkingLevelName): { ok: true; level: string } | { ok: false } {
  const state = stateOf(agentId).sessions.get(sessionId);
  if (state === undefined) return { ok: false };
  state.session.setThinkingLevel(level);
  state.session.sessionManager.appendCustomEntry(THINKING_OVERRIDE_ENTRY, { level, at: new Date().toISOString() });
  return { ok: true, level: state.session.thinkingLevel };
}


/**
 * 按出现顺序取会话里"会被发出去的图片字节"：inline 取 base64 长度；引用取附件的 base64 等价。
 * 与 `planElision` 配套 → meta.effective 与真实发送共用同一套规则（P7b 实测：不共用会显示 418B / 实发 560KB）。
 */
function imageSizesOf(messages: readonly unknown[]): number[] {
  const sizes: number[] = [];
  for (const message of messages) {
    const content = (message as { content?: unknown } | null | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const part = block as { type?: string; data?: unknown; text?: unknown };
      if (part.type === "image" && typeof part.data === "string") { sizes.push(part.data.length); continue; }
      if (part.type === "text" && typeof part.text === "string") {
        for (const ref of parseImageRefs(part.text)) {
          const fileBytes = attachmentFileSizeCached(ref);
          if (fileBytes > 0) sizes.push(Math.ceil(fileBytes / 3) * 4);
        }
      }
    }
  }
  return sizes;
}

/**
 * 从会话文件推断"最近一次回合是怎么结束的"（Task 0005 · P8 迁移用）。
 *
 * 读最后一条 assistant 的 `stopReason` / `errorMessage`，交给 `classifyFailure`
 * —— 与实时路径（`runTurn` 的 catch、`sessionRowsOf` 的 failure 判定）**同一个分类器**，
 * 不另写一套规则。
 *
 * 找不到（文件删了 / 没有 assistant 消息）→ undefined，不编造。
 */
async function outcomeOfSessionFile(agentId: string, sessionId: string): Promise<
  { outcome?: TurnOutcome; lastFailureAt?: string; lastFailureKind?: FailureKind } | undefined
> {
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return undefined;
  const text = await readFile(found.path, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  let last: { stopReason?: string; errorMessage?: string; hasContent: boolean } | undefined;
  // 失败要**独立**记最后一次：会话可能失败多次后成功，只留"最后一条 assistant"会把失败全丢掉。
  // （用户实测：某会话 08:32/09:19/09:34 失败、09:39 成功 → 界面上看不到任何失败。）
  let lastFailureAt: string | undefined;
  let lastFailureKind: FailureKind | undefined;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string; timestamp?: string;
        message?: { role?: string; stopReason?: unknown; errorMessage?: unknown; content?: unknown };
      };
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const raw = entry.message;
      const content = Array.isArray(raw.content) ? raw.content : [];
      const hasContent = content.some((block) => {
        const b = block as { type?: string; text?: string };
        return b.type === "text" ? (b.text ?? "").trim() !== "" : true;
      });
      last = {
        ...(typeof raw.stopReason === "string" ? { stopReason: raw.stopReason } : {}),
        ...(typeof raw.errorMessage === "string" && raw.errorMessage.trim() !== "" ? { errorMessage: raw.errorMessage.trim() } : {}),
        hasContent,
      };
      if (raw.stopReason === "error") {
        const kind = classifyFailure(last);
        if (kind !== undefined && kind !== "aborted" && typeof entry.timestamp === "string") {
          lastFailureAt = entry.timestamp;
          lastFailureKind = kind;
        }
      }
    } catch { /* 坏行跳过 */ }
  }
  if (last === undefined) return undefined;
  const kind = classifyFailure(last);
  // 被用户打断（aborted）不算"完成"，也不算"异常结束"：实时路径同样不给它记终态。
  const outcome = kind === "aborted" ? undefined : kind === undefined ? { state: "done" as const } : { state: "error" as const, failureKind: kind };
  return { ...(outcome !== undefined ? { outcome } : {}), ...(lastFailureAt !== undefined ? { lastFailureAt } : {}), ...(lastFailureKind !== undefined ? { lastFailureKind } : {}) };
}

/** 每个家目录只清理一次孤儿未读（启动后第一次建立事件流前）。 */
const viewsPruned = new Set<string>();
export async function pruneSessionViewsOnce(): Promise<void> {
  const home = resolveHome();
  if (viewsPruned.has(home)) return;
  viewsPruned.add(home);
  await sessionViewsReady();
  // 旧记录回填项目（状态映射的项目层需要），回填不到的再按孤儿清理
  await sessionViewsOf().backfill((agentId, sessionId) => projectIdOfSession(agentId, sessionId)).catch(() => undefined);
  // 旧记录回填终态（本轮新增字段）：不迁移的话，用户打开界面看到全 0
  const filled = await sessionViewsOf().backfillOutcomes((agentId, sessionId) => outcomeOfSessionFile(agentId, sessionId)).catch(() => 0);
  if (filled > 0) void log.info("agent-host", "pruneSessionViewsOnce", "回填旧记录的终态", { details: { filled } });
  await sessionViewsOf().prune((agentId, sessionId) => sessionExists(agentId, sessionId)).catch(() => undefined);
}

/** 删除会话：移除文件与内存态；正在运行的拒绝。 */
export async function deleteSession(agentId: string, sessionId: string): Promise<"deleted" | "not_found" | "running"> {
  const state = stateOf(agentId);
  if (isRunning(agentId, sessionId)) return "running";
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined && !state.sessions.has(sessionId)) return "not_found";
  if (found !== undefined) await rm(found.path, { force: true });
  // 附件可能仍被**其它**会话引用（内容 hash 共享）→ 只清"无人引用 + 7 天前"的孤儿（P8①）。
  // 失败不影响删会话本身：附件多留只是占磁盘，误删才是事故。
  void gcAttachments(resolveHome())
    .then((result) => {
      if (result.removed > 0) {
        void log.info("agent-host", "gcAttachments", "清理孤儿附件", {
          details: { removed: result.removed, removedBytes: result.removedBytes, kept: result.kept, scannedRefs: result.scannedRefs },
        });
      }
    })
    .catch(() => undefined);
  // **先取状态再清索引**：删完之后这些事实就没了，客户端要靠它把助手行的数字减掉。
  // 判定与 `aggregateStatus()` 共用同一个 `aggregateSlotOf()` —— 两边说两套话就会对不上。
  const slot = aggregateSlotOf(agentId, sessionId);
  const projectId = found !== undefined ? projectOfSessionDir(found.dir) : undefined;
  sessionViewsOf().forget(agentId, sessionId);   // 已删会话不得留下未读点
  state.sessions.delete(sessionId);
  state.pending.delete(sessionId);
  /*
   * 排队区随会话一起消失（E 阶段）：队列是"这条会话还欠着的话"，
   * 会话都没了还留着，下次同 id 复用时会把死消息发给新会话。
   * 失败不阻断删除（队列是附属数据，删不掉只是占一点磁盘）。
   */
  await clearQueued(agentId, sessionId).catch(() => 0);
  // 通知其他连接把这一行移除（Task 0005 · P8 补）：不通知的话，别的标签页的助手列数字
  // 会一直停在旧值，直到它自己刷新。与 renameSession / setSessionTask 走同一条补丁通道。
  // 带上 `was`：客户端据此把助手行/项目行的对应数字减一（否则行没了数字还在）。
  rowPatches().pushNow(agentId, sessionId, projectId, { removed: true, ...(slot !== undefined ? { was: slot } : {}) });
  return "deleted";
}

/** 重命名会话：写 Pi 的 `session_info` 展示名（列表标题优先用它，否则回退首句）。 */
export async function renameSession(agentId: string, sessionId: string, name: string, cwd?: string): Promise<boolean> {
  const loaded = stateOf(agentId).sessions.get(sessionId);
  if (loaded !== undefined) {
    loaded.session.sessionManager.appendSessionInfo(name);
    pushTitlePatch(agentId, sessionId, projectOfSessionDir(loaded.session.sessionManager.getSessionDir()), name);
    return true;
  }
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return false;
  /*
   * 与 `getSession()` **同一句纪律**：绝不把 `undefined` 交给 Pi（reviewer 0005 · P7-c r4 的 P2-C）。
   *
   * `SessionManager.open(path, dir, cwd)` 内部是 `cwdOverride ?? header.cwd ?? process.cwd()` ——
   * 传 `undefined` 时，头里 cwd 为空的会话会落到 `process.cwd()`（后端启动目录）。
   * 上一轮把 `getSession()` 的这一条定了，这一处没同步；现在两个"交给 Pi 的 cwd"走同一个函数。
   */
  const effectiveCwd = cwd ?? await cwdForSession(agentId, sessionId);
  SessionManager.open(found.path, found.dir, effectiveCwd).appendSessionInfo(name);
  pushTitlePatch(agentId, sessionId, projectOfSessionDir(found.dir), name);
  return true;
}

/**
 * 标题变了 → 推一行补丁（任务 0005 · 用户要求"不许刷新才更新"）。
 *
 * 为什么不 broadcast `agents_changed`：那会让**所有**客户端重取**所有**项目的整个列表
 * （实测 1+N 次请求、每次全扫 JSONL）。标题是一个字段的变化，就只推那个字段。
 */
function pushTitlePatch(agentId: string, sessionId: string, projectId: string | undefined, raw: string): void {
  rowPatches().pushNow(agentId, sessionId, projectId, {
    title: { raw, display: displayTitleOf(raw) },
  });
}

type TextBlock = { type: "text"; text: string };
type ThinkingBlock = { type: "thinking"; text: string; /** 正文未下发，展开时按需取（P8） */ deferred?: true };
type ToolCallBlock = { type: "toolCall"; id?: string; name: string; arguments: unknown; result?: string; isError?: boolean;
  /**
   * 这次工具调用产生的**对端会话 id**（只有 `lifeos_ask` / `lifeos_send` 有）。
   *
   * 为什么由后端给：前端曾经从结果文本里正则抓 `session <uuid>`，
   * 而后端在 Task 0014 把输出改成了 `session: <uuid>`（多一个冒号）——
   * 正则从此失配，「查看对话过程」入口静默消失 16 天（2026-11-19 用户报"侧边栏弄丢了"）。
   * 结构化字段不依赖文案格式：改文案不会再打断功能。
   */
  peerSessionId?: string;
  /**
   * 结果正文没下发（Task 0044 · P1），展开时按需取。
   * 与 `deferred?: true`（思考正文）同一手法：**只在确实没下发时出现**。
   */
  resultDeferred?: true;
  /** `arguments` 只下发了单行预览字段，展开时按需取全文。 */
  argumentsDeferred?: true;
  /**
   * 结果正文的**原始长度**（字符）。有它就等于"有结果"。
   *
   * 为什么必须有：前端用 `block.result !== undefined` 判"这个工具完成了没有"
   *（`frontend/src/api/tool-state.ts`）。正文不下发时 `result` 是 undefined，
   * 没有这个字段，已完成的工具会显示成"未完成"。
   * 参考 lobe-chat `packages/types/src/message/common/tools.ts:88-93` 的 `contentLength`，
   * 它的契约注释写的就是这件事。
   */
  resultLength?: number;
  /**
   * 这个工具调用**此刻是否还在跑**（Task 0034 · P2）。
   *
   * 为什么由后端给：前端 `Message.tsx` 的 `live` 只认 `block.running`，
   * 而历史全量加载走的正是 `messagesOf()` —— 后端不标，前端就把"正在跑"判成"未完成"
   * （M1 真机实测：刷新后 `meta.running: true` 却显示「未完成」+「正在生成中（上一轮曾被中断）」）。
   *
   * **只在为 true 时出现**（与 `deferred?: true` 同一手法）：有 result 的块永远不标，
   * 所以"已完成"不会被误标成"执行中"。
   */
  running?: true;
  /** 图片：`url` = 按需取回（P3-S1）；`data` = 老会话内联（D8 不迁移）。两者必有其一。 */
  images?: Array<{ url?: string; data?: string; mimeType: string }>;
  /** 工具结果的产生时刻（ms，= Pi `toolResult.timestamp`）。
   *  墙钟耗时要靠它做终点：工具执行时间不在 assistant.durationMs 里（Task 0015 · P4）。 */
  resultAt?: number; };
type ImageBlock = { type: "image"; data?: string; url?: string; mimeType: string };
/**
 * 压缩卡（P7-S9，2026-11-17 用户实测「怎么感觉 session 被截断了呢？Session 历史消息看不到了」）。
 *
 * Pi 的压缩语义：最新那条 compaction 的 `firstKeptEntryId` 之前的条目**不再进入模型上下文**，
 * 用一段摘要代替（pi `session-manager.ts:476-512` 的 `buildContextEntries`）。
 * 而 `messagesOf()` 读的正是这个**模型上下文投影** → 压缩后那 21 条提问在界面上凭空消失，
 * 且**没有任何提示**。磁盘上一条都没少：实测该会话文件 2,970 条目、22 条提问全在，
 * 但投影只剩 186 条消息（其中 user 仅 1 条）。
 *
 * 摘要本身就是一条该显示的消息（参考 pi-web `MessageView.tsx:262` → `CompactionMessageView`，
 * 文案「此处之前的会话历史已压缩为以下摘要」；数据来自 `lib/session-reader.ts:399-410`）。
 * 放成 block 而不是给 Message 加字段：渲染层按块类型分支已有通路，不必把新字段从 App 透传到 MessageView。
 */
type CompactionBlock = {
  type: "compaction";
  /** Pi 生成的摘要正文（压缩后代替历史的那段文字）。 */
  summary: string;
  /** 压缩前的上下文 token 数（Pi 自己记的 `tokensBefore`）。 */
  tokensBefore: number;
};
type MessageBlock = TextBlock | ThinkingBlock | ToolCallBlock | ImageBlock | CompactionBlock;

/** 会话历史里已有的图片总字节：会话图片预算（不是张数）的计量依据。 */
export function sessionImageBytesOf(state: SessionState): number {
  let total = 0;
  for (const message of state.session.sessionManager.buildSessionProjection().messages) {
    if (message.role !== "user") continue;
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const image = part as { type?: string; data?: unknown; text?: unknown };
      if (image.type === "image" && typeof image.data === "string") {
        const padding = image.data.endsWith("==") ? 2 : image.data.endsWith("=") ? 1 : 0;
        total += Math.max(0, Math.floor((image.data.length * 3) / 4) - padding);
        continue;
      }
      // P7b：引用化后用户图在文本里 → 按附件文件**二进制字节**计（与 inline 同口径，16MB 准入不被静默废掉）
      if (image.type === "text" && typeof image.text === "string") {
        for (const ref of parseImageRefs(image.text)) total += attachmentFileSizeCached(ref);
      }
    }
  }
  return total;
}

/**
 * 从会话状态反查它属于哪个 Agent。
 *
 * 为什么需要：`messagesOf(state)` 的参数只有 `state`，但"这一轮在不在跑"的判定是
 * `isRunning(agentId, sessionId)`（`src/session-runtime.ts:29`）——必须知道 agentId。
 * 反过来把 agentId 传进 `messagesOf` 要改 10+ 个调用点，不值得；在 store 里查一次是 O(agent 数)。
 */
function agentIdOfSession(target: SessionState, sessionId: string): string | undefined {
  /*
   * `agents` 的键是 `${home}\u0000${agentId}`（`stateKey`，见上），**不是裸 agentId**。
   * 直接把 key 当 agentId 传进 `isRunning()` 会永远查不到（它按
   * `resolveHome()\u0000agentId` 再拼一次）—— 这就是本函数第一版把 T-A5 测红的原因。
   */
  for (const [key, agentState] of agents) {
    if (agentState.sessions.get(sessionId) !== target) continue;
    const sep = key.indexOf("\u0000");
    return sep === -1 ? key : key.slice(sep + 1);
  }
  return undefined;
}

/** 消息（含结构化块）：text/thinking/toolCall 按 Pi 真实内容块返回，toolResult 挂回对应调用
 * （参考 Pi Web MessageView 的展示数据；兼容字段 text 保留给纯文本消费者）。
 *
 * `streaming`（Task 0015 · P2）：**只在会话正在跑、且这是最后一条 assistant 消息时**给出 `true`，
 * 其余情况**不出现该字段**（不是 `false`）。
 * 为什么要它：前端切会话时会 `setMessages(history)`，而历史接口以前从不带"在跑"，
 * 于是同一轮在"停留"与"切回"两种情形下 `messageLive` 一真一假——过程区一会展开一会折叠的根源
 * （`frontend/src/App.tsx:2953-2971` 的 `messageLive` 就是读它）。
 * 为什么不放前端补：运行真相在服务端（`specs/code/architecture` §2.4）；peer、历史接口共用同一份。
 */
/**
 * 一份"条目列表"——`messagesOf` 的唯一入参形状。
 *
 * 抽出来的原因（Task 0042 · P4）：**显示投影**与**模型投影**要读不同的条目列表，
 * 但之后的块组装（thinking 按需、toolResult 挂回、failure 分类、peer 句柄…）必须**同一份代码**，
 * 否则两条路径会漂（`specs/code/api/api.md` 2.7「一个形状一处实现」）。
 */
type ProjectedEntry = { sourceEntry: Record<string, unknown>; messages: readonly PiMessageLike[] };
/** Pi 投影出来的消息（形状由 Pi 决定，我们只读 role/content/usage 等字段）。 */
type PiMessageLike = { role: string; content?: unknown; isError?: unknown } & Record<string, unknown>;

/**
 * **显示投影**（Task 0042 · P4）：读**整条分支**的原始 entries，而不是模型上下文投影。
 *
 * ## 为什么要分开
 *
 * `messagesOf()` 读的是 Pi 的 `buildSessionProjection()` —— 它是**模型上下文**：
 * 压缩之后 `firstKeptEntryId` 之前的条目不再进入投影。于是界面上那 129 条提问凭空消失
 * （实测 `01a21597`：原始 130 条 user，投影只剩 1 条），用户说"往上滚看不到历史"。
 *
 * pi-desktop 的 ADR 0030 把这条写成硬约束：
 * > the host appends a typed checkpoint line to the session JSONL and **never deletes, rewrites,
 * > or hides visible messages**; only the newest valid checkpoint rebuilds model context
 *
 * 所以显示侧改成"读整条分支 + 按 `firstKeptEntryId` 摆压缩卡"，模型侧一个字不动。
 *
 * ## 压缩卡放哪（与 pi-desktop 的 `throughMessageId` 同义）
 *
 * 它放在 `firstKeptEntryId` **那条之前** —— 语义是"从这里往前被压成摘要了"。
 * 旧实现把它放投影第一条（因为投影里它就是第一条），那是因为投影只剩压缩后的内容；
 * 换成完整分支后，放第一条就变成"整个会话开头被压缩"，与事实不符。
 */
export function displayMessagesOf(state: SessionState, options: { deferThinking?: boolean; deferToolPayload?: boolean } = {}) {
  return buildMessages(displayEntriesOf(state), state, options);
}

/**
 * 显示投影的条目列表：整条分支 + 压缩卡按 `firstKeptEntryId` 前插。
 *
 * 三件事与模型投影不同（都对着 ADR 0030）：
 * 1. **不应用 `context_edit`**：用户看到的应该是他当时看到的，不是模型被改写后看到的；
 * 2. **不丢被压缩的条目**：`getBranch()` 给的是完整分支（实测 6478 条 / 130 条 user）；
 * 3. **压缩卡按 `firstKeptEntryId` 定位**，不再固定第一条。
 */
function displayEntriesOf(state: SessionState): readonly ProjectedEntry[] {
  const manager = state.session.sessionManager;
  const leafId = manager.getLeafId() ?? undefined;
  const branch = manager.getBranch(leafId) as unknown as readonly Record<string, unknown>[];
  /*
   * 压缩卡从**全部条目**里收，不只从分支里收。
   *
   * 为什么：`getBranch()` 只沿 parentId 链走，而 compaction 在某些历史数据里
   * 是"旁支"（append 之后没有条目把 parent 指向它）—— 只扫分支就会把那张卡**整个丢掉**，
   * 那等于又回到"压缩发生了但界面不说"。异常数据也要显示，只是位置退到末尾。
   */
  const branchIds = new Set(branch.map((entry) => entry["id"]).filter((id): id is string => typeof id === "string"));
  const cardsByKept = new Map<string, Record<string, unknown>[]>();
  const orphanCards: Record<string, unknown>[] = [];
  for (const entry of manager.getEntries() as unknown as readonly Record<string, unknown>[]) {
    if (entry["type"] !== "compaction") continue;
    const kept = entry["firstKeptEntryId"];
    if (typeof kept !== "string" || kept === "" || !branchIds.has(kept)) {
      // 被摘要的边界不在当前分支上（换过分支/历史数据）：卡补在末尾，别丢
      orphanCards.push(entry);
      continue;
    }
    const list = cardsByKept.get(kept);
    if (list === undefined) cardsByKept.set(kept, [entry]);
    else list.push(entry);
  }
  const out: ProjectedEntry[] = [];
  for (const entry of branch) {
    // 压缩条目本身不产生消息：它的卡片在 `firstKeptEntryId` 那里插入（见上面）
    if (entry["type"] === "compaction") continue;
    const id = entry["id"];
    const cards = typeof id === "string" ? cardsByKept.get(id) : undefined;
    if (cards !== undefined) {
      for (const card of cards) out.push(cardEntry(card));
    }
    out.push({ sourceEntry: entry, messages: messagesOfEntry(entry) });
  }
  if (orphanCards.length > 0) {
    void log.warn("agent-host", "displayEntriesOf", "压缩卡的 firstKeptEntryId 不在当前分支里，卡片补在末尾", {
      details: { cards: orphanCards.length },
    });
    for (const card of orphanCards) out.push(cardEntry(card));
  }
  return out;
}

/** 把一条 `compaction` entry 包成"只有一条 compactionSummary 消息"的投影条目。 */
function cardEntry(entry: Record<string, unknown>): ProjectedEntry {
  return {
    sourceEntry: entry,
    messages: [{
      role: "compactionSummary",
      summary: typeof entry["summary"] === "string" ? entry["summary"] : "",
      tokensBefore: typeof entry["tokensBefore"] === "number" ? entry["tokensBefore"] : 0,
      timestamp: entry["timestamp"],
    }],
  };
}

/** 单条 entry → 它投影出的消息（`sessionEntryToContextMessages` 的薄包装，便于替换实现）。 */
function messagesOfEntry(entry: Record<string, unknown>): readonly PiMessageLike[] {
  return sessionEntryToContextMessages(entry as never) as unknown as readonly PiMessageLike[];
}

function buildMessages(
  entryList: readonly ProjectedEntry[],
  state: SessionState,
  options: { deferThinking?: boolean; deferToolPayload?: boolean } = {},
) {
  // Pi 的失败信息（stopReason=error 时的 errorMessage）必须透出：否则界面只看到空回复、不知道为什么
  // durationMs / tokens（2026-11-02）：过程条要数“花了多久 / 多少 token”，两者都在 assistant 消息上，不在块里
  const out: Array<{
    role: string; text: string; blocks: MessageBlock[]; at?: number; error?: string; failure?: FailureKind;
    durationMs?: number; tokens?: number;
    /**
     * 这一条 user 消息是谁说的（Task 0014 · D8′）。只出现在 `role === "user"` 上：
     * assistant 的说话人就是会话所属 Agent，不需要字段。老会话没记 origin → `kind:"user"`，
     * 与今天的界面行为一致（Open WebUI `chats.py:438` 的“有就记、没有就回落”同一口径）。
     */
    speaker?: TurnOrigin;
    /**
     * Pi 的回合终态原样透出（Task 0007）：前端要按与后端**同一张表**判定"这一轮算不算失败"，
     * 就必须拿到同一个输入。在此之前前端只看得到 text/error，只能用"文本是否为空"猜，
     * 于是出现"提示条说可以点重新发送、按钮不出现"。不做任何判断，只搬运。
     */
    stopReason?: string;
    /** ★ 消息身份（Task 0003 · P1）：session entry 的 id。
     *  批注要挂到"哪条消息"上，没有稳定 id 就只能挂 index，而 index 会随重渲染/切换漂移。
     *  实测：一个 entry 恰好对应一条消息（398 条消息 0 个多产出），entry.id 全局唯一。 */
    id: string;
    /** 这一段是否还在追加（Task 0015 · P2）：只在"本会话正在跑 + 这是最后一条 assistant"时为 `true`。 */
    streaming?: true;
  }> = [];
  // 时间来自**条目**（session entry 的 timestamp），不是消息本身：投影里的消息没有时间字段。
  // 失败块要显示"什么时候失败的"，否则历史失败会被误读成当前状态（2026-10-26 实测）。
  const entries = entryList;
  // 身份配对（Task 0014）：origin 是 plain custom 条目（本身不产生消息），
  // 所以按条目顺序走一遍：记住最近一条 origin，**用完即清**（一条 origin 只管紧接的那条 user）。
  // 不用“最后一条 origin”是因为历史里可能有多轮：那样整段历史都会变成同一个说话人。
  let pendingSpeaker: TurnOrigin | undefined;
  /*
   * 对端句柄的**读路径补位**（Task 0034 · P1 · P0-1，reviewer 0005）：
   * `lifeos_peer_call` 是 ask/send 拿到对端会话 id 时落的 plain custom 条目，
   * 位置在 assistant（含 toolCall）**之后**、toolResult **之前**。
   * 先收集成 Map、循环结束后统一补 —— 因为 ask 的 result 可能 10–30 分钟才到，
   * 甚至永远不到（刷新/切走/重启），不能靠"结果随后就来"。
   */
  const peerCalls = peerCallsOf(entries as never);
  const items = entries.flatMap((entry, entryIndex) => {
    const source = entry.sourceEntry as { type?: string; customType?: string; data?: unknown };
    if (source.type === "custom" && source.customType === TURN_ORIGIN_ENTRY) {
      const parsed = parseOrigin(source.data as { kind?: unknown; agentId?: unknown; name?: unknown; via?: unknown } | undefined);
      // `kind:"user"` 的 origin 与“没有 origin”在展示上等价，但**记下来**仍然有意义：
      // 它能把“用户亲自发”与“老会话没记录”区分开（读侧不靠猜）。
      pendingSpeaker = parsed;
      return [];
    }
    const raw = (entry.sourceEntry as { timestamp?: unknown }).timestamp;
    const parsed = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    const at = Number.isNaN(parsed) ? undefined : parsed;
    // 消息身份取 entry 的 id（消息体内没有 id，实测 398 条消息的 message 都没有 id 字段）。
    // 兜底：理论上不该为空；真为空时给一个稳定占位并记 warn，绝不输出 undefined
    //（否则前端拿不到批注挂载点，且 JSON 里该字段会被整个丢掉）。
    const rawId = (entry.sourceEntry as { id?: unknown }).id;
    let id = typeof rawId === "string" && rawId !== "" ? rawId : "";
    if (id === "") {
      id = `entry-${entryIndex}`;
      void log.warn("agent-host", "messagesOf", "session entry 缺少 id，已降级为占位", { details: { entryIndex } });
    }
    return entry.messages.map((message) => {
      // 一条 origin 只配对**下一条 user 消息**；碰到别的 role 不消耗（工具结果可能夹在中间）。
      const speaker = message.role === "user" && pendingSpeaker !== undefined ? pendingSpeaker : undefined;
      if (speaker !== undefined) pendingSpeaker = undefined;
      return { message, at, id, speaker };
    });
  });
  for (const { message, at, id, speaker } of items) {
    /*
     * 压缩摘要（P7-S9）：投影里它的 role 是 `compactionSummary`（pi `messages.ts:61-67`）。
     * 此前这里**没有这个分支** → 它落到循环末尾被静默丢弃 → 界面上压缩点之前的历史"无声消失"。
     * 挂在 `role: "assistant"` 上而不是新造角色：前端 `Message.role` 只有 user/assistant，
     * 新角色会被 `groupIntoSpans` 当成"某轮的回复"折进过程条，卡片就再也看不见了。
     * 位置由 pi 决定：`buildContextEntries` 把它放在**第一个**（它前面的一切都已不在上下文里）。
     */
    if (message.role === "compactionSummary") {
      const summaryMessage = message as unknown as { summary?: unknown; tokensBefore?: unknown };
      out.push({
        role: "assistant", text: "", id,
        blocks: [{
          type: "compaction",
          summary: typeof summaryMessage.summary === "string" ? summaryMessage.summary : "",
          tokensBefore: typeof summaryMessage.tokensBefore === "number" ? summaryMessage.tokensBefore : 0,
        }],
        ...(at !== undefined ? { at } : {}),
      });
    } else if (message.role === "user") {
      const text = textOf(message);
      // 图片必须保留：否则用户发出后刷新就看不到自己发的图（本期需求第 3 条）
      const blocks: MessageBlock[] = [];
      if (text !== "") blocks.push({ type: "text", text });
      for (const part of Array.isArray(message.content) ? message.content : []) {
        const image = part as { type?: string; data?: unknown; mimeType?: unknown };
        if (image.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string") {
          blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
        }
      }
      /*
       * 用户图（P3-S1 同改）：D7 之后用户消息里只有引用行，改之前这里按附件目录**读回 base64**；
       * 现在同样换成 URL（同一类字节，没有理由只改工具图）。
       * 老会话的内联图块（上面那个 for 循环）原样保留 —— 不迁移历史（D8）。
       */
      for (const refBlock of imageRefBlocksOf(message)) blocks.push(refBlock);
      out.push({
        role: "user", text, blocks, id,
        ...(at !== undefined ? { at } : {}),
        // 没有 origin 就**不带** speaker（D12a · Task 0028）："回落成用户"是读侧的事——
        // 会话详情投影 author 缺省、前端回落当前用户（可见行为不变）；投影层不猜（说错作者比不说更糟）。
        // 读方兼容性（已逐个核过）：guest 自看过滤把 undefined 与 kind:"user" 同样跳过（guest/messages.ts）；
        // 前端 speaker?.kind 是可选链，undefined 与 kind:"user" 同走回落分支（App.tsx）。
        ...(speaker !== undefined ? { speaker } : {}),
      });
    } else if (message.role === "assistant") {
      const blocks: MessageBlock[] = [];
      const parts = Array.isArray(message.content) ? message.content as Array<{ type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }> : [];
      for (const part of parts) {
        if (part.type === "text") blocks.push({ type: "text", text: part.text ?? "" });
        /*
         * 思考文本**按需取**（P8 / B2）：一条 200 消息的窗口里 thinking 占响应字节的 68%
         *（本任务实测：1475 KB 中 999 KB），而首屏默认折叠、用户多半不看。
         * defer 时只给一个 `deferred` 标记与空正文，展开时再走
         * `GET …/entries/:entryId/thinking?blockIndex=N`（参考 pi-web 同形：
         * `lib/reader.ts:389-395` 置空 + `app/api/sessions/[id]/entries/[entryId]/thinking/route.ts` 取回）。
         * **默认不 defer**：peer 的 `lastReply` / 计数这些消费者要的是正文，不能被动瘦身。
         */
        else if (part.type === "thinking") {
          const thinking = part.thinking ?? "";
          blocks.push(options.deferThinking === true && thinking.trim() !== ""
            ? { type: "thinking", text: "", deferred: true }
            : { type: "thinking", text: thinking });
        }
        else if (part.type === "toolCall") blocks.push({ type: "toolCall", id: part.id ?? "", name: part.name ?? "", arguments: part.arguments });
      }
      const text = blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
      const raw = message as {
        stopReason?: string; errorMessage?: string;
        durationMs?: unknown;
        usage?: { input?: unknown; output?: unknown };
      };
      const errorText = typeof raw.errorMessage === "string" && raw.errorMessage.trim() !== "" ? raw.errorMessage.trim() : undefined;
      // 失败分类：区分超时 / 连不上 / 鉴权 / 限流 / 服务端错误 / 空回复 / 中断 / 截断
      const kind = classifyFailure({ ...(raw.stopReason !== undefined ? { stopReason: raw.stopReason } : {}), ...(errorText !== undefined ? { errorMessage: errorText } : {}), hasContent: blocks.length > 0 || text.trim() !== "" });
      const durationMs = typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs > 0 ? Math.round(raw.durationMs) : undefined;
      const input = typeof raw.usage?.input === "number" ? raw.usage.input : 0;
      const output = typeof raw.usage?.output === "number" ? raw.usage.output : 0;
      const tokens = input + output > 0 ? input + output : undefined;
      out.push({
        role: "assistant", text, blocks, id,
        ...(at !== undefined ? { at } : {}),
        ...(kind !== undefined ? { failure: kind } : {}),
        ...(errorText !== undefined ? { error: errorText } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
        ...(typeof raw.stopReason === "string" && raw.stopReason !== "" ? { stopReason: raw.stopReason } : {}),
      });
    } else if (message.role === "toolResult") {
      const result = textOf(message);
      const callId = message.toolCallId;
      // 只按 toolCallId 精确配对：Pi 每个 toolCall 都有 id。曾用"最后一个没有结果的调用"兜底，
      // 结果把同一条消息里两个调用的结果配错（实测：ls 的结果挂到 bash 上，ls 永远"执行中"）。
      if (callId === undefined) continue;
      for (let i = out.length - 1; i >= 0; i--) {
        const item = out[i];
        if (item === undefined || item.role !== "assistant") continue;
        const call = item.blocks.find((block): block is ToolCallBlock => block.type === "toolCall" && block.id === callId);
        if (call === undefined) continue;
        call.result = result;
        call.isError = message.isError === true;
        // 工具结果的产生时刻（Task 0015 · P4）：Pi 的 `toolResult.timestamp` 就是它。
        // 没有它，一轮的"墙钟耗时"只算到最后一个 assistant 结束，`sleep 20` 这种长工具会被漏掉
        //（实测：墙钟 34417ms vs Σassistant.durationMs 28323ms，差的 6 秒正是工具执行）。
        const resultAt = (message as { timestamp?: unknown }).timestamp;
        if (typeof resultAt === "number" && Number.isFinite(resultAt) && resultAt > 0) call.resultAt = resultAt;
        /*
         * 工具读到的图片（P3-S1）：**改成引用，不再内联**。
         *
         * 改之前（实测，案例 C002）：这里用 `imageBlocksOfRefs` 把文件读回来转 base64，
         * 于是"存储不存 base64"（0012 · D7）在接口边界上被撤销：
         * 单会话响应 35.79 MB、全库 63 个会话 152.1 MB（图片 66%）；
         * 上行 5.26 MB/s → 22 MB 光上传就 4.1 s。
         *
         * 现在：引用行里本来就有路径 → 直接换成 URL，前端 `<img src>` 按需取（原生懒加载）。
         * 老会话若仍是内联 base64（D8 不迁移），保持内联返回，前端两种形态都认。
         */
        const images = toolResultImageRefs(message, call.result);
        if (images.length > 0) call.images = images;
        /*
         * 对端会话 id（见 `ToolCallBlock.peerSessionId`）：只认 Pi 的 `details.sessionId`，
         * 不从结果文本里猜。`lifeos_ask` / `lifeos_send` 两条路径都把 sessionId 放进了 details
         *（`agent-tools.ts` 的 `details: { agent, sessionId, … }`）。
         */
        /*
         * 改用 `peerSessionIdOf()`（Task 0034 · P1）：同一个字段现在有两个消费者 ——
         * `tool_execution_update`（运行中的进度）与这里（落盘后的历史）。
         * 两处各写一遍 `typeof === "string" && !== ""` 就是"同一形状两个实现"，
         * 迟早会漂（案例 C310 就是文案与解析两处口径不一致）。
         */
        const { peerSessionId } = peerSessionIdOf(message);
        if (peerSessionId !== undefined) call.peerSessionId = peerSessionId;
        break;
      }
    }
  }
  // 读路径补位（P0-1）：**只补没有的**。`toolResult.details` 是权威，已写上就不改写（两者冲突时以 result 为准）。
  if (peerCalls.size > 0) {
    for (const item of out) {
      if (item.role !== "assistant") continue;
      for (const block of item.blocks) {
        if (block.type !== "toolCall" || block.peerSessionId !== undefined || block.id === undefined) continue;
        const fallback = peerCalls.get(block.id);
        if (fallback !== undefined) block.peerSessionId = fallback;
      }
    }
  }
  /*
   * 工具块的"此刻在跑"（Task 0034 · P2）：给**没有 result** 的 toolCall 标 `running: true`。
   *
   * 判据用 `isRunning(agentId, sessionId)`，**不用** `sessionBusyOf`：后者含"已受理未开跑"的占位，
   * 那一刻模型还没产出任何块，把上一轮的尾部工具块标成"执行中"会闪一下（实测）。
   *
   * 只在**整轮仍在跑**时标 —— 轮结束后没有 result 的块就是"未完成（被中断）"，
   * 那是前端的 `toolState()` 该判 `missing` 的分支（`frontend/src/api/tool-state.ts`）。
   */
  const selfSessionId = state.session.sessionManager.getSessionId();
  const selfAgentId = agentIdOfSession(state, selfSessionId);
  if (selfAgentId !== undefined && isRunning(selfAgentId, selfSessionId)) {
    for (const item of out) {
      if (item.role !== "assistant") continue;
      for (const block of item.blocks) {
        if (block.type !== "toolCall") continue;
        if (block.result !== undefined) continue;   // 有结果 = 已完成，绝不标 running
        block.running = true;
      }
    }
  }
  /*
   * 工具正文按需下发（Task 0044 · P1）：**必须放在 `running` 标记之后**。
   *
   * 顺序是硬约束：`running: true` 由上面那段标（没有 result 的块），而
   * `isSlimmable()` 的第一条就是"跑着的不裁"。如果先裁后标，跑着的工具会被裁掉正文，
   * 结果到了也没有内容可显示 —— 正是 lobe-chat `packages/tool-view-model/src/project.ts:29-36`
   * 记录的那个坑（"a row that reads as finished and whose result never arrives"）。
   *
   * 为什么只裁 `displayMessagesOf` 这一条路径：peer 的 `lastReply`、`/rail` 的刻度这些消费者
   * 要的是正文/摘要，不该被动瘦身（与 `deferThinking` 同一条纪律）。
   */
  if (options.deferToolPayload === true) {
    for (const item of out) {
      if (item.role !== "assistant") continue;
      for (const block of item.blocks) {
        if (block.type !== "toolCall") continue;
        if (!isSlimmable({ ...(block.running === true ? { running: true } : {}), hasResult: block.result !== undefined, ...(block.id !== undefined ? { callId: block.id } : {}) })) continue;
        const resultText = block.result ?? "";
        block.arguments = slimArguments(block.arguments as unknown);
        block.argumentsDeferred = true;
        /*
         * `delete` 而不是赋 `undefined`：本仓开了 `exactOptionalPropertyTypes`，
         * `block.result = undefined` 不是合法赋值（TS2412 当场报）。而且从语义上说，
         * "这个块没有 result 字段"与"result 是 undefined"在 JSON 里也不同：
         * 前者序列化后不出现，后者会写成 `"result": undefined`（被 JSON.stringify 丢掉但占位）。
         */
        delete block.result;
        block.resultLength = resultText.length;
        block.resultDeferred = true;
      }
    }
  }
  // 运行标记（Task 0015 · P2）：只在"本会话正在跑 + **最后一条消息就是 assistant**"时标 `streaming: true`。
  // 读的是 Pi 的公开 getter（`AgentSession.isStreaming`，v1.3/v1.5/main 都存在），不是内存记账。
  // 为什么要求"最后一条就是 assistant"：刚受理时最后一条是 user，此时上一轮的 assistant 已经结束，
  // 给它标 streaming 会让界面把旧回复当成"正在追加"（实测考例 T2-3 锁这一条）。
  // 为什么不给前端自己补：切会话时前端拿到的就是这份历史，它无法知道"这条还在追加"。
  if (state.session.isStreaming) {
    const last = out[out.length - 1];
    if (last !== undefined && last.role === "assistant") last.streaming = true;
  }
  return out;
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => (part as { type?: string; text?: string }).type === "text" ? [part.text ?? ""] : []).join("");
}

/*
 * 队列下发实现（E-4）：由本模块注入给 `queue-dispatch.ts`。
 *
 * 为什么在这里：下发就是"起新的一轮"，要用 `reserveTurn` / `runTurn`；
 * 让 queue-dispatch 反向 import 会把 1700+ 行的 agent-host 拖进它的加载链。
 *
 * 两条路径：
 * - 拿到占位 → `runTurn` 起一轮（这一轮结束后会继续下发队列的下一条，形成链条）；
 * - 拿不到占位（会话还在跑，理论上不该发生，因为只有回合结束才下发）→ 原样塞回队首，
 *   报 failed，由调用方写通知。
 */
setQueueDispatcher(
  async ({ agentId, sessionId, text, from, images, receiptTargets, delegateTargets, batchSize }) => {
    /*
     * 已入队又赶上 Agent 被归档 / 不存在（Wave 2 P2-③）：队列项不是“已经发出去的消息”，
     * 它是**尚未起轮的待办**——对归档的 Agent 起一轮 = “删了它但它还在自己醒来”。
     * 队列下发器是入队消息起轮的**唯一入口**（api 2.7），所以拦在这里：
     * 记 failed_launch（run 不能停在 dispatched）+ 暂停 + 通知，然后**消费掉这一条**
     * （返回 "dropped"：不恢复、不重试、不记投递；不选“已入队的轮不撤”——那会让归档后的
     * 一次真实模型调用仍然发生，与 N4 的目的相反）。
     */
    if (from.kind === "schedule") {
      const agent = await readAgent(from.agentId).catch(() => undefined);
      if (agent === undefined || agent.archivedAt !== undefined) {
        const code = agent === undefined ? "agent_not_found" : "agent_archived";
        await settleScheduleLaunchFailed(from, code);
        await pauseScheduleWake(from, code);
        void log.warn("agent-host", "queueDispatch", "定时唤醒的目标 Agent 已不可用，丢弃这一条", {
          agentId, sessionId, details: { code, scheduleId: from.scheduleId },
        });
        return "dropped";
      }
    }
    /*
     * 先把会话**装载进内存**再占位：`reserveTurn` 只查内存忙标记，
     * 而一条"上次进程建的、本进程还没读过"的会话对它来说永远是空闲的 ——
     * 占位成功、`runTurn` 立刻回报 `not_found`，而那一条已经从队列里弹出去了（消息静默丢失）。
     *
     * 实测场景：重启后点「继续发送」（队列是落盘的，重启后还在）。
     */
    const loaded = stateOf(agentId).sessions.get(sessionId) ?? await getSession(agentId, sessionId).catch(() => undefined);
    if (loaded === undefined) {
      void log.warn("agent-host", "queueDispatch", "会话装载失败，这一条不发（留在队列里）", { agentId, sessionId });
      return "failed";
    }
    const slot = reserveTurn(agentId, sessionId);
    if (slot === undefined) return "failed";
    // `from` 是完整的一轮发起者：Agent 发来的那一条下发后仍写 `{kind:"agent", initiatorSessionId, callId}`
    // → 这一轮结束时还能唤醒它的发起方（排队路径不丢回执地址）。
    // `images` 随消息下发（2026-12-02 缺陷修复）：之前只传 text，排队的图被静默丢弃。
    // 队列项存的是轻量形状 `{data, mimeType}`；`runTurn` 要 Pi 的 `ImageAttachment`
    //（多一个 `type: "image"`）—— 在边界上补上，不让注入方知道 Pi 的形状。
    const outboundImages = images !== undefined && images.length > 0
      ? images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }))
      : undefined;
    void runTurn(agentId, sessionId, text, {
      reserved: slot, origin: from,
      ...(outboundImages !== undefined ? { images: outboundImages } : {}),
      // 批回执扇出清单（0019）+ delegate 派活项核销清单（B9 · #107）：合并轮的批事实随行带给 runTurn，
      // 真正常完成后由 done 分支逐条代发回执/逐条核销；单条路径不带，模型照旧自己 back。
      ...(batchSize !== undefined && ((receiptTargets?.length ?? 0) > 0 || (delegateTargets?.length ?? 0) > 0)
        ? {
          batch: {
            size: batchSize,
            receiptTargets: receiptTargets ?? [],
            ...(delegateTargets !== undefined && delegateTargets.length > 0 ? { delegateTargets } : {}),
          },
        }
        : {}),
    }).then((result) => {
      /*
       * 第三条终态入口（v10 §4.3 / T4）：`runTurn` 的 `{ok:false}` 是 **resolved 值**，只有 `.catch`
       * 拦不到。队列里的定时项从队列弹出后没起来 → 这条 run 永远停在 dispatched —— 必须补写 failed_launch。
       * 只认 `from.kind === "schedule"`（批 origin 不进这条单条路径）。
       */
      if (result.ok || from.kind !== "schedule") return;
      void settleScheduleLaunchFailed(from, `queue_dispatch:${result.reason}`);
    }).catch((error: unknown) => {
      void log.error("agent-host", "queueDispatch", "队列回合启动失败", {
        agentId, sessionId, details: { message: error instanceof Error ? error.message : String(error) },
      });
    });
    return "sent";
  },
  ({ agentId, sessionId, text: _text }) => {
    /*
     * 失败时**队列项本身已经由 `queue-dispatch` 放回队首了**，这里只负责"让人知道"。
     * 上一版在这里再 `enqueue` 一次 —— 那会插出重复项（dispatch 放回 + notify 又塞一条）。
     */
    void log.warn("agent-host", "queueDispatch", "队列下发失败（那条已放回队首）", { agentId, sessionId });
  },
);

/*
 * 剩余上下文预算（0019）：注入给 queue-dispatch 的批大小判据。
 * 判据 = Pi `getContextUsage()` 的剩余 token（tokens 已知且窗口有效才算得出）；
 * 拿不到（会话读不到 / tokens 未知 / 窗口 ≤ 0）→ undefined = **不截断**——
 * 宁可一大轮也不静默丢条（architect 2026-12-12 拍板；不自造比例、不自造条数）。
 */
setQueueBudget(async ({ agentId, sessionId }) => {
  const state = stateOf(agentId).sessions.get(sessionId) ?? await getSession(agentId, sessionId).catch(() => undefined);
  if (state === undefined) return undefined;
  const usage = state.session.getContextUsage();
  if (usage === undefined || usage.tokens === null || !(usage.contextWindow > 0)) return undefined;
  return Math.max(0, usage.contextWindow - usage.tokens);
});

/*
 * 完成唤醒已删（Task 0051 · 用户 2026-12-04 拍板）：回执改由执行者自己调
 * `lifeos_send({kind:"back"})` 发（见 agent-tools.ts 的 deliverBackReceipt），
 * 本模块不再注入任何“叫醒”发送器；通知中心（appendNotice）是用户侧兜底。
 */
/*
 * 队列变更 → 事件（E-6）：写操作只有 `session-queue.ts` 一处，事件也从它那里发，
 * 所以四个写入口（HTTP 发送 / send 撞运行 / 队列下发 / 下发失败回塞）自动都有。
 *
 * `queue_changed` 是回合级事件（带 agentId + sessionId），全连接可见：
 * 用户可能在另一个标签看着这条会话，队列变化对他是"我正在等的东西变了"。
 */
setQueueChangeListener((queue) => {
  void (async () => {
    const projectId = await projectIdOfSession(queue.agentId, queue.sessionId).catch(() => undefined);
    publish(queue.agentId, {
      sessionId: queue.sessionId,
      ...(projectId !== undefined ? { projectId } : {}),
      type: "queue_changed",
      // 只把前端需要的字段送出去（不把 `schemaVersion`/`agentId`/`sessionId` 混进 items）。
      // `images` 要带：待发送气泡要显示缩略图（2026-12-02 缺陷修复的一部分）。
      items: queue.items.map((item) => ({
        id: item.id,
        text: item.text,
        from: item.from.kind === "agent"
          ? { kind: "agent" as const, agentId: item.from.agentId, ...(item.from.name !== undefined ? { name: item.from.name } : {}), ...(item.from.initiatorSessionId !== undefined ? { initiatorSessionId: item.from.initiatorSessionId } : {}), ...(item.from.callId !== undefined ? { callId: item.from.callId } : {}) }
          /*
           * 定时任务来源（T4）：不投成 `user` —— 队列里的定时项会显示成“我写的”。
           * 与前端 `ScheduleSpeaker`（`{kind:"schedule", scheduleId, itemId}`，T3 已就位）同形。
           */
          : item.from.kind === "schedule"
            ? { kind: "schedule" as const, scheduleId: item.from.scheduleId, itemId: item.from.itemId }
            : { kind: "user" as const },
        createdAt: item.createdAt,
        ...(item.images !== undefined && item.images.length > 0 ? { images: item.images } : {}),
      })),
    });
  })();
});

/*
 * 通知中心变更 → 事件（E2）：写入口只有 `notices.ts` 一处，事件也从那里发，
 * 三个产生源（回合完成 / 回合失败 / 队列下发失败）自动都有。
 */
setNoticeChangeListener((agentId, file) => {
  publish(agentId, {
    type: "notices_changed",
    agentId,
    items: file.items.map((item) => ({
      id: item.id, at: item.at, kind: item.kind, text: item.text, read: item.read,
      ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
      ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
    })),
    unread: unreadCountOf(file),
  });
});
