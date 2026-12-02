/**
 * 一轮里的图片怎么展示（Task 0043 · 工具图提到过程区外）。
 *
 * ## 为什么要一个纯函数
 *
 * "显示哪几张、剩下几张"是**可穷举**的判定：一张图的集合 + 上限 → 结果。
 * 把它写进组件里就只能靠点浏览器验证，而这是四个分支（0 张 / 不足 4 张 / 超过 4 张 / 全部失败）。
 *
 * ## 为什么上游是"这一轮"而不是"这一个工具块"
 *
 * 参考实现（pi-desktop `AssistantTurnBody.tsx:117`、lobe-chat `ContentBlock.tsx:149`、
 * open-webui `ResponseMessage.svelte:732-750`）都把图放在**轮**这一级：
 * 图是这一轮的**产出**，不是某个步骤的附属。按块聚合会让同一轮出现多个图区、互相挤位置。
 *
 * ## 上限为什么是 4（实测，不是推导）
 *
 * 前提：缩略图是**固定格子** 160×192（`Message.tsx` 的 `TurnToolImages`），
 * 不是 `max-h` + 等比缩放。这一点很关键 —— 第一版用了 `max-h-48 max-w-full`，
 * 实测同一容器里 16:10 横图单张宽 **306px**、方图 192px、竖图 121px，
 * 于是"一行放几张"随图片宽高比在 2–4 之间漂（`tool-images-design.md` §2 的推导被实测推翻）。
 *
 * 固定格子后实测（容器 816px，`gap-2` = 8px）：
 *
 * | 图片宽高比 | 单张 | 3 张 | 4 张 | 5–8 张 |
 * |---|---|---|---|---|
 * | 320×200（横） | 160×192 | 一行 | **一行** | 一行 4 + 第二行 |
 * | 200×200（方） | 160×192 | 一行 | **一行** | 一行 4 + 第二行 |
 * | 200×320（竖） | 160×192 | 一行 | **一行** | 一行 4 + 第二行 |
 *
 * 即：4 张 = 816px 容器里**恰好一行**（4 × 160 + 3 × 8 = 664px），第 5 张开始换行。
 * 改这个常量必须同步改 `tool-images.test.mjs` 的边界用例（它引用常量，不会假绿）。
 */

/** 这一轮默认显示几张工具图。见文件头注的推导；改它必须同步改测试的边界用例。 */
export const TOOL_IMAGE_VISIBLE = 4;

/** 一张工具图（与 `Message.tsx` 里 Block 的 `images` 同形，这里只取用得到的字段）。 */
export type ToolImage = { url?: string; data?: string; mimeType: string };

export type ToolImagesPlan = {
  /** 默认显示的前几张（≤ TOOL_IMAGE_VISIBLE）。 */
  visible: readonly ToolImage[];
  /** 用户点"还有 N 张"之后要补上的那几张。 */
  rest: readonly ToolImage[];
  /** 默认折叠起来的张数（`rest.length`；0 = 不渲染"还有 N 张"）。 */
  hidden: number;
};

/**
 * 从一轮的所有块里收集工具图，并算出"先显示哪几张"。
 *
 * 只认 `toolCall.images`：那是 Pi 的 `read` 等工具带回来的图。
 * 用户自己发的图（`type: "image"` 块）**不在这里** —— 它们一直在用户气泡里常显，
 * 两者混在一起会让"用户发的"和"工具读到的"分不清。
 *
 * **按 src 去重**：同一个文件被两个工具读到时不该显示两张。
 * 去重键用 `url ?? data`，因为那正是 `<img src>` 的值（同 URL = 同一张图）。
 */
export function planToolImages(blocks: readonly { type: string; images?: readonly ToolImage[] }[]): ToolImagesPlan {
  const seen = new Set<string>();
  const all: ToolImage[] = [];
  for (const block of blocks) {
    if (block.type !== "toolCall") continue;
    for (const image of block.images ?? []) {
      const key = image.url !== undefined && image.url !== "" ? image.url : image.data;
      if (key === undefined || key === "") continue;   // 两种形态都没有 = 取不回的图，不占位
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(image);
    }
  }
  return {
    visible: all.slice(0, TOOL_IMAGE_VISIBLE),
    rest: all.slice(TOOL_IMAGE_VISIBLE),
    hidden: Math.max(0, all.length - TOOL_IMAGE_VISIBLE),
  };
}
