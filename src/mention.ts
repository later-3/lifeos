// `@<agentId>` 的解析（从 `room-mention.ts` 迁出的纯函数，Task 0005 · A-2）。
//
// ## 为什么单独成模块
//
// 它是**纯函数**：没有 IO、不读房间、不碰会话。而它原来住在 `room-mention.ts` 里
// ——那个文件的其他三个导出（`resolveMentionTarget` / `roomForMention` / `mentionSessionExists`）
// 都读 `readRoom`，是 room 语义。房间这一层停用之后，只有这个函数值得留下：
// @ 功能（todo #67 暂缓）将来复用它，而它会因为"跟房间一起被删"而消失 ——
// 那不是"暂缓"，那是"丢掉"。
//
// ## 只做一层最朴素的解析，这是刻意的
//
// - 只认 **agentId**，不认显示名：显示名可以改、可以重名，agentId 稳定
//   （与 `testing.md` 2.15「认错标识符会让断言恒绿」同一族）；
// - **必须是成员**（`memberIds` 由调用方给）：`@` 了非成员 → 返回 undefined
//   （当普通文本，**不报错、不唤醒任何人**）。理由：用户可能就是想写一个 `@` 字符；
//   把"写错名字"升级成发送失败是**错误的失败归因**（api 2.3）；
// - 从**后往前**找第一个能命中的：用户写「@a 你说的 @b 那条」时，
//   语义上更靠近他刚写完的那个名字；多 @ 解析不在这一层。

/**
 * 解析正文里的 `@<agentId>`，返回命中的成员 id；没有命中 → undefined。
 *
 * @param body 用户输入的正文
 * @param memberIds 允许被 @ 的 agentId 集合（调用方决定"谁能被 @ 到"）
 */
export function parseMention(body: string, memberIds: readonly string[]): string | undefined {
  /*
   * token 里**不含点**（reviewer 0005 · P7-c 的 P2-1，2026-12 修复）：真实 agentId 的形态是
   * `^[a-z0-9][a-z0-9-]{0,63}$`（`segments.ts` 的 `URL_ID`），没有点。
   *
   * 而把 `.` 也算进 token 时，「@code. 你看一下」（句号收尾）**不唤醒** ——
   * 实测 `@code，` / `@code!` / `@code(` 都正常，只有 `.` 这一种被吃掉。
   * 那是**用户在正常打字**时的常见写法，不该因为标点丢掉一次 @。
   *
   * 下划线与连字符保留在 token 里：agentId 允许连字符；下划线虽然不在 `URL_ID` 里，
   * 但写错一个名字的代价是"不唤醒"（当普通文本），而被截断的代价是"唤醒了一个别的 Agent"——
   * 前者远比后者安全。宁可少认，不可认错。
   */
  const hits = [...body.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g)];
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const candidate = hits[i]?.[1];
    if (candidate !== undefined && memberIds.includes(candidate)) return candidate;
  }
  return undefined;
}
