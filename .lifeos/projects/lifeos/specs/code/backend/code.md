# 后端代码规范

> 角色：架构 / 开发　类型：规范（代码）　状态：现行（2026-10-24）
>
> 场景与入口见仓库根 `AGENTS.md`；接口与事件**事实**见 `knowledge/architecture/agent.md`、`conversation.md`；本文只写代码写法。

## 怎么用

新增/修改路由、写实现、工具外壳时对照 §2；检视时逐条核对并给 `file:line` 证据。

## 2 条文

### 2.1 写操作的界面闭环在共享写实现里广播，入口不各自 notify

- 规则：HTTP 与 Pi 工具两条入口都调同一个共享模块；写成功由写层 `publish/broadcast` 事件，调用方不做通知；消灭"每个新入口都要记得传回调"的漏写。
- 依据：案例 C070（项目工具重构；事件总线/运行态拆模块）。机器检查：`pnpm test`（广播用例）。

### 2.2 骨架/初始化必须走共享 `ensure*`（create-only），多入口共用

- 规则：结构补齐（AGENTS.md、目录、索引）只写在共享模块（`src/project-skeleton.ts`）；新建与"读取时补"都调它；已存在文件永不覆盖。
- 依据：案例 C081/C082/C083（两入口缺一必漏；目录自解释）。机器检查：`test/project-registry.test.mjs`。

### 2.3 声明式创建一律幂等 create-or-return

- 规则：以稳定键（name/path/id）重复调用返回已有实体，不造第二个；不能复用的情况报错误 code，错误信息可行动。
- 依据：agent 工具真实重试事故（见 `src/agents.ts` createAgent 注释）；kubectl apply 语义（`knowledge/references/baseline.md` 场景行）。

### 2.4 写文件 tmp+rename 原子；目录 0700、文件 0600；不覆盖已有

- 规则：持久层写入要么原子替换、要么有明确并发保护；家目录权限收敛按安装器同规则；"已存在"是正常分支不是异常。
- 依据：现行实现（`src/home.ts`、`src/project-skeleton.ts`）+ 案例 C001（安装一次性、启动只校验）。

### 2.5 新接口先写失败路径：存在/鉴权/非法入参各一条非 2xx 且断言原因

- 规则：接口交付之前其在错误时的响应已定义（资源不在→404 not_found；模板/参数→400/409；正在跑→409 等）；错误 body 必须含 code + message，不做"找不到"式掩盖。
- 依据：案例 C050（`No API key` 变 404"找不到"；每类缺陷的非 2xx 断言，`test/api.test.mjs`）。

### 2.6 业务动作只在共享模块，Pi 工具与 HTTP 都是外壳

- 规则：tools 调共享模块（同 HTTP），两外壳不再各写分支；工具 description 写权限与副作用，prompt 是补充不是唯一。
- 依据：现有分层（`agent-tools.ts` 头注、`tasks.ts`/`projects.ts` 单写实现）；案例 C074/C075（删除权限与描述要单独过一遍）。

### 2.7 参数解析/权限判定抽纯函数，可穷举

- 规则：scope/projectId→角色与边界、Task ID→目录等纯判定出独立模块，跨项目写/删等拒绝路径用穷举测试守住；业务模块不内嵌条件分支。
- 规则（2026-12-09 · Task 0059 · C412）：**“按用户输入定位一个对象”的判定必须区分三态**——找到 / 没有 / **歧义（带候选）**。
  同号多条时返回 `undefined` 或取第一条，会让每个调用方只能把它报成“找不到”或静默拿错；
  候选里必须带足以消歧的字段（本项目 Task：agent/project/feature/taskId/title）。
  当输入本身是精确身份（如完整目录名）时按精确匹配，不得回落到更宽的模糊匹配。
- 规则（2026-12-09 · Task 0001）：**同一个权限只能有一处判据**。工具在策略表声明了 `access`（或已拆成独立工具），执行路径就**不得**再判一次同一个权限；两份判据并存 = 授权了也调不通，而且删掉任何一份都不算修好（另一份还在）。删一个权限判据之前，先确认它挡住的入口已经关闭——Pi 的参数校验只校验/coerce，**不剥掉未声明属性**，“隐藏参数”能一路送到工具内部。
- 依据（本条）：Task 0001 的缺陷 A1/A2（`lifeos_task_create_other` 转调 `taskCreate.execute`，内层还留着 `allowsCrossAgentCollab` ⇒ 被授予者一调即 `feature_forbidden`；而全员档工具一直在读未声明的 `params.agent`）。案例在该 Task 的 `cases/2026-12-09.md` C001/C002；机器检查：`test/task-cross-agent.test.mjs` 的 X-8/X-9。
- 依据（第二例 · 2026-12-10 · Task 0006）：Task 0001 只修了建 Task 路径，同族的 feature 三个写工具仍各自 `isToolAdmin` ⇒ 同一个 Agent 的同一次授权里两个工具能用、一个被拒（项目案例 C004）。修法 = 三处一起换成 `effectiveToolsOf`（`src/agent-tools.ts` 的 `holdsTool` 只是适配器），并加**结构断言** `test/feature-tools.test.mjs` G-0（工具体非注释代码不得再出现 `isToolAdmin(`）；行为用例是 G-1/G-3/G-5（被授予者调得通）与 G-2/G-4/G-6（未授予仍拒、文案无过时概念）。
- 依据（三态）：案例 C412（`src/tasks.ts` 已按 featureId 消歧，但 review 工具六个入口仍只传 taskId → 报 “No task” 或命中另一条）。
- 依据：案例 C080（记忆 resolve.ts 穷举）。机器检查：`test/memory-resolve.test.mjs`。

### 2.8 会话/轮次状态按"这一轮是否还在跑"推断，live 优先于结果有无

- 规则：没有结果≠已失败；挂起态用 running 判定，结束未果=未完成；工具结果只按 toolCallId 精确配对，不做"最后没有结果的"兜底。
- 依据：案例 C063/C065（工具块永久转圈、任务配错）。机器检查：`test/tool-state.test.mjs`。

### 2.9 错误必须可见：新代码不得静默吞错

