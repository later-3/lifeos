# 会话与过程状态架构

> 角色：架构　类型：设计　状态：实施中（2026-10-22；消息分段已落地）

## 1 现状与差距

### 当前 Life OS

- 前端：消息列表在滚动区；`WorkingRow` 也在滚动区（会随消息滚走）；header meta 只有 `Agent · project · 模型`；没有 token/速度/上下文；
- 后端：`sessionMeta()` 返回 `model/thinkingLevel/running/modelOverridden/activeTaskId`；`stream-events.ts` 映射 message 边界、thinking/text/tool call/result、tool execution start/update/end、retry；
- 数据其实已有：Pi `AssistantMessage.usage`、session entries、`AgentSession.getContextUsage()`；只是没有送到前端。

### 当前代码证据

- `frontend/src/App.tsx:167-170`：`endRef.scrollIntoView({ behavior: "smooth" })`；流式 delta 密集时 smooth 追不上，容易抖/落后；
- `WorkingRow` 渲染在 `<main>` 滚动容器内（`App.tsx:1047`），没有固定状态层；
- `frontend/src/Message.tsx`：用户消息 `bg-ink-900`、助手无背景；思考和工具块都用 `bg-sunken`，工具成功/失败主要靠文字色；没有 `data-message-kind`；
- `src/stream-events.ts` 已映射 `message_start/end`、`tool_execution_start/update/end`；`message_end.usage`、`turn_start/end` 仍不进入 UI 数据流（usage 走会话 meta/文件）。

### Pi Agent TUI 的可复用设计

| Pi TUI | 位置/行为 | 我们怎么借 |
|---|---|---|
| `FooterComponent`（`components/footer.ts`） | 固定底部；`↑in ↓out Rcache Wcache CH% $cost`、上下文 `% / window`、模型/思考级别；每帧重算 | 固定状态条右侧：tokens/context/model |
| `StatusIndicator`（`components/status-indicator.ts`） | 编辑器内/状态容器；spinner + 当前阶段；`RetryStatusIndicator` 逐秒倒计时 | 固定状态条左侧：步骤/子状态/计时 |
| `AssistantMessageComponent` / theme（`theme/dark.json`） | 用户 `userMessageBg`、思考 `thinkingText`、工具 `toolPendingBg`/`toolSuccessBg`/`toolErrorBg`、错误 `error` | 消息类型颜色 tokens：user/thinking/tool/error |
| viewport 组合（`interactive-mode.ts`） | document / pending / status / editor / footer 分层；状态和 footer 不跟消息滚 | 聊天列：scroll / TurnStatusBar / composer 分层 |

**结论**：TUI 已经把数据与位置分开了；我们缺的是 Web 端的状态条 + usage 数据通道，不是重写消息系统。

## 2 设计原则

1. **会话 JSONL 是事实源**；实时状态只是投影，完成后以文件为准重读；
2. **状态条是独立层**，不放进消息滚动区，不随消息数量改变位置；
3. **精确/估算必须标清**：usage 没有就 `—`，速度估算标 `≈`，不造假；
4. **状态条计时器隔离**：不触发消息列表 re-render；
5. 颜色只用 tokens；不新增页面级颜色。

## 3 数据模型

### TurnStatus（前端运行时）

```ts
type TurnStep = 1 | 2 | 3 | 4;   // 发送 / 受理 / 模型处理 / 完成
type TurnSubstate = "connecting" | "waiting" | "thinking" | "tool" | "output" | "retrying";

type TurnStatus = {
  step: TurnStep;
  substate?: TurnSubstate;
  startedAt: number;          // 发送
  firstTokenAt?: number;      // 首个 thinking/text delta
  completedAt?: number;
  retry?: { attempt: number; maxAttempts: number; delayMs: number; startedAt: number };
  liveChars: number;          // 运行中估算用
  usage?: Usage;              // 完成/已有 usage
  context?: ContextUsage;
};
```

### Usage（来自 Pi）

```ts
type Usage = {
  input: number; output: number;
  cacheRead: number; cacheWrite: number;
  cost: number; totalTokens: number;
};
type ContextUsage = { percent: number | null; contextWindow: number };
```

- `AssistantMessage.usage` → 本轮；
- session entries 中 assistant/toolResult/compaction 的 usage 累加 → 会话；
- `AgentSession.getContextUsage()` → `{percent, contextWindow}`；
- 注意：一次 `turn` 可能有多个 assistant message（工具后续写），本轮 usage 要按本轮全部 assistant/toolResult 求和。

## 4 事件与接口

### 现有

- 前端发送 → `POST …/messages` 202；SSE `message_start/message_end`、`thinking/delta/tool_call/tool_start/tool_update/tool_result`、`retrying/retry_end`；`done/error`；
- `GET …/sessions/:id` 返回 `messages` + meta。

### 需要补

1. **`sessionMeta` 扩展**：
   ```ts
   { model, thinkingLevel, running, modelOverridden,
     usage: UsageTotals, context: { percent, window } }
   ```
   从 session entries / `getContextUsage()` 计算；打开/切换会话即有。
2. **`done` 事件带本轮 usage**：
   ```ts
   { type: "done", sessionId, usage?: Usage, context?: ContextUsage, startedAt, completedAt }
   ```
   后端在 `runTurn` 开始记录时间，收尾读取本轮 assistant usage。
3. **可选 `usage` 事件**：如果 provider 在流中给 usage（不保证），映射后前端更新；没有就只在 done 给。
4. **步骤事件不强制新增**：
   - 1/4 前端发送；2/4 收到 202；3/4 受理后 250ms / 首个事件；4/4 done/error；这些前端能推。
   - 若以后要精确“模型请求开始”，再用 Pi `turn_start` 钩子，不影响 m=4。

### 4.1 Pi SDK 事实（已核源码）

Pi SDK 的事件和“能知道什么”决定了状态条能显示什么，不能靠 UI 猜。

