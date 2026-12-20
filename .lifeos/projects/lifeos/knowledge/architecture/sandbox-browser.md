# 沙箱里跑不动浏览器时怎么办（参考实现的做法）

> 角色：知识（跨任务事实）　状态：现行（2026-12-20）
> 场景：Task 0007 / 左栏用户树前端验证受阻时记录；**以后遇到"沙箱里某个程序跑不动"先读本卡，别再临场试参数或让人手动跑。**

## 1 现象

`sandbox-exec`（0068 · P2）下启 Chromium（Playwright 的 `frontend/test/*`）→ **SIGSEGV**（`signal=SIGSEGV`，`exitCode=null`）。

- 四种启动参数全部失败：默认 / `--no-sandbox` / `--disable-gpu` / `--single-process`（architect 2026-12-20 实测）→ **不是 Chromium 自身沙箱的问题**；
- seatbelt 在**启动阶段**就拒了它需要的 mach/XPC（或 JIT 相关）能力；
- **诊断被挡**：`log show --predicate '… sandbox … deny'` 在沙箱内直接 `log: Cannot run while sandboxed` ——
  **Agent 侧读不到自己的拒绝日志**，只能盲试。

## 2 参考实现：`sandbox-runtime`（Anthropic `srt`）

我们凭据规则就是抄它的（`references/index.md`：`sandbox-runtime`，`main @ aa9f6f3`，2026-07-22，只读源码；
本地路径 `~/.lifeos/reference/sandbox-runtime`）。

| 机制 | 源码位置 |
|---|---|
| **宿主侧**（非沙箱进程）`log stream` 监听内核 sandbox violation，逐条回调 | `src/sandbox/macos-sandbox-utils.ts:974-1090`（注释原文 "Start monitoring macOS system logs for sandbox violations"） |
| 噪声过滤：`diagnosticd` / `analyticsd` / `mDNSResponder` 一律丢 | 同文件 `:1030-1036` |
| 允许项**按需追加**：`allowMachLookup`（支持前缀通配）、`allowAppleEvents`、`enableWeakerNetworkIsolation` | 同文件 `:515-547`；配置项文档 `src/sandbox/sandbox-config.ts:691` |
| 违反项回报（带 command / timestamp），由使用者决定加什么 | 同文件 `:1060-1068` |

**结论**：srt 的解法是「**诊断出缺什么 → 精确允许什么**」，**不是关沙箱**。

## 3 标准动作（写死，不再临场发挥）

1. 沙箱里某个程序跑不动 → **先采集拒绝项**（在**宿主侧**，不在沙箱内）；
2. 按 `mach-lookup` / `file-read` / `file-write` 分组去重，交架构**逐条**判断能不能允许；
3. 在 profile 里**加精确允许**，并补一条"这条允许是必要的"的测试；
4. **不得**以"关沙箱"或"让人在自己的终端跑一次"作为解法——那是把验证手段废掉，不是修好。

## 4 落地

- 采集器与取证脚本：**Task 0007**（`src/sandbox/violations.ts` + `scripts/sandbox-diag.mjs`，默认关闭，`diagnostics:"on"` 才起）；
- 相关但不同的事：**测试豁免通道**（#204）是**策略变更**，须由用户拍板，不属于本卡的标准动作。
