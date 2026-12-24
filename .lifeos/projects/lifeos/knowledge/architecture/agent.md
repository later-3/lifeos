# Life OS Agent（现状）

> 角色：架构　类型：说明　状态：现状
>
> 只写**现在的事实**（每条都能在代码里找到依据）。没实现的东西不在这里描述——一句话登记在 [`../todo.md`](../../todo/todo.md)。

## 1 一个 Agent 是什么

- 出厂只有一个 Agent：`~/.lifeos/agents/lifeosagent/`（显示名 `Life Agent`）。**没有"新建/删除 Agent"的接口**（登记在 todo）。
- 一个 Agent = 一个目录，**目录名 = id**（稳定 slug，出现在 URL 里）；`agent.json` 里的 `id` 必须与目录名一致。

## 1.1 创建 / 归档一个 Agent（现状，2026-10-19 用户拍板）

**两个入口共用一份实现**（`src/agents.ts`，业务下沉、HTTP 只是薄适配）：**Pi 工具**（模型可调）`lifeos_agent_create` / `lifeos_agent_delete`（`src/agent-tools.ts`，英文描述、名字进白名单，见 reference-baseline「自有工具」行）与 **HTTP**（`POST /api/agents` · `DELETE /api/agents/:id`）。界面暂无「新建助手」按钮；**删除入口 = 助手行悬停出现的 ✕**（点击 → 确认对话框）。

- **创建**：参数**只有 `name`（必填）与 `description`（可选）**——不开放「传身份内容」之类的入口（用户 2026-10-19 定，见 harness 案例 C029）。id 由 name 生成 slug（冲突加序号）→ 建 `agents/<id>/`：`agent.json`（**不写 `defaultSessionId`**：预置会话只随出厂模板）+ `identity.md`（**只装骨架**）+ Agent 本身的 `AGENTS.md` / `tools/` / `memory/` + 默认项目 `projects/workspace/`（Agent × 项目骨架，协议 §5.1）+ 默认 Task `tasks/0001-default/`（协议 §6.1）。**结构与协议同构**：所有说明文字来自协议目录的 `skeleton/`，代码不另写；校验与 `PUT /api/agents/:id` 一致（name 截 60、description 截 300）；结构由 `pnpm home:check` 与 `test/protocol-flow.test.mjs` 守门。
- **id**：由 `name` 生成 slug（ASCII）；**非 ASCII 名得到不透明的随机后缀 `agent-3f9a`**（Kubernetes generateName 同款，不要生成过通用的 `agent`）。id 生成后**稳定**：改显示名不改 id；**创建按 name 幂等**——同名且未归档时返回已有 Agent（`POST` 200 / 工具结果 `created:false`），不会造出第二个实体。
- **归档（= 删除，可恢复）**：`agent.json` 写 `archivedAt` → 列表与详情都不再返回它；**目录、会话、记录全部保留**（恢复 = 删掉该字段）。护栏：有会话运行中 → 409；非归档只剩 1 个 → 400 `last_agent`。

## 1.2 任务（现状，2026-10-19 用户拍板）

**任务 = 有目标、需落盘、可追溯的工作单元**（协议 §3.8）；现在实现的是**用户下达任务**（定时任务未实现，见 todo）。

- **工具**（Pi 工具，名字进白名单）：`lifeos_task_create`（建任务）/ `lifeos_task_list`（按编号列状态）/ `lifeos_task_enter`（接手已有）/ `lifeos_project_add` / `lifeos_project_remove` / `lifeos_project_list` / `lifeos_memory_search` / `lifeos_memory_record` / `lifeos_memory_delete` / **`lifeos_agent_list`**（列 Agent：id/name/description/archived）/ **`lifeos_ask_list`**（列自己与其他 Agent 的对话会话）/ **`lifeos_send`**（派活给另一个 Agent，立即返回）/ **`lifeos_delegate`**（多子任务派发 + 单次汇合，Task 0054）/ **`lifeos_session_read`**（只读对方会话，读它的最后回复）/ **`lifeos_session_attach`**（把一条已有会话挂到当前会话下面：写一条 manual 子边，子会话文件不动，幂等，Task 0005；**展示用挂载，不授予读权限** —— 读它的内容仍走 `lifeos_session_read`）/ **`lifeos_message_owner`**（T3 · 0062：给 owner 人实体留消息——单向、不跑模型、记未读；与 `lifeos_send` 分开）/ **`lifeos_feature_create` / `lifeos_feature_add_member` / `lifeos_feature_add_task`**（需求层写工具）；**绑定会话上下文**——agent 与 project 由会话自身推导，模型不用传。
  - **`lifeos_ask` 已于 2026-11-29 删除**（用户拍板）：阻塞式问答被 `send` + 完成回流 + `session_read` 取代（完成回流本身也已于 2026-12-04 改为工具回执，见上）。`grep -rn lifeos_ask src/` 只应剩历史注释。
