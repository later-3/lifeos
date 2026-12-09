# 交互 harness 协议 · 参考章节（按需读取）

> 这些章节从 `protocol.md` 移出：它们是**读了才知道的细节**，不属于每轮都必须记住的行为准则。
> 装配只给一行索引；要建目录/查存储策略/查动作落点时自己 read 本文件。

## 4 层级与作用域

### 4.1 Agent 本身

Agent 本身是 `agents/<id>/` 根目录下的配置与能力，**不属于协作层级**：

- `agent.json`：身份与默认值；
- `identity.md`：身份正文；
- `tools/`：该 Agent 独有的工具；
- `memory/`：Agent 记忆（§3.11）。

**Agent 本身不设飞轮和案例**。它的经验与案例放在它的默认 workspace 下（§4.4）。

### 4.2 协作层级

| 层 | 位置 | 谁共享 |
|---|---|---|
| 共享 workspace | `~/.lifeos/projects/workspace/` | 所有 Agent |
| 共享 project | `~/.lifeos/projects/<pid>/` | 绑定该项目的所有 Agent |
| feature | `~/.lifeos/projects/<pid>/features/<fid>/` | 绑定了该 project 的所有 Agent（`feature.json.members` 记谁参与了这个需求） |
| **用户层** | `~/.lifeos/users/<uid>/` | **使用者本人**（不是 Agent，见 §4.2.1） |
| **用户 × project** | `~/.lifeos/users/<uid>/projects/<pid>/` | 只属于该用户（与 Agent × project 同构） |
| Agent × project | `~/.lifeos/agents/<id>/projects/<pid>/` | 只属于该 Agent（默认项目即 `workspace`，§4.4） |
| Agent × feature（Task） | `~/.lifeos/agents/<id>/projects/<pid>/features/<fid>/tasks/<NNNN>-<标题>/` | 只属于该 Agent，**且属于一个 feature**（§3.7 的四元组） |
| Agent × feature（指针） | `~/.lifeos/agents/<id>/projects/<pid>/features/<fid>/` | 只属于该 Agent；**只是指针**（`sharedPath`），真东西在共享层 |
| 会话 | Agent × project 下的 `sessions/` | 属于该 Agent × project |
| 轮次 | 会话内的一次运行 | 属于该会话 |

**Task 的“层”是「Agent × feature」**：它的物理目录就在 feature 目录下（`features/<fid>/tasks/`），
所以同一层在表里占两行：一行是**任务本身**（`tasks/<NNNN>-…`），一行是**feature 的指针**（`feature.json`）。

**为什么 Agent 层需要 `features/<fid>/` 这行指针**：它是“该 Agent 参与了哪些需求”的物理索引——
`ls agents/coder/projects/lifeos/features/` 就能看出 coder 在哪些需求里。

**feature 插在哪一层**：`共享 workspace → 共享 project → feature → Agent × project（Task / 会话）`。
feature 比 project 具体（一个 project 下很多需求），比单个 Agent 的 Task 宽（一个需求跨多个 Agent）。

会话与轮次是对话记录，不携带规范，只携带指针（§3.10）。

### 4.2.1 用户层（用户 = 特殊的使用者，不是 Agent）

用户是**使用者本人**，不是 Agent：有自己的项目空间，但**没有对话能力**。

- **位置**：`~/.lifeos/users/<uid>/`；一个家目录一个使用者（与 §3.7 的"单用户"约定同一语义）。
- **与全局项目同构**：用户给 Agent 添加的每一个全局项目（`projects/<pid>/project.json`），
  用户侧都有对应的一份 `users/<uid>/projects/<pid>/`。**`workspace` 也是其中之一**
  （它本身就是全局项目，`project.json` 的 `id = workspace`）。
- **没有 `sessions/`**：用户层**不提供**对话能力（不可协商）。用户与 Agent 的对话只发生在
  `agents/<id>/projects/<pid>/sessions/`。
- **只有四类内容（全部有现场消费方）**：`knowledge/`（成文笔记）、`daily/`（日记——用户层没有 Task，
  这类内容落在层上）、`todo/`（用户自己的待办）、`tools/`（用户的工具登记）。
