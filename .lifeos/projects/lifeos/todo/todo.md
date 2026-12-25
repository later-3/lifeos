# 待实现（登记）

> 角色：需求登记　类型：清单　状态：现状（只登记，不实现）

规矩：一行一件事，写清**背景（现状）→ 是什么 → 要做什么**。实现之后删掉这行，把事实写进对应文档。

| # | 背景（现状） | 是什么 | 要做什么 |
|---|---|---|---|
| 1 | 全局项目身份、共享 workspace specs/记忆、项目共享 specs 已实现；**跨 Agent 共用的模板/资产同步**仍未做（只做了四层模板选择入口） | **Life OS 支持多 Agent 共用项目信息或者项目资源** | 设计共享资产层（同一全局项目下多 Agent 复用的模板/资源），再实现 |
| 2 | 已支持创建与归档（工具 + HTTP + 行内删除入口）；归档目前只能手动恢复 | 归档助手的恢复入口（HTTP/UI）与启用/停用语义 | 先定恢复动作、以及「停用」与「归档」的区别，再实现 |
| 3 | 注入是固定分区（方案 E，`src/assembly.ts`）；交互 harness 协议正文常驻，规范/Task 按作用域加载；**区域声明表**仍靠代码顺序 | Prompt 通用机制：区域声明与注册、常在/按需判据、请求边界门禁 | 设计区域注册表；把可变的 harness 资料继续改成索引 + 按需读取 |
| 4 | P1 + P2 已实现（四 store / 读写 / 硬删除 / 3 个工具 / 规则并入协议 §3.11），**待审阅**；不做面板 | **记忆体系**：剩余可选能力（导出/备份、审计；自动捕获不做） | 待文档与实现审阅；有需要再做导出/审计 |
| 5 | 已实现用户下达任务（`lifeos_task_create` / `lifeos_task_list`、编号 `NNNN-标题`、A/B/C 三类文档骨架） | Agent 定时任务（第二类）：启用/暂停/取消、运行历史、触发机制 | 先定调度与运行记录结构，再实现 |
| 6 | 只有 Web 前端走 HTTP/SSE | 多客户端（TUI / 桌面 / 手机） | 需要时再设计（含接口版本化） |
| 7 | 会话运行控制已对齐（打断/steer/followUp/压缩/切模型/思考级别/斜杠命令/历史） | 剩余 Pi 能力：`@` 文件提及、`/import` `/share`、`/login` `/logout` `/trust` `/settings`（`/fork` `/tree` `/clone` 单列到 #10） | 按使用频率分批接 |
| 8 | 手机竖屏已按 `mobile.md` 适配；横屏宽度 ≥640 当前仍走桌面/平板布局，没有独立手机横屏/平板布局 | 手机横屏/平板适配 | 先定断点与表面模型，再扩展 `useIsMobile`/触控尺寸/布局；不要只改断点 |
| 10 | Pi CLI/SDK 已有 `/fork`（从历史用户消息新建会话）、`/clone`（复制当前分支到新会话）、`/tree`（同会话文件内切换分支）、`--fork`、RPC `fork/clone/get_tree`、`SessionManager.getTree/createBranchedSession/forkFrom`；fork/clone 的 session header 有 `parentSession`，条目有 `id/parentId`。Life OS 的 `listSessions` 只读 session id/标题/时间，`SessionItem` 没有 parent；前端没有 fork/tree/clone 命令与任何关系展示。**8 个本地会话当前都没有 `parentSession`**（因为还没从 Web 建过 fork） | **Fork/clone/tree 的会话谱系与前端展示** | 先定产品语义：`/tree` 是同会话文件内分支，`/fork`/`/clone` 是新会话文件；再定列表展示（父会话 badge/缩进树/仅 header 链接）、fork 动作挂哪（历史用户消息/会话菜单）、新 fork 是否自动切换；后端解析 `parentSession` + 暴露 tree，前端只展示已确认关系；不要把 subagent 或群聊当成 fork |
| 11 | Prompt 目前只按层级组装，组装后不能编辑 | **Prompt 编辑**：组装后修改/删除/新增 section/内容 | 先设计编辑边界、持久化与回滚，再实现；当前不做 |

| 12 | 用户已讨论（2026-10-24）：像手机弹通知一样的网页通知功能 可顺手做，不要与呈现层强绑定——先在第一包落"运行事实 store"（run/未读/队列的唯一事实源），通知只是它的一个订阅者（Web Notification API + Permission + 可选 push） | 网页通知（Web Notification） | 等用户挖坑时再立 task；本条是待办登记 |
| 13 | 任务 0007 已做**页面打开时**的后台完成提示（全局事件流 + 焦点路由 + 服务端未读）；页面关闭/标签页后台时没有系统级通知 | 网页推送通知（Web Push：VAPID 密钥 + Service Worker 订阅，参考pi-web `upstream/main e533d9b` 的 `lib/web-push.ts` / `lib/rpc-manager.ts:2742`） | 设计订阅存储与密钥轮换；完成事件复用 `session-views` 的完成事实，不另起通道；手机端 PWA 场景优先 |
| 14 | 图片输入已实现（`knowledge/design/image-input.md`）；门控读 `models.json` 的 `input` 声明。**实测（2026-10-25）**：默认模型 `command/z-ai/glm-5.3-flash` 对纯色图 5 次中 4 次答对，但同一张蓝图先后答"白色/蓝色/红色"——声明对、能力不稳 | 模型看图能力的**实测记录**（声明 ≠ 稳定性） | 对每个候选模型跑纯色/文字截图小样本（≥5 次），把结果记成可用性等级，并在界面提示"该模型看图可能不准"；不要只依赖手写 `input` 声明 |
| 15 | 现有前端 `--color-hover` 为 `#f1f1f3`，而列表副行用 `ink-500`（`#71717a`）→ 悬停态对比度 4.28 < AA 4.5（2026-10-28 实测，见 `knowledge/design/im/design-language.md` §3.1）；IM 版已改用 `#f7f7f9`（4.52） | 悬停态文字对比度不足 | 落码 IM 版时改 `frontend/src/design/tokens.css` 的 `--color-hover` 一处；或把副行提到 `ink-700`（10.44）后保留原值——二选一，改一处全站生效 |
| 16 | Task 0006 起：新建会话草稿存 localStorage，键 = `lifeos.draft.<agentId>/<projectId>`；同一项目开两个标签页时互相覆盖（后写覆盖前者）；Pi Web 的草稿在内存里（按标签页天然隔离，但刷新即丢） | **多标签页各自的会话草稿** | 若真成问题：草稿键加标签页 id（`sessionStorage` 存 tabId）并清理旧键；代价是关掉标签页后草稿取不回——先确认这个取舍值得 |
| 17 | **老会话（P7 之前内联的图）压缩时仍会带图**：新格式已根治（存储 0 个 image 块，P6 用例断言），但 D8 决定老会话不迁移 | 极长的**老**会话把 token 推到 98.4% 时，那次压缩仍可能 413 | 两条路：① 接受（老会话本就短命）；② 一次性迁移脚本把老会话的 image 块换成引用行。**先不动**，等真遇到再说 |
| 18 | 真测（2026-10-29，command/mimo-2.6-flash）发现：网关会把大型调试会话判成 `The request was rejected because it was considered high risk`（内容风控，非 413）；`src/failure.ts` 目前归 `unknown` | 用户只会看到"模型调用失败"，不知道是被风控拒了 | 新增 `content_rejected` 种类 + 文案（"网关内容风控拒绝了这次请求：换会话/减少上下文"），并确认是否需要脱敏策略 |
| 19 | **413 仍会被 Pi 重试**：pi 的 `isRetryableAssistantError`（`pi/packages/ai/src/utils/retry.ts`）会命中 413 报文里的 `server_error` 字样，于是仍重试 4 次；Life OS 侧**关不掉**（`settings-manager.ts:940-946` 只暴露 `timeoutMs/maxRetries/maxRetryDelayMs`）。Task 0012 已实现缓解（回合内自救：扫到落盘的 413 立即收紧预算，下一次重试变小）+ 归因文案 | 触发：任何真实 413（压缩路径漏网的老会话、上限未声明的新网关、估算偏低） | 两条路：① 给 pi 的 `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` 加 payload-too-large（走 pi 子模块流程）；② 或在 Life OS 侧接管该回合的重试。**先接受现状**，等需要时再选 |
| 20 | `frontend/test/ui-contract.mjs` 的截图基线用 `data-shot-mask` 把整块行内容遮掉（第 2/3 列的行、会话正文、usage）。2026-10-30 实测：项目行 13.5→15px/600 之后 6 张基线差异都是 **0.000%** —— 视觉闸看不见行内字号/字重/层级回归 | 截图基线对「行内排版」不可见 | 遮罩改成只替换文字内容（固定长度夹具文字）保留骨架与排版，让基线能看见层级/字号回归；期间用计算样式断言补位（已加 `ui-contract` 的「三列层级」三条） |
| 21 | 用户 2026-10-31：要有一个"带风格"的**主题模式**（现在这套是简易模式：朴实、不花哨），但**不保留两套前端**——先以现风格合并，风格升级后单独议 | 现在只有一套朴素视觉；"设计感"没有承载体 | 主题 = 换一套 token 值（数值唯一来源是 `tokens.css` + 设计语言），不复制组件；需要先定第二套 token 集与切换入口 | P-02 合并落地后
| 22 | 分组头**吸顶**：Mattermost `_sidebar-left.scss:605-619`（`.SidebarChannelGroupHeader { z-index:1; top:0 }`）| 长列表滚到组中部时组名看不见（括线能缓解归属，但组名不在） | 需要实底 + 阴影层，层次复杂化；`position: sticky` + 与 `overflow` 容器交互要测 | 单组可见项 > 屏幕高度时
| 23 | 组内过长：**show-more + 全量模态**：Zulip `.show-more-topics` / `#more-topics-modal`（`left_sidebar.css:2363,1135`） | 一个项目下会话多时把侧栏撑爆 | 需要"每组上限"策略（参考值是观察值，未推导）+ 模态 | 单项目会话 > 10 条时先实测再定上限
| 24 | 设计语言 §5.2 / §5.3 的**徽标几何（20/10）与图标尺寸（12/16/20）是目标值**，真前端现状未核对（只有 16 = `--size-icon` 已核对） | 拿目标值当断言基线会造成假绿 | 在真前端实测现状 → 写回表 → 加计算样式断言 | P-02 落码时顺带
| 25 | 2026-11-02 跑 `test:ui` 时四个宽度（1024/1280/1440/1600）都报同一批：`13:04`（失败时刻）、`历史记录`（历史失败标记）对比度 **4.40:1** < AA 4.5；`laterzxhp@outl` 那行命中区只有 **162×18**（< 28）。`main`（0014 之前）同样失败，属既有缺陷 | 状态文字在小字号下可读性不足；有一处可点目标低于命中区下限 | 对比度：这两处用的是 `text-ink-500`（`#71717a`，白底 4.83:1）+ `text-micro`（11px），实测 4.40 说明底色不是纯白（失败块 `bg-message-failure`、历史块在白底但被 `opacity` 压低）；先量真实底色再决定提到 `ink-700` 还是换底色。命中区：那行是列表副行（非按钮），要么提升到 28，要么明确它不是可点目标并让断言放行 | 动 token 之前先确认影响面（`ink-500` 全站在用） |
| 26 | 现在只有 **Agent 视角**（`App.tsx:44` 三级级联）。实体关系本身已支撑多视角（`Agent 1:N Project`、`Project 1:N Session`、Session→Task 是指针），但**没有视图切换**；项目视角要跨 Agent 合并（项目有全局身份 `projects/<pid>/project.json`） | **多视图：Agent 视角 / 项目视角 / 会话视角 / Task 视角** | 视图 = 同一份数据的排序/分组投影，不改实体与落点；先定每个视角的分组键与排序键（项目视角按全局 project id 合并、会话视角限当前 Agent 内平铺）再实现 |
| 27 | `knowledge/architecture/tasks.md:11` 写明 Task「每个 Agent × 项目一份，互不共享」→ **A 的 task-1 与 B 的 task-1 是两个目录**（实测 `0002-*` 有 12 个不同任务）。所以「一个 Task 多 Agent 协作」在数据上没有承载物 | **Task 提升为可共享实体（T2）**：给 Task 全局身份（如 `~/.lifeos/tasks/<id>/` 或挂全局 project 下），Agent × 项目挂引用 | 会碰 `tasks.ts` 落点、协议 §3.7/§6.1 默认 Task 规则、`home:check` 与家目录迁移；**独立项目级改动**，不要塞进 0015（0015 走 T1：lane 记发起方 Task） |
| 31 | 会话列表第二行原本想显示"这条会话现在在干什么"，但 `phase`/`activeTool` 只有**当前打开会话**一份（`App.tsx` 的 `useState<Phase>`），全局 `/api/runtime` 的 `running` 项只有 `{sessionId, startedAt, turnId}`（`globalSnapshot()`）。拿它渲染所有行 → 每条运行中的行都显示同一条文案（已在 Task 0015 移除该文案） | **每个运行中会话各自的阶段（多会话并行时）** | 给 `globalSnapshot()` 的 `running` 项补 `phase`/`activeTool`（从会话最后块推导，与 `src/peer.ts` 的 `derivePhase()` 同一口径）；前端按 sessionId 取。前提：确认轮询/事件频率够（30s 对账太慢，需走 SSE turn 事件） |
| 32 | 会话列表**全量渲染**（`App.tsx:1773,1796` 两层 map，无任何规模控制）。实测 10 项目×100 会话 = **1,010 行 / 27,110 DOM 节点 / 首屏 21.2 秒**；折叠（每组 6 条）后可压到 ≈70 行 / 1,785 节点，已在任务 0005 用 `05-basis.md` 定策 | **虚拟滚动**（列表只渲染视口 ± overscan）——折叠之后它只剩 60% DOM 收益，代价是 7 类强制保留状态（焦点/菜单/拖拽/重命名/待删）+ 滚动锚点 + 行高表 + aria 总数 + 重写 131 项 UI 契约 | **暂不实施**。触发条件（任一）：①单次渲染 > 100 行且用户实际这么用（照 DSH `VIRTUALIZATION_THRESHOLD=100`）②折叠后首屏仍 > 1 秒 ③滚动出现 > 50ms Long Task。完整计划（选型 `virtua`（RC 同款）/ 6 步实施 / 预期收益 / 风险）→ `knowledge/architecture/session-list-rendering.md` |
| 33 | Task 0012：输入历史已改成从会话消息派生、游标带作用域（`frontend/src/input-history.ts`）。但**同属会话级输入状态的图片附件仍是全站一份**：`App.tsx` 的 `attachments`/`attachmentsRef` 在 `resetChatState()` 里不清，切会话后上一会话的待发图片还在、会被误发到新会话 | **图片附件跨会话残留** | 按草稿键（`lifeos.draft.<sessionId>` 同一套归属）给附件分桶，或把待发附件并进草稿记录一起持久化；顺带回答"刷新后待发图片是否保留"。**暂不修**：症状可见（缩略图就在输入框里），且它要改的是"附件属于谁"这个数据归属问题，与输入历史不是同一件事，混做会扩大回归面 |
| 34 | Task 0008 交付了「一轮回复的三条信息条」（ResponseBar 正文上方 / MarkBar 正文下方 / SessionBar 输入框上方），
但**左侧导航竖条**（原 0008 需求 7–18）与**批注重做**（选中即复制、两段式入口、视觉与丝滑度）因用户 2026-11-06 收窄范围而移出；原型 `tools/nav-demo/` 已获用户认可 | **左侧消息导航竖条 + 批注交互重做** | 详见 `agents/coder/projects/workspace/tasks/0008-批注面板展示逻辑优化/todo/todo.md` B 节（含逐条裁决与连带未解项 T6 长度/token 口径、T7 滑动窗口）；建议拆 1–2 个新 Task：竖条是纯新增组件，批注重做要先出 `tools/` 交互原型 |