- 规则：catch 要么处理、要么升级为可观察（日志/广播/返回错误结构）；存量静默 catch 按模块逐步消除。
- 依据：`specs/review/review.md` §7 存量缺口（迁自 review）。

### 2.10 运行日志前后端一致；只写事实/ID，不写正文/凭据

- 日志落 `~/.lifeos/logs/{backend,frontend}-<YYYY-MM-DD>.jsonl`（启动建目录，>14 天滚动）；逐行 JSON `{ts,level,module,fn,sessionId,turnId,agentId,projectId,msg,details?}`；
- 大模块清单（后端）：http / agent-host / assembly / tasks / registry / fs / sse（fn 为辅行）；前端另立文件，大模块：transport / run / ui；
- `debug` 静默默认，`info` 起可读；**正文与凭据零出现**——会话正文在会话 JSONL，密钥永不入日志；
- 每次 HTTP 常驻一条请求行（method/path/status/millis/requestId）；每回合终态一行 turn 事件（受理/完成/错误/丢失），便于事后按 turnId 单轮回放。

### 2.11 "默认跟随"必须覆盖模型与思考级别，显式覆盖必须落标记

- 规则：Agent 默认的模型与思考级别是同一套语义——未被用户显式覆盖的会话（含恢复的旧会话）必须跟随最新默认；显式覆盖必须写 Pi 自定义条目（`lifeos_model_override` / `lifeos_thinking_override`），不得靠"值相等"猜。
- 依据：2026-10-24 C120（lifeosagent 配 `max`，旧会话仍是 `medium`）。机器检查：`test/model-follow.test.mjs`。

### 2.12 事件分两级投递；过载即断线，绝不静默丢；快照与订阅同一同步块

- 规则：全局事件流中，**回合级**（turn/done/error/agents_changed）发给所有连接（不做焦点过滤）；**细节级**（delta/thinking/tool_*/retrying…）只发给焦点连接。每个连接按字节积压计数，超过上限或写入失败 → 摘除并关闭，客户端重连拿新快照；**不得静默丢弃**任何事件。快照与订阅必须在同一个同步块里生成（之后才允许 await），否则快照与缓冲会重复一条终态。
- 依据：2026-10-25 C122（参考项目的丢事件契约与 Open WebUI 的全量广播各有缺陷，取其正确部分）。机器检查：`test/event-bus.test.mjs`（T30–T36）、`test/bounded-sink.test.mjs`（T37–T38）、`test/sse-endpoint.test.mjs`（T43–T46）。

### 2.13 运行数据目录也必须有说明文件，检查器必须覆盖它们

- 规则：程序写入的运行目录（`logs/`、`state/`、`memory/data/` 等）由**创建者**写入 `AGENTS.md`（已存在不覆盖，`wx` 写入）；`home:check` 对存在的运行目录强制检查（不存在不报错）。
- 依据：2026-10-25 C122/C121 的排查中发现 `logs/` 与 `state/` 长期没有说明文件，而检查器对它们沉默。机器检查：`test/home-runtime-notes.test.mjs`（T58）。
- **必须**：新增一个写进家目录根的运行数据目录时，三处同批改——① 模板 `.lifeos/.gitignore` 忽略它；
  ② `home:check` 的运行目录清单登记（2.13 本条的检查器）；③ 首次写入时补 `AGENTS.md`。
  缺 ① 的后果不是"多几个未跟踪文件"：家目录仓的 `git status` 是合并与建 Task 的洁净判据，`lifeos_merge` 会报 `main-dirty`，
  而 `archiveIfDirty` 会把这些文件静默提交进家目录历史。（依据：Task 0003 · P3′ 检视 D1，案例 C542；
  "某个大目录没出现在 status 里"是既有通配碰巧匹配，不构成已解决。）

### 2.14 长连接必须有客户端可见的心跳（具名帧），不能只靠协议层/注释帧

- 规则：服务端的心跳必须是**客户端可见的具名帧**（SSE 时代是具名事件，ws 时代是 `{t:"ping"}`），
  不能只发注释帧（`EventSource` 看不见）或只依赖协议层 ping（浏览器 JS 同样看不见）；心跳间隔与客户端陈旧阈值成对设定（阈值 ≥ 2 倍间隔）。
- 依据：2026-10-25 C124（注释心跳无法检测断开，页面假活着）。机器检查：`test/sse-endpoint.test.mjs`（SSE 兼容路径）+ `test/event-socket.test.mjs`（T28-15 ws 心跳）。

### 2.15 运行与未读事实必须携带会话归属（agentId / projectId），并能回填与清理

- 规则：运行快照、未读快照、回合级事件都必须带 `projectId`（前端的项目层聚合依赖它）；未读记录缺 `projectId` 时启动回填；回填不到或会话已不存在的记录清理（落盘）。
- 依据：2026-10-25 C125（缺 projectId 导致无法向上聚合；删除会话残留未读）。机器检查：`test/session-views.test.mjs`（T57、T60、T65）、`test/sse-endpoint.test.mjs`（T66）。

### 2.16 用户看见的派生名称（标题）必须在用户动作发生的那一刻生效，不能等落盘

- 规则：标题等派生名称在第一条消息发出时同步写入内存会话名（与重命名同一方法）；这一步必须在 POST 返回 202 之前完成。Pi 只在助手回复后才落盘，所以"等文件出现"会让标题晚于用户动作。首轮失败时不得删除待落盘登记（否则会话从列表消失）。
- 依据：2026-10-25 C127（标题要等首个回复才出现；模型不可用时新会话隐身）。机器检查：`test/session-title.test.mjs`（T70）。

### 2.17 凭据与模型选择必须显式：实际必须等于期望，缺凭据要在发请求前拦住

- 规则：
  1. **期望模型** = 用户 `/model` 显式覆盖值，否则 = Agent 默认；**实际模型** = `session.model`。四条路径（新建会话 / 恢复会话 / 发送消息 / 切模型）都必须校验 `实际 === 期望`：不等就切回，切不回就**报错**，绝不允许"界面写 A、实际跑 B"。
  2. 凭据预检用**实时** `checkAuth()`，**不得**用 `hasConfiguredAuth()`（读 `ModelRuntime.snapshot` 缓存，`process.env` 变更后仍返回旧值）。
  3. 错误必须说到**变量级**，并区分 `missing` / `empty` / `malformed` 三种病（空白值与带引号的值在 Pi 那里是不同的判定结果）；变量名从 `models.json` 的 `${VAR}` 引用解析得出，不写死。
  4. 界面显示模型必须取**实际运行模型**（`sessionMeta().model`），不得显示配置值来"代表"实际。
