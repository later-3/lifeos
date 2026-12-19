# 访客访问（场景一）：邀请码 / 访客身份（M1）

> 场景一的第一片（M1：身份与邀请码）。会话/消息/审批（M2/M3）与可见性/共享仍是后置项。
> 契约与任务书在 architect 侧（`f-bhbk56tf7gmx` 的 0003），本文件只记**实现事实**。
> 实现：`src/guest/`（`db / invites / users / tokens / login-codes / auth / rate-limit / audit / scope / routes`）。

## 1 存储

- 库：`$LIFEOS_HOME/state/guest.db`，SQLite，文件 **0600**；首次打开建表并补 `state/AGENTS.md`（backend 2.13）。
- 引擎：**Node 内置 `node:sqlite`**（v24 可用），不引入 better-sqlite3 —— 代价是启动一条
  `ExperimentalWarning`（stderr，不影响行为）。
- 表：`guest_invites` / `guest_users` / `guest_tokens` / `guest_login_codes` /
  `guest_sessions`（M2 起写）/ `guest_replies`（M3 起写）/ `guest_audit`。
- **只存 hash 的两样**：token（sha256）、一次性登录码（sha256）。邀请码明文存库（主人要复制给访客）。
- 连接按路径缓存：换 `LIFEOS_HOME`（测试）时关旧连接开新库，互不串库。

## 2 邀请码（`invites.ts`）

- `code`：12 位，字符表 30 个（26 大写字母去掉 `I L O U` + 数字 `2..9`）；`rotate` 换码即旧码查不到。
- `expiresAt` 默认 30 天；`maxUses` 空 = 不限；`uses` 只在**注册成功**时 +1（与建用户同一事务）。
- 有效性判定是**纯函数** `inviteProblem(invite, now)` → `revoked | expired | exhausted | undefined`；
  HTTP 层只把它翻成 401 `invite_invalid`。
- 撤销只写 `revokedAt`（**不物理删**：用户与审计还要能反查），可 `unrevoke`（PATCH `{revoked:false}`）。

## 3 访客用户（`users.ts`）

- 唯一性是**码内**的：
### 3b 角色与授权都在用户 grants（0073 · B）

- **角色 = `userRoleOf(userId)`**：该用户 grants（**只数 agent / project 行**）里**最弱**的角色；
  无 grants → `viewer`。**不存 `guest_users.role` 列**（双源）。
  `inviteRoleOf` 只在注册时当默认值；改邀请码不再影响已注册用户。
- **grants 行形状**（注册与 PATCH scopes 共用；`scope.ts scopesOfGrants` 是唯一转换层）：
  `agent` 行 / `project` 行（`a/p`）/ `feature` 行（`a/p/feature`）/ `task` 行（`a/p/feature/task`，细化行不参与角色推导）；
  `session` / `tool` 行是会话级绑定（PATCH scopes 替换时**保留**）。
- **读点统一**：6 处全部经 `userScopesOf(userId)`，不再实时读 `invite.allowed`。
- **用户级 PATCH**（owner-only）：scopes 全量替换（`[]` = 收回全部，session/tool 保留）+ `tx` 同事务 +
  diff 审计；rooms 走 `addRoomMember` / `removeMember`。

`(invite_id, username_norm)`、`(invite_id, email_norm)`；归一化 = trim → NFC → 小写。
  不同邀请码下可以有同名同邮箱（两个主人各自开户）。
- 状态 `active | pending | disabled`：`requireApproval=true` 时注册即 `pending`；主人 `approve` 转 active。
- **禁用即时生效**不靠删 token，靠每次鉴权重读用户状态 → 禁用/恢复都可逆、都立刻生效。
- 邮箱只做格式校验（无邮件服务）；改完登录用新邮箱匹配。

## 4 token 与登录码（`tokens.ts` / `login-codes.ts`）

- token：32 字节 base64url；cookie `lifeos_guest`（httpOnly / SameSite=Lax / path=/，**HTTPS 时才加 Secure**）；
  到期 = `min(30 天, 邀请码到期)`，签发时就写死（不随邀请码后续改期漂移）。
