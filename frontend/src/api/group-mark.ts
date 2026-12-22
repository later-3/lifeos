/**
 * 小组标记（0006c2）：三处「这是一个小组的事」的**唯一判据**。
 *
 * ## 为什么是一个文件
 *
 * 三处（会话头部任务区 / Room 列表与房间头 / 会话树「同组」）看起来是三个显示，
 * 其实是**同一个事实**的三次投影：「这个 task 有组」（`<task 目录>/group.json`，1:1）。
 * 判据写在组件里，三处就会漂成三种说法（空串算不算有组？未知算不算没有？），
 * 与本仓 `frontend 2.7 / 2.15`（一个形状一处实现、一个事实一种含义）冲突。
 *
 * ## 组是 task 的属性，不是会话的
 *
 * 会话行上的 `task`（`SessionRow.task`）回答「这条会话在办哪个 task」；组就挂在这个 task 上。
 * 所以「同组」= **两条会话的 task 带着同一个 groupId**，不是树的父子关系——
 * 父子关系已经由树的缩进表达（Task 0008），再拿它当组标记等于同一事实两套符号。
 *
 * ## 不列成员（C491）
 *
 * 这里**只认 groupId 一个字段**：成员、组长、人数都不读、不显示——
 * 显示成员等于给组做副本，组一变界面就漂；成员永远以 `group.json` 为准。
 *
 * ## 缺字段的语义
 *
 * `undefined` / 空串 / 纯空白 / 非字符串 → **`undefined`（整块不显示）**，不写「（无）」——
 * 与后端「无组 = 整段不出现」同一口径（0006c2 任务书 §2 行 2）。
 * 注意这**不是**「未知」与「没有」的区分：两者都不显示，因为两者都不是「有组」这个事实。
 */

/** 会话头部 · 任务信息区的那一行（任务书 §1 行 1 逐字）。 */
export const TASK_GROUP_LINE = "以小组完成 · 查看 group.json";

/** Room 列表 / 房间头的小标（任务书 §1 行 2 逐字）。 */
export const ROOM_GROUP_LABEL = "小组的讨论室";

/** 会话树里与当前会话同组的那条会话上的标（任务书 §1 行 3 逐字）。 */
export const SAME_GROUP_LABEL = "同组";

/**
 * 从一个任意值里取 `groupId`：非空字符串（trim 后）才算有组，其余一律 `undefined`。
 *
 * 入参用 `unknown` 而不是结构类型：会话行来自后端 JSON（`SessionRow.task`），
 * 房间来自另一个模块（`RoomRecord`），两边都还没有这个字段的声明——
 * **运行时**由后端下发，**类型**上按可选字段消费。等后端加上字段，这个函数不用改。
 */
export function groupIdOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = (value as { groupId?: unknown }).groupId;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * 「这一行与当前打开的会话同组吗」。
 *
 * 锚 = 当前会话（不是树根）：组员那条会话在树里被标出来，无论用户从组长还是组员那一行进来——
 * 关系是对称的，只有「当前这一行自己不打标」这一条是单向的（自己跟自己没必要说同组）。
 */
export function sameGroupOf(input: { current: unknown; row: unknown; self: boolean }): boolean {
  if (input.self) return false;
  const current = groupIdOf(input.current);
  if (current === undefined) return false;
  return current === groupIdOf(input.row);
}