- 依据：2026-11-03 C162（用户选 amr-link，实际请求打到 DeepSeek 官方并 402；`adoptAgentDefault` 只在 `decision === "follow"` 时调 `setModel`，而该判定比较的是两个**记录值**，两者相同时判 `keep`，**没有任何代码检查 `session.model`**）。实测数据：`checkAuth` 0.008ms/次；Pi 的 `setModel()` 内部用的正是 `checkAuth`（`agent-session.ts:2508`）；`hasConfiguredAuth` 在写 `process.env` 后仍为 `false`。
- 机器检查：`test/model-follow.test.mjs`（2 条回归锁定"keep ≠ 实际模型正确"）、`test/env-refs.test.mjs`（变量名解析与三种病穷举）、`test/env-reload.test.mjs`（只补缺失项、需 shell 求值的整行跳过）、`test/failure.test.mjs`（`No API key` → `model_not_configured` 而非 `auth`）、`frontend/test/ui-contract.mjs`（"未覆盖但实际被换掉 → 头部显示实际"）。

## 2.x 给已有数据加字段时，必须同时写迁移（必须）

- 场景：往一个**已有落盘数据**的结构里加字段（本项目：`session-views.json` 加 `lastState`），
  而这个字段被新的读取路径依赖。
- 规则：**必须**在同一批改动里提供回填 —— 启动时扫一次旧记录、用已有事实推断、写回、之后不再扫。
  回填**必须**只处理缺失值的记录，**必须不**覆盖已有值。
  推断不出来时**必须**保持缺失，**必须不**编一个默认值（宁可少一个数字，也不撒谎）。
- 为什么：只加字段不迁移，等于让**所有存量用户**看到空数据，而且不会自愈 ——
  要等每条记录各自被重新写入才会恢复。本项目实测：59 条有 `completedAt` 的记录
  因缺 `lastState` 全部不计，用户编译启动后看到的是「助手列表一个数字都没有」。
- 检查方式：拿一份真实的家目录副本（不是空目录）启动一次，看新增功能的界面是否有数据。
  **只用空家目录测试等于没测迁移。**

### 2.18 发言权按"这一轮是否在跑"判定，不按会话来源判定（必须）

- 规则：一个会话**同一时刻最多一轮在跑**，这是唯一不变量，**与会话来源（用户发起 / Agent 用工具发起）无关**。
  能不能再起一轮只有一处判定（`sessionBusyOf()` = 已受理占位的 `startingTurns` ∪ `isRunning`）；
  HTTP 与 `lifeos_ask` / `lifeos_send` 都消费它的结果或 `runTurn()` 的返回值，**不各自再判一套**。
- 规则：守卫**必须在第一个 `await` 之前同步占位**。`runTurn` 开头有异步步骤（分片创建、项目解析），
  只查 `isRunning` 会留出"两个并发请求都通过"的窗口；而"已受理但还没开跑"本身也必须算忙。
- 规则：拒绝要**可行动**——`409 session_running` 的 message 写明三种出口（等它跑完 / 插话 / 打断），
  与 `specs/review/review.md` §4 交互交付四问一致。打断（`/abort`）**不得**被这条规则挡住。
- 规则：**不得**用会话来源（如 `lifeos_peer` 标记）表达任何发言权限。来源只用于表达"这段协作从哪来、完成后回流给谁"。
- 依据：2026-11-07 Task 0014。反例见该任务 `cases/2026-11-07.md`：Task 0013 · M1 把"并发"这一**时序**约束写成了
  "这类会话永久只读"的**身份**约束，且只给一类会话加锁（普通会话连并发守卫都没有），
  代价是用户 5 次被拒、界面零解释，并派生 4 个连带缺陷（插话被挡、批注被禁、抽屉文案误导、回流可能串轮）。
- 机器检查：`test/session-origin.test.mjs`（并发只一个 202、在跑 409、身份五条路径）、`test/api.test.mjs`
  （空闲 202 / 在跑 409）、`test/peer-completion.test.mjs`（回流只认自己那轮）。

### 2.19 每条用户轮必须记录发起方（必须）

- 规则：每轮开跑前写一条 plain custom 条目 `lifeos_turn_origin`（五种 kind：`{kind:"user"}` / `guest` / `agent` / `batch` / `schedule`；`schedule` 是定时任务轮、**只由服务端 runner 构造**（HTTP `parseOriginInput` 不收；`parseOrigin` 缺字段 → `undefined`，不回落 user，f-97foptuixy5f · T1）），
  三条入口（HTTP / `lifeos_ask` / `lifeos_send`）与两种排队（`steer` / `followUp`）**全部覆盖**。
- 规则：读侧 `messagesOf()` 按条目顺序配对，一条 origin 只配**紧接的那一条** user 消息（用完即清）；
  找不到 origin（老会话）回落 `{kind:"user"}`，**不猜**。
- 规则：身份进模型走系统提示 `sections`，**不得**用 `custom_message`（`convertToLlm` 会把它降级成 `user` 角色，
  等于正文前多一条假消息），也不得改写消息正文（正文是用户的真实输入）。
- 依据：Task 0014 · D8′。Pi 只有 role 级身份（`pi/packages/ai/src/types.ts:564-568` 的 `UserMessage` 无 author），
  Agent↔Agent 会话里那条 user 消息会被界面当成"我说的话"。横向参考见该任务 `07-references.md` §2 / §9.2。
- 机器检查：`test/session-origin.test.mjs`（T34/T38/T39/T40/T42）、`test/assembly.test.mjs`（身份段）。

### 2.20 常驻通道必须用不占同源连接额度的传输（WebSocket）；SSE 只作显式兼容路径（必须）

