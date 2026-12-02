/**
 * 工具正文按需下发（Task 0044 · P1）。
 *
 * ## 为什么要有这个文件
 *
 * 实测（`01a22ab7`，4383 条 / 18.5 MB）：`?tail=200` 的响应 382–467 KB，其中 **313 KB（93.6%）
 * 是 toolCall** —— `arguments` 158 KB + `result` 129 KB。而首屏只渲染 60 行，
 * 工具块**默认还是折叠的**：这些字节用户当场一个都看不见。
 *
 * ## 参考（逐行核实，见任务 `05-references.md` §2.5）
 *
 * **lobe-chat** `packages/tool-view-model/src/project.ts` 是这件事的成熟实现：
 *
 * | 它做了什么 | 行号 | 我们怎么跟 |
 * |---|---|---|
 * | 把 `content` 置空，但**保留 `contentLength`** | `:88` | 我们把 `result` 换成 `resultLength` |
 * | **跑着的不投影** | `:29-36` | 同样跳过（否则"已结束但结果永远不到"） |
 * | 折叠行要用的状态字段一个都不动（`pluginState`） | `:22-27` | 我们保留 `name`/`isError`/`running`/`peerSessionId`/`resultAt` |
 *
 * 它 `packages/types/src/message/common/tools.ts:88-93` 的契约注释是这条设计的要害：
 *
 * > *"Length of the STORED result body… Anything deciding 'did this tool produce a result'
 * > must consult it — a bare `!!content` test reads a projected result as still running."*
 *
 * 我们的前端正是用 `block.result !== undefined` 判"完成没完成"（`views/Message.tsx` 的 `toolState`），
 * 所以**必须**给一个等价的"有没有结果"信号，否则已完成的工具会显示成"未完成"。
 *
 * ## 我们比 lobe-chat 保守的一处
 *
 * 它整块丢 `content`；我们**保留 `arguments` 的单行预览**。原因：它的折叠行只显示工具名，
 * 我们的折叠行显示"这个工具干了什么"（`api/stream-blocks.ts:251-270` 的 `argPreview`：
 * `bash $ command`、`→ agent · 消息首句`、`edit path · N 处`）。
 * 整块丢掉就得让折叠行改设计 —— 那是用户看得见的改动，不在本任务范围。
 *
 * ## 纯函数
 *
 * 不读文件、不碰状态：输入一个工具块，输出"能不能裁 / 裁成什么"。
 * 这样"裁了之后折叠行还读得到它需要的字段"可以被穷举测死（`test/tool-payload.test.mjs`）。
 */

/** 折叠行预览允许保留的单字段长度。取 120：`argPreview` 的 peer 摘要自己截到 60，
 *  `bash` 的单行预览在正文列里约 80 字符就被省略号吃掉（实测 1024 宽、`text-micro`）。
 *  120 留一倍余量，同时保证一个 3000 字符的命令不会原样下发。 */
export const PREVIEW_FIELD_MAX = 120;

/** 预览要读的字段（与 `api/stream-blocks.ts:argPreview` 逐字段对应，少一个就会让某类工具显示成空）。 */
export const PREVIEW_ARGUMENT_FIELDS = [
  "command", "path", "pattern", "query", "content", "agent", "message", "goal", "title", "type",
  /*
   * `edits` 也要在表里，否则它进不到下面的数组分支 —— 单测当场抓到：
   * `edit` 的预览是 `"path · N 处"`（`stream-blocks.ts:259`），漏了它 edit 类工具会显示成只有路径。
   */
  "edits",
] as const;

/** 裁剪后的 `arguments` 形状：预览字段的截断副本 + 原来的长度。 */
export type SlimArguments = Record<string, unknown>;

/** 裁剪后要加在块上的字段（都只在 true/有值时出现，与 `deferred?: true` 同一手法）。 */
export type SlimToolFields = {
  /** 结果的原始长度（字符）。**有它 = 有结果** —— 前端靠这个判"完成"。 */
  resultLength?: number;
  /** 正文没下发，展开时按需取。 */
  resultDeferred?: true;
  /** `arguments` 只下发了预览字段，展开时按需取全文。 */
  argumentsDeferred?: true;
};

/**
 * 一个工具块能不能裁剪。
 *
 * 三条"不能裁"（每条都对应一个已发生过的缺陷形态）：
 *  1. **正在跑**：裁了之后结果到了也没有正文可显示（lobe-chat `project.ts:29-36` 同一判据）；
 *  2. **没有 result**：没什么可省的，且要给前端一个明确的"没有结果"；
 *  3. **没有 id**：没有 id 就没法按需取回（我们的 `?entries/:id/tool/:callId` 要 callId）。
 */
export function isSlimmable(input: { running?: boolean; hasResult: boolean; callId?: string }): boolean {
  if (input.running === true) return false;
  if (!input.hasResult) return false;
  if (input.callId === undefined || input.callId === "") return false;
  return true;
}

/**
 * 把 `arguments` 裁成"预览够用"的形状。
 *
 * **保留规则**（对每个 `PREVIEW_ARGUMENT_FIELDS`）：
 *  - 字符串 → 截断到 {@link PREVIEW_FIELD_MAX}；
 *  - 其它类型（数字/布尔）→ 原样（它们本来就小）；
 *  - `edits` 数组 → 只留条数（`argPreview` 只用 `.length`，见 `stream-blocks.ts:259`）；
 *  - `content` 字符串 → 换成 `contentLength`（`argPreview` 只用它的 `.length`，见 `:260`）。
 *
 * **不在列表里的字段一律不下发** —— 这是省字节的来源，也是"以后新增一个预览字段要同步改这里"的代价。
 * 那个代价是**故意**的：漏改会让某类工具的预览变空，测试（`test/tool-payload.test.mjs` 的
 * "每类工具预览字段都在"）会红。
 */
export function slimArguments(args: unknown): SlimArguments {
  if (args === null || typeof args !== "object") return {};
  const record = args as Record<string, unknown>;
  const out: SlimArguments = {};
  for (const key of PREVIEW_ARGUMENT_FIELDS) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value === "string") {
      // `content` 只需要长度（写文件类工具的预览是 "path · N 字符"）
      if (key === "content") { out.contentLength = value.length; continue; }
      out[key] = value.length <= PREVIEW_FIELD_MAX ? value : `${value.slice(0, PREVIEW_FIELD_MAX)}…`;
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") { out[key] = value; continue; }
    // 数组（目前只有 edit 的 edits）：只留条数
    if (Array.isArray(value)) { out[`${key}Count`] = value.length; continue; }
    // 对象：不下发（预览用不到，且可能是大对象）
  }
  return out;
}
