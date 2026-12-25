# 参考基线（按面分节）

> 角色：开发规范　类型：决策　状态：现状
>
> **为什么要有这份文档**：只说"行业惯例"会四不像——每个项目的机制与命名都不一样。
> 所以本仓库**只认下面列出的参照点**：每个参照点必须写明「**场景 → 具体项目 → 具体文件/机制 → 借什么、不借什么**」。
> 没写进来的，不许用"行业惯例/业界标准"当依据（要么补一行，要么先讨论）。

**2026-12-02 增补（按面重排，内容未改写）**：本文件回答「每个场景该借谁、不借谁、代价是什么」；
它不回答「参考项目在哪、什么版本」——那是同目录 `index.md`（登记层）。
引用里的路径与 commit 一律以 `index.md` 为准；本文件只写结论与行号。

---

## 面索引（先看这一节找到你的面）

| 面 | 本文件里的节 | 什么时候读 |
|---|---|---|
| **A 前端（渲染 / 交互 / 视觉）** | 1. 主参照：Pi 生态（Life OS 建在 Pi 之上，能抄就抄）、2. 次参照（只在写明场景时使用）、前端页面布局（2026-10-21 补）、对话区升级：社媒式身份 + 过程折叠（2026-11-02 补，Task 0014）、文字选区（::selection）与行尾动作（2026-11-10 补，Task 0009 第四轮）、文字排版体系（2026-11-10 补，Task 0009 第六轮涉案四家）、思考块渲染：正文从哪来 / 什么时候说取不回（2026-11-19 补，五家源码可核）、组件契约与主题架构（2026-11-14 补，Task 0015 · 阶段 0 核对 + S1–S5 实证）、会话内消息导航（竖条 / minimap）（2026-11-19 补，Task 0020 · 逐文件对照） | 写任何界面、交互、排版、渲染之前 |
| **B 后端架构（事件 / 数据 / 机制）** | 远程访问（2026-10-21 补）、多 Agent 交互（2026-10-27 补，Task 0013 调研）、常驻事件通道传输（2026-11-18 补，Task 0028 · 七家源码 + 同源实测） | 写事件通道、数据模型、后台机制之前 |
| **C 测试（参考怎么验证）** | （暂无同名节，见下方说明） | 写测试之前（当前为空，见 C 节说明） |
| **D 文档素材（图文 / 图标 / 字体）** | （暂无同名节，见下方说明） | 要引图、图标、字体、模板时（多数在 `frontend/resources/AGENTS.md`） |
| **E 方法论（怎么组织工作）** | （暂无同名节，见下方说明） | 要组织多 Agent 工作、任务拆分、方法论时 |
| **F 元：分级、核实粒度、禁参照、使用规则** | 0. 参考映射（2026-10-24 用户指示：每个参考项目按"前端/后端/方法论"逐项写清；新场景按行补）、2b. 参考项目的分级与"到底读过没"（2026-11-03 补，Task 0005）、3. 明确不参照、4. 使用规则 | 想知道某条的核实程度 / 为什么禁某家 / 怎么用这份文件 |

**归类边界**：一个节里若同时出现前端与后端行（如 `1. 主参照`），按**主要用途**放进一个面；
真要用到某一行时，以该行自己写的参照点为准，不看它落在哪个面之下。

---

## A 前端（渲染 / 交互 / 视觉）

### 1. 主参照：Pi 生态（Life OS 建在 Pi 之上，能抄就抄）

