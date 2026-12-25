// HTTP 接口：只读 Agent + 会话列表/读取 + 一条按 Agent 的事件流（带快照与序号，可续传）。
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { writeTextAtomic } from "./atomic-file.ts";
import { createBoundedSink } from "./bounded-sink.ts";
import { MAX_WATCHING, setFocusOf, subscribeBus } from "./events.ts";
import { peerMarkerOf } from "./peer.ts";
import { bootId, drainingForMs, expireDrainIfStale, expireFreezeIfStale, FREEZE_TTL_MS, frozenForMs, frozenTtlMs, isDraining, isFrozen, releaseId, runningOf, setDraining, setFrozen } from "./session-runtime.ts";
import { sessionRowsWithChildren, sessionsByTask } from "./session-rows.ts";

import { sessionViewsOf } from "./session-views.ts";
import { basename, join, resolve } from "node:path";
import { computeReviewDiff, locateSources, readReviewBlob, readReviewRaw, type ReviewError } from "./review.ts";
import { clearComments, readComments, removeComment, removeReply, addReply, upsertReply, setCommentAwaiting, setCommentState, toCommentInput, upsertComment } from "./review-comments.ts";
import { clearViewed, readViewed, setFileViewed, setFilesViewed } from "./review-viewed.ts";
import { listCandidates } from "./review-candidates.ts";
import { mergeTask } from "./task-merge.ts";
import { locateTaskDir } from "./tasks.ts";
import {
  abortRetryOf, abortSession, annotationsOf, appendAnnotation, consumeAnnotations, toStoredAnnotation,
  applyAgentDefaultModel, broadcast, compactSession, createSession, deleteSession, getSession, displayMessagesOf, sessionImageBytesOf, pendingSessions,
  applyAgentDefaultThinking, cwdForSession, cwdInfoOf, pruneSessionViewsOnce, resumeQueue, sendQueuedItemNow, sessionExists, sessionIntegrity, turnLastOf, queueSessionInput, readSessionEntries, renameSession, sessionCwd, sessionMeta, payloadMetaOf,
  setSessionModel, setSessionThinking, globalSnapshot, startingAll, THINKING_LEVELS, markSessionViewed, projectIdOfSession,
} from "./agent-host.ts";
import { browse, listTree, readContent, readRoots, registerRoot } from "./fs.ts";
import { withMessageAuthors } from "./message-author.ts";
import { cacheControlForAttachmentPath, ifNoneMatchMatches, loadAttachmentForServe, needsReferencedSet, thumbnailForRequest } from "./attachment-serve.ts";
import { referencedImagePaths, referencedImagePathsOfFiles } from "./attachment-references.ts";
import { railTicksOf } from "./rail-ticks.ts";
import { pageSlice } from "./session-page.ts";
import { bindProject, cwdOfProject, listAgentProjects, projectOverview, readProjectManifest, readProjectManifests, resolveProjectTarget, unbindProject, type ProjectTarget } from "./projects.ts";
import { agentKindOf, archiveAgent, createAgent, ensureOwnerEntity, listAgents, listEntities, readAgent, writeAgent, type AgentDefinition } from "./agents.ts";
import { MAX_AVATAR_BYTES, normalizeAgentName } from "./profile.ts";
import { DEFAULT_PI_THINKING_LEVEL, resolveModelChoice } from "./assembly.ts";
import { listTasks } from "./tasks.ts";
import { lanAddresses } from "./lan.ts";
import { dayIndex, globalProjects, globalTasks, isDateString } from "./workbench.ts";
import { readUiPrefs, writeUiPrefs } from "./ui-prefs.ts";
import { classifyFailure } from "./failure.ts";
import { resolveHome } from "./home.ts";
import { clearAgentAvatar, setAgentAvatar } from "./avatar.ts";
import { ensureMediaDir, findEntry, mediaStats, isMediaId, readCatalog, readMediaBytes, searchEntries } from "./media.ts";
import { appendFrontendRows, log } from "./logging.ts";
import { cacheControlOf, looksLikeFile, REVALIDATE_CACHE } from "./static.ts";
import { randomUUID } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { declaredImageSupport, MAX_SESSION_IMAGE_BYTES, validateImages } from "./image-input.ts";

/** 每连接发送积压上限（字节）：超过即视为过载，关闭连接让客户端重连（对齐 pi-web 的高水位 512KB）。 */
const STREAM_HIGH_WATER_BYTES = 512 * 1024;
/**
 * 心跳间隔（具名事件 `ping`，客户端可见）：客户端据此判断连接是否已死（经代理的断开可能不触发 error）。
 * 注释帧（`: ping`）浏览器的 EventSource 看不见，所以必须是具名事件。
 */
const STREAM_PING_MS = 10_000;

// 项目相关字段只剩 hiddenProjectIds（"从列表移除"的 UI 状态，可逆）。
// boundProjectIds 是旧设计的死字段（写而不读），已删；旧文件里的同名键在写回时被剥掉。
const agentsRoot = () => join(resolveHome(), "agents");

/**
 * 会话的 cwd：**由它所属项目决定**，与后端进程的启动目录无关。
 * 修过的 bug：曾经用 `process.cwd()`（后端从哪儿启动就是哪儿）当 cwd →
 * 恢复旧会话时工具作用域跑偏（还会顺带把用户仓库的 AGENTS.md 注入 project_context）。
 */
export async function cwdOfSession(agent: AgentDefinition, sessionId: string): Promise<string> {
  /*
   * **唯一实现在 `agent-host.ts` 的 `cwdForSession()`**（api 2.7）。
   *
   * 上一版这里是 `resolveSessionCwd() ?? sessionCwd() ?? resolveHome()`，头注却说
   * "这是读路径的兜底、不参与决定工具根" —— **那句话是假的**（reviewer 0005 · P7-c r3 的 P1-N3）：
   * `POST …/sessions/:sessionId/messages` 就是用它 `getSession()` 把会话装进内存的，
   * 而 `runTurn` 用的正是内存里那条会话的 cwd。所以这个函数**就是**决定工具根的地方。
   *
   * 现在四步都写在 `cwdForSession()` 里（项目身份 → 会话头 → 内存态 → 家目录），
   * 每一步都是确定值，**不会落到 `process.cwd()`**。
   */
  return await cwdForSession(agent.id, sessionId);
}

/**
 * 项目目录：`<home>/agents/<agent>/projects/<pid>/`（协议 §12.1「结构即事实」）。
 * 每个 Agent 同构：目录在就是项目，显示名 = 目录名（用户 2026-10-18 定：workspace 就显示 workspace，
 * 不用「工作区」这类展示名）；外部项目显示其真实目录名（basename of path）。
 */
const agentProjectsRoot = (agentId: string) => join(agentsRoot(), agentId, "projects");

/**
 * 项目 → 运行目标。**唯一实现在 `src/projects.ts` 的 `resolveProjectTarget()`**。
 *
 * 本文件原来自己有一份逐字相同的实现；P7-c 复审（reviewer 0005 · P1-N1）查出
 * 「同一个项目、三条建会话路径三个 cwd」的根因就是这种"各处一套"。搬走后下面是薄包装，
 * 只是为了让下方 8 个调用点不用跟着改（它们关心的都是"能不能用、叫什么"）。
 */
const resolveProject = async (agent: AgentDefinition, pid: string): Promise<ProjectTarget | undefined> => await resolveProjectTarget(agent.id, pid);

// —— Agent 配置工具（2026-10-18）——
const SENSITIVE_KEY = /^(api[-_]?key|authorization|access[-_]?token|secret|password)$/i;

/** 返回给前端前剔除任何密钥类字段（models.json 含用户 apiKey，绝不能带出）。 */
function stripSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) if (!SENSITIVE_KEY.test(key)) out[key] = stripSecrets(val);
    return out as unknown as T;
  }
  return value;
}

const identityPath = (id: string) => join(agentsRoot(), id, "identity.md");

/** models.json 的 providers（唯一解析点；清单接口与"默认模型必须来自清单"校验共用）。 */
async function readModelsConfig(): Promise<Record<string, unknown>> {
  return readFile(join(resolveHome(), "config", "models.json"), "utf8")
    .then((text) => (JSON.parse(text) as { providers?: Record<string, unknown> }).providers ?? {}, () => ({}));
}

/**
 * 模型是否声明图片输入：读 models.json 里该 provider/model 的 `input` 数组。
 * 返回 undefined 表示无法判断（模型不在清单里）——此时不拦，交给 provider 自己报错，
 * 避免"清单没同步"导致用户明明能发图却被我们挡住。
 */
async function declaredModelImageSupport(choice: { defaultProvider: string; defaultModel: string } | undefined): Promise<boolean | undefined> {
  if (choice === undefined) return undefined;
  const providers = await readModelsConfig();
  const provider = providers[choice.defaultProvider] as { models?: unknown } | undefined;
  if (provider === undefined || !Array.isArray(provider.models)) return undefined;
  const model = provider.models.find((item) => (item as { id?: string }).id === choice.defaultModel) as { input?: unknown } | undefined;
  if (model === undefined) return undefined;
  return declaredImageSupport(model.input);
}

/** provider → model id 列表（保存 Agent 默认模型时的校验用）。 */
async function readModelsProviders(): Promise<Record<string, string[]>> {
  const providers = await readModelsConfig();
  const out: Record<string, string[]> = {};
  for (const [id, value] of Object.entries(providers)) {
    const models = (value as { models?: Array<{ id?: unknown }> } | undefined)?.models ?? [];
    out[id] = models.flatMap((model) => (typeof model.id === "string" ? [model.id] : []));
  }
  return out;
}
const agentConfigPath = (id: string) => join(agentsRoot(), id, "projects", "workspace", "config.json");

import { problem } from "./problem.ts";
import { dispatchToSession } from "./session-dispatch.ts";
import { appendHumanMessage, OWNER_LANE_ENTRY, laneMarkerOfSession } from "./human-session.ts";
import { clearQueued, moveQueued, readQueue, removeQueued, updateQueued } from "./session-queue.ts";
import { markNoticesRead, readNotices, unreadCountOf } from "./notices.ts";
import { isSafeSegment } from "./safe-segment.ts";
import { parseOriginInput } from "./turn-origin.ts";
import { registerGuestRoutes } from "./guest/routes.ts";
import { registerHelpRoute } from "./help.ts";
import { registerRoomRoutes } from "./rooms/routes.ts";
import { onRoomMessage, resumeStaleRoomTurns } from "./rooms/scheduler.ts";
import { finishRoomTurn, setRoomMessageListener, userDisplayNameOf } from "./rooms/store.ts";
import { ensureOwnerUser, identityGate, readIdentityUser, resolvePrincipal } from "./identity.ts";
import { apiAccessOf, routeAllows } from "./authorize/routes.ts";
import { readUser as readGuestUser } from "./guest/users.ts";
import { canSee, capabilitiesOf, isOwnerPrincipal, principalLabel } from "./authorize/index.ts";
import { fsScopeFor } from "./authorize/fs.ts";
import { withinRoots } from "./attachment-serve.ts";
import { realpath } from "node:fs/promises";
import { listGuestSessionLinks, readGuestSessionLink } from "./guest/sessions.ts";
import { recordAudit } from "./guest/audit.ts";
import { guestOwnedSessionIds } from "./guest/session-ids.ts";
import { findSessionFile } from "./agent-host.ts";


/** 某 project 的会话目录：结构即事实（`agents/<id>/projects/<pid>/sessions/`，协议 §12.1）。 */
function projectSessionsDir(agentId: string, projectId: string): string {
  return join(agentsRoot(), agentId, "projects", projectId, "sessions");
}

// `listSessions` 与 `textOf` 已删除（任务 0005）：会话行的组装下沉到 `src/session-rows.ts`，
// 这里不再保留第二份扫描实现——两份实现正是 `peer` 一处字符串一处对象的来源。

