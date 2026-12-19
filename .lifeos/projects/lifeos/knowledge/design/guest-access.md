# 访客入口（`/g/<code>`）与设置 · 对外/访客

> 角色：页面文档　状态：现行（2026-12-09 · 场景一 M1）
> 上游：`15-scenario1-contract.md`（契约，冻结）· `17-frontend-M1-taskbook.md`（本次范围）
> 代码：`frontend/src/views/guest-portal.tsx`（访客页）、`views/guest-admin.tsx`（设置分区）、
> `api/guest.ts`（唯一调用面）、`api/guest-mock.ts`（后端未就绪时的本地实现）

## 背景与意图

主人想把某个 Agent 开放给**一个人**（不是公开互联网）：给他一个链接，他注册后能只读对话。
这里有两张脸：

- **主人的脸**（设置 → 对外/访客）：管"谁能进来"（邀请码）与"谁已经进来了"（用户）；
- **访客的脸**（`/g/<code>`）：只有注册/登录、可访问范围、自己的对话、自己的资料。

**M1 只做身份与入口**；会话与聊天是 M2、审批是 M3（契约 §10）。

## 用户任务与主操作

| 角色 | 第一件事 | 主操作（每屏最多一个） |
|---|---|---|
| 主人 | 知道哪些 Agent 已开放，建一个邀请码 | 创建邀请码（卡片头） |
| 主人 | 把链接发给对方 | 复制链接（行内） |
| 主人 | 换设备时让对方进来 | 生成登录码（用户行） |
| 主人 | 有人不该再进来 | 停用用户（行内，二次确认在撤销上） |
| 访客 | 第一次进来 | 注册（表单提交） |
| 访客 | 换设备 | 登录（用户名 + 邮箱 + 一次性登录码） |
| 访客 | 看自己能干什么 | 可访问范围（只读显示） |

**立即生效 vs 保存**：主人的每个动作都立即生效（开关/轮换/撤销/停用/生成码），没有"保存"按钮；
访客只有一个保存点（资料里的邮箱）。

## 数据与关系

```
邀请码 1:N 访客用户        （契约 §1/§6：guest_users.invite_id）
邀请码 1:N 范围 allowed    （{agentId, projectId, featureId?, taskId?}）
访客用户 1:N 会话          （M2；guest_sessions）
```

- **1:N 的表达**：邀请码卡片里直接列它的用户数；用户行显示来自哪个码（备注优先，其次码）。
- **范围**是"访客能看到的 Agent × 项目 × 任务"的白名单；无 task = 该 Agent 在该项目的默认任务。
- 前端**不复制**后端的事实：用户数与会话数来自列表接口的聚合字段；没有就显示 `0`/`—`，不猜。

## 交互与状态

### 设置 → 对外/访客

| 区域 | 空态 | 加载 | 错误 | 保存中 |
|---|---|---|---|---|
| Agent 对外开关 | 「还没有 Agent」 | 骨架（整卡） | 顶部错误条 + 重试；开关回滚 | 开关禁用 |
| 邀请码 | 「还没有邀请码」+ 创建入口 | 同上 | 同上 | 按钮「保存中…」+ 禁用 |
| 访客用户 | 「还没有访客注册」 | 同上 | 同上 | 行按钮禁用 |

- **撤销**是行内二次确认（按钮变「确认撤销 / 取消」），不用 `window.confirm`（规范 §5）。
- **轮换**立即生效，toast 说明"旧链接立即失效"。
- **登录码**只显示一次：面板写"只显示这一次 · 10 分钟后过期"，并给出对方要打开的链接。
- **范围编辑**：每行 `Agent → 项目 → 任务`；只有一个已开放 Agent 时自动选上（其余情况不替用户选）。

### `/g/<code>`

| 状态 | 界面 | 出口 |
|---|---|---|
| 加载 | 「正在确认邀请码…」 | — |
| 无效/过期/撤销 | 「这个链接不可用」 | 重新检查 |
| 未注册 | 注册 tab：用户名 + 邮箱 | 提交 |
| 已注册 | 登录 tab：用户名 + 邮箱 + 6 位登录码 | 提交 / 回注册 |
| 等批准（pending） | 「等待主人批准」 | 重新检查 / 换个账号 |
| 已停用 | 「账号已停用」 | 联系邀请人 |
| 首页 | 可访问范围 + 对话空态 + 资料 + 登出 | 资料 / 登出 |

- **错误文案**（契约 §8 → 中文）：每条都说"发生了什么 + 怎么恢复"；
  `user_exists` 带「去登录」，`rate_limited` 带「重试」。
