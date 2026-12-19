/**
 * 首屏就绪状态（Task 0019）——**「加载中」是第三种状态，不许拿空数组冒充**。
 *
 * ## 为什么有这个文件
 *
 * 用户实测（2026-11-17 截图）：打开/刷新时有一帧同时出现「12 条骨架 + 14 个真实助手行」，
 * 右栏写着结论性的「先选择项目」，头部写着「新会话」——然后全被真实数据替换掉。
 *
 * 根因不是"忘了加 if"，而是**没有能表达"还没拿到"的值**：
 *   · 列表：`groups: []` 一个值同时表示"请求没回来"和"确实没有项目"；
 *   · 就绪：`loaded` 一个 boolean 同时表示"有缓存可画"和"服务端已确认"；
 *   · 恢复：没有"首屏恢复中"这个概念 → `sessionId === undefined` 立刻被当成草稿态。
 *
 * 于是渲染条件只能写 `!loaded && <骨架/>` + `agents.map(...)` 两条独立分支 ——
 * 骨架和真实行**必然**会同框。这里把三个语义拆成可穷举的纯函数，页面只执行结论。
 *
 * ## 参考（都被核对到行，见 01-background.md §行业参考）
 *
 * - Open WebUI `src/lib/stores/chatList.ts:10`：列表是 `Writable<Item[] | null>`，
 *   `null` = 未加载 / `[]` = 真空；`Sidebar.svelte:1820` 的 `{#if $chats}` 因此天然互斥。
 * - LobeChat `src/features/HomeSidebar/Body/Private/List.tsx:42`：`if (!isInit) return <SkeletonList/>`
 *   ——**early return**，骨架分支不会继续往下渲染行。
 * - pi-web `components/AppShell.tsx:885`：`showPlaceholder = initialSessionRestored && !showChat`
 *   ——恢复期间不画占位；`SessionSidebar.tsx:1102` 恢复期间标题留空而不是写"选择项目"。
 *
 * 三条结论合并成两条不变量，本文件就是它们的实现：
 *   ① **互斥**：同一时刻列表要么是骨架、要么是真实行；
 *   ② **不撒谎**：还没拿到的东西不写结论性文案（空态/标题）。
 */

/**
 * 一列列表此刻该画什么。
 *
 * `blank` 用于**应用内导航**（切 Agent / 切会话）：那一段等待是用户自己刚做的动作、
 * 时长有界（实测切 Agent 175ms + 会话详情 ~200ms），画骨架反而制造"卡了一下"的观感。
 * 冷启动仍用 `loading`（那时用户不知道要等多久，需要一点"在动"的反馈）。
 */
export type ListSurface = "loading" | "empty" | "ready" | "blank" | "failed";

/**
 * 这一帧的等待是哪种。
 *
 * - `cold`：应用刚打开（首屏恢复 / 刷新）。用户没有参照物，需要骨架告诉他"在加载"。
 * - `navigate`：应用内导航（切 Agent / 切会话）。用户刚点了某个东西，
 *   骨架 = "点了之后卡了一下"（用户 2026-11-30 原话"还是有那种加载的感觉"）。
 *   参考 pi-web `components/AppShell.tsx:885`：恢复期 `showPlaceholder = false`，什么都不画。
 */
export type SurfaceMode = "cold" | "navigate";

/**
 * 列表表面：**有内容就先画内容，骨架只在"没内容且还没就绪"时出现**。
 *
 * `ready` 只是"服务端已确认"，不是"可以画了"——所以判断顺序必须是内容优先。
 * 这也顺手修掉了另一个方向的缺陷：缓存命中后 `ready` 可能因故回到 false，
 * 若按 `ready` 决定画不画，已经显示出来的行会被骨架**盖住**（内容 → 加载，最刺眼的一种回退）。
 */
export function listSurfaceOf(input: {
  ready: boolean;
  count: number;
  mode?: SurfaceMode;
  /**
   * 这一列**已经明确加载失败**（Task 0054）：超时 / 网络错 / http 错且手里没有内容。
   *
   * 为什么是第三个输入而不是把 `ready` 置 false：`ready` 的语义是"请求结束了"，
   * 失败也结束 —— 代码里正是"失败也 `setGroupsReady(true)`"（为了不永久挂骨架），
   * 于是 `ready=true + count=0` 被当成"服务端确认这里什么都没有"，界面上出现
   * 「还没有项目」与「加载超时」**同帧**（用户 2026-12-08 截图）。
   * 失败是第三种状态（`frontend/code.md` 2.32），不能被写成"空"。
   */
  failed?: boolean;
}): ListSurface {
  if (input.count > 0) return "ready";          // 内容优先：一次失败的刷新不盖掉已画出的行
  if (input.failed === true) return "failed";   // 没内容 + 失败 = 不写「空」这个结论
  if (input.ready) return "empty";
  return input.mode === "navigate" ? "blank" : "loading";
}

