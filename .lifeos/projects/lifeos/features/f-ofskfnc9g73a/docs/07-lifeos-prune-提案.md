# 07 `lifeos_prune` 提案（主区清理 · 待审）

> 角色：需求（feature）　类型：文档　状态：**待用户审核**（审核通过才开发）
> 依据：`workspace/specs/privileged-actions/privileged-actions.md`（2026-12-21 立）

## 1 先回答"到底有没有清理工具"（我逐个核过，不是猜）

**没有。** 现有 12 个 `admin` 档工具（只给出厂 Life Agent）与 3 个名字带 delete 的全员档工具，逐一对照：

| 工具 | 档 | 能删主区文件吗 | 为什么不能代替 |
|---|---|---|---|
| `lifeos_merge` | admin | 间接（删**工作区**） | 只处理 Task 的 `repo/`、`home/` 工作区，不碰主区里的任意路径 |
| `lifeos_home_install` / `home:sync` | admin | ❌ | 单向模板→家目录，只创建/覆盖，不删多余文件 |
| `lifeos_instance_restart` / `_doctor` | admin | ❌ | 只管进程 |
| `lifeos_project_add/remove` | admin | ❌ | 改项目注册表，不动文件系统 |
| `lifeos_task_create_other` / `feature_*` / `schedule_other` / `agent_grant` | admin | ❌ | 与文件删除无关 |
| `lifeos_agent_delete` | all | ❌ | **归档** Agent（保留全部数据），不是删文件 |
| `lifeos_memory_delete` | all | ❌ | 删记忆**条目**（SQLite 行） |
| `lifeos_schedule_delete` | all | ❌ | 删调度定义 |
| `scripts/home-clean.mjs` | 脚本 | ✅ | **但它要人跑**——正是本规范要消灭的形态 |

结论：**缺一个"代执行删文件"的工具**，且 `bash` 不能当通道（写守卫在主区拒写拒删，且绕过检视）。

## 2 场景（什么时候用）

1. **合并误收的垃圾**（本次实例）：合并工具「合入前存档」用 `git add -A`，把工作区里 untracked 的临时文件/副本收进主区；
2. **Task 收尾清理**：`agent-universal`「工作区必须收口」——工作区删除了，但主区里可能留下该 Task 的临时产物；
3. **迁移后的残留**：如本 feature 的 M4 之后删 `users/` 目录（`--scope=runtime` 只改数据，删目录仍需文件操作）；
4. **探针/证据清理**：`evidence/` 里的大文件、跑完的实验产物。

## 3 预期（用户看到什么）

用户**不需要敲任何命令**：申请方（任何 Agent）向 Life Agent 提申请 → Life Agent 用 `lifeos_prune` **dry-run**
把「将删除的路径清单 + 每个文件是否被 git 跟踪 + 体积 + 为什么」贴到对话里 → **用户只回"同意/不同意"**
→ Life Agent `apply` → 结果与审计回执。

## 4 工具规格（草案）

```ts
lifeos_prune({
  paths: string[],        // 必填，1..N；每个都要在允许根之下
  reason: string,         // 必填：为什么删（一句话，会进审计）
  task?: { projectId, featureId, taskId },  // 申请方坐标，进审计
  apply?: boolean,        // 缺省 false = dry-run
  commit?: string,        // 可选：删除后用一个提交落地（缺省只删不提交）
})
```

**允许根（白名单，硬编码，不做配置）**：
`~/.lifeos/agents/**`、`~/.lifeos/projects/**`、`<repo>/.lifeos/**`、`<repo>/test/**`。
**一律拒绝**：`~/.lifeos/state/**`、`**/sessions/**`、`**/.git/**`、`~/`（家目录根本身）、任何含 `..` 的路径。

**护栏（顺序固定）**：
1. 路径规范化 + 白名单校验（不通过就逐个报，不"部分执行"）；
2. 主区 `git status --porcelain` 必须为空（否则停：删除会与未提交改动纠缠）；
3. dry-run 输出：每个路径 → 是否存在 / 是否被 git 跟踪 / 文件数 / 体积；
4. `apply` 时：跟踪文件用 `git rm -r`，未跟踪用文件删除；**删完再 `git status` 核对**，与预期清单逐条比对；
5. 结果写 `recordAudit({action:"prune", actor, paths, reason, task, result})`；
6. 回执返回：删了什么 / 跳过了什么 / 失败项。

**不做什么**（明确边界）：
- 不做通配删除（`*`、`**` 一律拒绝，必须逐条路径）；
- 不删 `state/`、`sessions/`、`.git/`；
- 不自动提交（除非调用方显式给 `commit` 文案）；
- 不做"回收站"（回滚靠备份 / git 历史；这是规范 §4 要求申请方写回滚方式的由来）。

## 5 与现有脚本的关系

`scripts/home-clean.mjs` **保留**：它面向"磁盘巡检 + 批量回收"（按体积、按工作区），是**运维视图**；
`lifeos_prune` 面向"具体路径的删除"，是**特权执行通道**。两者不合并（一个按规则扫，一个按清单删），
但 `home-clean` 的 dry-run 输出格式可复用。

## 6 验收（开发完成后怎么判）

```bash
# 1) 白名单：越界路径被拒
lifeos_prune({paths:["~/.lifeos/state/guest.db"], reason:"test", apply:false})   # → 拒绝
# 2) dry-run 不改盘
lifeos_prune({paths:["<某临时文件>"], reason:"test"})   # → 列清单，文件仍在
# 3) apply 真删 + 审计
lifeos_prune({paths:["<某临时文件>"], reason:"清理探针", apply:true})  # → 文件消失，guest_audit 有一行
# 4) 主区脏时拒绝
#（先 touch 一个未提交文件）→ apply → 被拒并说明原因
```

活性：把白名单校验改坏 → 越界用例必红；把 `apply` 默认改成 true → dry-run 用例必红。

## 7 风险与代价

| 风险 | 对策 |
|---|---|
| 误删重要文件 | 白名单 + 逐条路径 + dry-run + 主区干净前置 + 备份习惯（迁移批次已强制备份） |
| 被用作"绕过检视的删除通道" | 只给出厂 Life Agent（`admin` 档 + 不可授出）；每次审计；不自动提交，删除进工作区可被检视 |
| 范围蔓延（越删越多） | 申请 N 个只动 N 个；多出即停 |
| 与合并工具 `git add -A` 的交互 | 删除后**不自动提交**，由调用方决定；若提交，必须先 `git status` 核对 |

## 8 请你拍的三点

1. **要不要开发**（我的判断：要，它是本次缺口的正解，也是 `privileged-actions` 规范落地的第一个工具）；
2. **边界**：白名单就按 §4 那四个根，`state/`/`sessions/`/`.git/` 永久拒绝——够不够？
3. **谁算同意**：dry-run 清单必须贴在对话里，由用户回"同意"（不接受"之前说过可以删"这类前置授权）。