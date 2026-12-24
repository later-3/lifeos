# 上下文压缩：机制事实

> 角色：知识　类型：架构事实　状态：现行（2026-11-26 建立，Task 0041）
>
> 本文记录 **Pi SDK 1.6.0 的上下文压缩机制**（触发、切点、摘要、配置、失败路径）的源码事实。
> 只写"它是什么"，不写"我们该怎么做"（后者在 `specs/` 与 Task 0041 的 `02-design.md`）。
> 源码位置：`node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/`（**未压缩的 JS**，比 bundle 好读）。

## 0 一句话

**Pi 的压缩 = 到阈值时，把"切点之前"的历史序列化成一个大 user 消息，让模型写一份 7 段结构化摘要，
然后把摘要 + "切点之后"的保留段作为新上下文落盘。**

## 1 数据模型

一次压缩在会话文件里追加**一条** entry：

```json
{
  "type": "compaction",
  "summary": "## Goal\n...",
  "firstKeptEntryId": "<保留段第一条的 id>",
  "tokensBefore": 902829,
  "usage": { "…摘要调用的用量…": "" },
  "details": { "readFiles": ["…"], "modifiedFiles": ["…"] }
}
```

**投影规则**（`session-manager` 的 `buildSessionProjection`）：取最新一条 `compaction`，
它的 `firstKeptEntryId` **之前**的条目全部不进模型上下文；摘要本身作为一条
`compactionSummary` 消息插在保留段之前。

## 2 触发：三个时机、三个 case

### 2.1 三个时机

| # | 时机 | 入口 |
|---|---|---|
| 1 | 每轮回复后 | `_checkCompaction(lastAssistant)` |
| 2 | 每次发请求前 | `_compactBeforeNextAssistantResponse` |
| 3 | 用户手动 | `Session.compact()`（`/compact`、`POST .../compact`） |

### 2.2 `_checkCompaction` 的三个 case（`agent-session.js:2519-2610`）

```
先跳过：aborted / 早于最新 compaction / 换了模型
│
├─ case 1+2：溢出恢复
│    contextOverflow || recoverableLength
│    → _omitRecoveryAttempt(msg)   ← 写 context_edit 屏蔽这条消息
│    → _runAutoCompaction("overflow", willRetry)
│    → 若 _overflowRecoveryAttempted 已为 true：报
│       "Truncated response recovery failed after one compact-and-retry attempt"
│       且**不再尝试**
│
└─ case 3：阈值压缩（无重试）
     contextTokens > contextWindow - reserveTokens
     → _runAutoCompaction("threshold", false)
```

### 2.3 判据

```js
function shouldCompact(contextTokens, contextWindow, settings) {
  if (!settings.enabled) return false;
  return contextTokens > contextWindow - settings.reserveTokens;
}
```

**`contextTokens` 从哪来**（`compaction.js:118-160` + `agent-session.js:2582-2606`）：

| 条件 | 用什么 |
|---|---|
| 会话里有**任何** `context_edit` | **全量估算**（`estimateProjectedContextTokens`） |
| 否则，最后一条 assistant 是 `error` 或 usage 为 0 | 估算（`estimateContextTokens`） |
| 否则 | **真实 usage**：`calculateContextTokens(lastUsage)` |

`calculateContextTokens(usage) = usage.totalTokens || input + output + cacheRead + cacheWrite`

**`context_edit` 从哪来**：只在**失败恢复**路径产生 ——
`agent-session.js:2573`（溢出恢复）与 `:3219`（自动重试前）。正常回合不产生。

### 2.4 已知的死锁形状

三个机制叠起来会形成自我维持的锁：

| 锁 | 机制 | 位置 |
|---|---|---|
| 1 | 有 `context_edit` → 弃用真实 usage → 用估算 → 估算若偏低则判"不用压" | `:2582-2606` |
| 2 | `_overflowRecoveryAttempted` **只在成功时复位**：收到 user 消息（`:791`）或"非 error 且非 length 的 assistant"（`:839`）才清零 | `:791`、`:839` |
| 3 | 锁 2 成立后只报错、不再尝试 | `:2549-2565` |

**效果**：会话一旦因溢出失败过一次，就可能永久失去自愈能力。
**自然出口**：用户发一条新消息（锁 2 复位），或在上下文尚未真正爆掉时手动 `compact()`。