| 场景 | 参照点（具体文件/机制） | 借什么 | 不借什么 |
|---|---|---|---|
| **上下文压缩（触发/切点/摘要/配置，2026-11-26 Task 0041 逐个读源码）** | **Pi SDK 1.6.0**（底座，`node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/`）：`compaction.js:53-57` `DEFAULT_COMPACTION_SETTINGS{enabled,reserveTokens:16384,keepRecentTokens:20000}`；`:177-182` `shouldCompact(ctx, window, settings) = ctx > window − reserveTokens`；`:118-160` `estimateProjectedContextTokens`（**有 context_edit 就退化成 chars/4 估算**，否则用真实 usage）；`:333-378` `findCutPoint`（从最新往回累加到 keepRecentTokens，可在 user/assistant 上切、**不在 toolResult 上切**，切在轮中间额外生成「轮前缀摘要」）；`:379-446` 摘要固定 7 段（Goal/Constraints/Progress/Key Decisions/Next Steps/Critical Context）；`utils.js:83` `TOOL_RESULT_MAX_CHARS=2000`（摘要时 toolResult 截断）、`:108` **thinking 不输出**；`:463-472` `getSummarizationFailure`（**stopReason=length 一律算失败**，不完整摘要不许写成 checkpoint）；`agent-session.d.ts:62-82` `compaction_start/end` 事件。**opencode** `sst/opencode@6a89e9f` `packages/core/src/session/compaction.ts`：`RESERVE_MIN=16000`/`RESERVE_SHARE=0.15`（窗口百分比而非固定值）、`SHRINK_STEPS=[0.85,0.7,0.5,0.35]`（too-long 后收缩重试）、`TRANSCRIPT_LEVELS` 五档降级（整段→裁工具输出→去工具输出→只留用户文字→省略，**最新 exchange 永不省略**）、`PRECOMPUTE_LEAD=60000`（后台预计算摘要）。**open-webui** `open-webui@c38885a` `backend/open_webui/utils/context_compaction.py`：优先真实 usage（`:372-383`）、按**消息条数百分比**保留（`retention_percentage` 默认 40%）、可配 prompt 模板（含「保留段」占位符 `{{RECENT_MESSAGES}}`）、失败降级为不压缩。**LibreChat** `danny-avila/LibreChat@f4154b6` `api/app/clients/BaseClient.js:716-770`：纯截断不摘要。**pi-web** `later-3/pi-web@f3a5c91` `components/MessageView.tsx:1324-1400` + `lib/compaction-summary.ts`：只渲染（解析 `<read-files>`/`<modified-files>` 段），**不参与决策** | 借：① **底层一律用 Pi 的 `compact()`**（切点算法、7 段摘要、`firstKeptEntryId` 投影都是它的，不自建）；② 阈值从固定 16384 改成**按窗口缩放**（opencode 的 15%，`D4`）；③ 压缩过程对用户可见（Pi 有 `compaction_start/end` 事件，接上即得）；④ 失败留痕（`getSummarizationFailure` 的 length 判据说明「摘要可能写不完」，日志要能查） | 不借：opencode 的 `SHRINK_STEPS` 多层收缩与 `PRECOMPUTE_LEAD` 后台预计算（实测 229 会话里与压缩相关的失败只有 3 个 = 1.3%，且每轮只涨中位 535 token → 压缩本来就极少发生，复杂度换不来收益）；不借 LibreChat 的纯截断（长任务会丢早期决策）；**不改 `node_modules` 打补丁**（升级冲突）；不自建压缩器。**明确知道但暂不处理**：Pi 的「有 `context_edit` 就弃用真实 usage」是缺陷形状（实测估算比真实 usage 比值 0.27–10.13、中位 0.95，两个方向都错；且 `_overflowRecoveryAttempted` 只在成功时复位 → 连续失败会话永久失去自愈），但概率 1.3%，登记在 Task 0041 `todo/` T6 |
| **长会话压缩的「多策略分层」（omp fork 的演进面，2026-12-10 补）** | **oh-my-pi @ 0a7b644**：`docs/compaction.md:3-27`（两种机制：Compaction 改写当前分支历史 / Branch summary 收留 `/tree` 分支丢弃的上下文；策略与实现文件清单：`snapcompact` 位图归档、`shake` 机械省略、`pruning`、`compaction-v2-streaming` provider-native 流式压缩）；`packages/agent/src/compaction/shake.ts:1-25`（头注写明 4 步渐进：死重省略 → 低相关工具结果的结构压缩（头/尾 + 结构锚点 + 恢复指针）→ 整区省略 + 成对 `(toolCall,toolResult)` 折叠 → 高相关压缩/省略，最后才动长散文与保护尾；**thinking 只能整体省略**，因为带签名的 reasoning 不能就地重写；模块是**纯层**，编排由调用方 `SessionMaintenance` 负责）；`packages/snapcompact/src/snapcompact.ts:1-18`（把丢弃历史渲染成 PNG 帧给视觉模型回读，帧高跟实际文本行、64px 下限，形状 provider-aware）；`branch_summary` 是**一等 session entry**（`docs/compaction.md:31-51`） | 借：① **普通压缩与分支摘要是两件事**：分支摘要要能恢复“被放弃的分支”的上下文；② 策略按**代价从轻到重**排列：先用不花模型调用的机械省略（我们的 `TOOL_RESULT_MAX_CHARS` 截断只是其中第一步）；③ **不可重写的内容（signed thinking）只整体省略**；④ 纯函数层与编排层分离，策略可单测 | 不借：snapcompact 的位图归档（把历史变成图片交给视觉模型，可检索性与可审计性都退化，且引入视觉模型依赖）；provider-native streaming compaction（与具体 provider 绑定，我们只用 Pi 的公开 `compact()`）；Spotlight 式外部相关性 ranker（我们没有第二套检索服务，recency + 区域类型已够）。**注意**：omp 是 Pi 的 fork，实现路径（`packages/agent/src/compaction/*`）与我们的 npm 版 Pi（`@earendil-works/pi-coding-agent@1.6.0`）**不同源**，只借机制不借 API。**核实到哪**：读了 `docs/compaction.md` 与 `shake.ts` / `snapcompact.ts` 文件头注，**未逐行读实现** |
| **长会话渲染窗口与压缩痕迹的位置（2026-11-30 Task 0042 逐个读源码）** | **pi-desktop** `vastsa/PI-Desktop@62532ce`（本地 tar 快照，见 workspace `reference-projects.md` 例外节）：`apps/desktop/src/lib/transcript-window.ts:1-10` 头注直说「paging older history in kept every row mounted forever, so a long session accumulated React trees, Markdown ASTs, and Shiki token arrays for rows nobody was looking at」；`:24-30` `TRANSCRIPT_INITIAL_MOUNT=15` / `TRANSCRIPT_WINDOW_MIN=60` / `TRANSCRIPT_WINDOW_STEP=40`；`:32-36`「Reaching the top grows the window first and only fetches an older page once the window covers everything already loaded」（两阶段阶梯），`growTranscriptWindow()`「clamped to the loaded history so the budget cannot drift above what exists」。压缩行的位置**由数据推导**而不是「补回队首」：`packages/shared/src/types/sessions.ts:162-163` `throughMessageId`（Last message the checkpoint covers; the row renders right after it）+ `apps/desktop/src/lib/assistant-turns.ts:309-314,350-355` 按它分组后 push `{kind:"compaction"}`；相等函数 `lib/transcript-compaction.ts:6`「Row reuse and React memoization must agree」；阅读位置是语义书签 `lib/transcript-reading-position.ts:3-9` `{pinned,messageId,offset,scrollTop,windowSize}` + `:18-19`「independent of the bounded DOM and message caches」；加载观感用 veil 而不是骨架行 `lib/transcript-settle.ts:1-10`（`STABLE_FRAMES=3` / `MAX_MS=600`，注释「Stopped changing is measured, not guessed」）；压缩的可见性契约 `docs/adr/0030:30`「the host appends a typed checkpoint line to the session JSONL and **never deletes, rewrites, or hides visible messages**；only the newest valid checkpoint rebuilds model context」。**pi-web** `upstream/main@f130910`：`lib/chat-lazy-load.ts:1` `VISIBLE_PAGE_SIZE=50`、`:5-12` `getVisibleRenderWindow`（`startIndex = total - visibleCount`，固定尾部）；`components/ChatWindow.tsx:676-698` 哨兵**两分支互斥**（无更早→只放大窗口；有更早→取页，`requestedCursorRef` 防重复）、`:700-702` `setVisibleCount(max(current, messages.length))`、`components/AppShell.tsx:2184` `key={sessionKey}`（切会话整窗重挂）；压缩 `lib/session-reader.ts:399-410` 每个 compaction entry 产出**一条** `customType:"compaction"` 消息、`components/MessageView.tsx:1324-1400` 渲染、文案 `lib/i18n/messages/zh-CN.ts:543-544`。**dsh**（本地 `~/Code/deepseek-harness-chat-trajectory`）：`packages/client/runtime/src/client/sessions/session.ts:32` `PAGE_MESSAGES=50`、`:377-400` `loadOlder()` **连续性断言**（`tail.event.seq + 1 !== baseSeq` → fail-soft 丢整页）、`conversation-assembler.ts:223-231` `prepend()` **按 seq 去重**；滚动锚点是语义行 `ui-conversation/src/client/chat/ChatView.tsx:86-98`（`data-chat-anchor-key` + 相对 top）与 `:224-232` 的 `scrollTop += flowTop(row) - anchor.top`；「加载更早」是**显式按钮** `:375-380`；压缩行 `CompactionItem.tsx:1-8`「it never replaces it … a window cut that left that event outside makes the row non-expandable rather than empty」。**opencode** `sst/opencode@6a89e9f`：`packages/app/src/session/timeline/history-machine.ts:1-8` `HISTORY_SCROLL_THRESHOLD=200` / `LOAD_TIMEOUT=30s` / `RETRY_COOLDOWN=2s`，`:40-46` 四态机含 `exhausted.stalled`（「the last page added nothing, so paging stops instead of looping」）；虚拟化 `timeline/virtualizer.tsx:278` + `:236` `overscan: 2`；压缩入场 `session-ui/src/message/compaction-entrance-machine.ts:1-10` `GRACE_MS=400` / `RECENT_DONE_MS=1000`（历史加载时已存在则**不演入场**）。**lobe-chat** `lobehub/lobe-chat@867a15a`：虚拟列表 + **常驻首行** `ChatList/components/VirtualizedList.tsx:56-63`（「inserting a row on load start would shift every index and remount each message, dropping local UI state」）；上滚按**意图**触发 `ChatList/hooks/useEarlierHistoryTrigger.ts:10` `EARLIER_HISTORY_TRIGGER_PX=200` + `:18-24`；压缩组要 hoist `ChatList/utils/compressedGroupOrder.ts:22-31`。**pi CLI** `@earendil-works/pi-coding-agent@1.6.0` `dist/modes/interactive/components/compaction-summary-message.js:38-52`：每个 compaction 一条独立折叠卡，一次渲染整条 transcript，**没有「补回队首」这个动作**。**ZCode** `3.19.1`（闭源，从 `app.asar` 读到的投影函数）：压缩摘要归 `providerContextOnly`，默认**不进**用户可见时间线 | 借：① 窗口是**尾随窗口 + 两阶段阶梯**（先挂已加载、再取更早），并 `clamp` 到已加载量（pi-desktop `transcript-window.ts`；与 pi-web 哨兵两分支互斥同构）；② 窗口单位是**行/轮**不是消息条数（lobe `buildChatRows`、opencode 虚拟化都以行为单位）——单轮 300 条回复时消息级窗口**失效**（实测我们 `turnStartOf` 塌缩成一个值）；③ 分页拼接**必须按稳定 id 去重**并做连续性断言（dsh），不靠「后端保证不重复」；④ 压缩痕迹位置**由数据推导**（pi-desktop `throughMessageId`），不是「每页补回队首」；⑤ 滚动锚点用**语义行 + 相对 top**，书签里带 `windowSize`；⑥ 取更早按**用户意图**触发（lobe wheel/touch/键盘），不能只靠 IntersectionObserver；⑦ 到顶要有**终止态**（opencode `exhausted.stalled`）；⑧ 空窗期不撒谎：pi-web 恢复期不画占位、pi-desktop 用「几何稳定后淡出」的 veil | 不借：**虚拟滚动本身**（lobe/opencode 靠它，但我们的过程折叠、批注 MarkBar、消息竖条滑块三者都挂在 `data-message-id` 上，lobe 为虚拟化专门写常驻首行防卸载，我们要跟上等于重做三套坐标系 → 本轮用行级窗口 + 上限，登记为后续需求）；不借 pi-web 的**整窗重挂**（`key` 变化丢滚动位置与展开态）；不借 pi-desktop 的 `content-visibility` + veil 组合（它的 veil 是为「首提交后几何仍在变」设计，我们没有那层异步重排，直接抄会多一层常显遮罩）；不借 ZCode 的「压缩摘要默认不显示」（用户需要知道历史发生过压缩） |
| **工具正文按需下发（2026-12-02 Task 0044 逐个读源码）** | **lobe-chat** `lobehub/lobe-chat@867a15a`：`packages/tool-view-model/src/project.ts:28` `BODY_ONLY_PROJECTION = { content: null, storedPayloadNeededBy: 'render' }`（只丢“模型那份正文”，因为屏幕上只有两个**按需打开**的界面会读它：fallback 渲染器与 raw/debug 查看器）；`:88` 投影时**保留原长度** `contentLength: message.content?.length ?? 0`；`:29-36` **跑着的不投影**（`content === LOADING_FLAT` 直接返回，注释说投影掉会留下 “an empty body behind a non-zero contentLength — a row that reads as finished and whose result never arrives”）；`:44-47` 没有 projector 时也只丢 body，且**只在确实有 body 时**丢；`:22-27` `pluginState` **故意不动**（折叠行自己、自动展开判定、整列 selector 都在展开之前读它）。契约在 `packages/types/src/message/common/tools.ts:88-93`：**“Length of the STORED result body, carried when the read path replaced `content` with a render-facing view model. Anything deciding ‘did this tool produce a result’ must consult it — see `hasToolResultBody`; a bare `!!content` test reads a projected result as still running.”**；消费侧 `.../AssistantGroup/Tool/toolResultBody.ts:9-22` `hasToolResultBody()` 同时看 `content` 与 `contentLength`。**pi-web** `later-3/pi-web@f3a5c91` `lib/session-reader.ts:287,377-408`：只有 `deferThinking` 与 `deferToolResultImages`（`:349-370` `omitToolResultBase64Images` 把图换成一行省略说明），**不省 `arguments`/`result` 文本**。**opencode** `sst/opencode@6a89e9f` `packages/session-ui/src/components/message-file.ts:5` `MIN_IMAGE_PLACEHOLDER_PX=96`（先保证占位尺寸再谈内容） | 借：① **折叠行要用的状态字段一个都不动**（lobe 的 `pluginState` 就是因此没动）；② 正文换成长度字段，让“有没有结果”的判定不变；③ **跑着的不裁**；④ 只在“用户明确要看的界面”才读正文，别的地方不依赖它 | 不借：lobe-chat 的 **per-tool projector 注册表**（`getToolProjector(identifier, apiName)` —— 它为每种工具产不同的 view model，我们只有一种折叠行形态，引入注册表是为不存在的需求付复杂度）；不借 pi-web 的“只 defer 图片不 defer 文本”（实测我们的 `arguments`+`result` 占 93.6%，那正是最大的一块）。**我们比 lobe-chat 保守的一处**：它整块丢 `content`；我们保留 `arguments` 的**单行预览截断副本**（`command` 前 120 字符、`content` 只留长度、`edits` 只留条数）—— 因为它的折叠行只显示工具名，我们的折叠行显示“这个工具干了什么”，整块丢掉就得改折叠行设计 |
| 资产打包与安装 | Pi `docs/packages.md`：`package.json` 的 `pi` 字段显式声明 + 约定目录；`pi install` 写声明到 `settings.json`；`pi update --extensions` 幂等 reconcile；本地路径装载不复制 | "声明 + 幂等 reconcile + 冲突保留先发现者并告警"的形态 | 不为 Life OS 另造一套包管理器 |
| 会话文件里 system 提示的 `sections` 语义 | Pi `system-prompt.ts`：`buildSystemPromptSections`（全量）与 `diffSystemPromptSections`（**只落变化的区，删除记 null**）；落盘的是补丁 | "补丁按序列累加 = 该轮真正生效的完整分区"这一还原方式；据此标注"本次变更 / 沿用上一轮" | 不借"把补丁当全量"的读法（面板第一版就是这样，第 2 轮只显示 2 个区，看起来像少了 5 个区） |
| **Task diff 检视与行级评论**（2026-11-07，Task 0010 逐个读源码） | **difit** `yoshiko-pg/difit` @`82a765c0`（2026-05-27，MIT，43.6k 行 TS）：折叠未改行 `src/client/hooks/useExpandedLines.ts` + 三向展开 `components/ExpandButton.tsx`（`DEFAULT_EXPAND_COUNT=20`）、过期评论 `hooks/outdatedComments.ts`（`codeSnapshot` 逐行比对）、位置头 `utils/commentFormatting.ts:14-23`（`path:L42`）与线程 prompt `:132-148`（`Reply N (author)`）、浮层定位 `components/DiffQuickMenu.tsx`（floating-ui `offset(6)`/`flip()`/`shift(8)`）、整块范围高亮 `src/client/styles/global.css:185-210`（`drag-selected-first/last` 只加一侧边框）、线程卡 `components/CommentThreadCard.tsx:250-382`（回复缩进 `ml-4 border-l pl-3` + 「Write a reply...」）。**opencode** `sst/opencode` @`6a89e9f2`（2026-11-07）：`packages/session-ui/src/components/line-comment-machine.ts`（draft/editing/viewing 状态机，避免"新评论草稿"与"编辑已有评论"互相覆盖）、`packages/app/src/composer/comment-note.ts`（`composer.attach` 结构化附件）、`packages/session-ui/src/pierre/commented-lines.ts`（Shadow DOM 里按行打 `data-comment-selected`）。**VS Code** `microsoft/vscode` @（`src/vs/editor/common/languages.ts`）：`CommentThread`（线程级 `state`/`canReply`/`collapsibleState`）与 `Comment`（条目级 `body`/`state`/`uniqueIdInThread`）**两层分离**、`CommentsFilters.showResolved` 默认 true、`CommentReply` 是同线程内的编辑器。**Gitea** `go-gitea/gitea` @`8848843`（2026-11-07）：回复 = 独立 Comment 行共享 `ReviewID`（`routers/api/v1/repo/pull_review.go:207-278`）、关闭权限 `CanMarkConversation`（`models/issues/review.go:916-944`：PR 作者 / 写权限 / 官方 reviewer / 评论者）、已解决会话默认 `tw-hidden` + 「show resolved」（`templates/repo/issue/view_content/conversation.tmpl:26-44`）。**Gerrit**（官方 `user-changeid.html`）：评论挂 Change-Id，"even across cherry-picks and rebases" | 借：整块范围高亮用覆盖层而非每行边框；回复缩进 + 线程内输入框；线程级 vs 条目级**两层**数据；回复是独立记录共享父 id；已关闭默认收起 + 显式开关；评论绑逻辑单元（Task）而非 commit；浮层的 `offset/flip/shift` 常数；"范围选完直接建草稿"的拖选手感 | 不借：difit 的 commit-ish 存储键（它自己警告 `Cannot normalize symbolic ref`，且只存 localStorage → 换设备/Agent 读不到）；difit/Gitea 的"已解决 = 删除"（我们保留数据 + 默认不渲染）；Gitea 的模板内嵌权限判断（我们把权限写成数据字段 + 纯函数）；VS Code 的 `showResolved` 默认 true（我们的视觉噪音反馈选收起）；opencode 的 Shadow DOM 行标记（我们的 diff 是自己渲染的，不需要穿透影子树） |
| 左侧图标轨与列收展 | VS Code Activity Bar（`src/vs/workbench/browser/parts/activitybar/activitybarPart.ts` + 官方交互：**点当前图标收起侧栏、图标条常驻**）；Pi Web `components/AppShell.tsx`（`useIsMobile()` → overlay 抽屉） | 图标轨常驻、**高亮 = 该面板打开**、点当前项收起、**不按窗口宽度替用户收列**；窄窗口用浮层抽屉保住内容区（不让内容被压扁，也不出现"点了没反应"） | 不借 VS Code 的视图容器/拖拽体系；不做 hover 自动展开；不做多列互斥（用户要求各自独立） |
| 会话区"正在工作"与过程流式 | Pi Web `components/ChatWindow.tsx`（`streamState` / `agentPhase` / `phaseLabel`）、`components/MessageView.tsx`（`ThinkingBlock` / `ToolCallBlock`）；Pi SDK 事件 `message_update.assistantMessageEvent`（thinking/text/toolcall）与 `tool_execution_start/update/end` | 事件流驱动会话区：阶段文案（等模型 / 思考 / 执行工具）+ 思考与工具块内联出现、按 assistant message 分段、段内 `contentIndex` 定序、跑完带耗时与结果；"没内容时显示阶段、有内容后显示块"的取舍 | 不借 Pi Web 的 CSS 变量体系与 i18n；不借它的 thinking 延迟加载接口（我们的历史走 `…/entries`）；不另发明事件名——沿用 Pi 的事件名 |
| SSE / 事件消费与重连（2026-10-25 多 Agent 后台完成任务 0007 复核，逐个读源码） | **Codex app-server** `codex-rs/app-server/src/thread_state.rs:322-441`（事件只发给订阅了该 thread 的连接）、`src/in_process.rs:620-680`（有界 channel：请求满 → 明确 OVERLOADED 错误）、`src/thread_status.rs:1-60`（RAII 守卫 Drop 时释放运行态）；**opencode** `packages/server/src/event-feed.ts`（全局总线、每订阅者有界队列 4096、溢出即失败）、`handlers/event.ts`（先发 connected、15 秒心跳）、`packages/client/src/solid/data.ts:636-650`（连上后 REST 快照，期间事件覆盖快照）、`packages/app/src/shell/notifications/notification.tsx`（未读 = 服务端 idle > viewed）；**Open WebUI** `backend/open_webui/socket/main.py:1401-1431`（信封带 chat_id 发 user room）、`backend/open_webui/main.py:1755-1800,1891-1899`（任务注册表驱动 chat:active）、`src/lib/components/layout/Sidebar.svelte:772-800`；**LibreChat** `packages/api/src/stream/GenerationJobManager.ts:5122,6168,9675`、`implementations/InMemoryEventTransport.ts`（回放双上限 + 明确错误）；**pi-web 旧版** `lib/rpc-manager.ts:510`（被停止的回合不发完成）、`:2742`（完成 → Web Push） | 一条全局流承载所有 Agent 的回合级事件（零丢失）；细节流按焦点路由（非焦点不洪泛）；运行态与未读是服务端事实且持久化；溢出即断线重快照（**不静默丢**，对齐 opencode 的"溢出即失败"但补上重连与重快照）；连接即快照（服务端先缓冲）；心跳发现死连接；被停止的回合不算完成 | 不借：Redis 任务注册表与多副本（单进程不需要）；LibreChat 的准入/转向队列（复杂度与本系统不匹配）；Open WebUI 的全量细节广播（并发时 token 洪泛）；pi-web HEAD 的 `runningSessionIds: []`（退化）；opencode 的"volatile，断线丢事件"契约（我们不接受丢失） |
| 新建会话 / 空项目的首次发送（2026-10-29 补：点击行为与空会话列表） | **Pi Web** `upstream/main@e533d9b`（2026-10-20）：`components/AppShell.tsx:901-954 handleNewSession` 点“新建会话”零请求（只改前端状态 + `router.replace('?cwd=…')`）；`hooks/useAgentSession.ts:928-943 ensureNewSession` 发送时才 `POST /api/agent/new`；`:903-927` 发送后立刻插 transient 行。空 runtime 不进历史：`lib/rpc-manager.ts:2362-2364`（`!persisted && (!isRunning() || !firstUserMessage)` → 跳过，注释写明“不要把 ensure_session 的空 runtime 泄漏进历史”），空闲超时回收 `:163-166, 708-733`。**Open WebUI** `main@33c1978d`：`src/lib/components/layout/Sidebar.svelte:937-950 newChatHandler` 零请求；首条消息才 `createNewChat`（`Chat.svelte:4787-4815`，记录与首条消息同一动作），命令按可用性过滤（`MessageInput.svelte:189-198`）。**Pi CLI** `pi@90d863f`：`session-manager.ts:1057` 新建只建内存 header，`:1166-1189` 有 user/assistant 消息才建文件 | 点击=界面动作、发送才建会话；列表只列承载过用户动作的会话（我们的判据 = 有名字的 pending）；草稿按 agent+project 归属；刷新用 URL 区分草稿与会话 | **不借** Pi Web 的 draftId/parked 草稿/草稿级模型选择（多草稿 key 管理，代价大于收益）；**不借** Open WebUI 的“建记录与首条消息同一动作”（要改 API，收益只是消掉罕见窗口）——我们补“明确非 2xx 删除刚建的会话”；**不借**其占位标题/自动生成标题（我们的标题来自首条消息） |
| 模态/对话框的焦点与键盘 | Pi Web `components/DirectoryPicker.tsx`（`autoFocus` 放在路径输入框）+ 其焦点陷阱只在 Tab 上做（`MobileDeviceSwitcher.tsx`）；React 官方 `autoFocus` 语义 | 对话框打开时**显式指定初始焦点**（`initialFocus`，调用方给 ref）；焦点陷阱/`Escape` 逻辑**只在挂载时建立**（onClose 走 ref），不在每次渲染重设焦点 | 不自己写"每次渲染重设焦点"的陷阱（曾把焦点拽回关闭按钮，输入框收不到按键）；不引入焦点管理库（2 处需求不值得）|
| 会话运行控制与输入（打断/插话/排队/压缩/斜杠命令） | Pi Web `components/ChatInput.tsx`（`onAbort` 在 Esc 触发、`onSteer`/`onFollowUp` 两个分支、`BUILTIN_SLASH_COMMANDS` 面板）与 Pi `AgentSession` 的公开方法（`abort/steer/followUp/compact/setModel/setThinkingLevel`）；Pi CLI `src/modes/interactive/interactive-mode.ts` 的命令清单 | 打断=Esc/停止按钮、生成中 Enter=steer、斜杠命令面板、↑/↓ 历史；**全部直接调 Pi 原生方法**，不自造队列 | 不借 Pi Web 的 i18n/CSS 体系；不借它「流式时隐藏内置命令」的取舍（我们的命令在非流式也可见） |
| 失败与重试的可见性（超时/重试/失败原因） | Pi 事件 `auto_retry_start` / `auto_retry_end`（`attempt/maxAttempts/delayMs/errorMessage`）与 assistant 消息的 `stopReason=error` + `errorMessage`；Pi CLI 在流式区显示重试与错误 | 工作指示行显示「第几次/共几次 + 原因」，失败气泡显示原因并给「重新发送」 | 重试次数与退避用 Pi 的策略，不自己调 |
| 代码检视与缺陷分级（四类检视 / 缺陷-质量-架构三分 / 交互交付四问） | Pi `CONTRIBUTING.md`（"You must understand your code"）+ `pi/AGENTS.md` 的 Code Quality 条目（不用 `any`、不内联 import、改前读全文）；pi-web `design-qa.md`（对照目标、像素尺寸、交互断言、findings）；vercel/ai-chatbot 的目录分层（`components/ai-elements`、`hooks/`、`app/(chat)/api/*`） | 借：四类检视、三类结论分开处理、交互四问、证据清单、用门禁代替自觉 | 不借：Pi 的"core 最小化"取舍直接搬到产品；不借"把标杆项目的功能补齐"的思路 |
| 失败一轮的动作归属（"重新发送"挂哪） | Pi Web 把 retry/重试信息做成**输入框上方的横幅**（`ChatInput.tsx:1487`，运行中的 retrying n/m）+ 通知架（`ChatWindow.tsx:686`）；ChatGPT/Claude 的 "Regenerate" 挂在**助手回复**下（重新生成的是回复）；ai-chatbot `message-actions.tsx` 只放内容动作（复制/投票/编辑），流式中 `return null`；它的**容器/原子分层**（`components/ai-elements/message.tsx` 导出 `MessageActions` 容器 + `MessageAction` 原子，业务层只声明这两个原子）是我们动作条分层的参照 | 借：动作条里"流式中不出现"、容器/原子分层；**不借**它们的挂载位置——它们的动作是"重新生成回复"，我们的语义是**重发用户消息**（Pi 没有 regenerate API，只能再发一次），所以挂在**那条用户消息**的动作条里（`frontend/src/resend.ts` 决定挂哪条）；助手的失败原因留在助手消息 |
| 运行中状态（阶段/计时/重试/过程详情） | Pi CLI `src/modes/interactive/components/status-indicator.ts`：spinner + 文案；**重试是实时倒计时**「Retrying (i/max) in Ns...（Esc 取消）」+ `countdown-timer.ts`；Pi Web `hooks/useAgentSession.ts` 的 `AgentPhase`（`waiting_model` / `running_tools` 带工具名与 progress）+ `ChatWindow.tsx` 的 `ProcessDetailsGroup`（**没有最终回复时自动展开过程详情**） | 借：阶段文案、重试倒计时、Esc 取消提示、无最终回复时自动展开过程；**加**我们自己的总计时（两家都没有）；"失败=回复"放左侧 | 不借：Pi Web 只显示阶段不带计时；Pi CLI 的 TUI 布局与颜色（我们走 token） |
| 顶部模型显示（默认 vs `/model` 覆盖） | Pi `settingsManager`（全局默认）+ 会话 `model_change`（session 级持久，`agent-session.ts::setModel`）；Pi CLI `/model` 是会话级、`persist` 才改全局 | 顶部显示会话当前模型；**未覆盖时跟随 Agent 默认**（默认变更 → 顶部跟着变）；覆盖必须有显式标记（计划 `lifeos_model_override` 自定义条目），不靠值相等推断 | 不借：Pi CLI 的"模型名即状态"（我们顶部要能看出"当前用哪个"）；不借用 `persist` 改全局（我们的 Agent 默认在自己的 config） |
| 记忆（四种角色 / 读写权限 / 隔离 / 工具契约） | **MemOS** `MemTensor/MemOS`：`MemCube { user_id, cube_id }`、`writable_cube_ids` / `readable_cube_ids`（搜索结果带 `cube_id`）、`agent_id` / `conversation_id` 隔离；本地插件 L1/L2/L3/Skill、SQLite + FTS5 + 向量、Memory Viewer。**Memmy**（同组织）：同一套记忆模型，服务化封装。`pi-memory` 仅作"日记=每日日志"形态参考 | 借：四层记忆模型（trace→policy→world model→skill）、按角色 ID 隔离（user/agent/cube）、本地 SQLite + 混合检索、"记忆可见"的 Viewer 形态、操作审计思路；写操作单角色、读取按优先级合并 | 不借：Cloud/Neo4j/Docker 自托管路线、团队 Hub 共享、软删除/可恢复（用户定硬删除，MemOS `deleteTrace`）、把项目记忆挂在 Agent 目录下（项目是全局实体，私有经验才归 Agent） |
| 失败归因与工具状态（超时/连不上/鉴权/…；未完成 vs 执行中） | Pi `ai/src/types.ts` 的 `StopReason`（含 `aborted`/`length`）与 `ai/src/utils/retry.ts` 的可重试错误模式（network/connection/fetch failed/getaddrinfo/ENOTFOUND/timed out…）；Pi Web 用 retry 横幅表达"正在重试"，ai-chatbot 用 toast 表达错误 | 借 Pi 的错误语义与模式清单（不自己编网络错误串）；按种类给 Actionable 文案 + 原始错误小字；工具状态按"这一轮是否在跑"判定（`live`） | 不借"只有一句通用失败提示"；不借把错误只放 toast（会话里要留痕） |
| 消息动作条（统一悬停出现、复制/重发 + 反馈；容器 + 注册项） | Pi Web `components/MessageView.tsx`：底部右对齐动作行，`hovered` 控 `opacity`/`pointerEvents`（0.12s），`isMobile` 常显且 44px，复制后"已复制"1.5s，流式中（`isStreaming`）不给复制，只复制文本块；vercel/ai-chatbot `components/chat/message-actions.tsx` | 借：动作行位置与悬停显现（`opacity`+`pointerEvents`，不挤布局）、1.5s 反馈、流式不显示、只复制文本 | 不借：桌面 22px 命中区（我们门禁 ≥28px）、fork/编辑类动作（分支暂缓） |
| 任务编号与目录 | ADR 约定（`adr.github.io`：`docs/adr/0001-record-architecture-decisions.md`，四位编号 + 短标题）；我们的 `task-types/<type>/TEMPLATE.md` 文档骨架（development A/B/C · general G） | 四位编号前缀（按项目连续）+ 可读标题（允许中文）；一个任务一个目录、文档按类别必需 | 不借"一个决策一个文件"（我们是目录 + 多文档 + phases/units）|
| 文件面板的根目录历史 | VS Code「Open Recent」（打开过的文件夹按最近使用排序，MRU）；Pi Web `lib/project-groups.ts · getRecentProjects`（按最近活动排序去重，**不另存历史**） | 用**已有数据**当历史：根白名单 `config/file-roots.json` 按最近使用排序（家目录固定第一），切换即提权；界面用现有 Modal 列出来（不新增控件/存储） | 不新建"历史记录"存储、不做无限条目管理；不借 Pi Web 的项目分组逻辑（我们是文件根，不是会话项目）|
| 创建实体的唯一性（Agent） | Kubernetes `metadata.generateName`（名字 + 随机后缀，id 不承载语义）；声明式创建的 create-or-return（`kubectl apply` / Terraform 的 name 唯一键）；GitHub/Slack 改名不改 id | 非 ASCII 名得到不透明 id（`agent-3f9a`）；**创建按 name 幂等**（同名返回已有实体，`created:false`）；工具描述写明"id 生成后稳定，改名不变，不要归档重建" | 不引入 idempotency-key 机制（调用方是模型，按 name 幂等已足够）|
| 聊天输入框（Enter 发送 / 输入法组字 / 多行） | Pi Web `components/ChatInput.tsx`：`isComposingRef` + `nativeEvent.isComposing` + `keyCode === 229` + `compositionend` 后 `COMPOSITION_END_ENTER_GRACE_MS = 100` 宽限；Shift+Enter 换行 | 整套判定与宽限值；组字中把 Enter 让给输入法、组字刚结束吞掉那次冒泡 | 不借其自研 textarea / 自适应高度 / 移动端 Ctrl+Enter 快捷键（我们用原生 textarea + rows=1）|
| 输入历史（空输入 ↑/↓ 取回本会话发过的话） | **Pi Web** `upstream/main@f130910`：`components/ChatWindow.tsx:822-833` 从**当前会话** messages 倒序派生（`getUserInputText` 只取 user 文本、`Set` 去重、上限 50、再 `reverse()` 成正序）；`components/ChatInput.tsx:1535-1541` 空输入 ↑ 打开历史、`:1443-1464` 面板内 ↑/↓ 导航、`applyHistoryInput` 采纳后写入并关面板。**Pi TUI** `pi@90d863f`：`packages/tui/src/components/editor.ts:428-438` `addToHistory`（`unshift` 新→旧、上限 100、只去相邻重复）、`:456-486` `navigateHistory`（↑ = 下标 +1）、`:924-950` 触发条件 `isEditorEmpty() \|\| historyIndex > -1`；`packages/coding-agent/src/modes/interactive/interactive-mode.ts:4222-4230` + `:3977-3979` 打开会话时 `populateHistory` 用该会话用户消息重置。**Open WebUI** `main@33c1978d`：`src/lib/components/chat/MessageInput.svelte:2294-2312` 空输入 ↑ = 回到本会话最后一条用户消息并进入编辑 | 历史**按会话**且**从会话消息派生**（不自记第二份流水）：切会话天然隔离、刷新不丢；↑ = 更旧（与"最近一条在前"的数组同向）；"空输入"只是**进入**浏览的条件，已在浏览时输入框非空也继续走；上限 50（照 pi-web）与全局内容去重（照 pi-web） | 不借 Pi Web 的"↑ 弹历史菜单"形态（我们直接填入输入框，与 Pi TUI 一致、键程更短）；不借 Pi TUI 的 100 条上限与"只去相邻重复"（口径见 `02-fix.md` 数字来源）；**不额外持久化输入历史**（三家都没有：TUI 靠打开会话回填、pi-web 纯派生、Open WebUI 只回最后一条） |
| 输入框对象结构（composer / 菜单 / 排队 / 横幅） | Pi Web `components/ChatInput.tsx`：L1419-1485 排队消息在 textarea 上方成组显示、L1487-1514 retry/compact 横幅同容器、L1054-1177 slash/history/@ 菜单键盘导航、L1393-1416 单一 wrapper（`maxWidth:820;margin:0 auto`）；LobeHub `src/features/ChatInput/Mobile/index.tsx`：`ChatInput` header/footer action bar + `InputEditor defaultRows=1` + `SendArea`，`fullscreen` 才绝对定位铺满 | 输入区视为**一个对象**：textarea、发送/停止、palette、排队/横幅在同一容器内分组；移动端默认 1 行，菜单/发送在附近；视觉用我们自己的 token | 不借 Pi Web 的 inline CSS / i18n / 自研 textarea 与自动高度实现；不借 LobeHub 的文件上传/expand 机制；不把同一输入对象的动作拆到不相邻区域 |
| composer 视觉（留白/提示/尺寸/焦点） | vercel/ai-chatbot `~/Code/reference/ai-chatbot` @c2f8235 `components/chat/multimodal-input.tsx:536-577`（textarea 独行 min-h-24 大留白 + 底部 Footer 行工具左/发送右；placeholder 单句 "Ask anything..."），open-webui @33c1978 `MessageInput.svelte:2066-2251`（rounded-3xl、placeholder 单句、focus 换边框色），LibreChat @8e5ef1f `ChatForm.tsx:375-452`（focus 档位换 shadow；textarea 单行 py-3.5） |
| 借：单句 placeholder + 键盘提示同位；末行对齐发送钮；容器焦点整圈状态；空态低密度 | 不借 ai-chatbot 的 28px 尺寸（低于我们主操作≥44 档）、不借 inline CSS/Svelte 实现细节、闭源印象不作为证据（2026-10-26 曾因凭记忆判 ChatGPT/Claude 被用户纠正；本轮全部 A 级源码） |
| Life OS 自有工具（Agent 创建/归档、任务、项目） | Pi `extensions.md §Tools`（`defineTool` + 注册；throw = 失败结果；`content`+`details` 必填）与 `sdk.ts` 的 `tools` **白名单**语义（列出的才启用）；`annotations` 借 MCP 的 destructiveHint 等标注 | 用 Pi 的工具模型定义名字/英文描述/参数 schema/标注；业务动作下沉到 `src/agents.ts`（工具与 HTTP 共用一份实现）；工具名显式写进 allowlist | 不自己实现工具循环、参数解析或事件；不绕开 Pi 的工具系统（如让模型直接「执行命令」模拟工具）|
| 技能（skill） | Pi `docs/skills.md`：约定目录 + 递归发现；启动只把 **name/description/path** 放进 system prompt；正文按需读取 | 目录约定、发现顺序、"索引进 prompt、正文按需" | 不改 Pi 的发现规则 |
| 用户目录布局 | 实机 `~/.pi/agent/`：`auth.json`、`models.json`、`settings.json`、`extensions/`、`skills/`、`npm/` | 家的根放**名词式 json**（`config.json` 风格）、子目录按功能 | 不照搬 Pi 目录名（我们的家叫 `~/.lifeos`） |
| Agent 会话装配 | Pi `createAgentSession({ appendSystemPromptOverride, settingsManager, sessionManager, resourceLoader, customTools, model, thinkingLevel, providerRequestGate })` | 只用公开入口，不自建运行时 | 不 fork/改造 Pi |
| 运行时资产随包发布 | 本仓库实测教训（2026-10-15）：资产必须进构建（`nitro.config.ts` `serverAssets`），dev 读源码、构建态读 `assets:<baseName>` | 同一读法通吃两种形态 | 不假设"源码一定在" |