- **刻意没有**：`tasks/`、`task-types/`（Task 属于 Agent × project，§3.7）；`memory/`
  （用户记忆的物理位置仍是 `memory/user/<uid>/`，§3.11——再放一份就是第二处事实源）；
  `specs/`、`cases/`、`flywheel.md`、`concept-space.md`（它们的作用是"被装配 / 被加载"，
  而用户层**不参与** §4.3 的装配——放一份没人读的正是架构规范的陷阱）。
- **单数语义**：`users/` 下只有一个目录。需要 uid 的代码**必须**从 `src/profile.ts` 的
  `currentUserId` / `existingUserId` 两个导出取（见 §5.1 的注），**不得**在别处扫 `users/` 目录再取第一个来"碰运气"。

**作用域**就是"谁必须遵守"：上表中的每一层，都是它下面内容的作用域。

### 4.3 加载顺序

加载规范时，按下面的顺序**逐层追加，不覆盖**：

```text
Agent 本身
  → 共享 workspace
  → 共享 project
  → feature（当前指针指向的 feature）
  → Agent × project
  → Task（当前指针指向的 Task）
```

**feature 插在 project 与 Agent × project 之间**：同一 project 下可以有很多 feature，
只加载当前会话指针指向的那一个（§7）；与 Task 同理，**不扫描其他 feature**。

- **私有优先**：先加载 Agent 自己的东西，再加载共享的东西。
- **只加载当前会话可见的层**；不扫描其他项目，不扫描其他 Task。
- **同一份正文只加载一次**，重复路径去重。
- **冲突不自动覆盖**：停下，指出冲突的层，由用户裁决或修改原文件。
- **顺序只决定阅读次序**，不决定谁覆盖谁。
- **每个加载的文件记录来源路径**；没有来源的内容不能当成规范。
- **用户层不参与本节加载顺序**（§4.2.1）：用户层不提供规范，也没有 `specs/`、`cases/`、
  `flywheel.md`、`concept-space.md` 可加载。它的内容是使用者自己的记录（笔记 / 日记 / 待办 / 工具登记），
  不是"谁必须遵守"的东西。
- **作用域例外**：上一句是「上表中的每一层都是它下面内容的作用域」的**唯一例外**——用户层在 §4.2 表里，
  但**不在**本节的加载顺序里；它自己的记录归属自己（用户），不构成对 Agent 的约束。

### 4.4 workspace（默认项目）

- **共享 workspace**（`~/.lifeos/projects/workspace/`）：所有 Agent 共享的特殊层。它的结构与共享 project 相同，即它是一个 `id` 为 `workspace` 的共享项目。
- **Agent 的默认 workspace**（`agents/<id>/projects/workspace/`）：Agent × project 的一个实例。**当用户还没有添加任何项目时，交互就在这里进行。**
- **两个 workspace 同名、不同层**：前者是所有 Agent 的共享项目，后者是该 Agent 的默认项目。
- **默认 workspace 与其他项目的结构完全相同**。飞轮、概念空间、案例、规范、工具、知识库、待办、默认 Task，都在它下面。Agent 跨项目的经验也放在这里（§3.1）。


## 5 结构与说明文件

### 5.1 每层的目录结构

所有协作层的结构相同：

```text
<层>/
  AGENTS.md          说明文件：背景与目的 · 内容 · 何时读 · 怎么用（§5.2）
  concept-space.md   概念空间（§3.2）
  flywheel.md        飞轮（§3.1）
  specs/             规范（按主题分目录；index.json 为机器索引）
  cases/             案例（按日期分文件，§3.4）
  knowledge/         知识库（按主题分，§3.6）
  tools/             工具（一个工具一个目录，§3.5）
  todo/              待办（§3.9）
  task-types/        任务类型模板（只有能选任务类型的层有，§3.7）
  memory/            记忆（只有有记忆的层有，§3.11）
  features/         需求（一个需求一个子目录，§3.7）
  project.json       项目身份（只在共享 project 层有；§5.3）
  sessions/          会话（只在 Agent × project 层有）
  tasks/             任务（只在 Agent × feature 层有，即 `features/<fid>/tasks/`，§6.5）
```