| 事件/接口 | 事实 | 用途 | 限制 |
|---|---|---|---|
| `agent_start` / `agent_end` | 一次运行开始/结束 | 4/4 收尾；运行边界 | 不是“任务计划” |
| `turn_start` / `turn_end` | 一次 assistant 响应 + 工具调用/结果为 turn | 3/4 内部计数；工具后续写 | 核心 `AgentEvent.turn_start` 没有 turnIndex（扩展事件才有）；**没有总 turn 数** |
| `message_start/update/end` | assistant 消息流式；`message_update.contentIndex` 是消息内块序号 | thinking/text/tool 块 | 不是全局步骤；usage 在 message 结束时才有 |
| `tool_execution_start/update/end` | 工具真实执行；`end` 有 result/isError/durationMs | 工具 running/done/error | 已映射 start/update/end；running 不再由整轮 busy 推断 |
| `auto_retry_start/end` | attempt/maxAttempts/delayMs/errorMessage | 重试倒计时 | 只覆盖重试，不是任务步骤 |
| `AssistantMessage.usage` | input/output/cacheRead/cacheWrite/cost/totalTokens | 精确 tokens/成本 | **不是逐 token 流式给**；只能在 message_end 后读 |
| `AgentSession.getContextUsage()` | context percent/window | 上下文占比 | 依赖最近 assistant usage；压缩后可能未知 |
| session entries | assistant/toolResult/compaction 的 usage | 会话累计 | 需要后端汇总 |
| `agent_start/end` + frontend 202 | 4 步产品状态机 | 1/4 发送、2/4 202、3/4 运行、4/4 done | m=4 是产品定义，不是 SDK 字段 |

**结论**：

- n/4 的前 1、2、4 由前端/HTTP 定；3 是“模型处理”区间，内部可跨多个 Pi turn；工具/思考/输出是 3 的子状态；
- token 精确值只能在 message_end/turn_end 后拿；运行中速度只能 `≈` 或 TTFT；
- 自动滚动是纯前端行为，和 SDK 无关；SDK 只提供“内容变化”的事件。

## 4.2 流式块顺序：三实现对照（2026-10-22 修正）

用户看到的“上面思考一直转、下面工具在跑、中间又出文本、下面又有工具”，不是单一原因，至少有三层事实要分开：

### 事实 1：一次 turn 有多个 assistant message，contentIndex 会重置

真实会话 JSONL 里，一次工具调用会形成：

```text
assistant message A（thinking + toolCall）→ message_end
toolResult → toolResult
assistant message B（contentIndex 又从 0 开始：thinking/toolCall/text）→ ...
```

`contentIndex` 是**消息内块序号**，不是整轮全局序号。`.lifeos/projects/lifeos/knowledge/architecture/conversation.md` §4.1 已记录这个 Pi SDK 事实。

### 三实现对照

| 维度 | Life OS 当前 | Pi Web | Pi Agent TUI |
|---|---|---|---|
| 消息边界 | `src/stream-events.ts` 映射 `message_start/end`（段键 = assistant timestamp）；`frontend/src/stream-blocks.ts` 用 segments，段内 `contentIndex` 排块，段间按到达顺序 | `lib/streaming-message.ts`：`streamingMessage` 只代表当前 assistant message；`start/snapshot/delta/end` 按消息生命周期更新 `contentIndex` | `interactive-mode.ts`：`message_start` 新建一个 `AssistantMessageComponent`，`message_end` 结束并清 streaming；下一条 assistant message 是新的 component |
| 工具与消息关系 | `tool_call` 进入当前段；`tool_execution_start/update/end` 按 id 原地更新，工具结果不改变消息边界 | `toolCall` 留在当前 message content；`toolResults` 按 toolCallId 配对；工具结果不改变消息边界 | toolCall 创建独立 `ToolExecutionComponent` 追加在 chat；`tool_execution_end` 原地更新，不塞回 assistant 文本 |
| thinking 的 live | 每个 thinking 块带 `live`；`message_end`/`thinking_end` 立即收口，旧段不再转圈 | `ThinkingBlock` 没有 turn-level spinner；只显示 thinking 文本/耗时，`isStreaming` 只用于文本/空块处理 | thinking 作为内容渲染/折叠；没有“每个 thinking 块整轮转圈”的状态 |
| 工具 running | 每个 toolCall 带 `running`；由 `tool_execution_start/update/end` 驱动，`message_end` 不会误导为“未完成” | `ToolCallBlock` 看 result 是否存在；`rawInput` 区分参数流式；phase 由 `tool_execution_*` 单独维护 | `ToolExecutionComponent` 由 `tool_execution_start/end/update` 驱动；结束即更新为完成/错误 |
| 最终输出 | `finalTextOfStream` 取最后一段 text；过程块仍按段顺序可见 | `splitFinalAssistantBlocks` 把最后一段 text/image 作为 answer，之前作为 process；`ProcessDetailsGroup` 可折叠 | 按消息/工具组件顺序渲染；最终 assistant text 自然在最后 |

### 事实 2：流式期那条 assistant 消息**没有 entry id**（2026-11-19 补，源码可核）

`message_start` 事件里的 `message.timestamp` 只是 segment 键，**不是** session entry id。
entry id 由 `SessionManager` 在**落盘那一刻**生成：

- `pi/packages/coding-agent/src/core/session-manager.ts:277-297` `generateId()`；
- 只在 `_appendEntry()`（`:1191-1196`）里被调用；
- 反查也印证这点：`agent-session.ts:1218-1236` 的 `_findPersistedMessageEntryId()` 要遍历
  `sessionManager.getBranch()` 才把消息映射回 entry id。

**推论（直接影响渲染分支）**：流式期那一条消息的 `entryId` **必然不存在**。
所以任何"能不能按需取这段思考的正文"的判断，在流式期都只会得到 `false` ——
**不能据此说"取不回"**，那时正文就在手里（`message_update` 一直在给）。
判据固定为：**先看手里有没有正文，再看能不能取**（`specs/code/frontend/code.md` 2.35）。

### 事实 3：服务端事实与客户端增量是两条来源（2026-11-19 补）

