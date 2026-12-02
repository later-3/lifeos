/**
 * 过程区的**二级折叠**：把一轮里几百个工具块分成几十个"活动组"（Task 0042 · P2）。
 *
 * ## 为什么需要
 *
 * 一轮长任务的回复里工具块可以上百个。实测（`01a21597`，真实会话）：
 * 整轮 434 个块 = 309 个工具 + 116 段思考 + 8 段正文；
 * **折叠态**只有 2 行、`scrollHeight` 1,421，而**点开过程区**后
 * `scrollHeight` 变成 **19,701**（`clientHeight` 844）—— 一级折叠管住了默认态，
 * 管不住展开态。展开后用户面对的是一条 2.3 万像素的长条，找不到任何一个具体动作。
 *
 * 分成组之后，同一个会话是 **46 个组标题**（实测），每个标题一行，
 * 总高度从 19,701 降到约 1,300。这才是"行"这个概念能被窗口约束的前提（P3）。
 *
 * ## 分组规则（三条，都可穷举）
 *
 * 1. **按工具名分组**：相邻同名合成一组（`bash × 12`）。不同名就切组。
 * 2. **思考不切组**：`thinking → bash → thinking → bash` 合成**一个** bash 组，
 *    思考块按原顺序留在组内。为什么：实测按"思考也切组"会得到 **266 组**（几乎等于不分组），
 *    因为模型在每次工具调用之间都会思考一段；把思考当内容而不是当边界，
 *    才让"同一串 bash"读成一个动作。
 * 3. **组是"这一轮的事"**：分组只在这一轮内进行，不跨轮。
 *
 * ## 默认展开：只有"正在跑的那一组"
 *
 * 照 pi-desktop `apps/desktop/src/lib/activity-group-folding.ts:18-24` 的语义：
 *
 * ```ts
 * export function activityGroupStartsOpen(state: { groupActive: boolean; collapseSettled: boolean }) {
 *   return state.groupActive || !state.collapseSettled;
 * }
 * ```
 *
 * 我们暂不提供"已结束的组也默认展开"这个设置（pi-desktop 有），
 * 所以 `collapseSettled` 恒为 true → **只有 live 组默认展开**。
 * 用户点开过的组由组件本地记住（`useAutoOpen` 的既有纪律：用户偏好压过 live）。
 */

/** 一个过程块的最小形状（不依赖 `Message.tsx` 的完整联合类型，纯函数才能单测）。 */
export type ActivityBlock =
  | { type: "toolCall"; running?: boolean | undefined }
  | { type: "thinking" }
  | { type: "text" }
  | { type: "image" }
  | { type: "compaction" };

export type ActivityGroup = {
  /** 稳定的 React key：`<kind>:<首个块下标>`。不随重渲染漂（frontend 2.31）。 */
  key: string;
  /** 组标题上的类型名：工具名，或 `thinking` / `text` / … */
  kind: string;
  /** 组内块在 `blocks` 数组里的下标（原顺序，不重排）。 */
  indexes: number[];
  /** 组内还有正在跑的块。 */
  live: boolean;
};

/** 块的"类型名"：工具用工具名，其余用块类型。 */
function kindOf(block: ActivityBlock | undefined): string {
  if (block === undefined) return "unknown";
  if (block.type === "toolCall") {
    const name = (block as { name?: unknown }).name;
    return typeof name === "string" && name !== "" ? name : "tool";
  }
  return block.type;
}

/**
 * 把一组块下标分组。
 *
 * @param blocks  合并后的块数组（`contentReplies.flatMap(m => m.blocks)`）
 * @param indexes 要参与过程区的块下标（**已按"该进过程区"过滤**，原顺序）
 * @param options `turnLive` = 这一轮还在跑（用它判最后一组是不是 live）
 */
export function groupActivity(
  blocks: readonly ActivityBlock[],
  indexes: readonly number[],
  options: { turnLive?: boolean } = {},
): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  let current: ActivityGroup | undefined;
  /** 开头的思考：它没有"前面的动作"可归，挂在**下一个**组上（见规则 2）。 */
  let pendingThinking: number[] = [];
  const turnLive = options.turnLive === true;

  for (const index of indexes) {
    const block = blocks[index];
    const kind = kindOf(block);
    const isThinking = kind === "thinking";
    /*
     * 思考不切组（规则 2）：能并进当前组就并；没有当前组时先存着。
     *
     * 为什么要"先存着"：一轮常以思考开头（模型先说"我要看看 X"再动手）。
     * 若让开头的思考自成一组，用户会看到一个只有"思考"、展开却什么都没有的孤组；
     * 而它说的正是下一个动作的意图，合在一起读才是完整的。
     */
    if (isThinking) {
      if (current === undefined) pendingThinking.push(index);
      else current.indexes.push(index);
      continue;
    }
    if (current !== undefined && current.kind === kind) {
      current.indexes.push(index);
      continue;
    }
    const seed = pendingThinking;
    pendingThinking = [];
    current = { key: `${kind}:${index}`, kind, indexes: [...seed, index], live: false };
    groups.push(current);
  }
  // 整轮只有思考（没调用任何工具）：它自己就是一组，不能丢
  if (pendingThinking.length > 0) {
    const first = pendingThinking[0];
    groups.push({
      key: `thinking:${first}`,
      kind: "thinking",
      indexes: pendingThinking,
      live: false,
    });
  }

  // live：组内有 running 的块；最后一个组且整轮还在跑，也算 live
  for (const group of groups) {
    group.live = group.indexes.some((index) => {
      const block = blocks[index];
      return block?.type === "toolCall" && (block as { running?: boolean }).running === true;
    });
  }
  const last = groups[groups.length - 1];
  if (last !== undefined && turnLive) last.live = true;
  return groups;
}

/**
 * 组默认展开吗？
 *
 * `collapseSettled` 现在恒为 true（我们不提供"已结束也展开"的设置；
 * 若将来加设置，这里就是唯一入口 —— 页面不要自己判）。
 */
export function groupStartsOpen(
  state: { groupActive: boolean; collapseSettled?: boolean },
): boolean {
  return state.groupActive || state.collapseSettled === false;
}

/**
 * 组标题上的文案：`bash × 12`、`思考 × 116`、`bash × 12 · 3 段思考`。
 *
 * 为什么把思考数单独标出来：思考被折进组之后，如果不写，
 * 用户会以为那一组里只有工具调用，丢掉"它想过什么"的线索。
 */
export function groupLabel(group: ActivityGroup, blocks: readonly ActivityBlock[]): { name: string; count: number; thinking: number } {
  const thinking = group.indexes.filter((index) => kindOf(blocks[index]) === "thinking").length;
  return {
    name: group.kind === "thinking" ? "思考" : group.kind,
    count: group.indexes.length - thinking,
    thinking,
  };
}
