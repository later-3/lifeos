# feature（需求）

> 编号：C-001　角色：概念　类型：定义　状态：现行（2026-11-28）
> 协议正文：`interaction-harness/protocol.md` §3.7

## 是什么

**一个需求。** 它是 Task 的上一级：一个需求被拆成多个 Task，这些 Task **分属不同 Agent**，但它们是同一个需求的一部分。

```
project（lifeos）
  └── feature（f-k8m2vx4qa9bd「用户工作台」）   ← 属于 project，跨 Agent
        ├── feature/<fid>/tasks/  ← 每个 Agent 在自己的 feature 目录下放自己的 Task
        │     ├── coder 的 0032、0038
        │     └── architect 的 0005
        └── docs/（需求文档）
```

**Task 的完整坐标是四元组 `{agentId, projectId, featureId, taskId}`**：Agent 回答"谁做"，
feature 回答"为哪个需求做"，而 project 由 feature 决定（同一 feature 的 Task 必在同一 project）。

## 在具体场景下是什么

| 场景 | 它是什么 |
|---|---|
| 目录 | 共享层 `~/.lifeos/projects/<pid>/feature/<fid>/`；Agent 层 `~/.lifeos/agents/<aid>/projects/<pid>/feature/<fid>/`（只是指针） |
| 登记 | `feature.json` 的 `tasks[]` 是"这个需求包含哪些 Task"的**唯一权威** |
| 需求文档 | 该目录下的 `docs/`；AGENTS.md 是这一层的说明 |
| 会话 | 每条会话有 `activeFeatureId` 与 `activeTaskId` **两个指针，成对写**（§7） |
| 交互工具 | Agent 之间说话必须说清"哪个 project 的哪个 feature 的哪条 task" |

## 不是什么

- **不是 room**：room 管"谁和谁在同一条会话里"，feature 管"这些 Task 属于同一个需求"；两者并列，谁也不内嵌谁。
- **不是 project**：一个 project 下可以有很多 feature。
- **不是 Task**：feature 跨 Agent 且没有"状态"（不进行中、不完成）。
- **不是工具**：`feature.json` 是文件，`AGENTS.md` 是说明，`docs/` 是文档；
  Agent 用 `ls`/`read` 自己看，**协议不提供 feature 读工具**。写操作（建、加成员、加 task）才需要工具，
  因为 id 生成、权限判定、两层成对写不是 `cat` 能做的事。
- **不是一个字段**：它有自己的目录、自己的登记、自己的文档，与 project、Task 同级（§4.2、§5.1）。

## 两个特例

| 特例 | 说明 |
|---|---|
| **`f-default`** | 每个 project 一个，是"没有需求归属"的落点。**有真实目录**（与其他 feature 结构一致），`feature.json` 里写 `"synthetic": true`。它的成员是**算出来的**（没有登记在任何真实 feature 的 `tasks[]` 里），不是登记的 |
| **默认 Task** | `feature/f-default/tasks/0001-default/`，类型 `daily`；整条会话的两个指针落在 `f-default` + 默认 Task |

## 与"同构"的关系

feature 是协作层，与 project、Task 结构同构 —— 但同构指"**该有的同类子目录结构相同**"，不是每层一模一样：

| 通用项（协议 §5.1） | feature 层 | 为什么 |
|---|---|---|
| `AGENTS.md` · `concept-space.md` · `flywheel.md` | 有 | 同其他层 |
| `specs/` · `cases/` · `knowledge/` · `tools/` · `todo/` | 有 | 同其他层 |
| `task-types/` | 无 | 只在"能选任务类型的层"有（§5.1） |
| `memory/` | 无 | 记忆只有四层（§3.11） |
| `project.json` · `sessions/` | 无 | 分别属于共享 project 层与 Agent × project 层 |
| `tasks/` | 共享层无、**Agent 层有** | Task 在 `feature/<fid>/tasks/`（§6.5） |
| `feature.json` · `docs/` · `log.md` | 有（它自己的） | 这一层的身份、文档与过程记录 |