- **访客看不到**：主人侧栏、设置、其他项目、其他用户、邀请码明文列表。
- **M1 没有输入框**：空态写清"下一阶段开放"，不放点了没反应的发送钮。

## 布局与参考

- 设置区沿用既有 `settings` 模式（左导航 + 单列卡片，`--container-settings` 760）。
  访客是"多实体管理"（码与用户），所以按卡片分组、不用弹模态。
- 访客页是**独立单列**（`max-w-bubble` 表单 / `max-w-settings` 首页），刻意不套主人应用骨架——
  参考 LobeChat `spa-share`：访问者与主人不该共享布局。
- 参考与取舍见 `knowledge/references/baseline.md`「邀请码与访客入口」一节（五问在任务 `02-design.md`）。

## 移动端差异

- 单列、表单卡居中；可点元素 ≥44（390/360 实测无横向溢出）。
- 设置区手机上导航变横向条，内容列全宽（既有实现，本页只加一张卡片）。

## M2c：会话列表与聊天（2026-12-09，mock 驱动）

访客登录后有两条路：**在"对话"卡里看自己的会话**，或**新建一个**进聊天页。

### 数据与调用面（`frontend/src/api/guest.ts` 的 `guestAuth`）

| 方法 | 端点 | 形状 |
|---|---|---|
| `sessions()` | `GET /api/guest/sessions` | `{items:[{sessionId, title?, agentId?, projectId?, updatedAt?}]}` |
| `createSession(scope)` | `POST /api/guest/sessions` | 会话行；scope 越界 → 403 `scope_forbidden` |
| `messages(id)` | `GET /api/guest/sessions/:id/messages` | `{items:[{id, role:"user"\|"assistant", text, at, state?: "failed"}]}`（**只含自己的 user + 已批准的回复 + 失败行**） |
| `sendMessage(id,text)` | `POST /api/guest/sessions/:id/messages` | `202 {messageId, state:"pending"\|"approved"\|"failed"}` |

- **label**：`scopeLabelOf()` 优先用后端 `label`，否则 `agentName · projectName`（有任务再加 ` · 任务`），缺名字才回退 id。
- **会话标题是对象**：`title` 与普通 session row 同形（`{raw, display}`，`src/session-rows.ts:35` 的 `RowTitle`）；
  渲染统一走 `sessionTitleText()`（`display → raw → 兜底`）。把它当字符串会 React #31——刷新已有会话时整页崩（2026-12-09 P1 抓到，M2c 的 mock 当初给的是字符串）。
- **消息渲染**复用 `views/Message.tsx` 的 `MessageView`（markdown/复制/主题与主人侧同一套），不写第二套气泡。

### pending 的可见性

契约 §4：pending 回复**不下发**。所以界面只在"刚发出的那条"上显示「等待主人处理」（本地状态），
pending 期间每 3 秒静默拉一次 `messages`；出现 approved 的 assistant 后提示撤掉。
刷新或切会话后提示消失——服务端事实就是"还没有已批准的回复"（不伪造）。

### mock 的演示语义（`api/guest-mock.ts`）

- 会话与消息落在 localStorage；`GET messages` 只下发 user + `state:"approved"` 的回复；
- `POST` 后 assistant 回复是 `pending`，`approveAt = +6s`，下一次 `GET` 时到点翻成 approved
  （**演示用自动批准**；真实实现是主人在 M3 的审批界面点批准）；
- 邀请码 `autoReply=true` → 直接 approved；种子含 1 条已批准会话（小明）。
- **失败行**：assistant 行带 `state:"failed"`、`text:"处理失败，请稍后再试"`；界面显示失败提示（danger 语义色），
  并**撤掉「等待主人处理」、停止轮询**（失败不是"还在等"）。mock 的演示触发：发送文本里带「失败」二字。

### 链接要能给别人打开（LAN 地址）

`inviteLink()` 在 origin 是**本机回环**（`127.0.0.1`/`localhost`/`::1`）且 `GET /api/lan` 有地址时，
改用 `http://<LAN 地址>:<端口>/g/<码>`；否则用当前 origin。复制成功后的 toast 会显示**实际复制到的地址**
（拿不到 LAN 时提示"请用本机 IP 手动替换 127.0.0.1"）。纯函数 `guestLinkOf({code, origin, lanList})` 便于测试。

### 明确不做

主人侧访客组/审批 UI、审批/改稿/拒绝（M3）、真 API 联调（M2e/M2d）、e2e；
M1 的注册/登录/设置不动。