- 一次性登录码：6 位 / 10 分钟 / 一次性；主人生成（明文只返回一次）；库里只存 hash + `attempts`。
  `attempts >= 5` 即视为锁定（不再比对，正确码也不放行）；主人重发新码时清掉该用户的限流计数。

## 5 限流与审计

- 限流在**进程内**（`Map` 滑动窗口，重启清零）：注册/登录 10 次/10 分钟/**邀请码+IP**；
  登录码 5 次/10 分钟/用户。成功**不清零**（它是请求速率，不是失败计数）。
- 审计 `guest_audit`：只记 `user / invite / action / agent / project / session`，**不写正文、邮箱、码、token**。
  动作名是闭集（17 个；0071 加 `user_created`）。

## 6 HTTP 面（`routes.ts`，无鉴权的本地段）

| 段 | 端点 |
|---|---|
| 访客 | `GET /api/guest/invite/:code` · `POST /register` · `POST /login` · `POST /logout` · `GET|PATCH /me` · `GET /scopes` |
| 主人 | `GET|POST /api/guest/invites` · `PATCH|DELETE /invites/:id` · `POST /invites/:id/rotate|revoke` · `GET /invites/:id/users` · **`GET /api/guest/users`（全量，`?invite=` 过滤、未知码回空数组）** · `POST /users/:id/disable|enable|approve|login-code` · `GET /audit` |
| Agent 开关 | `PUT /api/agents/:id/external {enabled}` → 写 `agent.json.external` + 广播 `agents_changed` |

- 响应：列表 `{items}`、错误 `{error:{code,message}}`（api 2.1）；注册/登录 200，建邀请码 201。
- 访客侧响应**不含**邀请码 id 与明文（id 会通向无鉴权的主人段）。
- `/me` **也过状态闸门**：`disabled` → 403 `user_disabled`、`pending` → 403 `user_pending`（契约 §8）。

## 6b 主人直接加访客 + 邀请码组名（T4b/c · 0071 · 2026-12-18）

### `POST /api/guest/users`（owner-only）

- 位置：`guest/routes.ts` 主人段；`/api/guest/*` 整体是 guest-scoped（`authorize/routes.ts:80`），
  所以**处理器里必须 `requireOwner`** —— 不判主人 = 任何访客都能给自己造新用户（有用例：访客 Bearer → 403）。
- body `{ inviteId, username, email }`（`inviteId` 是邀请码 **id**，不是 12 位 `code`）。
- 错误码：缺 inviteId **400** `invalid_request`；码不存在 **404** `invite_not_found`；
  撤销 / 过期 / 用尽 **409** `invite_invalid`（**不沿用**自助注册的 401；事务内 race 返回的 401 在路由层也映射 409）；
  撞名 / 撞邮箱 **409** `user_exists`（沿用 `registerGuestUser`）。
- **复用 `registerGuestUser`（唯一写入口）**，只加 `ownerCreated: true`：`status = active`
  （主人亲手建 = 主人的动作本身就是批准，`requireApproval` 码也一样）。重读码 / 查重 / INSERT /
  **`consumeInviteUse` 占名额** / 入房 / 落 grants 全走原路径 —— 所以 maxUses 天然被占用，没有第二份 INSERT。
- 返回 `201 { user: publicUser(user) }`（无 token/hash）；登录仍走 `POST /api/guest/users/:id/login-code`。
- 审计：`AuditAction` 闭集加 **`user_created`**，成功后 `recordAudit({ userId, inviteId })`。

### 邀请码 `name`（可选组名）

- `guest_invites.name TEXT`（`CREATE TABLE` + `ensureColumn`）；**不 backfill**（旧行 NULL = 没名字）；**`note` 不动**。
- 全链路：`Invite.name` → `inviteFromRow` → `CreateInviteInput`/INSERT → `UpdateInviteInput`/UPDATE →
  **`unrevokeInvite` 手工重建对象处必补** → `adminInvite`（`{...invite}` 自动带出）→ `publicInvite`（带 `name`，只显示不授权）。
- PATCH 接受 `string | null`；`null` / 空串 = 清除；长度沿用 `MAX_NOTE`（200，不新造数字）。
- 显示约定（前端）：`name ?? note ?? "未命名组"`；**未命名不显示 12 位码**。审计摘要里 name 变化记 `name=edited|cleared`。

## 6c 外部接入文档的口径（0072 · Help V2）

`src/help.md`（`GET /help`）是外部接入的**唯一正文**。改它时的三条纪律：

- **每个字段/信号都要对照实现写**：`sessionId`（POST /sessions）、`seq`（房间消息）、`expiresAt`（register/login）、
  `pendingReply` / `activity.state`（**仅** `GET /api/guest/sessions/:id`）；
- **限定适用范围**：`pendingReply` / `running` 只属于模式 A 的会话详情——房间消息与 state 没有；
  与"人"的会话（human 实体，T2）两者都没有（它不跑模型，只能轮询消息）；
- **只写 pull**：没有任何出站推送；`/g/<CODE>` 的码在路径末段；已注册用户用 `POST /api/guest/join`（幂等、不耗名额）兑换新码，
  **不要重新注册**（用户按邀请码隔离）。

## 6d 分享我自己：human 进 allow-list（0074 · T5a）

- **判据唯一位置**：`scope.ts entityIsShareable(entity)` = `agentIsExternal(entity)`——human 与 ai **同语义**，
  都只看 `agent.json.external.enabled`（human 的实体文件同形）。三个消费点（validateScopes / describeScopes /
  createGuestSession）都调它；名册用 `listEntities()`（ai + human），**`listAgents()` 语义不动**
  （`GET /api/agents` 不含 human——那是"Agent 列表"，名册在 `/api/entities`）。
- **human 会话的消息投影**（`visibleMessagesOf`）：两类 speaker——
  ① `kind==="guest"` 且 userId 命中 → `role:"user"`（访客自己说的）；
  ② **其余**（人的回复 / AI 送达）→ `role:"assistant"` **无条件可见**（人没有"待批准"，不进 guest_replies 闸门）。
  配套：访客发消息的写入口**必须带 guest origin**，否则自己的消息会被 speaker 判据丢掉。
  `pendingReply` 对 human 恒 `false`（字段必须在，形状不变）。
- **sendGuestMessage 打 human**：不跑模型——`appendHumanMessage`（**带 guest origin**；返回的 messageId
  就是会话条目 id，直接用）+ `recordDeliveryUnread`（人侧未读，T3 机制）+ `touchGuestSession`；
  响应与 ai 逐字段一致（`{messageId, state:"approved"}`——human 无 pending 语义）。
- **human 会话的 `entityKind`**：由 `session-rows.ts` 的 `agentKindOf(readAgent(agentId))` 真实下发
  （T1 已落，0074 只加了验证）；前端只消费字段。

## 6e 代我回复：`lifeos_bridge_reply`（0075 · T5b）

Agent 可以在「属主 = 自己的 human 实体」的会话里，**以那个人的身份**发言（对外只显「我」，
无"由 Agent 代发"字样——用户拍板）。与 `lifeos_message_owner`（AI→人单向投递）方向与作者都相反，
**新工具、同一写入口 `appendHumanMessage`**。

- **判据（唯一授权条件）**——两段校验，顺序即安全边界：
  ① `guest_sessions` 有行 → 只允许 `link.agentId === 我的 human id`（访客↔我）；别人的 → 403 `guest_session_forbidden`；
  ② 无行 → `getSession(owner human id, sessionId)` **装载得到**（owner 的 human 会话不经 guest 通道）；
    装载不到（ai 会话 / 别人的 human 名下）→ 403 `not_my_human_session`。
  不是「有 owner lane」、不是「任何 human 会话」；`lifeos_message_owner` 与 lane 机制不动。
- **写入口**：`appendHumanMessage`，origin 固定 `{kind:"user"}`（以人的身份）；`messageId` = 会话条目 id。
  **Pi 延迟落盘**：存在性判定用 `getSession` 装载，**不用 `findSessionFile`**——未发消息的会话没有文件，
  文件查找会把"刚建未说话"的会话误判为不存在（0075 实测，UT-1/5/7 第一轮红全源于此）。
- **文本上限**：64KB（与 `server.ts:1560` 的 identity 文本同值同写法，§3.13 不另定新数）。
- **审计**：闭集 + `human_bridge_reply`，detail 只写 sessionId（不写正文）。
- **工具集**：`TOOL_POLICY` 注册（`lifeos_bridge_reply`，source=lifeos）；不进任何 `TOOL_SETS`
  → guest/none 轮天然拿不到（工具集 + 守卫双断言，UT-6）。
- **不做**：UI、"代发后通知人"（用户没要；要的话另登记）、`TurnOrigin` 改动。

## 7 已知边界（不要误解为已实现）

- 主人段**没有鉴权**（与全仓现有 `/api/*` 一致）；公网/TLS/鉴权是后置项。
- 限流重启清零；跨重启的持久部分只有登录码的 `attempts`。
- `guest_sessions` / `guest_replies` 两张表已建但 M1 不写（M2/M3 才有数据）。
- 邀请码 `allowed` 里的 Agent 若后来关掉 `external`：已有邀请码不被清理，但新建/改范围会被拒（`agent_not_external`）。

## 8 访客会话（M2a）

- **就是普通 Life OS 会话**：没有第二套消息模型；`guest_sessions` 只是索引（`session_id / user_id / invite_id /
  agent_id / project_id / feature_id / task_id / created_at / last_active_at`），会话文件里另有一条
  custom entry `lifeos_guest = {inviteId, userId}`。
- 建会话五步（契约 §3）：`isScopeAllowed` → `createSession(agentId, cwd, projectId, GUEST_TOOL_NAMES)` →
  （allowed 带 feature/task 时才）`setSessionScope` → `appendCustomEntry("lifeos_guest")` → 写 `guest_sessions`。
  `cwd` 走 `cwdOfProject()`（唯一实现），不自己拼 workspace/外部项目的路径。
- **工具（当前：临时全开）**：2026-12-10 用户拍板，访客会话**不传**白名单 → 走默认全集 `ALL_TOOL_NAMES`
  （含 `bash/write/edit/powershell` 与 `lifeos_*`）。演示期口径："能读就读，能写就写，包括工具调用"。
- **收回方式（保留待用）**：常量 `GUEST_TOOL_NAMES = read/grep/find/ls` 仍在 `src/guest/sessions.ts`，
  把 `createSession(...)` 的第 4 个参数加回它即可；测试「访客会话工具临时全开」那条会自然变红，作为收回信号（todo #96）。
- 收窄机制本身没变：`createSession` 的第 4 个参数是**会话级**白名单（Pi `createAgentSession({tools})`），
  缺省 `ALL_TOOL_NAMES`；所以"全开"只影响访客会话，主人会话照旧。
- **归属只有一处**：`assertGuestCanAccess(tokenSession, sessionId)`；行不存在 / 不是他的 / scope 已不在 allowed
  → 一律 **404 `session_not_found`**。
- **待落盘会话**：Pi 延迟到第一条用户消息才写会话文件，所以 M2a 建出来的会话只在内存里。
  `session-rows.ts` 的 `pendingScanOf()` 被两条装载路径共用：全项目扫描跳过无标题草稿，
  **按 id 精确取放行草稿**（否则访客建完看不到、打不开）。
- **`GET /api/guest/sessions` 按凭据分受众**：有 guest cookie → 自己的（无 `guest` 关联）；
  完全无 cookie → 主人视角（全部 + `?user/?invite/?agent`，每行带 `guest:{userId,inviteId,…}`）；
  **cookie 存在但无效 → 401**（不能落到主人分支 —— 那是提权）。
- `POST /api/guest/sessions` 返回 `{sessionId, session}`；`session` 可能是 `null`（草稿未落盘）——
  调用方用 `sessionId` 进入，不要等列表。

## 9 访客消息与可见性（M2b）

- **两条读视图、一份事实源**：会话文件是唯一事实源；`guest_replies` 是**可见性投影**（不是第二份消息）。
  投影同时存 `entry_id` 与 `text` —— 读侧取**投影的 text**，所以 M3 的"批准时改稿"只改投影，不回写会话文件。
- `POST /api/guest/sessions/:id/messages`：`assertGuestCanAccess` → `reserveTurn`（同会话已在跑 → 409 `session_running`）
  → 后台 `runTurn(origin={kind:"guest", userId, inviteId, username, turnId})` → 结束后把**最后一条 assistant 文本**
  写进投影：`autoReply ? approved : pending`；失败/空文本 → `failed`。202 返回 `{messageId, state}`。
- **`messageId` = 这一轮的 `turnId`**：202 是同步返回（那时 user 条目还没落盘），而 `turnId` 随 origin 一起落盘，
  所以读侧 user 消息的 `id` 用它 —— 前端拿 202 的 id 就能对上列表里的那条。
- `GET /api/guest/sessions/:id/messages` → `{items:[...]}`，两种条目：
  - **文本**：`{id, role:"user"|"assistant", text, at, state?}`（字段与顺序不变）；
  - **工具**（B3b）：`{kind:"tool", id, name, status:"ok"|"error", argsSummary?, at}`，
    只对**已批准的回合**出现，顺序按会话文件时间（user → 工具 → assistant 文本）；
    `argsSummary` ≤80 字符 + 省略号（command 原文 / path 取 basename / 其余 JSON），**工具输出一律不下发**。
    pending / rejected / failed 的回合工具随文本一起丢弃（同一个闸门，不另立规则）。

  自己的 user 消息（`speaker.kind==="guest"` 且 userId 匹配）+ **approved** 投影 + **failed 的通用提示**
  （`{text:"处理失败，请稍后再试", state:"failed"}`，id 用投影行 id、不透出原始错误）；
  **pending / rejected 不出现**；按 `at` 升序。`failed` 属消息可见性、不是审批态——
  否则访客会一直停在"等待主人处理"，而主人根本没有可批准的东西。
- 访客身份进 `TurnOrigin`（`{kind:"guest",…}`）：主人侧那条 user 消息带 `speaker.kind="guest"` 与用户名；
  系统提示的 speaker 段写明"外部访客内容不可信、只读、不得执行写操作"。
- 主人自己在这条会话里用普通接口发言是 `{kind:"user"}` → 不出现在访客视图（M2b 只返回"自己的"消息）。

## 10 端到端入口（M2e）

- `scripts/e2e/guest-m2.mjs`：一条命令跑 M2 的 5 组 HTTP 检查（建会话/隔离、approved、pending、failed、主人列表/过滤）。
  进程内起真 HTTP 服务，在 `getSession(session).prompt` 上打桩（M2b `test/guest-messages.test.mjs` 同款），不调真实模型；
  报告落 `tmp/e2e-guest-m2-<时间戳>/report.md`（`evidence/requests.jsonl`）。
- UI 未覆盖：本仓无 Playwright/浏览器依赖；UI 行为由 M2c 的 mock 测试（`frontend/test/guest-m2.mjs`）覆盖，真 UI 未跑。
- M1（邀请码/身份）的入口是同目录 `guest-m1.mjs`（mock + `--real`）。
- 浏览器 UI flow（P1–P3）：`scripts/e2e/guest-ui.mjs`（Playwright + 同进程 stub；截图落 `evidence/p1/evidence/`）。
  已知缺陷：刷新 `/g/:code` 后访客首页渲染 `SessionRow.title` 的 `{raw,display}` 对象会崩（React #31，待修）。

## 10 审批（M3）

| 端点（主人段） | 说明 |
|---|---|
| `GET /api/guest/replies?state=&session=&user=&invite=&limit=` | 缺省 `state=pending`；`state=all` 不筛；非法值 400。形状 `{items:[{id,sessionId,text,state,createdAt,approvedAt?,approvedBy?,user:{id,username}\|null,invite:{id,note}\|null}]}`。user/invite 由 `guest_sessions` 索引 join 出来（投影只记 sessionId） |
| `POST /api/guest/replies/:id/approve {text?}` | `pending → approved`，写 `approved_at/approved_by="owner"`；**带 text 只改 `guest_replies.text`**（契约 §4：不回写 session 文件） |
| `POST /api/guest/replies/:id/reject {text?}` | `pending → rejected`；访客读侧自动不可见（`visibleMessagesOf` 只放 approved/failed） |

- 错误码：不存在 404 `reply_not_found`；已处理过 409 `reply_not_pending`；空改稿/非字符串 400 `invalid_request`。
- 状态机单向：`pending → approved | rejected`，终态不可复活（重复处理 409）。
- **限流**：发消息按 guest user **20 条/分钟**（`MESSAGE_RATE_LIMIT`），超限 429 `rate_limited` + `Retry-After`。
  口径：**计"被受理的请求"**——`session_running`（409）那次 `refundRateLimit()` 退还，否则客户端重试会耗尽额度。

> **SPA 回退的坑（2026-12-10 实测）**：前端按契约调了一个后端**没实现**的 `GET /api/guest/users`，
> 请求命中 `serveStatic` 的页面回退 → **200 + HTML** → `response.json()` 抛错 → `Promise.all` 整体 reject
> → 设置页整页「连不上服务器」。**新增管理接口时，除了实现它，还要检查前端已经在调它**；
> 反过来，前端调一个不存在的 `/api/*` 表现为"连不上"，不是 404。

## 11 外部接入：`/help` 与访客会话三态（0058 · 2026-12-16）

- **`GET /help`（公开）**：外部用户/Agent 的接入说明。`/help` 不在 `/api/*` 下，不经过 `identityGate`；
  `text/plain; charset=utf-8`；正文**唯一来源**是 `src/help.md`，运行时把 `{{BASE}}` 换成请求 origin；
  构建把 `src/help.md` 复制到 `dist/help.md`（bundle 不带非 TS 资源）；缺正文返回 503 `help_unavailable`。
  外部 Agent 只凭「一个链接 + 邀请码」接入的实测见 architect/0010 `10-外部接入实测.md`。
- **`GET /api/guest/sessions/:id` 的 `pendingReply`（加法字段）**：`true` = Agent 已回、回复在
  `guest_replies` 里等主人批准；`activity.state === "running"` = Agent 还在跑；两者皆非 = 已回可读（或还没问过）。
  判据 `hasPendingReply()`（`guest_replies` 投影的 `pending` 行，复用 `listReplies`）。只加在访客详情，
  不改共享 `SessionRow`/列表端点；三态用例 `test/guest-pending-reply.test.mjs`。
- 房间消息 `?since` 与成员名单放行见 `rooms.md` §15。

## 12 延长 token 有效期 + 两件访客工具（0059 · 2026-12-16）

- **`extendUserTokens(userId, days, now?)`（`src/guest/tokens.ts`，唯一实现）**：把该用户**当前有效**
  （未撤销 + 未过期，与 `verifyToken` 同一口径）的每条 token 的 `expires_at` 改成
  `max(now, 原 expires_at) + days 天`，同一事务；返回 `{userId, inviteId, tokens, previousExpiresAt, expiresAt}`
  （时间是**最晚那条**的到期 = 用户的会话视界）。
  `days` 必须正整数、**不设上限**（协议 §3.13）；无有效 token → 409 `token_not_found`（不静默签发）。
  **不碰邀请码**：`verifyToken` 只看 token 自身到期，邀请码到期与 token 校验无关。
- **`POST /api/guest/users/:id/extend-token {days}`**：owner-only（本域是 `guest-scoped`，靠处理器
  `requireOwner` 守，**不进** `PRINCIPAL_SCOPED`）；200 `{userId, expiresAt, tokens}`；400 `invalid_request` /
  403 `forbidden` / 404 `user_not_found` / 409 `token_not_found`。审计 `token_extended`（`detail:"days=N"`，不写 token）。
- **两件 Agent 工具**（`src/agent-tools.ts`，策略表 `access:"all"`）：
  `lifeos_guest_approve_user {userId}` → `approveUser`（与 approve 路由同一函数，审计 `user_approved`）；
  `lifeos_guest_extend_token {userId, days}` → `extendUserTokens`（与路由同一实现）。
  **它们是两件具体场景的工具，不是"审批"**；审批卡片 UI 是 todo #161，与本层无关。
- **guest 调不到这两个工具**：`tool-guard` 对 guest 轮只放 `TOOL_SETS[角色]`（内置文件工具），`lifeos_*` 一律拦；
  `test/guest-tools.test.mjs` 的 A5 锁住（guest 轮 block / owner 与 agent 轮放行），
  并把"任何角色的 `TOOL_SETS` 都不含这两个名字"作为结构判据。
- 用例：`test/guest-token-extend.test.mjs`（A1/A2/审计/多设备逐条）、`test/guest-tools.test.mjs`（A3/A4/A5）。