- 场景：给每个页面长开一条"服务端推事件"的通道（本项目：全局事件通道 `/api/events`）。
- 规则：
  - **必须** 用 WebSocket（或同样不占 HTTP/1.1 连接额度的传输）。浏览器对同一 origin 只给 **6** 条
    HTTP/1.1 连接，而常驻通道是**每标签页一条**——用 SSE 时第 7 个请求（含静态资源、切会话的详情请求）
    永远排队，表现为"页面永久骨架"，且**重启后端不会解除**（排队在浏览器侧，不在服务端）。
  - **必须** 非 upgrade 的普通 GET 返回 **426** + `Upgrade: websocket`（照 gitea `websocket.go:32-38`），
    而不是静默降级成 SSE —— 降级会让缺陷重新出现且没人发现。
  - **必须** 保留**显式**兼容路径（本项目 `?transport=sse`），供只读脚本与排障；它不出现在正常使用路径上。
  - **必须** 帧是自描述信封 `{t, seq, d}`：`seq` 逐帧带回来（下游按基线丢弃重放，C119 的纪律不能因为换传输而失效）。
  - **必须** 心跳是**具名帧**（2.14 的同一条要求），并给过载一个"重连即可"的关闭码（1013），
    与"别再连"的语义分开。
  - **必须** 换传输**不动**投递语义：两级投递、快照优先、过载即摘除仍由 `events.ts` / `bounded-sink.ts` 决定
    （2.12）。换传输只在"怎么送到浏览器"这一层。
- 为什么：本项目实测（Task 0027 · E1/E3，`evidence/probe_sse_vs_ws.mjs`）——
  `6 标签 × 1 SSE` → 六个标签的 fetch 全部 4001–4004ms 超时；`6 标签 × 1 WS` → 全部 1–6ms。
  WebSocket 在同 host 上可开约 194 条，与 HTTP 连接池互不影响。
- 行业面（A 级）：gitea（`routers/web/websocket/websocket.go`）、mattermost（`websocket.ts`）、
  open-webui（socket.io）、Rocket.Chat（DDP）**都用 WebSocket 承载全局事件**；没有一家用 SSE 承载。
- 机器检查：`test/event-socket.test.mjs`（T28-11 426 / T28-12 快照优先 / T28-15 具名心跳 / T28-16 过载 1013）、
  `test/event-channel.test.mjs`（信封解析与退避）、`frontend/vite.config.ts` 的 `ws: true`（开发代理必须转发 upgrade）。

### 2.21 结构校验的「跳过」必须按结构事实判定，不能只按名字清单（必须）

- 场景：遍历家目录、判断"每个目录都要有 `AGENTS.md`"时，遇到不是协作层的东西——
  Task 工作区（`home/`、`repo/`）、历史形态 `worktree/`、`evidence/` 里克隆的外部仓库。
- 规则：
  - **必须** 把这类目录分成两类待遇，并写在一处：**不是协作层**（自身也不要说明文件、不进去）与
    **过程资料**（自身要说明文件、不进去）。
  - **必须** 对"不是协作层"同时查**协议保留名**（`home` / `repo` / `worktree`）与**结构事实**
    （`.git` 存在、`.lifeos-worktree.json` 存在）；**必须不** 只靠一张今天恰好凑齐的名字清单。
  - **必须** 让"协议层目录的任意深子目录"照旧要求说明文件（`specs/<主题>/`、`tools/<工具>/<部件>/`），
    **必须不** 为了省事把整类目录跳过——那样真阳性会静默消失。
  - **应该** 不为"把报错数降到 0"而放宽判定：剩下的是真漂移，要各自归属方修。
- 为什么：2026-11-19 实测（Task 0029）——跳过名单只有 `evidence|repo|home` 三个名字，且判定发生在
  查完自身说明文件之后，于是一个历史 `worktree/`（整份项目检出）贡献 195 条假错误，
  `home/` `repo/` 自身又贡献 24 条。名字清单的问题不是"少几个名字"，是**新增目录默认会被误报、
  而漏报不会有人发现**。结构事实反过来：检出就是检出，叫什么名字都是检出。
- 机器检查：`test/home-check-worktree.test.mjs`（T-B 名字任意但带 `.git` → 不报；T-C `evidence/` 缺说明 → 报、内部不递归；
  T-E 协议层深子目录缺说明 → 仍报）。

### 2.22 同一落盘形状承载两种相反语义时，写侧必须显式标注方向，读侧必须有能医存量的结构判据（必须）

- 场景：同一个 custom entry 类型被多个调用点共用，而各调用点的**语义方向相反**
  （本项目：`lifeos_peer_call` —— `lifeos_send` 派活写"目标是我的子会话"，`deliverBackReceipt` 回执写"目标是派活给我的人"）。
- 规则：
  - **必须** 让写侧带上方向的结构化字段（本项目 `direction:"back"`），**必须不** 让读侧去"从上下文推方向"——
    上下文推不出来的地方（父已删除、跨项目、父还没被扫描到时）就是错的。
  - **必须** 同时在读侧给一条**能医存量**的结构判据（本项目：一个会话的父不可能是它的子 →
    `childLinksOf(entries, { ownParentSessionId })` 丢弃指向自己父的边）。历史条目 append-only 改不掉，
    只有读侧能消掉它们。
  - **必须** 为"过滤"配一条正向对照断言（指向非父的边仍在），防止判据写成"一律丢"。
- 为什么：2026-12-08 实测（Task 0007）——coder 的主会话 `01a21597` 出现在 **architect / frontend-developer /
  reviewer 三个**列表里，且因为"父的父是我"触发环保护、没被挂父，呈现为**顶层行**（看起来像幽灵会话）。
  三个列表各自都是同一条错边（回执被当子边）。修前/修后按真实数据逐条核对：
  `architect 24→23 行`、`frontend-developer 38→37`、`reviewer 14→13`，而 coder 自己 `76 行 / 22 条跨 Agent 子行`不变
  （合法的向下边一条没少）。
- 机器检查：`test/child-link.test.mjs`（C-8 结构 / C-9 方向 / C-10 正向对照）、
  `test/session-rows-subtree.test.mjs`（S-13 存量 / S-14 正向对照 / S-15 方向）、
  `test/send-contract.test.mjs`（B-2：真实回执链落盘带 `direction:"back"`，且读侧不产生子边）。