export function createApp() {
  const app = new Hono();

  // 未捕获异常也要给可读结构：以前抛出去就是 500 纯文本，界面只能说"请求失败"，看不出为什么。
  app.onError((error, c) => {
    const requestId = String((c as unknown as { get: (key: string) => unknown }).get("requestId") ?? "-");
    console.error(`[http] 未处理异常 ${c.req.method} ${c.req.path} #${requestId}:`, error);
    void log.error("http", "unhandled", "未处理的异常", {
      details: {
        requestId, method: c.req.method, path: c.req.path,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
    });
    const body = { error: { code: "internal_error", message: "服务端内部错误（已记录日志）", requestId } };
    return c.json(body, 500);
  });

// 请求行（协议 P1·1.5 / specs 2.10）：每个 HTTP 请求一行 method/path/status/millis/requestId。
app.use(async (c, next) => {
  const expiredFor = expireDrainIfStale();
  if (expiredFor !== undefined) {
    void log.error("session-runtime", "expireDrainIfStale", "排空超时：重启没有发生，已恢复受理", {
      details: { expectedBy: "dev-supervisor", drainedForMs: expiredFor, ttlMs: 60_000 },
    });
  }
  /*
   * 冻结的自失效与排空同一处（P0 §3.1）：宿主若在冻结之后、停进程之前死掉，
   * 服务端最多 FREEZE_TTL_MS 后自己恢复受理。这是 error 级——"说了冻结却没人来重启"
   * 是必须能被看见的事故（backend 2.9：错误不得静默）。
   */
  const expiredFreezeFor = expireFreezeIfStale();
  if (expiredFreezeFor !== undefined) {
    void log.error("session-runtime", "expireFreezeIfStale", "冻结超时：没有进程来重启，已恢复受理", {
      details: { frozenForMs: expiredFreezeFor, ttlMs: FREEZE_TTL_MS },
    });
  }
  const requestId = randomUUID().slice(0, 8);
  const startedAt = Date.now();
  const path = new URL(c.req.url).pathname;
  /*
   * **开始行必须写在 `await next()` 之前**（Task 0033 · P3）。
   *
   * 为什么：以前只写结束行，于是"请求进来了但永远没返回"这一类事故在日志里**一行都没有**
   * （2026-11-21 实测：界面永久骨架，后端日志全是 200，因为卡住的请求根本没留下痕迹）。
   * 开始行与结束行共用同一个 `requestId`，两条一配对就能看出"进了没出"。
   *
   * 代价：http 日志翻倍（约 9.6k → 19k 行/天），仍在日志滚动策略内。
   * 这类事故当前**完全不可见**，翻倍的代价值得。
   */
  void log.info("http", undefined, "request-start", { details: { method: c.req.method, path, requestId } });
  await next();
  const status = c.res.status;
  void log.info("http", undefined, "request", { details: { method: c.req.method, path, status, millis: Date.now() - startedAt, requestId } });
});

  /*
   * 身份闸门（D1）：`/api/*` 除白名单外，未认证的请求一律 401 `identity_required`。
   *
   * **必须注册在所有 /api 路由之前**：Hono 按注册顺序匹配，晚于路由注册的 `use` 对已响应的请求不会再跑
   * （第一版放在路由表末尾，实测 `/api/agents` 仍是 200 —— 闸门等于没装）。
   */
  app.use("/api/*", identityGate());

  /*
   * 授权闸（reviewer C2）：**默认拒绝**。
   *
   * 只有三类放行：`public`（身份白名单）、`guest-scoped`（`/api/guest/*` 内部自判）、
   * `principal`（处理器按 principal 过滤数据的那几个）。其余 `/api/*` 一律 owner-only ——
   * 新加路由默认就是"主人才能用"，想放宽必须显式写进 `src/authorize/routes.ts`。
   */
  app.use("/api/*", async (c, next) => {
    const principal = resolvePrincipal(c);
    if (routeAllows(principal, c.req.method, new URL(c.req.url).pathname)) return await next();
    // 403 而不是 404：路由**存在**，只是这个身份不该用（与"不泄露存在性"的 404 场景不同：
    // 这里不泄露的是数据，不是路由表）。
    const error = problem("forbidden", "这个接口只允许主人使用", 403);
    return c.json(error.body, error.status);
  });

  // 创建助手（模型侧走 lifeos_agent_create 工具，界面暂无入口——用户 2026-10-19 定）
  app.post("/api/agents", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { name?: unknown; description?: unknown } | undefined;
    if (body === undefined || typeof body.name !== "string" || body.name.trim() === "") {
      const error = problem("invalid_request", "需要 name 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const created = await createAgent({
      name: body.name,
      ...(typeof body.description === "string" ? { description: body.description } : {}),
    });
    if ("code" in created) { const error = problem(created.code, created.message, created.status); return c.json(error.body, error.status); }
    return c.json({ agent: created }, created.created ? 201 : 200);
  });

  // 归档助手 = 从列表移除（数据全留，可恢复）；会话运行中 409；最后一个 400
  app.delete("/api/agents/:id", async (c) => {
    const result = await archiveAgent(c.req.param("id"));
    if ("code" in result) { const error = problem(result.code, result.message, result.status); return c.json(error.body, error.status); }
    return c.json(result, 200);
  });

  app.get("/api/agents", async (c) => {
    /*
     * 带 principal 的查询（D2）：**在数据层按身份取**，不在 handler 里逐条 if。
     * - 主人（本机 local-owner / 登录主人）：全量（口径仍只有 `listAgents` 一处）；
     * - 其他人：只返回 `canSee(agent, read)` 放行的（= grants 覆盖的）。
     */
    const principal = resolvePrincipal(c);
    const all = await listAgents();
    const visible = isOwnerPrincipal(principal)
      ? all
      : all.filter((agent) => canSee(principal, "read", { type: "agent", agentId: agent.id }).allowed);
    return c.json({ items: visible });
  });

  app.get("/api/agents/:id", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined || agent.archivedAt !== undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    return c.json(agent);
  });

  /*
   * 实体名册（T1 · 0060）：ai + human，每项与 `GET /api/agents` **同形状** + `kind`。
   *
   * - `GET /api/agents` 一个字不改（仍只 ai、仍无 `kind` 字段）；这名册是新端点（T4 的 UI 以后消费它）；
   * - 调前 `ensureOwnerEntity()`（幂等）：保证 owner 恒在名册里；
   * - **owner-only**：不进 `PRINCIPAL_SCOPED`（默认 owner 闸就 403），处理器再判一次（第二刀，与写接口同款）。
   */
  app.get("/api/entities", async (c) => {
    const principal = resolvePrincipal(c);
    if (!isOwnerPrincipal(principal)) {
      const error = problem("forbidden", "这个接口只允许主人使用", 403);
      return c.json(error.body, error.status);
    }
    await ensureOwnerEntity();
    // 0006 · S3：isSelf 由**后端**算（判据 = entity.id === 账号 id）——前端不比 id（设计 §P0-B）
    const selfId = ensureOwnerUser().id;
    const items = (await listEntities()).map((record) => ({ ...record, kind: agentKindOf(record), isSelf: record.id === selfId }));
    return c.json({ items });
  });

  // 沙箱违规采集（Task 0007）：owner-only——宿主侧 server 进程（未沙箱）跑 log stream，
  // Agent 通过 HTTP 触发（loopback 已放行）。**默认关闭**：显式 POST start 才启动。
  // 双保险：不进 PRINCIPAL_SCOPED（默认 owner）+ 处理器再判 isOwnerPrincipal。
  app.post("/api/sandbox/diagnostics", async (c) => {
    const principal = resolvePrincipal(c);
    if (!isOwnerPrincipal(principal)) {
      const error = problem("forbidden", "这个接口只允许主人使用", 403);
      return c.json(error.body, error.status);
    }
    const body = await c.req.json().catch(() => undefined) as { action?: unknown } | undefined;
    if (body === undefined || typeof body.action !== "string") {
      const error = problem("invalid_request", "需要 { action: \"start\" | \"stop\" | \"report\" }", 400);
      return c.json(error.body, error.status);
    }
    const { startViolationsCollector, stopViolationsCollector, readViolations, groupViolations, getStreamDiagnostics, rawLogQuery } = await import("./sandbox/violations.ts");
    const lifeosHome = resolveHome();
    if (body.action === "start") {
      startViolationsCollector(lifeosHome);
      const diag = getStreamDiagnostics();
      return c.json({ action: "start", active: diag.streamStarted, pid: diag.pid, stderr: diag.stderr });
    }
    if (body.action === "stop") {
      stopViolationsCollector();
      const violations = readViolations(lifeosHome);
      const groups = groupViolations(violations.map((v) => v.line));
      const diag = getStreamDiagnostics();
      return c.json({
        action: "stop",
        window: { from: violations[0]?.at ?? null, to: violations[violations.length - 1]?.at ?? null, count: violations.length },
        groups,
        diagnostics: { streamStarted: diag.streamStarted, pid: diag.pid, stderr: diag.stderr, exitCode: diag.exitCode, exitReason: diag.exitReason },
      });
    }
    if (body.action === "raw") {
      const rawResult = rawLogQuery(lifeosHome);
      return c.json({ action: "raw", lines: rawResult.lines, error: rawResult.error ?? null });
    }
    if (body.action === "report") {
      const violations = readViolations(lifeosHome);
      const groups = groupViolations(violations.map((v) => v.line));
      const diag = getStreamDiagnostics();
      return c.json({
        action: "report",
        window: { from: violations[0]?.at ?? null, to: violations[violations.length - 1]?.at ?? null, count: violations.length },
        groups,
        diagnostics: { streamStarted: diag.streamStarted, pid: diag.pid, stderr: diag.stderr },
      });
    }
    const error = problem("invalid_request", `未知 action: ${body.action}（合法值 start | stop | report）`, 400);
    return c.json(error.body, error.status);
  });

  // —— 全局工作台（S1）：三条只读查询 ——
  //
  // 为什么是全局（不带 agentId/projectId）：工作台要回答的是“我这台机器上所有 Agent 手上的事”
  // 与“所有项目”，不是“当前 Agent 的那一份”。聚合逻辑在 `src/workbench.ts`，这里只做参数校验。
  // 形状由 `phases/S1-contract.md`（冻结）规定。

  /** 全局任务列表（契约 §1）：`TaskSummary` + `agentId/projectId/state`，含 daily，不替前端筛。 */
  app.get("/api/tasks", async (c) => c.json({ items: await globalTasks() }));

  /** 全局项目列表（契约 §2）：合并键 = 全局 pid；没有 `project.json` 的不出现；不返回任务计数。 */
  app.get("/api/projects", async (c) => c.json({ items: await globalProjects() }));

  /**
   * 当前身份（前端 P2a 已按它渲染顶部菜单与写按钮）。
   *
   * 形状固定（前端已按此实现，**不要改名**）：
   * `{ kind: "anonymous-local"|"user"|"guest", user: {id,username,kind}|null, capabilities: {canAdmin,canWrite} }`。
   *
   * 为什么需要它：capabilities 由后端算（grants 在库里），前端不该自己推。
   * 纯匿名（远程、无有效 cookie）→ 401，与身份闸一致；这条路由在白名单外，闸门已经先挡一刀，
   * 这里的 401 是给"闸门将来放宽白名单"时的兜底。
   */
  app.get("/api/me", async (c) => {
    const principal = resolvePrincipal(c);
    if (principal.kind === "anonymous") {
      const error = problem("identity_required", "需要登录后才能访问", 401);
      return c.json(error.body, error.status);
    }
    const capabilities = capabilitiesOf(principal);
    if (principal.kind === "anonymous-local") {
      return c.json({ kind: "anonymous-local", user: null, capabilities });
    }
    if (principal.kind === "guest") {
      const guest = readGuestUser(principal.userId);
      return c.json({
        kind: "guest",
        user: {
          id: principal.userId,
          username: guest?.username ?? principal.username ?? principal.userId,
          kind: "external",
        },
        capabilities,
      });
    }
    const identity = readIdentityUser(principal.userId);
    return c.json({
      kind: "user",
      user: {
        id: principal.userId,
        username: identity?.username ?? principal.username,
        kind: identity?.kind ?? (principal.isOwner ? "owner" : "external"),
      },
      capabilities,
    });
  });

  /**
   * 本机局域网地址（只读）：设置页「复制链接」要用它拼**别人能打开**的地址。
   *
   * 为什么不用 `window.location.origin`：从 `127.0.0.1:<port>` 打开设置时，复制出来的链接
   * 发给同网段的手机是打不开的（那台设备上 127.0.0.1 指着它自己）。
   * 空数组是**正常结果**（没连 Wi-Fi / 只有回环），调用方自行回落。
   */
  app.get("/api/lan", (c) => c.json({ items: lanAddresses() }));

  /**
   * 日期索引（契约 §3）：`from`/`to` 必填、含两端；稀疏。
   * 缺参数、格式不对、不是真实日期、`from > to` 一律 `400 invalid_range`（一个错误码，不拆细）。
   */
  app.get("/api/days", async (c) => {
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (from === undefined || to === undefined || !isDateString(from) || !isDateString(to)) {
      const error = problem("invalid_range", "需要 from 与 to 两个 YYYY-MM-DD 参数（含两端）", 400);
      return c.json(error.body, error.status);
    }
    if (from > to) {
      const error = problem("invalid_range", `from（${from}）不能晚于 to（${to}）`, 400);
      return c.json(error.body, error.status);
    }
    return c.json({ items: await dayIndex(from, to) });
  });

  // 四个端点（/sessions ×2、/rows ×2）只差"哪个项目"，其余一律同一份组装：
  // SessionRow 是**一个形状一处实现**（Task 0005 的核心目标），HTTP 层不得各拼一次。
  /*
   * 列表行 = 本 Agent 的会话 + 它们**登记过的**子会话（Task 0005 · 跨 Agent 子树）。
   * 内部就是 `sessionRowsOf`（先用它组本列表行），跨 Agent 那部分只对"不在本列表里的"多跑一次 ——
   * 行组装仍然只有一处（护栏二）。`rowsOf` 仍是这四个端点唯一的入口。
   */
  const rowsOf = (agent: { id: string; defaultSessionId?: string | undefined }, projectId: string) =>
    sessionRowsWithChildren(agent.id, projectId, {
      ...(agent.defaultSessionId !== undefined ? { defaultSessionId: agent.defaultSessionId } : {}),
      // D10：普通列表排除访客会话（它们归「访客」组，`/api/guest/sessions`）；
      // 集合在 guest 模块查（guest → session-rows 依赖方向，session-rows 不能反向 import）。
      guestOwnedSessionIds: guestOwnedSessionIds(),
    });

  // 会话列表（默认项目）：与 `/projects/:pid/sessions` **同一个实现**（`sessionRowsOf`），
  // 不再两份各拼一次（现状已漂移出 `peer` 一处字符串一处对象，见任务 0005 · 01 §3 第 1 条）。
  app.get("/api/agents/:id/sessions", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    return c.json({ items: await rowsOf(agent, agent.defaultProjectId ?? "workspace") });
  });

  // 行对象端点（Task 0005 · P6）：`/rows` 是 `SessionRow` 语义上的正式入口。
  //
  // 为什么不直接改名 `/sessions`：那个名字暗示"会话列表"，而返回的是**行对象**
  // （带 Task 名、项目图标、四态、计数分项）。名字与内容不符会让后来人误读接口。
  // 旧端点保留（前端与外部调用还在用），两者**同一个实现**，不各拼一份。
  app.get("/api/agents/:id/rows", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    return c.json({ items: await rowsOf(agent, agent.defaultProjectId ?? "workspace") });
  });

  app.get("/api/agents/:id/projects/:pid/rows", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const pid = c.req.param("pid");
    if (await resolveProject(agent, pid) === undefined) {
      const error = problem("project_not_found", "找不到这个 project（未注册或未绑定）", 404); return c.json(error.body, error.status);
    }
    return c.json({ items: await rowsOf(agent, pid) });
  });

  // project 列表 = 内置 workspace + boundProjectIds 解析（§5.6 定稿：绑定清单才是权威；
  // 扫描即枚举、不建 registry；harness 记录目录不在绑定清单中 → 天然不出现）。
  app.get("/api/agents/:id/projects", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    // 列表逻辑下沉到 projects.ts：HTTP 与 lifeos_project_* 工具共用同一份（含 hidden 排除、默认项目置顶）
    return c.json({ items: await listAgentProjects(agent.id) });
  });

  /*
   * 列表聚合端点（Task 0016 · 剩余项 #6）：一次返回「项目 + 每个项目的会话行 + 房间行」。
   *
   * 为什么需要：打开列表时要 1 次 `/projects` + **每个项目 1 次** `/sessions`。
   * 本机实测（2 个项目）0.06 s + 0.01 s + 0.24 s ≈ 0.31 s；但走隧道（300 ms RTT）时
   * 这 3 次是**串行 RTT**，用户等的是 ≈0.9 s 而不是 0.31 s —— 字节不多，往返太多。
   *
   * 形状纪律（api 规范 2.7：一个对象一处实现）：项目用 `listAgentProjects`、
   * 行用 `rowsOf → sessionRowsWithChildren`（内部是 `sessionRowsOf`），**这里不拼任何字段**，
   * 只是把两次调用合成一个响应。
   * 所以它们不会成为"第二份形状"，将来加字段也自动跟着。
   *
   * 房间行字段已随 room 停用删除（Task 0005 · Part A）——房间里那套「上层管理概念」
   * 不再存在，会话本身照旧在这里返回。
   */
  app.get("/api/agents/:id/groups", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const projects = await listAgentProjects(agent.id);
    const items = await Promise.all(projects.map(async (project) => ({
      project,
      sessions: await rowsOf(agent, project.id),
    })));
    return c.json({ items });
  });

  app.get("/api/agents/:id/projects/:pid/sessions", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const pid = c.req.param("pid");
    if (await resolveProject(agent, pid) === undefined) {
      const error = problem("project_not_found", "找不到这个 project（未注册或未绑定）", 404); return c.json(error.body, error.status);
    }
    // 与 `/api/agents/:id/sessions` **同一个实现**：一次组装出完整的 SessionRow
    // （标题/项目/Task 名/对端/计数/时间/四态），不再由 HTTP 层各自拼。
    return c.json({ items: await rowsOf(agent, pid) });
  });

  // 会话历史：原始条目只读直出（事实源=会话 JSONL；不投影、不改写；分页）
  app.get("/api/agents/:id/sessions/:sessionId/entries", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const raw = await readSessionEntries(agent.id, sessionId);
    if (raw === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    const offset = Math.max(0, Number(c.req.query("offset") ?? "0") || 0);
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? "200") || 200));
    const entries = raw.entries.slice(offset, offset + limit);
    const labels: Record<string, string> = {};
    for (const entry of raw.entries) {
      if (entry.type !== "label") continue;
      const targetId = entry.targetId;
      const label = entry.label;
      if (typeof targetId !== "string") continue;
      if (typeof label === "string" && label !== "") labels[targetId] = label;
      else delete labels[targetId];
    }
    const leafId = raw.entries.length > 0 ? raw.entries[raw.entries.length - 1]?.id : undefined;
    return c.json({
      sessionId,
      header: raw.header,
      total: raw.entries.length,
      offset,
      limit,
      hasMore: offset + entries.length < raw.entries.length,
      leafId: typeof leafId === "string" ? leafId : undefined,
      labels,
      entries,
    });
  });

  // 注册外部项目 + 绑定（合成一步，2026-10-18 拍板）：同 path 幂等复用 pid=uuidv7；只写家目录共用层与 agent.json。
  app.post("/api/agents/:id/projects", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { path?: unknown } | undefined;
    if (body === undefined || typeof body.path !== "string" || body.path.trim() === "") {
      const error = problem("invalid_request", "需要 path 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const bound = await bindProject(agent.id, body.path);
    if ("code" in bound) return fsError(c, bound);
    // 带上默认 Task：绑定即创建，调用方（界面/工具）不用再猜它叫什么
    return c.json({ project: bound.project, defaultTask: { id: bound.defaultTask.id, title: bound.defaultTask.title } }, bound.created ? 201 : 200);
  });

  // 「从列表移除」（2026-10-18 拍板 A）：写 hiddenProjectIds；目录、manifest、会话/记录全部保留；内置 workspace 不可移除。
  app.delete("/api/agents/:id/projects/:pid", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    // 「移除」= 从该助手的列表移除（写 hiddenProjectIds），目录与会话文件原样保留（结构即事实）。
    // 重新注册同一路径（POST /projects）会把 pid 从 hidden 里摘掉，列表里再次出现。
    const result = await unbindProject(agent.id, c.req.param("pid"));
    if (result !== "unbound") { const error = problem(result.code, result.message, result.status); return c.json(error.body, error.status); }
    return c.json({ hidden: c.req.param("pid") });
  });

  // 在某 project 下新建会话：cwd = 项目 path（workspace = ~/.lifeos，拍板2）；外部须已注册且已绑定。
  app.post("/api/agents/:id/projects/:pid/sessions", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const pid = c.req.param("pid");
    /*
     * cwd 走 `cwdOfProject()`（唯一实现，与房间 @ / ask / send 共用）。
     *
     * 上一版这里是 `project.id === "workspace" ? home : project.path!` —— 那句 `!` 是谎：
     * `resolveProject` 的第 4 条分支（内部项目）**不给 path**，于是 cwd = `undefined`，
     * 而 `createSession` 只用它当工具根，不报错（reviewer 0005 · P7-c 的 P1-N1 同族）。
     */
    const cwd = await cwdOfProject(agent.id, pid);
    if (!cwd.ok) {
      const error = problem(cwd.code, cwd.message, cwd.code === "project_not_found" ? 404 : 400);
      return c.json(error.body, error.status);
    }
    return c.json({ sessionId: await createSession(agent.id, cwd.cwd, pid) });
  });

  // 当前项目的任务清单（UI 的 /task 切换器读取；不产生文件、不建索引）。
  // 项目概览（Task 0010）：分组头计数药丸点开的卡。事实清单见 knowledge/architecture/agent.md。
  // 不含 sessions：对话数 = 行上同一份（前端 groups 数据），后端不重算（api 2.7/2.10）。
  app.get("/api/agents/:id/projects/:pid/overview", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const project = await resolveProject(agent, c.req.param("pid"));
    if (project === undefined) { const error = problem("project_not_found", "找不到这个 project", 404); return c.json(error.body, error.status); }
    const isDefault = (agent.defaultProjectId ?? "workspace") === project.id;
    return c.json(await projectOverview(agent.id, project, isDefault));
  });

  app.get("/api/agents/:id/projects/:pid/tasks", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const project = await resolveProject(agent, c.req.param("pid"));
    if (project === undefined) { const error = problem("project_not_found", "找不到这个 project", 404); return c.json(error.body, error.status); }
    // 每个 Task 带上"它下面有哪些会话"（Task 0015 · T14）——界面与 Agent 都能回答
    // "这个 Task 聊了哪些对话"。
    //
    // Task 0005 · P6：原来是**每个 Task 各全扫一遍会话目录**（N 个 Task = N × 26 个文件）。
    // 现在一次扫描按 taskId 分组（`sessionsByTask`），与列表行对象同源。
    const items = await listTasks({ agentId: agent.id, projectId: project.id });
    const grouped = await sessionsByTask(agent.id, project.id);
    const withSessions = items.map((task) => ({ ...task, sessions: grouped.get(task.id) ?? [] }));
    return c.json({ items: withSessions });
  });

  // 重命名会话（写 Pi session_info 展示名；列表标题优先用它）。
  app.put("/api/agents/:id/sessions/:sessionId", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { name?: unknown } | undefined;
    if (body === undefined || typeof body.name !== "string" || body.name.trim() === "") {
      const error = problem("invalid_request", "需要 name 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const sessionId = c.req.param("sessionId");
    if (await getSession(agent.id, sessionId, await cwdOfSession(agent, sessionId)) === undefined) {
      const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status);
    }
    await renameSession(agent.id, sessionId, body.name.trim().slice(0, 80), await cwdOfSession(agent, sessionId));
    return c.json({ sessionId, name: body.name.trim().slice(0, 80) });
  });

  // 删除会话：运行中拒绝（409），否则移除文件与内存态。
  app.delete("/api/agents/:id/sessions/:sessionId", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const result = await deleteSession(agent.id, c.req.param("sessionId"));
    if (result === "not_found") { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    if (result === "running") { const error = problem("session_running", "会话正在运行，先打断再删除", 409); return c.json(error.body, error.status); }
    return c.json({ sessionId: c.req.param("sessionId"), deleted: true });
  });

  app.post("/api/agents/:id/sessions", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    return c.json({ sessionId: await createSession(agent.id, resolveHome(), agent.defaultProjectId ?? "workspace") });
  });

  /**
   * 批注读取（Task 0003 · P5）。
   * 批注存在会话的 custom entry 里（`lifeos_annotation`），不在 messages 投影里，
   * 所以要单独一个端点——前端 `loadMessages` 之后拉一次。
   */
  app.get("/api/agents/:id/sessions/:sessionId/annotations", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const state = await getSession(agent.id, sessionId, await cwdOfSession(agent, sessionId));
    if (state === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    return c.json({ annotations: annotationsOf(state.session.sessionManager) });
  });

  /**
   * 批注写入（Task 0003 · P5）：边标边存，与发消息解耦。
   * 为什么不用"随消息一起存"：用户可能标完先不发；那种批注不应该丢。
   */
  app.post("/api/agents/:id/sessions/:sessionId/annotations", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as {
      op?: unknown; annotation?: unknown; ids?: unknown; consumedBy?: unknown;
    } | undefined;
    const op = body?.op;
    if (op !== "add" && op !== "update" && op !== "remove" && op !== "consume") {
      const error = problem("invalid_request", "op 必须是 add / update / remove / consume", 400); return c.json(error.body, error.status);
    }

    // consume：一批 pending 批注被某一轮消费（发送成功）。**一次落盘**，见 agent-host 的说明。
    if (op === "consume") {
      const ids = body?.ids;
      const consumedBy = body?.consumedBy;
      if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string" || id === "")) {
        const error = problem("invalid_request", "consume 需要非空的 ids（字符串数组）", 400); return c.json(error.body, error.status);
      }
      if (typeof consumedBy !== "string" || consumedBy === "") {
        const error = problem("invalid_request", "consume 需要 consumedBy（该轮用户消息 id）", 400); return c.json(error.body, error.status);
      }
      const sessionId = c.req.param("sessionId");
      const state = await getSession(agent.id, sessionId, await cwdOfSession(agent, sessionId));
      if (state === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
      consumeAnnotations(state.session.sessionManager, ids as string[], consumedBy);
      return c.json({ ok: true, consumed: ids.length });
    }
    const raw = body?.annotation as Record<string, unknown> | undefined;
    if (raw === undefined || typeof raw.id !== "string" || raw.id === "") {
      const error = problem("invalid_request", "annotation.id 必须是非空字符串", 400); return c.json(error.body, error.status);
    }
    // remove 只需要 id；add/update 要完整字段（consume 已在上面单独返回）
    const stored = op === "remove"
      ? { id: raw.id } as never
      : toStoredAnnotation(raw);
    if (stored === undefined) {
      const error = problem("invalid_request", "annotation 字段不完整（需要 messageId/blockIndex/start/end/quote/marks）", 400);
      return c.json(error.body, error.status);
    }
    const sessionId = c.req.param("sessionId");
    const state = await getSession(agent.id, sessionId, await cwdOfSession(agent, sessionId));
    if (state === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    // peer 会话由对端驱动：这里允许写批注（不涉及发消息），但前端目前已禁用。
    appendAnnotation(state.session.sessionManager, op, stored);
    return c.json({ ok: true });
  });

  app.get("/api/agents/:id/sessions/:sessionId", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const state = await getSession(agent.id, c.req.param("sessionId"), await cwdOfSession(agent, c.req.param("sessionId")));
    if (state === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    // 引用完整性（C117）：断裂的分支会让消息"消失"，必须显式报告而不是静默返回 0 条
    const integrity = await sessionIntegrity(agent.id, c.req.param("sessionId"));
    if (integrity !== undefined && integrity.orphanParents > 0) {
      void log.warn("session", "integrity", "会话存在悬空 parentId（分支可能断裂）", {
        agentId: agent.id, sessionId: c.req.param("sessionId"), details: { orphanParents: integrity.orphanParents },
      });
    }
    /*
     * 分页（Task 0016 · P3-S3）：`?tail=N` 只返回**最后 N 条** + `total` + `tailStart`。
     *
     * 为什么必须分页：实测一个 3212 条 entry 的会话，响应 3.12 MB（未压缩）/
     * 0.86 MB（brotli），而首屏只渲染最后 50 条 = **0.15 MB**。
     * 手机 Slow-4G（1.6 Mbps）下 3.12 MB ≈ **15.6 s**、0.86 MB ≈ **4.3 s**、0.15 MB ≈ **0.7 s**。
     * 也就是说：99% 的字节用户当场看不到，却要等它传完。
     *
     * 兼容：不传 `tail` 时返回全部（桌面与既有调用方行为不变；测试与 peer 路径也照旧）。
     */
    const tailRaw = c.req.query("tail");
    const tail = tailRaw === undefined ? undefined : Math.max(1, Math.min(2000, Number(tailRaw) || 0));
    /*
     * `?deferThinking=1`（P8 / B2）：思考正文不下发，只给 `deferred: true`。
     * 实测：200 条消息的窗口里 thinking 占 **999 KB / 1475 KB（68%）**，而首屏思考块默认折叠。
     * 展开时前端再走下面那条 `/entries/:entryId/thinking` 取回。
     * 参考 pi-web（`lib/reader.ts:389-395` + 独立 thinking 路由），但**只在显式请求时**生效：
     * 桌面与 peer 路径要正文，不能被动瘦身。
     */
    const deferThinking = c.req.query("deferThinking") === "1";
    /*
     * `?deferToolPayload=1`（Task 0044 · P1）：工具块的 `arguments` 只下发展开行预览所需字段、
     * `result` 换成 `resultLength`。实测 `01a22ab7`（4383 条 / 18.5MB）：`?tail=200` 的 382KB 里
     * **313KB（93.6%）是 toolCall**（arguments 158 + result 129），而工具块默认折叠。
     * 裁剪后 130KB；再配 `?tail=90` 是 64KB。
     *
     * 与 `deferThinking` 同一形态：**只在显式请求时生效**（桌面与 peer 路径要正文）。
     * 取回走 `GET …/entries/:entryId/tool/:callId`。
     * 参考 lobe-chat `packages/tool-view-model/src/project.ts`（保留 `contentLength`、
     * 跑着的不投影、折叠行要用的状态字段不动）。
     */
    const deferToolPayload = c.req.query("deferToolPayload") === "1";
    const all = displayMessagesOf(state, { deferThinking, deferToolPayload });
    /*
     * 压缩标记永远跟着首屏（P7-S9b，真机验收才暴露）：压缩卡的投影位置是**第一条**
     * （pi 把 compaction 放在保留段之前），而 `?tail=200` 只取最后 200 条 ——
     * 一个 280 条消息的会话里，卡片必然落在窗口外，用户看到的仍是"历史从中间开始"，
     * 等于这条修复没生效（实测：修前 tail=200 → 压缩卡 **0 条**）。
     *
     * 所以把**窗口之外的**压缩标记补回队首。它只有一条、且是"说明"不是内容，
     * 语义上也对：用户看到这段窗口，前面确实被压缩过。
     */
    /*
     * 游标分页（Task 0016 · B3 / 剩余项 #11）：`?before=<messageId>` 取它**之前**的 N 条。
     *
     * 为什么必须有：`?tail=200` 让首屏只下 200 条，但**没有"更早"的取法** —— 用户往上滚到
     * 200 条就撞墙（哨兵消失），比"加载慢"更糟：内容直接不可达（只能去「完整历史」看原始条目）。
     *
     * 为什么用 entry id 而不是下标：下标会随"新增消息/压缩"漂移，而 entry id 是稳定身份
     * （批注与 thinking 端点都靠它）。参考 lobe-chat 游标分页
     * `store/chat/slices/message/actions/transcript.ts:82-125`：以首条的 id 作为下一页的锚点。
     */
    const before = c.req.query("before");
    /*
     * 切片规则全部在 `src/session-page.ts`（Task 0042 · P1-a）：这个文件里**不再自己判**
     * "补不补压缩标记 / 游标从哪取"——那两处判据各写一遍就必然漂
     * （上一版就是这样：`sliceStart !== 0` 对 `?tail=` 对、对 `?before=` 错，
     * 于是每翻一页都补同一条标记，前端拼起来后 `key` 重复）。
     */
    const slice = pageSlice(all, before, tail, 200);
    if ("cursorNotFound" in slice) {
      // 游标失效（会话被压缩/分支切换）：明确报错，让前端退回最新一页，不假装"没有更早的"
      const error = problem("cursor_not_found", "这个游标不在当前会话里（可能刚发生过压缩）", 409);
      return c.json(error.body, error.status);
    }
    /*
     * 每条 user 消息的作者（D12a · Task 0028）：speaker（TurnOrigin）投成对外形状
     * `author?: { kind, id, name }` —— 裁掉内部字段；无 origin / batch 不带（前端回落，不猜）。
     * 名字同源：user → owner human 实体；guest 兜底 → rooms/store 的 userDisplayNameOf（唯一实现）。
     * 只挂**这一个端点**：rail 只要 text、peer 是 Agent 读侧、访客自看列表不需要。
     */
    const messages = await withMessageAuthors(slice.messages, {
      // 0001（P0-D）：作者名/Id 读 human 实体（载体唯一）——不再读 user.json 档案
      profile: async () => {
        const entity = await ensureOwnerEntity();
        return { id: entity.id, name: entity.name };
      },
      guestName: (userId) => userDisplayNameOf(userId),
    });
    // Task 0011：把工具根的**来源**一并下发（task-worktree / session-header / process-fallback）。
    // 落到 fallback 时 `cwdInfoOf` 已经 warn；前端/诊断可以直接看到“这一轮到底在哪个目录跑”。
    const cwdInfo = await cwdInfoOf(agent.id, c.req.param("sessionId"));
    return c.json({
      sessionId: c.req.param("sessionId"),
      cwd: cwdInfo.cwd,
      cwdSource: cwdInfo.source,
      messages,
      // 分页元信息：`total` = 全会话条数，`tailStart` = 这次返回的**首条正文**在全会话里的下标
      //（补回队首的压缩标记不算正文，否则缓存键里的下标会跟着标记数量漂）
      total: all.length,
      tailStart: slice.tailStart,
      // 更早的还能不能取（B3）：`olderCursor` 传回 `?before=` 即可再取一页
      hasOlder: slice.hasOlder,
      ...(slice.olderCursor !== undefined ? { olderCursor: slice.olderCursor } : {}),
      // payload 是观测（Task 0012 P1）：图片/文本字节 + 上限从哪来；limit=null 表示该 provider 未声明上限
      // `meta.room`（房间根归属反查）已随 room 停用删除（Task 0005 · Part A）。
      meta: {
        ...sessionMeta(agent.id, state),
        payload: await payloadMetaOf(state),
      },
      ...(integrity !== undefined ? { integrity } : {}),
    });
  });

  /*
   * 导航竖条的刻度投影（Task 0020 · P1）。
   *
   * 为什么不给前端算：前端只持有窗口内的消息（`?tail=200` + `?before=` 游标），
   * 实测最长会话 2290 条 entry / 548 条刻度，大部分不在首屏那一页里。
   * 这里与会话详情用**同一个 `messagesOf()`**，所以刻度只能展开成 `messagesOf` 的同一套 id
   *（`specs/code/api/api.md` 2.7「一个形状一处实现」）。
   *
   * 为什么要 `deferThinking`：思考正文在 200 条消息的窗口里占 68% 字节（见上面详情的注释），
   * 而刻度只用 `text`（`messagesOf` 的 `text` 只由 text 块拼成，与思考无关）。
   * 不开它也能算对，但会把几百 KB 无用的 thinking 读进内存。
   *
   * 为什么不带缓存：`no-store` 的理由同会话详情——会话随时在长，
   * 任何一层缓存都会让竖条比正文短一截（而用户看到的正是对不上的那一下）。
   */
  app.get("/api/agents/:id/sessions/:sessionId/rail", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const state = await getSession(agent.id, sessionId, await cwdOfSession(agent, sessionId));
    if (state === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    return c.json({ items: railTicksOf(displayMessagesOf(state, { deferThinking: true })) });
  });
  /*
   * 单段思考正文（P8 / B2）：会话详情用 `?deferThinking=1` 时不发思考正文，
   * 前端展开某一段时按 `entryId + blockIndex` 取回。
   *
   * 为什么用 entryId 而不是消息下标：下标会随窗口/分页漂，entry id 是稳定身份
   *（批注也靠它，Task 0003 的既有口径）。`blockIndex` 是该 entry 内 assistant content 的下标，
   * 前后端**同一份投影顺序**（`messagesOf` 与这里都用 Pi 的 content 数组序），所以能对上。
   *
   * 参考 pi-web：`app/api/sessions/[id]/entries/[entryId]/thinking/route.ts`
   *（它同样按 entryId 取，且只认 assistant 的 thinking 块）。
   */
  app.get("/api/agents/:id/sessions/:sessionId/entries/:entryId/thinking", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const raw = await readSessionEntries(agent.id, c.req.param("sessionId"));
    if (raw === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    const entryId = c.req.param("entryId");
    const entry = raw.entries.find((candidate) => candidate.id === entryId);
    if (entry === undefined) { const error = problem("entry_not_found", "找不到这条记录", 404); return c.json(error.body, error.status); }
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) {
      const error = problem("not_thinking", "这条记录没有思考块", 400); return c.json(error.body, error.status);
    }
    const blockIndex = Number(c.req.query("blockIndex") ?? "0");
    if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= message.content.length) {
      const error = problem("invalid_request", "blockIndex 越界", 400); return c.json(error.body, error.status);
    }
    const part = message.content[blockIndex] as { type?: string; thinking?: unknown };
    if (part.type !== "thinking") {
      const error = problem("not_thinking", "这个下标不是思考块", 400); return c.json(error.body, error.status);
    }
    return c.json({ entryId, blockIndex, text: typeof part.thinking === "string" ? part.thinking : "" });
  });

  /*
   * 单个工具调用的完整正文（Task 0044 · P1）：对话详情用 `?deferToolPayload=1` 时
   * `arguments`/`result` 被裁掉，展开某个工具块时按 `entryId + callId` 取回。
   *
   * 为什么带 callId 而不只 entryId：一条 assistant entry 里可以有多个 toolCall
   *（实测单轮最多 312 个），只给 entryId 就得把整条 entry 的所有块都发回来 —— 那比不裁更糟。
   *
   * 为什么两条错误分开：`entry_not_found`（这条记录不在了）与 `tool_call_not_found`
   *（记录在、但里面没有这个 callId）是两种不同的病，前端要能分别说清楚
   *（`specs/code/api/api.md` 2.3：不把"资源在、失败在别处"报成 404 的同一句话）。
   */
  app.get("/api/agents/:id/sessions/:sessionId/entries/:entryId/tool/:callId", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const raw = await readSessionEntries(agent.id, c.req.param("sessionId"));
    if (raw === undefined) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    const entryId = c.req.param("entryId");
    const entry = raw.entries.find((candidate) => candidate.id === entryId);
    if (entry === undefined) { const error = problem("entry_not_found", "找不到这条记录", 404); return c.json(error.body, error.status); }
    const callId = c.req.param("callId");
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) {
      const error = problem("tool_call_not_found", "这条记录里没有工具调用", 404); return c.json(error.body, error.status);
    }
    const part = message.content.find((candidate) => {
      const block = candidate as { type?: string; id?: string };
      return block.type === "toolCall" && block.id === callId;
    }) as { arguments?: unknown } | undefined;
    if (part === undefined) {
      const error = problem("tool_call_not_found", "这条记录里没有这个工具调用", 404); return c.json(error.body, error.status);
    }
    /*
     * 结果正文从**对应的 toolResult 消息**里取（不在 toolCall 自己身上）：
     * 投影时是按 `toolCallId` 精确配对挂回去的（`buildMessages`），这里走同一条配对规则。
     */
    let resultText: string | undefined;
    for (const candidate of raw.entries) {
      const m = candidate.message as { role?: string; toolCallId?: string; content?: unknown } | undefined;
      if (m?.role !== "toolResult" || m.toolCallId !== callId) continue;
      const content = m.content;
      if (typeof content === "string") { resultText = content; break; }
      if (Array.isArray(content)) {
        resultText = content
          .flatMap((item) => ((item as { type?: string; text?: string }).type === "text" ? [(item as { text?: string }).text ?? ""] : []))
          .join("");
        break;
      }
    }
    return c.json({
      entryId, callId,
      arguments: part.arguments ?? {},
      ...(resultText !== undefined ? { result: resultText, resultLength: resultText.length } : {}),
    });
  });

  // 对账端点（协议 P1·1.2）：内存账本（running/done/error）在，进程重启则兜底读 JSONL（done/lost）。
  app.get("/api/agents/:id/sessions/:sessionId/turns/last", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    if (!(await sessionExists(agent.id, c.req.param("sessionId")))) {
      const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status);
    }
    /*
     * 人的会话没有回合（T2 · 0061）：JSONL 的对账判据（`readTurnVerdict`）把"最后一条 user 后没有
     * assistant"读成 `lost`——那是 AI 会话的语义。对人的会话，同一份文件只是消息记录，恒回 `{turn:null}`，
     * 否则界面会把"人自己说的话"渲染成"上一轮失败/可重发"。
     */
    if (agentKindOf(agent) === "human") return c.json({ turn: null });
    return c.json(await turnLastOf(agent.id, c.req.param("sessionId")));
  });

  // 前端批量上报（协议 P1·1.5）：≤50 条/批、单批 ≤16KiB、逐条写进 frontend-<date>.jsonl。
  app.post("/api/logs", async (c) => {
    const raw = await c.req.text();
    if (raw.length > 16 * 1024) { const error = problem("invalid_request", "批量过大（>16KiB）", 400); return c.json(error.body, error.status); }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { const error = problem("invalid_request", "body 不是合法 JSON", 400); return c.json(error.body, error.status); }
    const events = (parsed as { events?: unknown }).events;
    if (!Array.isArray(events) || events.length === 0 || events.length > 50) {
      const error = problem("invalid_request", "events 必须是 1..50 条的数组", 400); return c.json(error.body, error.status);
    }
    const written = await appendFrontendRows(events as Array<Record<string, unknown>>);
    void log.info("http", undefined, "frontend-logs", { details: { written, requestId: "batch" } });
    return c.json({ written });
  });

  // 入站请求体上限（浏览器 → Life OS）。注意：这是**我们自己的**限额，与"出站到网关"的 3.5MB 上限是两件事
  // （后者见 knowledge/design/image-input.md 与 src/payload-limit.ts，且校验发生在鉴权之后，探针测不到）
  const messagesBodyLimit = bodyLimit({
    maxSize: MAX_SESSION_IMAGE_BYTES * 2,
    onError: (c) => {
      const error = problem("payload_too_large", `请求体超过 ${(MAX_SESSION_IMAGE_BYTES * 2) / (1024 * 1024)}MB`, 413);
      return c.json(error.body, error.status);
    },
  });
  app.post("/api/agents/:id/sessions/:sessionId/messages", messagesBodyLimit, async (c) => {
    /*
     * 排空（dev supervisor）在入口拒；**冻结不在入口拦**——它装在唯一的准入点 `reserveTurn` 上，
     * 由 `dispatchToSession` 返回 `backend_draining`，下面映射成同一个 503。
     * 这样"冻结"只有一条判定（准入点），入口不另列一份（api 2.7）。
     * 文案不分场景：排空也是重启，用户只需要知道"稍后再发，在跑的不受影响"。
     */
    if (isDraining()) {
      const error = problem("backend_draining", "后端正在重启，正在跑的回合不受影响，请稍后再发", 503); return c.json(error.body, error.status);
    }
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { text?: unknown; behavior?: unknown; images?: unknown; origin?: unknown } | undefined;
    if (body === undefined || typeof body.text !== "string" || body.text.trim() === "") {
      const error = problem("invalid_request", "需要 text 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    /*
     * 发起方（todo #56）：`origin` 可选，缺省 = 用户。
     *
     * 为什么要这条通道：绕过 `lifeos_send` 直接 POST（本地脚本/排障）时，这一轮
     * 原来一律记成 `{kind:"user"}` —— 界面把 Agent 的指令显示成用户的气泡，
     * **模型侧也当用户指令**（`speakerSection()` 写进系统提示）。
     *
     * 形状校验在 `parseOriginInput()`（纯函数，可穷举）；这里只把 agentId 换成一个**真实存在**的
     * Agent 并补上显示名：名字只有一个来源（agent.json），不接受调用方自报（Task 0051 同族缺陷）。
     * 标错必须报错，**不得静默回落成用户** —— 静默回落就是这个缺陷本身。
     */
    const parsedOrigin = parseOriginInput(body.origin);
    if (!parsedOrigin.ok) {
      const error = problem(parsedOrigin.code, parsedOrigin.message, 400); return c.json(error.body, error.status);
    }
    let turnOrigin = parsedOrigin.origin;
    if (turnOrigin.kind === "agent") {
      const originAgent = await readAgent(turnOrigin.agentId);
      if (originAgent === undefined || originAgent.archivedAt !== undefined) {
        const error = problem("unknown_agent",
          `origin.agentId 指向的 Agent 不存在或已归档：${turnOrigin.agentId}`, 400);
        return c.json(error.body, error.status);
      }
      const originName = (originAgent.name ?? "").trim();
      turnOrigin = { ...turnOrigin, ...(originName !== "" ? { name: originName } : {}), via: turnOrigin.via ?? "http" };
    }
    const sessionId = c.req.param("sessionId");
    const state = await getSession(agent.id, sessionId, await cwdOfSession(agent, sessionId));
    if (state === undefined) {
      const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status);
    }
    /*
     * 人的会话 = **透传**（T2 · 0061）：只追加、不跑模型。
     *
     * 判据只认 `agentKindOf`（`src/agents.ts` 的唯一判据；本文件不写 `kind === "human"`——A4 有结构测试）。
     * 透传分支**不进** `dispatchToSession`：没有回合事件 / running / assistant / 未读（A2 的判据）；
     * 业务动作在 `src/human-session.ts` 的 `appendHumanMessage()`（唯一实现）。
     *
     * T2 只做文本：`behavior`（人的会话没有队列可 drain）/ `images` 一律 400 —— 静默忽略会让调用方
     * 以为排了队 / 发了图。`origin` 也一样 400（T8′）：发言者由服务端按会话标记派生，客户端不开口子。
     */
    if (agentKindOf(agent) === "human") {
      if (body.behavior !== undefined || (Array.isArray(body.images) && body.images.length > 0)) {
        const error = problem("invalid_request", "人的会话目前只支持文本：不支持 behavior（无队列）与 images", 400);
        return c.json(error.body, error.status);
      }
      if (body.origin !== undefined) {
        const error = problem("invalid_request", "人的会话不接受客户端 origin：发言者由服务端按会话标记派生（T8′）", 400);
        return c.json(error.body, error.status);
      }
      /*
       * T8′：发言者**服务端派生**——owner lane（带 `lifeos_owner_lane`，by = 建 lane 的 Agent）上的
       * 发言 = 那个 Agent 的声音；无标记 → 本人（appendHumanMessage 缺省 `{kind:"user"}`）。
       * 客户端 origin 已在上一行拒掉：这里不再有“自称任何身份”的口子。
       */
      const lane = await laneMarkerOfSession(agent.id, sessionId);
      const appended = appendHumanMessage({
        agentId: agent.id, sessionId, text: body.text, session: state,
        ...(lane !== undefined ? { origin: { kind: "agent", agentId: lane.by, via: "owner_lane" } as const } : {}),
      });
      return c.json({ accepted: true, transport: "human", messageId: appended.messageId, turnId: appended.turnId }, 201);
    }
    // 发言权：**只看“这一轮是否在跑”**，不看会话来源（Task 0014 · D4/D6）。
    // 旧实现在这里无条件拒绝对话会话（`peer_conversation_readonly`），
    // 理由写的是“用户插话会打乱对方正在跑的回合”——理由关并发，结论却是永久只读，
    // 而且普通会话根本没有并发守卫。现在两条入口同一条规则，判定只在 `runTurn`/`sessionBusyOf` 一处。
    //
    // 顺序要求：`behavior` 必须先于“新回合”判定被解析——否则生成中想插话也会被 409 吃掉。
    const behavior = body.behavior === "steer" || body.behavior === "followUp" ? body.behavior : undefined;
    // 图片校验：张数、单张大小、魔数、会话字节预算（docs/design/image-input.md 约束表）
    const images = validateImages(body.images, sessionImageBytesOf(state));
    if (!images.ok) {
      const error = problem(images.code, images.message, images.code === "too_many_images" || images.code === "session_image_budget_exceeded" ? 422 : 400);
      return c.json(error.body, error.status);
    }
    if (images.images.length > 0) {
      // 能力门控：模型没声明图片输入就明确拒绝，而不是让 provider 报一个看不懂的错
      const choice = await resolveModelChoice(agent.id);
      const support = await declaredModelImageSupport(choice?.choice);
      if (support === false) {
        const error = problem("model_no_image_input", `当前模型 ${choice?.choice.defaultModel ?? ""} 未声明图片输入能力，请换一个支持看图的模型`, 400);
        return c.json(error.body, error.status);
      }
    }
    /*
     * 生成中投入输入 → 进**我们自己的队列**（E 阶段）。
     *
     * `behavior` 参数保留但废弃：现在只有一种队列（不再分 steer / followUp）。
     * 存量调用方还传它也不会报错（agent-host 里记一条 warn）。
     */
    if (behavior !== undefined) {
      // `images` 随消息排队（2026-12-02 缺陷修复）：之前这里只传 text，
      // 用户附图 + 会话在跑 → 图被静默丢弃（校验已在上面的 validateImages 做过）。
      const verdict = await queueSessionInput(agent.id, sessionId, body.text, turnOrigin, images.images);
      if ("code" in verdict) {
        if (verdict.code === "session_not_found") { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
        if (verdict.code === "session_idle") {
          const error = problem("session_idle", "会话空闲：改为新回合处理（决策 b）", 409); return c.json(error.body, error.status);
        }
        if (verdict.code === "error") {
          const error = problem("queue_failed", verdict.message, 400); return c.json(error.body, error.status);
        }
        const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status);
      }
      return c.json({ queued: true }, 202);
    }
    /*
     * 新回合：**投递链只有一处实现**（`dispatchToSession`，Task 0005 · A-1）。
     *
     * 这里原来自己写了一遍「reserveTurn → 409 → 命名 → runTurn → 失败分级日志」——
     * 与 `session-dispatch.ts` 逐行同义，属于 api 2.7 的第二份实现（C201 同型）。
     * 收口之后，本路由只负责 HTTP 特有的三件事：`behavior` 进队列、图片校验/能力门控、错误码映射。
     *
     * 409 的文案仍用 route 这一版：它比 dispatch 多一条出口（`behavior` 进队列是 HTTP 才有的能力），
     * 直接搬 dispatch 的通用文案会把用户唯一能立刻用的那条路说没了。
     */
    const dispatched = await dispatchToSession({
      agentId: agent.id,
      sessionId,
      text: body.text,
      origin: turnOrigin,
      images: images.images,
      nameFromFirstMessage: true,
      // 上面为了校验图片/取 cwd 已经装载过，直接交进去（reviewer 第 5 轮 P2-7：别再装载一次）
      session: state,
    });
    if (!dispatched.ok) {
      if (dispatched.code === "session_running") {
        const error = problem("session_running",
          "这一轮还没结束，新消息没有发出：等它跑完再发 / 带 behavior 发送（进队列，本轮结束后自动发）/ 打断后重发", 409);
        return c.json(error.body, error.status);
      }
      /* 冻结不是“打架”（P0 §3.4 / api 2.3）：同一个码 backend_draining，前端不用改 */
      if (dispatched.code === "backend_draining") {
        const error = problem("backend_draining", dispatched.message, 503);
        return c.json(error.body, error.status);
      }
      const error = problem("session_not_found", "找不到这个会话", 404);
      return c.json(error.body, error.status);
    }
    // 202 立刻带回 turnId：调用方（前端/工具/排查工具）要用它认领这一轮（Task 0014 · L4）。
    return c.json({ accepted: true, images: images.images.length, turnId: dispatched.turnId }, 202);
  });

  // ── 通知中心（E2）：通知要有历史（用户 2026-11-30：「现在是通知了一会儿就消失了，没法查看历史的」）──

  app.get("/api/agents/:id/notices", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const file = await readNotices(agent.id);
    return c.json({ items: file.items, unread: unreadCountOf(file) });
  });

  /** 标已读：不传 `ids` = 全部（"全部标为已读"是同一个动作的边角）。 */
  app.post("/api/agents/:id/notices/read", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { ids?: unknown } | undefined;
    if (body !== undefined && body.ids !== undefined) {
      if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
        const error = problem("invalid_request", "ids 必须是字符串数组", 400); return c.json(error.body, error.status);
      }
    }
    const ids = Array.isArray(body?.ids) ? body.ids as string[] : undefined;
    const file = await markNoticesRead(agent.id, ids);
    return c.json({ items: file.items, unread: unreadCountOf(file) });
  });

  // ── 会话队列（E 阶段）：运行中发的消息在这里排队，回合结束按顺序下发 ──
  //
  // 一条队列 = 一条会话（用户 2026-11-30：「要和具体的 session 绑定」）：
  // 路径里 agentId 与 sessionId 两段都在，A 的队列不可能出现在 B。

  app.get("/api/agents/:id/sessions/:sessionId/queue", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    if (!isSafeSegment(sessionId)) { const error = problem("invalid_request", "sessionId 不合法", 400); return c.json(error.body, error.status); }
    const exists = await sessionExists(agent.id, sessionId).catch(() => false);
    if (!exists) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    // 只有跑起来的会话才有内存里的队列；磁盘上有就读它（刷新后仍在 = E-3）。
    const queue = await readQueue(agent.id, sessionId);
    return c.json({ items: queue.items });
  });

  app.patch("/api/agents/:id/sessions/:sessionId/queue/:itemId", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const itemId = c.req.param("itemId");
    if (!isSafeSegment(sessionId) || !isSafeSegment(itemId)) { const error = problem("invalid_request", "参数不合法", 400); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { text?: unknown } | undefined;
    if (body === undefined || typeof body.text !== "string") { const error = problem("invalid_request", "需要 text", 400); return c.json(error.body, error.status); }
    const result = await updateQueued(agent.id, sessionId, itemId, body.text);
    if (!result.ok) {
      if (result.code === "queue_item_not_found") { const error = problem("queue_item_not_found", "找不到这条排队消息", 404); return c.json(error.body, error.status); }
      const error = problem("invalid_request", "text 不能为空", 400); return c.json(error.body, error.status);
    }
    return c.json({ items: result.items });
  });

  app.delete("/api/agents/:id/sessions/:sessionId/queue/:itemId", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const itemId = c.req.param("itemId");
    if (!isSafeSegment(sessionId) || !isSafeSegment(itemId)) { const error = problem("invalid_request", "参数不合法", 400); return c.json(error.body, error.status); }
    const result = await removeQueued(agent.id, sessionId, itemId);
    if (!result.ok) { const error = problem("queue_item_not_found", "找不到这条排队消息", 404); return c.json(error.body, error.status); }
    return c.json({ items: result.items });
  });

  // 调序：把某条移到 to（0-based，越界 = invalid_request，不夹取）
  app.post("/api/agents/:id/sessions/:sessionId/queue/:itemId/move", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const itemId = c.req.param("itemId");
    if (!isSafeSegment(sessionId) || !isSafeSegment(itemId)) { const error = problem("invalid_request", "参数不合法", 400); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { to?: unknown } | undefined;
    if (body === undefined || typeof body.to !== "number") { const error = problem("invalid_request", "需要 to（数字）", 400); return c.json(error.body, error.status); }
    const result = await moveQueued(agent.id, sessionId, itemId, body.to);
    if (!result.ok) {
      if (result.code === "queue_item_not_found") { const error = problem("queue_item_not_found", "找不到这条排队消息", 404); return c.json(error.body, error.status); }
      const error = problem("invalid_request", "to 越界", 400); return c.json(error.body, error.status);
    }
    return c.json({ items: result.items });
  });

  // 手动下发（打断之后用）：把队首那条发出去。会话在跑 → 409（有别的出口：等它完 / 打断）
  app.post("/api/agents/:id/sessions/:sessionId/queue/resume", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    if (!isSafeSegment(sessionId)) { const error = problem("invalid_request", "sessionId 不合法", 400); return c.json(error.body, error.status); }
    const exists = await sessionExists(agent.id, sessionId).catch(() => false);
    if (!exists) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    const result = await resumeQueue(agent.id, sessionId);
    if (!result.ok) { const error = problem(result.code, result.message, 409); return c.json(error.body, error.status); }
    return c.json({ sent: result.sent }, 202);
  });

  // 单条立即发送（Task 0029，用户拍板：气泡上加「立即发送」）：点哪条发哪条，其余顺序不变。
  // 与 resume 同族（手动续发）：忙 → 409 同一个打架语义；条不在 → 404；受理 → 202。
  app.post("/api/agents/:id/sessions/:sessionId/queue/:itemId/send", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    const itemId = c.req.param("itemId");
    if (!isSafeSegment(sessionId) || !isSafeSegment(itemId)) { const error = problem("invalid_request", "参数不合法", 400); return c.json(error.body, error.status); }
    const exists = await sessionExists(agent.id, sessionId).catch(() => false);
    if (!exists) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    const result = await sendQueuedItemNow(agent.id, sessionId, itemId);
    if (!result.ok) {
      if (result.code === "queue_item_not_found") { const error = problem(result.code, result.message, 404); return c.json(error.body, error.status); }
      const error = problem(result.code, result.message, 409); return c.json(error.body, error.status);
    }
    return c.json({ sent: result.sent }, 202);
  });

  // 清空整条队列（用户主动放弃）
  app.delete("/api/agents/:id/sessions/:sessionId/queue", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const sessionId = c.req.param("sessionId");
    if (!isSafeSegment(sessionId)) { const error = problem("invalid_request", "sessionId 不合法", 400); return c.json(error.body, error.status); }
    const removed = await clearQueued(agent.id, sessionId);
    return c.json({ removed });
  });

  // 打断（Pi abort()）：run 的 finally 会照常发 done，前端据此收尾。
  //
  // 回执必须回答"真的打断了吗"（Task 0047）：`aborted: false` = 会话在但没有在跑的回合，
  // 界面不能把它当成功（旧行为无条件回 true，于是"已经结束的一轮"也能反复点出「已请求打断」）。
  //
  // owner-only 双闸（f-zdtamigmw11n C1）：不进 PRINCIPAL_SCOPED（默认 owner 闸就 403）
  // + 处理器再判 isOwnerPrincipal（第二刀，与 GET /api/entities / sandbox/diagnostics 同款）。
  // Agent 走 lifeos_session_abort（四层主体鉴权在工具内）；HTTP 仅用户/UI。
  // 注：isOwnerPrincipal 把 anonymous-local（本机回环）判 owner（authorize/types.ts:43）——
  // 本机匿名（= 测试/e2e 合法通道）放行；访客/远程匿名拦下。
  app.post("/api/agents/:id/sessions/:sessionId/abort", async (c) => {
    const principal = resolvePrincipal(c);
    if (!isOwnerPrincipal(principal)) {
      const error = problem("forbidden", "这个接口只允许主人使用", 403);
      return c.json(error.body, error.status);
    }
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const result = await abortSession(agent.id, c.req.param("sessionId"));
    if (result === "not-found") { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    // `idle` 不是错误（空闲也能安全调），但必须让调用方知道"没有可打断的东西"
    return c.json({ aborted: result === "aborted" });
  });

  // 只取消正在进行的自动重试，不打断整轮（Task 0007 · A2）。
  // Pi CLI 在重试退避期间按 Esc 走的是 abortRetry()（interactive-mode.ts:3749-3752），语义与 abort() 不同：
  // 取消重试 = "别试了，我自己处理"；abort = "整轮别跑了"。我们此前只有后者。
  app.post("/api/agents/:id/sessions/:sessionId/retry/abort", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    if (!(await sessionExists(agent.id, c.req.param("sessionId")))) {
      const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status);
    }
    if (!abortRetryOf(agent.id, c.req.param("sessionId"))) {
      const error = problem("not_retrying", "这个会话当前没有在自动重试", 409); return c.json(error.body, error.status);
    }
    return c.json({ retryAborted: true });
  });


  // 压缩上下文（Pi compact()；会先 abort 当前 run）
  app.post("/api/agents/:id/sessions/:sessionId/compact", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const result = await compactSession(agent.id, c.req.param("sessionId"));
    if (!result.ok) { const error = problem("compact_failed", result.message, 400); return c.json(error.body, error.status); }
    return c.json({ summary: result.summary });
  });

  // 会话级切模型（Pi setModel()）：{ provider, model }
  app.post("/api/agents/:id/sessions/:sessionId/model", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { provider?: unknown; model?: unknown } | undefined;
    if (body === undefined || typeof body.provider !== "string" || typeof body.model !== "string") {
      const error = problem("invalid_request", "需要 provider 与 model 字段", 400); return c.json(error.body, error.status);
    }
    const result = await setSessionModel(agent.id, c.req.param("sessionId"), body.provider, body.model);
    if (!result.ok) {
      // 三种失败分开报：会话不在 / 清单里没有 / Pi 拒绝（如 provider 没配 API key）——原因原样给界面
      if (result.reason === "session_not_found") { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
      if (result.reason === "model_not_found") { const error = problem("model_not_found", `models.json 里没有 ${body.provider}/${body.model}`, 404); return c.json(error.body, error.status); }
      const error = problem("model_rejected", result.message, 409); return c.json(error.body, error.status);
    }
    return c.json({ provider: body.provider, model: body.model });
  });

  // 会话级思考级别（Pi setThinkingLevel()）：{ level }
  app.post("/api/agents/:id/sessions/:sessionId/thinking", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { level?: unknown } | undefined;
    if (body === undefined || typeof body.level !== "string") {
      const error = problem("invalid_request", "需要 level 字段", 400); return c.json(error.body, error.status);
    }
    const level = THINKING_LEVELS.find((item) => item === body.level);
    if (level === undefined) {
      const error = problem("invalid_request", `level 只能是 ${THINKING_LEVELS.join(" / ")}`, 400); return c.json(error.body, error.status);
    }
    const result = setSessionThinking(agent.id, c.req.param("sessionId"), level);
    if (!result.ok) { const error = problem("session_not_found", "找不到这个会话", 404); return c.json(error.body, error.status); }
    // 回实际生效值：Pi 会按模型能力夹取，直接把入参回显就是假数据
    return c.json({ level: result.level });
  });

  /*
   * 全局事件通道（Task 0028 · P3：默认 WebSocket）。
   *
   * 浏览器同源 HTTP/1.1 只有 6 条连接，而每个标签页都要一条常驻通道 —— 用 SSE 时
   * 开满 6 个标签就会把**整页**（连静态资源）堵死（Task 0027 · E1/E3 实测）。
   * WebSocket 不占那 6 条额度，所以默认走 ws（实现在 `src/event-socket.ts`）。
   *
   * 这里保留 SSE 分支，但**必须显式** `?transport=sse`：
   *  - 只读工具（`scripts/session-state.mjs`）与排障时用；
   *  - 未带该参数时返回 426，让"谁还在用 SSE"这件事可见（不静默降级）。
   */
  app.get("/api/events", (c) => {
    if (c.req.query("transport") !== "sse") {
      c.header("Connection", "Upgrade");
      c.header("Upgrade", "websocket");
      return c.body("事件通道已改为 WebSocket：请连接 ws://…/api/events；如需 SSE 兼容路径请加 ?transport=sse", 426);
    }
    return streamSSE(c, async (stream) => {
      let finished: () => void = () => undefined;
      const finishedPromise = new Promise<void>((resolve) => { finished = resolve; });
      /*
       * 与 ws 分支同一条纪律（Task 0071）：**abort 必须在第一个 await 之前接管**。
       * `StreamingApi.write()` 吞掉写错误（hono `utils/stream.js` 的 `write` 有 `catch {}`），
       * 客户端在 prune / 快照写出的窗口里断开时不会抛；等走到下面才注册 onAbort，abort 已经发生过
       * （`AbortSignal` 只触发一次，`StreamingApi.abort()` 也有 `if (!this.aborted)` 幂等闸），
       * `finishedPromise` 永不 resolve → 回调挂死，bus/sink/ping 全留着，每 10s 还往死连接写一次心跳。
       * 末尾的 `aborted` 判断是“注册前就已经断开”的边界（与 ws 分支的 `readyState` 判据等价）。
       */
      stream.onAbort(() => finished());
      c.req.raw.signal.addEventListener("abort", () => finished());
      if (c.req.raw.signal.aborted) finished();
      await pruneSessionViewsOnce();   // 先清孤儿未读，再生成快照（否则快照会把已删会话的蓝点带给界面）
      const connectionId = randomUUID();
      const sink = createBoundedSink({
        write: (event) => stream.writeSSE({ event: event.type, id: String(event.seq), data: JSON.stringify(event) }),
        limitBytes: STREAM_HIGH_WATER_BYTES,
      });
      const bus = subscribeBus({
        id: connectionId,
        offer: (event) => sink.offer(event),
        overflowed: () => { void stream.close(); finished(); },   // 过载：关闭，客户端重连
      });
      // 同步块：订阅之后立刻取快照（bus.seq 即基线）
      const snapshot = { connectionId, seq: bus.seq, ...globalSnapshot() };
      const ping = setInterval(() => { void stream.writeSSE({ event: "ping", data: "{}" }).catch(() => finished()); }, STREAM_PING_MS);
      try {
        await stream.writeSSE({ event: "snapshot", id: String(bus.seq), data: JSON.stringify(snapshot) });
        bus.ready();
        await finishedPromise;
      } finally {
        clearInterval(ping);
        bus.close();
        sink.close();
      }
    });
  });

  // 焦点上报：客户端说"我正在看哪个会话、页面是否可见"。细节流据此路由；可见时顺手记为已读。
  app.put("/api/events/focus", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { connectionId?: unknown; agentId?: unknown; sessionId?: unknown; visible?: unknown } | undefined;
    if (body === undefined || typeof body.connectionId !== "string" || typeof body.visible !== "boolean") {
      const error = problem("invalid_request", "需要 connectionId（字符串）与 visible（布尔）", 400); return c.json(error.body, error.status);
    }
    const hasTarget = typeof body.agentId === "string" && body.agentId !== "" && typeof body.sessionId === "string" && body.sessionId !== "";
    // 同时查看的会话（右侧抽屉里的对端 Agent 会话）：校验形状 + 去重 + 上限，形状不对直接 400。
    const rawWatching = (body as { watching?: unknown }).watching;
    let watching: Array<{ agentId: string; sessionId: string }> = [];
    if (rawWatching !== undefined) {
      if (!Array.isArray(rawWatching)) {
        const error = problem("invalid_request", "watching 必须是数组", 400); return c.json(error.body, error.status);
      }
      const seen = new Set<string>();
      for (const entry of rawWatching) {
        const item = entry as { agentId?: unknown; sessionId?: unknown };
        if (typeof item.agentId !== "string" || item.agentId === "" || typeof item.sessionId !== "string" || item.sessionId === "") {
          const error = problem("invalid_request", "watching 的每一项都需要 agentId 与 sessionId（非空字符串）", 400); return c.json(error.body, error.status);
        }
        const key = `${item.agentId}/${item.sessionId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        watching.push({ agentId: item.agentId, sessionId: item.sessionId });
      }
      if (watching.length > MAX_WATCHING) {
        const error = problem("too_many_watching", `同时查看的会话最多 ${MAX_WATCHING} 条`, 400); return c.json(error.body, error.status);
      }
    }
    /*
     * 归属校验（reviewer M5）：focus / watching 会订阅该会话的**细节事件**（delta/thinking/tool_*），
     * 不校验的话，访客可以把自己订阅到主人的任意会话上。
     *
     * 判据复用 `canSee(session, read)`（唯一入口）：主人放行；访客只看得到自己的会话。
     * 不符 → 403 `forbidden`（不是 404：这里没有"路径不存在"的问题，是"这个会话不归你"）。
     */
    const principal = resolvePrincipal(c);
    const denied = (agentId: string, sessionId: string): boolean => {
      const link = readGuestSessionLink(sessionId);
      const verdict = canSee(principal, "read", {
        type: "session",
        sessionId,
        agentId,
        ...(link?.ownerPrincipal !== undefined ? { ownerPrincipal: link.ownerPrincipal } : {}),
      });
      return !verdict.allowed;
    };
    if (hasTarget && denied(body.agentId as string, body.sessionId as string)) {
      const error = problem("forbidden", "这个会话不归你：不能订阅它的过程事件", 403);
      return c.json(error.body, error.status);
    }
    for (const target of watching) {
      if (denied(target.agentId, target.sessionId)) {
        const error = problem("forbidden", `不能订阅会话 ${target.sessionId} 的过程事件`, 403);
        return c.json(error.body, error.status);
      }
    }
    const focus = hasTarget
      ? {
        agentId: body.agentId as string, sessionId: body.sessionId as string, visible: body.visible,
        ...(watching.length > 0 ? { watching } : {}),
      }
      : undefined;
    if (!setFocusOf(body.connectionId, focus)) {
      const error = problem("connection_not_found", "事件连接不存在（已断开）；请重连后重新上报焦点", 404); return c.json(error.body, error.status);
    }
    // 与回合结束时的已读走**同一个函数**（见 agent-host 的 markSessionViewed 注释）。
    //
    // **必须带上 projectId**（2026-11-05 修）：原来的注释说"缺省不影响前端应用补丁"是错的 ——
    // 前端用补丁里的 projectId 建/改状态槽位，传 undefined 会把这条会话的数字
    // 从"某个项目"挪到"该 Agent 的无项目桶"，项目行上的数字就消失了。
    // 这里多一次 `projectIdOfSession()`（先查内存 pending、再查落盘，命中即返回），
    // 实测 <1ms，且只在用户切会话时发生，不在热路径上。
    // **不看 `visible`**（2026-11-08 用户裁决）：「停在哪个会话」= 看过。
    // 用户切走/切回、标签页可见性，都不改变"我此刻所在的是这个会话"这个事实。
    // 原来要求 visible 为真，于是"回合结束时标签页恰好不可见 → 记未读 → 切走也不清"。
    if (focus !== undefined) {
      const projectId = await projectIdOfSession(focus.agentId, focus.sessionId);
      // 每次焦点上报都记一行（用户切会话时发生，频率=人手速，不刷屏）。
      // 排"为什么切走了绿点还在"时，把这份日志与 `recordCompletion` 的 onSession 对起来看：
      // 没有这条 = 前端根本没上报（切走时 sendFocus 没触发）；
      // 有这条但 sessionId 是旧的 = 上报了但传的还是旧会话。
      void log.info("server", "events/focus", "焦点上报", {
        sessionId: focus.sessionId, agentId: focus.agentId, projectId,
        details: { visible: focus.visible, watching: focus.watching?.length ?? 0 },
      });
      /*
       * 已读写侧收口（R3-P2 · Task 0050，设计 §12.4 / §13.1）：**只有该会话的 owner 才能写**。
       * 房主读别人的私聊 → canSee 通过（owner 快速通道）但 `owner_principal !== 我` ⇒ 什么都不写，
       * 否则 A 的未读会被房主看一次就清掉（A 永远不知道有回复）。
       * 房主会话（`guest_sessions` 无行）维持现状（本机主人/登录主人都是 owner）。
       */
      // 写侧收口在 `markSessionViewed` 内部（唯一实现）：这里只把「谁在看的」传进去。
      markSessionViewed(focus.agentId, focus.sessionId, new Date().toISOString(), projectId, principalLabel(principal));
    }
    return c.json({ ok: true });
  });

  // 运行态（诊断与开发 supervisor 用）：跨 Agent 正在跑的回合。
  //
  // `starting` 是「已受理未开跑」（与 `running` 同形的数组，不另给裸数字——api 2.10 要求说明数的是什么）；
  // `bootId` / `releaseId` 给发布复验用（releaseId 只回显，不参与任何判断）。
  app.get("/api/runtime", (c) => c.json({
    running: globalSnapshot().running,
    starting: startingAll(),
    draining: isDraining(),
    ...(drainingForMs() !== undefined ? { drainingForMs: drainingForMs() } : {}),
    frozen: isFrozen(),
    ...(frozenTtlMs() !== undefined ? { freezeTtlMs: frozenTtlMs() } : {}),
    bootId,
    releaseId: releaseId(),
  }));
  /*
   * 用户界面偏好（主题 / 显示）—— **跨设备、跨入口的事实源**。
   *
   * 2026-11-09 用户："是否用户重启了，这些配置就丢了？" 实测：重启不丢，但换浏览器/换设备/清缓存
   * 全部回默认，且 5173 / 43120 / lifeos.ai4child.asia 是三个 origin 互不相通。
   * 落点选 `~/.lifeos/config/ui.json`：与 profile / file-roots 同一层（一个家目录一份），
   * **不塞 config/settings.json**（那是 Pi 的模型配置）。
   *
   * 浏览器 localStorage 保留为首屏缓存（index.html 的防闪脚本读它，避免等网络往返才上色）。
   */
  app.get("/api/ui-prefs", async (c) => c.json(await readUiPrefs()));

  app.put("/api/ui-prefs", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { theme?: unknown; display?: unknown; badges?: unknown; selection?: unknown } | undefined;
    if (body === undefined) {
      const error = problem("invalid_request", "需要 JSON 请求体（可以只带 theme / display / badges / selection）", 400);
      return c.json(error.body, error.status);
    }
    // 只认这四个键：多余字段忽略（而不是 400）—— 前端将来加字段不应让旧后端拒绝整次保存。
    // badges 是 2026-11-12 修的：它加入时白名单没跟上（persistBadgePrefs 发的 badges 被静默丢弃，
    // 徽标设置在换浏览器/清缓存后丢失）；selection 同日加入。
    const patch: { theme?: unknown; display?: unknown; badges?: unknown; selection?: unknown } = {};
    if (body.theme !== undefined) patch.theme = body.theme;
    if (body.display !== undefined) patch.display = body.display;
    if (body.badges !== undefined) patch.badges = body.badges;
    if (body.selection !== undefined) patch.selection = body.selection;
    if (patch.theme === undefined && patch.display === undefined && patch.badges === undefined && patch.selection === undefined) {
      const error = problem("invalid_request", "请求体里没有可识别的偏好键（theme / display / badges / selection）", 400);
      return c.json(error.body, error.status);
    }
    const saved = await writeUiPrefs(patch);
    return c.json(saved);
  });

  // 排空：拒绝新回合，已在跑的继续跑到结束。supervisor 据 running 计数决定何时重启（进程重启后排空标记自然清除）。
  app.post("/api/runtime/drain", (c) => {
    setDraining(true);
    return c.json({ draining: true, running: globalSnapshot().running.length });
  });

  /*
   * 冻结（f-f3audtcicjkp/0001 · P0 §3.3）：发布窗口里的瞬时闸。
   *
   * 顺序硬：**先同步置位，再读两个数**——响应里的数就是冻结生效之后的数。
   * `starting` 必须算进去（已受理未开跑）：只等在跑数归零会杀掉界面显示「已受理」的那一轮。
   */
  app.post("/api/runtime/freeze", async (c) => {
    // 可选 `{ ttlMs }`（2026-12-18 · Task 0070）：缺省 = 60s（旧语义不变）；`0` = 不自动过期
    // （多端切换要让非活跃端长期冻结）。非法值→ 400，不静默当缺省（backend 2.5）。
    const body = await c.req.json().catch(() => undefined) as { ttlMs?: unknown } | undefined;
    let ttlMs = FREEZE_TTL_MS;
    if (body !== undefined && body.ttlMs !== undefined) {
      if (typeof body.ttlMs !== "number" || !Number.isFinite(body.ttlMs) || body.ttlMs < 0) {
        const error = problem("invalid_request", "ttlMs 需为非负数（毫秒；0 = 不自动过期）", 400);
        return c.json(error.body, error.status);
      }
      ttlMs = Math.floor(body.ttlMs);
    }
    setFrozen(true, ttlMs);
    const running = globalSnapshot().running.length;
    const starting = startingAll().length;
    void log.info("session-runtime", "freeze", "已冻结", { details: { running, starting, ttlMs } });
    return c.json({ frozen: true, running, starting, ttlMs });
  });

  /* 解冻：幂等；日志里带已冻结时长（宿主死在冻结之后时，这是唯一线索）。 */
  app.post("/api/runtime/unfreeze", (c) => {
    const forMs = frozenForMs();
    setFrozen(false);
    void log.info("session-runtime", "unfreeze", "已解冻", { details: { frozenForMs: forMs } });
    return c.json({ frozen: false });
  });

  // —— Agent 配置（2026-10-18 用户需求：基础信息 / 身份 / 头像 / 模型解析 / 个人模型默认落 workspace）——

  // 基础信息：改名/描述（写 agent.json，原子）
  app.put("/api/agents/:id", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { name?: unknown; description?: unknown } | undefined;
    if (body === undefined) { const error = problem("invalid_request", "请求体无效", 400); return c.json(error.body, error.status); }
    const name = normalizeAgentName(body.name, 60); // 0006 · S2：与 profile 侧同一归一化
    if (name === undefined) {
      const error = problem("invalid_name", "name 需为非空字符串", 400); return c.json(error.body, error.status);
    }
    const renamedOld = agent.name !== name ? agent.name : undefined;
    const updated: AgentDefinition = { ...agent, name };
    if (body.description !== undefined) updated.description = String(body.description).slice(0, 300);
    await writeAgent(updated);
    // 0006 · S4：改名广播（rename 才发；绑定/解绑等非改名路径不广播）
    broadcast({ type: "agents_changed" });
    // S4'：owner 改名也记审计（与工具路径同一条；actor 区分执行者）
    if (renamedOld !== undefined) {
      recordAudit({ action: "agent_renamed", actor: "owner", agentId: updated.id, detail: `old=${renamedOld},new=${updated.name}` });
    }
    return c.json(updated);
  });

  // 身份信息 identity.md：读/写
  app.get("/api/agents/:id/identity", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const text = await readFile(identityPath(agent.id), "utf8").catch(() => "");
    return c.json({ text });
  });
  app.put("/api/agents/:id/identity", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { text?: unknown } | undefined;
    if (body === undefined || typeof body.text !== "string" || body.text.length > 64 * 1024) {
      const error = problem("invalid_request", "需要 text 字段（≤64KB）", 400); return c.json(error.body, error.status);
    }
    await writeTextAtomic(identityPath(agent.id), body.text);
    return c.json({ ok: true });
  });

  // 头像：上传（png/jpg/webp，≤2MB，魔数校验）或 reset（回自动头像）
  // 写入错统一下沉到 `src/avatar.ts`（工具 `lifeos_media_avatar_set` 调同一份实现）：
  // 文件 + agent.json + broadcast 三件事只有一处，避免「只改一处漏广播」再次发生。
  app.post("/api/agents/:id/avatar", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { data?: unknown; reset?: unknown } | undefined;
    if (body?.reset === true) {
      const cleared = await clearAgentAvatar(agent.id);
      if (!cleared.ok) { const error = problem(cleared.code, cleared.message, cleared.status); return c.json(error.body, error.status); }
      return c.json({ avatar: null });
    }
    if (body === undefined || typeof body.data !== "string" || body.data.length === 0) {
      const error = problem("invalid_request", "需要 data（base64）或 reset", 400); return c.json(error.body, error.status);
    }
    const written = await setAgentAvatar(agent.id, Buffer.from(body.data, "base64"));
    if (!written.ok) { const error = problem(written.code, written.message, written.status); return c.json(error.body, error.status); }
    return c.json({ avatar: written.avatar });
  });
  // ===== 用户档案：人 = `kind:"human"` 实体（A2 · T3/T4）=====
  // 名字在 `agents/<id>/agent.json.name`；头像在 `agents/<id>/avatar/`（写入唯一实现 `src/avatar.ts`）。
  // 旧的 `users/<id>/user.json` / `avatar-*` 已退场——这里不再读任何第二份载体。
  app.get("/api/profile", async (c) => {
    const entity = await ensureOwnerEntity();
    const record = await readAgent(entity.id);
    return c.json({ id: entity.id, name: record?.name ?? entity.name, avatar: record?.avatar ?? null });
  });

  app.put("/api/profile", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { name?: unknown } | undefined;
    if (body === undefined) {
      const error = problem("invalid_request", "需要 JSON 请求体", 400); return c.json(error.body, error.status);
    }
    const name = normalizeAgentName(body.name, 32); // 0006 · S2：与 agent 侧同一归一化，max 显式给
    if (name === undefined) {
      const error = problem("invalid_request", "名字不能为空", 400); return c.json(error.body, error.status);
    }
    // 显示名的**唯一写入口 = human 实体**（agent.json）。改名不改 id（实体 id = identity id，稳定）。
    const entity = await ensureOwnerEntity();
    const record = await readAgent(entity.id);
    if (record === undefined) {
      const error = problem("entity_missing", "human 实体缺失（ensureOwnerEntity 之后仍不存在）", 503); return c.json(error.body, error.status);
    }
    await writeAgent({ ...record, name });
    // T10：改名必须广播——左栏人行即时变（与两条 AI 改名路径同一事件；writeAgent 本体静默）。
    broadcast({ type: "agents_changed" });
    return c.json({ id: entity.id, name, avatar: record.avatar ?? null });
  });

  app.post("/api/profile/avatar", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { data?: unknown } | undefined;
    if (body === undefined || typeof body.data !== "string" || body.data === "") {
      const error = problem("invalid_request", "需要 { data: <base64> }", 400); return c.json(error.body, error.status);
    }
    // 先在内存里量体积：超过上限不落盘（头像只显示 24–32px，1MB 已很宽）
    const bytes = Buffer.from(body.data, "base64");
    if (bytes.byteLength === 0) {
      const error = problem("invalid_image", "图片数据不是合法 base64", 400); return c.json(error.body, error.status);
    }
    if (bytes.byteLength > MAX_AVATAR_BYTES) {
      const error = problem("avatar_too_large", `头像最大 ${MAX_AVATAR_BYTES / (1024 * 1024)}MB`, 413); return c.json(error.body, error.status);
    }
    // T4（A2）：头像写入走**唯一实现** `src/avatar.ts`（文件 + agent.json + 广播一处）。
    const entity = await ensureOwnerEntity();
    const written = await setAgentAvatar(entity.id, bytes);
    if (!written.ok) {
      const code = written.code === "invalid_image" ? "unsupported_image_type" : written.code;
      const message = written.code === "invalid_image" ? "头像支持 png / jpeg / webp（按文件头判断）" : written.message;
      const error = problem(code, message, written.status); return c.json(error.body, error.status);
    }
    const record = await readAgent(entity.id);
    return c.json({ id: entity.id, name: record?.name ?? entity.name, avatar: written.avatar });
  });

  app.delete("/api/profile/avatar", async (c) => {
    const entity = await ensureOwnerEntity();
    const cleared = await clearAgentAvatar(entity.id);
    if (!cleared.ok) { const error = problem(cleared.code, cleared.message, cleared.status); return c.json(error.body, error.status); }
    const record = await readAgent(entity.id);
    return c.json({ id: entity.id, name: record?.name ?? entity.name, avatar: null });
  });

  app.get("/api/profile/avatar", async (c) => {
    const entity = await ensureOwnerEntity();
    const record = await readAgent(entity.id);
    const avatar = record?.avatar;
    if (avatar === undefined) {
      const error = problem("no_avatar", "未设置图片头像", 404); return c.json(error.body, error.status);
    }
    const buffer = await readFile(join(resolveHome(), "agents", entity.id, "avatar", avatar.file)).catch(() => undefined);
    if (buffer === undefined) {
      const error = problem("no_avatar", "头像文件不存在", 404); return c.json(error.body, error.status);
    }
    const mime = avatar.file.endsWith(".png") ? "image/png" : avatar.file.endsWith(".webp") ? "image/webp" : "image/jpeg";
    // 与 Agent 头像同形：Hono 要 Uint8Array<ArrayBuffer>，Buffer 的 buffer 可能是 SharedArrayBuffer
    return c.body(new Uint8Array(buffer), 200, { "Content-Type": mime, "Cache-Control": "no-store" });
  });

  app.get("/api/agents/:id/avatar", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const avatar = (agent as AgentDefinition & { avatar?: { kind?: string; file?: string } }).avatar;
    if (avatar?.kind !== "image" || typeof avatar.file !== "string") {
      const error = problem("no_avatar", "未设置图片头像", 404); return c.json(error.body, error.status);
    }
    const buffer = await readFile(join(agentsRoot(), agent.id, "avatar", avatar.file)).catch(() => undefined);
    if (buffer === undefined) { const error = problem("no_avatar", "头像文件不存在", 404); return c.json(error.body, error.status); }
    const mime = avatar.file.endsWith(".png") ? "image/png" : avatar.file.endsWith(".webp") ? "image/webp" : "image/jpeg";
    /*
     * 头像可长缓存（Task 0016 · 剩余项 #13）：前端请求的是 `/avatar?v=<revision>`，
     * revision 每次改头像都会变 → 同一个 URL 的字节**永不改变**，可以 immutable。
     * 实测动因：首屏 14 个 Agent 头像各自一次 GET，切回列表还要重复取；
     * 它们与首屏 key path 抢同一条连接。
     *
     * 与 `specs/code/frontend/code.md` 2.17 的分档一致：带内容版本号的静态资源用长缓存，
     * 而**没有**版本号的东西（index.html / sw.js / 缺文件的 404）必须 no-cache。
     */
    return c.body(buffer, 200, {
      "Content-Type": mime,
      "Cache-Control": "public, max-age=31536000, immutable",
    });
  });

  // ===== 媒体库（Task 0016 · P1）：头像与表情素材的唯一来源，模型不接触图片字节 =====
  /** 目录查询：`?kind=avatar|emoji&q=关键词&pack=包名&limit=N` → `{items:[...]}`（api 规范 2.1）。 */
  app.get("/api/media/catalog", async (c) => {
    const kind = c.req.query("kind");
    if (kind !== undefined && kind !== "avatar" && kind !== "emoji") {
      const error = problem("invalid_request", "kind 只能是 avatar 或 emoji", 400); return c.json(error.body, error.status);
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? undefined : Number.parseInt(limitRaw, 10);
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
      const error = problem("invalid_request", "limit 必须是正数", 400); return c.json(error.body, error.status);
    }
    const catalog = await readCatalog(resolveHome());
    const items = searchEntries(catalog, {
      ...(c.req.query("q") !== undefined ? { query: c.req.query("q") } : {}),
      ...(kind !== undefined ? { kind: kind as "avatar" | "emoji" } : {}),
      ...(c.req.query("pack") !== undefined ? { pack: c.req.query("pack") } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return c.json({ items, stats: await mediaStats(resolveHome()) });
  });

  /** 素材字节：`/api/media/<id>`。id 不合法 → 400；没登记或文件丢了 → 404（不猜、不回落）。 */
  app.get("/api/media/:id", async (c) => {
    const id = c.req.param("id");
    if (!isMediaId(id)) { const error = problem("invalid_media_id", "素材 id 不合法", 400); return c.json(error.body, error.status); }
    const catalog = await readCatalog(resolveHome());
    const entry = findEntry(catalog, id);
    if (entry === undefined) { const error = problem("media_not_found", "找不到这件素材", 404); return c.json(error.body, error.status); }
    const buffer = await readMediaBytes(resolveHome(), entry);
    if (buffer === undefined) { const error = problem("media_file_missing", "素材已登记但文件不见了", 404); return c.json(error.body, error.status); }
    // 素材按 id 取、内容不变（同 id 覆盖会换 id 语义之外的文件名）→ 可以长期缓存；用 ETag 兜住覆盖的情况
    return c.body(new Uint8Array(buffer), 200, {
      "Content-Type": entry.mime,
      "Cache-Control": "public, max-age=3600",
      "ETag": `"${entry.bytes}-${entry.addedAt}"`,
    });
  });

  // 模型解析（只读用户 models.json；响应经 stripSecrets，apiKey 永不外带）+ settings 默认
  app.get("/api/models-config", async (c) => {
    const providers = await readModelsConfig();
    const settings = await readFile(join(resolveHome(), "config", "settings.json"), "utf8")
      .then((text) => JSON.parse(text), () => null);
    const items = Object.entries(providers).map(([id, value]) => {
      const provider = (value ?? {}) as { baseUrl?: string; models?: unknown };
      return { id, baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : "", models: Array.isArray(provider.models) ? provider.models : [] };
    });
    return c.json(stripSecrets({ providers: items, settings }));
  });

  // Agent 个人模型默认：保存/加载在自己的 workspace 下（用户 2026-10-18 指定）
  app.get("/api/agents/:id/config", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const config = await readFile(agentConfigPath(agent.id), "utf8")
      .then((text) => JSON.parse(text), () => null);
    // 顶部/创建会话都要看“有效默认”：Agent 配置 → 系统 settings → 模型清单第一项。
    const resolved = await resolveModelChoice(agent.id);
    // thinkingLevel 单独给：模型段显示"有效默认"时，档位也要能显示"下一轮会用哪个"（无会话时）
    const effective = resolved?.choice === undefined ? null : {
      ...resolved.choice,
      thinkingLevel: resolved.choice.defaultThinkingLevel ?? DEFAULT_PI_THINKING_LEVEL,
    };
    return c.json({ config, effective, source: resolved?.source ?? null });
  });
  app.put("/api/agents/:id/config", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const body = await c.req.json().catch(() => undefined) as { defaultProvider?: unknown; defaultModel?: unknown; defaultThinkingLevel?: unknown } | undefined;
    if (body === undefined || typeof body.defaultProvider !== "string" || body.defaultProvider.trim() === "" ||
        typeof body.defaultModel !== "string" || body.defaultModel.trim() === "") {
      const error = problem("invalid_request", "需要 defaultProvider 与 defaultModel（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const providerId = body.defaultProvider.trim();
    const modelId = body.defaultModel.trim();
    // 默认模型必须来自清单：不校验的话，清单里没有的 id 会在这里被写进配置，之后新建会话静默回落
    const providers = await readModelsProviders();
    if (providers[providerId] === undefined || !providers[providerId].includes(modelId)) {
      const error = problem("model_not_found", `models.json 里没有 ${providerId}/${modelId}`, 400); return c.json(error.body, error.status);
    }
    const config = {
      schemaVersion: 1,
      defaultProvider: providerId,
      defaultModel: modelId,
      ...(typeof body.defaultThinkingLevel === "string" && body.defaultThinkingLevel !== "" ? { defaultThinkingLevel: body.defaultThinkingLevel } : {}),
    };
    await mkdir(join(agentsRoot(), agent.id, "projects", "workspace"), { recursive: true });
    await writeTextAtomic(agentConfigPath(agent.id), JSON.stringify(config, null, 2) + "\n");
    // 未用 `/model` 覆盖过的会话跟随新默认（用户 2026-10-20：默认变了，顶部/实际模型都要跟着变）
    const applied = await applyAgentDefaultModel(agent.id, config.defaultProvider, config.defaultModel);
    const appliedThinking = config.defaultThinkingLevel === undefined ? 0 : applyAgentDefaultThinking(agent.id, config.defaultThinkingLevel);
    // 头部模型/思考级别可能因此变化（未覆盖的会话跟随默认）→ 广播让前端刷新 meta（写操作必须闭环到界面）
    broadcast({ type: "agents_changed" });
    return c.json({ config, applied, appliedThinking });
  });

  // —— 文件浏览器（.lifeos/projects/lifeos/knowledge/design/file-browser.md P1）：根白名单；browse 仅选择器专用（只列目录）。 ——
  const fsError = (c: Context, error: { code: string; message: string; status: number }) =>
    c.json({ error: { code: error.code, message: error.message } }, error.status as 400);

  // ── 检视模式（Task 0010 · P1）：只读，零 git 写操作（D6）─────────────────

  /**
   * 检视的两个源。失败形状与 `/tasks` 端点一致。
   *
   * ## 为什么收 `?featureId=`（Task 0001 · 定时任务，2026-12-09 实测）
   *
   * Task 编号**只在 feature 内唯一**（协议 §3.7），而前端手点「检视当前 Task 的改动」发的是
   * `meta.activeTaskId`——一个四位编号。改前这里只调 `resolveTaskDir`（同号 → undefined），
   * 于是 **architect 的 5 个 `0001`、coder 的 14 组同号全部 404**：
   * `curl …/tasks/0001/review-sources → task_not_found`，而同一个 Task 用完整目录名是 200。
   *
   * 三条规则与工具侧（`lifeos_task_enter` / `lifeos_review_state`）逐字同源：
   * - 给了 featureId 就只在该 feature 里找；
   * - 没给且命中多条 → **409 `task_ambiguous` + 候选列表**，不猜（猜中 "另一条 0001" 比报错更糟）；
   * - 唯一命中照旧 200（老调用不带 featureId 不许改变行为）。
   */
  app.get("/api/agents/:id/projects/:pid/tasks/:taskId/review-sources", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const pid = c.req.param("pid");
    const taskId = c.req.param("taskId");
    if (pid === undefined || pid === "" || taskId === undefined || taskId === "") {
      const error = problem("invalid_request", "需要 pid 与 taskId", 400); return c.json(error.body, error.status);
    }
    const project = await resolveProject(agent, pid);
    if (project === undefined) { const error = problem("project_not_found", "找不到这个 project", 404); return c.json(error.body, error.status); }
    const wantedFeature = c.req.query("featureId")?.trim();
    const located = await locateTaskDir(
      { agentId: agent.id, projectId: project.id },
      taskId,
      wantedFeature === undefined || wantedFeature === "" ? undefined : wantedFeature,
    );
    if (located.kind === "none") { const error = problem("task_not_found", "找不到这个 task", 404); return c.json(error.body, error.status); }
    if (located.kind === "ambiguous") {
      /* 先说清
       * "有几个"、"分别是哪几个"、"下一步怎么做"——`review.md` §4 交互交付四问（失败要可行动）。 */
      const candidates = located.candidates.map((entry) => ({ featureId: entry.featureId, dirName: entry.dirName }));
      return c.json({
        error: {
          code: "task_ambiguous",
          message: `Task ${taskId} 在 ${candidates.length} 个 feature 下都存在：`
            + `${candidates.map((entry) => `${entry.featureId} · ${entry.dirName}`).join(" / ")}。`
            + `带 featureId 再请求（?featureId=…）。`,
        },
        candidates,
      }, 409);
    }
    const taskDir = located.entry.dir;
    const items = await locateSources(taskDir);
    // taskDir 显式回给前端：手点"检视当前 Task 的改动"要用它开面板。items[].path 是**源目录**
    // （lifeos 源 = <taskDir>/home），拿它当 taskDir 会让面板对着 worktree 根算 diff
    //（0 文件 / "不是 git 仓库"，2026-11-12 用户实测）。
    return c.json({ taskDir, items });
  });

  /**
   * 合并一个 Task 的所有工作区（协议 §3.7：**合并只由用户触发**）。
   *
   * 按 `taskDir` 受贿（与 `/api/review/diff` 同口径）：面板只认 taskDir，不知道 agentId/projectId。
   * 两个工作区属于两个仓，各合各的；一个失败不影响另一个（结果里逐源列出）。
   * 冲突会回滚并列出冲突文件——不替用户解，也不留一个冲突中的仓。
   */
  app.post("/api/tasks/merge", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { taskDir?: unknown } | undefined;
    if (body === undefined || typeof body.taskDir !== "string" || body.taskDir.trim() === "") {
      const error = problem("invalid_request", "需要 taskDir 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const taskDir = body.taskDir.trim();
    if (!(await stat(taskDir).catch(() => undefined))?.isDirectory()) {
      const error = problem("task_dir_not_found", `Task 目录不存在：${basename(taskDir)}`, 404); return c.json(error.body, error.status);
    }
    const result = await mergeTask(taskDir);
    // 日志只改这一行：把两态与脏文件**数量**记下来（清单在 `MergeStep.dirtyFiles` 里，不进日志）；
    // 下一行的 `c.json(result)` 是 HTTP 响应，原样透传（改它就是改契约）。
    log.info("tasks", "merge", "合并 Task 工作区", {
      details: { taskDir, ok: result.ok, steps: result.steps.map((step) => ({ kind: step.kind, status: step.status, dirty: step.dirtyFiles?.length ?? 0 })) },
    });
    // 失败也是 200：这是"操作跑了，结果在这里"，不是请求错误（错误形状留给 404/400）。
    return c.json(result);
  });

  /**
   * 检视候选（D31）：列某个 agent × project 下**哪些 Task 有东西可检视**。
   *
   * 为什么按 agent×project 而不是一次列全库：Task 本就是 per agent×project 的（协议 §3.7），
   * 且实测 15 个 Task 约 0.93s / 83 个 1.24s——按层列，单次都在 1s 内。
   *
   * 三个字段体现 C2 分层：`worktreeChanged` / `docChangedFiles` / `docOnlyDaily`；
   * `substantive` 是汇总（worktree 变了 或 文档有非 daily 改动）。
   */
  app.get("/api/agents/:id/projects/:pid/review-candidates", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) { const error = problem("agent_not_found", "找不到这个 Agent", 404); return c.json(error.body, error.status); }
    const pid = c.req.param("pid");
    const project = await resolveProject(agent, pid);
    if (project === undefined) { const error = problem("project_not_found", "找不到这个 project", 404); return c.json(error.body, error.status); }
    const result = await listCandidates(agent.id, project.id);
    log.info("review-candidates", "list", "列检视候选", {
      details: {
        agentId: agent.id, projectId: project.id, total: result.items.length,
        substantive: result.items.filter((item) => item.substantive).length,
        pendingForUser: result.items.reduce((sum, item) => sum + item.pendingForUser, 0),
        elapsedMs: result.elapsedMs,
      },
    });
    return c.json({
      items: result.items.map((item) => ({
        taskId: item.taskId, title: item.title, type: item.type, status: item.status,
        taskDir: item.taskDir, hasWorktree: item.hasWorktree, worktreeChanged: item.worktreeChanged,
        docChangedFiles: item.docChangedFiles, docOnlyDaily: item.docOnlyDaily, substantive: item.substantive,
        commentsTotal: item.commentsTotal, openComments: item.openComments, pendingForUser: item.pendingForUser,
      })),
      elapsedMs: result.elapsedMs,
    });
  });

  /**
   * 检视 diff：body { taskDir }（由 sources 端点给出的路径——不接受任意目录，防越权）。
   * 单源失败不拖垮整体（degraded）；错误可见（console.error + 响应里带 degraded）。
   */
  app.post("/api/review/diff", async (c) => {
    const body = await c.req.json().catch(() => undefined) as { taskDir?: unknown } | undefined;
    if (body === undefined || typeof body.taskDir !== "string" || body.taskDir.trim() === "") {
      const error = problem("invalid_request", "需要 taskDir 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const result = await computeReviewDiff(body.taskDir);
    if ("error" in result && result.error !== undefined) {
      const e = result.error as ReviewError;
      return c.json({ error: { code: e.code, message: e.message } }, e.status);
    }
    return c.json({ items: result.items });
  });

  /**
   * 取某个文件在某一侧的全文（S1·G1a）：折叠未改行「展开更多」时调用。
   * 查询：taskDir / source(worktree|lifeos) / path / side(old|new)。失败形状同 /api/review/diff。
   */
  app.get("/api/review/blob", async (c) => {
    const taskDir = c.req.query("taskDir");
    const source = c.req.query("source");
    const path = c.req.query("path");
    const side = c.req.query("side");
    if (taskDir === undefined || taskDir.trim() === "" || source === undefined || path === undefined || side === undefined) {
      const error = problem("invalid_request", "需要 taskDir、source、path、side 四个参数", 400); return c.json(error.body, error.status);
    }
    const result = await readReviewBlob({ taskDir, source, path, side });
    if ("error" in result) {
      const e = result.error as ReviewError;
      return c.json({ error: { code: e.code, message: e.message } }, e.status);
    }
    return c.json(result);
  });

  /**
   * 取某个文件在某一侧的**原始字节**（图片/视频/PDF，供检视面板内联展示）。
   *
   * 为什么要有这条：`/api/review/blob` 对二进制返回 400，于是 markdown 预览里的
   * `![](docs/images/x.gif)` 一律破图——README 改版的核心交付物就是图（2026-11-16 用户实测）。
   *
   * 查询参数与 blob 一致（taskDir / source / path / side）；安全口径复用 `safeRelativePath`：
   * 绝对路径与 `..` 一律 400，不在已注册源内的路径拿不到内容。
   */
  app.get("/api/review/raw", async (c) => {
    const taskDir = c.req.query("taskDir");
    const source = c.req.query("source");
    const path = c.req.query("path");
    const side = c.req.query("side") ?? "new";
    if (taskDir === undefined || taskDir.trim() === "" || source === undefined || path === undefined) {
      const error = problem("invalid_request", "需要 taskDir、source、path 三个参数（side 默认 new）", 400); return c.json(error.body, error.status);
    }
    const result = await readReviewRaw({ taskDir, source, path, side });
    if ("error" in result) {
      const e = result.error as ReviewError;
      return c.json({ error: { code: e.code, message: e.message } }, e.status);
    }
    return c.body(new Uint8Array(result.bytes), 200, {
      "content-type": result.contentType,
      // 私有缓存：同一 URL 在面板里会反复出现（同一文件多处引用）。
      // 但**不能长缓存**——文件内容会随编辑变化，路径不变，长缓存会显示旧图。
      "cache-control": "private, max-age=0, must-revalidate",
      "x-content-type-options": "nosniff",
    });
  });

  /**
   * 检视评论（S4-b）：**独立于对话**——只要给 taskDir 就能读写，不带 sessionId/agentId。
   *
   * 为什么按 taskDir 而不是会话：评论绑"检视对象（taskId）"，见 `src/review-comments.ts` 头注
   * （Gerrit 的 Change-Id 范式：代码重写/变基后评论不丢）。
   *
   * 列表统一包 `{ items }`（api 规范 2.1）；错误统一 `{ error: { code, message } }`。
   */
  app.get("/api/review/comments", async (c) => {
    const taskDir = c.req.query("taskDir");
    if (taskDir === undefined || taskDir.trim() === "") {
      const error = problem("invalid_request", "需要 taskDir 查询参数（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const items = await readComments(taskDir);
    log.info("review-comments", "list", "读取评论", { details: { taskDir: basename(taskDir), count: items.length } });
    return c.json({ items });
  });

  /**
   * 写评论：`{ taskDir, op: "add"|"update"|"remove", comment?, id? }`。
   *
   * - `add` / `update` 语义相同（同键覆盖 = 编辑），返回 201 + 落盘后的记录；
   * - `remove` 只需 `id`，幂等（第二次 `removed: false`）；
   * - 字段不合法 → 400（不落盘，避免脏数据进 state 文件）。
   */
  app.post("/api/review/comments", async (c) => {
    const body = await c.req.json().catch(() => undefined) as {
      taskDir?: unknown; op?: unknown; comment?: unknown; id?: unknown;
    } | undefined;
    const taskDir = typeof body?.taskDir === "string" ? body.taskDir.trim() : "";
    if (taskDir === "") {
      const error = problem("invalid_request", "需要 taskDir 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const op = body?.op;
    if (op !== "add" && op !== "update" && op !== "remove" && op !== "clear" && op !== "state"
      && op !== "reply" && op !== "reply-update" && op !== "reply-remove" && op !== "awaiting") {
      const error = problem("invalid_request", "op 必须是 add / update / remove / clear / state / reply / reply-update / reply-remove / awaiting", 400); return c.json(error.body, error.status);
    }

    /**
     * reply / reply-update / reply-remove（S4-h）：线程里的回复。
     * body：`{ taskDir, op:"reply", id, reply:{ author, body } }`
     *       `{ taskDir, op:"reply-update", id, reply:{ id, author, body } }`
     *       `{ taskDir, op:"reply-remove", id, replyId, by }`
     * 权限：回复的**作者本人或用户**能改/删；已关闭的线程不能新增回复（要回复先重开）。
     */
    if (op === "reply" || op === "reply-update" || op === "reply-remove") {
      const id = typeof body?.id === "string" ? body.id : "";
      if (id === "") {
        const error = problem("invalid_request", `${op} 需要 id（评论 id）`, 400); return c.json(error.body, error.status);
      }
      const asActor = (raw: unknown): { kind: "user" | "agent"; id: string } | undefined => {
        if (typeof raw !== "object" || raw === null) return undefined;
        const r = raw as { kind?: unknown; id?: unknown };
        if ((r.kind !== "user" && r.kind !== "agent") || typeof r.id !== "string" || r.id === "") return undefined;
        return { kind: r.kind, id: r.id };
      };
      try {
        if (op === "reply-remove") {
          const replyId = typeof (body as { replyId?: unknown }).replyId === "string" ? String((body as { replyId?: unknown }).replyId) : "";
          if (replyId === "") {
            const error = problem("invalid_request", "reply-remove 需要 replyId", 400); return c.json(error.body, error.status);
          }
          const by = asActor((body as { by?: unknown }).by);
          if (by === undefined) {
            const error = problem("invalid_request", "reply-remove 需要 by { kind, id }", 400); return c.json(error.body, error.status);
          }
          const updated = await removeReply(taskDir, id, replyId, by);
          log.info("review-comments", "reply-remove", "删除回复", { details: { taskDir: basename(taskDir), id, replyId, by: `${by.kind}:${by.id}` } });
          return c.json({ comment: updated });
        }
        const replyRaw = (body as { reply?: unknown }).reply;
        const replyObj = typeof replyRaw === "object" && replyRaw !== null ? replyRaw as { id?: unknown; author?: unknown; body?: unknown } : undefined;
        if (replyObj === undefined || typeof replyObj.body !== "string") {
          const error = problem("invalid_request", `${op} 需要 reply:{ author, body }`, 400); return c.json(error.body, error.status);
        }
        const author = asActor(replyObj.author);
        if (author === undefined) {
          const error = problem("invalid_request", "reply.author 需要 kind=user|agent 与非空 id", 400); return c.json(error.body, error.status);
        }
        if (op === "reply") {
          const updated = await addReply(taskDir, id, { author, body: replyObj.body });
          log.info("review-comments", "reply", "追加回复", { details: { taskDir: basename(taskDir), id, author: `${author.kind}:${author.id}`, replies: updated.replies.length, awaiting: updated.awaiting } });
          return c.json({ comment: updated }, 201);
        }
        const replyId = typeof replyObj.id === "string" ? replyObj.id : "";
        if (replyId === "") {
          const error = problem("invalid_request", "reply-update 需要 reply.id", 400); return c.json(error.body, error.status);
        }
        const updated = await upsertReply(taskDir, id, { id: replyId, author, body: replyObj.body });
        log.info("review-comments", "reply-update", "编辑回复", { details: { taskDir: basename(taskDir), id, replyId } });
        return c.json({ comment: updated });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // “找不到”与“没权限”要分开：404 与 403 语义不同（api 规范 2.3）
        const notFound = problem("comment_not_found", message, 404);
        return /找不到/.test(message) ? c.json(notFound.body, notFound.status) : c.json(problem("forbidden", message, 403).body, 403);
      }
    }

    /**
     * awaiting（S4-h · G1）：“这条现在等谁”的手动设置（交棒）。
     * body：`{ taskDir, id, awaiting: "user"|"agent"|null, by:{kind,id} }`
     */
    if (op === "awaiting") {
      const id = typeof body?.id === "string" ? body.id : "";
      if (id === "") {
        const error = problem("invalid_request", "awaiting 需要 id", 400); return c.json(error.body, error.status);
      }
      const raw = (body as { awaiting?: unknown }).awaiting;
      if (raw !== "user" && raw !== "agent" && raw !== null) {
        const error = problem("invalid_request", "awaiting 必须是 user / agent / null", 400); return c.json(error.body, error.status);
      }
      const byRaw = (body as { by?: unknown }).by;
      const by = typeof byRaw === "object" && byRaw !== null ? byRaw as { kind?: unknown; id?: unknown } : undefined;
      const actor: { kind: "user" | "agent"; id: string } | undefined = by !== undefined && (by.kind === "user" || by.kind === "agent") && typeof by.id === "string" && by.id !== ""
        ? { kind: by.kind, id: by.id }
        : undefined;
      if (actor === undefined) {
        const error = problem("invalid_request", "awaiting 需要 by { kind, id }", 400); return c.json(error.body, error.status);
      }
      const updated = await setCommentAwaiting(taskDir, id, raw, actor);
      if (updated === undefined) {
        const error = problem("comment_not_found", "找不到这条评论", 404); return c.json(error.body, error.status);
      }
      log.info("review-comments", "awaiting", "改等待方", { details: { taskDir: basename(taskDir), id, awaiting: raw, by: `${actor.kind}:${actor.id}` } });
      return c.json({ comment: updated });
    }

    /**
     * state：改评论状态（S4-e · A18/A19）。body 需要 `id`、`state`、`by { kind, id }`。
     * 权限在 `setCommentState` 里校验（只有提出者或用户本人能关闭）——
     * 403 而不是 400：这是"没权限"，不是"参数错"（api 规范 2.3）。
     */
    if (op === "state") {
      const id = typeof body?.id === "string" ? body.id : "";
      const state = (body as { state?: unknown } | undefined)?.state;
      const by = (body as { by?: unknown } | undefined)?.by;
      if (id === "") {
        const error = problem("invalid_request", "state 需要 id（非空字符串）", 400); return c.json(error.body, error.status);
      }
      if (state !== "draft" && state !== "open" && state !== "resolved") {
        const error = problem("invalid_request", "state 必须是 draft / open / resolved", 400); return c.json(error.body, error.status);
      }
      if (typeof by !== "object" || by === null) {
        const error = problem("invalid_request", "state 需要 by { kind, id }（谁在改）", 400); return c.json(error.body, error.status);
      }
      const actor = by as { kind?: unknown; id?: unknown };
      if ((actor.kind !== "user" && actor.kind !== "agent") || typeof actor.id !== "string" || actor.id === "") {
        const error = problem("invalid_request", "by 需要 kind=user|agent 与非空 id", 400); return c.json(error.body, error.status);
      }
      try {
        const updated = await setCommentState(taskDir, id, state, { kind: actor.kind, id: actor.id });
        if (updated === undefined) {
          const error = problem("comment_not_found", "找不到这条评论", 404); return c.json(error.body, error.status);
        }
        log.info("review-comments", "state", "改评论状态", { details: { taskDir: basename(taskDir), id, state, by: `${actor.kind}:${actor.id}` } });
        return c.json({ comment: updated });
      } catch (error) {
        // 权限不足：403 + 原因（不掩盖成 400）
        const message = error instanceof Error ? error.message : String(error);
        const denied = problem("forbidden", message, 403);
        return c.json(denied.body, denied.status);
      }
    }

    // clear：清空该 Task 的全部评论（用户"清空这个 Task 的检视意见"，也是测试隔离需要）
    if (op === "clear") {
      await clearComments(taskDir);
      log.info("review-comments", "clear", "清空评论", { details: { taskDir: basename(taskDir) } });
      return c.json({ cleared: true });
    }

    if (op === "remove") {
      const id = body?.id;
      if (typeof id !== "string" || id === "") {
        const error = problem("invalid_request", "remove 需要 id（非空字符串）", 400); return c.json(error.body, error.status);
      }
      const removed = await removeComment(taskDir, id);
      log.info("review-comments", "remove", "删除评论", { details: { taskDir: basename(taskDir), id, removed } });
      return c.json({ removed });
    }

    // taskId：请求里给了就用（Agent/脚本可能显式指定），否则从 taskDir 目录名推断（`0010-标题` → `0010`）
    const declaredTaskId = typeof (body?.comment as Record<string, unknown> | undefined)?.taskId === "string"
      ? String((body!.comment as Record<string, unknown>).taskId)
      : /^(\d{4})/.exec(basename(taskDir))?.[1] ?? basename(taskDir);
    const input = toCommentInput(body?.comment, declaredTaskId);
    if (input === undefined) {
      const error = problem("invalid_request", "comment 字段不合法（需要 author/anchor{source,path,side,start,end}/body）", 400);
      return c.json(error.body, error.status);
    }
    const saved = await upsertComment(taskDir, input);
    log.info("review-comments", "upsert", "写入评论", {
      details: {
        taskDir: basename(taskDir), id: saved.id, author: `${saved.author.kind}:${saved.author.id}`,
        path: saved.anchor.path, range: `${saved.anchor.start}-${saved.anchor.end}`, state: saved.state,
      },
    });
    return c.json({ comment: saved }, 201);
  });

  /**
   * 检视「已看」进度（G10）：`GET ?taskDir=` → `{ items }`；`POST` → 见下。
   *
   * 为什么存服务端而不是 localStorage（difit 的做法）：换设备/换浏览器仍保留，且 Agent 可读
   * （"哪些文件用户已经看过"是检视状态的合法一部分，与评论同一取舍）。记录带 diff 内容哈希，
   * 文件改了之后前端会显示"变了，需要重看"——不会骗人。
   *
   * POST body：
   *  - `{ taskDir, op:"set", paths:[{ path, hash }], viewed:boolean }` —— 批量标记/取消（勾选目录用它）
   *  - `{ taskDir, op:"clear" }` —— 清空该 Task 的进度
   */
  app.get("/api/review/viewed", async (c) => {
    const taskDir = c.req.query("taskDir");
    if (taskDir === undefined || taskDir.trim() === "") {
      const error = problem("invalid_request", "需要 taskDir 查询参数（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const items = await readViewed(taskDir);
    log.info("review-viewed", "list", "读取已看进度", { details: { taskDir: basename(taskDir), count: items.length } });
    return c.json({ items });
  });

  app.post("/api/review/viewed", async (c) => {
    const body = await c.req.json().catch(() => undefined) as {
      taskDir?: unknown; op?: unknown; paths?: unknown; viewed?: unknown;
    } | undefined;
    const taskDir = typeof body?.taskDir === "string" ? body.taskDir.trim() : "";
    if (taskDir === "") {
      const error = problem("invalid_request", "需要 taskDir 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const taskId = /^(\d{4})/.exec(basename(taskDir))?.[1] ?? basename(taskDir);

    if (body?.op === "clear") {
      await clearViewed(taskDir);
      log.info("review-viewed", "clear", "清空已看进度", { details: { taskDir: basename(taskDir) } });
      return c.json({ cleared: true });
    }
    if (body?.op !== "set") {
      const error = problem("invalid_request", "op 必须是 set / clear", 400); return c.json(error.body, error.status);
    }
    if (!Array.isArray(body.paths) || body.paths.length === 0) {
      const error = problem("invalid_request", "set 需要非空的 paths 数组（每项 { path, hash }）", 400); return c.json(error.body, error.status);
    }
    const entries: Array<{ path: string; hash: string }> = [];
    for (const raw of body.paths) {
      if (typeof raw !== "object" || raw === null) continue;
      const item = raw as { path?: unknown; hash?: unknown };
      if (typeof item.path !== "string" || item.path === "") continue;
      if (typeof item.hash !== "string" || item.hash === "") continue;
      entries.push({ path: item.path, hash: item.hash });
    }
    if (entries.length === 0) {
      const error = problem("invalid_request", "paths 里没有任何合法项（需要 path 与非空 hash）", 400); return c.json(error.body, error.status);
    }
    const viewed = body.viewed !== false;
    const items = entries.length === 1
      ? await setFileViewed(taskDir, taskId, entries[0]!.path, entries[0]!.hash, viewed)
      : await setFilesViewed(taskDir, taskId, entries, viewed);
    log.info("review-viewed", "set", "标记已看", {
      details: { taskDir: basename(taskDir), count: entries.length, viewed, total: items.length },
    });
    return c.json({ items });
  });

  /*
   * 会话图片的只读取回（Task 0016 · P3-S1）。
   *
   * 为什么有它：`GET /sessions/:sid` 之前把每张图 base64 内联（最大会话 33.58 MB 图片），
   * 实测上行 5.26 MB/s → 一次打开光上传就 4.1 s。现在响应里只有 URL，图片按需取。
   *
   * 边界：只读；只允许图片扩展名；路径必须落在已注册的根内（与文件浏览器同一套 `readRoots`）；
   * 大小上限与工具图一致。四条失败路径都有断言（`test/attachment-serve.test.mjs`）。
   *
   * 缓存（Task 0001）：
   *   · 条件 GET：`If-None-Match` 命中 → **304 无 body**（实测以前重复看一张 986,396B 的图 = 重复下载）；
   *   · 两级 Cache-Control：内容寻址附件 `immutable`，其余 `must-revalidate`（可 304）；
   *   · `?w=160|320|640`：内容寻址的 png/jpg 返回 sips 缩略图（磁盘缓存 + 单飞），其余回原图并带 `X-Thumb`。
   */
  app.get("/api/attachment", async (c) => {
    const raw = c.req.query("path");
    /*
     * 访客的附件鉴权（r2-M6）：**不能凭路径任意取** —— 只放行"他自己的会话里引用过的图"。
     *
     * 判据：该 principal 拥有的会话（`guest_sessions.owner_principal`）的会话文件里出现过的绝对路径集合。
     * 没有拥有的会话 / 图不在集合里 → 403 forbidden（不泄露"这张图存在不存在"）。
     * 主人走原来的根白名单 + 全库引用集（行为不变）。
     */
    const attachmentPrincipal = resolvePrincipal(c);
    if (!isOwnerPrincipal(attachmentPrincipal)) {
      /*
       * 非主人的附件判据（r3-M1 / r3-Minor-2），**三条同时满足**才放行：
       * ① `ownedRefs`：这张图出现在**自己拥有的会话**里（不是"随便写一行就算"）；
       * ② `withinRoots`：它落在 `fsScopeFor(principal)` 的根内 —— 与文件树同一套 scope 求交。
       *    没有这一条，访客在对话里打一行 `screenshot /Users/…/x.png` 就是**自选白名单**
       *    （`parseImageRefs` 不校验扩展名与根）；
       * ③ 先 `realpath` 再判：符号链接不能把路径指向根外（今天不可利用，给了写工具之后就是逃逸口）。
       * 任何一步失败都回 403（不泄露"这张图存在不存在"）。
       */
      const wanted = raw === undefined ? undefined : resolve(raw);
      const realWanted = wanted === undefined ? undefined : await realpath(wanted).catch(() => undefined);
      const ownedRefs = realWanted === undefined ? new Set<string>() : await ownedAttachmentRefs(attachmentPrincipal);
      const scope = await fsScopeFor(attachmentPrincipal);
      // 根也要 realpath：macOS 上 `/var/...` 是 `/private/var/...` 的软链，只 realpath 一侧会永远判"不在根内"。
      const realRoots = await Promise.all(scope.roots.map(async (root) => (await realpath(root).catch(() => root))));
      const inRoots = realWanted !== undefined && withinRoots(realWanted, realRoots);
      const referenced = wanted !== undefined && (ownedRefs.has(wanted) || (realWanted !== undefined && ownedRefs.has(realWanted)));
      if (!referenced || !inRoots) {
        const error = problem("forbidden", "这张图不在你能看的会话里", 403);
        return c.json(error.body, error.status);
      }
    }
    /*
     * 放行判据 = "在已注册根内" **或** "被某个会话的引用行提到过"（P3 修正）。
     *
     * 只按根判会误杀工具 `read` 读过的图（实测：73 张里 0 张在根内 → 全 403 → 界面碎图）。
     * 被引用过的路径本来就属于用户自己的会话数据。
     *
     * **只在真需要时才算那份集合**（Task 0054）：集合只用于**越界路径**的放行，
     * 而家目录是默认根 —— `~/.lifeos/**` 的图（用户附件、任务证据）自足。
     * 旧实现在这里无条件 `await referencedImagePaths(...)`，让每张图付 2.98 s 全库扫描，
     * 6 张并发 21 s，把浏览器同源 6 条连接占满 → 会话/列表 15 s「加载超时」。
     */
    const roots = await readRoots();
    const referenced = needsReferencedSet(raw, roots) ? await referencedImagePaths(resolveHome()) : undefined;
    const result = await loadAttachmentForServe(raw, referenced, roots);
    if ("code" in result) {
      log.warn("http", "attachment", "图片取回被拒", { details: { code: result.code } });
      const error = problem(result.code, result.message, result.status);
      return c.json(error.body, error.status);
    }

    const home = resolveHome();
    const rawWidth = c.req.query("w");
    const thumb = rawWidth === undefined
      ? undefined
      : await thumbnailForRequest({
        home, path: result.path, mimeType: result.mimeType,
        size: result.bytes.length, mtimeMs: result.mtimeMs, rawWidth,
      });
    if (thumb?.kind === "failed") {
      log.warn("http", "attachment", "缩略图生成失败，回原图", { details: { width: rawWidth } });
    }

    const bytes = thumb?.kind === "served" ? thumb.bytes : result.bytes;
    const mimeType = thumb?.kind === "served" ? thumb.mimeType : result.mimeType;
    const mtimeMs = thumb?.kind === "served" ? thumb.mtimeMs : result.mtimeMs;
    const etag = `"${bytes.length}-${Math.round(mtimeMs)}"`;
    const headers: Record<string, string> = {
      "Cache-Control": cacheControlForAttachmentPath(result.path, home),
      "ETag": etag,
    };
    // 回原图的三种原因要可见（前端与真机排查都靠它），不回原图时不出这个头
    if (thumb !== undefined && thumb.kind !== "served") headers["X-Thumb"] = thumb.kind;

    // 304 必须带同一 ETag 与 Cache-Control（RFC 9111），且无 body
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return c.body(new Uint8Array(bytes), 200, { ...headers, "Content-Type": mimeType });
  });

  /*
   * 文件浏览的授权（D2 后的安全洞，2026-12-10 修）：
   * 五条路由全部走**同一个** `fsScopeOf(principal)` —— 主人拿全部根，其他人只拿 grants 覆盖的项目目录。
   * 硬拒绝在 `src/fs.ts` 的 `guardPath()`：非主人碰 LIFEOS_HOME（config/state/agents/sessions）一律 403，
   * 不因为"它在某个根里面"就放行。
   */
  /** 非主人能看的附件：他自己会话文件里引用过的图片（绝对路径）。 */
  async function ownedAttachmentRefs(principal: ReturnType<typeof resolvePrincipal>): Promise<ReadonlySet<string>> {
    if (principal.kind !== "guest" && principal.kind !== "user") return new Set();
    const owner = `user:${principal.userId}`;
    const files: string[] = [];
    for (const link of listGuestSessionLinks()) {
      if ((link.ownerPrincipal ?? `user:${link.userId}`) !== owner) continue;
      const found = await findSessionFile(link.agentId, link.sessionId);
      if (found !== undefined) files.push(found.path);
    }
    return files.length === 0 ? new Set() : referencedImagePathsOfFiles(files);
  }

  const fsScope = async (c: Context) => {
    const principal = resolvePrincipal(c);
    const scope = await fsScopeFor(principal);
    return scope.owner ? { ...scope, owner: true, roots: await readRoots() } : scope;
  };

  app.get("/api/fs/roots", async (c) => c.json({ roots: (await fsScope(c)).roots }));

  app.post("/api/fs/roots", async (c) => {
    const principal = resolvePrincipal(c);
    if (!isOwnerPrincipal(principal)) {
      const error = problem("forbidden", "只有主人可以添加文件根", 403); return c.json(error.body, error.status);
    }
    const body = await c.req.json().catch(() => undefined) as { path?: unknown } | undefined;
    if (body === undefined || typeof body.path !== "string" || body.path.trim() === "") {
      const error = problem("invalid_request", "需要 path 字段（非空字符串）", 400); return c.json(error.body, error.status);
    }
    const result = await registerRoot(body.path);
    if ("code" in result) return fsError(c, result);
    return c.json({ roots: result.roots }, 201);
  });

  app.get("/api/fs/browse", async (c) => {
    const result = await browse(c.req.query("path"), await fsScope(c));
    if ("code" in result) return fsError(c, result);
    return c.json(result);
  });

  app.get("/api/fs/tree", async (c) => {
    const path = c.req.query("path");
    if (path === undefined || path === "") {
      const error = problem("invalid_request", "需要 path 查询参数", 400); return c.json(error.body, error.status);
    }
    const result = await listTree(path, await fsScope(c));
    if ("code" in result) return fsError(c, result);
    return c.json(result);
  });

  app.get("/api/fs/content", async (c) => {
    const path = c.req.query("path");
    if (path === undefined || path === "") {
      const error = problem("invalid_request", "需要 path 查询参数", 400); return c.json(error.body, error.status);
    }
    const result = await readContent(path, await fsScope(c));
    if ("code" in result) return fsError(c, result);
    return c.json(result);
  });

  // 访客域（场景一 M1）：`/api/guest/*` 与 `PUT /api/agents/:id/external`。
  // 一整段在 `src/guest/routes.ts`，这里只有这一行接入（路由段归口，不把访客逻辑摊进 server.ts）。
  registerGuestRoutes(app);

  // 外部接入说明（0058）：`GET /help`，公开纯文本、正文唯一来源 `src/help.md`（`{{BASE}}` 填请求 origin）。
  // 必须在下方静态产物与 SPA 回退之前注册，否则 `/help` 会被回退成 index.html。
  registerHelpRoute(app);

  // 房间（R1 · B1）：`/api/rooms*` 六条，业务在 `src/rooms/`，这里只有一行接入。
  // 全部 owner-only（不进 routes.ts 的放行清单，默认拒绝自动生效）。
  registerRoomRoutes(app);
  // 房间触发与事件（R1 · B2）：B1 单槽监听器的唯一注入点 ——
  // 先广播 room_message，再 scheduleRoomTurns（被 @ 才跑）；用户/投影两条写入路径都经这里。
  setRoomMessageListener(onRoomMessage);

  // 启动期一次性复位（B7 · Fix 1）+ 逐房拉起（B9 · #112）：进程刚起内存里不可能有真跑的回合 ——
  // 残留 running（上次进程中途退出留下的）全部翻 error，否则该房间永久静默死；
  // 然后对受影响的每个房间各调一次 runNext —— 排队中的 queued 不等下一条消息直接开跑。
  // Task 0009：warm-up 验活实例（LIFEOS_WARMUP=1）**整个跳过**——它是只读验活，
  // 不改状态（不翻 running）、不拉起排队回合。
  if (process.env.LIFEOS_WARMUP !== "1") {
    const stale = resumeStaleRoomTurns();
    if (stale.changed > 0) {
      void log.info("rooms", "startupReset", "启动复位陈旧 running 回合并拉起排队回合", {
        details: { changed: stale.changed, roomIds: stale.roomIds },
      });
    }
  }

  // 静态产物（Task 0008）：
  // 1) 缓存分级 —— 带 hash 的 `/assets/*` 永久缓存；`index.html` / `sw.js` 一律回源校验。
  //    这两条算错的后果是**页面永久白屏**，且浏览器不给任何提示（见 src/static.ts 顶部）。
  // 2) 缺失的文件 404，不回退 index.html —— 否则旧 hash 的产物请求会拿回一份 HTML，
  //    浏览器按 module script 加载失败，`#root` 永远空（实测记录在 src/static.ts）。
  const distOptions = {
    root: "./frontend/dist",
    onFound: (path: string, c: Context) => {
      c.header("Cache-Control", cacheControlOf(c.req.path));
    },
  };
  app.use("/*", serveStatic(distOptions));

  // 页面回退只给**看起来不是文件**的路径（前端状态全在 query 里，没有路径路由）。
  app.get("/*", async (c, next) => {
    if (looksLikeFile(c.req.path)) return next();
    c.header("Cache-Control", REVALIDATE_CACHE);
    return serveStatic({ path: "./frontend/dist/index.html" })(c, next);
  });

  return app;
}