- **与其他 Agent 对话（Task 0015）**：lane = `(发起方, 目标, 项目, 发起方 taskId)`。同一 Task 内复用一个会话、不同 Task 各自一条；默认接回该 lane 最近活跃那条，`newSession:true` 显式另开，`sessionId` 指定具体一条（**0081 · 2026-12-19 落地：显式 sessionId 只要求目标 agent 名下存在该会话**——存在性由 send ⑥ `sessionExists` 校验，peer 层不再做 lane 成员检查；lane 归组只约束 `kind:"new"` 新建。已知行为：显式投递会把该会话写入 lane memo，此后无 sessionId 的默认发送跟随落在同一会话——与「回执回到发起方会话」同一动机的两面，暂不改；触发条件 = 出现「无 sessionId 派活落到对方主会话」的实际实例再另立单）。**`send`（2026-11-30 起 · Task 0034 · C 阶段）**：六个必填参数 `agent` / `message` / `session{kind:"new"|"id"}` / `projectId` / `featureId` / `task{kind:"one"|"many"}`；校验链是**形状 → agent → project → feature → task（属该 feature 且 owner 是对端）→ session**。
  - 立即返回（不 await 整轮）。目标空闲 → 起跑；**目标在跑 → 进「Life OS 自己的会话队列」**（不是 Pi 的 followUp，见 `conversation.md` §15）。
  - **`lifeos_send`（2026-12-04 起 · Task 0051；receipt 参数 2026-12-13 起 · 工具-120/Task 0031）**：派活用七个参数（`agent` / `message` / `session{kind:"new"|"id"}` / `projectId` / `featureId` / `task` / **`receipt: "required"|"none"`**——必填，缺了报 invalid_request，不再允许「没说」被当成「没要求」）；**回执用 `session{kind:"back"}`**（只需要 `message`，其余参数不需要也不校验）。`receipt` 的值随 origin `expectsReceipt` 落盘并注入接收方身份段（`speakerSection`：required 写「完成后必须 back」；none/老 origin 写「不要求，正文另行要求仍以正文为准（OR 判定）」——两种情况都写，接收方才分得清「没要求」和「没说」）。命名纪律：`TurnOrigin.receipt` 已存在且含义是「这一轮是回执」（`isDeliveryTurnOf` 判定用），新字段不得撞它，用 `expectsReceipt`。
  - 立即返回（不 await 整轮）。目标空闲 → 起跑；**目标在跑 → 进「Life OS 自己的会话队列」**（不是 Pi 的 followUp，见 `conversation.md` §15）。
  - **回执（Task 0051 · 用户 2026-12-04 拍板）：删了自动唤醒** —— 完成/失败都**不再**自动叫醒发起方；执行者完成后自己调 `lifeos_send({kind:"back"})` 把回执投回派活方。地址随消息走：派活那一刻 `initiatorSessionId` 已随 `lifeos_turn_origin` 落盘在执行者会话里，back 用 `receiptRouteOf()`（纯函数，`src/receipt-route.ts`）从本会话 origin 流取**最后一条 kind:"agent"** 解析出目标 —— 模型全程不知道、也不需要知道派活方的 session id。send 的返回值即送达确认（已投递 / 已排队都算；目标在跑时进队列）。投递不经 lane（回执目标必然已存在，不新建、不写 scope、不重命名）。执行者忘了发 → R1-126 兜底（见下条）。
  - **回执正文由执行者自己组织**：back 的 message 就是执行者写的话（结论 + 去哪读详情）。
  - **忘了回 → 兜底（R1-126 · 2026-12-14）**：`receipt:"required"` 的派活开跑时落未清标识（`lifeos_pending_receipt`，执行者会话条目、追加式、随会话持久化——删会话 = 债消失）；执行者回合收尾 sweep（`runTurn` finally 内、`slot.release()` 前）发现没清 → 系统代发一条兜底（`receipt:true + via:"system"`，不带 callId；delegate 走 `settleDelegateChild` 汇合里如实标 failed）。三层保证见共享 workspace 规范 §9.3；查欠账用 `lifeos_receipts`（只读，state ∈ open/stale/settled 读侧派生）。实现：`src/receipt-ledger.ts`（纯函数）+ `agent-host.ts`（建标/finally sweep）+ `agent-tools.ts`（`flushPendingReceipts` 编排）。旧说法「忘了发回执 → 通知中心提醒」自本条起作废——兜底是发给派活方会话的回执，通知中心只是它的可查历史。
  - **origin.name 写发起方自己的名字**（0051 修正）：`send` 与 `back` 写 origin 时 `name` 都是发起方（`ctx.agentId` 那个 Agent）的名字；原来 send 写的是目标的名字，`speakerSection` 因此显示成目标。
  - **`lifeos_delegate`（2026-12-05 起 · Task 0054）：多子任务派发 + 单次汇合**。参数 `children: [{agent, message, projectId?, featureId?, taskId?}]`（≥1，featureId/taskId 成对可选）+ 顶层必填 `receipt: "required"|"none"`（工具-120：值广播到每条 child 的 origin `expectsReceipt`；`"none"` = 不要求 child 回执，child 不回执就没有汇合唤醒——派活方自己选的；核销/汇合代码不随它变）；每条 child **恒新会话**（并行隔离），校验/投递与 send 同一套函数（`resolvePeer` / `cwdOfProject` / `validateScope` / `dispatchPeerTurn`——投递双路径收在这一个 helper，send/back/delegate 三处共用）。
  - **delegate 账本**（`src/delegate-coordination.ts`）：一条 delegate = 一条 call（`dc-<rand>`，含 N 个 children，子 id `<delegateToolCallId>#<n>`），落 `projects/<pid>/state/delegate-calls.json`（运行数据，程序写；`writeTextAtomic` + 按项目串行锁，与 `state/notices/` 同族）。child 状态 `open/done/failed`；failed = 没派出去且不可当前重试（校验失败/环拒绝/投递彻底失败，原因如实）。
  - **单次汇合**：child 的 back 回执在 `deliverBackReceipt` 里按 origin.callId 精确配对（`applyChildVerdict`）——命中 delegate call 的 child **只核销不投递**；`openCallsForParent` 归零（全部终态，failed 也算终态）才向派活方**恰一次**汇合通知（`convergenceTextOf` 文本含全部 child 状态与回执原文；busy → 队列 / idle → 起跑）。汇合通知的 origin 是最后核销 child 的身份 + `via:"lifeos_delegate"`，**不带 `initiatorSessionId`**（对它 back 会得到 `no_initiator_session` 可行动报错）。重复回执幂等（不覆盖首次摘要、不二次汇合）。回执被账本消费后 child 的工具回执会告知「不要再单独发回执」。
  - **循环依赖（1 层）**：delegate 时若目标名下有 open call 派给发起方（目标正等发起方汇合）→ 拒并报错给人（`delegateSelfLoopOf`）；跨项目与 ≥3 节点环不覆盖（全图 BFS 是 todo）。**没有超时/budget 仲裁**（child 不回执 → call 永远 open，登记 todo）；汇合投递失败只 log.error + `settledAt` 缺席（第一版不重试，登记 todo）。
- **写操作闭环在共享实现里**（2026-10-20 架构修正）：`agents.ts`（创建/归档）与 `projects.ts`（绑定/移除）在写成功后广播 `agents_changed`，工具与 HTTP 两条入口自动生效——**不依赖调用方记得 notify**。事件总线在 `src/events.ts`、运行态在 `src/session-runtime.ts`，两者都不 import `agent-host`，因此 `agents/projects` 可以静态 import 而不是内联 `await import()`。
- **落点**：`agents/<id>/projects/<项目名>/tasks/<NNNN>-<标题>/`（**per-project 连续编号，中文标题允许**；目录平铺，日期写在 `task.md` 的 `日期：YYYY-MM-DD`，不建日期目录）。
- **默认 Task（协议 §6.1，2026-10-23 更新）**：每个 Agent × 项目一个，目录 `tasks/0001-default/`，类型 `daily`；新建会话与每次交互时 `ensureDailyShard` 取/建默认 Task 并确保当天的 `daily/<日期>.md` 存在；会话用自定义条目 `lifeos_active_task` 记录 `activeTaskId`（存 Task ID `NNNN`），普通会话共享默认 Task，不是绑定。
- **进入/接手 Task（2026-10-26 修正）**：切换只发生在对话里——Agent 用 `lifeos_task_create`（建即进入）或 `lifeos_task_enter`（接手已有）写会话的 `ACTIVE_TASK_ENTRY` 指针，下一轮装配生效；没有独立的 UI 切换命令，也没有 `PUT …/task` 端点（原先那条是自造的，已删）。
- **跨 Agent 建 Task（2026-12-09 收紧成一个入口 · Task 0001）**：只有 **`lifeos_task_create_other`** 能建到别人名下——`agent` 必填、不得是自己（写自己 → `invalid_request` 并指路 `lifeos_task_create`）。`lifeos_task_create` **只建自己的**：schema 里没有 `agent`，执行路径也**不读它**——Pi 的参数校验只按 schema 校验/coerce，**不剥掉未声明属性**（`pi-ai/utils/validation.js` 的 `validateToolArguments`），读 `params.agent` 就等于给全员档留一条隐藏入口。
  - **权限只看策略表**：`lifeos_task_create_other` 是 `admin` 档，可经 `lifeos_agent_grant` 授给任意 Agent（落在 `agent.json.tools.granted`）；**建 Task 路径不判管理员**——旧 `feature_forbidden` 判据与 `capabilities`/`feature-admin` 已随 Task 0072/0001 删除。守这件事的用例是 `test/task-cross-agent.test.mjs` 的 X-8（被授予的非管理员调得通）。
  - **同一判据一处实现（Task 0006）**：feature 三个写工具的执行期闸也只看「**持有该工具**」——`lifeos_feature_create`（跨 project）、`lifeos_feature_add_member`、`lifeos_feature_add_task`（登记别人的 task）各自判自己那件工具在不在有效集里。判据正文只有 `effectiveToolsOf`（`src/tool-policy.ts`，`isToolAdmin || tools.granted` 已在其中）；`src/agent-tools.ts` 的 `holdsTool(name)` 只是「读 `agent.json` + 调它 + `includes`」的适配器。`add_member` 的 `createdBy` 创建者宽限保留。守它的用例是 `test/feature-tools.test.mjs` 的 G 组：G-0（结构：工具体不再出现 `isToolAdmin(`）、G-1/G-3/G-5（被授予者调得通）、G-2/G-4/G-6（未授予仍拒、文案可行动）、G-7（宽限不回归）、G-8（管理员不变）。
  - **落点**：用**目标 Agent 的 `TaskContext`** 调同一个 `createTask`（目录 / 工作区 / 分支 / 项目 path / feature 登记全部取自 `ctx.agentId`），且**不切创建者自己的指针**（`details.entered=false`）。两个工具都是 `createTaskAs(targetAgent, input)` 的薄外壳——一条实现，身份是入参，不从参数里挑。