**实测频率**（Task 0041 §12）：229 个会话里与压缩相关的失败只有 **3 个（1.3%）**，
且 229 个会话里只有 **26 个**上下文估算超过 800k（才可能触发压缩）。所以这个形状真实存在，但很少发生。

## 3 切点

`findCutPoint(entries, startIndex, endIndex, keepRecentTokens)`（`compaction.js:333-378`）

**算法**：从**最新**往回累加估算 token，累到 `keepRecentTokens` 就停，在该处切。

| 规则 | 细节 |
|---|---|
| 能在哪切 | `user` / `assistant` / `bashExecution` / `custom` / `branchSummary` / `compactionSummary` |
| **不能**在哪切 | `toolResult`（必须跟它的 toolCall 在一起） |
| 切在 assistant 上 | 它的 toolResult 在后面，会被完整保留 |
| 切在轮中间（split turn） | 额外生成一份**"轮前缀摘要"**（`TURN_PREFIX_SUMMARIZATION_PROMPT`），保证不丢当前轮的开头 |
| 相邻无内容的 entry | 往回并入，避免留下孤立元数据 |

## 4 摘要

### 4.1 摘要请求怎么构造（`compaction.js:490-560`）

```
<conversation>
  [User]: …
  [Assistant]: …                            ← 只输出有 text 的
  [Assistant tool calls]: name(args); …     ← arguments 全量 JSON
  [Tool result]: …                          ← **每个截断到 2000 字符**
  …
</conversation>

<previous-summary>                            ← 有旧摘要时才有
  …
</previous-summary>

<SUMMARIZATION_PROMPT 或 UPDATE_SUMMARIZATION_PROMPT>
```

**关键事实**（决定摘要请求多大）：
- `TOOL_RESULT_MAX_CHARS = 2000`（`utils.js:83`）—— toolResult 被截断；
- **thinking 完全不输出**（`utils.js:108` 注释：replayed thinking 常常不在模型的活跃上下文里）；
- 有旧摘要时用 **UPDATE 模板**做增量合并，不是从头再写。

**实测规模**（Task 0041 §2.5）：一个 2,348 条消息、上下文 99.5% 的会话，要摘要的 2,108 条
序列化后是 **1,764,680 字符**（原始约 3,488,972，被 toolResult 截断吃掉近一半），
估算 input ≈ 505,908 token，`clampMaxTokensToContext` 给出 **maxTokens = 384,000**。
→ **摘要请求通常有充足空间**，不会因为"上下文已满"而必然失败。

### 4.2 摘要的固定 7 段结构（`compaction.js:379-446`）

```
## Goal
## Constraints & Preferences
## Progress   (### Done / ### In Progress / ### Blocked)
## Key Decisions
## Next Steps
## Critical Context
```

要求"保留精确的文件路径、函数名、错误消息"。

### 4.3 摘要的失败判据（`compaction.js:463-472`）

```js
export function getSummarizationFailure(response, label) {
  if (response.stopReason === "error")  return `${label} failed: …`;
  if (response.stopReason === "length") return `${label} failed: generation hit the token cap and the summary is incomplete`;
  return undefined;  // 只有 stop / toolUse 才算成功
}
```

**`length` 一律算失败**——不完整的摘要不许写成 checkpoint。另有：摘要里出现 `toolCall` 也报错。

## 5 配置

`SettingsManager.getCompactionSettings(model)` 返回：

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 自动压缩总开关 |
| `reserveTokens` | **16384** | 窗口底部留多少（阈值 = `window − reserveTokens`） |
| `keepRecentTokens` | **20000** | 切点之后保留多少 token 的原文 |

读取位置：`~/.lifeos/config/settings.json`（我们的家目录里**目前不存在这个文件** → 全部走默认值）。
支持 `compaction.modelOverrides[<provider/model>]` 按模型覆盖。

**固定值的实测后果**（Task 0041 §9）：`reserveTokens = 16384` 占窗口的比例从
**76,800 窗口的 21.3%** 到 **1,000,000 窗口的 1.6%** —— 两端都不合适。

## 6 事件

Pi 会发这两个事件（`agent-session`）：

| 事件 | 何时 |
|---|---|
| `compaction_start` | 开始压缩，带 `reason`（`manual` / `threshold` / `overflow`） |
| `compaction_end` | 结束，带 `result`（成功）或 `errorMessage`（失败） |

