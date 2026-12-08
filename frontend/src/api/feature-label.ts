/**
 * 行上 feature 标签的显示规则（Task 0009 · 用户拍板）。
 *
 * 规则只有一处，组件不再自己判：
 *
 * | featureId | 显示 |
 * |---|---|
 * | `f-default` | 「默认」（弱化样式） |
 * | 有 `featureTitle` | 标题（例：「多Agent群聊协作」） |
 * | 有 id 无 title | 回落 id（**不编名字**） |
 * | 没有 task / 没有 featureId | 不显示（返回 `undefined`） |
 *
 * 为什么 `f-default` 不取后端的 `featureTitle`：它的显示名是产品常量「默认」，
 * 不是 feature.json 里的数据；后端也按同一条约定不为它造 title（`src/feature.ts` 的 `readFeatureTitle`）。
 */
import type { SessionRow } from "../../../src/session-rows.ts";

/** `f-default` 是手写常量（与 `src/feature.ts` 的 `DEFAULT_FEATURE_ID` 同值）；前端不 import 后端运行时。 */
const DEFAULT_FEATURE_ID = "f-default";

export type FeatureLabel = {
  /** 行上显示的文本 */
  text: string;
  /** 悬停时的完整信息（`title` 属性） */
  title: string;
  /** 排障与测试用（`data-feature-id`）；也用于排障时区分「显示的是 id 还是名字」 */
  featureId: string;
  /** `f-default`：弱化样式（它不是噪声，但也不该抢真实需求的注意力） */
  isDefault: boolean;
};

/** 一条会话行的 feature 标签；没有可显示的东西 → `undefined`。 */
export function featureLabelOf(task: SessionRow["task"] | null | undefined): FeatureLabel | undefined {
  if (task === null || task === undefined) return undefined;
  const featureId = task.featureId;
  if (typeof featureId !== "string" || featureId === "") return undefined;
  if (featureId === DEFAULT_FEATURE_ID) {
    return { text: "默认", title: `所属需求：默认（${featureId}）`, featureId, isDefault: true };
  }
  const title = (task.featureTitle ?? "").trim();
  return title !== ""
    ? { text: title, title: `所属需求：${title}（${featureId}）`, featureId, isDefault: false }
    // 读不到名字就显示 id：宁可给一个能查的 id，也不编一个猜的名字。
    : { text: featureId, title: `所属需求：${featureId}`, featureId, isDefault: false };
}