- **模板选择（选一份，不合并，协议 §3.7）**：`agents/<id>/projects/<pid>/task-types/<type>/` → `projects/<pid>/task-types/<type>/` → `interaction-harness/task-types/<type>/`。
- **`task.md` 是唯一状态源**（`ID: NNNN`、类型 daily/development/general、类别、状态、负责人、目标、必需文档、当前指针）+ **「本任务遵守」**（协议 · 类型规则 · 共享 workspace 规范 · 项目共享规范 · Agent × 项目规范 · 项目仓库 `AGENTS.md` 存在才写）。
- **类型 + 类别一起决定必需文档**（照 `task-types/<type>/template.json`，`TEMPLATE.md` 是给人读的说明；类型由目录声明、装配时按目录加载）：
  - `development`（开发/协作/结论）：`A` 改产品行为 → `01-background · 02-design · 03-phase · 04-plan · phases/`；`B` 改协作规范 → `01-background · 02-plan`；`C` 只出结论 → `01-background`；
  - `general`（**普通任务**：既不改产品行为也不改协作规范，只是把一件事管起来）：`G` → `01-background · 02-plan`（背景 + 步骤，保持简单；不建 `phases/`）。典型例子：资料整理、调研、外部沟通、一次性操作、环境维护等；改"怎么做"仍是 `development B`，改用户可观察行为仍是 `development A`。
  - 类别由类型的模板声明；类别与类型不匹配时直接拒绝。新类型 = 在 `task-types/` 下新建模板，不改代码。
- **列举 = 扫描 `tasks/` 读 `task.md`**（不维护索引文件）。

## 1.3 实体名册：`kind`（ai / human）（T1 · 0060）

`agents/<id>/agent.json` 里的**实体**分两类：`kind: "ai"`（助手，**缺省**）与 `kind: "human"`（人）。

- **`kind` 只在读侧缺省**：老文件没有这个字段，读时按 `ai`（`agentKindOf` 是唯一判据，只认字面 `"human"`）；**不向老文件补写**。
- **`listAgents()` 仍只返回 AI**：`GET /api/agents`、工作台、邀请码 scope、房间显示名等 8 个调用点行为不变；
  `listEntities()` 才是名册口径（ai + human）。
- **owner 的人实体**：`ensureOwnerEntity()`（幂等，放 `src/agents.ts`）——目录 `agents/{ownerId}/`，
  `agent.json` = `{schemaVersion:1, id, name: ownerUsername, kind:"human"}`。
  **0064 起补全与人同构的骨架**（`src/human-skeleton.ts`，**create-only**、不覆盖用户改动）：
  `identity.md`（**人版**：我是谁 + 我怎么用这个系统 + 我的责任——不是 AI 的"人格/协作边界"模板）、
  `flywheel.md`（"我用这个系统的经验"）、`specs/{AGENTS.md,index.json}`、`cases/AGENTS.md`、`memory/AGENTS.md`。
  `projects/` / 默认 Task 仍只在建会话时由 `createSession` 建（T2）；AI 实体的创建路径（`createAgent`）不变。
- **用户使用规范**：正文唯一来源 `src/user-norms.md`；`GET /help` 顶部一节 = 它（`src/help.ts` 把
  `user-norms.md` 与 `help.md` 拼接，**不复制正文**；构建复制两份到产物旁）。人版 `identity.md` 只做提要并指回 `/help`。
- **`GET /api/entities`**（owner-only，不进 `PRINCIPAL_SCOPED`）：调前 `ensureOwnerEntity()`，返回 `{items}`，
  每项与 `GET /api/agents` 同形状 + `kind`。`GET /api/agents` **一个字段都不改**（无 `kind`）。
- **人不能当 AI 用**：`validateScopes`（邀请码 `allowed`）与 `/api/guest/scopes` 走 `listAgents()` → 人的 id 查不到
  → 400 `invalid_request`（"Agent 不存在"）；`createGuestSession` 另有 `agentIsExternal` 双保险（人没有 `external` 字段）。
- **人实体不参与 AI 的生命周期判据**（同一 commit 收窄的三处自用点，绕过 `listAgents` 直读目录）：
  create 的"同名幂等"只比 AI；archive 的"只剩一个"只数 AI；归档 human 实体 → 400 `human_entity`。
  用例：`test/entities.test.mjs`（A1/A2/A3/A4/A5 + 影响面①②③）。
- **结构门禁**：`home:check`（`src/home-check.ts`）对 `kind:"human"` 的实体只查 `agent.json`（存在 + id 与目录一致），
  不再要求 `identity.md` / `AGENTS.md` / `tools/` / `memory/` / `projects/`（那些是 AI 模板；T2 再定人的形状）。

## 2 目录与文件（现状）

```
~/.lifeos/agents/<id>/
├─ agent.json     身份与默认值（唯一来源；name/description/kind 转一行先进 preamble）
├─ identity.md    身份正文 → 注入 prompt 的 preamble（排在 agent.json 那一行之后，一起包成 <lifeos_identity>）
├─ avatar/        图片头像（avatar.png|jpg|webp，0600；文件不存在 = 自动头像）
└─ projects/<pid>/  每个项目一份（Agent × 项目，协议 §4.2）：
```

**项目目录命名（2026-10-19 用户定）**：目录名 = 项目名（用户会直接翻文件系统，不能是 UUID）；`manifest.id` 与目录名一致；旧 uuid 目录在读取时**懒迁移**成可读名（`legacyId` 记住旧 pid，旧 `?project=<uuid>` URL 仍可反查）。

`agent.json` 字段（`src/server.ts`）：`schemaVersion` · `id` · `name` · `description` · `defaultProjectId` · `defaultSessionId` · `hiddenProjectIds` · `avatar?{kind,file,revision}` · `archivedAt?`（归档标记） · `external?{enabled}`（对外访问开关，见下）。

**`external`（场景一 M1）**：`enabled: true` 才允许这个 Agent 出现在邀请码的 `allowed` 里（`validateScopes`），
写入唯一实现是 `PUT /api/agents/:id/external`（`src/guest/routes.ts` → `writeAgent`），写成功广播 `agents_changed`。
缺省 = 没开。事实与 API 面见 `guest-access.md`。

- 头像：上传存 `avatar/avatar.<ext>`（dir 0700 / 文件 0600），`agent.json.avatar` 只存引用；reset 删目录与字段 → 回到按 id 推导的自动头像。
- 没有头像字段时，前端用 id 推导颜色 + 首字母（`frontend/src/agent-avatar.tsx`）。

## 3 项目（2026-10-20 起：全局身份 + Agent 绑定）

**项目 = 一个目录 + 一条全局身份**；Agent 通过"绑定"引用它。存储分三层：

| 层 | 位置 | 放什么 |
|---|---|---|
| **共享层** | `~/.lifeos/projects/<id>/project.json` |
| **Agent × 项目** | `~/.lifeos/agents/<id>/projects/<全局 id>/` |
| **用户工作区** | 用户自己的目录（如 `~/Code/my-project`）；`workspace` 例外 → `~/.lifeos` | 用户代码/文档；只当 cwd，**不写我们的数据进去** |

绑定目录的骨架由 `src/project-skeleton.ts` 的 `ensureAgentProjectLayer` 补齐（说明文字来自协议目录的 `skeleton/`）

### 3.1 全局项目注册表（2026-10-20 定，已实现）

