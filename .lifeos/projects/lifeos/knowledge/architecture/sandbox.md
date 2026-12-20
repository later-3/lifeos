# 沙箱（seatbelt）运行时

> 背景：Agent 的 bash 命令被 0068 沙箱（macOS seatbelt profile）包裹。
> 本文件记录运行时的行为、已知限制、以及遇到 SIGSEGV / EPERM 时的标准动作。

## 遇到 SIGSEGV / EPERM 时的标准动作

1. **跑取证脚本**：`node scripts/sandbox-diag.mjs "被测命令"`（必须在**宿主终端**跑，Agent 的 bash 在沙箱内跑不了 `log` 命令）
2. **把拒绝项交架构判断** → 加精确允许（不是关沙箱）
3. **不要**引入"测试豁免开关"（那是用户的策略决定）

## 已知限制

- Agent 侧跑 `log show` / `log stream` → 被拒（"Cannot run while sandboxed"）
- Chromium 在沙箱内启动 → SIGSEGV（缺 mach/JIT 允许项；srt 通过 allowMachLookup 前缀通配解决，我们尚未加）

## 参考实现

- `~/.lifeos/reference/sandbox-runtime/src/sandbox/macos-sandbox-utils.ts`（Anthropic srt）
- 允许项按需追加：`allowMachLookup`（前缀通配 `:540-547`）、`allowAppleEvents`、`enableWeakerNetworkIsolation`
