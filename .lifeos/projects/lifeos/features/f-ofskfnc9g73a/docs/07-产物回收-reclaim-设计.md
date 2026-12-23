# 07 产物回收（reclaim）：架构判断与工具设计（第二版，取代"万能 prune"）

> 角色：需求（feature）　类型：文档　状态：**待用户审核**
> 第一版是**单点思维**（"我这次删不掉 3 个文件，所以造一个删文件的工具"）。用户指出：
> 「你要站在 Life OS 的角度去思考工具的设计与使用，而不是以你刚才遇到的问题单点去解决——
> 那样可能你刚好用了，但以后再也没人用，或者引发很多问题。」
> 本版从"系统里有哪些会失效的产物、它们各自的归属通道是什么"重新推。

## 1 先把对象数完：谁会产生"需要回收的东西"

实测 `~/.lifeos` = **26G**：`reference` 16G · `agents` 8.4G · `tmp` 857M · `logs` 122M · `state` 66M · `attachments` 34M · `media` 1.4M · `projects` 11M。

| # | 产物 | 会不会失效 | 现在谁负责回收 | 缺口 |
|---|---|---|---|---|
| 1 | **Task 工作区**（`repo/` `home/`） | 合并后即失效 | `lifeos_merge` 合并并删工作区 | 无（脏工作区例外） |
| 2 | **工作区内的依赖/构建产物** | 随 #1 | 随 #1 | 无 |
| 3 | **主区里被误收/残留的文件**（已跟踪） | 是 | **无** | **有**（本次事故） |
| 4 | **主区里的 untracked 临时产物** | 是 | **无**（本次 `.probe.md` 就是这样产生） | **有** |
| 5 | **`tmp/` 下的一次性目录**（857M） | 是 | **无策略** | **有** |
| 6 | **演练副本 / 备份目录**（`~/lifeos-backup-*`、`~/lifeos-rehearsal-*`） | 超期即失效 | **无**（实测还留着 `lifeos-backup-hermes-todesk-20261126`） | **有** |
| 7 | **`reference/` 下未登记的克隆**（16G 的大头） | 登记撤销即失效 | 只有 `pnpm reference:check` 能查 | 部分 |
| 8 | **`logs/` 滚动日志** | 超期即失效 | 已有滚动（按模块） | 无 |
| 9 | **`state/` `sessions/` 运行数据** | 有自己的语义 | 各自模块（如 `deleteSession`、孤儿未读清理） | **不适用回收工具** |
| 10 | **`attachments/` `media/` 用户资产** | 通常不失效 | — | **禁止通用回收** |
| 11 | **记忆条目** | 用户显式删除 | `lifeos_memory_delete` | 无 |
| 12 | **孤儿实例 / 残留进程** | 是 | `lifeos_instance_doctor` 只**检查**，动作要人做 | **有**（又一处"要用户动手"） |

**结论：缺口不是"一个删文件的工具"，而是 4 类产物没有回收策略**：#3 #4 #5 #6（#7 半个，#12 是另一回事）。

## 2 再判一层：这 4 类危险度不一样，不能共用一个工具

| 类型 | 危险度 | 可回滚 | 该走的通道 |
|---|---|---|---|
| **已跟踪文件**（#3） | 高（删错 = 改了已交付事实） | ✅ git 历史 | **git 语义**：`git rm` + 提交。绝不能给"裸删文件"的通道 |
| **untracked 临时产物**（#4） | 中（误删丢的是过程） | ❌ | 需要服务端 unlink 能力，但**必须限定在 Task 目录内** |
| **可再生副本**（#5 #6：tmp、演练、备份） | 低 | ❌（但可重建） | **策略化批量回收**（按 TTL / 目录根） |
| **参考克隆**（#7） | 低 | ✅（可重拉） | 按登记表剔除（`reference:check` 的反向动作） |

⇒ 一个"`prune(paths[])` 任意删"的万能工具会把这四种风险压成一种，**既不够用也不安全**（这也是上一版的问题）。

## 3 于是：**回收是一个能力族，按对象归属拆，每层一个入口**

```
产物失效
  ├─ 在 Task 工作区里        → lifeos_merge（已有：合并即回收）
  ├─ 是「已跟踪文件」        → lifeos_git_rm（新，窄）→ 走正常合并落地
  ├─ 是「untracked 临时产物」 → 同上，但路径限定在该 Task 目录内
  ├─ 是「可再生副本/过期备份」→ lifeos_reclaim（新，策略驱动）
  └─ 是运行数据 / 用户资产    → 不回收（各模块自己的语义 / 用户的东西）
```

### 3.1 `lifeos_git_rm`（窄：只有"从版本里移除"这一个职责）