> 改号记录（2026-12-10 · Task 0013）：这三条**同一天撞过号**，重排已定——
> 跨树比较 = **2.23**（不动）；并发串行 = **2.24**（原写在 2.23）；跨 Agent owner 参数 = **2.25**（仓库模板里原写在 2.23）。
> 历史文档（案例 / 日志 / 收尾）里写「2.23」的按内容对号，不再逐个改历史。

### 2.23 跨版本 / 跨树比较的判据必须按语义规范化后比较，并为每条误伤路径写活性能红的测试（必须）

- 场景：拿两份东西比「变没变」的判据——合并护栏（比较 `merge-base` 与分支两棵树）、迁移校验、幂等检查。
- 规则：
  - **必须** 先规范化再比：只比较**语义上属于同一件事**的那部分（本项目：`agent.json` 的 `tools.granted`/
    `denied` → 字符串、trim、去空、去重、排序），**必须不** 按原文/键顺序/缩进比较。
  - **必须** 把「新增」「删除」单独建模（新增没有基线那一版、删除没有分支那一版），并回答「带内容才算变、
    还是只要出现就算变」——留白就是盲区。
  - **必须** 为每条**误伤路径**（只改其它字段、只改格式/顺序）写一条「应该放行」的测试，并对其做一次
    **变异活性**：把判据改成「变过就拦」，该测试必须红。只验证「现在绿」的误伤用例，在判据写错时会安静地放过一切。
  - **必须** 让失败信息可行动：哪个对象、哪个字段从什么变成什么、下一步怎么办（本条同时受 2.9 约束）。
- 为什么：2026-12-09 · Task 0003（合并护栏）——按原文/顺序比会把「只换 `granted` 顺序」判成权限变更；
  「文件变过就拦」会把只改 `description` 的合并挡住。两条都靠变异实测抓出来（案例 C-0003-01）。
- 机器检查：`test/task-merge-guard.test.mjs` MG-01…08（MG-02 / MG-03 是误伤路径，活性见该 Task 的 `log.md`）。

### 2.24 同一个仓上的并发写必须按仓串行；配置类写入先读后写；失败原因必须带原话（必须）

- 场景：任何会在**同一个 git 仓**上并发执行写命令的流程（建工作区、存档、批量提交、身份配置）。
- 规则：
  - **必须** 按仓路径（`realpath`，取不到用 `resolve`）串行：进程内 promise-chain，键 = 仓路径；
    不同仓不排队。只保证同一进程内（Life OS 只有一个后端进程）；跨进程锁另立任务，不在单点修补里顺手做。
  - **必须** 配置类写入先读后写：`extensions.worktreeConfig` 已是 true 就**不写**——
    “幂等”是**结果**幂等，过程仍要拿 `.git/config.lock`，并发时照样失败。
  - **必须** 失败原因带子进程的原生 stderr（优先 `error.stderr`；没有再取 `error.message` 前 300 字符，保留换行），
    不得只剩 `Command failed: …` 一行。
  - **必须** 失败既进回执（给当时的人下一步）也进运行日志（给事后排障）；日志的 string 字段有 200 字符上限时
    （`logging.ts` 的 `sanitize` 会整条丢弃超长值），写侧**显式截断**，不得让原因被日志吞掉。
- 为什么：2026-12-09 G1 —— 并行建两条 Task，其中一条回执带 ⚠、原因只有 `Command failed: …`；
  根因是两路同时写仓公共配置撞 `.git/config.lock`（8 路并发直接调身份写入复现 3/160）。
  存档路径同理：去掉串行化后 8 路并发建 Task 立刻撞 `.git/index.lock`（`主区存档未完成`）。
- 依据：案例 C168；`test/worktree-create-serial.test.mjs`（WT-01…05）；
  `src/task-worktree.ts` 的 `withRepoLock`、`src/worktree-identity.ts` 的 `failureDetailOf`。
### 2.25 按调用者身份定位对象的工具，跨 Agent 时 owner 必须是显式可选参数（必须）

- 场景：一个工具（或一族工具）定位的对象属于「某个 Agent」——检视、合并、挂会话、建 Task 都属这一类。
- 规则：
  - **必须** 把 owner 做成**显式的可选参数**，缺省 = 调用者自己；语义与既有同形工具一致
    （本项目 `agentId`：`lifeos_merge` 先有，`lifeos_review_*` 照它写——同一件事只有一种写法）。
  - **必须** 把参数加在**唯一那份参数形状**上（本项目 `reviewTaskLocator()`），六个工具同时获得；
    **必须不** 逐个调用点各加一遍——那样下一次新增同族工具就会漏一个。
  - **必须** 让报错与返回值都指向**目标** owner（`No task … in <目标 agent>/<project>`、
    `details.task = {agentId, projectId, featureId, taskId}`）；说调用者会把排查方向拉反——
    “我这儿明明没有这条”是真的，但被找的那条在别人名下。
  - **必须不** 因为跨 Agent 加新的权限判据：工具可用性就是唯一的闸（Task 0072）；跨 Agent 检视/合并是协作常态。
- 为什么：能力在**定位层**存在 ≠ **调用链**把口子开了。本项目实测三次同一形态：
  Task 0059（`locateTaskDir` 支持 featureId，review 六工具没传）、Task 0074（`setSessionTask` 有了 featureId，唯一调用方没传）、
  Task 0060（六工具共用 `resolveReviewTask`，恒用 `ctx.agentId` → reviewer 看不到 coder 的 Task，architect 的 P7 只能改用只读 git）。
- 机器检查：`test/review-cross-agent.test.mjs`（RA-1…RA-7：跨 Agent 成功 / 缺省不变 / 同号消歧 / 报错点名目标 /
  权限不放宽 / 六工具同一形状）。

### 2.26 判据复用为批量过滤时必须用谓词工厂，SQL 条数不得随集合大小增长（必须）

