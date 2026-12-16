# 定时模块的数据层（`src/schedules.ts`）

> 角色：架构　类型：设计　状态：**已实现（T2，2026-12-16）**
>
> 实现：`src/schedules.ts`（基线 `main @ 26a8f84` 之后新增）· 测试：`test/schedules.test.mjs`（17 条）。
> 设计规格：`projects/lifeos/features/f-97foptuixy5f/docs/14-定时模块设计-v10.md` §2 / §3 / §6。
> 本文只写**现在事实**：数据在哪、形状是什么、谁写谁读、哪些语义已经锁在测试里。执行器（tick/deliver/settle，T4）见 §7；8 个工具（T5）见 §8。

## 1 落盘位置

```
~/.lifeos/state/schedules/
├─ AGENTS.md                                 # 目录说明（首次写时 wx 创建，不覆盖）
└─ <agentId>/
   ├─ <id>.json                              # 一个调度一个定义文件
   └─ runs/<id>/YYYY-MM.jsonl                # 运行记录，逐行追加、按月分文件
```

- `id = <projectId>--<featureId>--<taskId>--<itemId>`（与 `task.md` 归属行同构）。Task ID 只在 `{agentId, projectId, featureId}` 内唯一，短格式 `0007--S1` 会让两个 feature 的同号 Task 覆盖同一个文件。
- 每个片段过 `src/safe-segment.ts` 的 `isSafeSegment`；`writeSchedule` 强制 `id === scheduleIdOf(task, itemId)`。
- **进程内 Map 是唯一写入口**：`Map<agentId\0id, Schedule>`（`src/schedules.ts:131` 的 `scheduleKeyOf`）。第一次使用时读一次盘，之后内存为权威；`writeSchedule` 同时改 Map 与原子落盘（`writeTextAtomic`）。key 带 `agentId`——两个 Agent 可以有同名 id。

## 2 形状（照 `docs/14` §2，不加字段）

| 类型 | 位置 | 关键字段 |
|---|---|---|
| `Schedule` | `src/schedules.ts:50` | `schemaVersion:1` · `id` · `agentId` · `task{projectId,featureId,taskId}` · `itemId` · `title?` · `session{pinned|new}` · `trigger` · `catchUp:"none"｜"latest"` · `paused` · `seq` · `nextRunAt` · `createdBy` · `createdAt/updatedAt` |
| `Run` | `:95` | `seq` · `seqTo?`（仅 missed 聚合行）· `plannedAt` · `firedAt`（**每行都有**）· `state`（9 值）· `dueReason?` · `turnId?` · `endedAt?` · `error?` · `count?`（仅 missed）· `before?/after?`（仅 config_changed） |
| `RunState` | `:75-87` | `dispatched` / `completed` / `failed` / `aborted` / `failed_launch` / `missed` / `coalesced` / `cancelled` / `config_changed` |

**时间归一**：所有持久时间字段写边界一律 `toISOString()`（`writeSchedule`/`appendRun` 就地归一，`+08:00` 会变成 Z）；**所有比较用 `Date.parse`**，不做字符串比较。

## 3 函数（`src/schedules.ts`）

| 函数 | 行 | 语义 |
|---|---|---|
| `listSchedules(agentId?)` | `:239` | Map 里的定义（**同一个对象**，按 agentId+id 排序） |
| `readSchedule(agentId, id)` | `:245` | 懒加载后读 Map |
| `cachedSchedule(agentId, id)` | `:234` | 同步读 Map（settle 用；调用方保证已 `loadSchedules`） |
| `writeSchedule(schedule)` | `:251` | 校验 → 归一 → Map + 原子落盘（同 key 串行） |
| `removeSchedule(agentId, id)` | `:268` | 删定义、**保留 runs**；返回是否删到 |
| `appendRun(schedule, run)` | `:298` | 逐行追加；月份 = `plannedAt` 的 `YYYY-MM`；同调度串行 |
| `readRuns(schedule, {month?, limit?})` | `:318` | 默认磁盘上**最新 2 个月份文件**；坏行逐行跳过；返回追加顺序 |
| `foldRuns(runs)` | `:369` | 同 seq 取**最后一行**，按 seq 升序 |
| `fireCountOf(folded)` | `:377` | 终态 ∈ {completed,failed,aborted,failed_launch} 的 distinct seq 数 |
| `consecutiveFailuresOf(folded)` | `:389` | 从最新 run 往前数：`failed` +1；`completed`/`aborted` 中断；其余跳过（含 `failed_launch`） |
| `backoffMinutes(fails)` | `:403` | `min(2·2^(fails-1), 60)`；`fails≤0 → 0` |
| `nextAfter(trigger, from, now)` | `:552` | **严格 > max(now, from)**；once 过点 → null |
| `lastPlannedAtOrBefore(trigger, from, now)` | `:586` | `[from, now]` 内**最大**计划时刻 |
| `countPlanned(trigger, from, to)` | `:620` | `[from, to]` 含首尾的计划时刻个数 |