## M2d：主人侧的「访客」组（2026-12-09）

主人打开自己的主界面时，左栏项目列表之后多一个 **访客** 组（`views/guest-owner-group.tsx`）：

```
访客 (3)            ← 组头：会话总数，可折叠
  小明  2 条 · 最近 10 分钟前     ← 用户行（可折叠）
    今天
      怎么开始看这个项目 · Life OS Agent · workspace · 10 分钟前   ← 会话行，点开 = 普通 session
    昨天
      …
  老张  1 条 · 最近 5 小时前
```

- **数据**：`guestOwner.sessions()` → `GET /api/guest/sessions`（**owner API**，本地主人、无 guest cookie，可选 `?user/?invite/?agent`）。
  行是**普通 session row + `guest` 关联**：时间在 `time.lastActivityAt/lastMessageAt/createdAt`、项目在 `project.name`、
  访客名在 `guest.username`（缺失回退 `userId`）；**没有**顶层 `projectId/createdAt/lastActiveAt`（C4 同款：mock 与夹具必须照抄真响应）。
  它与访客侧的 `guestAuth` 是两个调用面：前者回答"所有人"，后者按 cookie 过滤到"我自己"并会触发 mock 探测。
- **排序**：用户按最近活跃倒序；用户内会话按时间倒序，按天分桶（今天 / 昨天 / 日期）。
- **点开**：走 App 的 `openSession`（现有普通 session 视图，含工具），不新造消息渲染。
- **不显示邀请码明文**：行里只有 `username` 与会话信息；码的管理在设置·访客（M1）。
- **不做**（M3/M4）：回复框、审批、改稿/拒绝、未读/read。

## M3：主人侧审批（2026-12-09）

「访客」组里会话列表之前的「**待批准 (n)**」子块：

- 数据：`guestOwner.replies()` → `GET /api/guest/replies?state=pending`；行 `{id,sessionId,text,state,createdAt,user:{id,username}|null,invite:{id,note}|null}`；
- 行头：`username · 码备注 · 相对时间`；原稿 2 行截断；展开 → textarea 预填原稿；
- 三个动作：**批准**（发 `{text}`，改稿只改投影）、**批准原文**（发 `{}`）、**拒绝**（发 `{}`；带 text 时是给访客的说明）；
- 成功后该行从待批准列表移除（乐观）+ 重新拉一次计数；失败保留 textarea 内容并 toast 服务端原因；
- 没有待批准 → 整块不渲染（与 G10 同原则）。
- **实时性**：访客在另一台设备上的新会话/新回复，主界面靠 `visibilitychange`（仅可见时）+ `window.focus` + 「访客」组**展开时每 10 秒**轮询感知；
  重拉是静默的（不闪骨架、失败不清已显示内容）。后端不广播（无 SSE），这是 2026-12-09 演示卡住的根因。

## B1：一套界面两种身份（单壳，2026-12-10）

`/g/<码>` **登录后渲染的就是主人那套 App**（`App.tsx` 的同一个 `OwnerApp`），不是第二套页面：

- 身份：`frontend/src/principal.ts` 的 `resolvePrincipal()` —— `/g/<码>` 且 `GET /api/guest/me` 成功 → `guest`；
  401/网络错误 → `guest-entry`（仍走现有注册/登录页）；其余 → `owner`。
- 取数：`frontend/src/api/transport.ts` 只决定前缀（owner `/api`、guest `/api/guest`）；**B1 只搭骨架**，
  App 里既有取数调用下一片再替换。
- 入口差异（宿主只按 `principal.kind` 决定"有没有"）：访客 **没有** rail 上的「设置」、**没有**助手行的「配置/删除」；
  顶栏显示访客用户名 + 登出；三栏/列宽/组件与主人完全一致。
- 访客不跑主人启动流程：不取 `/api/agents`、`/api/profile`、`/api/runtime`。
- **焦点**：细节事件（delta/thinking/tool_*）只投给"有焦点"的连接（`src/events.ts` matchesFocus）。访客必须把自己的
  `agentId/sessionId` 报给 `PUT /api/events/focus`（打开会话 / 切助手 / 可见性变化 / 重连 snapshot 后各一次）；
  访客没有会话时不发空焦点。
- **实时**：访客也连**同一条** `/api/events`（`api/guest-live.ts` 的 `createGuestLiveStore`），
  只收"自己会话 id 集合"的帧，其余丢弃（后端通道暂无鉴权，先用白名单挡，todo #89/#92）；
  旧访客页的 3 秒轮询已删除，改为「切回可见/聚焦」补拉。对话区渲染（含工具过程/流式/状态点）在 B3 接同一套 `MessageView` + 流式状态机。
