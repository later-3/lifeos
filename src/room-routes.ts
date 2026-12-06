// 房间消息端点：`POST /api/agents/:id/projects/:pid/rooms/:roomId/messages`（Task 0034 · P7-c）。
//
// ## 为什么单独一个模块而不是塞进 server.ts
//
// `server.ts` 已经有 35+ 条路由（`specs/review/review.md` §7 的存量缺口），且 1700+ 行。
// 新功能不再往里堆；这里导出 `registerRoomRoutes(app)`，由 `server.ts` 调一行。
//
// ## 两条路（**这是本模块的核心判据**）
//
// ```
// 不 @  → 只落一条房间消息；**不唤醒任何 Agent**（`08-房间模型` §5.3 R6）
// @X    → 落一条房间消息（带 mention）+ 投递到 X 的某条会话跑一轮
// ```
//
// 投递**复用**既有那段判定（`reserveTurn` + `runTurn`），不另写一条 —— backend 2.6：
// 业务动作只在共享模块。本模块只回答"发到哪"，"怎么发"的两行与
// `POST …/sessions/:sessionId/messages` 完全同一套语义（含 409 的三种出口）。
//
// ## 已知待收敛点：11 处 `problem(…) + c.json(…)`（reviewer 0005 · P7-c 的 P2-4）
//
// 本文件每条失败路径都是同一形状：`const error = problem(…)` 再 `return c.json(error.body, error.status)`。
// 那是 `specs/code/api/api.md` 2.7（同一个形状一处实现）的**待收敛点** —— 应该抽一个
// `fail(c, code, message, status)` 让每个调用点只写一行。**本轮没做**，理由是它属于全仓收敛
// （`server.ts` 里同族更多），夹在这个阶段会让 diff 混进与本阶段无关的重构。
//
// 已登记 `todo/todo.md`。**改这个文件时不要再复制第 12 处**：优先把 `fail()` 抽出来。
import type { Hono } from "hono";
import { readAgent } from "./agents.ts";
import { createSession, getSession, nameSessionFromFirstMessage, reserveTurn, runTurn } from "./agent-host.ts";
import { problem } from "./problem.ts";
import { log } from "./logging.ts";
import { appendRoomMessage, readRoomMessages } from "./room-messages.ts";
import { parseMention, resolveMentionTarget, roomForMention } from "./room-mention.ts";
import { ensurePeerProject } from "./peer.ts";
import { readProfile } from "./profile.ts";
import { resolveHome } from "./home.ts";
import { attachSession, createRoom, type RoomErrorCode } from "./room.ts";
import { roomRowsOf } from "./room-rows.ts";
import { resolveProjectTarget } from "./projects.ts";

/** createRoom 的错误 code → HTTP 状态（api 规范 2.3：409 打架 / 400 参数 / 404 真不存在）。 */
const CREATE_ROOM_STATUS: Record<RoomErrorCode, 400 | 404> = {
  invalid_request: 400,
  project_not_found: 404,
  member_not_found: 404,
  member_archived: 400,
  member_project_unbindable: 400,
  root_session_not_found: 404,
  root_not_member: 400,
  host_already_left: 400,
  session_not_found: 404,
  room_not_found: 404,
};

/** 房间消息端点要注入的上下文（`server.ts` 已有的能力，不重复实现）。 */
export type RoomRoutesContext = {
  /**
   * 建会话时用的 cwd（与 `POST …/projects/:pid/sessions` 同一套推导）。
   *
   * 不给 `agentId + sessionId` 那种签名：新建会话时 sessionId 还不存在，
   * 用"会话 → cwd"这种函数会逼调用方传一个假 id。
   *
   * **返回一个判决而不是裸字符串**（reviewer 0005 · P7-c 的 P1-N1）：
   * cwd 是 Agent 的 `read`/`bash`/`edit` 的根，猜错就等于"让它在错的目录里读写用户文件"。
   * 所以"算不出来"必须是调用方**处理得了的结果**，不能用一个兜底值演成"算出来了"。
   */
  sessionCwd: (agentId: string, projectId: string) => Promise<{ ok: true; cwd: string } | { ok: false; code: "project_not_found" | "project_path_missing"; message: string }>;
  /** 发一条消息前要过的那道闸（`isDraining()`）；交给调用方，避免本模块反向依赖 server 状态。 */
  guard: () => { code: string; message: string; status: 503 } | undefined;
};

