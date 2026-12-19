/**
 * 首屏入口的落点判定（Task 0042 · P1-d）。
 *
 * ## 为什么要有这个纯函数
 *
 * 入口 URL 是三个键（`?agent&project&session`），而它们描述的是**三个不同的事实**：
 * 会话属于项目、项目属于 Agent。三者可能对不上——手改 URL、分享链接、会话被删、
 * 会话被移动到别的项目、或者从「完整历史」里复制了一个旧链接。
 *
 * 旧实现的处理是**静默替换**：`wantGroup` 一旦命中就用它，而 `wantSession` 只在
 * `wantGroup.sessions` 里找，找不到就 `pickLatest(wantGroup.sessions)` —— 打开**另一个会话**，
 * 同时 `replaceState` 把 URL 改写成那个会话。用户看到的是"我点的链接打开了别人的对话"，
 * 而且**没有任何提示**，URL 也不再是他复制的那一条。
 *
 * 实测（2026-11-30）：`?project=workspace&session=01a21597…`（该会话属于 `lifeos`）
 * → 静默打开 workspace 里最新的会话 `01a1b083`（内容只有一个「hi」），URL 被改写。
 *
 * ## 三条规则
 *
 * 1. **session 说了算**：给了 `session` 且它真实存在 → 打开它，项目**跟着会话走**；
 *    与 `project` 不一致时给一句明确提示（用户知道自己被切到哪了）。
 * 2. **不存在要说出来**：`session` 找不到 → 落到项目最新会话，但必须提示，
 *    不能表现成"正常打开了一条对话"。
 * 3. **两个都没给才算草稿**：`project` 有、`session` 没给（点过「新建会话」）→ 草稿态，
 *    这是**明确表达**，不是缺失，不提示。
 *
 * 与 `specs/code/api/api.md` 2.3 同一条道理："资源在、失败在别处"不重构成 404 ——
 * 这里是它的前端版本：**事实不对就直说，不静默替换事实**。
 *
 * 纯函数、无 IO、无 DOM：判定要能被 node 测试穷举（`specs/code/frontend/code.md` 2.13）。
 */

/** 这一层判定只需要这三样（不绑死 App 的完整类型）。 */
export type EntryGroup = {
  project: { id: string; name?: string; isDefault?: boolean };
  sessions: readonly { sessionId: string; time: { lastActivityAt: string } }[];
};

export type EntryTarget = {
  /** 要落到哪个项目（`undefined` = 没有任何项目）。 */
  projectId: string | undefined;
  /** 要打开哪个会话；`undefined` 且 `draft === false` = 这个项目没有会话。 */
  sessionId: string | undefined;
  /** 用户点过「新建会话」（`project` 有、`session` 没给）：不打开任何会话。 */
  draft: boolean;
  /** 要告诉用户的一句话（事实不一致时）。`undefined` = 一切正常，不用说话。 */
  notice: string | undefined;
};

/** 项目最新会话（按最后活动时间）；空项目返回 `undefined`。 */
export function latestOf(sessions: EntryGroup["sessions"]): string | undefined {
  let best: { sessionId: string; at: string } | undefined;
  for (const session of sessions) {
    const at = session.time.lastActivityAt;
    if (best === undefined || at > best.at) best = { sessionId: session.sessionId, at };
  }
  return best?.sessionId;
}

/**
 * 算这一屏该落在哪。
 *
 * @param input.wantProject URL 里的 `project`；`undefined` = URL 没给（区分于"给了个不存在的"）
 * @param input.wantSession URL 里的 `session`；`undefined` = URL 没给
 * @param input.groups      这个 Agent 的项目与它们的会话（**服务端此刻的真相**）
 * @param input.remembered  上次打开的会话（`localStorage`；仅在没有 URL 指向时用）
 */
