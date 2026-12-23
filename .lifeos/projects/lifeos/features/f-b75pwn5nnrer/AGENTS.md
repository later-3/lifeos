# feature/

需求（协议 §3.7）：一个需求一个子目录，目录名就是 `featureId`（`f-` 开头）。

- 共享层 `projects/<pid>/feature/` 是**权威**：`feature.json` 记成员与 Task，`docs/` 放需求文档；
- Agent 层 `agents/<aid>/projects/<pid>/feature/` 是**指针**：`feature.json` 只写 `sharedPath`，`tasks/` 放这个 Agent 在本需求下的 Task；
- `f-default` 是"没有需求归属"的落点（`feature.json` 里 `"synthetic": true`），存量 Task 全归它。