- **同一个目录只有一个全局 id**：按 canonical path（解析符号链接）判重；同 path 幂等复用；
- 不同 path 同名 → `<name>-2`、`<name>-3`；
- **Agent 绑定目录名 = 全局 id**：`agents/<id>/projects/<全局 id>/`；旧绑定目录名不同时懒迁移（改名，会话文件跟着搬）；
- 身份：`project.json` 只在共享层（协议 §5.3）；绑定目录不写身份，绑定列表由目录派生；
- 记忆：**项目共享记忆**落 `~/.lifeos/projects/<全局 id>/memory/`；**agent 的项目记忆**落 `agents/<id>/projects/<全局 id>/memory/`；
- `workspace` 有两层：共享 workspace `~/.lifeos/projects/workspace/`（id=workspace，无 path，所有 Agent 共享）与每个 Agent 的默认项目 `agents/<id>/projects/workspace/`（Agent × 项目，结构与其他项目相同，没有添加项目时交互在这里进行）；

接口与语义（`src/projects.ts` + `src/project-registry.ts` + `src/server.ts`）：

| 动作 | 接口 | 事实 |
|---|---|---|
| 打开目录（添加项目） | `POST /api/agents/:id/projects {path}` | 校验目录 → 共享层按 path 幂等取 id（或新建 `projects/<id>/project.json`）→ 建 Agent × 项目骨架与默认 Task（0700）→ 从 `hiddenProjectIds` 摘除 |
| 列表 | `GET /api/agents/:id/projects` | 扫描 Agent 绑定目录 − `hiddenProjectIds`；显示名 = `basename(path)`；`workspace` 在前 |
| 项目概览（Task 0010） | `GET /api/agents/:id/projects/:pid/overview` | `{path\|null, isDefault, tasks:{total,running}, assets:{knowledge,cases,tools,specs}}`；tasks 与 `/tasks` 同一实现（`listTasks`）；assets 扫 `~/.lifeos/projects/<pid>/`（knowledge 递归 .md 除 AGENTS.md、cases 顶层 .md、tools/specs 顶层子目录，目录缺失=0）；**不含 sessions**——对话数用分组头行上同一份（api 2.10）；404 agent/project 与相邻路由同族 |
| 从列表移除（可逆） | `DELETE /api/agents/:id/projects/:pid` | 只写 `hiddenProjectIds`；**全局注册表、绑定目录、会话、记录全部保留**；再次打开同 path 即重新出现；`workspace` 不可移除（400） |

- **目录即项目**：绑定目录存在即可用；外部项目的 cwd = 共享层 `project.json` 的 `path`。
- 会话 cwd：`workspace` → `~/.lifeos`；外部项目 → 项目 `path`。**会话文件永远落家目录**（不写用户目录）。
- **共享身份、共享记忆、共享规范已可用**；多 Agent 共用的模板/资产（如项目级 task-types）仍只做了“项目/Agent 覆盖入口”，跨 Agent 同步未做——见 todo。

## 4 会话（现状）

- 落点：`agents/<id>/projects/<pid>/sessions/<时间戳>_<会话id>.jsonl`（Pi 格式，append-only；文件即事实）。
- 出厂预置一条默认会话（模板 JSONL）；显示名 = `session_info.name` ‖ 首条用户消息。
- 未落盘的会话（Pi 延迟落盘）只并入**有名字**的：首条消息发出时命名（`nameSessionFromFirstMessage`），此后即便回合失败也还在列表（C127）。点了“新建会话”但没发的会话只是前端草稿，**不进列表**（Task 0006，2026-10-29）。
- **人的会话（T2 · 0061）**：`kind:"human"` 的实体同样可以有会话（目录在 `agents/` 下该实体的 `projects/workspace` 里，sessions 子目录照旧），
  目录与 Task 骨架由既有 `createSession` 建，不另造存储。发消息走**同一个** `POST /api/agents/:id/sessions/:sessionId/messages`，
  但**透传**：只 `appendTurnOrigin({kind:"user"})` + `appendMessage(user)`（`src/human-session.ts` 的唯一实现），
  **不** `reserveTurn`/`runTurn`/`prompt` —— 没有 turn 事件、没有 running、没有 assistant、没有未读；
  响应 `201 {accepted:true, transport:"human", messageId, turnId}`（AI 路径仍是 `202 {accepted, images, turnId}`）。
  人的会话**只收文本**：`behavior` / `images` / 非 `user` 的 `origin` 一律 400 `invalid_request`。
  `/turns/last` 对恒回 `{turn:null}`（JSONL 对账把"user 后无 assistant"读成 `lost`，那是 AI 语义）。
  判据只有 `agentKindOf`（§1.3）；新会话/草稿规则与 AI 相同（首条消息才命名、才进列表）。
- **AI → 人的投递（T3 · 0062）**：唯一入口 `lifeos_message_owner {text}`（`src/human-session.ts` 的 `deliverToOwner`）。
  - **lane**：每个 Agent ↔ owner **一条**常设会话，坐标固定（owner 实体 × `workspace`）；归属 = 会话里的
    `lifeos_owner_lane {by: <agentId>}` custom entry（同 `lifeos_peer` 手法，不建第二份索引）；没有则 `createSession` + 写标记。
  - **写入**：复用 `appendHumanMessage`（origin = `{kind:"agent", …}`），**不跑模型**（不进 `dispatchToSession`）——
    无 turn/running/assistant；读侧 author 自然显示该 Agent。
  - **未读**：`recordDeliveryUnread(ownerId, sessionId, "workspace")` = 既有 `recordCompletion`（写 `session-views`）
    **+ 终端行补丁**（`unread` + `lastActivityAt`；只写存储不发事件的话，界面刷新前看不到未读）。
    清除仍走既有 `PUT /api/events/focus` → `markSessionViewed`（**不新增清未读端点**）。
  - **谁能发**：同实例 AI（`agentKindOf==="ai"`；工具 + 共享函数两层判）。guest 轮被 `tool-guard` 挡（`TOOL_SETS` 不含）。
  - **`resolvePeer` 拒人**：`lifeos_send` / `lifeos_delegate` 目标是人 → `human_target`（文案指路本工具）；
    只判 archived 时它们会给人实体建 lane 并 `runTurn`（T1 引入的真缺陷，T3 修）。