**签名偏差（B 类，待架构师确认）**：`countPlanned` 比任务书多一个 `trigger`——没有周期数不出"跨 3 个周期 = 4"。

## 4 时间语义（锁在测试 T2-1..T2-7）

| 触发 | 计划时刻 | 已实测/断言 |
|---|---|---|
| `once` | `at` 单点 | 过了 → `nextAfter` null、`lastPlannedAtOrBefore` 仍能取到（≤ now） |
| `every` | `anchorAt + k·everyMs`，**从锚点算** | 每次 `now = 计划 + 7 分钟` 推进 10 次，误差 **0**（改成 `now + everyMs` 会漂移） |
| `calendar` | 每个**本地日期**最多一个时刻 | 春拨 `America/New_York` 2026-03-08 02:30 → 0 解，跳到 03-09；秋回 2026-11-01 01:30 → 2 解取**最早**（05:30Z），当天只触发一次；`Asia/Shanghai` 09:00 → 01:00Z |

- 反解算法：目标墙上读数当 UTC 得近似值，±26h **UTC 整点粗扫** + 窗口内**逐分钟精扫**，取墙上读数相等的全部 UTC 时刻（0/1/2 个解）。formatter 按时区缓存；只在 create / 推进时算一次。
- 非法输入（坏时区 / `week` 缺 `on` / `at` 不是 `HH:mm`）→ 返回 `null`，不猜默认时区。

## 5 运行记录的语义

- **月份按 `plannedAt`**：同一条 seq 的 `dispatched` 行与终态行必须在同一个文件，否则「最近 2 个月」的默认读法会把一条 seq 的两半分开、`foldRuns` 取不到最后一行。
- `foldRuns` 取最后一行：settle 的终态行晚于 tick 写的 `dispatched` 行。
- `fireCountOf` 不算 `coalesced`/`missed`/`cancelled`/`config_changed`。
- `consecutiveFailuresOf`（架构 2026-12-16 两轮确认）：**只有「跑完了」才重置**——`failed` → +1；`completed`/`aborted` → 中断（重置）；「没跑成」一律**跳过**（既不 +1 也不重置）：`failed_launch`（没跑起来，重置 = 每次启动都崩的任务永远不暂停）、`missed`、`coalesced`、`cancelled`（删队列项/删调度不是结局）、`config_changed`（**尤其不该重置**：用户改配置往往正因任务在失败，改一次就清零等于坏任务永不暂停）、`dispatched`（不是终态，fold 后同 seq 还会被后一行覆盖）。

## 6 边界与注意（给 T3/T4）

- `readRuns` 默认窗口 = 磁盘上最新 2 个月份文件。启动对账（T3 的 ⓪）按设计也用默认读法；若要覆盖更久，传 `month` 逐月读。
- **`config_changed` 行必须新开 seq**（不能复用已有 seq）：`foldRuns` 同 seq 取最后一行，复用会覆盖那条 run 的状态、让 `fireCount` 少算、也会掩盖 `dispatched` 残留。已登记项目 todo。
- T3 追加终态行时必须**带上 `plannedAt`/`firedAt`**（`Run` 的落盘形状是必填；settle 从 dispatched 行取）。§5 的示例只写了 `{seq, state, endedAt, turnId}`，实现按 §2 收紧。
- 定义文件坏 / 文件名与内部 `id`/`agentId` 不一致 → `loadSchedules` 跳过并 `log.warn`；runs 的坏行逐行跳过并 warn。一条坏数据不拖垮整轮 tick。

## 7 执行器（T4 · `src/schedule-runner.ts`）

> 实现：`src/schedule-runner.ts` + 接缝 `src/schedule-settle.ts`（终态写入注入）+ `src/schedule-fire.ts`（手动触发，T5 的文件）；测试 `test/schedule-runner.test.mjs`（22 条）。

### 7.1 tick（60s 自排，`startScheduleRunner` 由 `main.ts` 一行启动；`LIFEOS_SCHEDULE_RUNNER=off` 时不启动）