**用户层的结构**（`users/<uid>/`，§4.2.1；**不是**协作层的完整拷贝）：

```text
users/<uid>/
  user.json          用户实体（id / name / avatar / createdAt；唯一来源）
  avatar-<rev>.<ext> 头像（有就落在这一层，不是子目录）
  AGENTS.md          说明文件（§5.2）
  projects/<pid>/    每个全局项目一份（**含 `workspace`**）
    AGENTS.md
    knowledge/       成文笔记
    daily/           日记（用户层没有 Task，这类内容落在层上）
    todo/            用户自己的待办
    tools/           用户的工具登记
```

- **只有这四类内容**：`knowledge/`、`daily/`、`todo/`、`tools/`；
- **没有** `sessions/`（不提供对话能力）、`tasks/`、`task-types/`（Task 属于 Agent × project）；
- **没有** `memory/`（用户记忆仍在 `memory/user/<uid>/`，§3.11）、`specs/`、`cases/`、
  `flywheel.md`、`concept-space.md`（用户层不参与 §4.3 装配，放一份没人读的是陷阱）；
- **`userId` 的唯一来源**：`src/profile.ts` 的**两个导出**——
  `currentUserId(home)`（**读**：实体不存在时按系统名派生一个 id，读路径的兜底）与
  `existingUserId(home)`（**建**：`users/<uid>/user.json` 真的在才给，否则 `undefined`）。
  任何需要 uid 的调用方**必须**从这两个之一取，**不得**在别处 `readdir(users/)`。
  **建结构只用 `existingUserId`**：拿派生 id 去建目录会造出没有 `user.json` 的假用户。

**feature 层在里面长这样**（共享层与 Agent 层**结构相同**，内容不同）：

```text
features/                      ← 只在共享 project 层与 Agent × project 层有
  AGENTS.md                  这一层是什么（§5.2）
  <fid>/                     一个需求一个目录，目录名就是 featureId
    AGENTS.md                这个需求是什么、包含哪些 Task、怎么读
    feature.json             id / title / projectId / members / tasks[] / docs[] / createdBy
    concept-space.md         概念空间（同其他层）
    flywheel.md              飞轮（同其他层）
    specs/                   规范
    cases/                   案例
    knowledge/               知识库
    tools/                   工具
    todo/                    待办
    docs/                    需求文档（用户与 Agent 写的东西）
    log.md                   这个需求的过程记录（只追加，§3.8）
    tasks/                   只 Agent 层有：该 Agent 在本 feature 下的 Task（§6.5）
```

**它与其他层的相同与不同**（“结构同构”的准确含义）：

| 通用项（§5.1） | feature 层有吗 | 为什么 |
|---|---|---|
| `AGENTS.md` · `concept-space.md` · `flywheel.md` | **有** | 同其他层 |
| `specs/` · `cases/` · `knowledge/` · `tools/` · `todo/` | **有** | 同其他层 |
| `task-types/` | **无** | 它只在"能选任务类型的层"有（§5.1），feature 不定义任务类型 |
| `memory/` | **无** | 记忆只有四层（§3.11：项目 / 用户 / Agent / Agent × project）；feature 不是其中一层 |
| `project.json` | **无** | 它只在共享 project 层有（§5.3） |
| `sessions/` · `tasks/` | **无** | 会话属于 Agent × project；Task 在 **`features/<fid>/tasks/`** 下（§6.5） |
| `feature.json` | **有（它自己的）** | 这个需求的机器登记，与 `project.json` 同位置角色 |
| `docs/` · `log.md` | **有** | 需求文档与过程记录；其他层没有专用文档目录 |

**一句话**：同构指"该有的同类子目录结构相同"，不是每一层一模一样。

与 `project.json` 一样，`feature.json` 是这一层的身份文件；不同在于项目身份只在共享层，
而 feature 有共享层与 Agent 层两份（前者权威，后者指针）。

**共享层与 Agent 层差在哪**：