- 事件流（任务 0007，2026-10-25 起）：**一条全局流** `GET /api/events` 承载**所有 Agent** 的事件；每条带全局 `seq`、`agentId`（回合级事件）与 SSE `id`。投递分两级：**回合级**（`turn` / `done` / `error` / `agents_changed`）发给所有连接，保证后台 Agent 的完成/失败实时可见；**细节级**（`delta` / `thinking` / `tool_*` / `retrying` …）只发给**焦点连接**（`PUT /api/events/focus` 上报的 agentId+sessionId），非焦点会话的 token 不占用连接与界面。**连接先发 snapshot**（`connectionId`、基线 `seq`、跨 Agent 的 `running`（带 turnId）、服务端 `unread`、回合账本），快照与订阅在同一个同步块里生成，之后只推快照之后的事件；**过载即断线**（每连接发送积压超过 512KB → 关闭，客户端重连拿新快照，绝不静默丢事件）；10 秒具名 `ping` 心跳（客户端 25 秒无任何帧即判陈旧并重连，C124）。运行态与未读都是服务端事实（`session-runtime.ts` / `session-views.ts`，未读持久化到 `state/session-views.json`）。实现：`src/events.ts`（总线）、`src/bounded-sink.ts`（有界发送）、`frontend/src/event-router.ts`（分流纯函数）。**事件名全集与语义的唯一事实源 = `conversation.md`**（映射实现在 `src/stream-events.ts`）；接口设计约束见 `specs/code/api/`。
- **一行 = `SessionRow`（Task 0005，2026-11-03）**：会话列表的每一行由后端一次给出，不再是"HTTP 层各拼一份"。唯一实现在 `src/session-rows.ts` 的 `sessionRowsOf()`；四个端点（`/agents/:id/sessions`、`/projects/:pid/sessions`、`/agents/:id/rows`、`/projects/:pid/rows`）共用同一个 `rowsOf()` helper —— **一个形状一处实现**。字段与来源：`agentId`（**属主 Agent**，不是 peer —— 前端拿它拼 `GET /api/agents/{agentId}/sessions/{id}` 打开一行；跨 Agent 子行填的是**子会话的** agent，不带它那些行就「看得见、点不开」，reviewer 第 5 轮 P0）· `title{raw,display}`（raw=`session_info.name`，display 复用 `src/session-title.ts` 的 `shortTitleOf`）· `project{id,name,icon?}`（`name` 以 `project.json` 为准，**不是 `basename(path)`**）· `task{id,title,status,type,featureId,featureTitle?,groupId?}|null`（一次 `listTasks` 建映射；指针指向不存在的 Task → `null`，不编标题；`featureId` 三个来源按优先级：会话自己的 `lifeos_active_scope.featureId` → Task 目录所属 feature → `f-default`；`featureTitle` = 该 feature 共享层 `feature.json` 的 `title`，**按 (projectId, featureId) 每次组装只读一次**（22 条同 feature 不读 22 次），读不到/标题为空 → **缺席**（前端回落 id，不编名字），`f-default` 恒缺席（显示名是前端常量「默认」，`src/feature.ts` 的 `readFeatureTitle`）；`groupId`（0006c4）= 该 Task 文档目录 `group.json` 的 `groupId`（`src/group.ts` 的 `readTaskGroupId`，**事实源、不读索引**；无组/损坏/读失败 → **缺席**（不落键，不是空串/null）；本趟行组装按 task 去重只读一次 `group.json`，不是跨请求缓存；切 Task 的 `row.patch.task` 同形带 `groupId`，`setSessionTask` 经同一 helper））· `peer{...}|null` · `counts{user,assistant,toolResult,system,total}`（四项分项；`total` 是**消息条目数**，不是"聊了几轮"）· `time{createdAt,firstMessageAt?,lastMessageAt?,lastActivityAt,fileModifiedAt}`（**排序用 `lastActivityAt`，`fileModifiedAt` 禁止用于显示与排序**——实测 mtime 比真实活动晚 4 天）· `parentSessionId?`（Task 0005 · P1-2：被派活开出来的会话指向派活方。判据 = **第 1 轮的 origin**，且必须 `kind:"agent"`、`receipt!==true`、`initiatorSessionId` 非空；第 1 轮是 user → 无父。取"最后一条非回执 origin"实测在 309 个真实会话里造出 **2 个真环**，取第 1 轮 → 0 环） · `unreachable?`（Task 0005 · 跨 Agent 子树：边在、子会话取不到时的一句话原因 —— 降级行要显示，不隐藏不报错） · `activity{state,running?,unread?,failure?}` · `isDefault` · `entityKind?{ai|human}`（T2 · 0061：属主实体种类，服务端恒下发——人实体不在 `listAgents()` 里，UI 拿它区分；判据 `agentKindOf`，见 §1.3）。**房间会话不在列表里**（R1-B4，2026-12-13）：带 `lifeos_room` custom entry 的 agent_session（房间首跑建的，常量在 `src/rooms/session-entry.ts`）在**取数处**被 `ordinarySessionsOf()` 滤掉——`loadProjectRows` 全量分支（四个列表端点 + `/groups` + `/tasks`）与 `dayIndex`（日历）共用这一个过滤实现；ids 精确取与 `child-link-backfill` **不滤**（点名语义/事实层完整）；未落盘窗口由 `pendingSessions` 从内存 sessionManager 读同一标记。数据保留，R4 房间视图按 id 取。**访客会话同样不在列表/分组里**（D10，2026-12-14；R2.2-136）：归属登记在 `guest_sessions` 索引，集合由 `guestOwnedSessionIds()`（`src/guest/session-ids.ts`）查表给出；**`loadProjectRows` 全量分支默认自动取**（`options.guestOwnedSessionIds ?? guestOwnedSessionIds()`），显式传参只剩覆盖用途——`sessionsByTask()` 曾因传 `{}` 漏传让访客会话泄进 Task 分组树（用户实机：「又在访客下面显示，又在项目下面显示」）。为什么集合独立成模块：`session-rows` 不能反向 import `guest/sessions.ts`（后者顶层 import session-rows，成环）；`session-ids.ts` 只依赖 `guest/db.ts`，两条箭头不相交。访客会话天然挂默认 task（`createSession` 落 f-default + 默认 task 指针），所以漏传的可见形态是「出现在默认 Task 分组」；ids 精确取与 `child-link-backfill` 不滤访客（点名语义/事实层完整），访客视图走 ids 分支不受影响。
- **跨 Agent 子会话也在同一份列表里**（Task 0005 · 2026-12-08）：`rowsOf` 调的是 `sessionRowsWithChildren()`——先 `sessionRowsOf` 组本列表行，再读这些会话**自己登记的**子边，对"不在本列表里的"按 Agent 分组再调一次 `sessionRowsOf(..., { ids })`（行组装仍只有一处）。四条护栏：①边=授权（只认父会话显式登记的，不扫全库找"谁认我当父"）；②行组装一处实现；③对别的 Agent 只读指定 sessionId 的文件（`findSessionFile` 按 mtime 选主文件）；④不可达是可显示结局。同 Agent 的边不重复组装（否则一条会话渲染两份）。
- **会话列表的树与折叠**（Task 0006 / 0008，2026-12-08）：
  - **树**：`frontend/src/api/session-tree.ts` 的 `treeOf()` 把扁平行排成深度优先序（父指针 `parentSessionId` 由行对象给出）；孤儿/环/不可达三条兜底，**行数守恒**（任何输入都不丢会话）。`blocksOf()` 切成「根 + 全部后代」一块，**分桶发生在树之后**——整棵树落在根所属的日期桶里，不被拆散。
  - **折叠是纯视图态**：`subtreeCountsOf()` 给每行整棵子树条数（按 DFS 序 + `depth` 结构数，**不沿 `childIds` 递归**——环被断开的边会让它指向已输出的节点）；`visibleRowsOf()` 折叠一行时跳过其后连续 `depth > 该行` 的行（孙一起隐藏）。`treeOf` / `blocksOf` / 分桶输出一字不改，只在渲染时过滤。
  - **状态**：默认折叠（有子树就折）；展开记忆存 `localStorage["lifeos.treeExpanded"]`（只记展开过的 sessionId，坏 JSON/非数组 → 空集、不抛），实现 `frontend/src/api/session-tree-fold.ts`。日期桶计数不随折叠变（它数的是“这个桶有多少会话”）。
  - **选中自动展开**（D7）：`ancestorsOf()` / `withAncestorsExpanded()`（`session-tree.ts`）沿 `parentSessionId` 取祖先链（环/孤儿安全）并入展开集合；`App` 的 effect 依赖 `[sessionId, 祖先链键]`、**不依赖 groups**（避免列表刷新/流式补丁把用户手动折起的分支反复弹开）。手动折叠在重新选中该分支前保留。
  - **UI**：`SessionTreeToggle`（箭头 + 整棵子树条数，`aria-expanded` + 数量化 label）放在 `Row` 的 **`leading` 行首槽**（用户 2026-12-08 拍板：行首；折叠是树导航语义，不放行尾）：主点击区**之前**、与主点击区是**兄弟**（不嵌 `role=button`）；槽宽固定 `ROW_LEADING_WIDTH`（`design/layout.ts`，48：实测 1/2/3 位内容宽 33.0/40.3/47.0），**叶子行传等宽空占位** → 所有标题左缘对齐。点击只切换折叠、**不打开会话**（门禁断言零会话读请求）。
  - **门禁**：`pnpm test`（纯函数 40 条，含 6 条活性）+ `pnpm test:tree`（浏览器 47 条：默认折叠 / 逐层展开 / 折叠中层 / 折叠根 / 记忆 reload / 坏 JSON / 不误触 / 键盘 / 行首对齐 / 祖先自动展开）。