| 段 | 时机 | 动作 | 位置 |
|---|---|---|---|
| ① 冻结闸 | 每轮开头 | `isFrozen()` → 整轮跳过，不记账不推进（N11） | `tickBody` :170 |
| ② 对账 | 仅首轮 | fold 后**所有** `dispatched` 行，`firedAt < PROCESS_STARTED_AT`：**先看队列**——仍有本调度**本 seq** 的未发项 → 不记（兜底会投递）；否则才 `failed_launch("进程中断")` | `reconcileInterrupted` :227 |
| ③ 到期 | 每条 due | `dueAt = 最后一个 ≤ now 的计划时刻` → catchUp → coalesced → `fireDue` | `handleDue` :255 |
| ④ 落盘 | 每轮 | `lastTickAt` → `state/schedules/.runner.json`（停摆检测基准） | `saveRunnerLastTick` |
| ⑤ 兜底 | 每轮 | 扫盘（`listQueueOwners`）；**队首**是定时项且会话空闲 → `resumeQueue`；**`sent === false`**（不是 `!ok`——`resumeQueue` 只回 `session_running` 或 `{ok,sent}`）→ 撤项 + 暂停 + 通知；`!ok`（竞态）与 `isFrozen()`（重启中）都下个 tick 再看 | `sweepQueueBackstop` :576 |

tick 与手动触发共用一把串行闸（`withTickGate`）——并发触发串行处理，不会两条投递同时判同一批调度。

### 7.2 两条实现级事实（容易改错）

1. **推进 `nextRunAt` 在投递之前**：`dispatchToSession` 不等整轮结束，失败结算可能先于 tick 写盘；先推进后，`settleTurn` 的 `min(现有, now+backoff)` 才有效（`fireDue` :330）。
2. **终态行保留 `plannedAt`/`firedAt`**（取同 seq 的 `dispatched` 行），结束时刻写 `endedAt`：`foldRuns` 同 seq 取最后一行，不保留就把“何时下发”覆成“何时结算”了。

### 7.3 九个状态的写者（一条一处）

| 状态 | 谁在什么时机写 | 位置 |
|---|---|---|
| `dispatched` | tick 到期 / 手动触发，**投递前** | `fireDue` :330 |
| `completed` / `aborted` / `failed` | 回合 finally（`ending` 三条路） | `agent-host.ts` :1688 → `settleTurn` :657 |
| `failed_launch` | ①首轮对账 ②`deliver` 的 terminal（`session_not_found` / `cross_project` / `agent_archived` / `agent_not_found` 会同时暂停并通知）③`runTurn` 回报 `{ok:false}`（会话/队列下发）④队列单条下发失败/抛错 | `reconcileInterrupted` / `terminal` / `session-dispatch.ts:156` / `agent-host.ts:3008,3059` / `queue-dispatch.ts:151,185` |
| `missed` | tick 补账（none 整段 / latest 前面几个）+ 手动触发到期时补前面几个 | `handleDue` :268/:287 |
| `coalesced` | tick 到期且队列**任意位置**已有本调度的未下发项 | `handleDue` :299 |
| `cancelled` | `removeQueued` 删掉定时项（用户删 / delete / update 改 session 都走它） | `session-queue.ts:368` |
| （队列消费） | 已入队的唤醒又赶上 Agent 归档 → 队列下发器记 `failed_launch(agent_archived)` + 暂停 + 通知，返回 `dropped`（不恢复不重试、不起轮） | `agent-host.ts:3008` / `queue-dispatch.ts:151` |
| `config_changed` | `lifeos_schedule_update`（T5） | — |

`sessionMeta.activeTaskId` 与会话列表**不**按 origin 读（仍读指针）；按 origin 的只有四处：`getParts`、写守卫 `getTaskId`/`getFeatureId`、`customTools.taskId`（`agent-host.ts` :317/:352/:360/:402）。

### 7.4 手动触发（`lifeos_schedule_run`）

- 契约在 `src/schedule-fire.ts`：`fireManualSchedule({agentId, scheduleId})`；未注册（runner 未启动）→ `schedule_runner_not_running`，不伪造执行。
- runner 侧 `fireNow`：与 tick 共用串行闸；**到期**按 tick 同一条 due 路径（含补 missed）并推进；**未到期**只多发一条（`plannedAt = now`）且**不推进**。不判 `coalesced`（显式意图）。

### 7.5 边界

- **跨 project 的调度 P1 不支持**（架构 2026-12-16 裁决）：`create` 侧由工具拒绝；runner 侧运行期兜底（`crossProjectOf` → `failed_launch(cross_project)` + 暂停 + 通知）。
- **Agent 被归档 / 不存在**：`deliver` 先判 `readAgent().archivedAt`（读不到也算不可用）→ `failed_launch(agent_archived / agent_not_found)` + 暂停 + 通知（N4）。
- 暂停通知用 `NoticeKind = "turn_error"`（不新增第五种）。
- 一次运行超过间隔 = 背靠背（不堆积），与 v10 §12 一致。

## 8 8 个工具（T5，2026-12-16 落地）