- 未登录（`guest-entry`）仍显示现有注册/登录页；**注册/登录成功 → 同 URL `location.replace()` 重载一次进入新壳**（实测 43135：cookie 已写入、reload 后立刻进壳，而单页内 `resolvePrincipal()` 在真实链路不可靠；`onEntered` 仍保留作先手，重载是兜底）；登录后不再渲染门户主界面（B4 删旧页）。
- 旧门户文案：页脚「由主人授权 · Life OS」、范围行「已授权」（不再说"只读"，访客工具已全开）。

## B2：访客左栏数据（2026-12-10）

- 新增 `api/guest-workspace.ts`：`loadGuestWorkspace(principal)` 经 `transportOf(principal)` 取
  `GET /api/guest/scopes`（助手 + 项目，同一 agentId 的多个 project **聚成一个助手行**）与
  `GET /api/guest/sessions`（真形状），映射成主人同一套 `Agent / Group / SessionRow`——左列组件一行未改。
- 会话行的项目名来自 scope 的 `projectName`（不是 id 猜测）；三层层级与主人一致：助手 → 项目 → 会话。
- 访客身份下隐藏：设置、助手配置/删除、项目「＋」与项目概览（解绑/任务卡入口）、主人侧的「访客」组。
- 访客点会话只切选中态（`openSession` 早返回），**不调** `/api/agents/.../sessions/:id`；消息区在 B3 接。

## B3：访客对话区（2026-12-10）

`/g/<码>` 打开会话后是与主人**同一套**对话区（`views/guest-conversation.tsx`，懒加载）：同 `MessageView`、同输入框、
同流式状态机。

- 历史：`GET /api/guest/sessions/:id/messages` → `MessageView`。条目三种（B3b）：user / assistant 文本，
  以及 `{kind:"tool", name, status, argsSummary, at}` 工具条目（无 `role`、**无输出正文**）——工具条目走
  `MessageView` 的 toolCall 块（`resultLength: 0` 表达"结果已终结、正文不在"），折叠行显示名称 + `argsSummary` + 完成/出错，
  **没有结果区、不造输出**；pending/rejected/failed 回合的工具条目由后端闸门过滤，前端不再判一遍；
- 发送：`guestAuth.sendMessage`（`/api/guest/sessions/:id/messages`），乐观插入 + `pending`「等待主人处理」；**没有轮询**（旧 3 秒轮询已删）。访客身份下主人 Composer 的发送函数也加了 guard（任何落到它的路径都改走 guest 端点，绝不请求 `/api/agents/.../messages`）；
- 实时：订阅 `api/guest-live.ts`（B1 已按 sessionId 过滤）的帧 → 喂给主人的 `applyStreamEvent/blocksOfStream`
  → 工具调用、流式增量、运行状态点全部同一套渲染；`turn idle`/`done` 时补拉一次历史（事件驱动，不轮询）；
- 「＋ 新建会话」走 `guestAuth.createSession`，建完直接打开；**访客没有"草稿态"，按钮恒可用**（主人仍是"已在该项目空草稿里→禁用"）；
- 消息头与过程区与主人同一套：`authorName`（助手 = scope 的 `agentName`、user = 访客用户名）+ `avatar`（`AgentAvatar`/`UserAvatar`，默认 22px）；流式行传 `process` + `responseBar`，工具/思考收进可折叠过程条（`data-process="folded"`）。
- 访客看不到主人动作（设置/配置/删除/重试；会话行 `readOnly`：无「历史/重命名/删除」）；标题写「由主人授权 · 回复直接可见」；`MessageView` 的「复制」是共用组件的行为（复制自己的文本），保留。

**已知限制（B3b 由后端补）**：`GET .../messages` 不含工具条目——刷新后历史里的过程消失，只有实时能看到。

## P2a：按权限渲染（2026-12-10）

- 新增 `api/me.ts`：启动后**异步** `GET /api/me` → `{kind,user,capabilities:{canWrite,canAdmin}}`；界面入口只按 `capabilities` 决定
  （设置入口、助手配置/删除、主人侧「访客」组、项目「＋」/概览、手机动作层设置项 → `canAdmin`；附件（写盘）→ `canWrite`）。
  `principal.kind` 只保留给取数路径（启动取数/事件通道/发送 guard）。