| 凭据与环境变量的解析/生效（2026-11-03 补，Task 0017） | **12-factor App** §III（config 存 env，不存代码）；**Node dotenv**（`dotenv.config()` 一次性注入 `process.env`）；**dotenvx** / **Vault Agent 模板** / **k8s reloader**（文件变化 → 重新注入，进程不重启）；**Kubernetes Secret → env**（`envFrom`，启动时注入，起完改不了）；**AWS Secrets Manager / Vault**（运行时按 TTL 拉取，凭据可轮换）；Pi `packages/coding-agent/src/core/resolve-config-value.ts`（`${VAR}` 模板解析：`$$`/`$!` 转义、`!cmd` 命令式）与 `packages/ai/src/auth/context.ts:24-30`（`process.env[name]`，`value.trim().length > 0` 才算有） | 借：**引用式配置**（`models.json` 只存 `${VAR}`，值永远来自 env）；**启动即校验、失败要可见**（fail fast 的意图，但我们的实现是 warn + 请求时拦，理由见"不借"）；**按需现取**（`checkAuth()` 每次实时读 `process.env`，而不是缓存快照）；**文件热重载只读不执行**（学 dotenvx/reloader 的"重新注入"，但用静态解析代替跑 shell） | **不借** dotenv 的"一次性注入"（进程起来后改文件无效，正是本次故障）；**不借** `zsh -ic` 重跑用户 shell 配置（实测 **7.5 秒/次**，且会执行 `.zshrc` 全部副作用：conda init、nvm、后台守护）；**不借** Vault / AWS SM 那类凭据服务（单机项目，无多副本与集中轮换需求）；**不借** `exit` 式 fail fast（`models.json` 有 12 个 provider，一个本地模型没配就崩服务会把"3 个能用"变成"全不能用"，改为逐条 warn + 用到时拦） |

### 2. 次参照（只在写明场景时使用）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| 安装记录（install receipt）的**文件名** | Homebrew `INSTALL_RECEIPT.json` | **只借用词** `install-receipt.json` | 不借它的机制（Cellar 布局、formula 概念） |
| 依赖/内容锁定概念 | npm `package-lock.json`（Pi 自己也在用：`~/.pi/agent/npm/`） | "锁定 + 漂移检测"的想法（我们记录 sha256 判断用户是否改过） | 不引入 npm 依赖树语义 |