| 35 | 长回复的流式渲染成本：`frontend/src/message-markdown.tsx:13-21` 每个 delta 都 `marked.parse` + `DOMPurify.sanitize` 整段 markdown（`useMemo([text])`）。Pi TUI 自 v1.5.0 用 `MarkdownSlot` 复用已渲染块（`assistant-message.ts`），每次渲染只重排最后一块（#10971）。对照结论见 Task 0015 的 `knowledge/pi-reply-display-comparison.md` §1.1 | **长回复的 Markdown 分段渲染** | 把已稳定的段与正在增长的最后一段分开渲染（上游同思路）；先测基线：一条 2000 字回复，末尾每 token 的重解析耗时。与 #35 同批做（同一渲染管线） |
| 36 | 工具块的参数增长让整条消息每来一个 `tool_execution_update` 就重渲染一次。Pi TUI 自 v1.5.0 改成 `argsPending` + 下一次 `render()` 才应用（#9265，大工具调用曾经吃满 CPU） | **工具块增量渲染合并** | 我们是声明式渲染，拿不到 `requestRender`；做法是把工具参数增长隔离成独立组件 + rAF 合并（不要照抄命令式的 `argsPending`）。与 #34 同批 |
| 37 | 压缩期没有任何可见状态：`stream-events.ts` 不映射压缩事件（`specs/code/api/api.md` 2.2 明确不把 compact 类生命周期事件泄漏成 UI 事件）。pi-web 的 `lib/chat-phase-label.ts` 在压缩时显示 `chat.compacting`（含排队数），理由是压缩可能很久、显示等待模型看起来像卡住 | **压缩期可见（正在压缩）** | 先定压缩算不算状态条的一部分；若做，走状态条的派生层（不新增 UI 事件），文案从服务端事实来。对照见 Task 0015 的 `knowledge/pi-reply-display-comparison.md` §2.3 |

| 38 | 检视模式（Task 0010）已交付 P1/P2/S1–S4-i + P4 总览 + G5/G6/G8/G9/G10/G11/G12/G13/G14/G15 + D29/D31/D32；事实见 `knowledge/architecture/review-mode.md` | **检视模式的手机适配**（唯一剩余项） | 按 `specs/frontend-mobile/mobile.md` 走全屏表面 + 单主列 + 44px 触控；跨 agent 候选列表已裁决**不做**（D31g + 协议 §3.7）；实现后把事实写进 `review-mode.md` §9 并删掉这条 |
| 39 | 项目概览卡（Task 0010 · 分组头计数药丸）已落地：路径/任务/知识库/案例/工具/规范计数 + 移除项目；设计文档 `knowledge/design/im/project-space.md`（工作台覆盖层）已是 IM v2 定稿（任务 0003 demo）但未落地 | **项目空间工作台页**（概览卡的下一站） | 落地 project-space.md 的工作台覆盖层（统计条+任务卡+近期对话+同事卡，入口三处：rail/分组头/任务条）；入口从概览卡升级为开页；PM 类参考已拉：Plane @ `9cefae8`（已登记 reference-projects.md） |
| 40 | AgentConfig（助手设置模态）为 v0 草案（`knowledge/design/agent-config.md` 自述"待评审"）；用户 2026-11-13 点名"比较简陋，跟不上现在的设计" | **AgentConfig 重设计** | 参照项目概览卡的信息分区思路 + 当下设计语言重做设置表单（四态/命中区/对比度全套）；不动数据接口 |
| 42 | 2026-11-13 跑 `home:check`：真实家目录累计 **272 处结构漂移**（reviewer 213、coder 15、frontend-developer 13——多为旧任务缺 task.md/子目录缺 AGENTS.md；0010 新增为 0）。结构闸平时只在家目录改动时跑，从未全量清过。**2026-11-17 复测：312 处**（一个月净增 40）。**2026-11-19 更正口径**：上述数字里大部分是**检查器的假阳性**（旧式 `worktree/` 被递归 195 条、挂载点自身 24 条、Task 不穿透工作区 42 条、必需文档批注 4 条），Task 0029 修完判定后同一家目录为 **93 处**（全部为真） | **家目录结构漂移全量清零（按 93 条口径）** | 按归属 Agent 分批清（reviewer 优先）；每批清完跑一次 check；考虑把 check 纳入某个周期动作（待定时任务落地，todo #5）。判定本身的问题已由 Task 0029 修掉（`src/home-check.ts` + `src/task-doc-path.ts`） |
| 41 | `frontend/test/ui-contract.mjs` 在全新家目录上跑：显示设置"恢复默认"失败后字号卡在 2×，导致后续无竖向裁切/徽标呼吸等多项级联假红（2026-11-13 实测：改前/改后 stash A/B 均有 30 项）；另依赖真会话数 ≥3（夹具）与模型密钥（回合） | **ui-contract 的全新家目录健壮性** | 显示设置每段用例结束必须恢复默认（try/finally）；夹具会话不足时显式跳过而非假红；无密钥环境的回合依赖用例用 route mock 补齐；先在全新 `~/.lifeos-dev/` 家目录复现再修 |

| 43 | VSCode 的 `list.hoverBackground` / `list.activeSelectionBackground` 带 alpha（`#ffffff14` = 8% 白），语义正是"薄涂强度"。Task 0017 · P2 已把它们的**色值**从 translator 映射里删掉（剥 alpha 写进 fill 会变成纯白行底，白字 **1.00:1**，见该 Task `cases/2026-11-16.md` C207 同族），但 **alpha 本身没被利用** | 把外部主题的 alpha 当 wash 强度种子 | 扩展契约（给 wash 加独立来源槽）→ 用它们的 alpha 调 `--wash-*-alpha`（乘在收敛结果上，取更严的一个）。**先定"两个来源冲突时谁优先"**，属主题契约 v2；落地后要有 8 预设 × 2 模式矩阵断言 |
| 45 | `src/agent-tools.ts:500` 与 `:583` 写 Peer 起源条目时用 `name: resolved.name`，而 `resolved` 是 `resolvePeer` 的**目标**（`src/peer.ts:60-69` 返回 `agent.name`）。于是**接收方**收到的身份段写成 "本轮消息来自 <自己>"：architect 2026-11-24 实测，它收到的身份段写「本轮消息来自 Architect」，实际发起方是 coder。UI 不受影响（`App.tsx:4756` 按 `agentId` 查名），**只有模型侧身份错** | **Agent↔Agent 会话的身份段写错发起方** | 两处 `name:` 改成发起方自己的名字（`resolvePeer` 的返回值是目标，发起方在 `agentId` 与当前 Agent 的 `agent.json` 里）；补一条断言"接收方收到的身份段写的是发起方"。**不是 0035 引入的**，独立登记 |
| 44 | Task 0017 · P6 把 `frontend/src/` 分成 `api/`（纯逻辑 66）与 `views/`（组件 26），根目录只剩 7 个入口文件。但 **`frontend/src/use-*.ts` / `useColumnWidth.ts` / `useFilePanel.ts` 四个 hook 仍平铺在根**（它们被 `App.tsx` 直接 import，挪动会牵动 P5 正在拆的边界） | 目录分层收尾：hook 也进 `hooks/` | 等 Task 0017 todo#6（`useSessionLifecycle` / `useTurnRuntime`）拆完后一起做：把 4 个旧 hook 移进 `hooks/`，根目录只留 `App.tsx` / `main.tsx` / `*.d.ts` |

| 46 | ~~Task 0052 交付的房间注入段只带「最后一条 + 总数」摘要~~ **前提已消失**（2026-12-07 · Task 0005：room 这层停用，`lifeos_rooms` 注入段与 `RoomSession` 都不存在了） | ~~房间精确未读追踪~~ → 若将来做「root session 子树」再考虑"成员看得出有没有没看过的" | 不单独做：等子树模型落地后按新模型重新评估；本条只在需要说明「为什么这个需求消失了」时保留 |
| 47 | Task 0054 的 delegate 账本没有超时/budget 仲裁（ds-bot 的 no-progress 检测没借）：child 不回执 → call 永远 open，supervisor 永远等不到汇合 | **delegate 的超时/无进展仲裁** | call 加 deadline 或 no-progress 判据（参考 ds-bot `coordination-db.js` 的 stagnation 检测）；到期把该 child 标 failed 并照常汇合（失败如实）；阈值必须有依据（协议 §3.13），不能拍脑袋 |
| 48 | Task 0054 的循环依赖检测只有 1 层（同项目内直接回环，`delegateSelfLoopOf`）；跨项目不覆盖、≥3 节点环（A→B→C→A）不覆盖 | **全图 BFS 环检测** | 参考 ds-bot `detectWaitCycle`（coordination-db.js:1069-1099）的 BFS；需要先把账本查询做成跨项目（现在按 parent 项目分文件）；第一版直接报错给人的策略不变 |
| 49 | Task 0054 的汇合通知投递失败只 log.error + `settledAt` 缺席，第一版不重试；supervisor 永远收不到这次汇合 | **汇合通知投递失败的重试** | 最小方案：runTurn 起跑成功但回合失败的场景由账本标记重投；或启动时扫 `settledAt` 缺席的全终态 call 补投一次；要防重复投递（幂等键 = call.id） |
| 50 | `dispatchPeerTurn`（Task 0054 收拢的投递唯一实现）继承了一个既有竞态边缘：判忙/占位之后到 `queueSessionInput` 之间若会话翻面空闲，queue 报 `session_idle` 时消息既没进队也没起跑，调用方按"已受理"报告（send/back/delegate 三条路径同源） | **投递竞态窗口的闭环** | `session_idle` 分支改为重试一次 `reserveTurn`，仍失败则如实报 `failed`；三处调用方（send/back/delegate child）的失败文案要同步；加并发窗口回归测试 |
| 51 | ~~Task 0001 房间前端的边界（拍板 D9 不做）~~ **前提已消失**（2026-12-07 · Task 0005 删后端 room / Task 0061 删前端 room）：房间行、桶分组混排、mention 浮层都要随 room 一起删 | ~~房间前端的第二批~~ | 不做了。删除范围与替代模型（root session 子树 + 行上显示 feature）见 Task 0061 的背景文档 |
| 52 | ~~@ root 自己时前端不做乐观回显~~ **前提已消失**（2026-12-07 · Task 0005）：房间消息端点已删除 | ~~房间发送的乐观回显补齐~~ | 不做了；普通会话发送的乐观回显由既有的 `sendText` 路径负责 |
| 53 | 点会话行不改变分组头的选中项目（selectedProjectId 只由分组头/新建动作/URL 恢复设置）——Task 0015 在 `groups-panel.tsx` 的注释声称"点会话 → 同时选中它的项目"，实现里没有；多组环境在 `new-session-draft.mjs` 的折叠用例里暴露（该用例已按现状修，见 Task 0001 log） | **会话行点击是否应选中项目**（语义裁决） | 若裁决"应选中"：openSession 后 setSelectedProjectId(group.project.id)（一处）；若"不该"：修 groups-panel.tsx 里 Task 0015 的注释。两条路都要补一条多组环境的回归用例 |
| 54 | 本 Task 把后端 room 删了，但 `frontend/src` 仍有 4 处 **type-only** 导入指向 `src/room*.ts`（`App.tsx:74` / `hooks/types.ts:11` / `api/room-message-view.ts:14` / `views/room-speech-card.tsx:16`）。后端 `tsc` 绿，前端 `tsc` 红 | **前端 room 残留（Task 0061 的活）** | 由 Task 0061 删前端 room 时一并清掉；在它合并之前 `pnpm typecheck` 会红——这是**合并顺序约束**，不是缺陷漏改 |
| 56 | `lifeos_task_create_other` 跨 Agent 建 task 时**不校验**目标 Agent 是否在 feature 的 members[] 里（靠 `appendFeatureTaskEntry` 把 tasks[] 写上当作"参与了这个需求"的事实） | **跨 Agent 建 task 的成员语义** | 若用户认为"必须在 members[] 里才算参与"，则加一道隐式补写 + 一条测试；当前判断是不加（多两次调用、且 tasks[] 本身已是事实），等用户裁决 |
| 57 | `scripts/readme-shots.mjs` 的 `06-room` mockup 仍是一段房间界面的静态 HTML（不 import 任何模块，只产 README 图） | **README 素材里的房间设计稿** | Task 0061 删前端 room 时决定：删掉这张图，或改成 root session 子树的稿；在此之前它不影响任何代码路径 |
| 58 | ~~`src/session-dispatch.ts` 没有生产调用方~~ **已接线**（2026-12-08 · Task 0005：messages 路由改调它，第二份实现删掉）。`src/mention.ts` 也已删除（@ 暂缓，见 #67） | ~~投递模块的接线~~ → 剩一件事：@ 功能本身仍暂缓 | 等用户重新提出 @ 需求时，在 `dispatchToSession` 之上接入解析与入口；能力已在，不需要重建 |
| 59 | 子边回填是一次性全量扫（所有 Agent × 所有 project 的会话）。实测 **228 个会话 ≈ +3.4s**；已改成**后台跑不阻塞启动**并打耗时日志（2026-12-08 · Task 0005），但扫描本身仍是全量 | **回填在会话数上千时的启动成本** | 需要时改分批/增量：按 agent×project 分片、每片之间让出事件循环；或只扫「可能产生边」的时间窗（按文件 mtime 过滤）。**先看日志里的 elapsedMs 到多少再定阈值**（§3.13：不拍数字） |
| 68 | 安装副本 `~/.lifeos/projects/lifeos/knowledge/architecture/agent.md` **落后仓库模板**：模板有「跨 Agent 建 Task」段（含 Task 0001 的新口径），安装副本整段没有；`~/.lifeos` 的主区工作树还有大量未提交改动（home 仓 HEAD 里 todo 只到 #45，主区已到 #59） | **安装副本与仓库模板的漂移**（不只这一个文件） | 不要在安装副本上手工补单段（会造第二份正文）；找一次 `pnpm home:install` 的时机整体对齐，失败/被改的文件先列出来再决定 |