- 失败兜底：401 → 入口页照旧；403/网络/坏 JSON → 顶部「权限信息读取失败」提示但不崩；**404（路由未上线）→ 保持启动默认值**（主人 true、访客 false），不弹错。
- 2026-12-10 实测：D2 分支与演示实例都**没有** `/api/me`（curl 43135 → SPA HTML），因此当前实际走"默认值"路径；接口落地后无需改 UI。

## P2b：文件树 / 统计 / 思考同构（2026-12-10）

- **文件树**：访客用主人同一个按需加载的 `FileTree`/`FilePanel`（`lazy` 已在 App 里）；访客对话区头部与无会话屏各有「文件」按钮（`guest-files-toggle`）。数据走同一 `/api/fs/*`（**D2 明确"不做文件树"**，按 grant 过滤留后端后续）；`canWrite=false` 时选目录/添加根**禁用**（不是隐藏整棵树）。
- **响应统计**：流式行 `process.stats` 已供 `ResponseBar`（摘要非空，如「1 段思考」）。
- **思考块**：`thinking` 帧进同一套 `applyStreamEvent` → 过程区渲染（与主人同一组件）。
- `/api/me` 噪音：响应非 JSON（SPA 回退 200 + text/html）→ 按"路由未上线"用默认值，**不弹横幅**；只有 403/网络错误才提示。

## 体验修复（2026-12-10 用户实测）

- **不重复渲染**：一轮结束（`turn` 非 running / `done` / `error`）补拉历史**成功后清空流式块**并重置状态机；
  渲染再加一道保险——历史最后一条 assistant 正文与流式正文相同就不渲染流式那条。
- **输入区同款**：访客直接使用主人的 `Composer`（同一份组件、同一份工具条/附件行），命令清单为空；
  `canWrite=false` 时附件（写盘）入口**禁用**（`aria-label` 带「没有写权限」），不隐藏整条栏。

## 实时性补丁（2026-12-10 第二处）

- **新会话的帧不再被丢**：`guestOwnSessions` 在 `createSession` 成功后加入新 id；列表刷新**合并**而不是覆盖
  （否则刚建好、列表还没返回的会话会被这次刷新抹掉，其 turn/delta 全被丢弃 → 无实时、也不补拉）。
- **发送成功清空输入框**：`Composer` 的 `clear()` 在 202/200 后调用（失败才 `setText` 回填）。

## W3 · 身份收口（2026-12-10）

- `principal` 只回答**取数前缀**（`/api` vs `/api/guest`）与事件/发送 guard；"能做什么"一律看 `/api/me` 的 `capabilities`。
  会话行 `readOnly` 改按 `caps.canWrite`；`isOwner` 仅剩取数路径（启动取数/事件通道/发送 guard/访客左栏/ui-prefs 开关）。
- 访客**不再调用** owner-only 端点：`/api/ui-prefs`（GET/PUT 全关，本地缓存照旧）与
  `/api/agents/:id/projects/:pid/tasks`（左栏任务标签对访客不请求）。

## W7 · 两个 UI 闭环（2026-12-10）

- **对外开关回弹**：`guest-admin` 的 `agents → external` 同步改为**只补未知 id**（不用 mock/缺省值覆盖真实状态）；
  toggle 成功后以 PUT 返回体回显，并再拉一次 `/api/agents` 校准。刷新页面仍显示「已开放」。
- **邀请码角色**：创建/编辑表单加「角色」三选一（只读 viewer / 可运行 runner / 可编辑 editor，默认 viewer），
  旁注各自可用工具（read·grep·find·ls / +bash / +write·edit）；列表行显示「角色：…」。

## W7 追加：审计行 null 归属（2026-12-10 Critical）

- 后端对与码/会话无关的动作（如 `agent_external_changed`）写 `invite_id = null`；类型 `GuestAuditRow` 的归属字段显式允许 `null`。
- 渲染判据全部改 `== null` → 显示「—」；`groupCode()` / `inviteLink()` 对非字符串入参直接返回「—」（纯函数不抛）。
- 用例：审计里放一条 `inviteId:null,userId:null,sessionId:null` 的行 + 「先点开关再开面板」→ 面板正常、无「面板加载失败」。

## W10：审计从设置里删除（2026-12-10 用户拍板）

- 用户原话：「审计从设置里彻底删掉（我也不关心长得像日志的审计）」；后端由 coder 补 detail + CLI，前端不再呈现。
- 前端删除：`guest-admin` 的审计 state/`loadAudit`/渲染段；`api/guest` 的 `GuestAuditRow`/`AUDIT_ACTION_LABELS`/`guestApi.audit`。
- 设置·访客只剩三块：**Agent 对外开关 / 邀请码 / 访客用户**；页面上没有任何「审计 / 活动 / 历史」字样。
- 判据：`grep -rn "guest-audit\|GuestAudit\|AUDIT_ACTION\|guestApi.audit" frontend` = **0**；
  `guest-owner` T17 三块顺序、T18 无审计字样、T18a 面板正常、T37a 点开关后仍三块。