/**
 * 列头计数：**没就绪且为 0 时不显示**。
 *
 * 0 是一个事实陈述（"这列什么都没有"），未加载时它只是数组的默认长度。
 * 实测那一帧里「会话 0」挂在一个马上要变成 15 的列上。
 */
export function columnCountOf(input: { ready: boolean; count: number; failed?: boolean }): number | undefined {
  // 未就绪 / 失败且为 0：不写「0」（那是"这里确实没有"的结论，Task 0054 与上面同一条道理）
  if (input.count === 0 && (input.failed === true || !input.ready)) return undefined;
  return input.count;
}

/** 聊天区此刻该画什么（`blank` = 什么都不画，见 `SurfaceMode`）。 */
export type ChatSurface = "loading" | "blank" | "error" | "empty-project" | "empty-session" | "empty-message" | "content";

/** 访客首屏装配的落定态（Task 0079）：`loading` = 装配在飞（paint 门挡住整壳）；`ok` = 行已就绪；`failed` = 取数失败（显式，可重试）。 */
export type GuestBoot = "loading" | "ok" | "failed";

/**
 * 访客助手列的表面判定（Task 0079）：在 `listSurfaceOf` 之上把 `guestBoot` 映射成第三态 `failed`。
 *
 * 为什么单独一个函数：装配落定前画「0」是本单修的缺陷（0078 定位：ready 被旁路 effect 提前置真，
 * 装配窗口内 `ready=true + count=0` 被判「empty」→「助手 0」假空态）。把「失败 ≠ 空」的接线收口在纯函数里，
 * UT 才钉得住——失败态改回静默（不喂 `failed`）→ 这里红。
 *
 * `boot: undefined` = owner / 不适用：与直接调 `listSurfaceOf` 完全同值（failed 恒 false）。
 */
export function guestAgentSurfaceOf(input: { boot: GuestBoot | undefined; ready: boolean; count: number; mode?: SurfaceMode }): ListSurface {
  // boot 是唯一事实源（Task 0079 放行条件③）：loading 期间 ready 无论如何都不得产生「empty」——
  // ready:true + count:0 正是 ：4367 抢答 ready 的形状，骨架（loading）才是诚实的表面。
  if (input.boot === "loading") return "loading";
  return listSurfaceOf({ ready: input.ready, count: input.count, mode: input.mode, failed: input.boot === "failed" });
}

/**
 * 聊天区域表面。
 *
 * 判定顺序（每条都对应一次实测的假状态）：
 * 1. **有消息就是内容** —— 最优先。否则首屏恢复流程收尾前，已经渲染出来的消息会被空态盖掉。
 * 2. 会话解析中（`resolving`：首屏恢复 / 切助手）→ 加载中。此时 `sessionId`/`selectedProjectId` 还没定，
 *    照旧逻辑会先画"先选择项目"/"新会话"，等恢复完再跳成真内容。
 * 3. 有会话但消息没到（`messagesLoading`）→ 加载中。空会话提示只在**确实 0 条**时出。
 * 4. 其余按"有没有项目 / 有没有会话"分三种空态。
 */
