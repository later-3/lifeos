# todo · f-ofskfnc9g73a

> 一句话待办。完成即删；升级为 Task 时把内容搬进 Task 背景。
> **2026-12-25 收尾时核销**：8 条里 4 条已随各批完成（#1 #2 #5 #8），保留 4 条仍成立的；
> 新增 1 条（identity.md 知识文档过期）。已完成的删掉，不再列。

| # | 待办 | 卡在哪 / 缺什么 |
|---|---|---|
| 1 | 三处"默认用户跑命令"的旧条文改口径（`development-harness.md:142`、`protocol-reference.md:389-390`、`agent-universal.md:241`） | 协议/规范改动要单独 Task，不跟 feature 混；B7 未做 |
| 2 | 全量测试已知红（C004 测试 wrapper TMPDIR；沙箱下 41 红；sandbox-e2e 4、scroll-anchor 等） | 认领为已知红；合并须证失败集逐条相同（`specs/review/review.md` §6）；修见 todo #204 |
| 3 | `src/migrations/scope.ts` 的 `active` 是**进程级**变量：并发/多实例下不隔离 | 当前 CLI 单进程可接受；出现进程内并发再改（AsyncLocalStorage / 显式传参） |
| 4 | `runIdentityMigration` 的 `leftover` 只警告不回滚（迁移后残留目录不自动清） | 评估是否要 `--strict` 模式 |
| 5 | `knowledge/architecture/identity.md` §9 仍写 `users/<ownerId>/`、`user.json` 为「只读遗物」 | A3–A7 之后**过期**：users/ 已退场、user.json 已无 —— 下一批动该文档时改到现状（`agents/<ownerId>/`） |