- **指针代际**（Task 0005 · P1-1）：会话文件里可能有两代作用域指针 —— 旧 `lifeos_active_task`（只有 taskId）与新 `lifeos_active_scope`（projectId+featureId+taskId，一条原子写）。读侧**按代际合并**（新优先、旧兼容回落），**不是**"谁后写谁赢"：两者是同一个事实的两代，按行号先后排会把"新会话里残留一条旧条目"判错。`sessionsByTask()`（`/tasks` 的分组）消费同一个 `activeTaskId`，两处同源。
- **四态是会话行状态的唯一投影**（`src/row-activity.ts` 的 `rowActivityOf()`，**零依赖、前后端共用**）：`running > failure > unread > idle` 互斥，优先级只在这一处。**它管的是"一行显示哪个信号"**，不参与聚合计数（见下条）。
- **助手行 / 项目行的三个计数**（2026-11-04 最终定稿）：`正在跑` / `已完成待看` / `失败待看`，**两个终态都看已读**（未读只有一种概念，结果有两种，规则完全相同） —— 徽标回答「发生过什么」，不回答「我看没看」。徽标回答「有几件事要你看」，与会话行的点永远同步：点进去了，点和数字一起减。曾有中间版本把两者拆成两套规则（点看已读、数字不看），结果"点进去红点消失但数字还在"，用户找不到失败 —— 同一个事实不能给两套规则。服务端 `aggregateStatus()`（`src/agent-host.ts`）直接数终态索引，**不经过四态**：四态是互斥选择，三个计数是独立维度，且"正常结束"在四态里不存在（已读的完成归 `idle`，与"从没跑过"无法区分）。结果挂 SSE 快照的 `aggregate` 字段（`unreadDone` / `unreadError`）；前端 `status-map.ts` 只读数字 + 用会话行替换 `running`（此刻事实），两个未读数一律信服务端。
- **`/tasks` 的会话分组**（Task 0005 · P6）：`sessionsByTask()` 一次扫描按 taskId 分组，与行对象同源；旧 `sessionsOfTask()` 已删（它是 N×全扫，实测 4 个 Task 80.6ms → 18.3ms）。**分组看指针、展示看解析**：指针指向不存在的 Task 时，分组照样归位（不丢会话），行对象的 `task` 给 `null`（不编标题）。
- **会话 cwd 由它所属项目决定**（`cwdOfSession()`）：`workspace` → `~/.lifeos`；外部项目 → `project.json.path`。**与后端进程从哪个目录启动无关**（曾经用 `process.cwd()`，恢复旧会话时工具作用域会跑偏到后端启动目录）。
- **会话能力**：`abort()` 打断 · `compact()` 压缩上下文 · `setModel()` 会话级切模型（写 `model_change`，不动全局默认）· `setThinkingLevel()` 思考级别 · **切换 Task/feature**（写 `lifeos_active_scope` 一条指针，下一轮重新装配）。
  - **`steer()` / `followUp()` 已废弃**（2026-11-30）：运行中发的消息进 **Life OS 自己的会话队列**（`conversation.md` §15）。原因是 Pi 那两个是 `string[]` —— 没有 id、不能单条改/删/调序、重启就丢，而产品要的是「多条排队 + 单条改删调序 + 刷新可见 + 来源标注」。
  - **不存在「插话」这个概念**（用户 2026-11-30）：动作只有两个 —— **发消息**（在跑就排队）与 **打断**（abort）。（注意：Task 切换不是 Pi 原生 API，属于 Life OS 的会话上下文）