| | 共享层 `projects/<pid>/features/<fid>/` | Agent 层 `agents/<aid>/projects/<pid>/features/<fid>/` |
|---|---|---|
| `feature.json` | **完整**：`title` / `members[]` / `tasks[]` / `docs[]` / `createdBy` | **只有指针**：`id` / `projectId` / `sharedPath` |
| 其余目录 | 真东西（文档、日志、飞轮等） | **只有 `AGENTS.md` + `feature.json`**，不放副本 |
| 权威 | **是** | 不是（指针不能比目标更权威，§5.3 同一条道理） |

**为什么 Agent 层也要有这一层目录**：它是"该 Agent 参与了哪些需求"的物理索引——
`ls agents/coder/projects/lifeos/features/` 就能看出 coder 在哪些需求里。代价是两份 `feature.json`，
所以 Agent 层那份**只能是指针**（`D-d`：存副本必然漂）。

**Task 的结构**（同样的骨架，文件由类型决定）：

```text
tasks/<NNNN>-<标题>/
  AGENTS.md          说明文件
  task.md            整体状态与指针（§3.7）
  concept-space.md   概念空间
  flywheel.md        飞轮
  specs/             规范
  cases/             案例
  knowledge/         知识库
  tools/             工具
  todo/              待办
  repo/              项目仓工作区（git worktree，建 Task 时自动建，§3.7）
  home/              家目录仓工作区（git worktree，建 Task 时自动建，§3.7）
  evidence/          外部克隆、下载资料、截图（按需要建，§3.7）
  log.md 或 daily/   日志（由类型决定，§3.8）
```

**Task 目录在它所属 feature 的目录下**：`features/<fid>/tasks/<NNNN>-<标题>/`（§6.5）。
本节只说 Task **内部**长什么样，不说它在哪。

**建 Task 后的实际形态**：Task 的文档与代码都在两个工作区里，主区的 task 目录只有 `repo/` 与 `home/` 两个挂载点。工作区里的同一个 Task 目录才是工作副本（路径形如 `<taskDir>/home/agents/<A>/projects/<p>/features/<fid>/tasks/<NNNN>-<标题>/`）。

**Agent 本身的结构**：

```text
agents/<id>/
  AGENTS.md          说明文件
  agent.json         身份与默认值
  identity.md        身份正文
  tools/             该 Agent 独有的工具
  memory/            Agent 记忆
  projects/<pid>/    各项目的空间（§5.2）
```

**协议目录**（协议自己的位置，不属于任何协作层）：

```text
interaction-harness/
  AGENTS.md          协议目录的说明
  protocol.md        本协议正文
  skeleton/          目录说明文件（AGENTS.md）的模板：每个目录的说明都从这里取文字
  task-types/        协议默认的任务类型模板
```

### 5.2 说明文件

- **每个目录都有一份说明文件，统一叫 `AGENTS.md`。**
- **建目录即写说明**：创建或补齐任何目录的同一个动作，必须同时写它的说明文件；"目录在、说明不在"是不符合本协议的状态，由结构校验判定。
- **说明文字的来源**：通用目录说明以协议目录的 `skeleton/` 为唯一事实源（骨架与代码只负责复制与补齐，不另写文字）；目录自己的具体内容说明，由该目录自行撰写与维护。
- **说明文件写四件事**：① 背景与目的（这个目录为什么存在）；② 里面有什么；③ 什么时候读；④ 怎么用（读写的规则）。它不记过程，不复制协议正文。四件事的内容质量靠检视核对，机器只判定"存在与伴生"。
- **说明文件承载内容要求**：该目录的产物必须包含什么（如：案例的背景与正/反/标签、计划的动作/契约/目的/测试/对照检查、规范条文诞处的检查方式），也是说明文件的一部分；**内容要求的唯一事实源是协议目录的 `skeleton/`**——目录创建时由骨架生成，新任务/新项目里将来创建同类目录时自然继承，不做逐任务复制。
- **规范正文是每轮注入的**：各层 `specs/index.json` 指向的正文会进入每次装配（§9）。所以规范只写**适用的场景、本质与可检查的规则**；命令全文、启动步骤、排障细节归 `tools/` 或 `knowledge/`，按需读取。同一件事不要在一处写规则、另一处写细节的重复正文。
- **分两层说明**：外层说明列出下层有哪些子目录/文件、各自是什么；目录内的说明文件写这个目录本身。
- **目录名加说明文件才是契约**。只靠目录名，Agent 无法知道里面有什么。

