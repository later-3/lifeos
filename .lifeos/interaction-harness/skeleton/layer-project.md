# Agent × 项目

这里是一个 Agent 在某个项目下的空间（协议 §4.2），只属于该 Agent。

- `sessions/`：会话（原始对话记录，属于本层）；
- `feature/`：需求，一个需求一个子目录（`<fid>/`）；**Task 在 `feature/<fid>/tasks/` 下**（协议 §6.5）；
- `concept-space.md`、`flywheel.md`、`specs/`、`cases/`、`knowledge/`、`tools/`、`todo/`、`memory/`、`task-types/`：与其他协作层相同的结构。

默认项目 `workspace` 是 Agent 没有添加任何项目时的交互场所，结构与其他项目相同。

Task 的编号只在**同一个 feature 内**唯一（协议 §3.7）：两个 feature 下各自都有 `0002` 是正常的。