一轮跑到一半时打开/切回/重连会话，会同时存在两份内容：

| 来源 | 内容 | 写入方 |
|---|---|---|
| 服务端事实 | 这一轮**已经生成**的部分（`GET …/sessions/:id`） | `loadMessages` |
| 客户端增量 | **我到达之后**收到的 `message_update` | `applyStreamMessage` |

两者都写进同一个 `messages` 数组时，增量到达会把事实那部分**整体替换**掉
（实测现象："先回复了一些内容，突然一下没了"）。修法二选一，见
`specs/code/frontend/code.md` 2.36：分开存（pi-web 的做法）或把事实当**种子**喂给增量状态机
（本项目 `frontend/src/api/stream-blocks.ts` 的 `seedStreamState()`）。

### 这解释了用户看到的错乱

1. **工具后的下一条 assistant message contentIndex 从 0 开始**，但 Life OS 把 0 当成整轮同一个槽位：
   - 下一条的 thinking/text 会插入/覆盖前面 index 0 的块；
   - 后段 text 可能跑到前面，后段工具/文本顺序被改；
   - 所以“中间出文本、下面又工具”不一定是模型乱，而是前端把不同消息的槽位拼错了。
2. **thinking spinner 是整轮 `busy` 驱动**：任何思考块在整轮结束前都显示“思考中…”，即使它早已结束；用户看到“上面一直转、下面在跑工具”。
3. **工具 running 也靠整轮 `busy`**：没有映射 `tool_execution_start`，只靠结果有没有回来；结果事件丢/晚时，旧工具会一直转。
4. 模型在一条 turn 内**合法地**可以 thinking → text → tool → text；TUI/Pi Web 也接受这种顺序。问题不是“必须只有最后才有 text”，而是“不同消息的块不能被合并，running 必须按当前段/工具，而不是整轮”。

### 应该怎么显示（建议规则）

- **消息边界优先**：每个 `message_start/end` 是一个独立 assistant 段；段内按 `contentIndex` 排序，段间按消息顺序；禁止跨段共用槽位。
- **thinking**：只对**当前正在流的那一段**显示 spinner；旧段显示“思考过程”（可折叠），不在整轮结束前继续转。
- **工具**：由 `tool_execution_start/update/end` 驱动 running/done/error；不要用 turn busy 推断所有工具的运行状态。
- **文本/工具顺序**：保留模型真实顺序；允许中间 text 是 commentary；**最终回答是最后一段 text**。如果需要降低噪音，可像 Pi Web 一样把 process 折叠成一组，但不能改变顺序或把后段 text 塞到前面。
- **验收**：新增多 assistant message（工具后 contentIndex 重置）测试：
  1. 段 A thinking/toolCall；
  2. toolResult；
  3. 段 B thinking/text；
  4. 断言段顺序、工具状态、thinking 不再 live、最终 text 在最后。

### 实现（2026-10-22）

- `src/stream-events.ts`：assistant `message_start/end` → 段事件；`message_update` 带段键；`tool_execution_start/update/end` → tool_start/update/result。
- `frontend/src/stream-blocks.ts`：`segments` + 段内 `slots`；`message_end` 关闭段；`thinking_end` 关闭思考；tool running 独立于段。
- `frontend/src/Message.tsx`：thinking 看块级 `live`，tool 看块级 `running`；不再把所有块绑定到整轮 `busy`。
- `frontend/src/App.tsx`：监听新事件；`finalTextOfStream` 作为最后一段答案；最终仍以会话 JSONL 刷新为准。
- 验收：`test/stream-blocks.test.mjs` 覆盖 A thinking/tool → result → B thinking/text；`test/stream-events.test.mjs` 覆盖边界与 tool start/update/end。

## 5 前端结构

```text
ChatColumn
├─ ChatHeader（标题、模型/思考级别）
├─ MessageScroll（消息列表；自动跟随）
│   └─ MessageView（每条）
│       ├─ 头部（头像 · 名字 · HH:MM）
│       ├─ ResponseBar（仅 assistant；正文**上方**，过程块在 bar 内部）
│       ├─ 正文（AnnotatedTextBlock；高亮 + 拖选建批注 + 单击高亮展开）
│       └─ MarkBar（仅 assistant 且有批注；正文**下方**，6 列表格，默认折叠）
└─ ComposerDock
    ├─ SessionBar（会话**累计**事实：轮次/工具/耗时/tokens/速度 + 添加图片）
    └─ Composer（输入框）
```

**这一版与早先结构的差别（Task 0008，2026-11-06 已合 main `7be80dd`）**：

| 早先 | 现在 | 原因 |
|---|---|---|
| `TurnStatusBar`（固定，在输入框上方，**回合级**） | **拆成两层**：回合级 → `ResponseBar`（属于那条回复，在正文上方）；会话累计 → `SessionBar`（仍在输入框上方） | 用户 2026-11-05：回复的过程入口要贴着回复自己（"就跟我们当前的主线的页面一样"），累计数字只有一处口径 |
| 无 MarkBar | `MarkBar`：被批注的回复底部，6 列表格（序号/原文/用户的话/语气/发送的信息/✕），默认折叠 | 用户 2026-11-04：标注信息 bar 放到被批注的那个信息上 |
| 无批注呈现层 | `AnnotatedTextBlock`：CSS Highlight API 上色（名按块隔离）、拖选建批注、单击高亮展开批注框、hover 不弹卡 | 用户 2026-11-05 裁决；详见 `knowledge/design/chat.md` 与任务的 `02-design.md` |

