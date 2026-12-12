// 房间 @ 解析（R1 · B1 任务书 43 §4）：**纯函数**，无 IO，可穷举单测（backend 2.7）。
//
// 语法：`@` + 成员显示名，**最长匹配优先**（显示名可以含空格，如 `@Life Agent`）；
// `@all` 置 `all=true`，不算任何成员；匹配不到 → 进 `unknown`（不报错，消息照发）。
//
// 命中判据：名字匹配到 `@` 之后的文本前缀，**且**名字结束处是词边界（文本结束或空白）——
// `@allx` 不是 `@all`，`@张三丰` 不是 `@张三`。否则"名字是前缀"会让误命中静默发生。
//
// 歧义不进解析层（设计 42 §2-B1）：入房时同名成员已被 store 拒绝，
// 所以这里遇到的名字最多命中一个成员 —— 该前提由 `createRoom` 的校验保证，本函数不再判重。

/** 解析器眼里的一名房间成员：agent 的显示名来自 `agent.json.name`，user 的显示名是 username。 */
export type MentionMember = {
  principalType: "user" | "agent";
  principalId: string;
  /** 显示名（@ 后要匹配的文本）。 */
  name: string;
};

/** 解析结果（原样存进 `room_messages.mention_json`，42 §1 的形状）。 */
export type MentionResult = {
  /** 被 @ 的 agent id（按出现顺序，去重）。 */
  agents: string[];
  /** 被 @ 的 user id（按出现顺序，去重）。 */
  users: string[];
  /** 出现了 `@all`。 */
  all: boolean;
  /** `@` 后匹配不到任何成员的词（`@` 后到首个空白为止，供界面提示）。 */
  unknown: string[];
};

/** 匹配是否在词边界结束：文本到头，或下一个字符是空白。 */
const endsAtWordBoundary = (rest: string, consumed: number): boolean =>
  consumed === rest.length || /\s/.test(rest[consumed] ?? "");

/** 按显示名长度降序排（等长按输入顺序），保证"最长匹配优先"是确定性的。 */
const byLongestName = (members: MentionMember[]): MentionMember[] =>
  members
    .map((member, index) => ({ member, index }))
    .sort((a, b) => b.member.name.length - a.member.name.length || a.index - b.index)
    .map((entry) => entry.member);

export function parseMentions(text: string, members: MentionMember[]): MentionResult {
  const result: MentionResult = { agents: [], users: [], all: false, unknown: [] };
  const sorted = byLongestName(members);
  // 从每个 `@` 处尝试：`@all` → 全体；成员名最长匹配；都不中 → `@` 后到空白为止的词进 unknown。
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    const rest = text.slice(at + 1);
    if (rest.startsWith("all") && endsAtWordBoundary(rest, 3)) {
      result.all = true;
      at += 3; // 从 "all" 之后继续扫
      continue;
    }
    const hit = sorted.find(
      (member) => member.name !== "" && rest.startsWith(member.name) && endsAtWordBoundary(rest, member.name.length),
    );
    if (hit !== undefined) {
      const bucket = hit.principalType === "agent" ? result.agents : result.users;
      if (!bucket.includes(hit.principalId)) bucket.push(hit.principalId);
      at += hit.name.length; // 从匹配末尾继续
      continue;
    }
    const word = /^\S+/.exec(rest)?.[0];
    if (word === undefined) continue; // 裸 `@`（后跟空白/行尾）：不是 mention，忽略
    if (!result.unknown.includes(word)) result.unknown.push(word);
  }
  return result;
}