| 项 | 内容 |
|---|---|
| 解决什么 | 已跟踪文件被误收/残留；Agent 无 unlink 通道，用户不该跑命令 |
| 触发场景 | **S1 合并误收**（合并后 `git status`/检视发现不该进来的文件）；**S2 收尾残留**（Task 目录里已跟踪的中间产物） |
| 作用范围 | **只能删"某个 Task 目录内"的路径**（`agents/<id>/projects/<pid>/features/<fid>/tasks/<NNNN>/**`），其它一律拒 |
| 参数 | `{ agentId, projectId, featureId, taskId, paths[], reason, apply? }`，`apply` 缺省 false |
| 实现 | `git rm -r <paths>`（跟踪的）/ `unlink`（未跟踪的）；**删除只发生在该 Task 的工作区**，随后由 Life Agent 用 `lifeos_merge` 落地 → 天然进提交、可检视、可 `git revert` |
| 审计 | `recordAudit({action:"git_rm", actor, task, paths, reason})` |
| **不做** | 不删产品代码/文档/协议（那是"改产品"，走正常 Task）；不删其它 Task 的目录；不删 `state/` `sessions/`；不接受通配 |

### 3.2 `lifeos_reclaim`（策略驱动：回收可再生 / 已过期的东西）

| 项 | 内容 |
|---|---|
| 解决什么 | 临时目录、演练副本、过期备份会无限积压（实测 26G 里 `tmp`+备份占大头；备份目录还有历史残留） |
| 触发场景 | **S3 定时巡检**（示例：每周）/ **S4 迁移与演练之后** |
| 作用范围 | **枚举的 scope，不是路径**：`tmp`（`~/.lifeos/tmp/**`，超龄 N 天）· `rehearsal`（`~/lifeos-rehearsal-*`，超龄 N 天）· `backups`（`~/lifeos-backup-*`，保留最近 K 份）· `references`（`reference/` 下未在登记表里的克隆） |
| 参数 | `{ scope, dryRun?（缺省 true）, keep?, olderThanDays? }` |
| 实现 | 先按 scope 的**固定判据**扫出清单（判据写死在代码里，不给用户填正则/通配）→ 贴清单 → 用户同意 → 删 |
| **不做** | 不删 `agents/` `projects/` `state/` `attachments/` `media/`；不接受任意路径；不做 `rm -rf *` |

### 3.3 另一处同类缺口（不在本工具内，登记）

`lifeos_instance_doctor` 只**检查**孤儿实例/残留进程，动作要人做（`instance-doctor.ts:4` 明确"不 kill"）——
这是同一个病的第 5 处。是否给它加"确认后 kill"的动作，另行评估（**重启/杀进程已有 `lifeos_instance_restart`**，可能只需把 doctor 的结论接进去）。

## 4 但先治本：不产生，比能清理更重要

| 治本项 | 现状 | 改法 |
|---|---|---|
| 合并工具收 untracked | `src/task-merge.ts:194-200` 用 `git add -A` | 改 `git add -u`；合入前 `git status --porcelain` 必须为空（**本次事故的真实根因**） |
| 临时文件没地方放 | Agent 常写在 Task 目录里 | 规范：临时产物一律 `$TMPDIR`（`/tmp` 被守卫拒）或 `~/.lifeos/tmp/<task>/` |
| 备份/演练没有保留策略 | 靠人记 | 交给 `reclaim` 的 `backups`/`rehearsal` scope + 定时巡检 |

**顺序建议**：先治本（1 天）→ 再 `lifeos_git_rm`（半天，解决存量 3 个文件与将来误收）→ 最后 `lifeos_reclaim`（1 天，解决 857M 级积压）。

## 5 判据（怎么知道设计对了）

1. **职责唯一**：`git_rm` 只做"从版本里移除"；`reclaim` 只做"按策略回收可再生对象"。两者没有交叠。
2. **范围可枚举**：`git_rm` 限 Task 目录；`reclaim` 限 4 个 scope。**没有一处接受任意路径/通配**。
3. **可回滚**：`git_rm` 走 git（可 revert）；`reclaim` 只碰可再生对象（最坏重拉/重建）。
4. **用户只点头**：两个工具都 dry-run 优先，清单贴对话，用户回"同意"。
5. **不重造**：工作区回收仍归 `lifeos_merge`，不复制一份。

## 6 待你拍

| # | 点 | 我的建议 |
|---|---|---|
| 1 | 先治本（合并工具 `git add -u`）还是先补工具？ | **先治本**，否则补完工具还在持续产生垃圾 |
| 2 | 两个工具（`git_rm` 窄 + `reclaim` 策略）够不够，还是要合成一个？ | **两个**；合成会重蹈"万能删" |
| 3 | `reclaim` 的 scope 就 4 个（tmp/rehearsal/backups/references）？ | 是；`agents/state/attachments/media` 永久排除 |
| 4 | 定时巡检归 who | Life agent 的 schedule（它已有 `lifeos_schedule_*`） |