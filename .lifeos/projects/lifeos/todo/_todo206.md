- [ ] #206（2026-12-20 · 0006 验收留尾巴）**`TOOL_SETS` 全角色不含 `lifeos_agent_rename` 的一行断言**
  0006 已合 r3docs（`38ffff03`），但 architect 要求的第三条判据只做了一半：
  已有 ①`TOOL_POLICY` 含它 ②`effectiveToolsOf(lifeosagent)` 含它 ③非 admin 也含它；
  **缺**：`TOOL_SETS` 每个角色的清单**都不含**它（结构性安全的唯一钉）。
  为什么必须有：guest 轮的工具 = `TOOL_SETS[role]`（`tool-loadout.ts:33` 注释："TOOL_SETS 不含 lifeos_*"）。
  今天安全性来自"没人往里加"，**不是来自结构**——有人往 `TOOL_SETS` 里加一行，guest 就能改名，且现有用例全绿。
  要做：`assert(!TOOL_SETS.viewer.includes("lifeos_agent_rename"))` 等全角色循环一行 + 活性（往 TOOL_SETS 加一行 → 红）。
  触发：下一次 coder 在该文件附近有改动时顺手补（不必单独开单）。