- `SessionBar` 内部用 `useNow(1000)` 只更新自己；口径纯函数 `session-totals.ts`（8 条单测）；
- `ResponseBar` 的折叠态按 session 持久（`lifeos.response.<sessionId>`）；
- `useTurnStatus` reducer 消费发送/202/SSE/done；
- 消息列表按 message 引用 memo；
- 状态条内容（**现在分两处，不得重复**）：
  - `ResponseBar`（回合级）：`3/4 · 模型处理 · 执行 read…`、`16s`、`14 次工具 · 2 分 31 秒 · 38.2k tokens`、回合结论；
  - `SessionBar`（会话累计）：轮次 / 工具调用 / 生成耗时 / `↑` 输入 / `↓` 输出 / 平均速度 / 请求体 / 上下文；
  - 符号均有 tooltip（`↑` 输入、`↓` 输出、`◔` 上下文、`⚡` 速度）；同一个 bar 内分组，不做多条独立状态栏；
  - 间距层级：图标↔数值 4px；`↑/↓` 同组 8px；不同指标组 12px；不用平均 gap；
  - 窄屏：两行；tokens 可省略 cost/cache。

### 完成态

- 回合完成：`ResponseBar` 保留一行摘要 `4/4 · 完成 · 19s · ⚡73.7 tok/s`（**这一轮**），
  会话累计 `3 轮 · 12 工具 · ↑1.2k ↓3.4k` 在 `SessionBar`（输入框上方）——
  两处不得重复同一份数字（Task 0008）；
- 失败：`4/4 · 失败 · 类别`，原始错误在消息/展开区；
- 切换会话时 `SessionBar` 按新会话重算（`session-totals.ts`），不残留上一个会话的数字。

## 6 消息类型与颜色

| 类型 | 视觉（token） | 说明 |
|---|---|---|
| 用户 | `message-user-bg`（深色气泡） | 右侧/深色，与助手区分 |
| 助手 | 无背景/正文 | 阅读列 |
| 思考 | `message-thinking-bg` + `thinkingText` 弱化/斜体 | 可折叠；流式中可见 |
| 工具执行中 | `message-tool-running-bg` + spinner | 与成功/失败不同 |
| 工具成功 | `message-tool-done-bg` | 结果可展开 |
| 工具失败 | `message-tool-error-bg` | 图标/文字/背景三重 |
| 运行失败/重试 | `danger` / `warning` | 状态条和消息一致 |
| 系统/压缩 | `sunken` + muted | 不抢主对话 |

- 每个消息块根节点 `data-message-kind`；颜色值只进 `tokens.css`；不把 Pi 的 okhsl 原样搬进页面；
- 颜色不是唯一信息：文字/图标/状态词同时存在。

## 7 自动跟随（可验证实现）

```ts
// MessageScroll
const follow = useRef(true);
const onScroll = () => {
  const el = scrollRef.current!;
  follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
};

useLayoutEffect(() => {
  const el = scrollRef.current;
  if (el === null || !follow.current) return;
  // 流式期间不要 smooth：smooth 会追不上 delta，产生“抖/落后”
  el.scrollTop = el.scrollHeight;
}, [messages, lastBlockText]);
```

- 发送时 `follow.current = true`；
- 上翻后不写 `scrollTop`；滚动容器外的 `TurnStatusBar` 不受影响；
- 新消息只在贴底时跟随；用户主动上翻后保持当前位置；
- 可加“回到最新”按钮（后续可选）。

**测试证明**（Playwright）：

1. 打开会话，滚动 500px；记录状态条 `top`；追加 50 个 delta；断言 `scrollTop` 未变、状态条 `top` 未变；
2. 滚回底部；追加 delta；断言 `scrollHeight - scrollTop - clientHeight <= 2`；
3. 各 `data-message-kind` 的 computed background 两两不同；axe 对比度通过。

## 8 失败与边界

| 情况 | 处理 |
|---|---|
| provider 不给 usage | 显示 `—`；不要用字符数冒充精确 token |
| 无流式/首 token 很晚 | TTFT 完成时补算；运行中显示等待 |
| 重试 | 子状态 retry，倒计时；本轮计时继续，usage 暂不增加 |
| 中断/失败 | 4/4 失败/中断；本轮 usage 保留已收到部分 |
| 压缩后 context 未知 | `?`；下一次响应后恢复 |
| 切换会话 | 状态条重建；运行中不打断原会话 |
| 长会话 | 状态条不随消息增长；context 预警变色 |

## 9 性能

- 状态条计时器在组件内，React 只重渲染状态条；
- 消息列表 `memo`，流式只更新末尾消息；
- SSE 事件按帧/批次合并；不在 render 读布局；
- usage 累加只在 done/切换会话时算，不在每 token 算。

## 10 落地顺序

1. **第一步**：固定 `TurnStatusBar` + 4 步 + 本轮计时 + 完成后 4/4 摘要；
2. **第二步**：后端 `sessionMeta`/`done` usage + context；状态条显示 tokens/context；速度精确值；
3. **第三步**：消息类型颜色 tokens + 自动跟随/回到最新；
4. **第四步**：历史恢复、窄屏、性能/截图门禁。

## 11 验证

- 纯函数：step/substate/timer/speed/usage 格式化；
- 后端：usage 汇总（多 assistant/toolResult）、context、done 事件；
- Playwright：固定位置（滚动 500px 后仍同一 y）、上翻不跟随/贴底跟随、步骤顺序、计时、usage、切换会话、375/768 不溢出；消息 kind 背景两两不同；
- 截图：运行中/完成/失败/重试/窄屏；
- 不写真实家目录：route mock / 临时 home。

## 13 运行注册表与回合账本（2026-10-24 修订）

- **运行注册表**（既有 `session-runtime`）回答"这个会话正在跑吗"；**回合账本**新增：每受理一条消息生成 `turnId`，直至终态（done / error / lost）；两者同宿主（agent-host），**不做第二份真相**；
- 对账端点：`GET /api/agents/:id/sessions/:sid/turns/last` → `{turn:{turnId,state,at}}` / `{turn:null}`（无回合不算错误）；
- SSE 追加回合事件 `{type:"turn", turnId, state, at}`——事件名 = 事件类型（api 2.2）；与既有 `done/error` 共存，由前端归并；
- 账本丢失（进程重启）→ 兜底读会话 JSONL 尾条：完整回合（user…assistant/stop)→ complete；仅 user 无收尾 → lost；把 `lost` 补判进账本后照常对账；
- **兜底判定看终态而非存在性**（2026-10-24 修订）：取最后一条 assistant 的 `stopReason`——`stop/length/error` → 完成；`aborted` → 中断（lost）；`pending/toolUse/deferred` → 未完成（lost）；老条目无字段保守按完成。`turn-verdict.ts` 已按此实现（T11-T13）。
- 设计来源：C113/C114（参考 LibreChat PR#14220 "活 job"校验与确认事件、piweb per-session 事实模型）。

