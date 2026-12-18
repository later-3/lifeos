# 房间视图（会话列表房间行 + 房间会话合并时间线）—— **已停用**

> 角色：页面文档　类型：knowledge/design　状态：**历史（2026-12-07 停用）**（Task 0001 · f-5x5c34tk4m3g，2026-12-05）
>
> **这份文档现在只作历史记录。** 2026-12-07 用户拍板：房间这层停用，对话展示改成
> 「root session 下挂子 session 的子树」（Task 0061 的背景文档有用户原话与完整模型）。
>
> 代码删除进度：**后端已删完**（Task 0005 · Part A：`src/room.ts` / `room-routes.ts` /
> `room-messages.ts` / `room-mention.ts` / `room-rows.ts` / `assembly-rooms.ts` 六个模块 +
> 八个 `lifeos_room_*` 工具 + `POST …/rooms/:roomId/messages`）。
> **前端未删**（`frontend/src/api/room-message-view.ts`、`views/room-*.tsx`、`App.tsx` 的
> `activeRoom` / `roomMessages` 等，属 Task 0061）。
>
> 保留它的理由：它记录了「归属=创建者 Agent×project、日期桶分组、点行开 root」这套
> 交互模型与它们的取舍理由——子树模型将来如果要从"按会话"改成"按房间分组"，
> 这些判断能直接重看，不用重新论证。**不要把它当现行规范引用。**

## 1 背景与意图

**页面名**：房间行（会话列）+ 房间视图（对话区）。

**入口选择器**：
- 房间行：会话列 `[data-testid^="room-"]`（在所属 project 分组的日期桶内，与 session 同级混排）；
- 新建房间：分组头 `[data-testid="new-room-button"]`；
- @ 成员选择：房间视图输入框输入 `@` 触发 `[data-testid="mention-palette"]`。

**结构单元 / 代码文件**：
- 纯函数：`frontend/src/api/session-grouping.ts`（混排+日期桶+房间反查）、`frontend/src/api/room-timeline-merge.ts`（时间线合并）；
- 组件：`frontend/src/views/groups-panel.tsx`（RoomRow / RoomMembersToken / DateBucketHeader）、`frontend/src/views/room-timeline-line.tsx`、`frontend/src/views/room-composer.tsx`（新建房间模态）；
- 接线：`frontend/src/App.tsx`（列表渲染区、`activeRoom`/`roomMessages`、`sendRoom`、渲染层交错）；
- 后端：`src/room-rows.ts`（房间行组装，api 2.7 单口）、`src/room-routes.ts`（GET/POST `/api/agents/:id/projects/:pid/rooms`）。

**为什么需要**：房间（Room，Task 0034 · P7 系列）此前只有后端与 Pi 工具，用户在界面上看不到、进不去。本页把房间接到会话列表与对话区。

**用户任务 / 主操作**：
1. 在会话列看到房间（混排在会话之间、按最后活动日期归组）；
2. 点房间行 → 打开 root session（房间视图）；
3. 房间视图里看到房间动态（成员完成/失败行、不 @ 的发言、@ 路由行）合并渲染在会话流时间线上；
4. 新建房间（标题+成员多选+supervisor）；
5. 房间里发消息：默认给 supervisor；输入 @ 选成员，`mentionAgentId` 走结构化字段。

**明确不做**（拍板 D9，登记 `todo/todo.md`）：归档能力、peer 会话标记过滤、feature 层、房间精确未读、supervisor 替换后房间移动、手机适配。

## 2 数据

| 实体 | 来源 | 说明 |
|---|---|---|
| 房间行 | `GET /api/agents/:id/groups` 的 `rooms`（组装唯一口 `roomRowsOf(projectId, hostAgentId)`） | `lastActivityAt` = room_messages 末条 `at`；无消息/读取失败 = `null`（行退回 createdAt 排序与「建于」meta，不编时间） |
| 房间消息 | `GET …/rooms/:roomId/messages` | RoomMessage：`authorKind: user|agent|system` + `mention?` |
| 分组键 | `SessionRow.time.lastActivityAt`（会话）/ 上述房间值 | 本地日历日口径；桶=今天/昨天/近7天/近30天/更早按月 |
| 房间上下文 | `roomOfRootSession(groups, sessionId)` 纯函数反查 | 点房间行与刷新恢复同路 |

**刷新**：列表随 `row` 补丁实时（lastActivityAt 已在补丁里）；房间消息只在打开/切换房间时取一次（流式期间不重取——房间事实不随 delta 变化）；发送房间消息后本地乐观补行。

**空值/权限/长值**：房间消息取失败 → 时间线区顶部一行 `bg-danger-soft` 提示（frontend 2.33：失败不是空态）；摘要 60 字截断（`summarizeRoomText` 同一函数）。

## 3 关系

- **归属（拍板 D1）**：房间 ∈ 创建者 Agent × project——端点按 `root.agentId === 路径 agent` 过滤（workspace 共享 project 上这条必须有，否则别人列表里出现你的房间）；
- **混排**：房间与会话在 project 分组内同级，日期桶分组（拍板 D2），桶内按最后活动倒序、等时保序；
- **房间 ↔ root session**：1:1（`room.root`）；点房间行 = `openSession(root.agentId, root.sessionId)`；
- **房间 ↔ 成员**：N:M（`room.members`），行上以叠头像呈现（最多 3 个 + 溢出数字）。