| 60 | ~~场景一 M1 前端靠 `/api/agents` 的 `external.enabled` 显示“Agent 对外开关”，但该接口不返回这个字段~~ **已解决**（2026-12-09 真 API 核读：`dev/coder/.../0006 @ b7e599c` 的 `GET /api/agents` 与 `/api/agents/:id` 都返回 `external.enabled`；UI 读回 4/4） | ~~`/api/agents` 暴露 external.enabled~~ | 完成：开关写后刷新不丢（证据见 Task 0002 `evidence/real-api/ui-readback.mjs`）；本条保留一行作溯源，可删 |
| 61 | 访客列表行的 `userCount` / `sessionCount` 是前端与后端的**口径约定**（契约 §7 没写字段名），M1 只有前端 mock 实现 | **`/api/guest/invites` 带上 userCount/sessionCount** | 后端按契约 §6 的 `guest_users` / `guest_sessions` 聚合（一个 SQL 或两次 count）；字段名若变，前端只改 `api/guest.ts` 的 `GuestInvite` 与 mock |
| 62 | 契约 §7 只有 `disable/enable`，`pending` 用户没有"批准"动作，前端只能显示「待批准」——开 `requireApproval` 的邀请码会把人卡住（M4 才做批准） | **访客用户的批准动作** | M4 落地时加 `POST /api/guest/users/:id/approve`；前端在用户行加「批准」按钮（与禁用同一动作组），并把 `/g` 的 pending 屏的"重新检查"接到新状态 |
| 63 | 访客页与设置·访客没有进 `scripts/visual-matrix.mjs` 的取景框（新取景框 = 4 主题 × 新基线，需人眼确认） | **访客/设置在视觉矩阵里的取景框** | 在 `frontend/dev/design-system.html` 加 `data-shot-zone`（静态壳、零用户数据），跑 `--update` 后逐张人眼确认；在此之前这三屏只有任务证据里的整页截图 |
| 64 | **已解决（2026-12-09 v1.3）**：契约升 v1.3 明确公开端点恒 200 `{valid,reason}`；前端 `resolveMode()` 改判「200 且 valid 是布尔」，`guestAuth.invite()` 对 `valid:false` 抛 `invite_invalid`。原记录：`GET /api/guest/invite/:code` 在**无效码**上恒回 `200 {"valid":false,"reason":"invalid"}`（有效码同形 `valid:true`），而契约 §8 写的是 `401 invite_invalid`。前端 `api/guest.ts` 的模式探测就是按 401 判"后端就绪"，于是**真后端在也判成 mock**（设置页/访客页静默用演示数据，界面有「演示数据」标记）。2026-12-09 实测：`curl :43133/api/guest/invite/__probe__` → 200，UI 顶栏出现「演示数据」 | **invite 公开端点与模式探测口径对齐** | 二选一，由架构师定：① 后端按契约 §8 对无效码回 401+`invite_invalid`；② 契约改成"公开端点恒 200 + `valid` 字段"，前端把探测改成看 `valid === false`（都只改一处：`api/guest.ts` 的 `resolveMode` 或后端路由） |
| 65 | **已解决（2026-12-09 v1.3）**：错误信封统一 `{error:{code,message}}`（mock 同形），`request()` 改读 `body.error`。原记录：`/api/guest/*` 的错误信封是 `{error:{code,message}}`（实测 `GET /api/guest/me` 未登录 → 401 `{"error":{"code":"invalid_credentials","message":"请先登录"}}`），而契约 §8 的示例与前端解析都是扁平 `{code,message}`。后果：错误码全部落到 `request_failed`，用户看到"操作失败（request_failed）"而不是可行动文案（`invite_invalid`/`user_exists`/`rate_limited` 全部失效） | **错误信封统一** | 后端改扁平（契约形状），或前端 `request()` 加 `body.error` 兼容分支（一处，`api/guest.ts`）；同时 `/me` 未登录用 `invalid_credentials` 语义偏"凭据错"，建议 `unauthenticated`/`not_logged_in`（契约 §8 没列，需补一行） |

| 66 | ~~真后端 M1 没有 `GET /api/guest/sessions`（404 `text/plain`），访客首页 `Promise.all` 整体失败 → 错误条 + 范围列表空~~ **已按拍板降级**（2026-12-09）：`loadScopes()` 改 `allSettled`——`scopes` 失败仍报错，`sessions` 失败只显示空态；M2a 接上该端点后自然消失 | ~~访客首页对未实现端点更稳~~ | 完成（commit 555f76d）；`/scopes` 的 `label`（`agentName · projectName`）拼接留给 M2c guest shell |

| 69 | `node scripts/reference-check.mjs` 在 Task 0014 之后仍有 **6 条预存红**（不是本次引入）：C4 磁盘上有 5 个未登记副本（`dify` `ds-bot` `folo` `karakeep` `openbot`）+ C3 `baseline.md` 里 `dify@2ab88fd` 引用了未登记的参考。本次只清掉了自己引入的 2 条（`oh-my-pi` / `orca`） | **参考体系预存红清零** | 逐项二选一：要用的补 `index.md` 登记 + `baseline.md` 场景行（如 dify、openbot），不用的 `rm -rf ~/.lifeos/reference/<name>`；dify 的引用要么按当前副本 commit 登记、要么改写成已登记版本。做完应只剩 C5 过期提示 |

- [ ] 可选：用 Tauri/Electron 薄壳包住 Life OS 现有 Web 地址做桌面应用（零架构改动，用户想要桌面图标时再做）
- [ ] #0044（0020 遗留）：房间发送逻辑主人/访客各一份（room-view.tsx 组件内 / guest-room.tsx 组件内）——0018 合并后统一提炼到 api 层（一个形状一处实现，api.md 2.7）

- [ ] #123（2026-12-14 · 用户拍板「先登记，后面再完善」）**Feature 文档体系：四份说明书 + 索引 + 协议条文**
  已立项在 `architect/lifeos/f-bhbk56tf7gmx/0008`（背景已写：7 个 feature 实查、四份模板骨架、索引落点），**暂停**。
  **要做什么**：① 协议 §3.7 增补四份文档 + `feature.json.status`；② `projects/lifeos/docs/features.md` 索引；
  ③ 先补「Agent 对外访问」的四份，其余按条开 Task。
  **触发条件**：R2 收口 + 回执兜底落地之后（当前两件在飞，先不占人手）。
  **为什么记在这**：用户要的是"以后每个 feature 都有说明书"，这是**制度**不是一次性活；不登记就会忘（C5 家族）。

- [ ] #124（2026-12-14 · 用户拍板"先登记，还没想清楚"）**回执"催一次"（方案 B 的窄版）= 可选优化，不在本批**
  用户看了 D4 后认为"系统检查标识、逼它补上"**可能**比纯兜底好，但**没想清楚**，先登记。
  设计已写在 `architect/lifeos/f-bhbk56tf7gmx/0009/01-设计-回执兜底.md` **§10**（含机制位置、三个坑、对比表）。
  **当前不做**：先只做 A（系统兜底，保证"至少一次"）。
  **三个坑（做时必须一起解）**：① 催账消息不得与真实消息批合并（会混成一轮）② 上限一次 ③ 零副作用（不通知/不进房）。
  **触发条件**：实测"主动回执率" < 60%，或出现"回执内容即交付物"（签收/计费）的场景。
  **开工前必须解决的四处（reviewer 0004 第二轮实测，`02-检视意见.md` §8）** —— 我原以为"塞一条即可"，**不成立**：
  ① `TurnOrigin` 只有 user/guest/agent/batch（`src/turn-origin.ts:31-106`），**没有 system 种类**；冒充 user/agent 会让 `speakerSection`（`:398`）说错话；新开一种要同时接 `parseOrigin`（`:132-190`）、`speakerSection`、`originLabel`（`:226-235`）、前端消息映射；
  ② `dispatchPendingAfterTurn` **只在 `ending === "done"` 下发**（`src/queue-dispatch.ts:354`）——异常/打断的回合里，塞进去的催账消息根本不会跑；
  ③ "单独成一轮"在现有派发里**做不到**：取批按预算拿队首 k 条（`:371-408` `takeQueuedBatch` 无 per-item 排除），要排除就得改这个**唯一派发函数**；
  ④ 收尾时 slot 已释放（`src/agent-host.ts:1488-1496`），空闲入队缺省回 `session_idle`（`:1942`）——"塞一条"还差一个 `whenIdle:"enqueue"` + "谁来触发下发"。
  → **所以 #124 的实际工作量是三件**：新增 origin 种类 + 改取批决策 + 定义下发触发点。不是"调一个 enqueue"。

- [x] #125（✅ 已做（0038：rotate 对房间码 400））2026-12-14 · 0023 反串讲发现）**后端 `POST /api/guest/invites/:id/rotate` 对房间码不设拦**
  `rotateInvite` 不判 `roomId` → 房间码也能被"原地换 code"。
  前端已把房间码的轮换入口收口到分享卡片（0023 D4），所以今天**只有直接调 API 才碰得到**，且 owner-only，风险低。
  **但它违反「一房一条未撤销房码」不变量**（原地换码保住 `invite_id`，与卡片的"撤旧建新"语义相反）。
  **要做什么**：`rotateInvite` 遇 `room_id` 非空 → 400 `invalid_request`（房间轮换归 `src/rooms/share.ts`）。
  **触发条件**：D4 合并后看实际暴露面；或有人报"房间码莫名换了"时立刻做。

- [x] #126（✅ 已做（0040：check-bundle-size 两列，剔除 hash））2026-12-14 · 0023 实测发现）**`check:size` 把"chunk 文件名的 hash 抖动"算进首屏预算**
  现象：只改 `rooms-panel`（lazy chunk）里的代码 → 主 chunk 里那句 `rooms-panel-<hash>.js` 的**字符串长度变了** → 首屏 gzip **+1 B**。
  0023 做了对照实验（同工具链在基线原样 build = 229475），证明 +1 B 与代码增量无关；我合并后复测又回到 229475。
  **代价**：余量只剩 525 B 时，±1~2 B 的抖动会让人误判"我加了首屏代码"（或反过来掩盖真增量）。
  **要做什么**：`check:size` 在 gzip 前把 8 位 chunk hash 归一化（`/[A-Za-z0-9_-]{8}\.js/g` → 占位符），
  或在报告里分两列「剔除 hash 的主 chunk」/「含 hash 的实际字节」。
  **触发条件**：`#118`（拆 App.tsx）之前——那时要精确测量拆出来的收益。
  **对照实验（reviewer 0003，2026-12-14）**：只在 **lazy chunk**（rooms-panel）里改一个字符串、
  首屏代码零改动 → 入口 chunk hash `index-gqrVJhYC` → `index-ICig7Jtt` → 合计 **229486 → 229478（−8 B）**。
  ⇒ 同一份代码不同构建可差 ±10 B 量级；514 / 525 两个读数同属抖动带。**再有人报 1~10 B 波动，直接引用本条，不当缺陷。**

- [ ] #127（2026-12-14 · 用户拍板「先登记，先不动」）**"撤销链接"的语义要不要改成删码删人**
  现状：撤销 = 软撤销（`UPDATE guest_invites SET revoked_at`），码失效、人留、消息留。
  用户提出的另一种：撤销 = 删码 + 删该码带来的访客 + 成员关系（"都删了"）。
  **三种模型**：A 软撤销（现状）/ B 强撤销（删码删人，不可逆，历史作者名会变 id，除非加名字快照）/ C 删码人留（入口关闭，可用登录码回）。
  **B 的三条代价（实测坐标）**：① 不可逆；② 消息作者名来自**当前成员列表**（`room-view.tsx:279-287` 查不到回落 id）→ 历史变 id 墙；③ 重分享后老朋友是新 userId，旧消息不认识他。
  **触发条件**：R2 交付后用户试用反馈；或出现"链接泄露要彻底清人"的真实需求。

- [x] #128（**已被 #145 取代**）2026-12-14 · 用户拍板「先不动，不影响先交付」）**C1：借道登录不校验一次性码**
  事实：`src/guest/routes.ts:186-221` 的 P0-2 分支在 `verifyLoginCode` **之前**返回；实测**错码 000000 也 200**，签 30 天 token。
  → 撤销后的链接 = 知道某成员 username+email 就能无限次换会话（**成员登录券**）。
  **选项**：A 维持（换设备方便）/ B 借道也要一次性码（撤销即真撤销）。
  **当前决定=A（先交付）**，风险已知并记录。**触发条件**：接入真实外部用户前必须复查（这是我们自己的安全底线，不是别人的）。

- [x] #129（**已被 #145 取代**）2026-12-14 · 随 #127 一起定）**D2：撤码/轮换后老成员新设备进不来**
  事实：已撤码落地页**没有登录表单**（`guest-portal.tsx:163-175`）；轮换出的新码按 `invite_id` 找不到老用户（`guest/routes.ts:224`）；唯一出口是"恢复旧码"（管理界面无此按钮）。
  **修法**：invalid 相位加「已是成员？用登录码登录」入口（纯前端，后端已支持）。
  **触发条件**：与 #127 一起决定；若选 B（撤销删人）则本项只对**轮换**场景有效。

- [ ] #130（2026-12-14 · reviewer D5）**pending 访客在批准前就是房间成员，`/api/rooms/*` 不看状态**
  事实：注册即入房（`src/guest/users.ts:175,200-202`），而 `/api/*` 的 principal 解析不查状态（状态闸只在 `/api/guest/*`）。
  → `requireApproval=true` 的房间码，pending 用户能读能说（契约的 `403 user_pending` 只拦访客段）。
  **今天只能靠直接调 API 制造**（UI 保存被 D4 挡住，已修）。
  **触发条件**：做"申请加入/审批"功能时一起修；或有人真用 `requireApproval` 房间码时立刻修。

