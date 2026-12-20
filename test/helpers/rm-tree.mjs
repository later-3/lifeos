// rm 的持久解（Task 0006 · C515 竞态）：**重试**是为 ENOTEMPTY/EBUSY 设计的（Node 文档：
// recursive 时对 EBUSY/EMFILE/ENFILE/ENOTEMPTY/EPERM 重试）——后台写入源（日志链、
// 服务关闭回调、行补丁）在 rm 的 readdir 与 rmdir 之间落了一笔 → ENOTEMPTY → 重试后第二遍
// readdir 把新文件也收进来 → 删干净。固定 `.tmp` + flushLogs 只收了"已知写入源"，
// 收不住"模块链之外的晚到写入"。
import { rm } from "node:fs/promises";

export const rmTree = (dir, opts = {}) =>
  rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50, ...opts });