## 13b 行补丁事件 `row`（2026-11-03，Task 0005）

**它回答的问题**：列表里每一行的动态信息（在跑多久、到哪一步、用什么工具、是否已完成未读），
怎么在不刷新页面、也不为一个字段全量重取列表的前提下更新。

- **载荷是一行的局部补丁**，只带变了的字段：`{running?, unread?, failure?, lastActivityAt?, title?, task?}`；
  `null` 表示"清掉这一项"（终态发 `running: null`，标已读发 `unread: null`）。
- **三条发送规则**（唯一实现在 `src/row-patch.ts`）：
  1. **只在值变化时发** —— `phase` / `tool` 没变就直接丢（一次思考里的几百个 `thinking_delta` 只算一次）；
  2. **每会话 ≥1000ms 至多一条**，窗口内的变化**合并成尾随发送且发最后一次**（简单 debounce 会丢最后状态，列表卡在中间态比不推更糟）；
  3. **终态不节流，立即发** —— `done` / `error` 带 `running:null` + `unread` + `failure`（原文）+ `lastActivityAt`。
- **秒数不走网络**：服务端只给 `since`，前端每秒本地重算（`elapsedTick`，只在真有会话在跑时启动）。
- **前端不因此重取列表**：`event-router` 把 `row` 路由成独立的行补丁动作，**不产生 `refresh-groups`**；
  且**不做焦点过滤** —— 列表里每个会话的运行态都要更新，不只当前打开那条。
- **写操作也走它**：`renameSession`（标题）、`setSessionTask`（Task 名）、`markSessionViewed`（清未读）、
  `deleteSession`（`{removed: true}`）推精确补丁，不再 broadcast 让所有客户端重取整个列表。
  `task` 补丁是**整块替换**：必须带齐行对象同义的全部字段（含 `featureTitle`，Task 0009）——
  漏一个字段不会报错，只会让那一行在切 Task 后回退成旧的显示（`featureTitle` 漏了就是裸 id，0005 · P1-1 踩过）。
- **删除必须通知**（2026-11-04 补）：`deleteSession` 清了 `session-views` 索引但**不通知其他客户端**，
  于是别的标签页里那一行不会消失、助手列数字也不会减，直到它自己刷新。
  现在删完立即 `pushNow({removed: true})`，前端收到就把这一行移出列表。实测 3.0s 收到（与删除动作同步）。
- **为什么补丁要合并而不是排队**：一条补丁 260B，一次全量刷新 5,999B + 60ms；实测一个完整回合只产生
  **2 条** row 事件（开始 + 终态）。

## 13c 消息导航条投影 `GET …/rail`（2026-11-19，Task 0020）

- 端点：`GET /api/agents/:id/sessions/:sid/rail` → `{items:[{id, role, chars, preview, host?}]}`（与列表接口同一包裹，api 2.1）；
- **一轮两条**（user / assistant 各一条），顺序即时间顺序；`chars` 按消息正文的 UTF-16 单元计，
  `preview` 服务端截断（前端不解析正文）；
- `host` = **回落锚点**：轮末回复被过程条折叠时，界面上唯一存在的锚点是这一轮第一条回复，
  由服务端给出。前端不按渲染规则自己推 —— 渲染规则会变，投影是事实
  （反例：`session <id>` 改成 `session: <id>` 让前端正则静默失效 16 天，见 api 2.37 / C310）；
- 投影实现 `src/rail-ticks.ts`（纯函数 `railTicksOf`），接口与几何的单测：
  `test/rail-ticks.test.mjs`、`test/rail-endpoint.test.mjs`、`test/rail-geometry.test.mjs`；
- 前端消费：`frontend/src/views/message-rail.tsx`，几何/锚点/跳转分别是
  `api/rail-geometry.ts`、`api/rail-anchor.ts`、`api/rail-jump.ts`（全部纯函数）；
  特性说明见 `knowledge/design/message-rail.md`。

## 14 事件通道投递语义与损失恢复

### 14.1 传输是 WebSocket（2026-11-18 · Task 0028 起）

- **默认传输**：`ws://…/api/events`（`src/event-socket.ts`）。浏览器对同一 origin 的 HTTP/1.1 只有 **6** 条连接，
  而事件通道是**每个标签页一条常驻**——用 SSE 时开满 6 个标签就把整页（连静态资源）堵死：切换会话的
  `GET …/sessions/:sid` 永远排队，聊天区永久骨架。实测（Task 0027 · E1/E3）：
  `6 标签 × 1 SSE → 六个标签 fetch 全部 4001–4004ms 超时`；`6 标签 × 1 WS → 全部 1–6ms`。
- **帧信封**：`{t, seq, d}`。`t` 是事件名（或 `snapshot` / `ping`），`seq` 逐帧带回来（下游按基线丢重放，见 C119），
  `d` 是原 SSE 的 data。SSE 侧的三要素 `event:` / `id:` / `data:` 与之一一对应。
- **心跳是具名帧** `{t:"ping"}`（每 10s）：ws 协议层的 ping/pong 浏览器 JS 看不见，
  所以"服务端还活着"必须由应用层说出来（`specs/code/backend/code.md` 2.14）。
- **过载关闭码 1013**（Try Again Later）：与"别再连"的语义分开，客户端据此**重连**而不是停手。
- **SSE 兼容路径**保留：`GET /api/events?transport=sse`（只读工具与排障用）。未带该参数时返回 **426**，
  不让"谁还在用 SSE"这件事被静默降级。
