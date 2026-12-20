### 6c.3 沙箱内跑不动浏览器时怎么办（参考实现的做法，2026-12-20 记录）

**问题**：`sandbox-exec` 下启 Chromium（Playwright 的 `frontend/test/*`）→ **SIGSEGV**（`signal=SIGSEGV`，exitCode=null）；
四种启动参数（默认 / `--no-sandbox` / `--disable-gpu` / `--single-process`）全部失败 → **不是 Chromium 自身 sandbox 的问题**，
是 seatbelt 在启动阶段就拒了它需要的 mach/XPC（或 JIT 相关）能力。
**诊断被挡**：`log show --predicate '… sandbox … deny'` 在沙箱内直接 `log: Cannot run while sandboxed`——
**Agent 侧读不到自己的拒绝日志**。

**参考实现：`sandbox-runtime`（Anthropic `srt`）** —— 我们凭据规则就是抄它的（见 `references/index.md` 该行：
`main @ aa9f6f3`，2026-07-22，只读源码）。它遇到同类问题的做法是**诊断 → 精确允许**，不是关沙箱：

| 机制 | 源码位置（`~/.lifeos/reference/sandbox-runtime`） |
|---|---|
| **宿主侧**（非沙箱进程）`log stream` 监听内核 sandbox violation，逐条回调 | `src/sandbox/macos-sandbox-utils.ts:974-1090`（注释原文 "Start monitoring macOS system logs for sandbox violations"） |
| 噪声过滤：`diagnosticd` / `analyticsd` / `mDNSResponder` 一律丢 | 同文件 `:1030-1036` |
| 允许项**按需追加**：`allowMachLookup`（支持前缀通配）、`allowAppleEvents`、`enableWeakerNetworkIsolation` | 同文件 `:515-547`（配置项文档在 `src/sandbox/sandbox-config.ts:691`） |
| 违反项回报给使用者（带 command / timestamp），由人决定加什么 | 同文件 `:1060-1068` |

**由此定的标准动作（写进本卡，别再临场想）**：
1. 沙箱里某个程序跑不动 → **先采集拒绝项**（宿主侧，不在沙箱内）；
2. 按 `mach-lookup` / `file-read` / `file-write` 分组去重，交架构逐条判断"能不能允许"；
3. 在 profile 里**加精确允许**（沙箱继续开着），并在测试里钉"这条允许是必要的"；
4. **不得**以"关沙箱"或"让人手动跑"作为解法——那是把验证手段废掉，不是修好。

**落地**：采集器与取证脚本见 Task 0007（`scripts/sandbox-diag.mjs` + `src/sandbox/violations.ts`，默认关闭）。
