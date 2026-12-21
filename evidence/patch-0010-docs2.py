#!/usr/bin/env python3
# 0010：05 追加 docs/07 + docs/08 的更正记录
from pathlib import Path

p = Path("/Users/xulater/.lifeos/agents/coder/projects/lifeos/features/f-7oehg56ofam8/tasks/0010-项目归属-A：owner-字段闭环-+-人的项目派生（后端）/home/agents/coder/projects/lifeos/features/f-7oehg56ofam8/tasks/0010-项目归属-A：owner-字段闭环-+-人的项目派生（后端）/05-收尾.md")

addition = """
## 追加：docs/07 + docs/08 的更正（2026-12-21）

| 更正 | 落地 | 证据 |
|---|---|---|
| human 项目源 = 全局注册表 ∩ owner（**不用** users 镜像） | `listHumanOwnedProjects` 从 registry 派生 | 派生用例 + 活性（删物化仍在） |
| human 不建 daily Task：f-default/0001 纯指针，`taskIndexOf` 不查盘 | `createSession` 跳 `ensureDefaultTask`；`taskIndexOf` 对 human 返回空索引 | 「不物化 daily Task」用例 + A0 更新 |
| `/api/projects` 下发 `owner`；`hiddenProjectIds` 对 human 忽略 | `workbench.globalProjects` 带 `ownerOf`；human 分支提前返回（不读 hidden） | typecheck + 人类骨架用例 |
| **owner 必须显式传**（docs/08）：归属 = 请求者，不是执行者 | `registerGlobalProject(path, name, owner, executor?)`；registry 不再推断；缺省只在 `ownerOf` 兜底老数据 | 往返用例 + 「owner=agent 自动物化」用例 |
| 执行者自动参与 | 注册时按 `executorAgentId` 物化；**bind 路径不传**（绑定本身即参与，且预先物化会破坏 422 回滚） | project-bind 422 用例（先红后绿） |

**全量**：3531/3548，8 红与基线逐名一致（`0003 M1` 曾偶发一次红，单独跑 2/2 绿，判为环境偶发）。
"""

if "docs/07 + docs/08 的更正" not in p.read_text():
    p.write_text(p.read_text().rstrip() + "\n" + addition)
    print("05 addendum written")
else:
    print("already present")
