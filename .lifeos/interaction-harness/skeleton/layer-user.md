# 人实体（`agents/<id>/`，`kind:"human"`）

这里是**人实体**的根目录（协议 §4.2.1）。人与 AI 实体**同构**——同一个 `agents/<id>/` 根，同一套结构。

- `agent.json`：身份与默认值（`id` / `name` / `kind:"human"` / `avatar` / `createdAt`）；唯一来源；
- `identity.md`：身份正文（读者是人自己——界面 / 文档，不是 prompt）；
- `memory/`：自己的记忆；
- `tools/`：自己的工具；
- `projects/<pid>/`：各项目下的空间（含 `workspace`），结构同 `layer-project.md`。

## 与 AI 实体的差别（只有执行方式）

- **不跑模型**：会话只追加（`sessions/` 同一套存储，§3.10.1）；没有回合 / running / 系统兜底；
- **照常装配**：产物是给人看的那一份（界面 / 文档）；
- **能收到其它实体的消息**（派活的语义对人也成立）。

## 这里没有什么

- **没有第二套目录规范**：不另设项目根、记忆根与结构文件——一律用 Agent 那一份（`layer-agent.md`）；
- **不设默认 Task**：人的会话只带占位指针（`f-default` + `0001`），不物化 `tasks/`（§3.10.1）。