## 4 交互

| 交互 | 行为 |
|---|---|
| 折叠 | 「今天」默认展开，其余桶默认折叠；组头（DateBucketHeader）点击切换；折叠状态**不持久化**（桶键随日期迁移，旧键无意义） |
| 组头 | micro 标签 + 数量（`tabular-nums`）+ chevron；命中区 h-7（28 档） |
| 点房间行 | 打开 root session；房间视图 = 当前会话反查到房间即激活（无第二种状态） |
| 房间发送 | 不 @ → `POST rooms/:id/messages`（服务端不唤醒任何人）；@ 成员 → 同端点带 `mentionAgentId`；409 → 服务端三出口文案原样 toast |
| @ 选择器 | 光标前紧邻 `@串` 触发（按 selectionStart，历史消息里的 @ 不算）；↑↓/Enter/Esc 与点选；选中的 agentId 由 `ComposerHandle.getMention()` 交给 App，**不进正文协议**（正文里是 `@名字` 人读展示） |
| 新建房间 | 模态：标题（必填）+ 成员多选（≥1）+ supervisor（默认创建者，勾选变化时回落防失效）；201 → toast + 刷新 groups + 打开 root |
| 房间行下挂树（0037 · 3f） | 房间行行首 chevron 开关（默认全折，不持久化）；展开才拉 `GET /api/rooms/:id/sessions`（点开才拉，面板存活期缓存，失败行内重试）；子树 = 公屏（只房主可见，3c）+ 私聊，行渲染与抽屉同源（`room-sessions-list.tsx`）；点行 → `onOpenSession` 打开该会话。roomsMode 关闭即卸载（展开态与缓存重置——“面板存活期缓存”语义）。房间视图内**不**再挂第二个面（todo #192 观察） |

## 5 布局与参考

- 页面类型：列表-详情（既有会话列/对话区的扩展，不是新页面骨架）；
- 参考（A 级源码）：
  - **ds-bot** `ds-bot/src/client/sidebar.js:192-229` @5af851b：房间行=button+成员叠头像+preview 行，`onClick→openSession`——**采用**（RoomRow 的形态）；不借 pinned/拖拽/右键菜单；
  - **ds-bot** `sidebar-order.js` + `shared/conversation-order.js` @5af851b：混排合并 entries、活动时间倒序、**等时保持输入序**——**采用**（`groupedEntriesOf` 的排序语义）；不借 pinned 优先；
  - **open-webui** `src/lib/components/layout/Sidebar.svelte:248-250` @c38885a1a：空组 `filter(g => g.length > 0)` 不渲染——**采用**（空桶不产出）；
  - ChatGPT/Claude 日期分段（Today/Yesterday/…）——C 级观察，桶名序列语义采用，闭源实现不核。
- 模式：`resource-index` 的组内二级分组变体；房间时间线行 = 新增的"动态行"件（灰底 `bg-hover` 一行，非气泡）。

## 6 状态

| 状态 | 处理 | 断言 |
|---|---|---|
| 列表加载 | 既有三态（chatSurface/listSurface），桶分组是派生不是加载态 | 既有契约 |
| 房间消息加载失败 | 时间线区顶部失败提示行（role=status），不是空态 | room-frontend.mjs（文案路径） |
| 房间无消息 | 行 meta「还没有消息 · 建于 M/D」；`lastActivityAt=null` 退回 createdAt | room-rows RR-4 |
| @ 浮层无匹配 | 不渲染（filtered.length === 0 → null） | Composer 内 |
| 新建房失败 | 模态内 `bg-danger-soft` 错误行（服务端 code+message 原样） | room-composer |
| 发送 409 | toast 服务端三出口文案 | sendRoom |

## 7 内容与可访问性

- 组头 `aria-expanded` + `aria-label="今天，折叠，33 条"`；房间行复用 Row 的语义（role=button、动作区兄弟）；时间线行 `data-line-kind` 可断言；@ 浮层 `aria-label="选择要 @ 的成员"`；模态用 Modal primitive（焦点陷阱/Esc 继承）。
- 文案：用户语言（「建于」「还没有消息」「房间动态取不到」）；错误说发生了什么。

## 8 模式与实现

- primitive：Row（variant=two-line）/ ClickableRow / IconButton / Modal / Field / controlClass；**没有新造第二份行实现**（RoomRow 是 Row 的薄包装，frontend 2.28）；
- 新增 primitive：RoomMembersToken（叠头像）、DateBucketHeader（日期组头）——登记在 groups-panel.tsx（列表面板组件层）。

## 9 设计验收（可观察行为）

1. 房间行与 session 在同一桶内混排，等时保持输入序（T1-8b）；
2. 折叠/展开往返正确，组头计数准确（T1-7/8/9）；
3. 点房间行进入房间视图，完成行是灰底一行且与页面底不同色（T2-1..4）；
4. @ 选择器弹出/点选/结构化字段（T3-1..4）；
5. 新建房出现在「今天」组（T4-3）。

## 10 范围外

见 §1 明确不做；「房间行在手机上的形态」「房间内未读徽标」「@ 后成员头像内联渲染」登记 todo。