- 场景：一个**单资源判据**（每次调用要查库，如 `canSeeRoom` → `isMember` + `ensureOwnerUser`）要被列表/批量路径复用（列表过滤、批量授权）。
- 规则：
  1. 批量形态**必须**用谓词工厂：`filter = makeFilter(principal)`，把"每次都要解析的坐标"（owner id、principalKey 等身份解析）在工厂里**算一次**（闭包捕获），逐项判定只用调用方**已批查**的关联数据（如列表聚合里已查的 `item.members`）；
  2. 同一判据的两形态（单资源 DB 形态 / 批量内存形态）**必须**放在同一个文件、注释互指、共用底层判定内部函数 —— "一处实现"指判据语义一处，不拒绝形态两种；
  3. 列表端点的 prepare 条数**必须不**随集合大小增长，**必须**用 prepare 计数器断言锁住（"N 项与 M 项取等 + 固定上界"两断言，先例 `test/rooms-list-aggregate.test.mjs` 验收 2）。
- 为什么：0032（案例 C433）把 `canSeeRoom` 逐项搬进 GET /api/rooms 的过滤，3 房 9 条 prepare（逐房 `isMember` + 每次解析 owner 的 `ensureOwnerUser`），撞上既有门禁上界 8；若无该门禁，#110a 建立的「SQL 条数不随房间数增长」性能预算被**静默**破坏。
- 先例：`src/authorize/room.ts` 的 `canSeeRoom`（单资源）+ `roomVisibleFilter`（列表）。
- 检查方式：临时把 `db.prepare` 包一层计数器打出 SQL 明细（定位每条语句归属）；列表测试里保留"条数取等 + 上界"断言。

### 2.27 判据按 id 查表前，必须先核主体全集（每种 principal 存在哪张表）（必须）

- 场景：身份相关的判据、显示名/作者名解析按 id 查"user 行"。
- 规则：
  1. 写查表语句前**必须**先列主体全集：owner/external user 在 `users`、guest 在 `guest_users`（id `gu-*`，见 `src/guest/users.ts`）、agent 在 `agent.json`、本机主人是 `anonymous-local`（无行，走 owner 判定）；
  2. 按 id 查 user 信息的语句**必须**覆盖它可能收到的全部 id 种类 —— 主表查不到的 id **必须**对候选表补一次批查（SQL 条数不随数量增长，2.26 同款纪律），**必须不**逐 id 循环查；
  3. 全部解析不到时**必须**回落裸 id 并可追溯（调用方已有的回落约定），**必须不**编造默认值。
- 为什么：0032（案例 C434）之前 `memberDisplayNamesOf` 只查 `users`，guest 成员的显示名/@ 解析回落 `gu-...` 裸 id；R1 成员表只有 owner+agent 时缺口不可见，R2-1 手工插 guest 成员行后才暴露 —— **不报错、静默降级**，直到用户看见乱码才知。
- 先例：`src/rooms/store.ts` 的 `memberDisplayNamesOf`（users 查不到 → 批查 `guest_users` 补进同一判定核心 `userDisplayNameOfRow`，判定一处）。
- 检查方式：测试给每种主体各插一行并断言解析结果（先例 route-matrix「R2-1 可见性」断言 guest 成员 `displayName === "甲"`）。

### 2.28 过滤类默认行为必须在取数入口内收敛，不依赖调用方记得传参（必须）

- 场景：一个取数入口有「必须排除某类会话/行」的纪律（房间、访客、草稿…），排除集合靠参数注入。
- 规则：
  1. **必须**把「默认取集合」收敛在取数入口内部（如 `loadProjectRows` 全量分支
     `options.guestOwnedSessionIds ?? guestOwnedSessionIds()`），调用点传 `{}` 也安全；
     显式传参只留「覆盖」一个用途。
  2. **必须不**靠「每个调用方记得传」维持排除纪律——可选参数 + 内部调用点硬编码 `{}`
     是静默泄漏的标准形态（R2.2-136 实测：`sessionsByTask()` 漏传，访客会话泄进 Task 分组树）。
  3. 集合函数与取数入口有依赖方向冲突时（反向 import 成环），**应该**把集合函数抽到
     只依赖存储层的小模块（箭头不相交），**不应该**为此引入模块级可变状态（provider 注入）
     或明知故犯的循环 import（先例：`src/guest/session-ids.ts`，R2.2-136 变体 D）。
  4. 改动后**必须**验证边界三类消费者不变：显式传参者、`ids` 精确取分支、事实层裸扫描；
     **必须**用阴性对照证明断言活性（摘掉数据源，泄漏必须复现；testing 2.15）。
- 检查方式：`grep -rn "<集合函数>" src/` 定义唯一；新测试含「默认调用 + 阴性对照」两条；
  摘掉默认取的行为级测试必须红。

## 2.29 连接类资源：先接管失败路径，再做任何 await；顺序由源码级断言守住（必须）

**本质**：对一条连接（ws / SSE / 子进程），“对端消失”随时可能发生。清理只能由 close / error / abort
触发——**在它被注册之前出现的每一个 await 都是一个黑洞**：窗口里断开，`finishedPromise` 永不 resolve，
`finally` 不执行，总线订阅与 sink 都不回收（生产症状：连接计数虚高、内存不回收、重启才清）。
注释拦不住后来的人：本项目实测 `serve()` 的纪律注释从 2026-11-18 就写着，2026-12 仍被
`await pruneSessionViewsOnce()` 插到了监听注册之前（Task 0071，T28-19 偶发“残留 1 条订阅”）。

- **必须**：`ws.on("close")` / `ws.on("error")`（SSE 是 `stream.onAbort` + `c.req.raw.signal` 的 abort）
  写在该函数的**第一个 `await` 之前**；清理所需的句柄（bus / ping）可以晚建，`finally` 用可选清理。
- **必须**：把这条顺序写成**源码级断言**（结构测试：第一个 `await` 之前必须已出现监听注册；
  读源码前先剥注释再找 `await`），而不是靠注释或 code review 记忆。
  - 实例：`test/event-socket.test.mjs` T28-20（ws）、`test/sse-endpoint.test.mjs` T43-19（SSE）。
- **必须**：注册前就已断开/已 abort 的边界也要判一次（`ws.readyState !== OPEN` / `signal.aborted`），
  否则“零 await 但已断”的路径会漏掉收尾。
- **必须**：异步资源建立（prune / 预热 / 落盘）放在监听之后、快照之前——既保住“prune 先于快照”的语义，
  又不把窗口暴露给对端。