### 5.3 项目身份

- **`project.json` 只放在共享 project 层**（`~/.lifeos/projects/<pid>/`），是这个项目的唯一身份。
- Agent × project 层不再放 `project.json`，它通过 `pid` 绑定到共享 project。
- 外部项目的目录路径（`path`）写在共享 project 的 `project.json` 里。
- 共享 workspace 的 `project.json` 只有 `id` 与名称，没有 `path`。
- **`feature.json` 同理**：完整的一份只在共享 project 层的 `features/<fid>/`；
  Agent 层那份只有 `id` / `projectId` / `sharedPath`，是**指针**（§5.1）。
  **两份不一致时共享层权威**；Agent 层指不到 → 报错，不猜。

### 5.4 家目录里的运行资料

`~/.lifeos` 根下有三类**不属于任何协作层**的目录：

| 目录 | 是什么 | 谁写 |
|---|---|---|
| `reference/<repo>/` | Task 调研用的外部仓库克隆（可重新拉取） | Agent |
| `logs/`、`state/`、`config/`、`attachments/`、`tmp/` | 日志、运行状态、本机配置、附件、临时文件 | 程序 |
| `agents/<id>/projects/<p>/sessions/`、`…/memory/**/data/` | 会话原始记录、记忆库 | 程序 |

- **必须** 这些目录一律不进版本控制（家目录仓的 `.gitignore` 已排除）；家目录仓只跟踪**人写的文档与结构**。
- **必须** 每个存在的目录都有说明文件（§5.2）；程序创建时写，已存在不覆盖。
- **应该** 外部仓库克隆集中在 `~/.lifeos/reference/`，一个上游项目只留一份，不散落在各个 Task 的 `evidence/` 里；若某个 Task 引用了它，在该 Task 的 `evidence/` 留一份指针（仓库 → 目录 / commit / 上游 URL）。
- **可以** 腾空间时整目录删除 `~/.lifeos/reference/`，不影响任何仓库与 Task 文档（按指针可重新拉）。


## 6 Task：默认 Task、日常 Task 与普通 Task

### 6.0 新建 Task 必须有 feature

- **必须** 新建 Task 时 `featureId` **必填**（`lifeos_task_create` 的参数）。
  不填就报错，报错要给出出口：「先建 feature；或显式用 `f-default`」。
- **必须不** 自动把没填的落成 `f-default`——静默落默认会让"每条 task 都答得出它属于哪个需求"这条永远不成立。
- **必须** 同时写两处：`feature.json.tasks[]`（成员关系，权威）与 `task.md` 的 `Feature:` 行（人读的一行）。
- **可以** 存量 Task 没有 `Feature:` 行——它们归 `f-default`，**读侧算，不写盘、不迁移**（§6.4）。

### 6.1 默认 Task（日常）

- **每个 Agent × project 一个**，位置 `features/f-default/tasks/`，目录名 `NNNN-default`（通常是 `0001-default`），类型 `daily`（§6.5）。
- **承载日常对话**：用户还没有想好要创建什么 Task，或做什么 Task 时，随意的交互都归到默认 Task。
- **按天分片**：当天的沉淀写进 `daily/<日期>.md`。这是这一天的日常会话沉淀，不是原始对话。
  - **什么时候建**：发起对话（每轮交互）时，按本地日期建当天的分片；没有交互的日子没有分片。一周没有会话，就没有这一周的文件。
  - **写什么**：当天对话中值得留下的结论、决定、待办、案例线索、可复用的经验线索。
  - **不写什么**：原始对话（它在会话记录里）、与其他 Task 的具体工作（它们进各自的 Task）。
- **天数多了以后按月分组**。什么时候切换由默认 Task 的 `AGENTS.md` 规定，协议现在不规定触发条件。
- **长期存在**：不完成，也不删除。
- **跨天不换指针**：一个会话跨午夜，轮次写进新一天的分片，会话仍指向默认 Task。
- **默认 Task 同时属于 `f-default`**：默认 Task 不登记在任何真实 feature 的 `tasks[]` 里，
  它的 feature 就是 `f-default`。两个指针仍**成对写**（§7）。

