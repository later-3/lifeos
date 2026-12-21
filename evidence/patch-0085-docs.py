#!/usr/bin/env python3
# 0085：task.md 状态 + log
from pathlib import Path

t = Path("/Users/xulater/.lifeos/agents/coder/projects/lifeos/features/f-bhbk56tf7gmx/tasks/0085-规范+机制：外部工具包装层（lifeos_ext_-，先落-agent-reach）/home/agents/coder/projects/lifeos/features/f-bhbk56tf7gmx/tasks/0085-规范+机制：外部工具包装层（lifeos_ext_-，先落-agent-reach）")

task = t / "task.md"
s = task.read_text()
s = s.replace("状态：进行中", "状态：已完成（5dca86b1；含 0087 修订 27d564fc）")
s = s.replace(
    "当前指针：（下一步做什么 / 卡在哪——状态只写在这里）",
    "当前指针：机制+首个包装+知识已交付；等合并（含 0087 修订 27d564fc）→ 重启后可在会话里直接试 lifeos_ext_agent_reach",
)
task.write_text(s)

(t / "log.md").write_text("""# log · 0085

## 2026-12-21

- 机制（5dca86b1）：`src/ext-tools.ts` 的 `runExtTool` 实现六条统一处理（HOME 重定向 / 白名单 / 审计 /
  错误归一 / 超时 60s 上限 300s / 输出各截 32KB）；`renderExtResult` 统一工具返回文本。
- 首个包装：`lifeos_ext_agent_reach`（白名单 channels/search/read/doctor；login/add/update 拒）。
- 审计动作 `ext_tool_run` 注册；`TOOL_POLICY` 为 `all`。
- UT `test/ext-tools.test.mjs` 8/8；真机 `doctor` 在隔离家目录成功（189ms），状态落 `state/ext/agent-reach/`，
  `login` 被拒。
- 知识：`knowledge/architecture/external-tools.md`（六条 + 加工具步骤 + 现有包装表）。

## 顺带修回归

- 全量测试抓到 `send-contract B-2` 红：**我上一单 0087 的写侧闸过严**——`created === false` 在写时分不开
  "同 lane 复用"（合法，B-2 要求留边）与"给陌生会话发消息"（用户报的 bug）。撤掉写侧闸、保留读侧闸
  （`0087@27d564fc`），cherry-pick 进本单（`15c358e4`）验证：40/40。
- 教训：写侧没有判别信息时不要在写侧猜（与 0086 C521 同族）。
""")
print("task/log written")