### 邀请码与访客入口（2026-12-09 补，场景一 M1 · 五问见 Task 0002 `02-design.md`）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| 邀请码的**生命周期**（建/轮换/撤销/额度） | **Dify** site access code（`dify @ 2ab88fd` `openspec/specs/webapp-auth-and-passport/spec.md`：可轮换、站点可停用）；**Rocket.Chat** invite（`034260e` `packages/core-typings/src/IInvite.ts:3-12`：days/maxUses/expires/uses） | 码可**轮换**（旧链接立即失效）与**撤销**（停新注册）分开；行内直接显示 到期 / 已用 N/M / 用户数 | 不借 Dify 的四档 access mode 与 Passport/PKCE（企业级，v1 不做可见性）；不借 Rocket.Chat 的频道/联邦 |
| 访客**身份与状态** | **Open WebUI** user.role 默认 `pending`（`c38885a` `backend/open_webui/models/users.py:140-147`）；**Chatwoot** contact（`2a1dd48` `app/models/contact.rb:13-20`：identifier/email 唯一、格式校验） | 三态 `active/pending/disabled` 原样；用户名+邮箱在码内唯一、大小写归一；邮箱是换设备认回身份的锚 | 不借 Chatwoot 的 contact merge 与多渠道；不借 Open WebUI 的 group permissions（可见性阶段再说） |
| 访客页**独立渲染** | **LobeChat** share 路由（`867a15a` `src/app/spa-share/[locale]/[[...path]]/route.ts`：分享页单独渲染，不混进主应用） | 一条独立路径 + 独立骨架：访客 DOM 里没有主人侧栏/设置（不是"藏起来"） | 不借它的分享统计/图片分享 |
| 设置里的**多实体管理**（码 × 用户） | 既有 `settings` 模式（`frontend-spec.md` §8）+ Chatwoot 的"按 contact 看会话"心智 | 码 → 用户数 → 用户列表三层；同一屏完成"建码 → 发链接 → 管人" | 不为 2 个实体造弹窗层级；不把用户列表拆到另一个页面 |

### 前端页面布局（2026-10-21 补）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| 个人资料编辑（头像/名字/简介/身份） | Instagram「编辑主页」、**LobeHub Agent Profile**（`ProfileEditor/AgentHeader.tsx`：头像 72 + 大标题；`ProfileEditor/index.tsx`：顶部资料区 + runtime config 面板 + prompt editor，无 Tab）、**Grok Bot**（Name / Job / Description 三字段）、OpenAI ChatGPT 资料区 | 头像作为视觉锚点；名字/简介/身份成组；头像立即生效；一个清晰的主保存；移动端单列；模型/运行配置作为同页面板，不另开页 | 不借社交产品的品牌渐变/玩法；不把“用户名/关注数”等社交字段搬进来；不借 GitHub 式死板设置列表 |
| 两段式配置（基本信息 / 模型） | ChatGPT 个性化设置、Claude 个人偏好、LobeHub Agent Profile（runtime config + prompt 同页） | 按任务分组；模型作为同页配置面板；只有 3+ 分区才用全宽 Tab/侧栏；窄屏单列 | 不用左上角小胶囊；只有 2 段时不硬上侧栏；单实体编辑不把头像塞进左栏 |
| 单实体编辑 vs 多实体导航 | LobeHub Agent Profile（顶部 header，无左栏）；Slack/Discord 设置（多实体/多分区才用左栏） | 单实体：顶部资料 header + 单页 sections；左栏只用于多 Agent/多分区导航 | 不把单个头像当作左栏全部内容；不为 2 个 section 造一个空左栏 |
| 多 Agent 工作台（参考形态） | CopilotKit OpenBot（每个 agent 一个 channel；工作上下文留在 channel）、LobeHub 左侧 agent 列表 | 多 Agent 时用左栏承载“Agent 列表/切换”，不是单个 profile；会话按 Agent/Channel 保持上下文 | 不把“单 Agent 配置弹窗”做成左栏工作台；不借 OpenBot 的后端/权限实现 |
| 模型选择（provider / model / thinking） | OpenAI/Claude 模型选择、VS Code 设置里的模型项 | 服务→模型→档位联动；显示当前默认；只列模型支持的档位；保存后说明影响范围 | 不做大表格/目录式模型清单；不把未支持的档位显示成可选 |
| 会话过程状态条 | Pi Agent TUI `FooterComponent` + `StatusIndicator` + viewport 分层 | 固定底部状态；tokens/context/model；spinner/重试倒计时；状态与消息流分层 | 不搬 TUI 的终端字符布局；不用状态条替代消息内容 |
| 移动端会话/设置 | ChatGPT / Claude 手机端（抽屉 + 固定 composer）；LobeHub 移动端响应式设置；Linear 手机端（单列 + 底部导航）；Instagram 编辑资料手机端（全屏表单 + 单保存） | 单主列、抽屉/底部导航、固定 composer、全屏设置、触控目标 44、键盘/安全区；多级导航用 drill-down（选上一级进下一级，不关闭）；状态条只保留关键项 | 不把桌面三列压窄；不保留 hover-only；不照搬桌面侧栏宽度 |
| 手机返回栈 / 全屏表面 | **LobeHub** `src/routes/(mobile)/settings/_layout/Header.tsx`（`ChatHeader showBackButton` + sticky）、`src/features/Pages/MobilePageHeader/index.tsx`（`location.key === 'default' ? '/' : navigate(-1)`）、`src/components/server/MobileNavLayout.tsx`（header 在滚动区外）；**LibreChat** `client/src/components/UnifiedSidebar/mobile/Scrim.tsx`（可聚焦 scrim）、`client/src/hooks/Nav/useDrawerDismiss.ts`（焦点交还/inert）、`client/src/components/UnifiedSidebar/mobile/BottomBar.tsx`（`env(safe-area-inset-bottom)`）；**Open WebUI** `src/lib/components/layout/Sidebar.svelte`（`MobileSwipePanel`、选中即关闭、关闭态 `inert`） | 详情页/全屏面板有明确返回；直接进入无历史回根；选中叶子关闭、选上级 drill-down；全屏表面锁背景、焦点循环、关闭还原焦点；底部安全区用 `env()`；页面只存在一个滚动容器 | 不借社交产品的业务功能/品牌色；不把桌面 aside 直接铺成手机全屏；不照搬 LobeHub 底部 Tab（我们的根是单一聊天）；不照搬 LibreChat 的复杂手势实现，手势只做返回 |
| 会话回到底部 | **Pi TUI** `pi/packages/coding-agent/src/modes/interactive/tui-renderer.ts:32` 的 `scrollToEndIndicator`：`↓ Jump to latest message`，离开底部时出现，点击回到底部；`chat-viewport.ts` 的 `follow: "end"` | 离开底部才出现；向下箭头/“回到底部”；点击后恢复跟随；桌面和手机同一语义 | 不照搬终端字符/快捷键样式；不做常驻按钮、不在贴底时占位 |
| 会话状态条 / Token 展示 | **Pi TUI** `FooterComponent`/`StatusIndicator`；**Codex TUI** 可配置 status line（model/context/tokens）；**Claude Code** 可配置 status line（context/cost）；**Gemini CLI** `ContextUsageDisplay`；**LobeHub TokenTag/UsageDetail**（emoji 指示 + 数字，点击展开用量） | 固定底部/输入区；符号 + 数字 + tooltip/点击详情；上下文/成本/限额按需；窄屏隐藏次要项 | 不满屏文字铺开；不裸用无图例箭头；不把 usage 做成大表格常驻 |

> 状态条/Token 参考：Codex status line https://github.com/openai/codex/blob/main/codex-rs/tui/src/bottom_pane/footer.rs ；Claude Code status line https://code.claude.com/docs/en/statusline ；Gemini CLI ContextUsageDisplay https://github.com/google-gemini/gemini-cli/blob/f8541cf7/packages/cli/src/ui/components/ContextUsageDisplay.tsx ；LobeHub TokenTag https://ui.lobehub.com/components/chat/token-tag / UsageDetail https://github.com/lobehub/lobehub/blob/6c1e6aea/src/features/Conversation/Messages/components/Extras/Usage/UsageDetail/index.tsx ；Pi TUI footer/status。

> 移动端参考：Apple HIG 44pt https://developer.apple.com/design/tips/ ；Material 3 48dp https://m3.material.io/foundations/designing/structure ；WCAG 2.5.5 44×44 https://www.w3.org/WAI/WCAG21/Understanding/target-size.html 。

> 参考链接：LobeHub `https://github.com/lobehub/lobehub/blob/6c1e6aea/src/routes/%28main%29/agent/profile/features/ProfileEditor/index.tsx` / `AgentHeader.tsx`（顶部头像 72 + 大标题，runtime config 面板 + prompt editor，无 Tab）；Grok Bot `https://docs.x.ai/grok-bot/bots`（Name / Job / Description）；OpenBot `https://www.copilotkit.ai/openbot`（每 Agent 一个 channel 的工作台，不是单 Agent 配置弹窗）；Instagram 编辑资料 https://help.instagram.com/583107688369069 ；编辑个人资料/bio https://help.instagram.com/936495066470190/ ；ChatGPT 资料 https://help.openai.com/en/articles/20001539-shareable-profiles-in-chatgpt ；ChatGPT 自定义指令 https://help.openai.com/en/articles/8096356-chatgpt-custom-instructions ；Claude 个性化 https://support.claude.com/en/articles/10185728-understanding-claude-s-personalization-features ；Pi TUI `pi/packages/coding-agent/src/modes/interactive/components/footer.ts` / `status-indicator.ts` / `theme/dark.json`。

### 对话区升级：社媒式身份 + 过程折叠（2026-11-02 补，Task 0014）

> 用户提供的素材：`frontend/resources/` 12 张 webp（SaaS 仪表盘 / IM / 落地页混合）+ 2 张 GitHub Copilot 会话截图（`Snipaste_2026-11-01_22-01-36.png` / `22-05-25.png`）。
> **素材索引与读取规则**：每张图的内容/布局/风格/可借/不可借、以及“先读索引→联系表→单张缩略→原图”的四级阶梯（实测全量读原图 ≈ 33,700 图像 token，看联系表 ≈ 3,500，只读文字索引 = 0）见 `frontend/resources/AGENTS.md`。**要翻参考图先读那份，不要直接读图。**
> **关键结论：14 张里只有那 2 张 Copilot 截图含"Agent 干活过程怎么折叠"的信息**，其余是版式气质参考。

| 场景 | 参照点 | 为什么这样设计 | 好处 | 适用条件与代价 | Life OS 现状 | 倾向 |
|---|---|---|---|---|---|---|
| **过程折叠的形态** | **GitHub Copilot 会话**（用户 11-01 22:01/22:05 截图，C 级观察）：工具调用渲染成一行行 `🔧 View ThemeToggle.tsx` / `>_ Run the focused Theme…`，无边框无底色，末尾极小的 `5s` | 一轮里工具调用可能几十条，逐条展开会淹没正文；但用户又要能确认"它到底干了什么" | 过程默认让位给结论，一行即可扫过；要看细节再展开 | 代价：丢失"每条工具输出"的即时可读性——对调试场景不够；适用前提是**过程可点开** | 单轮工具数可达 **194 次**（实测 01a14774），远多于 Copilot 的个位/十位 | **只借"轻量单行"这个形**；不逐条列工具（194 行等于没折叠）；不做摘要 |
| **过程条只给统计，不做摘要** | **无参考可借**（Copilot 给 `5s` 是一致思路，但它不汇总次数）；用户 2026-11-02 直接裁决 | 摘要要额外调一次模型：多花钱、多等一轮，还会引入"这段过程说了什么"的第二套事实 | 零额外成本、纯可数事实、永不与完整过程矛盾 | 代价：用户看不到"干了什么的概括"——但那本就该点开看 | 已有 `durationMs` / `usage` 字段，无需新增数据 | **采用**（自研）。工具次数 · 时长 · token，三项都可缺省 |
| **折叠粒度 = 一轮** | **无参考可借**；依据是自有数据 | 每轮 assistant 消息数中位 6、平均 12.7、**最大 198**；按"一条消息"折会碎成上百块 | 一轮 = 用户一句 → Agent 停，符合"一问一答"的心理模型 | 代价：轮内所有中间过渡语一并被收起（那正是想要的） | `groupIntoSpans()` 按用户消息边界切轮 | **采用**（自研） |
| **折叠后留哪段正文** | 沿用 `chat.md §3.3` 既有语义：最终回答取**最后一段** text | 中间段的 text 是过程独白（"我先看一下…"），不是给用户的回答 | 结论始终在折叠区外面，一眼可读 | — | 现有渲染顺序即可 | **采用**（复用既有规则，不新立） |
| **参与者表达（会话列表 / 头部 / 消息行）** | **Codomo 看板**（`original-f5768864…webp`：header 右侧叠放头像 + `+8` + `Add assign`；任务卡底叠放小头像）、**Design You**（`original-27f477cc…webp`：`Internal Teams` 头像组 + `+N`、卡内 `CI: COO` 名字:身份标签）、**GitHub Copilot**（`Snipaste_2026-11-01_22-05-25.png`：参与者块 = 头像 + 名字 + 时间 + 动作条） | 一屏要区分多个说话人（用户 / Agent / 未来的多 Agent）；"一组参与者"用叠放 + 计数，单人用头像+名字+时间 | 叠放省空间、`+N` 可扩展；参与者块自带身份时，多方同屏不塌 | 代价：叠放的头像太小（16–24）无法点开；名字在窄列里放不下 | 会话列表 272→300 宽；已有 `AgentAvatar`/`UserAvatar` 与 24/20/16 尺寸档 | **采用**（Task 0015 · T17）：列表行叠放（Agent↔Agent）或单头像（用户↔Agent）；头部 chip 串；消息行单头像。**没找到**"Agent↔Agent 多会话列表"的先例（14 张全是人↔人协作），列表行的具体形状是"叠放机制 + 本节字级"推导的，**待实现后复核** |
| **头像 + 名字 + 时间 + 左右分侧** | **Grok Bot 群聊**（`reference-baseline` §2 既有行）、**Telegram/Instagram/微信**（用户口述："像微信，发起方始终在右"） | 一屏要区分多个说话人（用户 / Agent / 未来群聊的多个 Agent） | 谁说的、什么时候说的，扫一眼即得 | 代价：每条消息多一行头部，垂直空间变密 | 现有 `AgentAvatar` + `align` 参数已具备；缺"用户"这个身份 | **采用**；用户侧头像 = 本人（`/api/profile`），**不引入"用户 Agent"实体** |
| **两条会话区滑块（宽度 / 字号）** | **Obsidian 专注模式**（用户指定，C 级观察：正文居中约 1/3 屏，其余留白） | 长文阅读需要窄列；代码/表格需要宽列；同一个人不同任务需求不同 | 一套界面覆盖两种极端，不用做两套 | 代价：滑块本身要占一个入口；宽度参与列宽预算（我们的 `layout.ts` 已有唯一出口） | 原先 `--container-reading: 860px` 硬编码 | **采用**：专注（视口 1/3，地板 360）→ 视口宽 → 铺满；字号 85%–200% 整组等比 |
| **头像随字号缩放** | 用户 2026-11-02 现场发现："纯字号变大了而头像没跟着一起变，就有点畸形" | 头像是文字行的视觉锚点，比例失衡会被一眼看出 | 大字号下排版仍然协调 | 代价：头像最大 1.6×（防止在 200% 时吃掉正文宽度） | `AgentAvatar` 接 `size` 参数，已支持 | **采用**（自研规则：随放大、不随缩小、双向封顶） |
| **用户气泡的最大宽度**（Task 0004） | **Open WebUI** `src/lib/components/chat/Messages/UserMessage.svelte:431`（`max-w-[90%]`；repo `open-webui/open-webui`、`main`、`33c1978d5bad52a31df75ea55143025dfad18d16`、2026-10-25）；**Vercel ai-chatbot** `components/chat/message.tsx:180`（`w-fit max-w-[min(80%,56ch)]`；repo `vercel/ai-chatbot`、`main`、`c2f8235e1f3ea903ad8b7f61447c4f74164b5c58`、2026-07-08）；助手侧无上限的旁证：Open WebUI `ResponseMessage.svelte:709`（`flex-auto w-0`，没有 max-w，跟随列宽） | 气泡跟文字长短自适应，但需要一个上限；上限用**比例**跟容器、用 **ch** 跟字号，才能在宽屏 / 窄屏 / 大字号三种变化下都不难看 | 比例上限防止窄列被撑破；ch 上限防止宽列一行 100+ 汉字。Open WebUI 只有 90%（无 ch，铺满模式下列 1924 时气泡可到 1731）；Vercel 只有 80%+56ch（比例更紧）；两家都没有用一个数覆盖两种边界 | 我们的列宽本身就是相对量（滑块 → `--container-reading-width`），两个相对量叠加不需要任何像素字面量；助手侧我们统一列宽（与 Vercel 一致） | 原先 `--container-bubble: 720px` 写死；用户 2026-11-02：「按屏幕比例，而不是固定数值」 | **采用 `min(90%, 56ch)`**（两家各取一段：90% 抄 Open WebUI、56ch 抄 Vercel）；**不借** Vercel 的 80%（更紧，且我们已有 56ch 约束行长） |