- **前端交互**（对照基线：Pi CLI / Pi Web，2026-10-19）：交互事实（断/插话/心跳/斜杠面板/历史浏览）的唯一事实源 = `knowledge/design/chat.md` 与 `knowledge/architecture/conversation.md`；本文件不重复。代码条文：前端键序契约 = `specs/code/frontend/` 2.5、判丢心跳 = 2.9。
- **失败与状态可见**（2026-10-19 起，2026-10-20 与用户对齐归属）：**进度与失败属于"这一轮"→ 显示在左侧**；失败原因在 assistant 侧显示"归类文案 + 原始错误小字"（`src/failure.ts` 分类）；**「重新发送」属于用户消息**（动作挂在被重发的那条消息上），不放在失败提示旁。左侧本轮槽的阶段、计时与失败归属见 `.lifeos/projects/lifeos/knowledge/design/chat.md` §3.3（设计出发点 + 哪一步显示什么）。失败原因与重试信息全部来自 Pi（`stopReason` / `errorMessage` / `auto_retry_start`），不自造文案。
- **发言权只看"这一轮是否在跑"**（2026-11-07，Task 0014）：`sessionBusyOf()`（`src/agent-host.ts`）是唯一判定，= 已受理未开跑的占位（`startingTurns`）∪ `isRunning`。**与会话来源无关**——普通会话与 Agent↔Agent 会话同一条规则。忙时 `POST …/messages`（不带 `behavior`）→ `409 session_running`（message 给三种出口：等它跑完 / 回车插话 / 停止打断）；带 `behavior=steer|followUp` → 202。打断（`/abort`）从不被这条规则拦。**为什么拆开占位与执行**：`runTurn` 开头有两个 `await`（分片、项目解析），只查 `isRunning` 会留出"两个请求都通过"的窗口；且 HTTP 要立刻拿到 202/409 判决，不能等整轮结束（实测 `await runTurn()` 会让请求 300s 超时）。**已删除**：`409 peer_conversation_readonly`（Task 0013 · M1 的"对端会话永久只读"，理由关并发、结论却是永久只读，且普通会话根本没守卫）。
- **每一轮都有发起方（`lifeos_turn_origin`）**（2026-11-07，Task 0014；第五型 `schedule` 见 f-97foptuixy5f · T1，2026-12-16）：每轮开跑前写一条 plain custom 条目，五种：`{kind:"user"}` | `{kind:"guest", userId, inviteId, username?, turnId?}` | `{kind:"agent", agentId, name?, via?, …}` | `{kind:"batch", origins[]}` | `{kind:"schedule", agentId, scheduleId, itemId, task{projectId,featureId,taskId}, seq}`（定时任务轮，**只由服务端 runner 构造**，HTTP `parseOriginInput` 不收——外部不能伪造「定时任务发起」；`parseOrigin` 缺任一字段/坏类型 → `undefined`，**绝不回落成 user**）。对外投影两处：`author`（`src/message-author.ts`：schedule → `{kind:"schedule", id:scheduleId, name:"定时任务 <itemId>"}`，否则前端 author 优先路径回落成「我」）与 `originLabel`（batch/队列合并的作者行：`定时任务 <itemId>`）；`via` 是 `lifeos_send` / `lifeos_delegate`（Task 0054；`lifeos_ask` 是**历史值** —— 该工具已于 2026-11-29 删除，但老会话的 origin 里仍可能写着它，读侧照原样透出，不改写历史）。plain custom **立即落盘**（`session-manager.ts:1191`）、**不进模型上下文**（`sessionEntryToContextMessages` 对 plain custom 返回 `[]`）、**不进界面消息与 counts**（不是 message）。读侧 `messagesOf()` 按条目顺序配对：记住最近一条 origin，**紧接的那条 user 消息**取它作 `speaker`，用完即清（一条 origin 只用一次）；老会话无 origin → 回落 `{kind:"user"}`，不猜。模型侧另走系统提示 `sections.lifeos_current_speaker`（`src/assembly.ts`，每轮从最新 origin 重算，不把上一轮身份漏到下一轮）——**为什么不用 `custom_message` 承载身份**：`convertToLlm` 会把它降级成 `user` 角色（`core/messages.ts:162`），等于正文前多一条假消息。
- **回执不冒充、不投递**（历史脉络：2026-11-07 Task 0014 的登记表 `bindPendingPeerTurn`/`notifyPeerTurnFinished` 已在阶段 C 删除；2026-12-04 Task 0051 把自动回流也删了）：现在回执只由执行者调 `lifeos_send({kind:"back"})` 发出 —— 不存在"自动投递被插话冒充"的问题（没有自动投递）；地址解析只认本会话 origin 流里最后一条 kind:"agent"，用户插话轮（kind:"user"）不改变派活地址。
- **深链接**（`?agent&project&session`）：URL 指定项目时**只在该项目里选会话**，不拿别的项目"记住的会话"顶上（2026-10-19 实测：`?project=<空项目>` 被 workspace 会话顶掉）。
- **失败归因（2026-10-20 用户点名）**：种类全集（九类）与界面文案 1:1 对照的唯一事实源 = `src/failure.ts` + `conversation.md`；接口约束见 `specs/code/api/`（2.4：映射与文案两侧互为断言）。
- **工具块状态**：`running` 只在"这一轮还在跑"时成立（`frontend/src/tool-state.ts`）；这一轮已结束但没拿到结果 = `missing`，显示**未完成**（不转圈）。工具结果**只按 `toolCallId` 精确配对**（曾用"最后一个没有结果的调用"兜底，导致同一条消息里两个调用的结果互串，`ls` 永远"执行中"）。
- 模型选择：**有效默认** = `agents/<id>/projects/workspace/config.json`（Agent 个人）→ `config/settings.json`（系统）→ `config/models.json` **清单第一项**（Life OS 隐式默认，与 Agent 配置弹窗 fallback 同源）→ 清单为空才 Pi 回落；`GET /api/agents/:id/config` 返回 `config/effective/source`，顶部显示与新会话创建共用这一个裁决；**恢复旧会话不传 model**（尊重会话里的 `model_change`）。新建会话的模型与来源会打一行日志 `[assembly] 新建会话 … · 模型 <provider>/<id>（来源 …）`，排查"怎么用了这个模型"先看它。
- **实际模型必须等于期望模型**（2026-11-03，Task 0017 / C162）：期望 = 用户 `/model` 覆盖值，否则 = Agent 默认。四条路径都要校验 `session.model === expected`（新建 / 恢复 / 发送 / 切模型）：不等就切回，切不回就**报错**（说出缺哪个环境变量），绝不允许"界面写 A、实际跑 B"。**根因提醒**：`decideRestoreModel` 比较的是「文件里的 `model_change`」与「Agent 默认」两个**记录值**，两者相同就判 `keep` —— 判 `keep` 只意味着"不需要主动跟随默认"，**不意味着实际模型是对的**，校验是调用方的责任（`test/model-follow.test.mjs` 有两条回归锁定这一点）。凭据预检必须用**实时** `checkAuth()`（每次现读 `process.env`，实测 0.008ms），不能用 `hasConfiguredAuth()`（`ModelRuntime.snapshot` 缓存，写 env 后仍返回 `false`）。
- **会话级切换**（`/model` `/thinking`，走 Pi `setModel` / `setThinkingLevel`）：只改当前会话（Pi 写 `model_change`），不动 Agent 默认、不动全局；`setModel` 会校验 provider 是否配了 key，失败原因（如 `No API key for …`）原样显示，不吞成"切换失败"。
- **思考级别与模型同规则**（2026-10-24）：没对本会话用过 `/thinking` → 跟随 Agent 默认（`defaultThinkingLevel`）；用过 → 保留会话覆盖。覆盖判定用显式自定义条目 `lifeos_thinking_override`（`setSessionThinking` 写入），不靠值猜；恢复会话与新默认保存都会同步未覆盖且不在跑的会话（`applyAgentDefaultThinking`）。
- **顶部模型显示规则**（2026-11-03 改，Task 0017 / C162）：**恒显示实际运行的模型**（后端 `sessionMeta().model`）。旧规则是"没 `/model` 覆盖 → 显示有效默认"，它造成了一次真实事故：amr-link 缺凭据时 Pi 把实际模型换成了 deepseek-v4-pro，而顶部因为 `modelOverridden === false` 仍显示 amr-link —— **界面替 bug 打了掩护，用户直到对方欠费才发现请求打到了别处**。语义现在是硬的：顶部 = 我发的请求实际打到哪，不一致时该被看见。新建会话还没有 `meta` 时用 Agent 默认（那时还没有"实际"）。判定覆盖用**显式标记**（Pi 自定义条目 `lifeos_model_override`，不参与模型上下文），不靠"值相等"猜。**实现**：`src/model-follow.ts` 做判定（纯函数、穷举测试）；只认 `/model` 写的显式覆盖标记（早期 `legacy:true` 标记一律忽略）；没有标记 → 一律跟随当前有效默认。保存默认 → `applyAgentDefaultModel` 同步未覆盖且**不在跑**的打开中会话 + 广播 `agents_changed`（前端刷新有效默认与 meta）；**打开/重开**会话时若未覆盖且模型不是默认 → 跟随。
- **一轮的路径**（失败归属的骨架）：① 前端发送（本地插入用户消息 + 左侧本轮占位）→ ② 新建会话（仅无会话）→ ③ 后端受理（202，`void runTurn`）→ ④ 后端开跑（登记 running、订阅 Pi 事件）→ ⑤ Pi 模型循环（思考/文本/工具调用与结果，临时错误自动重试）→ ⑥ 收尾（`done`，或抛错 → `error` 带归类）→ ⑦ 前端重读会话（文件是事实源）。哪一步失败，左侧就写哪一步；具体显示映射见 `.lifeos/projects/lifeos/knowledge/design/chat.md` §3.3。

## 5 装配（方案 E，2026-10-18 定稿，现状）

`src/agent-host.ts` 的 `createHostedSession()`（配 `src/assembly.ts`）显式传：

- `agentDir = ~/.lifeos/config`（Pi 由此读 `models.json` / `auth.json`）；
- `modelRuntime`（读 `config/models.json` + `config/auth.json`）、`settingsManager`（读 `config/settings.json`）；
- `resourceLoader`（装**内联 extension**，不落用户目录）；
- `tools` = Pi 注册的 8 个内置工具（`read/bash/edit/write/grep/find/ls/powershell`，显式声明，不随隐式默认漂移）。

系统提示注入（`createLifeOsPromptExtension`，在 `before_agent_start` 修改 `systemPromptOptions`）：

| 区 | 内容 |
|---|---|
| `preamble` | `agent.json` 的 `name`/`description`/`kind` 一行（`你是 <name>（id: <id>；AI Agent|用户实体）。<description>`，Task 0004 · S1）+ **「你参与的小组」段**（Task 0004 · S2：`listMyGroups` 读索引、`resolveTaskDocDir` 还原路径，一行 `- <groupId> @ group.json 相对路径`，**不含成员**；无组/分片缺失或损坏→整段不出现）+ `identity.md`（一起包 `<lifeos_identity>`）→ **替换** Pi 默认的"编码 agent"前言；`agent.json` 缺失/缺 name → 该行跳过 + warn，不阻断装配 |
| `lifeos_interaction_harness` | 协议正文 · 协议目录说明 · **规范层**（Agent 本身 → 共享 workspace → **Agent 默认 workspace** → 共享项目 → **feature** → Agent × 项目 → Task，逐层追加；完整口径见协议 §4.3；`specRoots` 在 `src/assembly.ts`，2026-12-23 补了「Agent 默认 workspace」）· **当前 Task 的 `AGENTS.md` 与 `task.md`** 与类型规则（`task-types/<类型>/AGENTS.md`，只有指针指向的那一个）· **说明文件索引**（只列位置与内容，不注入正文）· 项目仓库 `AGENTS.md`（外部项目）。记忆规则并入协议 §3.11，不再单独注入 |
| `lifeos_current_speaker` | 本轮发起方身份（Task 0014）：每轮从最新 `lifeos_turn_origin` 重算；Agent 轮带任务归属（Task 0052）：back 回执透传执行者当时的 `initiatorTaskId`，显示「· 回执自 task NNNN」，缺省不显示不猜；派活轮（Agent 轮且非回执）带回执要求（工具-120 · Task 0031）：`expectsReceipt` 为 required 写「完成后必须 back」，none/老 origin 写「不要求 + OR 判定」——两种情况都写，回执轮（`receipt:true`）不写；**定时任务轮（`kind:"schedule"`，T1）**写「本轮由定时任务触发……不是用户本人、也不是 Agent 派活；不要向发起方发回执（没有回执地址）；按消息里给出的 schedules.md 执行」，不渲染任何回执要求句与「另一个 Agent」措辞 |
| `tools` / `rules` | Pi 默认渲染结果**原样回填**（不手写，自动跟随 Pi 更新）；`<docs>` 有意舍弃 |