### 6.2 普通 Task

- **用户下达的工作**：由用户在对话中发起，有目标，可能跨多轮。
- **有类型与类别**，决定使用哪份任务类型模板（§3.7）。
- **有日志**：开发类等类型的 `log.md`（§3.8）。
- **状态是记录，不是锁**：可以标为已完成，之后用户再问，随时改回进行中；Task 目录不删除，除非用户明确要求。
- **Agent 定时任务**是另一类，按时间或事件触发，反复运行；它的规则在定时任务功能落地时再写入协议（§13）。

### 6.3 日期

- **Task 目录平铺**，不按日期建物理目录。
- **日期写在字段里**：`task.md` 的 `日期：YYYY-MM-DD`；界面按日期分组。

### 6.4 归属的判定（读侧规则）

- **必须** Task 属于哪个 feature，**以 `feature.json.tasks[]` 为权威**（成员关系）；`task.md` 的 `Feature:` 行只是人读的一行。
- **必须** 没有登记在任何 feature 的 `tasks[]` 里 的 Task，归属 **`f-default`**。
- **必须** `f-default` 的成员是**算出来的**（“没有登记在别处”），不是登记的；
  所以 `f-default` 的 `tasks[]` 只回答“显式登记进来的那些”，**不是完整列表**。
  每个回答“这个 Agent 的哪些 Task 在 f-default”的代码，都按同一条规则算。
- **必须不** 为“让 `tasks[]` 变完整”而批量登记：那是把一条可算的规则固态化成一份需要维护的数据。

### 6.5 目录形状：Task 在所属 feature 下

```text
agents/<aid>/projects/<pid>/features/<fid>/tasks/<NNNN>-<标题>/
  …（Task 内部结构不变，§5.1）

agents/<aid>/projects/<pid>/features/f-default/tasks/0001-default/   ← 默认 Task 在这里
```

- **必须** Task 目录在**它所属 feature 的目录下**；目录位置就是归属，不是两处各记一份。
- **必须** Task 编号在**该 feature 的 `tasks/` 内**连续、四位、不复用。
- **必须** 默认 Task 在 `features/f-default/tasks/` 下（它是 `f-default` 的唯一预设成员）。
- **必须** 因为同一个 `taskId` 可以在不同 feature 下各自存在，
  **`{agentId, projectId, taskId}` 不再唯一**；跨 Agent 引用一条 Task 时必须带 `featureId`（§3.7）。

**为什么目录就是归属，而不是“一个字段”**：能用 `ls` 看出来的事，不应该要读文件才知道。
同一需求的几条 task 摊在一起，人一眼能看出工作量；分属不同 Agent 的 task 在各自 Agent 的目录里，不混淆。


## 10 存储策略（按什么切分）

| 内容 | 按什么分 | 理由 | 索引 |
|---|---|---|---|
| 案例 | 按日期（一天一文件） | 事实按时间发生，只追加 | 需要（编号 + 日期 + 一句话） |
| 日志（日常 Task） | 按日期（`daily/<日期>.md`） | 日常对话按天累积 | 不需要（按天查） |
| 规范 | 按主题 | 会被改写与取代，不是流水 | 需要（`specs/index.json`） |
| 概念空间 | 一份文档 | 词不多，一份即可导航 | 文档内目录 |
| 飞轮 | 一份文档 | 经验是一份持续更新的文档 | 不需要 |
| 知识库 | 按主题 | 查阅按主题 | 需要（主题索引） |
| 工具 | 一个工具一个目录 | 工具按功能用，不按时间累积 | 需要（说明文件列出） |
| 待办 | 一句话一条 | 清单 | 不需要 |
| feature | 一个需求一个目录（`features/<fid>/`） | 需求是长期留存的单元，不按时间分 | 需要（`feature.json.tasks[]` 就是成员索引） |
| Task | 一个 Task 一个目录，在**所属 feature 的** `tasks/` 下（§6.5） | 工作单元 | 不需要 |
| 外部项目 / 外部资源（证据） | 按 Task（`evidence/`） | 只服务当前任务的过程与结论，不属共享层，跟着任务走 | 不需要（任务内自明） |