**没借的部分与理由**

| 看到的 | 不借 | 理由 |
|---|---|---|
| Copilot 逐条列每个工具调用 | 不借 | 我们的单轮工具数可达 194；逐条列等于没折叠 |
| SaaS 仪表盘那 8 张（01/02/03/05/07/08/12 等） | 不借 | 信息密度靠"卡片 + 满屏边框"堆出来，与 `frontend-spec` §2「靠背景差 + alpha 描边分层」直接冲突 |
| 所有参考图的品牌色 / 图标集 / 插画 / 字体 | 不借 | 数值只来自 `tokens.css`；视觉角色映射到 token，不搬品牌色（`process.md` Step 2 硬规则） |
| 社媒式的"已读回执""在线状态" | 不借 | 单人系统无此语义（同 §2 既有结论） |

**复核触发**：出现**群聊**（多个 Agent 同屏）→ 分侧规则要重评（"只有自己发的话在右"该扩展到"每个 Agent 一个固定侧"）；出现 **Agent 间对话的 drawer** → 过程折叠要确认是否两处共用（当前共用 `MessageView`）；单轮工具数分布变化（例如以后普遍 < 10）→ "不逐条列工具"这个结论要重评。

### 文字选区（::selection）与行尾动作（2026-11-10 补，Task 0009 第四轮）

| 场景 / 需求 | 参考（来源 + 版本为什么可靠） | 为什么这样设计 | 好处 | 适用条件与代价 | Life OS 当前情况 | 当前倾向 |
|---|---|---|---|---|---|---|
| **文字选区**（用户 2026-11-10：暗色模式拖选"背景高亮基本看不见"） | **Gitea**（A 级，本机 `~/Code/reference/gitea`，`web_src/css/base.css:269-272`：`::selection { background: var(--color-primary-light-1); color: var(--color-white) }`，深浅主题各有值 `theme-gitea-{light,dark}.css:17`）；**Gitea 编辑器**（`codeeditor.css:177-181`：alpha 档 + `currentcolor`，light 30% / dark 50%）；**Rocket.Chat**（A 级，`codeBlockStyles.ts:13-15`：代码块 neutral 档）；**LobeChat desktop**（A 级，`chatPanel.css.ts:544-546`：主色 22% alpha） | 选区是"把文字从页面里抬出来"的临时层：实心主色 + 反色字让边界立刻清楚；代码区不能盖死语法色，于是退为 alpha + currentcolor | 深浅色都可见、与主题主色同源（皮肤换色不需要新决策）；alpha 档让代码选中仍可读 | 代价：页面主色弱（neutral 预设）时选区是"亮灰块"而不是彩色——与主题语义一致但偏淡 | 旧实现 `tokens.css:437` 用 `accent-soft`：深色下 L*≤30 与页面底（L*≈29）同亮度 → 隐形（与规范 2.26 的 soft 底同病） | **采用 Gitea 分档**：普通文本 = `accent-solid` + 白字（白字 AA 由 token 语义保证）；代码区（`pre`）= accent-solid alpha（light 30% / dark 50%，抄 Gitea 两档）+ `currentcolor`。**复核触发**：换主题引擎或 accent 语义变化时重算 |
| **行尾动作（配置/删除）hover 才出现**（用户点名"与会话行一致，不占常驻空间"） | 内部先例 **SessionRow**（Task 0015 已验收的槽位模型：动作区与状态叠在同一格、hover 换内容不换几何、键盘 `group-has-[:focus-visible]`、触屏 `@media(hover:none)`） + 参考 **GitHub Copilot 会话行**（动作条 hover 出现，§4 既有行） | 常驻按钮污染扫描线：列表里每行都带两个图标时，扫名字的效率下降 | 行在静止时只有内容；hover 一格之内完成状态↔动作切换 | 代价：按钮不可见 = 可发现性下降（触屏由 focus 覆盖，键盘由 Tab 覆盖） | `Row` 是行容器的**唯一通用实现**（规范 2.3 的容器），-agent 行是唯一传 actions 的使用点 | **上移进 Row**：`status` 槽 + actions 覆盖层；使用点只传数据，不写可见性分支 |

### 文字排版体系（2026-11-10 补，Task 0009 第六轮涉案四家）

| 场景 / 需求 | 参考（项目 + 位置 + 版本） | 为什么这样设计 | 好处 | 适用条件与代价 | Life OS 当前情况 | 当前倾向 |
|---|---|---|---|---|---|---|
| **正文字号+行高成对、“区块一套字档唯一来源”** | **Tailwind Typography**（官方 prose 插件；`evidence/refs/tailwind-typography/src/styles.js:33-63`，commit `e3714a3` 2026-06-08） | prose 的每一档字号都带自己的行高（p 14/24=1.714、h1 30/36），间距一律 em——换基准字号（sm/base/lg/xl）整组联动不破 | 字号改时不破行距；词汇天然收敛（插件本身只暴露一套） | 只覆盖 prose（聊天正文/文章），仍须自行定导航/表格的配对 | 旧版有字阶 token 但**行高与字号同档定义在 tokens.css**、应用层再拼（audit-ui 抓 6 字号） | **采用**：配对表（frontend-spec §2.1）mm 其结构——每区块定「主/次/密度」三格，audit-ui 词汇普查作机器门禁 |
| **md 正文 单基准+倍数 + 用户偏好驱动** | **LobeChat Markdown**（`evidence/worktree/evidence/refs/lobe-ui/src/Markdown/style.css:3-150`，commit `33729d4` 2026-11-04）；**astro-koharu**（同目录 md css:20-21，commit `329ce55`） | lobe：`--markdown-font-size` 单源 + `header-multiple`（h2=base×(1+m)、h3=×1.5、h4=×1.25）+ 行内码 0.875em；行高 1.8。koharu：`--reader-font-size / --reader-line-height` 由 `store/settings.ts` 注入——**阅读器参数由用户调，CSS 只读变量** | 换头字号（用户偏好）一次到位；残内代码、表格永随正文 | 单基准倍数制不能有「独立」字号档（正是纪律所在）；倍数写错一次全省离谱 | 我们 md-body h1-4 1.25/1.12/1.02 — 倍数制结构已同，数值刻意更"对话克制"（h2 在 lobe 是 ×2 巨大头号，聊天里不需要） | **借结构不抄数值**：保留我们的克制倍数（但外部证明这个结构是业界惯例不是我们是凭空直觉）«呼应用户 hash 已有印象 idea» |
| **行高分离（正文 vs 代码块）与字谱域独立** | **hexo-theme-butterfly**（`evidence/refs/butterfly/source/css/var.styl:31-51`）：全局 14px、text-line-height=2、`$line-height-code-block=1.6` 独立变量；**LobeChat** markdown 行高 1.8（同上） | 中文的多段正文行高要给行距更保（2），代码块要密行（1.6）——单一 line-height 变量锁死两头都不好看 | 中文屏的正文呼吸感 + 代码的紧凑可读并列 | 视**行高变量**与**字体设定分离**（阅读器层设置可调）已是 blogger 圈确认的做法 | 我们 md 正文 1.72 / 代码块 1.6 —— 在三家区间（1.7–2 / 1.6 内）*数值保留，只补依据* | **数值保留（既有实现合理）；依据落 A 级**（杜绝 D 类条文；用户质疑的行走路线从这轮关闭） |

### 思考块渲染：正文从哪来 / 什么时候说取不回（2026-11-19 补，五家源码可核）

用户 2026-11-19 点名"pi agent、pi web、其他 pi 插件、lobehub"。逐行核对**同一个问题**，五家一致：

| 场景 / 需求 | 参考（项目 + 位置 + commit） | 那一行 | 借什么 | 不借什么 |
|---|---|---|---|---|
| **思考正文的显示来源** | **pi agent** `pi@90d863f` `packages/coding-agent/src/modes/interactive/components/assistant-message.ts:91-170` | `updateContent(message)` 每次事件到达重建整块；正文直读 `message.content` | "会变的东西不复制"：每次事件到达重新渲染 props | 它的 TUI 容器模型 / `thinkingVisibilityOverrides` 的点击切换（我们用 React state 表达展开态） |
| 同上 | **pi-web** `f3a5c91` `components/MessageView.tsx:946` | `{loading ? … : error ?? (block.deferred ? content : block.thinking)}` | **正文永远直读 block；只有 deferred 才用取回来的 content**；判定顺序 = 正文 → 错误 → 加载 | 它的 per-block `useState`（`expanded`/`content`/`loading`/`error` 四个，我们合成三个） |
| 同上 | **lobe-chat** `867a15a` `src/features/Conversation/components/Thinking/index.tsx:70-82` | `<MarkdownMessage animated={thinkingAnimated}>{content}</MarkdownMessage>`（content 是 props） | 只有"展开态"进 state，内容不进 | `useAutoScroll`（我们用自己的贴底跟随） |
| 同上 | **opencode** `6a89e9f` `packages/session-ui/src/message/message-content.tsx:1306` | `<PacedMarkdown text={props.content.text} streaming={props.streaming} />` | 内容 + 流式标志都走 props，分开传 | `PacedMarkdown` 的逐字节奏（我们不做打字机效果） |
| 同上 | **open-webui** `c38885a` `src/lib/components/chat/Messages/ContentRenderer.svelte:353-368` | structural blocks（含 reasoning）走 `content={extracted.detailsContent}` | 先派生再渲染，渲染层不做二次状态 | 它的 Svelte store 结构 |
| **流式消息与服务端事实** | **pi-web** `f3a5c91` `components/ChatWindow.tsx:924-925` + `hooks/useAgentSession.ts:170-173` | `streamState.streamingMessage` 与 `messages` **两个来源**；流式那条**不进** `messages` 数组，单独渲染 | "事实"与"增量"分开存 | 它把流式消息只渲染在末尾（我们允许历史上多条并存，改用"种子"方案） |

**结论（条文）**：正文直读 props；只有"服务端没下发、需另外取"的部分进 state；判定顺序是
**有没有正文 → 取失败 → 定位不到 → 正在取**。规范见 `specs/code/frontend/code.md` 2.35 / 2.36。
**复核触发**：换渲染框架（React → 其他）、或引入"服务端流式快照"机制（那时"事实"与"增量"可能合成一条来源）。

### 组件契约与主题架构（2026-11-14 补，Task 0015 · 阶段 0 核对 + S1–S5 实证）

| 场景 / 需求 | 参考（项目 + 位置 + 版本） | 为什么这样设计 | 好处 | 适用条件与代价 | Life OS 当前情况 | 当前倾向 |
|---|---|---|---|---|---|---|
| **组件契约怎么定（props / 状态 / 变体）** | **Astryx**（A 级，`~/Code/reference` 无此仓，用 `npx @astryxdesign/cli component <name>` 读包内文档；v0.7.15，2026-11-13）：`ChatToolCallItem` 纯显示数据、`status` 默认 `complete`；`Selector` 受控/非受控双态；`Dialog` 用 `Header/Body/Footer` 槽位而非 30 个 props；**Cal.com**（A 级，浅克隆 2026-11-13，`packages/ui/components/<name>/` 一组件一目录）；**Twenty**（A 级，`packages/twenty-ui/src/{primitives,components}` 分层） | Astryx 八年内部实践（13,000+ 应用）：组件是"窄契约 + 明确状态归属 + token 变体 + 组合插槽"，人的预测成本最低（"学会几个就能猜其他"） | 新人/AI 照约定就能拼页面，不用读实现；换底层库时迁移面被契约束住 | 代价：定契约要花时间；过窄的契约会逼出"一个用途一个组件"的爆炸 | 我们 primitive 17 个、业务形态 ~20，契约参差（`Row` 好、部分页面自绘） | **采用三问（规范 2.16）**：窄契约 / 状态归属 / token 变体；**高仿但只仿用到的**（不引 Astryx 组件与 StyleX 链）。**复核触发**：新增 primitive 或外部库大版本变更时重评 |
| **图标怎么管** | **Twenty**（A 级，`packages/twenty-ui/src/icon/`）：`TwentyIconDictionary.ts` 是 code source of truth、`icon-dictionary.md` 由 `generateTwentyIconDictionaryMarkdown.ts` **自动生成**、清单里有**三类选择规则**（产品概念 / 动作 / 状态图标不混用）、**明令禁止** `import from "@tabler/icons-react"`（与我们同源，都用 tabler）；**Cal.com**（A 级，`packages/ui/components/icon/Icon.tsx`：SVG sprite + `icon-names` 类型） | 图标散装直引 = 换图标集要改全站每一处（我们把 70 处 `<button>` 收成 25 处是同一类问题的另一面） | 换图标集只改一处映射；语义名有类型约束，写错编译期就红；清单可给人和 AI 共读 | 代价：多一层间接（`AppIcon name="x"`），IDE 跳转到具体图标组件多一步 | 41 个语义名 + 3 个图标集（tabler/lucide/phosphor），页面零直引（`pnpm lint:icons` 门禁） | **采用 Twenty 的字典纪律**：typed manifest + 自动生成清单 + 禁直引条令；**不采用** Cal 的 sprite（多维护一套资产）。**复核触发**：新增图标集时 |
| **主题是什么（数据形态）** | **Astryx**（A 级，`packages/themes/README.md`：「A theme is a CSS custom property override layer」；`packages/themes/matcha/palette.config.json`：`recipe: astryx-oklch-v1` + `vibrancy` + `modeStrategy` + 21 档 `stops` + 色族 `seed`/`anchors`，JSON → 编译出 `theme.css`）；**VSCode**（A 级，本机 `/Applications/Visual Studio Code.app/.../theme-defaults/themes/2026-dark.json`：290 个 `colors` 域 + 53 组 `tokenColors`，`dark_plus.json` 用 `include` 链）；**Obsidian/Minimal**（A 级，`kepano/obsidian-minimal@master` `theme.css` 8751 行 / 1620 变量：官方标准变量 + 作者用 `--base-h/s/l` 三元组生成） | 主题 = **数据**不是代码：作者填一份数据，运行时把变量写到 `:root`；这样主题能被导入/导出/生成，也能被 AI 写 | 用户/社区/AI 都能造主题；我们不用为每个主题改代码 | 代价：要维护一份**契约 + 校验器**（否则坏主题静默破相）；外部主题只表达它有的部分（实测 VSCode 只覆盖我们 59 个契约变量的 37%） | 主题包 JSON（`ThemePack`：meta + modes + seedThemeState + fonts + icons）；VSCode/Obsidian 转译器；**派生层补缺**（86–100% 覆盖）；校验器（对比度分级 + 深浅方向 + 契约外拦截） | **采用 Astryx 的数据形态 + VSCode/Obsidian 的转译源**：包 = 数据、引擎 = 生成器、派生层 = 缺省补齐、校验器 = 门禁。**不采用** Obsidian 的"纯 CSS 覆盖"（无类型、深色质量没法保证，C215 的教训）。**复核触发**：新增外部主题源或契约变量变化时 |
| **设置页如何让用户"看见"主题** | **Astryx**（A 级）：`theme-showcase` 模板 + 每个组件带 showcase（`astryx template --list` 781 项里每个主题都有展示页）；**VSCode**（C 级观察）：主题选择器是下拉预览而非并排卡片 | "选主题即所见"是主题化的验收标准——藏在开发页里等于没有可视化验证；并排 13 张卡片会挤（我们实测：字放不下） | 用户选之前就知道效果；我们能一眼看出"某个 primitive 没吃 token" | 代价：预览区本身要保持"活组件"（截图会失真），维护成本 = 一份 portfolio | 设置页有 13 类 primitive 的活组件预览 + Popover 式主题选择器（不并排挤） | **采用 showcase 思路 + 下拉选择器**（用户 2026-11-13 拍板"大大方方展示在设置里"）。**复核触发**：新增 primitive 时补进预览 |

