#!/usr/bin/env python3
# 0010 文档：02 设计 / 03 阶段 / 04 计划 / 05 收尾 / log
from pathlib import Path

base = Path("/Users/xulater/.lifeos/agents/coder/projects/lifeos/features/f-7oehg56ofam8/tasks/0010-项目归属-A：owner-字段闭环-+-人的项目派生（后端）/home/agents/coder/projects/lifeos/features/f-7oehg56ofam8/tasks/0010-项目归属-A：owner-字段闭环-+-人的项目派生（后端）")

(base / "02-design.md").write_text("""# 02 设计 · 项目归属 A（后端）

ID: 0010　状态：已实现（见 05）　依据：`docs/05-项目归属与参与-设计.md` §7（`c5b5fe7b`）+ `docs/06-归属规则补充.md`（`adbb2a1b`）

## 1 抽象

**归属（owner）是 1:1 属性；参与（participant）是多对多物化。** 两者不互相推导（E1 的纪律）：

| 关系 | 载体 | 谁有权决定 |
|---|---|---|
| 拥有 | `projects/<pid>/project.json.owner = {kind:"user"|"agent", id}` | 注册/转交（本单只做注册默认值） |
| 参与 | `agents/<id>/projects/<pid>/`（物化） | 邀请/绑定；**创建者自动成为参与者** |

## 2 逐项链路

| # | 链路 | 实现 |
|---|---|---|
| 1 | 写：注册项目 | `registerGlobalProject` → `owner = ownerInput ?? defaultProjectOwner()`（当前 = 本机主人）→ 写 `project.json`（`ensureSharedLayer` 带上 owner） |
| 2 | 读：任何读点 | `parse()` 解析 owner（坏值 → undefined，**不编 id**）；**缺省规则只有一处**：`ownerOf(project) = project.owner ?? {kind:"user", id: 本机主人}` |
| 3 | 迁移 | `backfillProjectOwner()`：缺 owner 就补（原子写），已有合法 owner 不动；启动时跑（幂等） |
| 4 | 人的项目列表 | `listAgentProjects(human)` = 拥有的全部（`ownerOf` 派生）+ workspace；**不扫物化目录** |
| 5 | ai agent 列表 | 不变（`agents/<id>/projects/` 参与物化）——**不为它再造"拥有 ∪ 参与"的第二份来源** |
| 6 | cwd 解析 | `cwdOfProject(human, pid)`：owner 是人的项目不需要绑定目录 → 回落全局 `path`；无 path → 家目录 |
| 7 | human 不建 daily Task | `createSession` 判实体 kind：human → 跳过 `ensureDefaultTask`，scope 用占位 id `0001-default`（只作指针） |
| 8 | 创建者自动成为参与者 | 注册时 `owner.kind === "agent"` → 立刻 `ensureAgentProjectLayer(agents/<id>/projects/<pid>)`（今天不触发，UT 占住） |

## 3 取舍

- **为什么不给 ai agent 也做"拥有 ∪ 参与"**：它的参与物化已经等于它该看到的；再加一份来源 = 两处真相（用户 2026-12-21 明确）。
- **为什么 cwd 回落要判"调用方是 human"**：不判的话**任何** Agent 调 `cwdOfProject` 都会拿到全局 path，`project_path_missing` 的护栏（T-M19/21/26）全部失效——这是本单实现时被既有测试抓出来的一次真实回归。
- **为什么人的列表不扫物化目录**：物化是"会话/任务落在哪儿"，删掉目录不代表项目不再属于他（活性用例就是这个）。
""", encoding="utf-8")

(base / "03-phase.md").write_text("""# 03 阶段 · 项目归属 A

| 阶段 | 内容 | 验证 |
|---|---|---|
| P1 owner 读写闭环 | 类型/parse/写入口/缺省规则唯一实现 | 往返用例（写→读→再读）+ parseProjectOwner 坏形状 |
| P2 迁移 | `backfillProjectOwner` + 启动调用 | 幂等用例（第二次 0 行；已有 agent owner 不被覆盖） |
| P3 人的派生 + cwd | `listAgentProjects(human)` / `cwdOfProject(human)` | 派生用例 + 活性（删物化仍出现）+ cwd 回落用例 |
| P4 human 不建 daily Task | `createSession` 分支 | 断言 `tasks/0001-default` 不存在；A0 骨架用例按新语义更新 |
| P5 创建者即参与者（docs/06 规则 2） | 注册时按 owner 物化 | UT：agent owner → `agents/<id>/projects/<pid>/AGENTS.md` 存在 |
""", encoding="utf-8")