实现：`src/agent-tools.ts`（工具定义 + 共用的操作函数）· 测试：`test/schedule-tools.test.mjs`（21 条）。

| 工具 | 作用 | 关键事实 |
|---|---|---|
| `lifeos_schedule_create` | 给某个 Task 的 itemId 挂上时间 | `task` 缺省当前 scope、`session` 缺省当前会话；id = `<project>--<feature>--<task>--<itemId>`；`title` 从 `schedules.md` 的 `## S1 <标题>` 抓；`nextRunAt = nextAfter(trigger, now, now)`（once 已过 → `null`，回执带警告） |
| `lifeos_schedule_list` | 本 Agent 的全部调度 | 每行：id ・ itemId（标题）・ nextRunAt ・ paused ・ fired N ・ last <state> ・ task ・ by <创建者>；文档对不上时行尾 `⚠ itemId 不在文档里` / `⚠ Task 找不到` |
| `lifeos_schedule_show` | 定义 + 最近 5 次 | fold 后倒序 |
| `lifeos_schedule_history` | 折叠、倒序、可按月 | 默认页大小 20（只是输出页，不是上限）；同 seq 取最后一行 |
| `lifeos_schedule_update` | trigger/session/task/catchUp/paused | 改 trigger **必须重算 nextRunAt**（once → `at`（哪怕已过，下一 tick 即到期）；every/calendar → `nextAfter`，改期不补跑）；改 session 或 `paused:true` 会撤掉**在途队列项**；改 trigger/session/task 写 `config_changed`（**新开 seq**，带 before/after） |
| `lifeos_schedule_delete` | 删定义、runs 留 | 先撤在途队列项再删；`cancelled` 行由 `removeQueued` 记（唯一写者） |
| `lifeos_schedule_run` | 立即跑一次 | 经 `src/schedule-fire.ts` 的注册钩子交给 runner（`dueReason:"manual"`，不改 nextRunAt）；runner 未注册 → `schedule_runner_not_running`（不伪造执行） |
| `lifeos_schedule_other` | 跨 Agent（`access:"admin"`、可授予） | `{action, agent, …}`；`agent` 不能是自己；目标必须先自己写 `schedules.md`（写守卫禁写别人的 Task 目录）；create 时 `task` 必填，缺省会话是「目标任务 project 下的新会话」 |

**三条硬校验**（create）：

1. `itemId` 在 `schedules.md` 里找不到 → **警告不拒绝**（读 `taskDocRootOf` 那份，有工作区就是工作区里的）；
2. `once` + `catchUp:"latest"` → **拒**（文案给出口：改成 `none`，或改用 calendar/every）；
3. 重复 create 同一 itemId（同 Task） → **拒**并指向已有的那条。

**P1 边界·跨 project 不支持**（2026-12-16 补，T4 交付时暴露）：`create` **与** `update{task}` 时 `task.projectId !== 当前会话的 projectId` → **拒**；
**会话侧同样判**——`pinned` 会话所属 project（`projectIdOfSession`）或 `new.projectId` 与 `task.projectId` 不一致 → **拒**（同一文案口径）。
文案给出口（「请在目标 project 的会话里操作」）。原因：`schedules.md` 的读根 `taskDocRootOf(taskDir, scope, dirName)` 的 scope 带的是
**会话的 project**（写守卫/装配的读点）；task 在别的 project 时，到点那轮的写守卫按会话 project 找文档根 → 找不到 → 拒写。
同一不变量在**每一处入口都判**（create / update{task} / 会话三处，任何一条都不能被旁路）。
工具侧现拦不到的形状（老数据里已存的违例）由 runner 的 `failed_launch` + `pause` 兜底（T4）。

**权限**：7 个自用工具 `access:"all"`、schema 里**没有 `agent` 参数**（Pi 只按 schema 校验、不剥离未声明属性）；跨 Agent 只有 `lifeos_schedule_other`。判据单点在 `src/schedule-permission.ts` 的 `assertCanSchedule`（现在：自己恒可；跨 Agent = 持有 `lifeos_schedule_other`）。

**`run` 的接缝**：投递的唯一实现在 runner。`src/schedule-fire.ts` 是唯一桥：runner 启动时 `registerManualScheduleFire(fireNow)`，工具调 `fireManualSchedule({agentId, scheduleId})`。参数带 `agentId` 是因为 id 不含 agent，而同一 feature 下两个 Agent 可以有同号 Task。

## 9 失效条件

- `docs/14` 的 §2/§6 改了形状或时间语义 → 本文与实现一起改；
- tick 的写点（`dispatched`/`missed`/`coalesced`）与工具的 `config_changed` 已补进 §7.3 的「谁写」表；再改实现要同步改它。