实测（2026-10-18，真实家 + 真实一轮的落盘 system 条目）：sections = `preamble(identity) · skills · cwd · tools · rules · lifeos_interaction_harness`。

**`lifeos_rooms` 段已删**（2026-12-07 · Task 0005 · Part A）：房间这一层停用，`src/room.ts` / `room-routes.ts` / `room-messages.ts` / `room-mention.ts` / `room-rows.ts` / `assembly-rooms.ts` 六个模块与八个 `lifeos_room_*` 工具全部删除。通用能力先抽出再删：投递链 → `src/session-dispatch.ts`，`parseMention` → `src/mention.ts`。
**Pi 的上下文文件读取已显式关闭**（`createHostedResourceLoader({ noContextFiles: true })`，2026-10-18 用户定）：Pi 默认会把 cwd **及其所有父目录**的 `AGENTS.md`/`CLAUDE.md` 读进 `<project_context>` 区——「向上继承父目录规范」不是我们的设计。项目规范只走我们自己的通道（写进 harness 区，标题里标了来源，可反查）：
  ① `agents/<id>/projects/<pid>/AGENTS.md`＝**Agent 私有约定**（这个 Agent 对这个项目的规定）；
  ② `<项目目录>/AGENTS.md`＝**项目公共约定**（外部项目才读，**只读项目目录自己这一份，不继承父目录**）。
  ③ `specs/`＝**规范层**：`src/assembly.ts` 读 `specs/index.json`，按共享 workspace → **Agent 默认 workspace**（`agents/<id>/projects/workspace/specs`，仅 `pid ≠ workspace`）→ 共享项目 → **feature** → Agent × 项目 → Task 顺序追加（完整口径见协议 §4.3；2026-12-23 补 Agent 默认 workspace 与 feature 两层）；只加载当前项目可见的层，不覆盖，同一份正文只加载一次。
  **2026-12-23（Task 0008）补**：此前 `specRoots` 缺「Agent 默认 workspace」这一层，于是协议 §4.4 说「Agent 跨项目的经验也放在这里」的位置**装配不读**——写在 `agents/<id>/projects/workspace/specs/` 的规范只在 `pid=workspace` 的会话里生效。现已补上（`pid=workspace` 时不加：与「Agent × 项目 workspace」同目录，靠 `seenSpecs` 去重也只出现一次）。

注意（事实）：注入发生在**每次 run 开始时**；run 结束后 `session.systemPrompt` getter 回落到默认基准——要查"那一轮到底注入了什么"，看会话 JSONL 的 system 条目。

## 5.5 Pi SDK 版本与依赖面（0066 · 2026-12-17）

- **版本**：`@earendil-works/pi-{ai,agent-core,coding-agent}` 都是 **1.10.0**（1.6.0 → 1.10.0）。
  Pi 以 npm 依赖引入，不是 submodule、没有 fork；需要的行为差异由我们自己的包装层实现。
- **依赖面探针**：`test/pi-api-surface.test.mjs` 把我们用到的 Pi 面逐条断言存在——
  导出（`createAgentSession` / `SessionManager` / `SettingsManager` / `ModelRuntime` / `DefaultResourceLoader` /
  `sessionEntryToContextMessages` / `defineTool`）、扩展钩子（`tool_call` / `before_agent_start` /
  `setActiveTools` / `getAllTools`，d.ts 文本 + 我们的扩展能在假 pi 上注册）、会话 API
  （`appendCustomEntry` / `getBranch` / `appendMessage` / `open`）、**`createBashTool` + `spawnHook` 真被执行**
  （按上游 `examples/extensions/bash-spawn-hook.ts` 的用法），以及**默认工具仍是 8 个内置**
  （`ToolName` 联合 + 8 个构造器；`codemode` / MCP 是可选扩展工厂，不是默认工具）。
  **下次升级断了会先在这里红**，而不是运行时静默失去能力。
- **`SessionManager.open` 的落点（1.8.0 breaking 已核）**：1.8.0 起不传 `sessionDir` 时新会话落到会话 cwd 的默认目录；
  我们的三个调用点（`agent-host.ts` 的恢复/改名、`child-link-backfill.ts`）**都显式传 `found.dir`**，
  所以落点与升级前一致（探针用"open(file, dirA, cwdB) 后 newSession 落在 dirA"锁住）。
- **spawnHook 仍在**：`BashToolOptions.spawnHook`（`BashSpawnContext → BashSpawnContext`）+ `commandPrefix`；
  被删的只是上游 `examples/extensions/sandbox/` 示例，不是 API——P2 的沙箱方案仍可建在它上面。
- **接受的行为变化（1.8+，2026-12-17 登记）**：`sessions/` 目录**延迟创建**——建会话（还没发消息）时不再建目录，
  首条消息写入会话文件时才创建。我们所有「扫目录」的读路径都 `.catch(() => [])`（`scanProject` / `findSessionFile` /
  `attachment-references` / `child-link-backfill`），所以列表与详情不受影响；草稿本来就在内存里（`pendingSessions`）。
  影响面只有一处测试假设（`test/api.test.mjs` 曾把「目录必然存在」写进断言），已改为断言「草稿不落盘 + 列表仍可读」。

## 6 配置（现状）

- **模型清单与 Pi CLI 共用同一份**（2026-10-19 用户定）：`config/models.json` 内容与 `~/.pi/agent/models.json` 保持一致（当前 6 个 provider / 20 个模型）。**同步用复制，不要用软链**——实测软链会让 Pi 的 `ModelRuntime` 读不到 provider（`getModel` 落空）。
- 只有 `models.json` 同步；`settings.json`（Pi CLI 的默认模型）**不自动复制**——它的默认可能指向本机 local 端点，端点没开时新 Agent 会失败。要换默认模型：在 Agent 配置里选（个人配置优先），或自己加 `config/settings.json`；两者都不存在时，`models.json` 清单第一项是隐式默认（与 Agent 配置弹窗 fallback 一致）。
- **只有一个配置目录** `~/.lifeos/config/`（= Pi 的 `agentDir`）：`models.json`（provider/模型/密钥）· `auth.json` · `models-store.json` · `settings.json?` · `file-roots.json`（文件浏览器的根白名单）。
- Agent 个人模型默认：`agents/<id>/projects/workspace/config.json`。
- 环境变量只有 `LIFEOS_HOME`（读配置前告诉进程"家在哪"，测试与部署用；其余一律走配置文件）。

## 7 前端怎么选中（现状）

URL 三键 `?agent=&project=&session=`；缺省回落到上次选择 → 第一个 Agent/项目/会话。

- **状态映射**（任务 0008；2026-11-04 改为服务端聚合）：服务端存会话级事实（运行注册表、`session-views` 的未读与**终态** `lastState`/`failureKind`，均带 `agentId`/`projectId`），`aggregateStatus()` 算成 `{agentId, projectId, running, completed, failed}` 挂进 SSE 快照 —— **前端不自己数四态**（那会重写一遍优先级，C163）。前端 `status-map.ts` 只做"读数字 + 用会话行的运行态替换 running"。终态落盘，所以刷新/断线重连后计数不丢。`deleteSession` 清索引**并推 `{removed:true}` 补丁**，否则别的标签页数字不减。未读记录的 `projectId` 在启动时回填，孤儿记录清理。