(base / "04-plan.md").write_text("""# 04 计划 · 项目归属 A

1. 读 docs/05 §7 + docs/06 + 01-background（已在 02 收敛成 8 条链路）；
2. 每步先写测试（红）再实现（绿），一次只碰一条链路；
3. 每步后跑定向测试 + `tsc --noEmit`；
4. 全量 `pnpm test` 与基线名单逐名对账（新红必须为 0）；
5. 活性：把 human 分支关掉 → 派生用例必红（脚本 `evidence/activity-0010.py`）；
6. 收尾：05 五类沉淀 + task.md 指针 + 回执（branch@sha + 测试/活性/沉淀三段输出）。
""", encoding="utf-8")

(base / "05-收尾.md").write_text("""# 05 收尾 · 项目归属 A（后端）

ID: 0010　状态：**已完成**　日期：2026-12-21

## 完成标准对账

| 标准（01-background） | 结论 | 证据 |
|---|---|---|
| owner 读写往返（写→读→再读） | **达成** | `project-owner.test.mjs`「往返」用例：注册返回 owner、磁盘 project.json 同值、两次 read 都在 |
| 缺省规则只做一处 | **达成** | 只有 `ownerOf()`；`parse()` 不编造；`cwdOfProject`/列表都调它 |
| 迁移幂等 | **达成** | 「迁移幂等」用例：第一次 updated≥1 / kept≥1，第二次 updated=0，agent owner 不被覆盖 |
| `listAgentProjects(human)` = 拥有全部 | **达成** | 派生用例：人无物化目录时仍含刚注册项目；**活性**：删物化目录后仍出现（`evidence/activity-0010.py` 实测红→绿） |
| ai agent 结果不变 | **达成** | 同一用例断言 ai 不因别人注册而看见；`peer-project` 幂等两条仍绿 |
| `cwdOfProject(human,"…")` = 全局 path | **达成** | 「cwd 回落」用例：human → 项目 path；workspace → 家目录；**且 ai 调用仍走 project_path_missing**（T-M19/21/26 全绿） |
| human 不建 daily Task | **达成** | 「human 建会话不物化 daily Task」用例；`human-session` A0 按新语义更新（人 = AI 骨架减默认 Task） |
| docs/06 规则 2（创建者即参与者） | **达成** | 「owner 是 Agent → 注册时自动物化」用例 |
| `pnpm test` 不新增红 | **达成** | 全量 **3529/3546**，8 红与基线逐名相同（`comm -13` 为空） |

## 五类沉淀判定

1. **案例**：留 Task——"cwd 回落不判调用方 = 把 `project_path_missing` 护栏整类失效"（本单实现中被 T-M19/21/26 抓住）。
2. **规范**：**提到共享项目层**（lifeos）——`specs/code/backend/code.md` 补一条：**放宽某条判据前，先列出"这条判据在所有调用方上成立的理由"**；本单的回落只在 human 调用方成立。
3. **飞轮**：Task 层——"1:1 属性（owner）+ 多对多物化（参与）"这对关系可复用：属性派生列表、物化只决定落点。
4. **知识+概念空间**：`docs/06` 已定义（feature 文档）；`concept-space.md` 补 `owner` / `参与物化` 两词（合并时一并）。
5. **工具**：`evidence/activity-0010.py`（活性对照脚本，可复用形态：改分支→跑用例→自动恢复）。

## 工作区

repo 工作区待合并后收口；home 文档随合并入库。
""", encoding="utf-8")

(base / "log.md").write_text("""# log · 0010

## 2026-12-21

- 读 docs/05 §7 + docs/06（`adbb2a1b` 的补充：每 Agent 两类项目 / 创建者即参与者 / 列表=拥有∪参与）。
- 实现（一条链路一轮）：owner 类型与 parse → 写入口 → 唯一缺省 `ownerOf` → 迁移 `backfillProjectOwner`（启动调用）
  → `listAgentProjects(human)` 派生 → `cwdOfProject(human)` 回落 → `createSession` human 跳过 daily Task
  → 注册时按 agent owner 物化（docs/06 规则 2）。
- 实现中被既有用例抓到一个真回归：cwd 回落若**不判调用方是 human**，任何 Agent 都会拿到全局 path，
  `project_path_missing`（T-M19/T-M21/T-M26）整类失效 → 加 `callerIsHuman` 判据后三者回绿。
- 测试：`test/project-owner.test.mjs` 8/8（往返 / 缺省 / parse 坏形状 / 迁移幂等 / 派生+活性 / cwd / human 不建 Task / 创建者即参与者）。
- 活性：`evidence/activity-0010.py` 关掉 human 分支 → 派生用例红（pass 0 fail 1），恢复后绿。
- 全量：3529/3546，8 红与基线逐名一致（零新红）。`human-session` A0 按新语义更新（人 = AI 骨架减默认 Task）。
""", encoding="utf-8")

task = base / "task.md"
t = task.read_text()
t = t.replace("状态：进行中", "状态：已完成")
t = t.replace(
    "当前指针：（下一步做什么 / 卡在哪——状态只写在这里）",
    "当前指针：P1–P5 完成（见 05-收尾）；等合并；前端 A1 另单",
)
task.write_text(t)
print("docs written")
