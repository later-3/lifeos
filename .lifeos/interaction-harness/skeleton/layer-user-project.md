# 人实体 × 项目（`agents/<id>/projects/<pid>/`）

人实体在某个项目下的空间（协议 §4.2.1、§5.1），与 Agent × project **同一个结构**（`layer-project.md`）——没有第二套目录规范。

- 目录名 `<pid>` = 全局项目 `projects/<pid>/project.json` 的 `id`（与 Agent 侧绑定的同一个 pid，§5.3）；
- `sessions/`：会话（只追加、不跑模型，§3.10.1）；
- `features/<fid>/tasks/`：需求与 Task（Task 在 `tasks/` 下，§6.5）；
- `concept-space.md`、`flywheel.md`、`specs/`、`cases/`、`knowledge/`、`tools/`、`todo/`、`memory/`：与其他层相同。

`workspace` 也是一个 `<pid>`（它本身就是全局项目），所以这份说明对 `agents/<id>/projects/workspace/` 同样成立。

## 这里没有什么

- **没有第二套结构**：不要按旧的"四样目录"裁剪——与 Agent × project 同构（`layer-project.md`）；
- **不强制默认 Task**：人实体项目层不要求默认 Task（人不跑模型，会话指针是占位，§3.10.1）。