- **不变的是什么**：两级投递（回合级广播 / 细节级只给焦点）、快照优先、过载即摘除，全部仍由 `src/events.ts`
  与 `bounded-sink.ts` 决定 —— 换的只是“怎么送到浏览器”。
- **连接生命周期（Task 0071）**：任何 `await` 之前必须先接管失败路径（ws 的 `close`/`error`；
  SSE 的 `stream.onAbort` + `c.req.raw.signal` 的 abort）。窗口里断开而监听未注册 → `finishedPromise`
  永不 resolve → `finally` 不执行 → 总线路由表留死连接（实测 T28-19 偶发“残留 1 条订阅”）。
  两条框架事实：Hono `StreamingApi.write()` **吞掉写错误**（`hono/dist/utils/stream.js` 的 `catch {}`），
  `AbortSignal` **只触发一次**——所以 SSE 晚注册 abort 监听不报错、直接挂死。
  顺序由源码级断言守住：`test/event-socket.test.mjs` T28-20、`test/sse-endpoint.test.mjs` T43-19
  （规则见 `specs/code/backend/code.md` 2.29）。

### 14.2 损失恢复

- 断流是一等场景（休眠/代理/网络/服务端重启），**事件允许丢**，但对账必须能补：重连＝快照（seq/since）+ `GET …/turns/last` 的组合，不依赖"一条不丢"；
- 前端恢复三分支（FR-13）：已完成（响应在下方） / 中断（带重发） / 进行中已恢复；heartbeat 窗口（60s）与轮询间隔（5s）**常量可注入**（测试用 addInitScript 覆盖）；
### 14.3 实现与排障细节（指针）

帧格式的完整字段、连接生命周期、客户端退避参数、逐项排查手册见
Task 0028 的 `knowledge/ws-transport.md`（`agents/coder/projects/lifeos/tasks/0028-*/`，
随任务目录走）；本文只留"是什么"的结论。**不复制正文**（协议 §11「不复制」）。

-背诵点："丢了快照"永远不会丢"真相"——真相在注册表/账本/JSONL 三层，每层都能独立回答"完了吗"。

## 15 会话队列（Life OS 自己的，2026-11-30 · Task 0034 · E 阶段）

**一条队列 = 一条会话**：落盘 `state/queued/<agentId>/<sessionId>.json`（`src/session-queue.ts`）。
每条 `{ id, text, from: TurnOrigin, createdAt }`。

- **为什么不用 Pi 的 `steer`/`followUp`**：它们是 `string[]` —— 没有 id（无法"改第二条"而不错到第三条）、
  不能跨进程（重启丢）、不能调序。而产品要的是「多条排队 + 单条改/删/调序 + 刷新可见 + 来源标注」。
- **`from` 存完整 `TurnOrigin`**（不只是 `{kind, agentId}`）：`send` 与 back 回执撞上目标在跑时会进队，
  它的 `initiatorSessionId` + `callId` 是回执地址链的载体（执行者 back 时从自己会话的 origin 解析出派活方；
  队列项下发时 origin 原样交给 `runTurn` 落盘）；丢了这个字段，排队那条路径的地址链就断了。（Task 0051：自动唤醒已删；地址被工具回执与 R1-126 兜底消费。）
- **投递三结局**（`src/queue-dispatch.ts` 一处判定，用户 2026-11-30 拍板）：

  | 上一轮怎么结束 | 判据 | 队列 |
  |---|---|---|
  | 正常完成 | `aborted === false` 且无 `failedKind` | **一次吃完**：受预算取走全部，拼一轮（2026-12-12 · Task 0019） |
  | 手动打断 | `abortRequested` 命中 | 不发、保留（等用户点「继续发送」） |
  | 异常结束 | 走 catch 分支 / `failedKind` | 不发、保留 + 写通知 |

- **一次吃完（2026-12-12 · Task 0019「R1-B3」，用户提出「忙完一次吃完，不要逐条」）**：
  `done` 时不再 `shiftQueued` 取一条，而是**按预算取前 k 条拼一轮**：
  - **预算**：注入的「剩余上下文 token」（agent-host 注入 `setQueueBudget`，取 Pi `getContextUsage()`；
    tokens 未知/窗口无效 → **不截断**——宁可一大轮也不静默丢条；不自造比例、不自造固定条数）。
    首条超预算也发（进度保证：卡死比超预算更糟）。每批把 `items/chars/budget` 写进日志，给将来定数字做观测依据。
  - **拼装**：`#N · 作者 · 时间` + 正文，作者必须写清（否则模型把几个人的话当一个人说）；图随批合并下发。
  - **合成轮 origin = `kind:"batch"`**（带全部来源）：不能记 user（把「用户本人在说」说错比不说更糟），
    也不能只记第一条（其余人被当成它）。`speakerSection` 渲染「本轮是队列合并（N 条，来自 A / B / C）」。
    只由队列下发器在服务端构造，HTTP 入参不收。
  - **回执扇出**：批内 `from.kind==="agent"` 的项，由**服务端**在真 done 后逐条代发回执
    （`deliverBatchReceipts`，复用 back 投递路径），文本 = 同一份结论 + 「与另外 N-1 条一并处理」。
    原因：合成轮 origin 只有一份，模型自调 back 只能对上一个发起方，其余 N-1 个会永远等。
  - **delegate 派活项不进批**：`via==="lifeos_delegate"` 且带 `callId` 的项要求执行方模型自己 back
    （逐条核销 + 汇合）；批内含它 → 整批拆开走旧单条路径（log 原因）。汇合通知（无 callId）可进批。
    反转条件：实现了批内 delegate 核销再放开（todo）。
  - **k=1 → 旧单条路径逐字保留**（origin=条目 from，模型照旧自己 back；单条场景零变化）。
  - 失败整批放回队首保持原序 + 一条 `queue_failed` 通知（`takeQueuedBatch` / `restoreBatch`）。

- **下发必须在占位释放之后**：下发 = 起新的一轮 = 要 `reserveTurn`，而这一轮要到 `finally` 才释放。
  所以收尾分支只**记结局**（`queueEnding`），`finally` 之后才真正下发（写在分支里必然拿到 failed，实测）。