- 为什么（框架事实，A 级）：Hono `StreamingApi.write()` **吞掉写错误**（`hono/dist/utils/stream.js` 的 `write` 有 `catch {}`），
  所以 SSE 在 abort 之后 `writeSSE` 也不抛；`AbortSignal` **只触发一次**，`StreamingApi.abort()` 有
  `if (!this.aborted)` 幂等闸——晚注册的 abort 监听永远收不到。两条叠起来 = 挂死而不是抛错。
- 检查方式：`grep -n "await" src/event-socket.ts` 与监听注册的行号对比（结构测试同源）；
  变异（把任一 await 挪到监听之前）→ 结构测试必红；负载下行为用例偶发红（T28-19 实测 1/20，修复后 50/50 绿）。

## 2.y 收紧安全判据时必须同时验证被约束方的正向能力（必须）

**本质**：安全判据是双向的——它既要“拦住不该做的”，也要“不拦住该做的”。
只测前者时，**收紧**会把合法能力一起削掉而全部测试依然绿。

- **必须**：改动一条权限/白名单/沙箱规则的**同一提交**里，同时给
  “该主体能做 X”（正向，一条）与“别的不能做 X”（反向，一条）各一个用例；
  只有反向用例的改动**不算完成**。
- **必须**：当规则是“主体相关”时（owner / agent / guest / none），
  **每一种会出现在生产的主体形态都要有一条正向断言**——
  同一会话在不同轮型下主体不同（用户对话轮 = owner，派活轮 = agent），
  只测一种形态会漏掉另一半（实测：`agents/<id>` 只在 agent 分支里 push，
  owner 轮的 Agent 写不了自己的工作区，四个 Agent 全 EPERM，0088）。
- **必须**：写面/读面的可访问路径**从一个派生函数产生**（例：`ruleWriteRootsOf`），
  **不得**在分支里各自手写一条清单——两处清单就是两份判据，必然漂移。
- **应该**：配一个**正向自检**（doctor / 装配期探测）把“每种主体形态下都能访问该路径”
  变成可重复执行的检查；它不跑命令、不需重启，能在这类回归合并前就报出来
  （例：doctor D8）。
- 检查方式：`git show --stat` 里规则文件与“正向用例”同现；
  `grep -rn "subject.kind" <规则文件>` 的每个分支都能指到一条正向用例。

## 2.z "落在哪里"的判据必须连来源一起暴露（必须）

**本质**：cwd / 写根 / 工具根这类“这一轮到底在哪个目录”的值，一旦有多级回落，
**只看值看不出它是不是回落出来的**——定位时会把“未被采用的值”当事实（C527）。

- **必须**：解析函数的输出带 **source**（例：`task-worktree` / `project` / `session-header` / `process-fallback`），
  并在会话信息或 doctor 里可见；**落到最后一级必须 warn**。
- **必须**：多级回落的顺序按“越权威越前”：Task 工作区 → 项目身份 → 会话头 → 回落。
  把“会话头里当时用过的目录”排在项目身份前，会让旧会话盖过项目当前路径。
- **必须**：判“有没有工作区”看**能力**（`repo/` / `home/` 真的存在），不看上游标识（“有 taskId”不等于“有工作区”：
  默认 Task 只有骨架）。
- 检查方式：grep 解析函数的返回类型里有 `source`；测试中断言 source 的每个枚举值至少一次；
  把最后一级的 source 改掉/去掉 → 对应用例必红（活性）。

## 2.aa 授权判据的输入必须分方向：放行方向的输入在信任边界内，收紧方向的才可以读边界外（必须）

**本质**：一个“允许 / 拒绝”的判据有两类输入。**放行方向**的输入（它为真才允许）决定了被守卫方最多能拿到什么权利——
这种输入如果落在被守卫方能改的位置上，守卫就成了“请对方自己签字”。**收紧方向**的输入（它为真则拒绝）只会让结论更严，
被守卫方最多能让自己少一项权利，换不到新权利，所以可以从边界外读。

- **必须**：授权与自检里“为真才放行”的条件，只读**进程内的代码与常量**（声明表、结构化判据）；
  不读 git 的忽略表（`.gitignore` 之外的三个来源全在 Agent 可写位置）、本地 git 配置、环境里对方能改写的文件。
- **必须**：确实要读边界外的事实时，把它放在**收紧方向**（例：目标在主区索引里 → 拒），并在注释里写明“这是收紧方向的输入”。
- **必须**：收紧方向的输入**取不到**时按最严处理（不放行）并留痕，不得当成“没有”——`catch` 成空集等于把收紧静默翻成放行
  （交叉核对 #3：`git ls-files` 失败被当空集 → 判据 ④ 全部放行；`test/authorize-static.test.mjs` A6）。
- **必须**：从一个判据**派生**另一个执行层的权限集时用**白名单**（默认不收），并给白名单逐条配机器判据——按“表里给了 rw”自动派生，
  会让没被忽略的文档区也变成可写面；而且表里的 `rw` 说的是**特权通道**（接口 / 专用工具）能做什么，不等于任一执行层都能直写。
  （2026-12-23 交叉核对 D1 与架构师裁决：owner 多出 `users`、`memory` 两处；同文件 W3 / W6 / A5，案例 C554）。
- **必须**：路径类判据用**真实落点**（`realpath.native` 解析后的位置），不用调用方给的字符串——符号链接、大小写 / 归一化变体
  都会让“字符串在可写区里、落点不在”；解析不了（悬空的符号链接等）按拒处理（`src/real-path.ts`；同文件 R1–R4）。
- **必须**：**只为改善错误信息的检查，放在“判定已经确定”之后**（通常是拒绝分支里），并用“理由里是否真含规则标识”作闸；
  放在判据之前会把“理由变好”悄悄变成“判定变严”——尤其主体是 `none` 这类有兑底拒的情形（2026-12-23 实例：一条改理由的检查提前到 docRoot 判据前，主体 `none` 的 F-1/F-5 直接红；案例 C555）。
- **必须**：验“没回退”时跑**全量**；只跑被改模块的测试文件全绿不算（上例里两个真回归都在另一个测试文件里）。
- **必须**：给这类判据配**结构测试**——判据路径的代码里不得出现被禁的输入来源（测纪律，不是测行为）；
  去注释要用语言自己的解析器，并配一条测量通道自检（手写 stripper 会被正则字面量里的引号带偏）。