**Life OS 现状**：`src/stream-events.ts` 的 `toStreamEvent` **不处理这两个事件** —— 压缩对用户完全不可见。

## 7 与 pi-ai 的关系：两个估算常数

| 常数 | 位置 | 用途 |
|---|---|---|
| `chars / 4` | `compaction.js:200-215` `estimateTokens` | 判断**该不该压缩**、找切点 |
| `chars / 3.5` | `pi-ai/dist/utils/estimate.js:2` | 算**输出上限**（`clampMaxTokensToContext`） |

两者**用在不同层**，不是同一处的不一致。`pi-ai` 那个还会预留 15% 或 4096 token 的余量：

```js
const CONTEXT_SAFETY_TOKENS = 4096;
const CONTEXT_SAFETY_RATIO  = 0.15;
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32768;

margin = max(4096, ceil(input * 0.15));
room   = contextWindow - input - margin;
if (room < 32768) room = min(32768, contextWindow - input - 4096);
maxTokens = min(model.maxTokens, max(1, room));
```

**注意**：`input` 用的是**估算**，不是真实 usage。所以上下文很满时 `room` 会变成负数，
最终 `maxTokens` 被压到很小（实测一个会话被压到 **641**）。

## 8 参考基线（横向对照）

| 维度 | Pi SDK | open-webui | opencode | LibreChat |
|---|---|---|---|---|
| 判据 | `window − 16k` | 绝对 80k（可配） | `window − max(15%, 16k)` | 按 maxContextTokens 硬塞 |
| token 来源 | 真实 usage，**有 ctx_edit 就退化估算** | 优先真实 usage | 有 measured 用 measured | 每条消息 tokenCount |
| 保留 | 最近 20k token | 最近 40% 条数 | 40% 预算 + buffer | 塞满为止 |
| 摘要 | 7 段结构化 + 增量 | 可配模板（3 占位符） | 结构化 + **多层降级** | 无（纯截断） |
| 装不下时 | **直接失败** | 降级为不压缩 | **按 0.85→0.35 收缩重试** | 不适用 |
| 后台预计算 | 无 | 无 | **有**（提前 60k） | 无 |
| 默认开关 | 开 | **关** | 可配 | — |

**各家源码位置**：
- open-webui：`backend/open_webui/utils/context_compaction.py`、`config.py:2244-2259`
- opencode：`packages/core/src/session/compaction.ts`、`packages/schema/src/config/compaction.ts`
- LibreChat：`api/app/clients/BaseClient.js:716-770`
- pi-web：`components/MessageView.tsx:1324-1400`、`lib/compaction-summary.ts`（只展示，不决策）

**opencode 的常数**（有实测注释支撑，可参考但注意场景不同）：
`RESERVE_MIN=16_000`、`RESERVE_SHARE=0.15`、`SHRINK_STEPS=[0.85,0.7,0.5,0.35]`、
`PRECOMPUTE_LEAD=60_000`、`PRECOMPUTED_TAIL_SHARE=0.4`、`SUMMARY_OUTPUT_FLOOR=32_000`、
`TRANSCRIPT_CLIP=2_000`、`UNKNOWN_WINDOW=200_000`。

## 9 怎么读这份文档

- 要**改压缩行为** → 先看 §2.3（判据）与 §5（配置），大部分需求改配置就够；
- 要**判断某个现象是不是压缩引起的** → 看 §2.2 的三个 case 与 §2.4 的死锁形状；
- 要**参考别的项目** → 看 §8，但注意各家常数都有自己的场景前提；
- 要**看压缩对不对** → §4.3 的失败判据（length 一律算失败）是最容易踩的一条。

## 10 出处

| 项 | 值 |
|---|---|
| 包 | `@earendil-works/pi-coding-agent@1.6.0`、`@earendil-works/pi-ai@1.6.0` |
| 源码 | `dist/core/compaction/{compaction,utils,branch-summarization}.js`、`dist/core/agent-session.js`、`dist/api/simple-options.js`、`dist/utils/estimate.js` |
| 版本变更 | 2026-11-24 起 `pi/` **不再是 submodule**，改为 npm 依赖（`.gitignore` 有说明） |
| 建立 | 2026-11-26，Task 0041（`coder/lifeos/0041`） |
