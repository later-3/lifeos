#!/usr/bin/env python3
# 0008 文档：02 设计 / 05 收尾 / log / task.md
from pathlib import Path

base = Path("/Users/xulater/.lifeos/agents/coder/projects/lifeos/features/f-7oehg56ofam8/tasks/0008-修：AI-→-人的-lane-按-Agent×项目（人-=-agent-同构）/home/agents/coder/projects/lifeos/features/f-7oehg56ofam8/tasks/0008-修：AI-→-人的-lane-按-Agent×项目（人-=-agent-同构）")

(base / "02-design.md").write_text("""# 02 设计 · AI→人的 lane 加项目维（Task 0008）

## 抽象

**lane 坐标 = (owner, 发送方 Agent, 项目)**。原来只有 (owner, 发送方) ——第三维缺失时，
同一个 Agent 无论从哪个项目发消息，都写进"workspace 的那一条"，于是人实体看起来只有一个项目。

## 判据（唯一）

```ts
laneProject(m) = m.projectId ?? "workspace"          // 存量 marker 没有 projectId → workspace
match = m.by === sender && laneProject(m) === targetProjectId
```

- **搜索范围 = 目标项目的 sessions 目录**（`agents/<owner>/projects/<projectId>/sessions`）；
- 即便已按目录收窄，**仍然比较 projectId**：marker 是事实源、目录只是加速；两者不一致
  （手工搬过文件、旧数据）时以 marker 为准——宁可新建，也不投进错项目。

## 取舍

| 问题 | 选择 | 理由 |
|---|---|---|
| 存量 lane 怎么办 | **不动**：无 `projectId` → workspace，继续复用 | 迁移会改写历史会话文件；且"复用不重建"本身可测（B1） |
| 删除 `OWNER_LANE_PROJECT` 常量 | 改为入参 `projectId` | 常量是"写死 workspace"的根因；留着就会有人再用 |
| 未读写哪个项目 | `recordDeliveryUnread(..., lane.projectId)` | 原来是常量写死，会把未读挂到 workspace 行上 |
| 工具说明 | "one persistent conversation per agent" → "**per project**" | 不误导后来者 |
""", encoding="utf-8")

(base / "05-收尾.md").write_text("""# 05 收尾 · AI→人的 lane 加项目维

ID: 0008　状态：**已完成**　日期：2026-12-21

## 完成标准对账（docs/05 §7.3.3）

| 标准 | 结论 | 证据 |
|---|---|---|
| `deliverToOwner` 必填 `projectId`（工具传 `ctx.projectId`） | **达成** | 签名必填；工具 `execute` 传 `ctx.projectId`；返回带真实 `projectId` |
| marker 带 `projectId` | **达成** | `appendCustomEntry(OWNER_LANE_ENTRY, { by, projectId })` |
| 判据 `laneProject(m)=m.projectId??workspace` + `by===sender && laneProject===target` | **达成** | `laneProjectOf()` 单点；匹配处同时比 by 与项目 |
| 搜索范围 = 目标项目目录；扫全项目也比较 | **达成** | 目录收窄到目标项目；匹配谓词里仍比 projectId（marker 为准） |
| 存量 lane 不动、复用不重建 | **达成** | **B1**：把 marker 改写成旧形状（无 projectId）→ 再发一次 → 同 sessionId、jsonl 数不变 |
| 跨项目不串线（位置型断言） | **达成** | **B2**：workspace 与 lifeos 两条 lane 各自落在自己的 `projects/<pid>/sessions`，且互不出现 |
| 删 `OWNER_LANE_PROJECT` 常量 | **达成** | 常量已删；`laneProjectOf` 兜底缺省 |
| 工具说明改「按项目」 | **达成** | description + guidelines 两处 |
| 回归 | **达成** | 全量 3534/3551，8 红与基线逐名一致（零新红） |

## 五类沉淀判定

1. **案例**：留 Task——"常量写死坐标"是这一族 bug 的根因（F1 的 `OWNER_LANE_PROJECT`）。
2. **规范**：**提到共享项目层**（lifeos）——`specs/code/backend/code.md`：**坐标型常量禁止写死**（lane/项目/feature 的维度必须入参），否则新增维度时会出现"看起来在多处、实际只落一处"。
3. **飞轮**：Task 层——"新增维度的四步"：判据单点 → 存量缺省 → 搜索范围收窄 → 位置型回归。
4. **知识+概念空间**：`knowledge/architecture/conversation.md` 的 owner lane 一节补"坐标含项目"（合并时一并）。
5. **工具**：无新增（`laneProjectOf` 是导出函数，供测试与将来读取复用）。

## 工作区

repo 工作区待合并后收口；home 文档随合并入库。
""", encoding="utf-8")

(base / "log.md").write_text("""# log · 0008

## 2026-12-21

- 读 docs/05 §7.3.3 判据（reviewer 版）+ 01-background（F1–F5）。
- 实现：`deliverToOwner` 必填 `projectId`（工具传 `ctx.projectId`）→ marker `{by, projectId}` →
  `laneProjectOf()` 缺省 workspace → 搜索范围收窄到目标项目目录、匹配处仍比 projectId →
  未读用 `lane.projectId`（不再写死）→ 删 `OWNER_LANE_PROJECT` 常量 → 工具说明改「per project」。
- 测试：owner-delivery 8/8（新增 B1 存量复用 / B2 跨项目位置型 / B3 laneProjectOf）。
- 全量 3534/3551，8 红与基线逐名一致（零新红）。
- 0086 P1-b（`writeAllowPaths` 用 `subject.agentId`）在 0010 分支已提交 `47ef0840`，本单不重复。
""", encoding="utf-8")

task = base / "task.md"
t = task.read_text()
t = t.replace("状态：进行中", "状态：已完成")
t = t.replace("当前指针：（下一步做什么 / 卡在哪——状态只写在这里）",
              "当前指针：lane 项目维已完成（见 05）；等合并")
task.write_text(t)
print("docs written")