**共同要求**：凡"按主题、按功能"的都要有索引；凡"按日期"的都要有编号或日期，便于引用。


## 12 动作与落点（协议层）

| 动作 | 落点 |
|---|---|
| 读取案例、概念、知识、规范、飞轮正文 | 按索引找到路径，用读取动作获取 |
| 记录当天的日常沉淀 | 默认 Task 的 `daily/<日期>.md` |
| 记录普通 Task 的过程与重要事项 | 该 Task 的 `log.md` |
| 登记一句话待办 | 所在层的 `todo/` |
| 沉淀案例 | 发生的 Task 的 `cases/`（按日期） |
| 沉淀飞轮、规范、工具、知识 | 按 §3.1、§11 的判据，放在对应的层 |
| 切换 Task | 改会话的指针，下一轮生效 |
| 新建 Task | 按类型模板在**所属 feature 的** `tasks/` 下建目录与 `task.md`，编号在该 feature 内连续；同时登记进 `feature.json.tasks[]` |
| 新建 feature | 共享层 `features/<fid>/` 建全套目录 + `feature.json`；Agent 层建指针 `feature.json` |
| 把 Task 登记进 feature | `feature.json.tasks[]` 追加一条 + 该 Task 的 `task.md` 补 `Feature:` 行（两处同时） |
| 切换 feature | 与切换 Task 是**同一个动作**（两个指针一起改），不单独设入口 |
| 引入外部项目/资料（克隆、下载）、截图 | 该 Task 的 `evidence/` 下；外部克隆优先集中到 `~/.lifeos/reference/<repo>/`（§5.4） |
| 在 Task 里改文档 / 改项目代码 | 分别落 `<taskDir>/home/…` 与 `<taskDir>/repo/…`（工作区），不直接改主区 |
| 提交 | 在工作区里提交，作者 = 本 Agent（身份由建工作区的动作写入；系统存档用 `Life OS <lifeos@localhost>`） |
| 重建 / 重启主实例（用户正在用的那个） | **用户触发**：Agent 只在 Task 的工作区里构建；主区产物只由用户在其同意的时间窗重建并重启 |
| 检查提交署名 / 主实例错版 | `pnpm worktree:identity --check`、`pnpm instance:drift`（两者都不改任何东西） |
| 新建 Task | 建目录 + 自动建两个工作区 + 写类型骨架（骨架写在工作区里） |
| 合并（落地） | **只由用户触发**：通过检视后把工作区分支合回各自 `main`，再删工作区与 `prune` |
| 合并（落地） | **只由用户触发**：通过检视后把工作区分支合回各自 `main`，再删工作区与 `prune` |
| 使用记忆 | 按 §3.11 的用法，用记忆工具查、增、删 |

工具本体、模板的具体内容、加载器的实现，属于落地层，不在本协议中规定。


## 13 待定（随落地与实践迭代）

1. **默认 Task 按月分组的触发条件**：由默认 Task 的 `AGENTS.md` 规定，天数多了再定。
2. **日常分片的内容格式细则**：随第一批实践定。
3. **案例标签的词表**：正例、反例之外，具体标签随实践补充。
4. **任务类型**：目前只有开发类与普通类，其他类型按需补齐。
5. **Agent 定时任务**：调度、运行记录、运行产出的结构，随定时任务功能落地时写入协议。
6. **日记**：等定时任务功能再规划。
7. **既有架构文档的转化**：架构与模块文档转为知识库条目，开发规范转为规范，案例与日志按日期。转化只改组织方式，内容仍需逐份核对。
8. **飞轮的装配方式**：目前按需读取，是否要在装配时注入正文，待实践后决定。
9. **feature 的重命名与删除**：`title` 可改、`id` 不可改；删除权限按 `createdBy` 与更高权限判。
   删除后它名下的 Task 怎么办（归 `f-default` / 禁止删除非空 feature）尚未定。
10. **feature 与 room 的关系**：现在当两者并列（`08-房间模型.md` §2.3 用户 2026-11-24 裁决「room 不管 task」）。
    群聊场景是否需要"这个群属于哪个需求"未定。