- [ ] #131（2026-12-14 · reviewer 0005 提，我认）**会话行/通知里"模型或网络不可达"与"任务失败"不可分辨**
  现象：`frontend-developer` 12-13 有两个会话显示失败，真因是 `Connect Timeout Error`（模型 API 的 IPv6 地址连不上），
  任务本身没失败。用户看到红点会以为"任务丢了/要重跑"，实际那两个 Task 后来都在别的会话做完了（0016 / 0018）。
  **要做什么**：失败原因里区分**环境类**（模型/网络/凭据不可达）与**任务类**（模型说了话但结论失败），
  行上/I don't通知里给不同文案与不同处理建议（前者"检查网络后重试"，后者"看会话里发生了什么"）。
  **判据**：造一个 DNS 不通的模型配置 → 会话行文案能说出"网络/模型不可达"，且**不**建议"重新派活"。
  **触发条件**：R3 期间顺手做（属体验改进，不阻塞）。

- [ ] #132（2026-12-14 · 用户拍板「先注意，不做」）**同一浏览器里，「访客 cookie 顶掉本机主人」**
  事实：`pickPrincipal` 序为 user → guest → (loopback && !requireLogin) → anonymous（`src/identity.ts:52-77`）。
  主人本机身份是**第三种**（无 cookie），所以同一 origin 上一旦有 `lifeos_guest`，主人就变访客（房间 403 / 助手数 0）。
  **这不是 bug**，是"一个 origin 一套 cookie"的必然；当前只影响**主人自己测分享链接**这一个场景。
  **当前决定**：A —— 用无痕窗口看访客视角 + 0025 的逃生口（主人壳横幅「你现在是访客身份 [回到主人]」）。
  **反转条件（任一条出现就做 B）**：① 主人/用户**第二次**被自己顶掉；② 真正把实例交给**别人**用；
  ③ R3 之后访客长期在多个房间出现。
  **B 的做法**：访客客户端请求显式带标记（`x-lifeos-identity: guest`），服务端**只有看到标记才认 guest cookie**；
  WebSocket 用 URL 参数带同一标记（浏览器 WS 不能加 header）。

- [x] #139（✅ 已做（0041/0042：home:check 门禁 + 存量收敛 250→35））2026-12-15 · **第四次**同族复犯后立）**项目层规范写进 home = 会被 home:sync 静默回滚**
  实测：`src/home-sync.ts:118` 判定 `overwrite` → `src/home-sync.ts:133` 用 `cp(source, target, { force: true })` 覆盖。
  即：写进安装副本（`~/.lifeos/projects/<pid>/specs/`）而模板没有 → **下一次 `pnpm home:sync --apply` 覆盖回模板版本**。
  复犯四次：0036（api.md / agent.md）、0027（testing §2.15）、0028（backend 2.28）、0040（§2.32 / §7.11）。
  **要做什么（结构性，不靠提醒）**：在 `pnpm test` 里加一条门禁——
  「**home 的 specs 必须在模板里存在且同内容**」：扫 `~/.lifeos/projects/*/specs/**`，
  模板缺或内容不同 → 红，错误信息写「要么搬进 `Code/lifeos/.lifeos/`，要么别写在那里」。
  **判据**：故意往安装副本塞一份假 spec → `pnpm test` 必须红并指名该文件。
  **为什么这条比"再提醒一次"强**：提醒已失效四次；**能被机器检查的规则才会被遵守**。

- [ ] #140（2026-12-15 · 0041 之后我改的方案）**`home:sync` 覆盖"home 有未提交改动"的文件时要拒绝并说明**
  背景：四次复犯（0036/0027/0028/0040）的形态都是「**模板已有该文件、改的是 home 副本**」→ sync 会覆盖 = 静默回滚。
  0041 的门禁只查 `extraInHome`（模板没有、home 有），**抓不到这一类**。
  **为什么不做"内容漂移"门禁**：判"谁更新"不可靠（mtime 会被 `git checkout` 重置），硬做会造假阳性。
  **改做**：`applyHomeSync` 在 `overwrite` 前检查目标文件在 home 仓里**是否有未提交改动**
  （`git -C <home> status --porcelain -- <rel>`）；有 → **跳过并报告**「该文件在安装副本有未提交改动，先确认要保留还是丢弃」，
  除非显式 `--force`。
  **判据**：在临时 home 改一份 spec 不提交 → `home:sync --apply` **不覆盖**并打印提示；`--force` 才覆盖。
  **触发条件**：现在就能做（半小时级）。

- [ ] #141（2026-12-15 · 0041 真机首跑发现）**`home:check` 存量 247 处红要定性**
  真机 `pnpm home:check` == 247 存量 + 2 真阳性（后者是 `workspace/specs/robot-car-control/`）。
  存量主体是 `interaction-harness/**` 缺 `AGENTS.md`（飞轮/概念空间等**活数据目录**与模板文件混居）。
  **风险**：一直红 = 没人看（"死断言红久了没人看"同族）。
  **要做什么**：按类别统计 → 每类三选一处置（补文件 / 缩检查范围 / 进已知噪声清单），**结论写进 check-home 注释或 spec**。
  **触发条件**：0041 的存量分类表出来后；或下次有人真的需要 `home:check` 变绿时。

- [x] #142（✅ 已做（0043：入队去重 + delivered 留痕））2026-12-15 · 实测 11 条同文重复后立）**同一条派活被重复投递 N 次，双方都在核对旧状态**
  现象：我给 coder 的一条"放行"消息，在对方会话里**变成 11 条同文**（带 `receipt: required`）；
  它逐条回执 → 我又收到 10 条重复回执 → 再回 → 再放大。多数轮次都在"对齐旧状态"，不是在干活。
  **代价**：真实指令被淹没（我的一次修 T6 的指令排在 11 条重复之后）；双方 token 与时间都被烧掉；
  更糟的是**时序错位**——它以为我没放行，我以为它在写。
  **要查的**（按可疑度）：
  1. **发起侧重投**：`lifeos_send` 在目标忙时"排队"（`delivered/queued`）是否被上层**重试**了多次；
  2. **队列合并放大**：`dispatchPendingAfterTurn` 的"一次吃完"会不会把同一条 origin **重复拼进** batch；
  3. **回执兜底叠加**：R1-126 的兜底回执 + 主动回执是否各发一次（同一 callId 未去重）。
  **判据**：同一 `callId` 在目标会话里**出现次数 = 1**（现在实测 >1）。查 `src/queue-dispatch.ts` + `src/agent-tools.ts` 的 dispatch 路径。
  **顺带的口径改进（立刻可用）**：**确认类 / 放行类消息一律 `receipt: "none"`**——只在需要结论时才要回执。
  **已排除一处**（2026-12-15 我核过）：`takeQueuedBatch`（`src/session-queue.ts:316-329`）在 `serial` 锁内**读-删-写**，
  取走的条目会从队列里移除——**不是"队列没删导致重投"**。
  剩余可疑：① 投递成功率判据（`dispatchPeerTurn` 在目标忙时反复入队？）；② 上层重试；③ 回执与原文各算一条。
  **追加判据**：在目标会话的 `state/queued/<agent>/<session>.json` 里，同一 `text` 的条目数应为 1。
  **2026-12-15 实测定位（我扫了目标会话 JSONL）**：同一 `callId` 的 `lifeos_turn_origin` 条目出现 **9 次**
  （`call_req_azp10` ×9、`call_req_azp11` ×3），而同 callId 只应 1 条。
  ⇒ **同一条消息被"开跑"了 9 次**（origin 在 runTurn 里写，9 条 origin = 9 次 run）；
  队列侧 `takeQueuedBatch` 是原子的（已排除），所以嫌疑集中在「**投递失败后整批放回 + 再投递**」
  或「**runTurn 失败但消息未标记已投递**」。
  队列文件此刻为空（已投完），复现方法：让目标会话在投递瞬间处于 running，观察 `restoreBatch` 是否反复放回同一条。
  **同日再查（时间分布）**：`call_req_azp10` 的 9 条 origin **不是挤在一起**，而是散在 **4 小时**里
  （15:34 / 15:53 / 16:43 / 16:46 / 17:59 / 18:06 / 18:42 / 19:27 / 19:35）。
  ⇒ 不是"一次投递写 9 条"，而是**同一条队列项在这 4 小时里被反复重新投递**（每次都真的开跑一轮）。
  嫌疑收窄到：**队列项被投递后没有从队列移除**（或移除失败被放回）→ 每轮收尾又把它捞出来跑一次。
  下一步：看 `takeQueuedBatch` 的返回是否在 `dispatchPeerTurn` 的失败路径里被 `restoreBatch` 放回；以及
  「已投递」是否有持久标记（`state/queued/*.json` 的 item 上有没有 deliveredAt）。

- [x] #144（✅ 已做（0044/0045/0046：批回执只发 required + 正文 200 字））2026-12-15 · **风暴的真正引擎**，我读代码定位）**批回执把我的助手回复原样发给对方 → 无限乒乓**
  坐标：`src/agent-host.ts:1505` `const conclusion = lastAssistantTextOf(...)` →
  用作 `deliverBatchReceipts({ conclusion })` 的正文，发给**每个批内发起方**；
  `lastAssistantTextOf` 定义在 `:1636-1643`（取本会话最后一条 assistant 消息的文本）。
  **后果**：我从 coder 那里收到一批排队消息 → 我这一轮对**用户**说的话 →
  回合收尾被当成"回执"原样发给 coder → coder 回一句话 → 又进我的队列 → 我再说 →
  **一条链可以永远循环**。这解释了 11 条 / 13 条 / 8 条重复：不是投递重试，是**双向乒乓球**。
  **要改**（三选一或组合）：
  1. **只在对方 `expectsReceipt === "required"` 时才发批回执**（现在是只要批里有 receiptTargets 就发）；
  2. **回执正文改成有界摘要**（如前 200 字 + "……见会话"），不搬运整段回复；
  3. **对"纯通知/状态类"轮不发回执**（例如本轮没有任何工具调用、也没有结论性输出）。
  **判据**：造 A→B→A 两跳场景，**第三跳不再发生**（B 收到 A 的回执后回复 A，A **不再**自动回 B）。
  **为什么优先**：它比 #142（重复入队）更根本——#142 只是同一条重复，#144 是**永不停止**。

- [ ] #145（2026-12-15 · **用户拍板：撤销 = 不再允许登录**，取消 P0-2 借道）**撤销语义改 + 靠「审核关卡」控制谁能进**
  用户原话：「如果我撤销链接，那一定说明我不希望别人登录了；如果我希望别人登录，我就不能撤销链接。」
  「防范的是：我分享出去的链接，预期只是**我需要的人**来访问 → 注册后**加审核关卡**（我通过才能用）。」
  「真的不想要这个分享了，就把链接以及下面所有内容删掉，但**已注册用户保留**（用户与被邀请者已分开管理）。」
  **要改的三处**：
  1. **删掉 P0-2 借道**：撤码后成员不再能"用户名+邮箱"登录（`src/guest/routes.ts:186-221` 那段分支）—— #128 的洞随之消失；
  2. **注册审核关卡可用**：`requireApproval` 目前已存在于 `guest_invites`，但**房间分享码不支持**（`/api/rooms/:id/share` 只收 expiresAt/maxUses）→ 要加 `requireApproval` 参数 + 分享卡片开关；
  3. **修 #130**：`pending` 用户**目前就能读/写 `/api/rooms/*`**（`/api/*` 的 principal 解析不看状态）→ 审批前必须挡住。
  **#129（撤码后换设备进不来）随 1 一起失效**：不借道 = 撤销后本来就进不来（预期行为）。
  **状态**：已登记，**暂不做**（用户：先做基础功能）。

- [x] #128（**已被 #145 取代**）：借道登录不校验一次性码 → 用户拍板直接取消借道
- [x] #129（**已被 #145 取代**）：撤码后换设备进不来 → 不借道后即预期

- [ ] #146（2026-12-15 · **用户问「之前规划过刷文档的 todo 吗」时发现：没有**）**文档里的工具名/引用要与实现对齐（可机器查）**
  实例：`lifeos_send` 的 promptGuideline（`src/agent-tools.ts:1743`）叫 agent 先调
  **`lifeos_session_list`** —— 该工具**不存在**（`grep -rn lifeos_session_list src/` 只有这一行命中）。
  ⇒ 一条真实规则**静默失效**：模型列不了会话 → 每次默认 `kind:"new"`。
  同类风险：规范/知识/任务书里写的工具名、文件路径、命令可能早已改名。
  **要做什么**：一条 `pnpm test` 门禁——扫 `src/**` 的说明文本 + `.lifeos/**/specs|knowledge` 里的
  `lifeos_[a-z_]+` token，**必须**在已注册工具名集合里（白名单豁免「历史/被删」语境）；命中未知 → 红并指名文件行。
  **判据**：把 `lifeos_session_list` 阉掉（如果它真存在）或塞一个假 `lifeos_foo_bar` 进规范 → `pnpm test` 红。
  **状态**：已登记；**先做 0048 补上真工具**（同一天），门禁留到下次文档整理时做。

- [ ] #147（2026-12-15 · 用户「那加一个吧」）**刷文档：把 specs / knowledge / 工具说明 与实现过一遍、对齐**
  起因：`lifeos_session_list` 这条**悬空规则**（文档叫 agent 调一个不存在的工具）暴露了一整类毛病——
  **文档写完之后没人再核对它跟实现对不对得上**（#146 是它的机器门禁，本条是**内容**那半：逐份**通读 + 对齐**）。
  **要做什么**（一次性盘一遍，不是制度）：
  1. 清单：`projects/lifeos/specs/**` 与 `knowledge/architecture/*.md` 里**引用了具体坐标**的部分
     （工具名 / 接口路径 / 字段名 / 文件名 / 命令行）；
  2. 逐条对照现行代码（`grep`/读），不一致的**就地改**或**标明已废弃**；
  3. 顺手过：`src/agent-tools.ts` 各工具的 `description` 与实现是否一致；
  4. 产出：一份「核对表」（哪份文档、核了几条、改了几条）放 `knowledge/` 或 `cases/`。
  **判据**：能指出"哪几份重读了"，且 `#146` 的门禁能扫出 0 处悬空引用。
  **状态**：已登记，**等 #146 门禁落地后一起做**（先有尺子，再量）。

- [ ] #177（2026-12-16 · T3 收尾时发现）**队列里 Agent 来源的项仍可「编辑/立即发送」**
  T3 只给 `schedule` 来源收起了这两颗（`api/run-facts.ts` 的 `queueItemEditable`）。Agent 排的队同样**不是你写的**，
  改它/提前发它也是伪造来源。**要做什么**：把判据从“不是 schedule”改成“是不是当前用户本人”，
  并给出 owner 视角（`from.kind === "agent"` 是否允许“改派/撤回”而不是“编辑”）。
  **判据**：Agent 排队项没有铅笔；删除/调序仍在；`frontend/test/schedule-speaker-ui.mjs` 的 3g 改成新口径。
  **状态**：已登记（T3 任务书只点名 schedule，未擅自扩大）。