## 验收

- 自动化：`frontend/test/guest-m1.mjs`（24 条，T1–T22）、`frontend/test/guest-m2.mjs`（15 条，T1–T15：label/空态/新建/发送/pending/approved/failed/继续）、`frontend/test/guest-owner.mjs`（10 条：主人侧访客组）、`frontend/test/guest-approval.mjs`（12 条：待批准/批准带改稿/批准原文/拒绝/空态/失败）、
`frontend/test/guest-shell.mjs`（25 条：B3 的对话区历史/实时帧上屏/别人帧丢弃/发送+pending/approved/无主人动作；单壳三栏/无设置/无助手动作/顶栏身份/不调主人端点/事件通道 + 访客左栏数据（助手行、项目分组、会话 title、无主人访客组）+ 主人路径回归）、
`frontend/test/guest-room-dm.mjs`（0037 · 7 条：agent 行私聊入口/user 行无、POST /dm 契约、403 横幅可读、标题随开随带、sendFocus agentId/sessionId 对上、空态文案不含公屏）。
- 证据：Task `0002` 的 `evidence/shots/`（注册、登录、首页、无效码、设置·邀请码、设置·用户、手机）。

## 房间私聊与会话标题（0037，reviewer 0010 A-7/B-5）

- **入口**：客侧房间成员抽屉只对 **agent 行**给「私聊」（user/房主行结构性无按钮，人↔人是 #191）→
  `createGuestRoomDm`（guest-rooms.ts，走 `request()` 同一错误信封）→ `POST /api/rooms/:id/dm {agentId}` →
  打开会话；失败（403/404）→ header 下 `guest-room-dm-error` 横幅可读可关，不静默。
- **打开按 agentId**：房间抽屉/私聊的 `onOpenSession` 走壳的 `openSession(agentFor(agentId), sid)`（主人侧同款）——
  其访客分支 `setAgent` 后头图/作者名/焦点跟对人；修前的旧路径丢 agentId → `agents[0]` 兑底，
  头像/名错人且 `sendFocus` 拿旧 agentId+新 sessionId 发焦点。agentFor 查不到（成员不在访客 scope）→ `{id, name: id}` 诚实降级。
- **标题随开随带**：房间私聊不在访客普通会话列表（Q3 隔离），`guestTitleOf` 查不到 → 恒「对话」，
  空会话无处显示对端是谁。0037 给 `onOpenSession` 加可选 `title`（抽屉点行传 `item.title`、成员私聊传成员显示名），
  App 存 `guestRoomSessionMeta`（按 sessionId 对上才用，无悬挂态）；优先成员 `displayName`，别让标题变 uuid。
- **文案与 3c 一致**：访客的房间会话抽屉空态**不写「公屏」**（3c：公屏只房主可见）；
  空态文案由宿主下发（抽屉 `emptyHint` 必传，主人/访客各说各的事实）。
- **判据**：`frontend/test/guest-room-dm.mjs` 7/7；活性：把房间路径回退为直接 `setSessionId`（agents[0] 路径）→ 标题与焦点断言必红（0037 实测）。

## 明确不做（v1）

可见性/共享、写权限、审批界面（M3）、会话与聊天（M2）、guest home、公网/TLS、匿名访客、密码/邮件验证。

## 访客组按邀请码分组 + 添加用户（0039 · T4b/c）

- **左栏「访客」组**：按邀请码分组（`user.inviteId === invite.id` 唯一判据；allowedIds 按 agent 的旧判据已删——room-only 码 `allowed=[]` 会整组消失，那是 reviewer 点名的坑）。组名 `name ?? note ?? 「未命名组」`，不显示 12 位码；孤儿用户（码已删）落未命名组兜底。组是**全局**的：sessions 不带 `?agent=`，待批准去 agent 化，disabled 仍不列（设置里看全量）。
- **组头 hover 设置/删除**：设置 → `onOpenInviteEdit(inviteId)`（App 开设置·访客 + `guestFocusInvite` 一次性展开该码编辑表单）；删除 → 复用 revoke（确认文案照实「已登录的人当前会话仍可用」，#145 未做不承诺"不能再登录"）；撤销后组保留 + muted「已撤销」小标。
- **组面板只读**：授权/范围编辑归设置·邀请码（C8 双源留给 T7），组内只指路。
- **添加用户**（设置→访客节头部）：`POST /api/guest/users {inviteId, username, email}`（0071）；码下拉全量、不可用码标注 disabled；错误行内可读（400/404/409 invite_invalid/409 user_exists）；201 后清表单 + 刷新（设置列表与左栏组同数据源）。
- **判据**：`frontend/test/guest-owner.mjs` 34/34（分组回退/room-only 组/组头 hover/删除文案/表单四态/活性：改回 allowedIds → room-only 组消失断言红）。