export function chatSurfaceOf(input: {
  /**
   * **有未完成的"会话解析"**：首屏恢复（URL / 上次会话）或切助手（要找出新助手的默认会话）。
   * 两者都会在几百毫秒后落到一个具体会话上，所以这段期间说"没有会话"是猜的。
   */
  resolving: boolean;
  sessionId: string | undefined;
  selectedProjectId: string | undefined;
  /** 已选中会话、消息还在路上。 */
  messagesLoading: boolean;
  messageCount: number;
  /**
   * 当前项目下的对话条数（Task 0016 · P1-S2）。
   *
   * 为什么需要：项目级空态有**两种事实**——"这个项目有 11 条对话，去选一条"与"这个项目
   * 一条都没有，直接发消息新建"。改前两者共用同一句「发一条消息开始对话」，
   * 用户点进一个有 11 条对话的项目，看到的是"发一条消息开始对话" → 以为对话列表丢了。
   * 后端行数据里就有这个数（`groups`），不需要额外请求。
   */
  projectSessionCount?: number;
  /**
   * 这一轮加载**已经明确失败**（Task 0028 · P2）：超时 / 网络错 / http 错。
   *
   * 为什么必须有这一档：以前"失败"与"还在加载"共用 `messagesLoading` 一个布尔，于是
   * "请求挂住"与"请求失败"在界面上完全一样 —— 用户看到的是**永久骨架**，
   * 既不知道发生了什么，也没有重试入口（Task 0027 · E6）。
   *
   * **有内容时仍然优先显示内容**：一次失败的刷新不该把已经渲染出来的对话换成错误页。
   */
  loadFailure?: { kind: string } | undefined;
  /** 这一帧的等待是哪种（`cold` = 首屏，`navigate` = 应用内切换；见 `SurfaceMode`）。 */
  mode?: SurfaceMode;
}): ChatSurface {
  if (input.messageCount > 0) return "content";
  if (input.loadFailure !== undefined) return "error";
  /*
   * 导航中（切 Agent / 切会话）且手里没有内容 → **什么都不画**，也不写任何结论。
   *
   * 为什么不是骨架：这段等待是用户自己点出来的，时长有界；骨架会把"点了"变成"卡了"，
   * 而且骨架与随后内容的结构不同（4 个气泡 → 真实消息），观感是一次跳版。
   * 为什么不写结论：`resolving` / `messagesLoading` 期间"有没有会话"还没定，
   * 写「先选择项目」「发一条消息开始对话」都是会在 200ms 后被推翻的断言（规范 2.32）。
   */
  /*
   * `blank` **只替代骨架，不替代空态**（2026-12-01 自检修正）。
   *
   * 第一版写成"navigate 一律 blank"，于是确定性空态（用户点了「新建会话」、项目里没有会话）
   * 永远不显示「发一条消息开始对话」—— 用户看到的是**一片空白，且没有任何下一步**。
   * `ui-contract` 的「空会话态有『直接发送即建会话』的提示」当场变红，截图基线也漂了。
   *
   * 正确的语义：`blank` 是"**还在等**，且这次等待不值得画骨架"；一旦判断出"确实没有"，
   * 那是**结论**，必须说出来（规范 2.32「未就绪不写结论」的另一半：**已就绪必须写**）。
   */
  const waiting = input.resolving || (input.sessionId !== undefined && input.messagesLoading);
  if (input.mode === "navigate" && waiting) return "blank";
  if (input.resolving) return "loading";
  if (input.sessionId !== undefined) return input.messagesLoading ? "loading" : "empty-message";
  if (input.selectedProjectId === undefined) return "empty-project";
  return "empty-session";
}

/**
 * 切 Agent 时的聊天区表面（2026-11-29；2026-12-01 扩到"未命中也不立骨架"）。
 *
 * 现场（用户实测）：从 coder 切到 home-devices 再切回，每次都先看到一帧灰色横条
 * 才变成文字。根因是 `selectAgent` 先 `setMessages([])` + `setMessagesLoading(true)` 立骨架，
 * 而缓存命中的判断却在 `await fetchGroups`（实测 coder 175ms）之后的 `openSession` 里。
 * 于是即使命中缓存，也要白等一次 groups 往返。
 *
 * `readLast` 与 `messageCache.get` 都是同步的——把它提前到 fetchGroups 之前即可零闪烁。
 *
 * **缓存未命中也不立骨架**（Task 0042 · P5）：以前这里返回 `loading` → 4 条灰色气泡。
 * 但等待是有界的（切 Agent ≈ 175ms + 会话详情 ≈ 200ms），骨架比空白更像"卡住"，
 * 而且它和真实消息的结构不同，出现即是一次跳版。所以 `blank` 也是合法结论 ——
 * 页面按结论画，`blank` 那条分支什么都不渲染（连"没有会话"也不写，规范 2.32）。
 */
export function switchSurfaceOf(input: {
  cachedMessageCount: number | undefined;
  hasCachedMeta: boolean;
}): "content" | "blank" {
  // 缓存里有消息（>0）→ 内容优先；即使没有 meta 也能先画消息再后台校正。
  if (input.cachedMessageCount !== undefined && input.cachedMessageCount > 0) return "content";
  // 未命中：**不立骨架**（见上）。页面什么都不画，等 `openSession` 把内容填进来。
  return "blank";
}

/**
 * 项目级空态的**文案**（Task 0016 · P1-S2）：同一个表面位置只能有一种事实。
 *
 * - 有对话：说"选一条对话继续（N 条）"——否则用户点进有 11 条对话的项目，
 *   看到"发一条消息开始对话"，会以为对话列表没了（2026-11-16 实测的用户误读）；
 * - 一条都没有：才说"发一条消息开始对话"。
 *
 * 抽成纯函数是为了让"文案与计数同源"可断言（页面只调它，不再自己拼条件）。
 */
export function emptySessionCopyOf(projectSessionCount: number): { title: string; hint: string } {
  if (projectSessionCount > 0) {
    return {
      title: `选一条对话继续（${projectSessionCount} 条）`,
      hint: "或直接输入新消息，会在本项目新建一条对话。",
    };
  }
  return { title: "发一条消息开始对话", hint: "直接输入并发送，会自动为该项目新建会话。" };
}