- [ ] #178（2026-12-16 · T3）**加 `clock` 语义图标，把定时任务的 `⏰` 字符换成 `AppIcon`**
  现状：消息头用 `⏰` 字符（首屏预算下最小实现）。**要做什么**：`design/icons.tsx` 的 `ICONS` 加 `clock`，
  `icon-sets.tsx` 两张表补 lucide/phosphor 映射，`pnpm gen:icons`，`pnpm lint:icons`。
  **判据**：消息头显示图标而不是 emoji；48 张视觉矩阵无漂移或已确认。
  **状态**：已登记（emoji 在三个图标集之外，换主题时不跟）。
- [ ] #179（2026-12-16 · T3 收尾）**首屏余量只剩 243 B：下一件前端功能前先做一次「首屏下沉」**
  T3 为进 230000 B 把 `SelectionToolbar`（5.8 KB）下沉成 lazy chunk（省 360 B），余量 131 → 243 B。
  **要做什么**：盘一次入口还有哪些“点了才会打开”的模块（`DisplayPrefsPanel` 5.5 KB、`NoticesPanel` 4.9 KB 仍是静态 import），
  一次下沉 ≥1 KB，把余量拉到 ~1.5 KB。**判据**：`pnpm check:size` 余量 ≥1 KB；`test:ui`/`test:visual` 绿。
  **状态**：已登记（不是 T3 的范围）。
- [x] #151（2026-12-16 · T2 实现时发现；原记 #148，reviewer 发现与 T3 撞号后重编号；**T5 已实现**）`config_changed` 行新开 seq —— `updateScheduleOp` 写 `config_changed` 前 `schedule.seq += 1`（`plannedAt` = 旧 nextRunAt、`firedAt` = now、带 before/after）；`test/schedule-tools.test.mjs` S-12 锁住。
- [ ] #180（2026-12-16 · T5 实现时发现，登记在 #151 之后；main 最新为 #147，T4 已用到 #151）**`Schedule.title` 与文档标题会漂移**
  **是什么**：`title` 只在 `create` 与 `update{task}` 时从 `schedules.md` 的 `## S1 <标题>` 抓一次并落盘。
  用户事后**改文档里的标题**（很常见：事项描述变了）不会回写已有的 `Schedule.title`，唤醒文案首行仍是旧标题；
  `list` 显示的也是定义里那份（不是文档里的）。
  **要做什么**：二选一——① `run`/唤醒前现读文档取标题（多一次文件读，但永远新鲜）；
  ② 保留落盘副本，加一条 `update{refreshTitle:true}` 或让 `list` 旁注文档标题与定义标题不一致（`⚠`）。
  **判据**：改文档标题 → 下一次 `list`（或唤醒文案）能看到新标题，或明确标出不一致。
  **状态**：已登记；等 architect 选口径（①/② 都改不动数据形状，① 更简单）。
- [ ] #157（2026-12-16 · 用户：「先登记吧，这里有点混乱了，后面我们再来优化」）**邀请码与用户权限模型：权限从「码」搬到「人」**
  讨论稿：`agents/architect/.../tasks/0010-.../08-邀请码与用户权限模型.md`（含现状坐标、目标模型、影响面、Q1–Q5）。
  **现状（代码事实）是混合口径**：
  - **跟人（快照）**：`grants`（注册时从 `invite.allowed` 复制）、`room_members`、会话 `owner_principal`、`guest_users.status`；
  - **跟码（实时）**：建/读会话的 scope 判据 `isScopeAllowed(invite.allowed)`（`guest/sessions.ts:104-133`）、
    工具角色 `inviteRoleOf(inviteId)`、`/api/guest/scopes` 列表（`guest/routes.ts:354-358`）。
  ⇒ 后果：**同一个码下的用户无法单独配权限**；改码时"列表/会话变了，但 agentPolicy 没变"（或反之）；角色只能整码改。
  **目标**：邀请码 = 入场券 + 注册默认值；用户 = 权限真身（grants + room_members + 角色）；**改码不回溯已注册**。
  **要改**：① `/api/guest/scopes` 改读 grants，并加「scopes == grants」断言；② 角色下沉到用户（tool 守卫改用 userRoleOf）；
  ③ 新增 owner-only 用户管理端点（scopes / rooms / role）；④ 前端"用户行展开配置"；⑤ 房间分享双语义（默认房 / 给某人开房）。
  **待拍板**：Q1 默认值还是手工；Q2 是否回溯（建议不回溯）；Q3 房间双语义；Q4 角色粒度（建议每用户一个）；Q5 邀请码可编辑（只改默认值）。
- [ ] #158（2026-12-16 · 0035 自报，未进验收清单）**「join 失败恢复后再点加入 → 自动进房」时序不稳**
  现象：`refreshGuestWorkspace()` 与 `setGuestRoomActive()` 的时序 —— 加强断言稳定红；正常路径（首次点加入）是绿的。
  位置：`frontend/src/App.tsx`（0035 的加入横幅分支）+ `guest-join-banner.mjs` 的 4b 断言。
  **要做什么**：把「加入成功 → 刷新 workspace → 进房」收成一个顺序明确的函数（先刷新完再置 active），并让 4b 转绿。
  **判据**：4b 连跑 3 次绿；正常路径不回归。
- [ ] #148（2026-12-15 · 用户问"完整历史里 prompt 分几个区"时发现）**`PROMPT_REGIONS` 漏登记两个区 → 完整历史显示「未登记区域」**
  事实（会话文件 290 条 system 消息累计出的 section 集合）：实际有 8 个 section
  （`preamble / skills / cwd / tools / rules / lifeos_interaction_harness / lifeos_current_speaker / docs`），
  而 `frontend/src/api/prompt-regions.ts` 的 `PROMPT_REGIONS` 只登记 6 个 →
  **`lifeos_current_speaker`（本轮谁在说话）** 与 **`docs`（Pi 文档索引）** 落到「未登记区域」红标。
  代码注释自己写了「P1 会补：未登记区红标 + 测试（payload 出现未登记 section 就失败）」——**测试没写**。
  **要做什么**：① 补登记两个区（label + owner + assembledBy + code）；
  ② **门禁测试**：`buildPromptParts` 产出的 section key 必须全在 `PROMPT_REGIONS`（反则红）。
  **判据**：删掉登记里一条 → 测试红；完整历史不再出现「未登记区域」。
- [ ] #149（2026-12-15 · architect 复跑 e2e:r2 时发现）**`e2e:r2` 条5a 不稳定（约 1/3 概率红），main 上就有**
  症状：`条5a fail` → `locator('[role="dialog"][aria-label="房间成员"]').getByRole('button', { name: '关闭' })
  resolved to 2 elements`；随后 `条4 fail`（上一步的覆盖层未清）。
  实测：**主分支（2a4f805）3 次里 1 次 FAIL；0029 分支 6 次里 2–3 次 FAIL** → **不是 0029 引入的**，是存量 flake。
  已知：report 把 playwright 报错截到 300 字符，第二元素是什么看不清。
  **要做什么**：① 失败时打全错误（或截图 + dump DOM），看第二个 `房间成员` 对话框从哪来；
  ② 修根因（重复挂载 / 双重打开）或修测试；**不许**用 `.first()` 盖掉。
  **判据**：连跑 10 次 `pnpm e2e:r2` 全 6/0/0。