### 会话内消息导航（竖条 / minimap）（2026-11-19 补，Task 0020 · 逐文件对照）

需求：长会话里在对话区左缘看到一条刻度竖条，悬停出预览、点击跳到那条消息。用户 2026-11-04 的交互原型已被认可
（`agents/coder/projects/workspace/tasks/0008-…/tools/nav-demo/`，形态常量来自那里），本任务只做**实现级对标**。

| 场景 | 参照点（具体文件/机制） | 借什么 | 不借什么 |
|---|---|---|---|
| **会话内的消息导航条** | **pi-web**（A 级，`upstream/main f130910`，2026-11-04）`components/ChatMinimap.tsx`：① 一个**轮=一个节点**、定距排布（`layoutNodes()`：`gap = min(MAX_NODE_GAP=50, naturalGap)`，装不下就压间距、`fillsHeight` 标记）；② 节点是 8×8 圆角方块（`borderRadius: 2`），当前节点 `scale(1.25)` + `border 1.5px rgba(128,128,128,0.95)` + `boxShadow: 0 0 0 2px var(--bg-panel)`；③ 命中判定 `hitRadius = max(10, gap/2)`（`:517`）——**间距小于 20px 时命中区半径不外扩**，避免相邻两条互相抢；④ 滚动 → 焦点线 `scrollTop + clientHeight * 0.3`（`:296`）反查最近的节点；⑤ 跳转锁定 `NAVIGATION_ACTIVE_LOCK_MS = 1600`（`:34`），平滑滚动期间不让中线重选；⑥ 量测节流 150ms（`:329`）；⑦ 预览面板 `position:absolute; right:100%`、宽 320、`box-shadow: -10px 0 26px`，**内部列表整段可滚**（不是单条卡片）；⑧ 左侧轨道宽 `MINIMAP_WIDTH = 36`、上下留白 `MINIMAP_PADDING = 12`、底部另留锁按钮位 36+12。**DSH**（`deepseek-ai/deepseek-harness@8bd07339`）`packages/client/ui-chat/src/client/chat/TurnNavigator.tsx`：右侧、定距 10px、每轮一条、宽度用 `scaleX` 分级。**ZCode**（`zai-org/ZCode@a9fe401`）`packages/ui/src/v4/ConversationTurnNavigator.tsx`：左边缘、定距 10px、山峰放大 `scaleX 2.6/1.7/1.25/1`。**PostHog**（40k★，`products/desktop/.../MessageMinimap.tsx`）：按字数变宽（34%–100%）、只列用户消息、超 12 条改滑动窗口（**本仓未克隆，未核源码，只作背景**） | ① **滚动反查算法**（`scrollTop + 0.3*clientHeight` 取最近）——纯函数、可穷举；② **跳转后 1600ms 高亮锁定**：平滑滚动途中中线会扫过中间节点，不锁则高亮连环跳；③ **量测节流 150ms**；④ **命中半径随间距收缩**（`max(10, gap/2)`），否则密集时相邻节点互相抢点击；⑤ **装不下就压间距**而不是继续渲染（我们的窗口模式是同一条思路的更强形式）；⑥ **卡片贴轨道右侧、垂直夹进视口**；⑦ 轨道窄（36px）——说明"导航条不该占正文宽度"。**我们实测改进**：焦点线取 **0.5** 而不是 0.3，因为我们的跳转落点是 `scrollIntoView({block:"center"})`（用户裁决"滚到视口中央"）——**焦点线必须与落点同值**，否则"点这条、亮上一条"（本项目实测到）。 | ① **一轮一个节点**：用户 2026-11-19 明确"一轮=2、长度有定义、点问跳问点答跳答"，与三家参考都不同（这是自定部分）；② **定距**（我们按内容量变长）；③ **整段可滚的预览面板**（我们是一条卡片 + 100 字预览：卡片的用途是"定位"，不是"阅读"，全列表可滚会盖住正文）；④ **8×8 方块节点**（我们用 3→8px 的竖线，更接近音频波形的密度感，且 72px 横宽命中区比 36px 更好指）；⑤ 它的锁按钮（我们不做——锁定状态是新的持久化项，没有用户需求）；⑥ 它的 heading 大纲导航（超出本需求） |

**复核触发**：① 用户反馈"点不准"或"刻度太密"→ 重评 `RAIL_MIN_PITCH` 与命中半径；② 单会话刻度常态 > 500 → 重评窗口策略（是否需要二级概览）；③ pi-web 上游若把 minimap 改成"按内容量变长" → 重新对照一次形态。

| **会话内导航条的滑块（thumb）与拖动**（2026-11-19 补，用户："这跟滚动条其实很类似"） | **VSCode**（A 级，`microsoft/vscode@main`，2026-11-19 取源码）：① 滚动条的标准实现 `src/vs/base/browser/ui/scrollbar/scrollbarState.ts:126-156`：`computedSliderSize = round(max(MINIMUM_SLIDER_SIZE=20, floor(visibleSize * representableSize / scrollSize)))`、`computedSliderRatio = (representableSize - sliderSize) / (scrollSize - visibleSize)`、`computedSliderPosition = scrollPosition × ratio`；拖动 `:234-241` `getDesiredScrollPositionFromDelta(delta) = (sliderPosition + delta) / ratio`；点击 `:199-210` `getDesiredScrollPositionFromOffset(offset) = (offset - arrowSize - sliderSize/2) / ratio`（**让点击处落在视口中心**）；② minimap 的滑块 `src/vs/editor/browser/viewParts/minimap/minimap.ts:386-392` 同一套公式（`sliderHeight = viewportHeight²/logicalScrollHeight`、`sliderTop = scrollTop × ratio`），拖动 `:254` 是它的逆运算，拖动绑在 **slider 元素**上（`:1459-1484`）**没有位移阈值**；`:45` `POINTER_DRAG_RESET_DISTANCE = 140`（指针横向跑远才重置） | ① **位置与拖动必须互为逆运算**：`pos = scrollTop × ratio` 与 `scroll = (pos + delta) / ratio`。这是"拖那个块它跟手"的**充分条件**；② **`sliderSize` 按比例算**（`visibleSize × track / scrollSize`）而**不是实测条数** —— 实测值会抖，ratio 随之每帧变，两者就不互逆；③ **20px 最小滑块**（"so that it can still be clickable"）；④ **拖动绑在滑块上、无阈值**：按在滑块上就是拖，按在别处才是点击 —— 消除"想拖但没动够 → 误判成点击 → 跳走"；⑤ 拖动用按下时的布局快照（ratio 冻结） | ① 我们的刻度列画**整个会话**（560 条 × 12px），而正文 `scrollHeight` 只含**已下载段**（≈90 条刻度）—— 两者不是同一段内容，`track` 与 `scrollSize` 不同源。所以我们先把已下载段折算成滑块坐标系（`segmentTop = loadedFrom × rowHeight`、`segmentHeight = (total - loadedFrom) × rowHeight`），再套同一公式；② 不做箭头按钮与翻页语义（我们没有箭头）；③ 不做 `POINTER_DRAG_RESET_DISTANCE`（我们没有横向跑远的场景）；④ 点击仍是"跳到那条消息"（minimap 语义）而不是"让点击处居中"（滚动条语义）—— 因为我们的每一行是**一条消息**，不是一段比例 |

**复核触发**：① 用户报告"滑块跟手仍不准" → 检查 `track` 与 `scrollHeight` 是否又不同源；② 会话常态 > 5000 条刻度 → 重评 `MINIMUM_SLIDER_SIZE`（VSCode 20px 是针对滚动条宽度的，我们的行高 12px）；③ VSCode 若改 `scrollbarState.ts` 的公式 → 重核。

## B 后端架构（事件 / 数据 / 机制）

### 远程访问（2026-10-21 补）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| 公网访问本机服务（不开入站端口） | 我们的 Chat `pi-011` 任务：`~/.chat/long-agents/pi-agent/projects/chat/tasks/pi-011-remote-access-foundation/`（`02-design.md` §2/§6、`04-execution-log.md` 18:17、`05-access-runbook.md` §4/§6）；Cloudflare 官方 Tunnel + Access（self-hosted app + One-time PIN） | 出站隧道（cloudflared 主动连 CF 边缘，无公网 IP/DDNS/路由器改动）；一条隧道多 ingress；LaunchAgent/systemd 常驻；Access 在边缘做身份门；`502 = 隧道通、源端未起` 的判读 | 不借 Chat 的无登录公网入口（Life OS 有 bash/文件工具）；不借入站端口/路由器放行；不复用 Chat 的隧道与配置（独立生命周期） |

### 访客访问（2026-12-08 补，场景一调研）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| 访客通过邀请链接使用 Agent | **dify @ 9949cc6c** `openspec/specs/webapp-auth-and-passport/spec.md`（site access code/轮换/access modes/passport）、`api/services/webapp_auth_service.py`；**chatwoot @ 2a1dd48** `app/models/contact.rb:13-20,51-52`、`app/models/conversation.rb:112-116`；**Rocket.Chat @ 034260e** `packages/core-typings/src/IInvite.ts:3-12`、`packages/authorization/src/Authorization.ts:40-56`；**open-webui @ c38885a** `backend/open_webui/models/users.py:140-147`、`backend/open_webui/models/groups.py:36-77`；**lobe-chat @ 867a15a** `src/features/Portal/components/PortalMoreMenu/shareUrl.ts:1-25` | 邀请码=可轮换 access code + 有效期/次数；访客=end user/contact（用户名/邮箱）；会话归属每条 API 检查；主人按用户→日期看会话；guest 角色只读白名单；用户状态 pending/active/disabled；组权限留可见性 | 不借 Dify 的 passport/PKCE/账户迁移与 workspace RBAC；不借 Chatwoot 多渠道/坐席；不借 Rocket.Chat 频道/IM；不借 Open WebUI 多模型；分享/可见性后置 |