- **应该**：同一类“拿对方可改的事实当判据”的用点全仓扫一遍再修（同病不单点修），逐处定性：同病 / 同病 / 已核无影响。
- 检查方式：`test/authorize-static.test.mjs` 的 S 组；把被禁来源加回判据 → 结构测试与攻击复现同时必红（活性）。
  （依据：reviewer 2026-12-22 实测一条 `core.excludesFile` 翻转写守卫判据 ④；coder 0007；案例 C552）

## 2.ab 入口路径：一条入口解析、所有通道共用（必须）

**本质**：判据再严，只要入口没把路径解析到**同一个落点**，等于没解析。同一个“读 / 写某个文件”有多个入口
（`write`/`edit` 的 `path`、bash 的写目标与读 token、`read/grep/find/ls` 的 `path`、`/api/fs` 的 `path`），
**每个入口的规范化不一样**：Pi 的 `resolveToCwd` 会**词法折叠 `..`**（`normalizePath`：剥 `@`、`file://` → 路径、
`~` → OS home、Unicode 空白，再 `path.resolve`）；shell token 不折、不剥 `@`；node fs 只 `resolve`。
守卫拿“原始串 + 未折叠串的 realpath”去判，执行者拿“执行者自己规范化后的串”打开，错位一步就判过 ≠ 落到那
（2026-12-23 reviewer 0003 的 D1–D5：`a/../b` 双软链、`@leak` 字面文件、canonical 路径 + 未规范化 home、`/api/fs` 软链、裸名 `.netrc`）。

- **必须**：入口路径只经 `src/entry-path.ts` 解析，且**按执行者分语义**（`semantics` **必填、无默认值**）：
  `piLandingPathOf`（Pi 的 `resolveToCwd`，词法折 `..`）/ `shellLandingPathOf`（不剥 `@`、不认 `file://`、不折 `..`）/
  `resolveLocalEntry`（node fs 的 `resolve`）。`real` 必须是**执行者 landing 的 `realpath.native`**，不是原始串的。
  缺省 / `undefined` 的 `semantics` 一律 **fail-closed**——“猜执行者”就是 D1/D2 的根因（N2）。
- **必须**：**不得把一套语义套到另一入口上**：把 Pi 的 `@` 剥离用到 shell token，会让字面文件 `@leak` 被当成 `/leak`（D2）。
- **必须**：判据函数收**品牌类型** `RealPath`（只有 `realPathOf` 能产出），不接原始字符串：
  入口漏解析是编译错误，不靠约定（`decideWrite` / `decideWriteEntry`）。
- **必须**：读和写走**同一条边界**（同一 `PATH_RULES`、同一 `decideEntryPath`）；两遍都判、取严：
  real 那遍配 real 基准（home / OS home 先 realpath）；display 那遍配**与 display 同形的基准**（原样 home / OS home）。
  **不得**用“real 那遍兜住了”降级 display 那遍（N4）；**不因 `display===real` 跳过第二遍**；real 先判（带得出 rule id），display 后判。
- **必须**：`/api/fs` 这类 guest 可达的外部路径入口也必须走同一解析（含真实落点与真实根）：只在工具侧收口不算。
- **必须**：bash 侧用**一个命令状态机**（`src/command-walk.ts`）：按执行顺序维护
  `{logicalPwd, physicalCwd, oldPwd, dirStack, createdDirs, createdLinks}`；`cd` 参数与 `..` 按 logicalPwd 词法折叠、
  相对 token 按 physicalCwd；`cd` 失败 PWD 不变；`mkdir`（含 `-p`）建出的目录可被后续 `cd` 认（M1）；
  `pushd`/`popd`/`cd -` 同款更新（M2）；同命令 `ln -s` 跟踪；`git -C` / 递归脚本按 physical cwd（N1）。
  工作区挂载点是软链时只认“指向本 Task 的注册工作区”；**裸名 token 也判**（`cd ~ && cat .netrc`）。
- **必须**：**认不出来且会改变状态的构造一律 fail-closed**（默认从“不认识当没发生”翻转）：子 shell、命令替换/反引号、
  `eval`/`source`/`.`/`exec`、`cd`/`pushd` 到变量展开目标、控制结构、管道里的 `cd`。
  不改变状态的普通命令（`ls`/`echo`/`grep`）照常放行；`mkdir d && cd d && 写自己工作区` 必须允许（正对照）。
- **必须**：读/写守卫只消费状态机的 `read`/`write`/`git-write` 事件，**不得各自解析命令**；
  结构测试锁“状态字段只在 command-walk.ts 更新”。
- **应该**：记住 bash 侧判据的定位（用户 2026-12-23 拍板）——它是**廉价的第一道筛选，不是边界**（边界是进程层沙箱）；
  **正常场景挡得住即可**，不为“专门想办法绕”的构造扩大解析器（未知名包装词 / `&` 后台 / `CDPATH` / `cd ~user` /
  `xargs` / `find -exec` / glob 展开均不追，登记 todo 即可）。
- **必须**：给入口配结构测试——`@` / `file://` / `fileURLToPath` / Unicode 空白归一 / `realpath` 只允许出现在解析模块；
  扫描必须**递归**覆盖 `src/**/*.ts`（只扫顶层会漏子目录：N3 在 `src/authorize/path.ts` 注入仍全绿），
  并对“注入必红”写自测；**所有“把外部串变成文件操作”的模块**（含 `fs.ts`）都要导入口解析；
  所有 `decideWrite(` 调用点只能是定义 + 入口函数。
- **应该**：新增一个“按路径做事”的工具或通道时，先回答：它的路径参数归哪种执行者语义？经不经 `entry-path.ts`？
  不经过就补，再写判据。
- 检查方式：`test/path-bypass.test.mjs` 的 P1–P7 + D1–D5 + T1–T4 + N1/N2/N4 与 S1–S4；reviewer 的 `repro-*.mjs` 与 `recheck-*.mjs` 改前红 → 改后绿。
  （依据：reviewer 2026-12-22/23 的两次实测；coder 0007/0008）