export function entryTargetOf(input: {
  wantProject: string | undefined;
  wantSession: string | undefined;
  groups: readonly EntryGroup[];
  remembered: string | undefined;
}): EntryTarget {
  const { wantProject, wantSession, groups, remembered } = input;
  const groupOfSession = (sid: string) => groups.find((group) => group.sessions.some((session) => session.sessionId === sid));
  const projectNameOf = (id: string): string => {
    const group = groups.find((candidate) => candidate.project.id === id);
    return group?.project.name ?? id;
  };

  /*
   * ① URL 指了一个会话：它在哪就打开哪。
   *    `wantProject` 与它不一致 → 提示一句并**真的切到会话所属项目**（不是只提示不动）。
   */
  if (wantSession !== undefined) {
    /*
     * ②' 列表数据不可用（groups 空集 = 接口失败/空返回）：列表"没看到"**不等于**"不存在"。
     *    URL 点名的会话直接开——存在与否交给消息层验证（loadMessages 的失败出口可见，不静默）。
     *    实测（Task 0002 返工验收）：groups 空集时直达 root session 会被当成"不存在"落到别的会话，
     *    连点名的那条会话都够不着（页面只剩一条公告）。
     *    为什么不等列表：列表与消息是两条链路，列表的失败不该拖死点名的会话。
     */
    if (groups.length === 0) {
      return { projectId: wantProject, sessionId: wantSession, draft: false, notice: undefined };
    }
    const owner = groupOfSession(wantSession);
    if (owner !== undefined) {
      const notice = wantProject !== undefined && wantProject !== owner.project.id
        ? `这条对话属于「${projectNameOf(owner.project.id)}」，已为你切到那个项目。`
        : undefined;
      return { projectId: owner.project.id, sessionId: wantSession, draft: false, notice };
    }
    /*
     * ② 会话不存在（被删 / 链接过期 / 别的 Agent 的会话）：落到目标项目的最新会话，但要说出来。
     *    目标项目优先用 URL 给的（用户明确在看那个项目），其次记住的项目。
     */
    const fallbackGroup = (wantProject === undefined ? undefined : groups.find((group) => group.project.id === wantProject))
      ?? groups.find((group) => group.sessions.length > 0)
      ?? groups.find((group) => group.project.isDefault)
      ?? groups[0];
    const fallbackSession = latestOf(fallbackGroup?.sessions ?? []);
    return {
      projectId: fallbackGroup?.project.id,
      sessionId: fallbackSession,
      draft: false,
      notice: `URL 里那条对话已经不在了${fallbackGroup === undefined ? "" : `，已打开「${projectNameOf(fallbackGroup.project.id)}」最近的对话`}。`,
    };
  }

  /* ③ 给了项目没给会话 = 用户点过「新建会话」：草稿态，不打开任何会话。 */
  if (wantProject !== undefined) {
    const group = groups.find((candidate) => candidate.project.id === wantProject);
    if (group !== undefined) return { projectId: group.project.id, sessionId: undefined, draft: true, notice: undefined };
    // 项目不存在（被删 / 未绑定）：落到有会话的那个并说明，不假装停在草稿
    const fallback = groups.find((candidate) => candidate.sessions.length > 0) ?? groups[0];
    return {
      projectId: fallback?.project.id,
      sessionId: latestOf(fallback?.sessions ?? []),
      draft: false,
      notice: `URL 里的项目「${wantProject}」不在这个助手名下，已切到「${projectNameOf(fallback?.project.id ?? "")}」。`,
    };
  }

  /*
   * ④ URL 什么都没给：接着上次的会话（用户的既有习惯，不改）。
   *    remembered 不在任何项目里（会话被删）→ 落到有会话的项目最新一条。
   */
  if (remembered !== undefined) {
    const owner = groupOfSession(remembered);
    if (owner !== undefined) return { projectId: owner.project.id, sessionId: remembered, draft: false, notice: undefined };
  }
  const home = groups.find((group) => group.sessions.length > 0)
    ?? groups.find((group) => group.project.isDefault)
    ?? groups[0];
  return { projectId: home?.project.id, sessionId: latestOf(home?.sessions ?? []), draft: false, notice: undefined };
}

/**
 * remembered 键的 stale 判定（Task 0080 约束①）：**被咨询过**、且不在可见列表、且列表成功
 * → 该键已 stale，调用方应**清掉**（`writeLast(key, undefined)`）。
 *
 * 为什么要有这一条：键空间历史上被访客写过（0080 修掉的混用污染），存量浏览器里可能还躺着
 * 指向访客会话的键。`entryTargetOf` ④ 已保证不打开看不见的会话（P1d-7：落到最新一条）；
 * 这里补"清"——不让污染键永久留着。三条防线：没被咨询不清（URL 指向会话时 remembered
 * 没说话）、没有 remembered 不清、列表失败不清（失败 ≠ 不存在，②' 同一条道理）。
 */
export function rememberedStaleOf(input: {
  rememberedId: string | undefined;
  consulted: boolean;
  targetSessionId: string | undefined;
  listFailed: boolean;
}): boolean {
  return input.consulted
    && input.rememberedId !== undefined
    && !input.listFailed
    && input.targetSessionId !== input.rememberedId;
}