### 多 Agent 交互（2026-10-27 补，Task 0013 调研）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| 父子委派（subagent） | **Pi 官方示例** `pi/packages/coding-agent/examples/extensions/subagent/index.ts`（spawn 独立 `pi` 进程、隔离上下文、single/parallel/chain、8 任务/4 并发）；**pi-subagents 0.78.0**（进程内子会话、后台、workflows、missions/schedules、intercom、外部 CLI 子代理）；**Claude Code** Subagents（<https://code.claude.com/docs/en/agents>）；**Codex** Subagents（并发默认 6） | 「子上下文隔离 + 只回摘要」这个契约；两种实现路线（独立进程 vs 进程内子会话）都保留；本地上限与并发上限要显式配置 | 不把 subagent 当"并行干活的万能方案"；不为 subagent 造"互相发消息"（那会变成团队场景） |
| 多 Agent 团队（lead + 共享任务列表 + 互发消息） | **Claude Code** Agent teams（实验特性、默认关闭、不做 worktree 隔离 → 要求分区文件）；**LobeHub** Agent Team（内置 host + 成员私信） | "共享任务列表 + 点对点消息 + lead 复核"三件；按文件分区避免冲突 | 不先做房间 UI；不在实验特性上做产品承诺 |
| 群聊 / 房间 | **Open WebUI** Channels（人与**多个模型**同一持久时间线、成员制、`write_access`）；**AutoGen** GroupChat / SelectorGroupChat（共享线程、轮流发言、模型选下一个发言者） | 房间的必备定义：成员、发言权、共享游标、轮次上限、终止条件、失败隔离 | **不借房间数据模型**：我们是单人个人系统，没有"多人同场"场景；规范 §5 的"没有定义不实现"继续有效 |
| 会话分叉（fork / clone / tree） | **Pi** `session-manager.ts:1529 getTree()`、`:1632 createBranchedSession()`、`:1815 forkFrom()`；**Claude Code** forked subagent（`/subtask` 继承完整上下文）vs `/fork`（复制会话到后台） | 谱系要能展示父会话与分支；"继承上下文的子任务"与"复制会话"是两个动作 | 不把 fork 当"自动并行"；不默认合并所有分支 |
| 长时间运行（durability） | **Temporal**（崩溃后重建状态继续，工作流可跑数年；含 OpenAI Agents SDK 集成）；**LangGraph** checkpointer（每 super-step 快照、可恢复、可 time travel）；**Cursor Cloud Agents**（隔离 VM 长跑、完成自动开 PR）；**Claude Code Projects**（云端长跑，按项目分线程）；**Pi** `packages/durable`（实验）+ **pi-subagents** background runs / missions | 用"持久状态 + 恢复点"表达长跑，而不是"进程别退出"；失败要能从检查点续；长跑必须有可见状态（运行事实/收据） | 不自建 durable 引擎；不把"后台跑"当成"长跑"（后者要跨崩溃） |
| 定时触发（trigger） | **pi-subagents schedules**（`.pi/subagents/schedules/`、`at/every/day/week` + IANA 时区、`catchUp latest\|none`、`overlap` 固定 `skip`、`quiet`、history；会话存活时进程内 `arm/fire`，不在时 `schedule.run-due` 由外部 launcher 调）；**Claude Code scheduled tasks**（云端按计划/API/GitHub 事件；本地 `/loop`+cron 仅 app 打开且机器醒着）；Temporal cron；launchd / systemd timer / GitHub Actions schedule | "durable 记录 + 可拉取的到期任务"表达调度；错过补偿、不重入、时区、历史四件必须齐全；触发方单独决定（常驻循环 vs 系统 cron/launchd） | 不写自己的调度器；不把定时与长跑混为一件事 |
| 跨会话 / 跨厂商消息（A2A） | **A2A 1.0.0**（<https://a2a-protocol.org/latest/specification/>）：`Task / Message / AgentCard / Part / Artifact`，操作 Send/Get/List/Cancel + Get Agent Card，绑定 JSON-RPC/gRPC/REST；**Claude Code** cross-session messaging（列/发消息到本机、另一台机、云端会话） | 会话寻址 + 任务式交互（Task 生命周期：提交/查询/取消）；"agent card 描述能力" | 单机个人系统**不实现** A2A 协议；不引入跨组织鉴权 |
| Agent 作为工具（MCP） | **Pi** `packages/mcp` + `registerMcpServer`，配置 `agentDir/mcp.json` 与项目 `.pi/mcp.json`；**Claude Code**「另一个工具就以 MCP server 暴露」 | 外部能力（含外部 Agent）统一走 MCP；白名单不拦 MCP 工具（Pi 现状） | 不自建 web 搜索/抓取工具去重造 MCP 已有能力 |
| **异构 agent CLI 的统一编排 + 每工作区隔离（2026-12-10 补）** | **orca @ 31cfcb6**：`README.md:30-232`（Features：Orca Bots 从 Slack/Linear/GitHub 派活并回 PR；Chat or Terminal 同一会话两视图可互切；Orchestrate Agents 一个 coordinator 带多个 worker 并行；Run Anywhere 本地/远程机器；Mobile App；Parallel Worktrees）；`AGENTS.md:40-46`（First Class Citizens 四条：跳平台、远端 host、移动端、**folder workspace —— “Don't assume every workspace is a git worktree”**）；`src/main/agent-launch/startup-agent-worktree-create.ts:1-49`（启动期建 worktree 走共享 executor，保留 terminal 启动与 prompt 投递）；`src/main/agent-launch/agent-launch-mode.ts`（按模式决定开在哪：新建 workspace / 当前 workspace / legacy host）；`src/main/bots/bot-access-host.ts`（bot 的访问请求主机） | 借：① **一个 workspace = 一个隔离工作区**，但**不假设它一定是 git worktree**（folder workspace 也要能跑）；② 启动 agent 时**先建好工作区再投递 prompt**，且投递与启动是同一个可复用执行器（与我们的“先建 Task 再派活”同一形状）；③ “需要人”是一个**排队的状态**（needs-you），不是消息洪泛；④ 同一会话在 Chat UI 与裸 CLI 之间切换不丢上下文 | 不借：按厂商分目录的 adapter 规模（`src/main/` 下 `claude/ codex/ amp/ auggie/ cline/ …` 每家一套，我们只接 Pi 一套运行时）；Slack/Linear/GitHub 的 bots 入口与 OAuth/账号切换；Electron 插件体系（`docs/reference/plugin-*.md` 十篇）——那是它的生态，不是我们的机制；`Split Anything` 多面板布局只在需要时单独评估。**核实到哪**：读了 `README.md` Features 段、`AGENTS.md` 头 50 行、`src/main` 目录清单与两个文件头注，**未逐行读实现** |

> 一句话判据（Task 0013 §7）：先答五问——谁协调 / worker 要不要互相通信 / 上下文隔离还是继承 / 一次性还是持久 / 是否改同一批文件。| 移动端 IM 导航（Agent=同事） | **Zulip** `web/src/overlays.ts`/`overlay_util.ts`（单层 overlay+滚动锁，commit 3e9bc1e，2026-10-27 本机检出）；**飞书/Telegram/钉钉** 列表→对话→详情三点定位与返回栈（C 级观察） | 手机四屏=消息流(同事行)/聊天(根级、默认上次会话)/同事详情(切对话·切项目·话题选择)/项目 Tab(工作台)；系统返回=退一层、单层 overlay 语义；URL `?agent&project&session` 承担 deep-link | **不借**三家开源的视觉与任何前端样式；不借 Zulip 的多栏窄屏切换表单 |
| 未读与"在忙"模型 | **Zulip** `web/src/unread.ts`（stream:topic 二级键，mention 独立 Set）；**Rocket.Chat** `client/sidebar/RoomList/MoreUnreadsBubble.tsx`（>50 未读折叠为一条气泡，commit 034260f）；**Mattermost** `channels/src/components/sidebar/sidebar_category/`（分类聚合） | 未读语义=kiss 既有 status-map 纯函数（会话计/项目聚合/Agent 待看），只随 IM 界面换呈现位置（同事行/项目卡/详情对话行）；一行内未看较多时用折叠气泡不逐行标数；"正在生成…"复用 IM typing 的呈现位（头像绿点+行内动画） | **不做已读回执**（三家开源均无此语义）；不借 Zulip 的 mute/pointer（P1 评估后再议） |
| 项目空间与任务卡 | **飞书** 群空间/任务卡/工作台（C 级观察，乌OS 无群聊直聊实体）；任务 0003 `02-design.md` 全映射；开源 IM 均无"群=项目"（结构上无参考，借飞书形态） | 项目详情页=进行中任务卡（名称+类型徽标+负责同事+进度）+近期对话+参与同事+空态引导；任务条在聊天 header 常显；新建项目后落详情页带两步引导 | 不学开源 IM 的项目概念（无强概念可借）；不造"项目群聊天"假实体（Session∈Agent×Project 数据模型不变） |
| **项目概览卡（会话列分组头 → 项目信息，2026-11-13 · Task 0010）** | **gitea @ `8848843`** 仓库首页 About 卡（`templates/repo/home_sidebar_top.tmpl:15-35` 身份区、`home_sidebar_bottom.tmpl:12-27` 统计区，Releases label 即链接）；**Plane @ `9cefae8`** 侧栏项目行 hover 动作、行内不放统计（`projects-list-item.tsx:373-380`）；**lobe-chat @ `867a15a`** 分组头两段式 + hover 恒占槽（`GroupItem.tsx:434-440`/`CollapsedIndicators.tsx:48-72`） | 分组头右侧 = 计数 · ⓘ（常显）· ＋新建，右锚定成列；状态徽标挂项目名旁；概览卡 = detail-card 模式（身份/统计/次级动作三区，移除 ghost-danger 弱化分级）；概览卡 = 身份区（路径可复制）→ 统计区（任务/进行中/知识库/案例/工具/规范）→ 动作区（移除项目，confirm）；对话数用行同一份数据（不重取）；数据接口 `overview`（事实见 `knowledge/architecture/agent.md` §3） | **不借** gitea 的 topics 编辑/语言统计条、Plane 的封面图/成员权限体系（无对应实体）；行内不加第三个图标（拥挤），入口用计数本身（gitea label-即-链接同构） |
| **shadcn/ui Sidebar**（审美基线；`https://ui.shadcn.com/r/styles/new-york-v4/sidebar.json` 取到源码，2026-10-31） | **一级/二级导航（层次面板）的观感基线**：分组怎么表达、状态怎么给、密度怎么分级 | 导航自有 token 家族（`--sidebar-background/foreground/accent/border/ring`，light 值见 §5.4.2 对照）；分组标签 `h-8 text-xs font-medium text-sidebar-foreground/70`（`:408`，alpha 前景，**静息无 ring**）；行 `rounded-md p-2 gap-2` + `shadow-[0_0_0_1px var(--sidebar-border)]` → **hover 只换描边色**（`:483`）；子列表 `mx-3.5 border-l border-sidebar-border px-2.5 py-0.5` + `translate-x-px`/子项 `-translate-x-px`（`:646/:689`，1px 光学补偿）；密度分级 h-8 / p-2 / h-7 | 无（组件库） | 读源码取"角色层 token + 状态词汇 + 密度分级"，落到我们的 `--color-nav-*` 与 `Row/GroupHeader` primitive | 它的 React/Radix 组件结构与 Tailwind 类名；不复制其皮肤值 |
| **Radix Themes**（审美基线；`@radix-ui/themes@3.3.0` 已取到发布包） | 颜色阶与 alpha 机制的"权威做法" | 12 步中性（`gray-1..12` + `gray-a1..a12`）+ 9 步主色（`indigo-1..9`）+ 语义层（`--color-panel-solid/translucent`、`--color-surface: rgba(255,255,255,.85)`）；组件里悬停用 `--gray-a3`（57 处）、卡片描边 `--gray-a3/a6`（`components.css:1932-1967`） | 无 | 借"阶 + 角色层 + alpha"机制，替掉我们手挑的 4 个中性 hex | 它的整体观感（中性克制，不是我们的 IM 气质）；不引入它的组件实现 |
| **LobeChat `@lobehub/ui@6.10.2`**（审美基线，IM 气质） | 对话类产品的观感 + 主题派生 | 用 `chroma-js` 从品牌色推导整套色；含 `Tree`/`ChatHeader` 等 IM 组件 | 无 | "主题模式"的实现路数：一套 token，多套色阶 | 它的业务组件与图标集 |

#### 0.1 参考分两栏（2026-10-31 用户裁决，案例 C155；2026-11-06 修订名单）

**"参考某个项目"必须先说明借哪一栏。** 两栏不能混：混了就会把丑产品的装饰件抄进来（已发生：P-02 照抄 Zulip 括线）。

| 栏 | 允许借 | 本项目名单 |
|---|---|---|
| **机制参考**（只借机制/算法/结构，**不看界面**） | 缩进 = disclosure 列宽、描边用 alpha、弱填充 + 描边做状态、折叠状态存数组、深色用公式派生 | **Zulip** @`3e9bc1e`（**只看代码/文档，不看 UI**）、**Mattermost** @`8b2fb370`、**Rocket.Chat** @`034260e` |
| **审美基线**（必须好看且可核） | 表面分层、中性色相与阶、状态词汇、密度分级、光学补偿、主题派生 | **LobeHub 产品界面**（A 级，读源码，见下方 §0.2）、**shadcn/ui Sidebar**、**Radix Themes**、**Discourse**（C 级，见 §0.2） |

**硬约束（2026-11-06 用户裁决）**：

- **禁止** Zulip 的**界面**作为任何观感依据（用户："它的 UI 就很丑"）。它的代码与文档仍可作机制参考，但**不得抄它的视觉**；
  已经照抄的观感件按此作废（D10 括线，Task 0006）。
- 名单外的产品不得作为观感依据；新增参考必须先补 §0.2 的行（项目 + commit + 日期 + 借什么/不借什么）再落码。

#### 0.2 审美基线名单（2026-11-06 用户裁决）

| 参考 | 级别 | 本机位置 / 版本 | 能借什么（观感） | 不借 |
|---|---|---|---|---|
| **LobeHub 产品界面** | **A**（读源码） | `Task 0006/evidence/lobehub` @ `39c18141`（`canary`，2026-11-07 检出）；产品 `https://github.com/lobehub/lobehub` | 导航层三档底色（`colorBgLayout` / `LIST_COLUMN_BACKGROUND` / `colorBgContainer`）、选中的**重量级**（filled .06 强于 hover .03）、一条 1px 列边、`NavItem` 的行结构与缩进对齐、`DraggablePanel` 的宽度处理 | 它的业务组件、图标集、品牌色、Next/StyleX 技术栈 |
| **shadcn/ui Sidebar** | A（取到 registry 源码） | `https://ui.shadcn.com/r/styles/new-york-v4/sidebar.json` @2026-10-31 | 角色层 token 家族（`--sidebar-*` 六项）、状态词汇、密度分级（h-8 / p-2 / h-7） | React/Radix 组件结构、Tailwind 类名、皮肤值 |
| **Radix Themes** | A（发布包） | `@radix-ui/themes@3.3.0` | 12 步中性阶 + alpha 机制、`--color-surface` 语义 | 整体观感、组件实现 |
| **Discourse** | **C**（只看产品/文档，不读前端源码） | `https://github.com/discourse/discourse`（Rails + Ember，前端技术栈与 React 差异大，不 clone） | 产品决策与结构：分组/未读/长列表/侧栏组织 | 它的界面前端实现与视觉皮肤 |

取不到源码的（Linear/Arc/Notion/Vercel Geist）**只能当 C 级气质参考**：存图、比气质，不写条文、不当基线。

### 常驻事件通道传输（2026-11-18 补，Task 0028 · 七家源码 + 同源实测）

| 场景 / 需求 | 参考（项目 + 位置 + 版本） | 为什么这样设计 | 好处 | 适用条件与代价 | Life OS 当前情况 | 当前倾向 |
|---|---|---|---|---|---|---|
| **全局事件通道用什么传输**（用户报告：开几个标签后切会话永久骨架） | **gitea** `8848843` `routers/web/websocket/websocket.go`（:14-22 ping/pingTimeout/writeTimeout、:32-38 纯 GET → 426、:71-88 先订阅再快照并补 backlog、3000 关闭码表示"别重连"）；**mattermost** `8b2fb370` `webapp/platform/client/src/websocket.ts`（:27-35 起手 3s / 上限 300s / jitter 2s、:246-258 失败 n² 放大、:300-335 ping 无 pong 自建 close 立刻重连）；**open-webui** `c38885a1a`（socket.io）；**Rocket.Chat** `034260e`（DDP over WS）；**opencode** `6a89e9f287`（可中断 SSE + `navigator.locks`，但其事件流不是每标签常驻）；**lobe-chat** `867a15a`（fetchEventSource，带 abort）；**pi-web** `f3a5c91`（无全局事件流，走轮询/单进程 RPC） | 浏览器对同 origin 的 HTTP/1.1 只有 **6** 条连接；常驻通道是每标签一条 → SSE 会把这些额度吃光，整页（含静态资源与切会话请求）排队。WS 不计入该额度，且天然双向、有心跳语义 | 多标签不再互相拖死；断线检测与过载语义可以只用应用层帧表达（不必依赖注释帧）；服务端一套 bounded-sink 两种传输共用 | 代价：需要自己处理 upgrade（`serve()` 不暴露钩子 → `createAdaptorServer`）、vite 代理必须 `ws: true`、SSE 兼容路径要单独留；不能靠 EventSource 的自动重连，得自己写退避 | 旧实现：每标签一条永生 SSE（`App.tsx` 唯一一处 `new EventSource`），实测 `6 标签 × 1 SSE → 六个标签 fetch 全部 4001–4004ms 超时`；`6 标签 × 1 WS → 全部 1–6ms`，8 条 WS 不影响 fetch，Chromium 同 host WS 上限约 194 条 | **采用 WebSocket + 显式 SSE 兼容路径**：帧信封 `{t,seq,d}`（保住 `seq` 基线纪律）、具名心跳 `ping`、过载 1013、纯 GET 426。**不借**：socket.io 协议（我们不引协议层）、DDP（Rocket.Chat 的 RPC 语义用不上）、SharedWorker 单连接（gitea 有先例但当前 UN 需求未到，登记 todo 备选）。**复核触发**：单机标签数常态 > 20，或需要"一条连接服务多标签"的省电场景 → 重评 SharedWorker |
| **读请求没有闸会怎样**（用户报告：卡住时页面没有任何提示） | **pi-web** `f3a5c91` `app/api/models-config/catalog/route.ts:13`（`FETCH_TIMEOUT_MS = 15_000`，但只给**服务端出站**请求）；**open-webui** `c38885a1a`（零散 `AbortSignal.timeout`，无统一出口）；**plane** `9cefae8`（stale chunk 自愈：reload-once + 30s 防循环） | 没有闸的读请求只有"成功"与"永远等待"两种结局，后者在用户眼里等于坏掉且无任何线索 | 失败变成可读的一句话 + 一个重试动作；日志里留下"哪个请求、什么种类、多少毫秒" | 代价：超时值必须由真实分布定（本项目 p99=206ms → 取 15s ≈ 70×），否则会误杀慢而正常的请求 | 实测 127 个真实会话 p50=11ms / p90=53ms / p99=206ms / max=256ms；旧实现全仓 `AbortController` / `AbortSignal.timeout` **0 处**，前端日志全天只有 2 条 `sse-open` | **采用"一个纯函数模块 + 六条读路径共用 + 失败必留痕"**，比两家参考都强一层（它们只有零散/服务端侧超时）。**复核触发**：出现 >1s 的正常读请求（如超大 diff）→ 按类别分档而不是统一放大 |