- **下发失败 → 放回原位**（不是删掉、不是队尾；落点**分路径**，Task 0029 打破单一路径）：
  - **回合收尾的自动下发**（队首那条）→ 放回**队首**：它本来就该是下一条，用户没动过顺序；
  - **手动单条发送**（`POST …/queue/:itemId/send`）→ 放回**原位置**（`takeQueued` 带回的 index，`restoreAt`）：
    用户点的是第 2 条，失败后它还在第 2 条 —— 放回队首会把“点后面那条”变成“下一条”，
    改了用户没让变的顺序。原位置超过现有条数（期间队列变短）→ 追加队尾，不夹取到中间造成错序
    （`src/session-queue.ts` restoreAt / `src/queue-dispatch.ts` dispatchWithFallback，两条路径共享
    “dispatch → 失败放回 → 通知”同一段流程，只差还原动作）。
  两条路径都写一条 `queue_failed` 通知。
- **HTTP**：`GET/PATCH/DELETE …/queue[/:itemId]`、`POST …/queue/:itemId/move`、`POST …/queue/:itemId/send`
  （Task 0029：打断后「立即发送」）、`POST …/queue/resume`、`DELETE …/queue`。**没有“追加”端点** ——
  入队只有一条路：`POST …/messages` 带 `behavior`（会话在跑时）。单条 `send` 的语义与 `resume` 同族：
  忙 → 409（同一个打架语义）、条不在 → 404、受理 → 202 `{sent}`。
- **事件**：`queue_changed`（整体快照，回合级）。服务端是唯一事实源，前端不本地累加。
- **`behavior` 参数保留但不再区分**：现在只有一种队列；外部脚本还传它不会 400。
- **前端呈现**：每条待发送消息是**消息流末尾的一个用户气泡**（中性底 + "待发送 N/M" + 来源），
  不是只在输入框上方的一个小列表 —— 位置本身就是信息（它排在我最后一句话后面）。
  输入框上方只留一行状态条（"会自动发" / "已暂停"+ 继续发送），两种文案对应**真的不同**的两种行为。

## 16 通知中心（2026-11-30 · Task 0034 · E2）

**通知要有历史**（用户原话：「现在是通知了一会儿就消失了，没法查看历史的」）。
toast 是纯瞬时的（`design/toast.tsx` 2.6s / 8s 后从数组删），此前全仓没有通知存储。

- 落盘：`state/notices/<agentId>.json`（`src/notices.ts`），**新的在前**。
- 四个 `kind`：`peer_done`（用户不在看的会话完成）/ `peer_error`（回复本身失败）/
  `turn_error`（这一轮抛异常，一律写）/ `queue_failed`（排队的那条下发失败）。
  **不因 R1-126 加第五种**：兜底回执送达的通知复用 `peer_done`（送不到的复用 `peer_error`），
  条目带可选 `callId`（同 callId 去重；读侧容忍缺字段，前端不渲染它）。
- **判据只有一处**：复用 `recordCompletion` 的 `onSession`（"用户此刻停在这个会话上"），
  与"发不发未读"共用同一个值 —— 判据分两处会出现"有未读没通知"或反过来。
  （R1-126 补：兜底通知用**同一判据的另一头**——`!isOnSession(派活方会话)` 时才写，
  查的就是 events.ts 同一个 `isOnSession`，不另写判定。）
- **Task 0051 后是用户侧兜底，R1-126 后加派活方兜底**（2026-12-04 拍，2026-12-14 更新）：自动唤醒已删；
  执行者忘了用 `lifeos_send({kind:"back"})` 发回执时，**required 的派活由系统代发一条兜底回执给派活方会话**
  （起一轮，见 `agent.md` 兜底条目与共享规范 §9.3）——「完成/失败不触发发起方回合」不再**无条件**成立（适用范围见下一条）；
  通知中心仍是用户侧可查历史（coder 名下的 peer_done/peer_error 照写，兜底送达的 peer_done 带 callId）。
  **适用范围**：「完成不叫醒」只对 ① 执行者主动发了回执 ② 派活方写 `receipt:"none"` 成立；
  `required` 且未回 → 系统代回执叫醒一次。口径正文在 `agent-collaboration §9.3`（本处只留指针）。
- **正文不写回复内容**：通知只说"哪条会话、什么结局"。回复让 Agent 用 `lifeos_session_read` 读。
- HTTP：`GET /api/agents/:aid/notices`、`POST …/notices/read`（`ids` 可选，不传=全部）。
  事件：`notices_changed`（整体快照 + `unread`）。**标已读不删历史** —— 那正是它存在的意义。
- 前端：头部铃铛 + 未读角标（14×14，有几何断言守着）+ 抽屉（相对时间 / 种类 / 正文 / 查看跳转）；
  toast 保留，两者并存：toast 说"刚刚发生了什么"，中心回答"之前发生过什么"。

## 16c 跨 Agent 子树：边在父会话，行在各自 Agent（2026-12-08 · Task 0005）

派活给另一个 Agent 时，子会话建在**对方名下**（子会话文件落在那个 Agent 的 projects 目录里），
A 的列表天然看不到它。前端的会话树只认 `SessionRow.parentSessionId`，所以子会话要在 A 那边
有一行 —— 那需要一条**可被授权的边**。

- **边记在父会话里**：`lifeos_child_link {sessionId, agentId, projectId?, origin: tool|manual|backfill, toolCallId?, at?}`。
  `origin=tool` 由 `lifeos_send` / `lifeos_delegate` 写；`manual` 由 `lifeos_session_attach` 写；
  `backfill` 由启动迁移写。
- **为什么不是“子会话声明父亲”**：子会话的第 1 轮 origin 只回答“它是怎么被开出来的”，
  回答不了“父想看见哪些子”。放在父这一侧才是**授权**（否则任何会话都能把自己挂到别人的树上）。