## 客侧多房间（0040 · T6b）

- **数据**：`GuestWorkspace.rooms[]`（全量、降序；`latestRoomOf` 已删，排序知识在 loadGuestWorkspace 注释：后端升序 items[0] 最老、前端降序）。
- **状态**：`activeRoomId`（undefined = 会话视图）取代 guestRoomActive+guestRoomDetected 两变量；`guestRoomDismissed` 只在 1 间房的自动进路径生效（>1 间用户显式选择）。
- **默认规则**：0 间 = 会话视图无入口；1 间 = 直接进（保持现状）；>1 间 = 不自动进，入口 label「我的房间」开切换器。
- **切换器**：唯一入口的 Modal（`guest-rooms-switcher`）；三个触点——会话头 `guest-open-room`（1 间=房名直接进 / >1=「我的房间」开列表）、对话区房钮（同规则）、房内标题旁 IconButton（>1 间才有）。选择即进（GuestRoom 换 room prop 自行重拉，不重挂）。
- **F3 修**：openSession 访客分支清 activeRoomId（点左栏会话退出房间；房间入口随时可回）——活性锚点在 guest-rooms-switcher T4。
- **F4 修**：加入横幅列**全部**目标房名（多房码一次 join 全加，不再只显示第一间）；join 成功 → refreshGuestWorkspace 同步 rooms → 1 间直接进 / 多间开切换器。

## B4：用户维度配置（2026-12-18，frontend 0041）

- **权限在人不在码的界面兑现**：设置·访客的用户行「配置」→ 就地表单三块（授权 Agent/项目、角色、房间成员；feature/task 字段透传不做下钻）。保存 = **串行两个 PATCH**（scopes 先、rooms 后），失败即停、错误条点名哪步（全量替换幂等，重试安全）；成功重拉列表同源刷新。
- **本页第一个「保存」型主人动作**（对「立即生效 vs 保存」惯例的例外）：脏基线 = 打开快照（code.md 2.6），未改保存不可点；收起即丢弃（不弹确认，避免过度设计）。
- **左栏只指路（D2）**：用户行 hover「去设置」→ 设置页展开该用户配置；0039「编辑归设置」拍板的延续，左栏不做编辑。
- **「应用到用户」只覆盖授权+角色（D3）**：码上的 rooms 是**入场券语义**（注册时一次性入房），不是成员事实源；全量替换 rooms 会踢人出房、连带历史可见性变化——所以「应用」不碰房间，房间只在用户行单独配置。不选人主按钮不可点（不弹空确认）；失败名单留在弹窗（幂等可重试）。
- **改码不影响已注册用户**：users 列表行下发的是**用户自己的授权事实**（grants 投影，D1 形状 `{scopes[], role, rooms[]}`；后端 0076 落，前端 mock 先行），邀请码上的 allowed/role 只是「新注册用户的默认值」——表单说明行照实写（含「不影响已注册用户」），列表行摘要前缀「默认授权：」。测试锚点：`guest-user-config.test.mjs`（9 条）+ `guest-user-config.mjs`（19 条真浏览器）。
- **概念区分**（本域两对词）：**入场券**（码：能不能注册、默认给什么）vs **授权事实**（人：grants，改码不回溯）；**房间成员**（rooms，成员事实）vs **码上的房**（入场券默认值，注册时一次性入）。

## 首屏装配落定门 + 失败显式（0079，2026-12-19）

**事实**：访客首屏曾出现「助手 0」假空态（0078 定位）：首屏恢复 effect 的访客分支**同步**把
`agentsReady` 置真（App.tsx 原 `:4369`），装配请求还在飞的窗口内 `ready=true + agents=[]`
被 `listSurfaceOf` 判「empty」画「0」。**判「空」发生在数据落定之前**——这是 UI 撒谎，
不是请求失败（0078 结论里"401 竞态"的措辞已被推翻：250ms 等待能变绿的失败，必然不是请求失败）。