- [ ] #150（2026-12-15 · 用户：「加了 feature 之后，prompt 组装 + 相关文档说明需要联合审查一遍」）**「Prompt 组装及其相关文档」刷新**
  起因：feature 层是后加的；prompt 组装（`src/assembly.ts`）与协议 §9 / §4.3、`prompt-regions.ts`、
  AGENTS.md 的「场景入口地图」、knowledge 的路径说明——**这几处是一年多里分别长出来的，没有一起对过账**。
  本次只登记（与 #147 刷文档同族，但它只刷内容；这条是**组装本身 + 它的说明**）。
  **已知问题（今天查出来的，全部带坐标）**：
  1. **`PROMPT_REGIONS` 漏登记 2 个区**（= #148）：实际 8 个 section（`preamble / skills / cwd / tools /
     rules / lifeos_interaction_harness / lifeos_current_speaker / docs`），注册表只有 6 个 →
     后两个在「完整历史」里显示「未登记区域」；注释里说好的门禁测试没写。
  2. **加载顺序与协议不一致**：协议 §4.3 写 `Agent 本身 → 共享 workspace → 共享 project → feature →
     Agent × project → Task`；`src/assembly.ts:194-205` 实际是
     `共享 workspace → 共享项目 → Agent×项目 → **feature** → Task`（代码注释还写「按协议 §4.3 插在 Agent×项目之后」）。
     **两者必有一错；先定谁对，再改另一处。**
  3. **知识路径说明过期**：`projects/workspace/knowledge/reference-projects.md` 仍写「唯一根 `~/Code/reference/`」；
     现行登记层是 `projects/lifeos/knowledge/references/index.md`（唯一根 `~/.lifeos/reference/`，122 项）。
     两份文件对同一件事说两个答案。
  4. **悬空引用**：skill `reference-digest`（`agents/architect/skills/`）第一步说「从 `matrix.md` 找到功能格」——
     **全仓没有 matrix.md**（同 `lifeos_session_list` 一类，见 #146）。
  5. **architect 自己的层是空的**：`agents/architect/projects/lifeos/specs/index.json` = `{"specs": []}`，
     `knowledge/` 只有 AGENTS.md；skills 2 个（reference-digest / task-brief）、tools 只有 AGENTS.md。
     Task 0007（f-default）设计的「四区」（identity / skills / specs L3 / tools）只落了两区。
  6. **装配体积与分级**：实测 harness 区 **50,606 字符/轮**（protocol 20,927 + workspace 规范 15,798
     + project 规范一索引 1,785 + 项目 AGENTS 5,667 + 类型规则 3,016 + Task 1,709 + 说明索引 1,197 + …）。
     project 16 份规范**全部按需**（只给索引行）；`knowledge/cases/flywheel/concept-space/memory/tools`
     **只有目录名**（正文不注入）。→ 要不要瘦身/加必读，一起定。
  7. **文档没说清「历史只记变化的段」**：会话文件 290 条 system 消息里，完整 `lifeos_interaction_harness`
     只在第 1 条出现（135,690 字符；现在 50,606）；之后几乎都只有 `lifeos_current_speaker`。
     翻历史的人会以为「没加载」——应在协议 §9 或说明里写一句。
  8. 与 **#147（刷文档）/ #146（文档里的工具名门禁）/ #148（PROMPT_REGIONS 门禁）** 互为三块：
     #146/#148 是门禁（机器查）；#147 是内容（specs/knowledge 对不对）；**#150 是组装机制 + 它的说明**。
  **要做什么**：
  1. 画一张「**实际组装**（`src/assembly.ts` 逐步）vs **协议 §9 / §4.3** vs **说明文件**（AGENTS.md 场景入口地图、
     `prompt-regions.ts`）」三方对照表；不一致的逐条定谁是对、改错的那一方；
  2. 对上面 8 条逐个给结论（改 / 登记 / 不认）；
  3. 定几个开放题：protocol 要不要瘦身（占 20.9K/50.6K）；project 规范要不要挑几份升 `required`；
     `knowledge/` 要不要建 `index.json` + `required`；feature 层文档要不要出现在 prompt；
  4. 产出：一份审查结论文档（放 `knowledge/architecture/`）+ 改后的条文/代码。
  **判据**：对照表能逐行指到 `文件:行`；8 条都有结论；改完后 `pnpm test` 里的装配测试仍绿 + 新门禁绿。
  **状态**：已登记，未派。
- [ ] #151（2026-12-15 · **用户拍板：先登记、停手**——「基础功能还很多没开发，这是优化级别」）**0029/0030 拆 App.tsx 的收口：check:size 超 3,731 B，三选一待定**
  **现状（都还没合 main）**：
  - 0029 分支头 `878ae17`（S1 渲染 4 块 + mobile-nav/review/notices 三域搬走 → **App.tsx 7652 → 6216**；
    规范 2.43；5 条源码文本断言修复）；typecheck ✅ · 全量 test ✅ 3131/3122 · ui-contract ✅ 259/259
  - 0030 分支头 `8a49165`（check:size 修：`surfaces.tsx` 去掉 PeerPanel 静态 import → 走 SurfacesCtx；
    PeerPanel chunk 恢复）——**它基于 339f7a5，不含 878ae17**；若复活要先 merge 0029 头
  - 0030 部分交付已收口（App.tsx ≤2500 未达成 → 目标变更）
  **卡在哪**：`check:size` **233,731 > 230,000（超 3,731）**。
  根因（FD 实测）：`ctx` 传参的固有开销 — 78+69 字段 × 口径（对象字面量 + 顶部解构）× ~20 B ≈ 3.1 KiB；
  死 import 清理只减源码不减产物（tree-shaking）。
  **三选项（需用户拍）**：
  - ① 阈值 230,000 → 235,000（改「已拍板的线上目标」，要用户点头）
  - ② 在别处挣回 3.7 KiB（首屏找可懒加载的模块；不确定能否凑够）
  - ③ **回滚 0029/0030**（main 不动，App.tsx 保持 7652；预算保 229,869 / 余 131 B）——**architect 推荐**：
    懒加载切的是渲染块不是逻辑域，拆分收益有限；而预算只剩 131 B。
  **恢复条件**：基础功能做完后 / 下次动首屏预算（#118-2）时再回来拍。
  **别删分支**：`dev/frontend-developer/lifeos/f-bhbk56tf7gmx/0029`（878ae17）与 `.../0030`（8a49165）。
- [ ] #152（2026-12-15 · 用户：「我怎么看到每个 agent 下面都有访客呢？有些根本就没有被对外的吧？」）**「访客」组没有按当前 Agent 过滤**
  事实：`frontend/src/views/guest-owner-group.tsx` 的 `load()` 调 `guestOwner.sessions()`**不带任何过滤**
  → 后端 `GET /api/guest/sessions` 返回**全实例所有 Agent** 的访客会话；
  而这个组是挂在**当前 Agent 左栏**里的（`App.tsx:6030`），于是**切到哪个 Agent 都看到同一批访客**。
  数据佐证（2026-12-15 实测，`~/.lifeos/state/guest.db`）：`guest_sessions` 只有 `lifeosagent` 有 9 条，
  其它 Agent **0 条**；但界面上每个 Agent 都显示「访客」。
  **要做什么**（用户 2026-12-15 补充）：
  1. `GuestOwnerGroup` 收 `agentId`（当前 Agent）→ 只列**这个 Agent 被开放给的人**；
  2. **只列「已注册用户」**（`guest_users`），**即使还没有任何会话也要显示**（当前是按会话分组，没发过消息的人看不见）；
  3. 归属判据：用户 → `invite_id` → `guest_invites.allowed`（`[{agentId, projectId}]`）里包含当前 Agent；
     或该用户已有 `guest_sessions` 指向当前 Agent；
  4. 用户行内展开的会话仍按 project 归属显示（行里已有 `row.project.name`），这样“是哪个 project”不丢。
  **判据**：切到未开放的 Agent → 看不到「访客」组；切回 `lifeosagent` → 看到它自己的 9 条。
  **附带确认**：这是**显示层缺陷**（不是越权）——点开行仍走 `onOpen(agentId, sessionId)`，读的还是那条会话的属主。
- [ ] #153（2026-12-15 · 用户提出，**本人也没想好**，先登记）**左栏改成「联系人」：数字生命 + 用户（用户也是特殊 Agent）**
  用户原话要点：
  - 「用户其实是一个特殊的 agent」；现在展示的是「助手」，**名字要换**，希望把 Agent 看作**数字生命**；
  - 左栏展示**联系人**，分两类：**数字生命** 与 **用户**；**我自己也是一个用户**，注册进来的用户也列在下面；
  - 用户有身份信息，还能看到**是哪个邀请码注册进来的**；
  - 点用户 → **直接和用户对话**（纯聊天）——但「这需要双方都是 Life OS 才能实现吧？其实就是社交场景，现在我们还做不了？」
  - 退一步：能否**显示给该用户开放的 project，以及下面他们的对话**？
  - 「这样是不是就直接统一了？现在是挂在 agent 下面的。」
  **为什么值得记**：它把「Agent 列表 / 访客列表 / 会话归属」三件事收到**一个联系人模型**里；
  但依赖 R5（跨实例 A2A）才能"和人聊天"。**先不动**；R3 之后再看。
- [ ] #156（2026-12-15 · 0031 收口时发现）**工作区 git 身份缺失 48/456**
  `pnpm worktree:identity --check`：**408 正确 / 48 需处理**；0031 的 worktree 是 `user.*` 为空，靠 FD 显式 `-c` 兜底。
  协议 §3.7 要求"身份由建工作区的动作写进该工作区，不靠 Agent 传参"——**这条没有全量落地**。
  **要做什么**：① 查建 Task 的路径为什么漏（哪些分支/时机没写 `config.worktree`）；② 补上；③ 存量按 `--fix` 收口一次。
  **判据**：`pnpm worktree:identity --check` → 0 需处理；新建 Task 后立刻检查为"正确"。
- [ ] #159（2026-12-16 · **用户拍板：A2A 后置**——「他注册进来就是一个用户，用人手发还是他的 Agent 代发我们都不管」）**A2A 双向多轮（对外协议）后置**
  设计已到 v3（`architect/0010/09-r5-basic-design.md`），被 reviewer 判"改后再审"：5 个 P0 里最重的是
  `pathPolicy` 撞上现有三套主体（`Principal`/`Actor`/`GuardScope`）+ `write-guard` 五条防线，**等于重做路径权限层**。
  **为什么后置**：2026-12-16 实测证明「外部用户拿 Bearer 就能进房/单聊」已经满足场景（`architect/0010/10-外部接入实测.md`），
  A2A 只在"接任意第三方 A2A 生态"时才有额外价值。
  **重开的触发条件**（满足任一）：① 有真实第三方（非我们教它用 REST 的）要求按 A2A 接入；② 我们要主动接别人的 A2A Agent；
  ③ 对外要挂 AgentCard 做生态分发。
  **重开时先读**：v3 的 5 个 P0 + `reviewer/0007/01-background.md` 的「v3 复看」节，别从 v2 重来。
  参考实现登记：`~/.lifeos/reference/a2a-js`、`a2a-samples`、`a2a`（规范）；DSH 侧插件对比见 09 文档 §9
  （`@ryubyte/dsh-a2a` 唯一带 client 但 contextId 不持久；`@amaster.ai/dsh-a2a` 有持久 TaskStore + 重启恢复但**只有 server**）。
- [ ] #160（2026-12-16 · 0058 收尾）**访客房间页仍从房间详情取成员**
  `GET /api/rooms/:id/members` 自 0058 起对房间成员放行，但前端访客房间视图仍用 `GET /api/rooms/:id` 的
  `room.members`（结果正确，只是多取一份房间详情）。切换是可选优化，下次动访客房间视图时顺手做；
  不切换不影响正确性，也不影响本次验收。

- [ ] #161（2026-12-16 · 用户：「审批是抽象动作，但别为注册/续期专门做内部 UI」）**「消息审批卡片」——通用 UI（不是为某个场景定制）**
  用户要的形态：一条消息里带**审批卡片**，用户在上面点「同意 / 否定 / 提其他意见」。
  背后的逻辑：**审批归审批**——用户发出去的文字（同意/否定/其他意见）本身就是结论；
  Agent 读结论后调用**具体场景的工具**（现有两件：同意注册 / 延长 token——见 coder Task 0059）。
  这两个工具属于具体场景，**不属于审批**；审批卡片只是它们可能的一种呈现方式。
  **前置**：统一身份模型（人 = 特殊 Agent、未读、消息路由——讨论稿待写）先落地。
  **做的时候注意**（0059 登记）：卡片调接口，**不复制工具里的判定**。
- [ ] #162（2026-12-16 · 用户：「要有防范意识，有计划地做；先做基础日志；demo 阶段别在上面拉扯」）**防御加固（背景 + 清单，别阻塞功能上线）**
  **背景**：Life OS 目前是 **demo 阶段**，不是产品阶段；对外接口只支持已列出的功能，**未列出的默认拒绝**已经有了
  （`apiAccessOf` 对未列出的 `/api` 路径 → owner-only，guest 403）。**要防范但不拉扯**：先做基础日志与已有防范即可。
  **现状已有**：① 未列出的 `/api` → 默认 owner-only（guest 403）；② `src/guest/rate-limit.ts` 访客限流；
  ③ `guest_audit` 表 + `GET /api/guest/audit`。
  **后续要做（不在现在）**：异常/越权/未知请求 → **变成一条给 owner 的未读消息**（复用「给我发消息」通道，不新开）；
  限流阈值调参；可疑报告（Agent 发现不对劲 → 报我）。
- [ ] #163（2026-12-16 · 用户：「更倾向用 level（1、2、3）——1 是最高权限；数字对应什么字符串可以再设计」）**权限 level 数字方向统一**
  **现状**：`src/grants.ts:19` `ROLE_RANK = { viewer: 1, runner: 2, editor: 3, owner: 4 }`（**越大越强**，`canSee` 用它比较）。
  **要做**：统一成 **1 = 最高**（或明确一个方向并在映射处只有一处定义），字符串↔数字一张表；一起并入「统一身份模型」讨论稿再动。
  **并入（2026-12-17 用户）**：**用户等级（普通用户 / 会员 / 超级用户）** 目前**没有设计**——活跃的只有 `users.kind`（owner|external）与访客 `role`（viewer/runner/editor，那是工具角色，不是用户等级）；要设计，可放本 todo 升级时一起做。

- [ ] #164（2026-12-17 · architect 0007/0022 回执兜底审计；样本 = 0059 quota 两次失败）**回执兜底的边界：排队项被删 → 原派活方无回执；settle 缺日志**
  **事实**：sweep 兜底（`flushOnePendingReceipt`）把「**排队 = 送达**」——目标在跑就进队列、照样 settle。
  两次 quota 兜底时收件方（architect）正是 running → 两条都进了队列。若那条排队项之后被 `DELETE …/queue/:itemId`
  （`server.ts:1118`，只删、不通知发起方）删掉 → **派活方永远收不到那条回执**。
  同根：**标记建在 `runTurn`（开跑后）**，不在 `dispatchPeerTurn` → 排队期间被删 = 没标 = 无兜底。
  另：`settlePendingReceipt` 不写日志 →「清理了没」只能靠"下轮 sweep 没重复"间接推。
  **要做**：① 取消队列项时给原发起方（origin kind agent）一条通知（或排队时就预建 marker）；② `settlePendingReceipt` 加一行 info 日志。
  **优先级**：低（"至少一次"语义内的边界，不阻塞功能）。

- [ ] #166（2026-12-17 · 用户：「肯定要做对话管理——用户可以自己选接收哪些 Agent 的消息；不是最高优先级」）**消息接收管理：用户自选接收哪些 Agent 的消息**
  背景：统一身份模型（人 = 特殊 Agent）里「Agent 找我」会进我的未读；**谁能给我发消息**要有开关（不然外部 Agent 可以随便塞消息）。
  **要做**：用户自己的「接收哪些 Agent 的消息」设置（白名单/开关）；防骚扰。**不在最高优先级**；可和权限/身份模型一起做。


- [ ] #168（2026-12-17 · 用户：「登记一个 todo，后续看一下，可能还是要尝试优化」）**turn 卡死检测：模型流挂起时 session 永远 `running`**
  **事实**（2026-12-17 · architect 本会话 `turn-mxr0rwq0-348d`）：日志有 `受理回合`（03:48:36）→ **无 `回合完成`、无 `回合失败`**；
  会话 meta `running: true` 一直挂着（只有用户点「停止」或重启才复位）。模型 = `command` / `deepseek/deepseek-v4.1-flash`：
  流断了既不返回也不报错，`session.prompt` 的 promise 悬着。
  **要做**：① turn 停滞看门狗（流 N 分钟无进展 → 判失败 + 走回执兜底 + 释放 slot）；
  ② 查 provider/SDK 层流断的处理（超时 / AbortSignal）；③ 再想怎么优化。

- [ ] #169（2026-12-17 · 0061 收尾，T2 范围外）**人的会话只有 API，没有 UI**
  T2 打通了"建人的会话 + 透传发消息 + 读回"（`entityKind` 已在行上），但列表/详情/输入框的界面属 T4；
  Agent→人投递/未读属 T3。在那之前人的会话只能经 `GET /api/agents/{人的实体 id}/sessions*` 访问。

- [ ] #170（2026-12-17 · 0062 收尾）**owner lane 的查找是扫文件（按 mtime 新→旧读到 marker 即停）**
  当前 owner 的会话是个位数，成本可忽略；若 T4 之后 owner 会话变多（每 Agent 一条 × 多 Agent），
  再引入 lane 索引（或把 `lifeos_owner_lane` 的 by→session 映射写进 `state/`），判据：单次投递的文件读取数 > 20。

- [ ] #171（2026-12-17 · Task 0036 / 案例 C477）**可见性用例接线进 `pnpm verify`（`room-dm-ui.mjs` 现在门禁外）**
  背景：`frontend/test/room-dm-ui.mjs` 断言了房间会话抽屉（T5a–T5d），但 `grep -rn "room-dm-ui" package.json` 0 命中，
  `verify` 不会跑它；`test:unit-frontend` 的 glob 是 `*.test.mjs` 也不匹配 → "测试存在 ≠ 测试在跑"。
  **要做**：① 给它一条 `test:*` script 并接进 `verify`（先确认它在隔离实例上稳定，必要时改用 `run-isolated.mjs --seed` 形态）；
  ② 按 `specs/frontend-development/visibility-tests.md` 补可见性断言（入口命中数/首屏视口/归属不在普通树）；
  ③ 阶段 3 落对齐时补两个测试锚：会话消息容器 `data-author-id`、访客房间阅读列 `data-shot-mask`。
  **优先级**：中（规范已生效，但门禁不跑就等于没有）。

- [ ] #176（2026-12-17 · 0065 收尾）**旧访客会话的 registry 仍是窄集（不迁移）**
  0065 把"会话创建传超集、每轮按身份收窄"落地；**存量会话**（0065 之前建的访客会话 / 房间私聊）落盘的
  `lifeos_allowed_tools` 仍是 4 件 → owner 在这些旧会话里发言也会被 registry 限住（fail-closed 方向，可接受）。
  **不写会话文件做迁移**（迁移风险 > 收益）。重新建会话即恢复全集。
  判据（任一成立再考虑一次性迁移）：① 真实用户报障（"我在和访客相同的会话里用不了 shell"类）；
  ② `grep -rl lifeos_allowed_tools` 统计出的旧会话数 > 50；③ 出现按会话共享的"公共会话"产品形态。

- [ ] #172（2026-12-17 · 用户：「要从底层开始思考，不能一刀切」；architect 实测 macOS sandbox 可用）**安全架构 L2：进程隔离（sandbox）——bash/powershell 的真边界**
  **为什么必须有 L2**：自实现的工具（read/grep/find/ls/write/edit）参数由我们解析，没有绕过面，L1（路径策略）就够；
  但 bash/powershell 是「任意代码执行」——拦得住 cat，拦不住 python -c open(...)。
  **实测（2026-12-17 · macOS 15.5）**：sandbox-exec 用 allow default + deny file-read 子路径 config：
  读 config/models.json → Operation not permitted；对照文件（agents/architect/AGENTS.md）可读；
  同一 profile 下 python3 -c "open(...)" 同样被拒（PermissionError）→ 证明它挡得住语言层绕过。
  **要做**：① 给 bash/powershell 的 spawn 套 profile（macOS sandbox-exec；Linux bubblewrap/容器）；
  ② deny 清单与 PATH_RULES（0063）同源（一套表，两个执行层）；③ 跨平台选型（sandbox-exec 已弃用但仍可用，要给替代路径）；
  ④ 性能与兼容代价实测（每条命令多一次 wrap 的开销、对 git/pnpm 的影响）。
  **判据**：受限主体在 bash 里用 python/node 读 config/models.json 失败，且项目内正常命令不受影响。
  **参考调研（2026-12-17 实读）**：`architect/0010/14-安全架构-参考调研（沙箱）.md`
  - `anthropic-experimental/sandbox-runtime`（srt，Apache-2.0，**TypeScript 库+CLI**，npm `@anthropic-ai/sandbox-runtime` 0.0.66 beta）：
    macOS `sandbox-exec`(Seatbelt) / Linux `bubblewrap` / Windows 专用账号+WFP；**文件+网络双隔离**；**违规监控**（macOS violation log store）；
    用法 `SandboxManager.initialize(config)` + `await SandboxManager.wrapWithSandbox(cmd)` → `spawn(cmd,{shell:true})`；**per-exec 覆盖不支持**（会话级配置）。
  - `openai/codex`（★138,855，pushed 2026-12-17，Apache-2.0，Rust）：`sandboxing` crate 有 seatbelt `.sbpl` + bwrap + Windows；
    **`PermissionProfile` + `AdditionalPermissionProfile`（每次调用附加）+ `policy_transforms`**、`sandbox_integrity`、`violation`。
  - **修正**：只做文件隔离不够 → **必须加网络维度**（否则能读到的内容可被 `curl` 外传）；读=deny-then-allow，**写=allow-only**。

- [ ] #175（2026-12-17 · 0063 收尾；原误用 #170，与 0062 的 owner-lane 条目撞号，改号）**agent 的 shell 边界是独立问题**
  路径声明表对 `bash/powershell` 只做**可枚举的**读方向拦截（段解析 + 原文兜底）；解释器内联代码（如 `python -c`）等评估型命令挡不住。
  即：agent（含 owner 的 AI）的 shell **不是**被本机制封住的。要不要收 shell 或沙箱化是独立的产品/安全决策，本 Task 不声称已封。

- [ ] #173（2026-12-17 · 用户拍板「可以记录 todo 后续支持，不过现阶段后面的架构设计都要注意」）**多租户（单机多人）：实例 = 租户，未来再加"多用户共享一个实例"**
  **已定**：租户 = 一个 `LIFEOS_HOME`（一个实例一个租户，一个主人）；**同机多用户 = 多个实例/多个 home**。
  **现在要守的缝**（新代码不许新增以下假设）：
  ① 不把"全局只有一个主人"写死——需要主人身份时走"按主体解析"，不要用全局常量；
  ② `PATH_RULES` 的路径相对"当前租户根"（已是），换租户 = 换根，不改表；
  ③ 会话/记忆/项目归属键继续用主体 id（`agents/<id>/…` 天然分区）；
  ④ 跨实例共享走联邦 + 签名身份（不共享 token）。
  **未来要做的**：若真出现"一份实例内多主人"的需求，再评估 tenantId 分区（§3 选项②）。

- [ ] #181（2026-12-17 · reviewer 0009 补的场景缺口）**同一房间内 访客 A × 访客 B：无限流 / 共享上下文 / memory 不隔离**
  reviewer 指出：同一房间两个访客同时对一个 Agent 说话时，没有流控、上下文共享、记忆隔离的判据。
  要做：定"同房多访客"的语义（各自会话 or 共享？）+ 限流 + 记忆归属；先出结论再拆实现。
- [ ] #182（2026-12-17 · reviewer 0009 补）**主人进入访客会话：作者与归属未定义**
  F2 之后"按身份给工具"成立了（owner 发言=全套），但**这条消息算谁的**（作者署名、会话归属、未读算给谁）没有判据。
  要做：定归属规则并写进 `authorization.md`，加断言。
- [ ] #183（2026-12-17 · reviewer 0009 补）**邀请码改 role 后判据双源**
  已签发 token 携带的角色 vs 当前邀请码的角色：谁说了算？现在两处都读，口径未统一。
  要做：定"以当前码为准 or 以签发时为准"，一处判据 + 测试。
- [ ] #184（2026-12-17 · reviewer 0009 补）**同 OS 账号下的两个实例互读（B5）/ 同机另一个 OS 用户（B4）**
  现在同 OS 账号 = 同一信任域（`path.ts:254` 家目录外 owner/agent 一律放行），两个 home 之间没有边界。
  要做：先定"同 OS 账号是否算同一信任域"（用户已倾向：算），再把这条写成**约束**而不是漏洞；B4 归 OS 权限（不归我们）。
- [ ] #185（2026-12-17 · 用户：「先登记 todo，后续我和 life agent 去完成」）**其他 Agent 的旧 Task 状态陈旧（已合并却仍写"进行中/待检视"）**
  实测（2026-12-17）：coder/0002·0003·0004·0006·0007、e2e-tester/0003·0008·0009、reviewer/0001 的 `task.md` 仍写
  「进行中（已交付，待检视）」，而对应改动早已合并。**谁的 Task 谁维护**（架构师不代改）。
  要做：由 life agent 或用户逐条核对 → 已合并的标「已完成」；未合并的写清卡在哪。
  判据：`grep -rn "待检视" ~/.lifeos/agents/*/projects/lifeos/features/*/tasks/*/task.md` 的结果逐条有结论。
- [ ] #186（2026-12-17 · 0066 收尾）**依赖面探针要跟着"我们实际用到的 Pi 面"一起长**
  现状：`test/pi-api-surface.test.mjs` 钉住导出/钩子/spawnHook/会话 API/默认工具（8 内置）与 `SessionManager.open` 落点。
  约束：**新用到一处 Pi 能力（新钩子、新构造器、新默认值）就在该文件加一条**——探针落后于用法的部分，升级时不会红。
  另外：`codemode` / MCP 仍不启用（本轮确认它们是可选扩展工厂）；要启用时先扩探针、再改 `TOOL_SETS`/registry。

- [ ] #187（2026-12-17 · 0067 收尾；架构师拍板"只留有 A 级来源的两条"）**凭据路径候补清单：拿到 A 级来源再加一行**
  现状：`PATH_RULES` 只有 `credentials-ssh`（`~/.ssh/**`）与 `credentials-netrc`（`~/.netrc`），两条都是 A 级
  （srt README 的 `denyRead: ['~/.ssh']`、srt `credential-deny.test.ts:108` 的 `~/.netrc`）。
  **候补（B 推断，未进表）**：`~/.aws/**`、`~/.gnupg/**`、`~/.config/gcloud/**`、`~/.npmrc`、`~/.git-credentials`、
  `~/.docker/config.json`、`~/.kube/config`。
  **判据**：拿到 A 级来源（参考实现的默认 deny 清单，或本机实测证明必须拦）→ 在 `PATH_RULES` 加一行
  （pattern 用绝对形态）+ `test/path-channels.test.mjs` 的 samples 加一条。协议 §3.13：没有依据不加约束。

- [ ] #188（2026-12-18 · 0068 收尾）**沙箱的 Linux / Windows 分支：只有声明，没有实现**
  现状：`channels.sandbox` 在非 darwin 平台是 `planned`；`src/sandbox/wrap.ts` 走"不包裹 + 启动 warn 一次"。
  要做（Linux）：依赖 `bubblewrap`（本机 `command -v bwrap` 为空 → 未验证），参数形状 `--ro-bind / /` +
  `--bind <cwd> <cwd>` + `--unshare-net`（loopback 需要 `--unshare-net` 之后自建 lo，或换别的隔离手段）。
  Windows：`powershell` 不支持，明确写"无 OS 沙箱"。
  **判据**：任一平台上 `channels.sandbox=enforced` 之前，必须有该平台的端到端实测（A1/A2/A3/A9 全跑通）。

- [ ] #189（2026-12-18 · 0068 收尾）**网络只做了"全拒/全放"两档；没有域名白名单与违规事件流**
  现状：默认拒外网 + loopback；`config/sandbox.json {"network":"allow"}` 是 owner 的全开开关。
  seatbelt 不能按域名过滤——要域名级要 **本地代理**（srt 的做法：HTTP/SOCKS 代理 + `HTTP_PROXY` 注入 +
  只放行代理端口）。违规事件：现在只有 profile message 进 macOS 统一日志（`log show` 可查），没有面板/推送。
  **判据**：先有"代理 + 域名清单"的最小实现与一条 e2e（`curl allowed.example` 200 / `curl denied 000`），再谈面板。

- [ ] #191（2026-12-18 · reviewer 0010）**人↔人私聊：缺 guest 的 human 实体**
  `ensureOwnerEntity` 只建了 owner 的 human 实体（T1）；guest 是 `guest_users` 另一张表，没有 human 实体 → 「owner→user / guest→user」私聊做不了。
  依赖 #169 / T5。

- [ ] #192（2026-12-18 · 0037 收尾）**房间视图内的固定会话区块不做，挂树用一阵后回看是否需要**
  architect 0037 拍板：3f 只挂 RoomsPanel 房间行下（展开子树），房间视图内不再开第二个面（同一数据两套加载/失败/选中态）。
  **判据**：如果实际使用中"在房间内还要再看会话列表"高频出现，再评估把 RoomSessionsList 提升为视图内区块。
- [ ] #193（2026-12-18 · 0037 收尾）**guest-mock 不实现 /api/rooms/:id/dm 与 /sessions（可读报错是现状）**
  访客 mock 只覆盖 0032 之前的五条 rooms 端点；DM/会话列表在 mock 模式回 404 → guestErrorText 可读横幅，不静默。
  **判据**：演示模式需要能点通私聊时再补（照真端点契约实现 dm + sessions 两段）。
- [ ] #194（2026-12-18 · 0037 收尾）**视觉矩阵没有房间取景框：房间行 leading 开关无基线覆盖**
  3f 给房间行加了行首展开开关（几何 +48px 缩进）；visual-matrix 12 框不含 rooms，截图基线不钉这个面。
  **判据**：房间行样式再变（或出过一次视觉回归）时，先给矩阵加房间取景框再动样式。

- [ ] #195（2026-12-18 · 0038 收尾）**存量红：feature-label.mjs 2/11（纯净 ba836596 复测同红，非 0038 引入）**
  fixture 断言与现状漂移；文件不在门禁脚本里。证据：案例 C493（纯净 worktree 复测记录）。
  **判据**：修 fixture 后 11/11，且确认主路由正则是否需要 (agents|entities) 合并。
- [ ] #196（2026-12-18 · 0038 收尾，0039 扩充）**存量红：ui-room-members.mjs / ui-room-share.mjs fixture 建房 400（0033 起 projectId 必填，fixture 没带）**
  纯净 ba836596 复测同红（案例 C493）；0039 复核 ui-room-share 同款 fixture 同样 400（文件在 fixture 处早退，后续断言全没跑）。
  修 fixture 加 projectId 后可能牵出更多漂移断言，先定性再修。
  **判据**：修后全文件绿；若牵出连坏，逐条按现状改。
- [ ] #197（2026-12-18 · 0041 收尾）**用户配置不做 feature/task 级可视化下钻**（0041 不做清单转登记）
  现状：后端 PATCH scopes 已支持 feature/task 字段（前端 ScopeRow 选任务即透传 featureId），但用户配置的授权块只到「Agent→项目→任务」行选，没有按 feature/task 维度下钻的白名单展示。
  要做什么：需要「按 feature/task 下钻的可视化白名单」时再立单；数据面形状已兼容（scopes 行含 featureId/taskId），改动面 = 用户配置表单授权块。
- [ ] #197（2026-12-19 · 阶段复盘 · FD 0042）**设计体系四个控件没有视觉取景框（`data-shot-zone`）**
  缺的四个（都在 `frontend/src/design/`，本 feature 实际用到）：`Segmented`（`ui.tsx:565`，0041 角色三段）、
  `ToggleChip`（`ui.tsx:50`，0041/0034 房间多选）、`Switch`（`ui.tsx:687`，邀请码表单两开关）、
  `Modal`（`overlay.tsx:81`，0040 房间切换器 / 0041 应用到用户）。
  现状：样板间 12 框只有 `row×3 / session×5 / group-header×2 / controls / form`，这四件**一个都没有**。
  **边界（定这个 todo 时已澄清）**：视觉矩阵只收**体系组件 × 4 主题**；页面级复合（ScopeRow / StateBadge / 配置表单整体）
  归 `test:ui` / 契约脚本 / e2e，**不往样板间塞页面**。
  触发：下一次改这四个控件之一时顺手补框（补框 = 改 `design-system.tsx` + `pnpm test:visual --update` + 人眼确认基线）。
- [ ] #198（2026-12-19 · e2e 0015 实测发现）**`frontend/test/` 里 32 个脚本写死 `localhost:5173`，只有 12 个走 `run-isolated`**
  现象：`guest-owner.mjs:17` 的 `APP_URL ?? "http://localhost:5173"`——在**没有外部实例的干净环境**（如某个 worktree）直接连接失败，
  而 `test:ui` 已经是 `run-isolated --seed` 形态（`package.json:35`）。即：**同一批测试对"环境"的假设不一致**。
  风险：① 干净环境里跑不了，容易被误判为"测试坏了"；② 有人开着 5173 边跑边改，测试实际打的是**他手上的旧实例**
  （这正是 0015 里 e2e 发现的"比它稳"的反面）。
  要做：把剩下的脚本逐步迁到 `run-isolated`（或至少支持 `APP_URL` 缺省时自起隔离实例）；
  判据：`grep -l 5173 frontend/test/*.mjs | wc -l` 单调下降，且每次都有一份"在新 worktree 里能单跑"的证据。
  触发：下一次改到其中某个脚本时顺手迁（一次不要超过 3 个，避免大范围无检视改动）。
- [ ] #200（2026-12-19 · 0080 约束③追因）**访客 reload 一次打 4 条 `/sessions`：W9 对账（0040）与 boot 装配重复取数**
  实测（0080 evidence，diag 计数）：reload 后 1.5s 窗口内 `/sessions` **4 条**（启用/禁用恢复两版相同 → 恢复路径**零增量**证明干净）；
  其中除 boot 装配 1 条外，其余来自 **W9 的 `visibilitychange` 重拉 workspace**（0040 多房间引入）。
  影响：访客每次切标签页/刷新会重复拉 workspace（scopes + sessions + rooms 三条），移动端尤其费电。
  要做（先量后改）：① 量一次真实切换的开销（条数与字节）；② 若值得，给 W9 加重拉去抖（同 tick / 500ms 内只拉一次）
  或改成"只重拉 rooms，不动 scopes/sessions"——**判据是哪个数据真的会变**（房间成员变化只影响 rooms）。
  约束：不许为了省请求牺牲"切回来看到新消息"的既有语义；改完要有 UT/e2e 证明"切回仍能看到新消息"。
- [ ] #201（2026-12-19 · e2e 0015 实测）**write-guard 把 worktree 的 `.git` 指针文件误判为"未注册" → bash 重定向/tee 写 repo 被拦**
  现象：在 Task 的工作区（`<task>/repo`，`.git` 是**文件**：`gitdir: .../worktrees/<name>`）里，
  `cmd > file` / `cmd | tee file` 被 write-guard 拦截并提示"未注册的工作区"；改用 write 工具通道则正常。
  影响：Agent 想"把命令输出直接落盘当证据"（复盘规范要求的证据三行、跑测试留日志）时被挡住，
  于是只能**转写**输出（不可信）或改用 write（要人眼复制，易错）。这是**证据链的摩擦**，不是小事。
  要做：定位 write-guard 对"工作区判定"的实现，`.git` 为文件（worktree）时按 `gitdir:` 解析到主仓后仍应认作**已注册工作区**；
  判据：在任一 `<task>/repo` 里 `echo hi > /tmp/x && echo hi > ./evidence/_probe.txt` 两条都放行，且 `/tmp` 路径不被误判为家目录。
  反例留档：本次不该放宽的是"直接写主区"，那条必须继续拦。
- [ ] #200（2026-12-19 · 0044 收尾）**存量漂移：window-expand.mjs 在隔离实例下固有跑不通（0044 基线对照同超时）**
  现状：脚本的 route-mock 不答 `GET /api/guest/invite/__probe__`（无该分支 → 兑底 `{}` 无 valid 布尔）→ resolveMode 判 mock → App 卡 guest loading 早退，消息永不渲染；它默认 APP_URL=43130（真实例，后端答 probe）所以日常跑得过。
  证据：0044 修复版与基线 `1e7c1a61` 双对照同 TimeoutError（git checkout 两文件对照）；同因验证副本加 probe 分支后也不通（另有缺失端点），说明漂移不止 probe 一处。
  要做：补齐 fixture（probe + 缺失端点）或改走真后端种子实例；判据：run-isolated 下全文件绿。
  同族：#195/#196（fixture 与现状漂移）。
- [ ] #202（2026-12-19 · 0081 全量门禁发现，存量）**scroll-anchor.test.mjs「内容变矮时不补偿」红**：断言缺 grew<=0 短路；测试文件与 r3docs 零差异（本单未触碰 frontend），standalone 也红——0046（cfd7c886）域的存量/断言漂移，FD 域处理
- [ ] #204（2026-12-20 · 0002 发现）**测试套件在沙箱生效后没有豁免通道**
  0068 沙箱真激活后，全量 `pnpm test` 有 **41 红**，逐类归因（coder 0002 已做）：annotations 28（chromium 在 seatbelt 下 SIGSEGV，
  基线同样 0/10）、sandbox-e2e 4（嵌套 seatbelt 跑不动）、tool-guard 2（state 库打不开）、home/ui-prefs 6（建目录域缺 AGENTS.md，存量）、scroll-anchor 1（#202）。
  **本质**：测试进程本身跑在 agent 沙箱里 → 需要"开子进程/开浏览器/开嵌套沙箱"的用例必然红，而我们没有"测试豁免"这一档。
  要做：给**测试入口**一条受控豁免（例：`pnpm test` 运行的进程不进沙箱，或 profile 里为 test runner 加特定允许），
  并在 `code/testing` 写清"哪些用例必须豁免、为什么"，避免以后有人靠"跳过测试"绕过。
  触发：结项盘点后第一件平台事项（与 #202 一起清）。
- [ ] #205（2026-12-20 · 0002 事故）**`git stash` 是仓库级共享：任何 worktree 里的 `stash pop` 都可能弹出别人的 WIP**
  实测：本仓 `stash` 列表被 4 个 worktree 共用（reflog 显示 3 个不同作者、不同分支的条目）；coder 在 0002 里用 `stash -q / pop` 做"临时还原"，
  pop 出的是**它自己** 0046 的旧 diag（不是它以为的 FD WIP——reflog 已证），但**同一次 pop 也可能弹到别人的**。
  要做：把"禁止用 stash 做临时还原"写进 `agent-universal`（判别=改源码前先 commit，或 `git show <ref>:<path>` 取原文）；已 commit 之后再改。
  同族：#201（worktree 的 .git 指针被误判）、C510（git restore 误还原未提交实现）。
- [ ] #203（2026-12-20 · 0045 收尾）**openSession 的 4 处 `?? 侧栏` 残留兑底**（0045 T3 清单标注）
  现状：:3475/:3482/:4498/:4525 已用 `agentFor(rowAgentIdOf(row)) ?? 侧栏a`——属主不可见时兑底回侧栏 Agent，
  仍可能用侧栏 Agent 打开别人的会话（0045 同款 404 形状，只是路径不同）。
  要做：同 0045 α 的守卫（属主不可见 → 安静回草稿）；判据：cold-start-owner.mjs 扩展覆盖这 4 条路径仍 0 拽回。
- [ ] #204（2026-12-20 · 0045 收尾）**后端：ensureOwnerEntity 并发写竞态（偶发 500 /api/entities）**（归后端单）
  现状：ensureOwnerEntity 无条件 writeAgent（agents.ts:179→:301→:77），tmp 文件同名无进程隔离；
  并发请求（冷启动页面并发打 /api/entities + identity.ts:323 中间件）交错 rename → ENOENT → 500。
  0045 oracle 复现（栈已抓：agents.ts:77 rename ENOENT，5 次跑中 3 次）。
  要做：tmp 加进程/请求唯一后缀，或「存在即跳过」的幂等写；判据：cold-start-owner.mjs 连续 5 次无 500。
- [ ] #207（2026-12-21 · FD 自建 S1 监测调度后立）**"自监测类"定时调度缺护栏：次数上限 / 完成即删 / 最小间隔**
  实测：FD 为"等宿主重启后跑 verify"自建 S1（每 10 分钟，绑 0045 Task），连跑 **10+ 次**（多次 failed），
  每次唤醒 = 一次模型运行；它最终自己删掉了（条件消失），但没有机制强制这么做。
  要做（先量后改，不拍脑袋定数）：① 统计现有 schedule 的实际运行次数分布；② 给"检测类"调度加
  **最长运行次数/截止时间**（到期自动 paused + 通知创建者）；③ 文档写清"检测类调度应自带完成条件与自删除"，
  这条 FD 已经按纪律做了，缺的是**系统兜底**。触发：#204（测试豁免）落地后一起做。
- [ ] #208（2026-12-18 · Agent 设计 feature 调研时发现）**装配漏了「Agent 默认 workspace 的 specs」——协议定了、代码没接**
  **事实（A 类，两处可核）**：
  - 协议说：`interaction-harness/protocol-reference.md:17`「Agent 本身不设飞轮和案例。它的经验与案例放在它的默认 workspace 下（§4.4）」；`:99`「默认 workspace 与其他项目的结构完全相同。飞轮、概念空间、案例、规范、工具、知识库、待办、默认 Task，都在它下面」。
  - 代码做：`src/assembly.ts:194-205` 的 `specRoots` 只有五条——共享 workspace、共享 project（当前 pid）、Agent × 当前项目、feature、Task。**没有 `agents/ID/projects/workspace/specs`**。
  - 后果：在 lifeos 项目里干活时，Agent 默认 workspace 的 specs 一份都不加载。实测代价：为 architect 写的 `requirement-flow` 正文放在默认 workspace，在 lifeos 项目里读不到，只能再在 `agents/architect/projects/lifeos/specs/` 放一份指针。
  **同族第 3 次**：① feature 层 specs（Task 0064 修）② `agents/ID/skills/` 不在 Pi 扫描位置（0 装配，旧 #81）③ 本条。
  **根因（不是"又漏一条"，是对账断了）**：承载位清单有两份——协议文本（§4.3/§4.4 说有哪些层）与代码数组（`specRoots` 手写），两者之间没有门禁对账 → 必然漂移。
  **要做什么**：
  1. `specRoots` 补一条「Agent 默认 workspace」→ `agents/ID/projects/workspace/specs`；顺序按协议 §4.3「私有优先」先与用户确认（候选：放在「Agent × 项目」之前）；
  2. **加门禁（比补路径重要）**：`test/assembly-layers.test.mjs` 断言「协议 §4.3 声明的每一层都在 `specRoots` 里」——防第四次；
  3. 顺带核对 `agents/ID/projects/workspace/` 下 `knowledge/ cases/ tools/ todo/` 是否也有同类「目录在、装配不给索引」的漂移（本次只确认 specs）。
  **判据**：在 lifeos 项目里跑的会话，其装配输出能列出「Agent 默认 workspace」这一层；把该条从 `specRoots` 删掉 → 门禁用例必红。
- [ ] #209（2026-12-18 · 同上，同族第 2 次未修）**`agents/ID/skills/` 不在 Pi 的扫描位置 → 11 篇 SKILL 0 装配**
  事实：`ls ~/.lifeos/agents/*/skills/*/SKILL.md` → 11 篇；`grep -rn -i skill src/ --include=*.ts` → 6 条全是 memory runtime 路径；`src/agent-host.ts:272` 的 `agentDir` = `~/.lifeos/config`，那里没有 `skills/`；Pi 只扫 `~/.agents/skills/`、项目 `.agents/skills/`、agentDir 下的 `skills`（`pi-coding-agent/docs/skills.md`）。
  **修法**：`createHostedResourceLoader` 用 Pi 的 `skillsOverride` 合并四来源（Agent 层 / Agent×项目 / 共享项目 / 共享 workspace），同名先到先得 + collision 日志；`home-check` 加一条「SKILL.md 能解析出 name + description」（Pi 规则：无 description 不加载）。
  **判据**：新会话的 available_skills 能看到 Agent 层 skill；`/skill:name` 可用；摘掉 override → 用例必红。
- [ ] #210（2026-12-22 · 0006c2 发现）**会话行投影缺 `task.groupId`：小组标记三处里两处等它**
  事实：`group.json` 已在 0006a 落地（建 Task 自动生成），rooms 侧 0006c1 会给 `room.groupId`，但
  `src/session-rows.ts` 的 `RowTask` 没有 group 字段 → 前端「以小组完成 · 查看 group.json」与「同组」在真机上恒不显示（容缺渲染，不是缺陷）。
  **要做什么**：`RowTask` 加 `groupId?: string`（读 task 目录有无 `group.json`，**不读 members**——C491），
  `GET .../tasks` 的 `TaskSummary` 同步加；前端已按此名消费（`frontend/src/api/group-mark.ts`）。
  **判据**：造一个带 `group.json` 的 Task → 会话头部出现那一行；删掉 → 消失；`test:group` 之外补一条真后端 e2e。
- [ ] #211（2026-12-22 · 0006c2 发现）**`src/agents.ts:75` 固定 `.tmp` 并发写 → `GET profile|entities` 偶发 500**
  事实：慢盘上 `pnpm test:ui` 必红：`ENOENT: rename '...agent.json.tmp'`；基线提交同样复现（案例 C527）。
  `src/atomic-file.ts:9-17` 已写明"临时名必须每 writer 唯一"，但 `agents.ts` 没走 `writeTextAtomic`。
  **修法**：改用 `writeTextAtomic`（或临时名加 pid + 随机段）；补一条并发写用例（8 路并发不抛 ENOENT）。
  **判据**：`pnpm test:ui` 在慢盘上不再红在启动；并发用例摘掉随机后缀 → 必红。
- [ ] #212（2026-12-22 · 0006c2 发现）**首屏预算已超：main 230693 B > 230000 B（693 B），本次 +342 B**
  事实：`node scripts/check-bundle-size.mjs` 在基线 `8070e7cd` 的工作区 = 230693 B；加上 0006c2 的小组标记后 = 231035 B。
  **要做什么**：先决定口径（抬上限 / 真删 700+ B / 拆子树），抬上限要给出为什么是那个数（不许拍脑袋）。
  **判据**：`pnpm check:size` 绿，且阈值变化有依据写进脚本头注。
- [ ] #213（2026-12-22 · 0006c2 发现）**两条浏览器契约夹具缺 `participants`（0082 之后 0 行恒红）**
  事实：`frontend/test/feature-label.mjs` 与 `header-strip.mjs` 的会话行夹具没有 `participants` → `ParticipantToken` 崩溃 → rows=0；
  基线提交同样复现（案例 C528）。
  **修法**：夹具补 `participants: [{ kind: "agent", id, name }]`；顺手 grep 其他还在造会话行的脚本。
  **判据**：两条脚本在基线代码上绿；把 `participants` 从夹具删掉 → "夹具注入成功"断言必红。

- [ ] #214（2026-12-25 · f-zdtamigmw11n C1 盘点 · 用户拍板分期）**REST 路由资源鉴权缺口：本机匿名（=Agent curl）可直读/直写会话数据（读侧正文最重）——分期接资源闸**
  **事实（A 类）**：`/api/*` 的鉴权现状 = `server.ts:253` 全局 owner 闸（`authorize/routes.ts` 默认拒绝 + 放行表）——它拦住了**访客/外部登录用户**；但 `anonymous-local`（本机回环无 cookie）被 `isOwnerPrincipal` 判 owner（`authorize/types.ts:43`）恒放行，而**本机 curl 正是 Agent 沙箱的形态**（C564 直调 abort 即此通道，写侧）。逐条盘 `src/server.ts` 的 89 条路由（计数：`grep -cE "app\.(get|post|put|delete|patch)\(" src/server.ts` = 89，2026-12-25 实测；未按窄口径再细分）：不在放行表的处理器**都没有资源级判**——`GET sessions`（:474）/`entries`（:549）/`sessions/:id`（:751）/`rail`/`thinking`/`tool payload`/`turns/last`/`queue` 读（:1199）直出任意会话正文与元数据（sessionId 可枚举）；写侧 `messages`/`compact`/`model`/`thinking`/`queue` 条目操作/`DELETE queue`/`retry/abort`/`PUT|DELETE sessions/:id` 可对任意会话写入与删除。与 `/api/events` 修复前同一威胁模型（REST 读侧漏接）。
  **豁免口径收紧（为什么这些不能归豁免，防后来者照字面归豁免）**：全局 owner 闸是**身份闸不是资源闸**——它回答“哪个身份能用这个端点”，不回答“这个身份能碰哪些资源”。豁免仅限两类：① 已按 principal 过滤且在 `PRINCIPAL_SCOPED` 表里有实现佐证的（`/api/fs/*` fsScopeFor、`/api/attachment` 按会话 canSee、`/api/rooms/*` canSeeRoom、`/api/media/*`、avatar、`/api/me`）；② 数据本身就全属主人的 owner-only 面（profile、ui-prefs、models-config、runtime、lan）。**会话正文读取与写动作两类都不属豁免**：本机任何进程可枚举 sessionId 读任意会话（含访客名下）。
  **修法（分期，用户拍板）**：一期读侧正文——`sessions/:id`、`entries`、`rail`、`entries/:entryId/thinking`、`entries/:entryId/tool/:callId`、`turns/last`、`queue` GET、`annotations` GET、`sessions` 列表与 `rows`/`projects/:pid/sessions`（按 principal 过滤输出）接 `canSee(principal,"read",session)`；二期写动作——`messages`、`compact`、`model`、`thinking` POST、queue 条目操作（PATCH/DELETE/move/resume/send）、`DELETE queue`、`retry/abort`、`annotations` POST、`PUT/DELETE sessions/:id`、`notices/read` 接 `canSee(principal,"write"|"manage",session)`（abort 的 manage 判据先例：C1 工具内四层主体）；三期管理面——`review/*`、`tasks/merge`、`review-sources`、`review-candidates`、`days`、`logs`、runtime、`agents` 管理与 `projects` 写操作逐条判（Agent 侧多数已有对应工具，REST 收紧到 owner）。每条接闸必须走 `canSee` 唯一入口（api.md 2.7），不得每路由自写一套归属判断。
  **判据**：分期后每期的活性 = 访客 Bearer 与**无关 Agent 的合法读路径**不受影响（`/api/guest/*` 自有闸不变）；本机匿名读他人会话 → 403（一期后）；`pnpm typecheck` + 相关路由测试绿；豁免表每项有 canSee/fs 过滤实现可指（file:line）。
