// Task 的 `schedules.md` 解析（**只读**）。
//
// ## 为什么单独成模块
// create / list / update 三处都要回答同一组问题：「这个 itemId 在文档里吗？它的标题是什么？」
// 判定必须只有一处（`specs/code/api/api.md` 2.7）。路径判定**不在这里**——调用方走
// `taskDocRootOf`（穿透工作区，`task-doc-path.ts`），本模块只接收「文档根」。
//
// ## 文档约定（v10 §4.1）
// ```md
// ## S1 每 10 分钟检查 3000 端口
// ...
// ```
// - 标题 = heading 里 itemId 之后剩下的部分；**首行会进唤醒文案**，也用于 `new` 型会话命名；
// - itemId 是路径片段（`scheduleIdOf` 过 `isSafeSegment`），所以按"第一个空白分隔的 token"精确匹配；
// - 找不到 **不拒绝**（v9 §3 的决定：硬校验会误伤"先挂上、文档随后补"的用法）——调用方只警告。
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type ScheduleDocItem = {
  /** heading 里的编号（S1/S2…）。 */
  itemId: string;
  /** heading 里编号之后的文字（trim 后为空则 undefined——唤醒文案回落到 itemId）。 */
  title?: string;
};

export type ScheduleDoc = {
  path: string;
  /** 文件在不在。不在 ≠ 解析失败：两者都给 `items: []`，但调用方的文案不同。 */
  exists: boolean;
  items: ScheduleDocItem[];
};

/** `## S1 标题`：任意 1–6 级 heading；编号与标题之间至少一个空格。 */
const HEADING = /^#{1,6}[ \t]+(\S+)[ \t]*(.*)$/;

export async function readScheduleDoc(docRoot: string): Promise<ScheduleDoc> {
  const path = join(docRoot, "schedules.md");
  const raw = await readFile(path, "utf8").catch(() => undefined);
  if (raw === undefined) return { path, exists: false, items: [] };
  const items: ScheduleDocItem[] = [];
  let fenced = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    // 代码块里的 `## S1` 是示例，不是事项——跳过，否则「文档里找不到」会变成假命中。
    if (trimmed.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = HEADING.exec(trimmed);
    if (match === null) continue;
    const itemId = match[1];
    if (itemId === undefined) continue;
    const title = (match[2] ?? "").trim();
    items.push(title === "" ? { itemId } : { itemId, title });
  }
  return { path, exists: true, items };
}

/** 第一个同编号的事项（重复 heading：取先出现的那个，后者视为笔误）。 */
export function itemInDoc(doc: ScheduleDoc, itemId: string): ScheduleDocItem | undefined {
  return doc.items.find((item) => item.itemId === itemId);
}