**修法（结构性，非重试）**：
- `guestBoot` 三态（`"loading" | "ok" | "failed"`，boot-state.ts）：loading = 装配在飞。
- **paint 门**（App.tsx main return 前）：`guestTransport && guestBoot === "loading"` → 整壳先画启动
  Spinner（与 App 身份门同一模式）。落定前列容器不渲染，oracle/真人不可能读到假空态。**owner 零感知**。
- 装配只有一条落定路径 `bootGuestWorkspace()`：挂载与失败重试都走它；失败 → `guestBoot="failed"`
  + ready 标志照旧收尾（不挂永久骨架）。
- **失败显式**：助手列 failed 横幅（`data-testid="agents-load-error"`，复刻 Task 0028 的
  groups-load-error 模式）+ `guestAgentSurfaceOf`（boot-state 纯函数）把 failed 喂进
  `listSurfaceOf` 第三态（Task 0054 立的，助手列此前从没喂过）。「取数失败」与「真的没有助手」可区分。
- `loadGuestWorkspace(principal, transport?)` 可注入 transport → `test/guest-boot.test.mjs`
  用 fake transport 钉调用次数/映射/失败 reject/空不 reject（不起浏览器）。
- **boot 是唯一事实源（放行条件③）**：`guestAgentSurfaceOf` 在 `boot==="loading"` 期间**恒返回
  loading**——ready 标志就算被旁路抢答置真（:4367 的形状）也产生不了「empty」（UT 钉死：
  `{boot:"loading", ready:true, count:0} === "loading"`）。实测恢复 ：4367 抢答 → e2e 仍 4/5，
  「0」结构性不可能；任何让抢答重新生效的改法（ready 接管表面）会立刻 UT 红。

**可复用**：任何「ready 标志由多个 effect 写」的列表，必须回答"谁是唯一落定者"；
旁路同步置 ready = 假空态的固定来源。门（结构）优先于重试（补丁）——C503 同型教训。

## 访客会话恢复（0080，2026-12-19）

**事实**：访客 reload 后回草稿——`lastSessionKey` 写点只在 owner 链路，且访客的 sessionId
变化原本还在写 owner 键（混用污染）。修法（`api/guest-restore.ts`，判据唯一位置）：

- **键带身份维度**：`lifeos.guestLastSession.<userId>`（与 owner 的
  `lifeos.lastSession.<agentId>` 是两个键空间）；写点在会话写 effect 的访客分支，
  **guest 不再写 owner 键**（owner 读点语义不变）。
- **越界安静回落**：`restoreTargetOf({rememberedId, rows})` 只在 `/api/guest/sessions`
  可见行内匹配；撤权/删除/换账号 → undefined → 草稿，不报错、不显示别人的会话。
- **恢复零新增请求**：rows 来自 `loadGuestWorkspace` 已取回的数据；命中 → 复用
  `openSession` 的 guest 分支（同步置态，消息由 GuestConversation 走 guest 端点拉）。
  装配失败走 `guestBoot="failed"`（0079），消息失败走 `guest-chat-error`——三层各归其位。
- e2e `guest-human-visibility.mjs` **A3 转绿**（oracle 原版 5/5）：主人的回复在
  assistant 侧、访客自己的在 user 侧。

**可复用**：「上次状态」记忆 = 键带身份 + 越界在已取回数据内校验 + 恢复复用既有打开路径，
三件缺一就会长出第二套机制。

### 放行三约束（0080 追加，architect 拍板）

1. **owner 侧容忍历史污染**：混用污染修掉前，存量浏览器里 owner 键可能已被访客写过。
   `rememberedStaleOf`（entry-target.ts）+ boot 接线：被咨询过的 remembered 不在可见列表
   且列表成功 → **清键**（`writeLast(key, undefined)`）；列表失败不清（失败 ≠ 不存在）；
   未被 URL 咨询不清。entryTargetOf ④ / P1d-7 保证不打开，本条保证不留存。
2. **恢复不自判房间语义**：行集合来源 = 后端 listGuestSessions（0070
   `roomRegisteredSessionIds` 排除房间私聊）；`restoreTargetOf` 只做成员判定
   （guest-restore UT 钉判据唯一——若有人在函数里再判一次，判据两处必漂，UT 红）。
3. **恢复零新增请求（增量口径）**：实测 reload 后 1.5s 窗口，启用恢复 **4** 条 /sessions、
   禁用（基线）**4** 条——增量 **0**。4 条里有页面既有的 W9 对账（0040 visibilitychange
   重拉 workspace），恢复路径本身不发请求（纯数据匹配）。
