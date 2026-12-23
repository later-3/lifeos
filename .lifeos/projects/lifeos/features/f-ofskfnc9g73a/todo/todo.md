# todo · f-ofskfnc9g73a

> 一句话待办。完成即删；升级为 Task 时把内容搬进 Task 背景。

| # | 待办 | 卡在哪 / 缺什么 |
|---|---|---|
| 1 | **清掉合并误收的 3 个垃圾文件**（`.probe.md` + `projects/` 副本两件，`43e0a946`） | 缺执行通道：**不得让用户跑命令**。等 `lifeos_prune` 落地（提案 `docs/07-lifeos-prune-提案.md`）后由 life agent 代执行，用户只点同意 |
| 2 | 协议 §3.7.4–3.7.6（验收证据 / 参与者 / 进度五件齐）尚未在 main，只在 `dev/architect/…0002@7af3605c` | 待用户拍：单独 cherry-pick（A）还是跟 0002 一起合（B） |
| 3 | 三处"默认用户跑命令"的旧条文改口径：`development-harness.md:142`、`protocol-reference.md:389-390` | 协议/规范改动要单独 Task，不跟 feature 混 |
| 4 | 全量测试已知红 9 条（沙箱：EPERM 写 config、sandbox-exec 嵌套、真家目录扫描） | 认领为已知红；合并须证失败集逐条相同（已写进 `specs/review/review.md` §6） |
| 5 | `agents.ts` 的 `identity.md` 用法文档（`identity.md:110`）补 `--scope` 说明 | 属 T3 批次 |
| 6 | `src/migrations/scope.ts` 的 `active` 是**进程级**变量：并发/多实例下不隔离 | 评估是否需要 AsyncLocalStorage；当前 CLI 单进程可接受 |
| 7 | `runIdentityMigration` 的 `leftover` 只警告不回滚（迁移后残留目录不自动清） | 评估是否要 `--strict` 模式 |
| 8 | 合并工具「合入前存档」用 `git add -A`，会静默收 untracked（本次事故根因） | 改 `git add -u` 或排除 untracked；独立小 Task |