**复核触发**：默认标签数常态 > 20，或需要省电/省连接 → 重评 SharedWorker 单连接（gitea 先例）；浏览器若普遍支持 HTTP/2 到本服务（当前 h2c 明文被 Chrome 拒绝，实测 `ERR_INVALID_HTTP_RESPONSE`）→ 该结论的前提（HTTP/1.1 6 条上限）消失，需重评。

### 跨实例互联 / 联邦（2026-12-25 补，联邦调研 · clowder-ai @ 50ea591）

| 场景 | 参照点（具体文件/机制） | 借什么 | 不借什么 |
|---|---|---|---|
| **跨实例身份**（两台 Life OS 互认） | **clowder-ai** `50ea591` `internal/relay/crypto.go:138-139`（`KeyIDFromPublicBytes`：`deviceId = sha256(pub65)[:8]` 16 hex，**自证**）；`internal/relay/hub.go:350-395`（WS 挑战-应答注册，验 `KeyID==deviceId` + 签名）；`internal/relay/rooms_http.go:18-20,30-37,70-145`（无状态头签名原文前缀 `clowder-room-v1`、±300s 时钟窗、重放表 10min/8192 条） | 自证公钥身份（无账号、无中心注册；客户端本地验 `KeyID==deviceId`）；挑战-应答注册；无状态签名 HTTP + 时钟窗 + 内存重放表 | 不把 instance 身份当主体身份（主体—资源—判据仍在我们这层） |
| **离线信箱（好友握手包）** | **clowder-ai** `50ea591` `internal/relay/peer_mailbox.go:21-25`（7 天 TTL · 每收件人 64 条 · 64 KiB/包 · 只收 4 类握手 kind · `UNIQUE(from,to,kind)` 互斥抵消） | 只存密文握手包 + TTL/配额；关系数据留在两端本地（`friends.json`），中继只存公钥名册 `peer_directory`（`rooms_store.go:232-237`） | —（他们也没把好友关系放中继） |
| **无主群房间（密文仓）** | **clowder-ai** `50ea591` `internal/relay/rooms_store.go:20-25,185-258`（`rooms/room_members/room_messages/room_files`；50 人 · 2000 条 · 30 天 · 20MiB · 200MiB LRU · 7 天）；ADR 021（无群主；最后一人退群销毁；单人退群**不轮换 key** = 已知缺口） | 滚动窗口 + seq 增量同步；成员鉴权；最后一人销毁 | 不借其 room 语义（那是装密文的仓、不装 Agent）；不借「退群不换钥」的缺口 |
| **WS 盲转（在线 1v1）** | **clowder-ai** `50ea591` `internal/relay/hub.go:503-527`（`peer_send`→`peer_recv`，payload 原样转；离线立刻 `peer_err device_offline`，不排队）；`protocol.go:12-13`（盲转：不看 payload） | 不落盘、不看密文、离线不隐式排队 | —（与我们同取舍） |

**复核触发**：联邦 feature `f-asmsnfgntxpi` 的设计稿引用具体行号前，按 C5 重新核对（90 天）。

## C 测试（参考怎么验证）

**当前为空** —— 这是最大的空白，已登记为后续必做项。

现状（2026-12-02 实测）：`specs/code/testing/testing.md` 共 25 条条文，**0 条**讲「对着参考项目验证」。
在补之前，测试只依本仓规范，不得用「参考项目大概是这么测的」当依据。

## D 文档素材（图文 / 图标 / 字体）

**视觉参考图不在本文件**：19 张图的逐张索引（内容 / 布局 / 风格 / 可借 / 不可借 + 四级读取阶梯）在
仓库 `frontend/resources/AGENTS.md`。**要翻图先读那份，不要直接读图**（全量读 ≈ 33,700 图像 token）。

## E 方法论（怎么组织工作）

**当前为空**。方法论类参考（BMAD-METHOD、danielmiessler-LifeOS、hermes-agent 等）已在 `index.md` 登记，
但尚未形成「我们的哪一步照它的哪一点」的结论行。

## F 元：分级、核实粒度、禁参照、使用规则

### 0. 参考映射（2026-10-24 用户指示：每个参考项目按"前端/后端/方法论"逐项写清；新场景按行补）

| 参考项目 | 用在哪（我们对它"参考什么"） | 前端具体参考 | 后端具体参考 | 方法论（怎么用） | 不借 |
|---|---|---|---|---|---|
| **piweb**（同底座；基线 = `upstream/main e533d9b`，2026-10-20） | 一切会话 UI/协议对照的"镜子"：对照出我们少做了什么、做错了什么（例：unread 集合、"运行中"列表刷新，正是我们三态列表的缺口来源）。**版本纪律（2026-10-25 更正）**：只认上游默认分支最新 commit；本地 `~/Code/pi-web` 当前检出 `codex/later-custom` = `f3a5c91`（2026-08-28，我们自己的 fork，不含 `e533d9b`），其 `runningSessionIds` 写死 `[]`、`chat-workflow-contract` 无 images——那是**我们分支的定制**，不是上游退化。上游 `app/api/sessions/route.ts:45,55` 正常调用 `getRunningRpcSessionIds()`，图片能力完整 | 排队区结构 `components/ChatInput.tsx:1419-1485`（textarea 上方成组排队、横幅同容器）；未读/运行点 `components/SessionSidebar.tsx:303` `RUNNING_SESSIONS_POLL_MS=2500` + `unreadSessionIds`，运行态来自 `lib/rpc-manager.ts:2418` `getRunningRpcSessionIds()`；图片 `lib/image-attachments.ts:1-2`（单条 10 张、单张 10MB）、`components/ChatInput.tsx:427-429`（>1MB 才压、1024px、q0.85） | 单进程 RPC 的"服务端事实即客户端事实"模型（对照我们的"前后端分离 + SSE 可能断流"差异） | 读它的同场景实现并逐文件引用；没有对应实现就自己写，并在下一节"不借"里写清 | 它的 worktree/fork 谱系复杂性；React 全栈假设 |
| **LibreChat**（46.2k★MIT，官方架构文档） | 回合生命周期/steer 的"权威语义"样板 | steer 的可见呈现：steered 消息作为内容块重放为用户消息；composer 的排位与确认状态 | **服务端裁决**：`POST /api/agents/chat/steer` 校验"活 job"（PR #14220/commit 9bb351a）；`on_steer_applied` 确认事件；`steerArmConfirmationTimeoutMs` 防"服务器早就停了" | 先读官方文档 → 出问题再读源码 → 逐条写"借什么/不借什么"；几个参考项目一起"召开三选一讨论"后再落我们的方案 | 它的后端框架（Node+agents.x）、多用户 Job store 跨实例模型 |
| **Open WebUI**（156.5k★，官方 Logging 文档 + 审计 PR#10436） | 日志与排障"可回放"的样板 | 浏览器 console 结构化输出（官方 Logging 文档"两个日志面：浏览器 console + 后端 server 事件"） | 结构化 JSON 日志 + OTel 导出（`utils/telemetry/logs.py`）；审计中间件（结构化请求/载荷 JSON + 级别可配） | 以后端为主、两级统一；用环境变量切级别+聚合（LocLoki/Datadog 思路），本项目映射为 `~/.lifeos/logs/` | PostgreSQL 依赖栈；Python 后端 |
| 结论式出路（来自两次调整 C113/C114） | 参考要**落到端点/事件/UI 位置**，不写"大概像它们那样" | "像 LibreChat 排队话"必须能指着它的 events/字段与 UI 位置说"在哪出现、何时刷新" | "像 LibreChat 服务端判定"必须能指着它的路由与鉴权语义说"在哪校验、遇失败回什么" | 逐项"借什么/不借什么"到**端点/位置**粒度；参考不是风格而是**可检查的对象** | 拿某参考当"整体外观"，未核对差异就照抄数值 |

### 2b. 参考项目的分级与"到底读过没"（2026-11-03 补，Task 0005）

> 起因（用户 2026-11-03）：「参考顶级项目，不是说要一模一样的代码，而是别人的实现是怎么样的，
> 是好还是不好，我们心里有数」。所以除"借什么"之外，必须写清 **定位**（拿来干什么）
> 与 **核实程度**（读过没、读到哪一行）。

#### 分级

| 级 | 定位 | 怎么用 | 本项目成员 |
|---|---|---|---|
| **A** | 同形态全栈 + 质量高 | **读源码**，逐文件逐行对照 | pi-web、DeepSeek Harness、open-design |
| **B** | 前端架构/规模化标杆 | 只借前端组织方式与交互，不参考其后端 | Mattermost、Rocket.Chat |
| **C** | 产品决策与取舍参考 | **只看决策与文档，不看实现** | Zulip（jQuery + Django，实现不可移植） |

#### 核实的粒度（每条都标"读到哪"）

| 参考 | 版本 | 本次核实到 | 结论 |
|---|---|---|---|
| **pi-web** | `upstream/main f130910`（2026-11-04） | `lib/project-groups.ts:41-59`（`getProjectActivity` 逐会话自增）、`components/SessionSidebar.tsx:2009-2035`（零值不渲染 / 运行=转动图标+数字 / 未读=圆点+数字 / `aria-label` 带数量） | **读了源码**；聚合形状与视觉形态都直接借 |
| **Mattermost** | `8b2fb37`（2026-10-27） | `server/public/model/channel_member.go:31-40`（`ChannelUnread` 是服务端模型）、`webapp/.../selectors/entities/channels.ts:386`（前端只做减法） | **读了源码**；印证"未读权威在服务端" |
| **Zulip** | `3e9bc1e`（2026-10-27） | `docs/subsystems/unread_messages.md:3-9`（原文：前端数未读需下载无限消息 → 服务端下发未读事实） | **读了文档**；只借决策不借实现 |
| **Rocket.Chat** | `034260e`（2026-10-27） | `packages/core-typings/src/IRoom.ts:56`（`unread?: number` 房间字段）、`client/components/RoomListItem/RoomListItem.stories.tsx:55-57`（`role=status` + `aria-label="3 unread"`） | **读了源码**；借徽标断言方式 |
| **DeepSeek Harness** | `ac6806c`（2026-08-25） | `apps/web` 下只有 `main.ts` + `tests/`；全仓 grep `unread` 零命中 | **核了但没有参考价值**：它是**单会话** harness，没有会话列表/未读/聚合。**如实记录，不硬凑** |

#### 已移出（不是"暂时不用"，是不达标或不匹配）

| 项目 | 移出理由（事实） |
|---|---|
| **Open WebUI** | Svelte + JS 为主；**全仓 1 个测试文件**（59 行）、后端 0 个 pytest、无 TS 严格模式 → 质量不达标。仅保留一条产品观察（emoji 图标） |
| **vercel/ai-chatbot** | 181 文件 / 5 测试，官方示例非生产 → 只作 composer 版式单点观察 |
| **chatwoot** | Vue + JS 前端、Ruby/Rails 后端，语言与框架差异过大 |
| **livecodes** | 无独立后端，不满足"前后端契约"参考需求 |

#### 聚合层状态标记（2026-11-03 新增场景行）

| 场景 | 参照点 | 借什么 | 不借什么 |
|---|---|---|---|
| **列表聚合层的数量**（项目行/助手行显示"几个在跑、几个待查看、几个失败"） | **pi-web** `lib/project-groups.ts:41-59`：`getProjectActivity()` 返回 `Map<key, {running: number, unread: number}>`，逐会话 `entry.running++` / `entry.unread++`；渲染在 `components/SessionSidebar.tsx:2009-2035`（`running === 0 && unread === 0` → null；运行=旋转 SVG + 数字；未读=6px 圆点 + 数字；`aria-label` 带数量）。**Mattermost** `channel_member.go:31-40` + `channels.ts:386`：未读计数是**服务端模型**，前端只做减法。**Zulip** `unread_messages.md:3-9`：原文说明前端数未读不可行。**Rocket.Chat** `IRoom.unread?: number` + 测试按 `aria-label` 断言 | **数量聚合的形状**（两个 number）；**零值不渲染**；**运行=动+数字**的视觉形态；**未读权威在服务端**这一原则；徽标用 `role=status` + `aria-label` 断言 | **不借** pi-web 的"传两个 Set"入参（我们已有四态 `row-activity.ts`，聚合直接数四态，不必再拆一遍）；**不借**旋转 SVG（我们用 `animate-pulse` 整块呼吸，用户裁决）；**不借** Mattermost 的 Go 实现与 selector 分层（我们规模不需要 reselect 级抽象）。**注意**：三家的聚合层**都没有 failure 维度**（grep `failureCount|errorCount|failedCount` 零命中）→ 我们的"失败数"是**自研**，语义自己定义 |

### 3. 明确不参照

- **Zulip 的界面**（2026-11-06 用户裁决）：它可作为机制/产品决策参考（读代码与文档），但**界面观感一律不参照**。理由见 §0.1。
- **泛泛的"行业惯例"**：不写具体项目与文件的，不作为依据；
- 与本项目形态差异大的系统（K8s/Helm/Terraform 等）：除非某场景真的需要它已成型的小机制，否则不引；
- 第三方 Agent 框架（LangChain 等）：Life OS 的 Agent 运行时是 Pi，**不引第二套**。

### 4. 使用规则

1. 提出新机制/新命名时，先在本文件找到**对应场景行**；找不到就**先补行**（补行要写明"借什么、不借什么"）；
    - **路径与版本一律取自共享索引** `~/.lifeos/projects/workspace/knowledge/reference-projects.md`（名字 + commit + 日期），本文件不写散落的绝对路径与"当前检出"（2026-11-07 起，所有 Agent 共用一份，见 Task 0015 · P4）；
2. 参照点要**可核**：给出文件路径、命令或实机位置，不写"某某框架一般这么做"；
3. 只写“它是怎么做的”不够：必须能回答**为什么这样设计 / 好处 / 适用条件与代价 / 我们的情况 / 倾向**；“借什么/不借什么”是分析后的结论，不是分析本身；
4. **场景行不是永久判决**：倾向绑定当前功能/数据/设备场景；需求或数据变了就重新评估，不采用的原因要连同“复核触发条件”一起记录，拆解可复用；详细分析放任务文档，完成后回填本文件，不另建第三份清单；
5. 与 Pi 冲突时，**以 Pi 的公开接口与文档为准**；要偏离必须在本文件写明理由（并登记为决策）。