export function registerRoomRoutes(app: Hono, ctx: RoomRoutesContext): void {
  /**
   * 房间行列表（Task 0001 · P1-b）：会话列表混排的"房间"一侧。
   *
   * 归属（用户拍板 D1）：房间挂在**创建者 Agent × project** 下 —— 本端点按"该 Agent 绑定的
   * project"校验（与 `/projects/:pid/sessions` 同一条 `resolveProjectTarget`），前端只在
   * 对应分组里渲染。行形状唯一来源 `roomRowsOf()`（api 2.7），这里不拼字段。
   */
  app.get("/api/agents/:id/projects/:pid/rooms", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) {
      const error = problem("agent_not_found", "找不到这个 Agent", 404);
      return c.json(error.body, error.status);
    }
    const pid = c.req.param("pid");
    if (await resolveProjectTarget(agent.id, pid) === undefined) {
      const error = problem("project_not_found", "找不到这个 project（未注册或未绑定）", 404);
      return c.json(error.body, error.status);
    }
    return c.json({ items: await roomRowsOf(pid, agent.id) });
  });

  /**
   * 建房间（Task 0001 · P1-b）：`createRoom` 的 HTTP 外壳（backend 2.6：业务在共享模块）。
   *
   * body: `{ title: string, members: string[], supervisorAgentId?: string }`
   * → 201 `{ room }` / 4xx `{error:{code,message}}`。
   *
   * host = 路径 `:id`（房间的创建者 Agent，room.json 的 host 成员与 root 的 owner）。
   * root：用户从前端建房时手里没有现成会话 —— **新建一条**（cwd 与普通建会话同一处推导
   * `ctx.sessionCwd`，算不出就 4xx 不建房，不让会话落在家目录里跑）。
   *
   * 不过 `guard()`（draining）：建房不跑回合，drain 只挡"会跑模型"的路径。
   */
  app.post("/api/agents/:id/projects/:pid/rooms", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) {
      const error = problem("agent_not_found", "找不到这个 Agent", 404);
      return c.json(error.body, error.status);
    }
    const pid = c.req.param("pid");
    if (await resolveProjectTarget(agent.id, pid) === undefined) {
      const error = problem("project_not_found", "找不到这个 project（未注册或未绑定）", 404);
      return c.json(error.body, error.status);
    }
    const body = await c.req.json().catch(() => undefined) as { title?: unknown; members?: unknown; supervisorAgentId?: unknown } | undefined;
    if (body === undefined || typeof body.title !== "string" || body.title.trim() === "") {
      const error = problem("invalid_request", "需要 title 字段（非空字符串）", 400);
      return c.json(error.body, error.status);
    }
    if (!Array.isArray(body.members) || body.members.some((item) => typeof item !== "string")) {
      const error = problem("invalid_request", "members 需要是 Agent id 的数组（至少一个其他成员）", 400);
      return c.json(error.body, error.status);
    }
    // root 的新会话目录：与 messages POST 的建会话同一处推导（P1-N1：算不出就不发）。
    const cwd = await ctx.sessionCwd(agent.id, pid);
    if (!cwd.ok) {
      const error = problem(cwd.code, cwd.message, cwd.code === "project_not_found" ? 404 : 400);
      return c.json(error.body, error.status);
    }
    const rootSessionId = await createSession(agent.id, cwd.cwd, pid);
    const userId = (await readProfile(resolveHome())).id ?? undefined;
    const result = await createRoom({
      title: body.title,
      projectId: pid,
      members: body.members,
      rootSessionId,
      ...(typeof body.supervisorAgentId === "string" && body.supervisorAgentId.trim() !== ""
        ? { supervisorAgentId: body.supervisorAgentId.trim() }
        : {}),
      caller: { agentId: agent.id, sessionId: rootSessionId, ...(userId !== undefined ? { userId } : {}) },
    });
    if (!result.ok) {
      const error = problem(result.code, result.message, CREATE_ROOM_STATUS[result.code]);
      return c.json(error.body, error.status);
    }
    return c.json({ room: result.room }, 201);
  });

  /**
   * 读房间消息。
   *
   * 查询参数 `limit`：只取最后 N 条（P7-d 的视图会用到；默认全量，房间消息目前都很小）。
   */
  app.get("/api/agents/:id/projects/:pid/rooms/:roomId/messages", async (c) => {
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) {
      const error = problem("agent_not_found", "找不到这个 Agent", 404);
      return c.json(error.body, error.status);
    }
    const projectId = c.req.param("pid");
    const roomId = c.req.param("roomId");
    const found = await roomForMention({ projectId, roomId });
    if (!found.ok) {
      const error = problem(found.code, found.message, found.code === "room_not_found" ? 404 : 400);
      return c.json(error.body, error.status);
    }
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    const items = await readRoomMessages({
      projectId,
      roomId,
      ...(limit !== undefined && Number.isFinite(limit) && limit > 0 ? { limit: Math.floor(limit) } : {}),
    });
    return c.json({ items });
  });

  /**
   * 发一条房间消息。
   *
   * body: `{ text: string, mentionAgentId?: string }`
   *
   * 响应 202：`{ accepted: true, messageId, mention?: { agentId, sessionId, via, turnId } }`
   */
  app.post("/api/agents/:id/projects/:pid/rooms/:roomId/messages", async (c) => {
    const blocked = ctx.guard();
    if (blocked !== undefined) {
      const error = problem(blocked.code, blocked.message, blocked.status);
      return c.json(error.body, error.status);
    }
    const agent = await readAgent(c.req.param("id"));
    if (agent === undefined) {
      const error = problem("agent_not_found", "找不到这个 Agent", 404);
      return c.json(error.body, error.status);
    }
    const projectId = c.req.param("pid");
    const roomId = c.req.param("roomId");
    const body = await c.req.json().catch(() => undefined) as { text?: unknown; mentionAgentId?: unknown } | undefined;
    if (body === undefined || typeof body.text !== "string" || body.text.trim() === "") {
      const error = problem("invalid_request", "需要 text 字段（非空字符串）", 400);
      return c.json(error.body, error.status);
    }
    const text = body.text;

    // ① 房间必须存在（不 @ 的路径也走这里：房间不存在就不能发）
    const found = await roomForMention({ projectId, roomId });
    if (!found.ok) {
      const error = problem(found.code, found.message, found.code === "room_not_found" ? 404 : 400);
      return c.json(error.body, error.status);
    }
    const room = found.room;

    /*
     * ② 决定 @ 谁 —— **两个来源，判定顺序固定**：
     *    显式参数 `mentionAgentId` 优先（P7-e 点成员头像走这条），否则解析正文里的 `@<agentId>`。
     *
     * 为什么显式参数优先：前端插入的 `@X` 是**结构化信息**（它知道用户点了谁），
     * 而正文解析是"从人读的文字里猜"（`specs/code/frontend/code.md` 2.37 的反面）。
     * 两者冲突时以结构化的为准。
     */
    const explicit = typeof body.mentionAgentId === "string" ? body.mentionAgentId.trim() : "";
    const memberIds = room.members.map((member) => member.agentId);
    const mentionedAgentId = explicit !== ""
      ? explicit
      : parseMention(text, memberIds);

    // 显式传了但不在成员里 → 报错（这是**结构化输入**的不合法，不是用户写错文字）
    if (explicit !== "" && !memberIds.includes(explicit)) {
      const error = problem("invalid_request",
        `Agent "${explicit}" 不是房间 "${room.id}" 的成员（成员：${memberIds.join(" / ")}）`, 400);
      return c.json(error.body, error.status);
    }

    // ③ 不 @ → 只落一条消息，**到此为止**（不唤醒任何人）
    if (mentionedAgentId === undefined) {
      const written = await appendRoomMessage({
        projectId, roomId,
        authorKind: "user",
        /*
         * 作者是**用户**，id 取真实用户 id（`readProfile`）。
         *
         * 为什么不是写死 `"user"`：`RoomParticipant` 里 user 的 id 就是真实 id（P7-a 建房时写的是
         * `readProfile().id`）。写死会造出两个"用户"身份（房间成员叫 `xu`、消息作者叫 `user`），
         * 而 P7-d 的视图要按 `authorId` 渲染发言人 —— 两个假 id 会变成两个头像。
         */
        authorId: (await readProfile(resolveHome())).id ?? "user",
        body: text,
      });
      if (!written.ok) {
        const error = problem(written.code, written.message, written.code === "room_not_found" ? 404 : 400);
        return c.json(error.body, error.status);
      }
      return c.json({ accepted: true, messageId: written.message.id }, 202);
    }

    // ④ @ 了人 → 先决定落点（C1 自动选），再投递
    const target = await resolveMentionTarget({ room, agentId: mentionedAgentId });
    if (!target.ok) {
      const error = problem(target.code, target.message, 400);
      return c.json(error.body, error.status);
    }

    /*
     * 目标 Agent 必须拥有与房间同名的 project（`08-房间模型` §9.2：room 的 project 是权威）。
     * `ensurePeerProject` 是既有实现（`src/peer.ts:577`），P7-b 建房时也走过同一套。
     * 这里失败要**报错而不是静默降级**：降级会让消息落进一个孤儿项目。
     */
    const bound = await ensurePeerProject(agent.id, mentionedAgentId, projectId);
    if (!bound.ok) {
      const error = problem("member_project_unbindable", bound.message, 400);
      return c.json(error.body, error.status);
    }

    // ⑤ 会话：复用 或 新建
    let sessionId = target.target.sessionId;
    let via: "reuse" | "new" = target.target.via;
    if (sessionId === "") {
      const resolved = await ctx.sessionCwd(mentionedAgentId, projectId);
      if (!resolved.ok) {
        // 算不出 cwd 就不发（reviewer 0005 · P7-c 的 P1-N1）：静默落到家目录会让 Agent 在错目录里读写。
        const error = problem(resolved.code, resolved.message, resolved.code === "project_not_found" ? 404 : 400);
        return c.json(error.body, error.status);
      }
      sessionId = await createSession(mentionedAgentId, resolved.cwd, projectId);
      via = "new";
    } else {
      /*
       * **复用分支必须先装载**（reviewer 0005 · P7-c r3 的 P1-N2）。
       *
       * `target.sessionId` 来自 `sessionRowsOf()` —— 那读的是**磁盘**。而 `runTurn` 第一句查的是
       * **内存**：`state.sessions.get(sessionId)`。两者在"重启后第一次 @ 一条已有会话"这个常态下不一致
       * （那条会话是上一个进程建的，本进程从没读过它），于是：
       *   `reserveTurn` 只看内存忙标记 → 占位成功 → 202；
       *   `runTurn` 拿不到内存态 → 回 `not_found` → 那一轮**根本没有跑**。
       * 用户看到 202 + 房间消息都在，被 @ 的人什么都没收到。
       *
       * 装载失败（这两步之间会话被删）→ **404**，而不是 202 后静默丢掉。
       * `getSession(…, undefined)` 的 cwd 由 `cwdForSession()` 决定（项目身份 → 会话头 → 内存态 → 家目录），
       * 每一步都是确定值，不会落到 `process.cwd()`（P1-N3）。
       */
      const loaded = await getSession(mentionedAgentId, sessionId, undefined);
      if (loaded === undefined) {
        const error = problem("session_not_found", `"${mentionedAgentId}" 的那条会话不存在了（${sessionId}），换个成员或先让它开一条新会话`, 404);
        return c.json(error.body, error.status);
      }
    }

    /*
     * ⑥ 投递：先**同步占位**拿判决（202 / 409），再后台跑整轮。
     * 与 `POST …/sessions/:sessionId/messages` 完全同一套（含 409 的三种出口文案），
     * 差别只有：占位失败时**不写房间消息**（没发出去的事不该留痕，P7-b 的 P2-2 同一条原则）。
     */
    const slot = reserveTurn(mentionedAgentId, sessionId);
    if (slot === undefined) {
      const error = problem("session_running",
        `"${mentionedAgentId}" 这一轮还没结束，消息没有发出：等它跑完再发 / 打断后重发`, 409);
      return c.json(error.body, error.status);
    }

    /*
     * 给会话命名（只在**这次新建**时）。与 `POST …/sessions/:sessionId/messages` 调的是同一个函数。
     *
     * 为什么必须有：新会话没有标题时，会话列表里显示的是空白/占位，用户看到"房间里 @ 了一个人，
     * 列表里多出一条没名字的会话"。`nameSessionFromFirstMessage` 是同步写内存的，
     * 所以在 202 返回之前标题就生效（backend 2.16）。
     */
    if (via === "new") nameSessionFromFirstMessage(mentionedAgentId, sessionId, text);

    const turn = runTurn(mentionedAgentId, sessionId, text, { reserved: slot });
    void turn.then((result) => {
      if (result.ok) return;
      slot.release();
      /*
       * 占位成功但回合没起来。两种 reason 的处置不同（reviewer 0005 · P7-c r3 的 P1-N2）：
       * - `not_found` = 会话没装载（上面 ⑤ 已经装载，走到这里说明这期间被删）→ **缺陷级**；
       * - `busy` = 撞上"已受理未开跑"的窗口 → 一句 warn 就够（重发即可）。
       * 上一版把两者都记成"理论上不可达"，所以这类日志从诞生起就没被当真过。
       */
      const level = result.reason === "not_found" ? "error" as const : "warn" as const;
      void log[level]("http", "room-messages", `占位成功但 runTurn 回报 ${result.reason}`, {
        details: { agentId: mentionedAgentId, sessionId, reason: result.reason },
      });
    }).catch((error: unknown) => {
      void log.error("http", "room-messages", "runTurn 抛出未捕获错误", {
        details: { agentId: mentionedAgentId, sessionId, message: error instanceof Error ? error.message : String(error) },
      });
    });

    // ⑦ 记房间消息（带 mention；含落点，用户能看见发到哪条）
    const written = await appendRoomMessage({
      projectId, roomId,
      authorKind: "user",
      authorId: (await readProfile(resolveHome())).id ?? "user",
      body: text,
      mention: { agentId: mentionedAgentId, sessionId, via },
    });
    if (!written.ok) {
      // 消息已经投递出去了 —— 房间记账失败**不能**把这一轮说成失败（api 2.3 同一条道理）
      void log.warn("http", "room-messages", "消息已投递但房间记账失败", {
        details: { roomId, agentId: mentionedAgentId, sessionId, code: written.code, message: written.message },
      });
      return c.json({ accepted: true, messageId: null, mention: { agentId: mentionedAgentId, sessionId, via, turnId: slot.turnId }, recorded: false }, 202);
    }

    /*
     * ⑧ 把这条会话关联进房间 —— **新建与复用都要**（reviewer 0005 · P7-c 的 P1-2）。
     *
     * 上一版只对 `via === "new"` 生效，理由是"复用的那条可能属于别的上下文，不该因为这次 @
     * 就搬进房间（与 P7-b 的 T-F2b 同一条边界）"。**那个类比是错的** ——
     * 两条边界的主体不同：
     *
     * | 动作 | 谁决定的 | 该不该进房间 |
     * |---|---|---|
     * | `ask`/`send` 复用一条会话 | **Agent 自己**（复用是它的内部优化） | 不自动（否则 Agent 顺手把旧会话全收编） |
     * | 用户在房间里 `@X` | **用户**明确做的 | **要**（否则他刚说的那句话的回复**回不到房间**） |
     *
     * 判据是"**谁发起的、他期望看到什么**"，不是"复用 vs 新建"。
     * 实测代价（reviewer 的探针）：复用一条不在房间里的会话 → `room.sessions` 不变 →
     * P7-d 按 `room.sessions` 合并时间线时，**X 的回复不会出现在房间里**。
     *
     * 另外这一条**不会**发生"搬进房间"那种改写：`attachSession` 只往 `room.json` 的 `sessions[]`
     * 加一条 `via: "manual"` 记录，**那条会话文件本身一个字都不动**（P7-a 的硬约束）。
     *
     * `via` 记 `manual` 而不是 `ask`/`send`：它是"被 @ 带进来的"，不是工具发起的。
     * 失败只 warn —— 对话已经发出去了（api 2.3：元数据失败 ≠ 主操作失败）。
     */
    const attached = await attachSession(projectId, roomId, {
      agentId: mentionedAgentId, sessionId, via: "manual", addedBy: agent.id ?? "user",
    }).catch((error: unknown) => ({ ok: false as const, code: "invalid_request" as const, message: error instanceof Error ? error.message : String(error) }));
    if (!attached.ok) {
      void log.warn("http", "room-messages", "会话关联进房间失败（不阻断）", {
        details: { roomId, agentId: mentionedAgentId, sessionId, code: attached.code },
      });
    }

    return c.json({
      accepted: true,
      messageId: written.message.id,
      mention: { agentId: mentionedAgentId, sessionId, via, turnId: slot.turnId },
    }, 202);
  });
}
