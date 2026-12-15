# 定时模块的数据层（`src/schedules.ts`）

> 角色：架构　类型：设计　状态：**已实现（T2，2026-12-16）**
>
> 实现：`src/schedules.ts`（基线 `main @ 26a8f84` 之后新增）· 测试：`test/schedules.test.mjs`（17 条）。
> 设计规格：`projects/lifeos/features/f-97foptuixy5f/docs/14-定时模块设计-v10.md` §2 / §3 / §6。
> 本文只写**现在事实**：数据在哪、形状是什么、谁写谁读、哪些语义已经锁在测试里。tick/deliver/settle（T3）与 8 个工具（T4）还没落地。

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

## 7 失效条件

- `docs/14` 的 §2/§6 改了形状或时间语义 → 本文与实现一起改；
- T3/T4 落地后，tick 的写点（`dispatched`/`missed`/`coalesced`）与工具的 `config_changed` 会补进「谁写」的链路，本文只写数据层。