- **读侧两代都认**：旧的 `lifeos_peer_call`（`{toolCallId, sessionId, peerAgentId, direction?}`）已经有这条事实，
  只读新条目会让存量边静默消失（真实数据 22/26 条跨 Agent 边靠它）。按 `(agentId, sessionId)` 去重、新代优先。
- **回执不是子边**（Task 0007，2026-12-08）：`lifeos_peer_call` 被两个方向的调用共用 —— 派活（向下，目标是我的子会话）
  与 `deliverBackReceipt` 回执（向上，目标是派活方 = 我的父）。读侧两条判据，互为兜底：
  ① `direction:"back"` 的条目直接不成边；② `childLinksOf(entries, { ownParentSessionId })`
  丢弃**指向自己父**的边（医存量 —— 历史条目 append-only 改不掉）。
  反例：coder 的主会话 `01a21597` 因为 3 条回执边同时出现在 architect / frontend-developer / reviewer 的列表里，
  且因环保护（父的父是我）没被挂父 → 顶层行（看起来像幽灵会话）。规范条文见 `specs/code/backend/code.md` 2.22。
- **启动迁移**（`src/child-link-backfill.ts`）：扫所有 Agent × project，按每个会话的
  `parentSessionId`（= 第 1 轮 origin 判据）给父会话补 `origin:"backfill"` 的边；
  写完成标记（`state/child-links-backfill.json`），幂等，失败不阻断启动。
  **必须走 `appendCustomEntry`** —— 直接往运行中会话的 JSONL 追加会写断 parent 链（C117 同族）。
- **组装**：`sessionRowsWithChildren()` 先组本列表行，再对“不在本列表里的”边按 Agent 分组
  调 `sessionRowsOf(..., { ids })`。四条护栏（边=授权 / 行组装一处 / 对方数据只读 / 不可达是结局）
  写在 `src/session-rows.ts` 的头注里，测试在 `test/session-rows-subtree.test.mjs`。

## 16d 行头参与者：后端产出 `participants`，前端只渲染（2026-12-20 · Task 0082）

会话行头的叠头像（两个参与者）由**会话自身事实**决定，不再按“当前侧栏 Agent”位置推断。
旧规则（T17，“有对端 → me = 侧栏”）在跨 Agent 子树上线后失效：列表里混着别人的会话
（实测 127/164 条子行属于别人），位置推断把它们拼成同一个人的两个头像（用户实测，C524）。

- **唯一实现**：`src/session-rows.ts` 的 `participantsOf()`。行对象 `SessionRow.participants: RowParticipant[]`，
  `RowParticipant = { kind: "agent"|"user"|"guest"; id; name; avatar? }`（kind 是**渲染通道**：agent →
  `/api/agents/:id/avatar`，user → `/api/profile/avatar`，guest 无档案 → 首字母）。
- **组成**：属主恒在；对手方 = 扫全部 `lifeos_turn_origin`（`receipt:true` 回执轮与 `schedule` 唤醒轮排除，
  `batch` 递归收 origins）；老会话无 origin → 回落 `lifeos_peer`；两者都无 → 只属主，**不编第二个身份**。
- **顺序**：第一轮发起方在前、属主在后（用户会话与现状“用户在左”一致；派活子行读成方向链）；
  去重键 `kind\u0000id`；属主是用户本人实体（human 同 id）时 user origin 不重复第二个头像。
- **前端纪律**：`ParticipantToken { participants }` 只渲染（1 个单头像 / 2 个叠放 / >2 前 2 + `+N` 且 title 列全名）；
  `rowMeParticipantOf`（位置推断）已整条删除；**不许**按 sidebarAgent 补位、**不许**用 id 前缀猜 kind。
  锚点：`data-participant-id`（可区分断言用）+ `data-kind`（旧契约延续）。
- **header 同源修正**：头部 agent 段原取侧栏名，跨 Agent 子行下与 peer 段去重抵消 → 属主消失；
  改取**打开会话的属主**（`agentFor(rowAgentIdOf(currentSessionItem))`），草稿态回落侧栏。
- **测试**：`test/session-rows.test.mjs` PT 系列（组装事实）、`test/session-rows-subtree.test.mjs` S-19/S-20、
  `frontend/test/session-row-avatar.mjs`（界面契约，夹具是“属主 ≠ 侧栏”形态——旧夹具绕过缺陷，见 testing 2.35）。

## 16b 房间时间线的回合终态行 —— **已随 room 停用删除**（2026-12-07 · Task 0005）

这一节原来描述「房间关联的会话每轮终态后往房间时间线追加一行系统事实」
（`src/room-timeline.ts` + `appendRoomMessage` 的 `authorKind:"system"`）。

**room 这一层已停用**：`src/room.ts` / `room-routes.ts` / `room-messages.ts` / `room-mention.ts` /
`room-rows.ts` / `assembly-rooms.ts` 六个模块与八个 `lifeos_room_*` 工具全部删除。
所以本节描述的写入方（`room-timeline.ts` 的挂点）与读取方（`lifeos_rooms` 装配摘要行）都不存在了。

**保留下来的是识别这类需求的判据**（写给将来做「root session 子树」的人）：

- 若再出现「一条会话的回合终态要变成可溯源事实」的需求，**写入口必须仍只有一处**（api 2.7）；
- 落盘形状与读取形状的 kind 白名单**必须同时改**（只改写侧 → 行写进去了，读侧 parse 丢掉，
  呈现为"写入成功、读为空"——Task 0056 实测踩过）；
- 「摘要」的宽度/压空白规则只有一套（`summarizeRoomText` 当年就是从装配层抽公共的）。

通用能力没有丢：投递链抽到了 `src/session-dispatch.ts`，`parseMention` 抽到了 `src/mention.ts`。

## 12 开放决策

1. 状态条位置：输入框上方（建议）还是 header 下？
2. 本轮 tokens 显示分列还是总量？
3. 运行中速度显示 `≈` 估算，还是只显示 TTFT？
4. 会话累计 usage 默认显示还是 tooltip？
