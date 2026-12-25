import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  addImage, attachmentSummary, IMAGE_MIME_TYPES, removeImage, scaledSize, shouldCompressImage,
  CLIENT_JPEG_QUALITY, toRequestImages, type PendingImage,
} from "./api/attachments";
import { useFold } from "./design/fold";
import { useAnnotations } from "./api/annotation-store";
import type { Annotation, AnnotationAuthor } from "./api/annotations";
import { annotationsMessage, hasSendableAnnotation } from "./api/annotation-message";
import { addCommentRef, attachableComment, commentRefLabel, commentRefPreview, removeCommentRef, type CommentRef } from "./api/composer-comment-refs";
import { commentsToText } from "./api/review-comment-copy";
import { groupAnnotationsByReply } from "./api/anno-groups";
import { chatSurfaceOf, columnCountOf, emptySessionCopyOf, guestAgentSurfaceOf, listSurfaceOf, switchSurfaceOf, type GuestBoot } from "./api/boot-state";
import { entryTargetOf } from "./api/entry-target";
import { mobileChatBackTargetOf } from "./api/mobile-back";
import { createTailStore, type TailStore } from "./api/idb-store";
import { TAIL_SCHEMA_VERSION, tailRecordOf, worthPersisting, type PersistedTail } from "./api/session-store";
import { OPTIMISTIC_TTL_MS, insertRow, mergeServerRows, optimisticRowOf, removeRow, type OptimisticEntry } from "./api/optimistic-row";
import { featureLabelOf } from "./api/feature-label";
import { rebuildHighlightStyles } from "./api/annotations";
import { useToast } from "./design/toast";
import { LazyPanel, PanelLoadingOverlay } from "./views/lazy-panel";
import { AgentAvatar, AvatarBadge, type AgentAvatarSpec } from "./views/agent-avatar";
import { UserAvatar, type UserProfile } from "./views/user-avatar";
import { DisplayPrefsPanel } from "./views/display-prefs-panel";
import { useAppearance } from "./hooks/useAppearance";
import { useOverlays } from "./hooks/useOverlays";
import { useReviewSurface } from "./hooks/useReviewSurface";
import { useComposer } from "./hooks/useComposer";
import { legacyGroupsOpen } from "./api/layout-storage";
import { useWorkspace } from "./hooks/useWorkspace";
import { fetchUiPrefs, persistBadgePrefs, persistDisplayPrefs, persistTheme, persistSelectionPrefs, cachedSelectionPrefs } from "./api/ui-prefs-client";
import type { SelectionPrefs } from "./api/selection-prefs";
import { calculatePalette, hex, saveTheme, type ThemeState } from "./design/theme";
import {
  avatarSizeOf, fontVars, parsePrefs, widthVar, type DisplayPrefs,
} from "./api/display-prefs";
import { BADGE_DEFAULTS, badgeSoft, badgeVarsOf, type BadgePrefs } from "./api/badge-prefs";
import { cachedBadgePrefs } from "./api/ui-prefs-client";
import { hasProcess, statsOf, type ProcessStats } from "./api/process-stats";
import { guestCodeFromPath } from "./api/guest-path";
import { resolvePrincipal, type Principal, type ResolvedPrincipal } from "./principal";
import { guestAuth, guestErrorText, sessionTitleText } from "./api/guest";
import { createGuestLiveStore, type GuestFrame } from "./api/guest-live";
import { loadGuestWorkspace, sessionRowOf, type GuestWorkspace } from "./api/guest-workspace";
import { guestLastSessionKeyOf, restoreTargetOf } from "./api/guest-restore";
import { rememberedStaleOf } from "./api/entry-target";
import { fetchMe, type Capabilities } from "./api/me";
import { setUiPrefsRemoteEnabled } from "./api/ui-prefs-client";
/** B3：对话区只在访客身份下用（首屏预算只剩 ~2 KB，按需加载；主人首屏不背它）。 */
const GuestConversation = lazy(() => import("./views/guest-conversation").then((module) => ({ default: module.GuestConversation })));
/** 0020：访客房间视图，同样 lazy（主 chunk 只许多这一个 lazy 引用 + 消息区一处分派，architect 拍板）。 */
const GuestRoom = lazy(() => import("./views/guest-room").then((module) => ({ default: module.GuestRoom })));
import { processOpenOf } from "./api/response-fold";
import { SessionBar, type SessionBarTurn } from "./views/session-bar";
import { MessageRail, type RailTickView } from "./views/message-rail";
import { Composer, type ComposerCommand, type ComposerHandle } from "./views/Composer";
import { RAIL_JUMP_MAX_PAGES, railAnchorCandidates, railJumpFailureText, railJumpOf, type RailJumpFailure } from "./api/rail-jump";
import { sessionTotalsOf } from "./api/session-totals";
import { groupIntoSpans } from "./api/turn-group";
import {
  WINDOW_INITIAL, WINDOW_MIN, WINDOW_STEP, escalateAtTop, expandAfterFirstCommit, growWindow, isScrollAtTail, reduceWindow, resetWindow,
  type WindowState,
} from "./api/render-window";
import {
  IDLE as PAGER_IDLE, canLoadOlder, canRequest, exhaustedNow, failRequest, intendsEarlier, pagerText, resetPager,
  settleRequest, startRequest, type PagerPhase,
} from "./api/history-pager";

import { lastUserAtMs, turnWallMsOf } from "./api/turn-duration";
import { ImageTrigger } from "./design/image-viewer";
import type { ReviewData, TaskCandidateView } from "./views/ReviewPanel";
import { DEFAULT_REVIEW_RATIO, MIN_REVIEW, reviewRatioOfPx, SESSION_TREE_INDENT, SESSION_TREE_MAX_INDENT_LEVELS } from "./design/layout";
import { useColumnWidth } from "./useColumnWidth";
import {
  AddProjectButton, GroupBody, GroupHeader, GroupsColumnHeader, PanelEmpty, PanelFooter, ParticipantToken,
  DateBucketHeader,
} from "./views/groups-panel";
import { groupedEntriesOf, sessionEntryOf } from "./api/session-grouping";
import { treeOf, blocksOf, subtreeCountsOf, visibleRowsOf, ancestorsOf, withAncestorsExpanded } from "./api/session-tree";
import { readExpandedIds, writeExpandedIds } from "./api/session-tree-fold";
import { anomalyLogEntriesOf } from "./api/session-tree-log";
import { agentParticipantOf, userParticipantOf } from "./api/session-row-participants";
import { runningAgentsOf } from "./api/run-facts";
import { layout } from "./design/layout";
import { useFilePanel } from "./useFilePanel";
import { CompactionCard, MessageView, type Block } from "./views/Message";
import { MobileNav, type Level } from "./views/mobile-nav";
import { MobileHeaderActions, MOBILE_HEADER_ACTIONS } from "./mobile-header-actions";
import { useAppHeight, useEdgeBack, useIsMobile } from "./use-mobile";
import { nextActionOfMessages, resendPlan, turnOutcomeOfMessages } from "./api/resend";
import { conclusionHostOf, endedInFailure, foldDecisionOf, isCardMessage } from "./api/turn-fold";
import { failureLabel, fixHint, type FailureKind } from "./api/failure-text";
import { activeFailureIndexOf } from "./api/failure-historical";
import type { TurnStep } from "./api/working";
import { applyStreamEvent, blocksOfStream, createStreamState, finalTextOfStream, seedStreamState, textOfBlocks, type Phase, type StreamEvent } from "./api/stream-blocks";
import { applyUserMessageEvent, authorOfMessage, type MessageAuthor, type MessageSpeaker, type SelfSent } from "./api/user-message";
import { turnNumbersOf } from "./api/turn-numbering";
import { originsOf, type ThinkingOrigin } from "./api/thinking-origin";
import { fetchJsonWithTimeout, failureLogOf, failureTextOf, withTimeout, type LoadFailure, type LoadResult } from "./api/fetch-timeout";
import { onOwnerForbidden } from "./api/owner-forbidden";
import { timeAgo } from "./api/relative-time";
import { createEventChannel } from "./api/event-channel";
import { withThinkingSlot } from "./api/thinking-queue";
import { PendingMessage, QueueBar, type PendingActions } from "./views/queue-panel";
import type { RoomsSummary } from "./views/rooms-panel";
import { NoticesPanel } from "./views/notices-panel";
import { applyNotices, emptyNoticeState, markAllRead as markAllNoticesRead, markOneRead, unreadOf, type Notice, type NoticeState } from "./api/notice-state";
import { loadToolPayload } from "./api/tool-payload";
import { applyCompactionEvent, compactionLabelOf, IDLE_COMPACTION, reasonTextOf, type CompactionState } from "./api/compaction-state";
import type { PeerTarget } from "./views/PeerPanel";
import { NavRail } from "./design/rail";
import { DragHandle, ResizeColumn } from "./design/resize-column";
import { ConfirmDialog } from "./design/overlay";
import { badgeTextOf, Button, ComposerButton, EmptyState, IconButton, Label, Row, SessionRow, Skeleton, ClickableRow, Spinner } from "./design/ui";
import { Modal } from "./design/overlay";
import { SessionTreeToggle } from "./views/session-tree-toggle";
import { buildHeaderSegments, findSessionRow, headerTaskOf, headerTitleOf, joinHeaderSegments, taskTitleKey } from "./api/header-strip";
import { SAME_GROUP_LABEL, TASK_GROUP_LINE, groupIdOf, sameGroupOf } from "./api/group-mark";
import { reviewPathFromCache, reviewSourcesPath, withReviewPath } from "./api/review-sources-url";
import { shouldRequest } from "./api/task-title-cache";
import { writeDraft } from "./api/composer-draft";
import { historyNavigate, inputHistoryOf, NO_HISTORY_CURSOR, type HistoryCursor } from "./api/input-history";
import type { SessionRow as SessionRowData } from "../../src/session-rows.ts";
import { rowActivityOf, type RowActivity, type RowFailureKind, type RowPhase } from "../../src/row-activity.ts";
import { mergeNewerTail, mergeOlderPage } from "../../src/session-page.ts";
import { useCopyOnSelect } from "./use-copy-on-select";
import { CopyFeedbackToast } from "./views/copy-toast";
import { ProjectOverviewCard } from "./views/project-overview";

/*
 * 重面板延迟加载（Task 0003 · P4）。
 *
 * 依据 P1 实测（evidence/p1/attribute.md）：首屏入口里 ReviewPanel 占 6.6%、settings 2.1%、
 * SessionHistory 1.3%、AgentConfig 1.1%、工作台树 ~2%——它们都是"点了才会打开"的面板，
 * 却因为顶层 import 与首屏一起下载。改成 `lazy(() => import(...))` 后，首屏只保留壳
 * （rail、会话列表、消息区、输入框）与它们的同步依赖。
 *
 * 不拆 App 结构：每处用法仍写原组件名，外面只多一层 `<LazyPanel>`（Suspense + 错误边界）。
 * 类型仍从原模块 `import type`，不会把模块拉回首屏。
 */
const ReviewPanel = lazy(() => import("./views/ReviewPanel").then((m) => ({ default: m.ReviewPanel })));
const SettingsSurface = lazy(() => import("./views/settings-surface").then((m) => ({ default: m.SettingsSurface })));
const WorkbenchSurface = lazy(() => import("./views/workbench").then((m) => ({ default: m.WorkbenchSurface })));
const WorkbenchCompose = lazy(() => import("./views/workbench-compose").then((m) => ({ default: m.WorkbenchCompose })));
const AgentConfigModal = lazy(() => import("./views/AgentConfig").then((m) => ({ default: m.AgentConfigModal })));
const TurnInspector = lazy(() => import("./views/SessionHistory").then((m) => ({ default: m.TurnInspector })));
const FilePanel = lazy(() => import("./views/FilePanel").then((m) => ({ default: m.FilePanel })));
const FileTree = lazy(() => import("./views/FileTree").then((m) => ({ default: m.FileTree })));
const DirectoryPicker = lazy(() => import("./views/DirectoryPicker").then((m) => ({ default: m.DirectoryPicker })));
const PeerPanel = lazy(() => import("./views/PeerPanel").then((m) => ({ default: m.PeerPanel })));
/*
 * 房间列表（R1 · F1）：只有点了左栏「房间」才需要 —— 独立 chunk，不进首屏（≤230000 B）。
 * 与上面几个面板同一套 `LazyPanel` 边界（加载态 + 失败重试），不另写 Suspense。
 */
const RoomsPanel = lazy(() => import("./views/rooms-panel").then((m) => ({ default: m.RoomsPanel })));
/*
 * 选中功能条（Task T3）：它在**拖选之后**才出现，与上面几个面板同一类（点了才会用到）——
 * 首屏不带它（≤230000 B 门禁）；弹出时加载一个本地 chunk，看不到中间态（`loading={null}`）。
 */
const SelectionToolbar = lazy(() => import("./views/selection-toolbar").then((m) => ({ default: m.SelectionToolbar })));

/*
 * 访客组（152 · 0031）：左栏最后一块，只有主人用 —— 独立 chunk 不进首屏（≤230000 B）。
 * 原来是顶层 import：152 加了归属 join 后增量 +351 B gzip，首屏只剩 131 B 放不下，
 * 改成与上面几个面板同一套 lazy + LazyPanel 边界（实测基线 229869 B）。
 */
const GuestOwnerGroup = lazy(() => import("./views/guest-owner-group").then((m) => ({ default: m.GuestOwnerGroup })));

// 三级级联菜单：第1列 Agent → 第2列 其 Projects → 第3列 该项目的所有事情 → 主区聊天。
// 折叠态统一走 44px 单轨（design/rail.tsx），成本不随层数增长；宽度全部由 design/layout.ts 计算。
// 视觉：tokens（design/tokens.css）+ primitive（design/ui.tsx），页面层只组装。
type Agent = { id: string; name: string; description?: string; avatar?: AgentAvatarSpec; defaultProjectId?: string;
  /** 实体种类（0038 · T4a，/api/entities 下发）：缺省按 ai；判据不猜 id 前缀。 */
  kind?: "ai" | "human";
  /** 是否本人（0006 · S3，后端算 entity.id === 账号 id）：前端只消费，不比 id（设计 §P0-B）。 */
  isSelf?: boolean };
type Project = { id: string; name: string; isDefault: boolean; path?: string };
type UsageSummary = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; totalTokens: number };
/**
 * 状态标记（项目行与助手行共用）：三个**数量**，不是"有/无"。
 *
 * ## 为什么是三个数字（Task 0005 · 用户 2026-11-03 裁决）
 *
 * 改之前：运行 = 一个呼吸点（不管几个在跑），未读 = 数字。
 * 两个问题：① "3 个会话在跑"和"1 个在跑"长得一样；② 助手层数字是**项目个数**、
 * 项目层数字是**会话个数**，单位不同 → "助手显示 1，点进去看到 6 个未读"没法解释。
 *
 * 现在三层统一为会话数：正在工作 / 已完成待查看 / 失败。
 *
 * ## 样式依据
 *
 * - 运行中（呼吸）：用户裁决 A —— 整个徽标呼吸（与行上脉冲点同一节奏 `animate-pulse`）
 * - 待查看：沿用既有样式（`success-soft` 底 + `success` 字），不新造
 * - 失败：镜像待查看（`danger-soft` 底 + `danger` 字），三种都用同一尺寸，只换色
 * - 排列：运行中(左) → 待查看(中) → 失败(右)（用户指定；与"越需要处理越靠右"一致）
 * - 零值不渲染（照 pi-web `SessionSidebar.tsx:2009`）
 * - `aria-label` 带数量（照 Rocket.Chat `RoomListItem.stories.tsx:55` 的门禁方式，
 *   比按 class 断言稳）
 */
/**
 * 状态徽标（助手行与项目行共用）：**三个计数，都不看已读**。
 *
 * 用户裁决（2026-11-04）：三个徽标 ——
 *   ① 正在跑（呼吸绿）  ② 已正常结束（固定绿）  ③ 异常结束（固定红）
 *
 * 为什么没有"未读"徽标：徽标回答「发生过什么」，不回答「我看没看」。
 * 早期把 ② 做成"未读"，用户点开一个完成的会话后数字从 6 掉到 5 —— 历史事实不该因读过而消失。
 * 「有未读」由**会话行的绿点**表达（那里才需要已读语义）。
 *
 * 零值不渲染（照 pi-web `SessionSidebar.tsx:2009`）；`99+` 规则见 `design-language.md:217`。
 */
/**
 * 状态徽标（助手行与项目行共用）：**三个数字，全部看已读**（用户 2026-11-04 定稿）。
 *
 * 未读只有一种概念：一次回合结束了、用户还没看过。它有两个结果 ——
 * 正常结束（绿）与异常结束（红），**规则完全相同：看过就消失，不持久记录**。
 * 所以徽标回答「有几件事要你看」，与**会话行的点永远同步**：点进去了，点和数字一起减。
 *
 * ## 样式（用户 2026-11-05 选定：P1 配色 + 薄底药丸 + 圆点缩放呼吸）
 *
 * 三种状态**三个色相**，全部「薄底 + 同色深字」：
 *   · 正在跑 → `running` 蓝（#1d4ed8 / #eef2ff）← 换了色相，理由见下
 *   · 已完成 → `success` 绿（#067647 / #ecfdf3）
 *   · 失败   → `danger` 红（#b42318 / #fef3f2）
 *
 * 为什么换掉"实心绿 + 白字"（用户两次指出）：
 *   ① 结构不协调 —— 另外两个是彩色字，只有它是白字，并排看"白 1"和"绿 3"不像一套东西；
 *   ② 颜色撞车 —— 在跑与完成都是绿，实测两个 14px 色块 ΔRGB = **0**，
 *      只靠"在不在呼吸"区分；关掉动画（prefers-reduced-motion）就彻底分不出。
 *   换蓝后 ΔRGB：run↔done 152、run↔err 248、done↔err 198 —— 两两都远。
 *   全套对比度 ≥5.4:1（WCAG AA 正文达标）。
 *
 * 为什么是蓝而不是橙/灰：橙与 danger 红 ΔRGB 只有 32（13px 上几乎一样）；
 * 灰不表达"进行中"。蓝是全行业「进行中」的默认色（进度条 / 加载）。
 *
 * 呼吸：**圆点缩放**（`animate-badge-dot`），不是整体明暗 —— 实心色块整体变淡会让人
 * 以为数字要消失了；只让圆点缩放，数字始终清晰。光环（halo）留给未来的角标形态。
 *
 * 零值不渲染（照 pi-web `SessionSidebar.tsx:2009`）；>99 显示 `99+`（`design-language.md:217`）。
 */
function CountBadge({ count, kind, unit }: { count: number; kind: "running" | "unreadDone" | "unreadError"; unit: "会话" }) {
  if (count <= 0) return null;
  const text = badgeTextOf(count);
  const label = kind === "running"
    ? `${count} 个${unit}正在工作`
    : kind === "unreadDone"
      ? `${count} 个${unit}已完成待查看`
      : `${count} 个${unit}失败待查看`;
  // 薄底 + 同色深字（三态结构一致）；只有"在跑"加圆点缩放的呼吸。
  const tone = kind === "running"
    ? "bg-running-soft text-running animate-badge-breathe"
    : kind === "unreadDone"
      ? "bg-success-soft text-success"
      : "bg-danger-soft text-danger";
  return (
    // 状态徽标是动态数据：截图基线遮掉，只比骨架（testing 2.9）
    // 尺寸：16×16（h-4 min-w-4 px-1）。14px 时字几乎顶满色块（用户："像色块"），
    // 16px 留出内边距才"透气"。px-1（8px）+ 11px 字的数字宽 7.5px = 15.5 → 取 16 的正方形；
    // 用 px-1.5 会撑到 19.5px 宽（比高宽一圈，又变回"色块"）。双数字靠 min-w 自然撑开。
    //
    // 扩散环颜色统一走 keyframes 的 color-mix(--color-running)（badge-prefs 层派生），不再逐元素写死。
    <span className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-micro font-medium leading-none tabular-nums ${tone}`}
      role="status" aria-label={label} title={label} data-state-count={kind}>
      {text}
    </span>
  );
}

function StatusMarks({ status, unit }: { status: { running: number; unreadDone: number; unreadError: number } | undefined; unit: "会话" }) {
  if (status === undefined) return null;
  if (status.running === 0 && status.unreadDone === 0 && status.unreadError === 0) return null;   // 零值不渲染
  return (
    <span className="flex shrink-0 items-center gap-1" data-shot-mask="status-marks">
      <CountBadge count={status.running} kind="running" unit={unit} />
      <CountBadge count={status.unreadDone} kind="unreadDone" unit={unit} />
      <CountBadge count={status.unreadError} kind="unreadError" unit={unit} />
    </span>
  );
}

/**
 * 人行状态（T10 · A9）：只有未读/失败两格——**人不跑模型**（协议 §3.10.1），running 一格不存在，
 * 服务端 aggregate 里即便混进 running（不可能，但要显式丢弃）也不渲染。
 * 同款 CountBadge 形态；几何与助手行一致（testing 2.15：0×0 的假断言不写）。
 */
function humanStatus(status?: { running: number; unreadDone: number; unreadError: number }): { running: number; unreadDone: number; unreadError: number } | undefined {
  if (status === undefined) return undefined;
  if (status.unreadDone === 0 && status.unreadError === 0) return undefined;
  return { running: 0, unreadDone: status.unreadDone, unreadError: status.unreadError };
}

/** 服务端心跳间隔（`src/event-socket.ts` 的 `PING_MS` / SSE 分支的 `STREAM_PING_MS`，两处同值）。 */
const STREAM_PING_MS = 10_000;
/** 流陈旧阈值 = 服务端心跳间隔的 2.5 倍；看门狗检查间隔。 */
const STREAM_STALE_MS = 25_000;
/** 运行态对账间隔：与 SSE 心跳无关的兜底，收敛"漏掉 done 事件"的绿点。 */
const RUN_RECONCILE_MS = 30_000;
/**
 * 运行耗时的本地心跳（任务 0005 · D4）：**秒数不走网络**。
 * 服务端只在 phase/tool 变化时推补丁（≥1000ms 节流）；"跑了多少秒"由前端每秒自己重算。
 * 取值依据：pi-web 的 `CLOCK_TICK_MS = 60_000` 是给"5分钟前"这种粗粒度用的，
 * 而运行耗时是用户盯着看的活数 —— 1 秒是"没卡住"的最小可感知粒度（`05-basis.md` §1.2）。
 */
const ELAPSED_TICK_MS = 1000;
const STREAM_WATCHDOG_MS = 5_000;

/** 全局快照（连接即发）：connectionId 用于焦点上报；seq 是事件基线；running/unread 是服务端真相。 */
type StreamSnapshot = {
  connectionId: string;
  seq: number;
  // 两者都是**跨 Agent** 的全量事实（服务端 `globalSnapshot()`）：左侧助手列要靠它们显示数字，
  // 不能只依赖"当前选中 Agent 的会话列表"。`projectId` 服务端一直有，此前类型漏写。
  running: Array<{ agentId: string; sessionId: string; projectId?: string; turnId?: string; startedAt: string }>;
  /** 未读事实：`state` 区分"完成待看"与"失败待看"（后端 `unread()` 提供）。 */
  unread: Array<{ agentId: string; sessionId: string; projectId?: string; completedAt: string; state?: "done" | "error" }>;
  /**
   * 跨 Agent 的数量聚合（服务端 `aggregateStatus()` 算好，Task 0005 · P8-3）。
   * 左侧助手列与项目行直接吃它 —— 前端不再自己判断四态（那会重写 `running > failure > unread` 的优先级）。
   */
  aggregate?: Array<{ agentId: string; projectId?: string; running: number; unreadDone: number; unreadError: number }>;
};

/** 落盘前去掉纯展示态（ui）：展开/钉住/拖动偏移是"当下正在看"的状态，不存。 */
function stripUi(anno: Annotation): Omit<Annotation, "ui"> {
  const { ui: _ui, ...rest } = anno;
  return rest;
}

type SessionMeta = {
  model: { provider: string; id: string } | null; thinkingLevel: string; running?: boolean; modelOverridden?: boolean;
  activeTaskId?: string | null; usage?: UsageSummary; context?: { percent: number | null; window: number } | null;
  /** 请求体画像（Task 0012 P1）：图片/文本字节 + 上限来源 */
  payload?: { images: number; text: number; estimated: number; effective?: number; limit: number | null; source: string | null; triggerBytes: number | null; targetBytes: number | null };
};
/**
 * 会话行（任务 0005）：**直接复用后端的 SessionRow 类型**，前端不再自己拼一份投影。
 *
 * 为什么要 import 而不是再声明一遍：以前这里声明了 `{title: string, messages: number, peer: ..., failure: ...}`，
 * 与后端实际返回的形状各自演化（`peer` 一处字符串一处对象），改一边另一边不知道。
 * 现在类型只有一处（`src/session-rows.ts`），tsc 会把所有漏改点爆出来。
 */
type SessionItem = SessionRowData;
/**
 * 行补丁的载荷（任务 0005）：与服务端 `src/events.ts` 的 `RowPatch` 对应。
 * 这里独立声明成"可空"版本 —— 线上可能收到老版本/新版本客户端不认识的值，
 * 未知键一律忽略（前向兼容）。
 */
type RowPatchPayload = {
  /** 会话已被删除：把这一行移出列表（Task 0005 · P8 补）。 */
  removed?: true;
  /** 删除前它在聚合里占哪一格；据此把助手行/项目行的数字减一。 */
  was?: "running" | "unreadDone" | "unreadError";
  running?: { since: string; phase?: RowPhase; tool?: string } | null;
  unread?: { since: string } | null;
  failure?: { kind: RowFailureKind; detail: string; at?: string } | null;
  lastActivityAt?: string;
  title?: { raw: string; display: string };
  /**
   * `featureId` 与 `featureTitle` 一起带（Task 0009）：补丁里的 `task` 是整块替换，
   * 漏一个字段 = 切 Task 后行上的 feature 名回退成裸 id，直到下一次刷新。
   * （这份声明是服务端 `src/events.ts` 的 `RowPatch` 的手抄本；两边必须同时改。）
   */
  task?: { id: string; title: string; status: string; type: string; featureId: string; featureTitle?: string } | null;
};
type TaskItem = {
  id: string; title: string; status: string; type: string; category: string; date?: string; isDefault?: boolean;
  /**
   * 所属 feature（服务端 `/tasks` 直接 spread `TaskSummary`，字段已经在响应里）。
   * 前端需要它的理由与 `RowTask.featureId` 同：**Task 编号只在 feature 内唯一**，
   * 任何“按编号定位一个 Task”的请求都必须能带上 featureId（Task 0001 修复）。
   */
  featureId?: string;
};
/**
 * `MessageSpeaker`（Task 0014 · D8′）与 `MessageAuthor`（Task 0012 · D12b）的解析只有一处，
 * 在 `api/user-message.ts`——这里不重复声明，也不在渲染里另写一份"谁是谁"的映射。
 */
type Message = {
  role: "user" | "assistant"; text: string; blocks: Block[]; streaming?: boolean; at?: number; error?: string; failure?: FailureKind;
  /** 仅 `role === "user"` 时有值：这一轮是谁发起的（老字段；新契约用下面的 `author`）。 */
  speaker?: MessageSpeaker;
  /** 后端 D12a：每条 user 消息自己的作者（`user` / `guest` / `agent`）。 */
  author?: MessageAuthor;
  /** ★ 消息身份（Task 0003 · P1）：后端 messagesOf 透出的 session entry id。
   *  历史消息必有；客户端刚推送的流式消息还没有（下一轮 loadMessages 才补上）。 */
  id?: string;
  /** 这一段的生成耗时（ms）与 token（input+output）：过程条统计用（2026-11-02） */
  durationMs?: number; tokens?: number;
  /**
   * Pi 的回合终态（Task 0007）：`done` / `lost` 的唯一判据输入。
   * 后端 `messagesOf()` 原样透出；前端交给 `turnOutcomeOf()` 判，不再用"文本是否为空"猜。
   */
  stopReason?: string;
};
/** Group 只在 hooks/types 一处（api 2.7 同源；Task 0006 起分组里只有会话，没有 room）。 */
type Group = import("./hooks/types").Group;
// 流事件（思考/文本/工具）与运行边界（done/error）都在一条 SSE 上；事件名 = 事件类型。
type TurnEventSegment = { type: "turn"; turnId: string; state: "running" | "done" | "error" };
type AgentEvent = { seq: number; agentId?: string; sessionId?: string; roomId?: string } & (StreamEvent | { type: "done" } | { type: "error"; message?: string } | { type: "agents_changed" } | TurnEventSegment);

const LAST_AGENT = "lifeos.lastAgent";
/**
 * 缓存先出、真相未到时的话（T2）：失败时告诉用户"这是旧内容"，不让缓存冒充事实。
 * 只在 `loadMessages` 的"已画持久化缓存 + 网络失败"分支写；真相回来后按同一常量清掉。
 */
const OFFLINE_CACHE_NOTICE = "连不上后端，显示的是上次缓存的内容；恢复后会自动刷新。";
/** 回前台/重连对账的最小间隔：visibility + online + 重连快照可能同时到达（`frontend/code.md` 2.33）。 */
const REVALIDATE_MIN_INTERVAL_MS = 1200;
// 草稿的键名与读写只有一处（`api/composer-draft.ts`，Task 0043）：Composer 与"退回草稿态"共用。
/**
 * ResponseBar 过程区折叠态，**按 session 持久**（Task 0008 · P3，用户定案：
 * "只要折叠了就一直折叠……不要一会儿开一会儿关"）。
 * 值："open" | "folded"；没写过 = undefined（默认：生成中展开、完成后折叠）。
 */
const RESPONSE_PREF_PREFIX = "lifeos.response.";

/** 读 ResponseBar 的 per-session 折叠偏好。 */
function readResponsePref(sessionId: string | undefined): "open" | "folded" | undefined {
  if (sessionId === undefined) return undefined;
  try { const v = localStorage.getItem(`${RESPONSE_PREF_PREFIX}${sessionId}`); return v === "open" || v === "folded" ? v : undefined; } catch { return undefined; }
}
const lastSessionKey = (agentId: string) => `lifeos.lastSession.${agentId}`;

function readLast(key: string): string | undefined {
  try { return localStorage.getItem(key) ?? undefined; } catch { return undefined; }
}
function writeLast(key: string, value: string | undefined) {
  try { if (value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* 忽略 */ }
}

/**
 * 运行耗时的显示形态（任务 0005）：`12s` / `1m 05s` / `1h 02m`。
 *
 * 为什么带 `tick` 参数：函数本身是纯的，但 React 需要知道"每秒都要重算"——
 * 把 tick 传进来成为依赖，比在组件里塞一个假的 state 读更明确。
 */
function formatElapsed(ms: number, tick: number): string {
  void tick;   // 只为让调用点的渲染依赖它
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** 列头：40px，11px 小标签 + 收起钮（唯一收起入口）。列头只写"这一列是什么"，徽标留给行内数据。 */
function ColumnHeader({ label, hint, count, onHide }: { label: string; hint?: string; count?: number; onHide: () => void }) {
  return (
    // 列内边距 8（design-language §5.1 / D21）：与助手行、分组头同一左缘。
    // 旧值 pl-3(12) 与行的 px-1.5(6) / 分组头的 pl-2(8) 各自平行，一列三条左缘。
    <div className="flex h-10 shrink-0 items-center gap-1.5 px-2">
      <Label tone="nav" className="min-w-0 truncate">{label}</Label>
      {/* 数据统计：列头里的总数（助手/会话各自有多少个），安静地跟在标题后面 */}
      {count !== undefined && (
        <span aria-label={`${label} ${count} 个`} data-shot-mask="column-count" className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-wash-chip px-1.5 text-micro font-medium tabular-nums text-nav-muted">{count}</span>
      )}
      {hint !== undefined && <span className="min-w-0 truncate text-micro text-nav-muted">· {hint}</span>}
      <span className="ml-auto" />
      <IconButton size="sm" label="收起此列" onClick={onHide}><AppIcon name="chevron-left" size={16} /></IconButton>
    </div>
  );
}

/** 读成 data URL 的 base64 部分（不含前缀）。 */
function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma < 0) reject(new Error("读取图片失败"));
      else resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

/**
 * 按 pi-web 上游的档位压缩（docs/design/image-input.md 约束表）：
 * 超过 1MB 才压、最长边 1024、JPEG 0.85；压缩结果由调用方按字节比较，不更小就用原图。
 */
async function fileToImage(file: File): Promise<{ data: string; mimeType: string }> {
  const original = async () => ({ data: await readAsBase64(file), mimeType: file.type });
  if (!shouldCompressImage(file.size, file.type) || typeof createImageBitmap !== "function") return original();
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (bitmap === null) return original();
  try {
    const size = scaledSize(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (context === null) return original();
    context.fillStyle = "#fff";                 // JPEG 无透明：先铺白，否则透明区会变黑
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    const dataUrl = canvas.toDataURL("image/jpeg", CLIENT_JPEG_QUALITY);
    const comma = dataUrl.indexOf(",");
    const data = comma < 0 ? "" : dataUrl.slice(comma + 1);
    if (data === "") return original();
    return { data, mimeType: "image/jpeg" };
  } catch {
    return original();
  } finally {
    bitmap.close();
  }
}

/** 本地回显的用户消息块：文字在前、图片在后，与后端 messagesOf 的顺序一致。 */
function userBlocks(text: string, images: readonly PendingImage[]): Block[] {
  const blocks: Block[] = [];
  if (text !== "") blocks.push({ type: "text", text });
  for (const image of images) blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
  return blocks;
}

/**
 * 主人应用（原 `App`）。改名只为让入口分流有一个明确的另一端：
 * `App` → `/g/<code>` 走访客页，否则走这里（场景一 M1）。
 */
/** B3：guest 新建出来的会话行（owner 行形状），用于把左栏列表补上一条。 */
function guestCreatedRowOf(created: { sessionId: string; title?: { raw: string; display: string } }, agentId: string, project: Project, nowIso: string) {
  return sessionRowOf({
    sessionId: created.sessionId,
    ...(created.title !== undefined ? { title: created.title } : {}),
    agentId,
    project: { id: project.id, name: project.name },
    time: { createdAt: nowIso, lastActivityAt: nowIso, fileModifiedAt: nowIso },
    // owner 行形状要求 guest 归属；刚建的会话属于当前访客自己（`principal` 里有 user，这里只用于映射占位）。
    guest: { userId: "", inviteId: "" },
  });
}

/** B3：当前访客会话的标题（左栏行 → title.display）；找不到给「对话」。 */
function guestTitleOf(groups: Group[], sessionId: string, roomSessionMeta?: { sessionId: string; title?: string }): string {
  for (const group of groups) {
    const row = group.sessions.find((item) => item.sessionId === sessionId);
    if (row !== undefined) return sessionTitleText(row.title, "对话");
  }
  // 0037：房间入口打开的会话（抽屉点行/成员私聊）不在访客普通会话列表（Q3 隔离）→
  // 标题随开随带（按 sessionId 对上才用，不存悬挂态）；都不命中才「对话」。
  if (roomSessionMeta?.sessionId === sessionId) return roomSessionMeta.title ?? "对话";
  return "对话";
}

function OwnerApp({ principal }: { principal: Principal }) {
  /**
   * B1（单壳）：访客渲染的是**同一个 App**，只是入口与数据来源不同。
   * 渲染层只问这一个布尔值决定"有没有某个入口"；取数走 `api/transport.ts`（B2 接）。
   */
  const isOwner = principal.kind === "owner";
  /** 身份只用来决定**取数前缀**（B1/W3 收口）：它是访客 → guest 端点、事件过滤、发送 guard。 */
  const guestTransport = principal.kind === "guest";
  // `/api/ui-prefs` 是 owner-only：访客不发起 GET/PUT（本地缓存照旧，主题用默认/本地值）。
  setUiPrefsRemoteEnabled(isOwner);
  // `/api/logs` 也是 owner-only（W9）：访客页不再上报，只留 console。
  setLogUploadEnabled(isOwner);
  /**
   * 启动兜底（Demo1 P1）：首个事件通道 `snapshot` 到了没有。
   * 10 秒没到 → 顶部给「连接不上后端」+ 重试（不白屏，也不挡本地已缓存的界面）。
   * 测试可用 `window.__lifeosBootTimeoutMs` 缩短（只读一个数字，不改变正常路径）。
   */
  const [channelReady, setChannelReady] = useState(false);
  const [bootTimedOut, setBootTimedOut] = useState(false);
  /**
   * 权限面（D2）：界面只按 `capabilities` 决定入口有无，不再看 `principal.kind`。
   * 启动时的默认值只用于"`/api/me` 回来之前"：主人=true、访客=false（保守）；
   * 接口 404/未知（当前 D2 没这条路由）时**保持默认**，不弹错。
   */
  const [caps, setCaps] = useState<Capabilities>(() => (isOwner ? { canWrite: true, canAdmin: true } : { canWrite: false, canAdmin: false }));
  const [capsNotice, setCapsNotice] = useState<string>();
  /**
   * 访客身份抢占（R2.1-133）：主人浏览器登过分享链接 → guest cookie 顶掉本机身份
   * （`src/identity.ts:52-77` guest 判在 loopback 之前；而前端 principal 按路径判 owner，`principal.ts:31`）
   * → 壳照主人渲染、owner 请求全 403。主判定：/api/me 的 kind==="guest"（启动必到，零新增请求）；
   * 兜底：壳开着时被抢 → owner-only 403 事件（fetch-timeout 发，取先到）。横幅是逃生口，不改身份模型。
   */
  const [ownerHijack, setOwnerHijack] = useState(false);
  useEffect(() => {
    let alive = true;
    void fetchMe().then((result) => {
      if (!alive) return;
      if (result.kind === "ok") {
        setCaps(result.capabilities); setCapsNotice(undefined);
        // 主判定（R2.1-133）：服务端身份确实是访客。严格按 kind，不按能力位推断（注册用户能力位也可能是 false，会误报）。
        if (result.body.kind === "guest") setOwnerHijack(true);
        return;
      }
      if (result.kind === "error") setCapsNotice(result.message);
    });
    return () => { alive = false; };
  }, []);
  // 兜底接收（R2.1-133）：壳开着时被抢（访客在别的标签页登录、cookie 同 origin 共享）→ 任一 owner-only
  // 请求 403 且文案命中（fetch-timeout 判）→ 这里亮横幅；与上面的 /api/me 主判定取先到。
  useEffect(() => onOwnerForbidden(() => setOwnerHijack(true)), []);
  useEffect(() => {
    if (channelReady) { setBootTimedOut(false); return; }
    const override = (window as { __lifeosBootTimeoutMs?: unknown }).__lifeosBootTimeoutMs;
    const ms = typeof override === "number" && Number.isFinite(override) && override > 0 ? override : 10_000;
    const timer = window.setTimeout(() => { if (connectionRef.current === undefined) setBootTimedOut(true); }, ms);
    return () => window.clearTimeout(timer);
  }, [channelReady]);
  /*
   * 工作区（Task 0017 · P5）：agents / agent / profile / groups / selectedProjectId /
   * collapsedGroups / loaded 整块搬进 `hooks/useWorkspace.ts`；折叠持久化抽到
   * `layout-storage.ts`（纯 localStorage，可单测）。纪律原样保留（缓存优先、空数组不覆盖缓存）。
   */
  const workspace = useWorkspace();
  const {
    agents, setAgents, entities, setEntities, agent, setAgent, profile, setProfile,
    groups, setGroups, selectedProjectId, setSelectedProjectId,
    collapsedGroups, setCollapsedGroups,
    agentsReady, setAgentsReady, groupsReady, setGroupsReady, resolving, setResolving,
  } = workspace;
  // 显示偏好（两个滑块）：内容宽度 + 字号，落 localStorage
  /*
   * 外观与偏好（Task 0017 · P5）：整块搬进 `hooks/useAppearance.ts`。
   *
   * 搬走的东西：theme / prefs / badges / selectionPrefs / viewportWidth /
   * settingsOpen / settingsSection / displayPrefsOpen，以及它们对应的 6 个 effect
   * （主题应用顺序、服务端偏好拉取、显示偏好落盘、徽标 soft 派生、视口跟踪）。
   * **零行为变化**：原实现的注释与顺序逐条保留在那个文件里（含"引擎兜底 → 包覆盖 → L3"）。
   */
  const appearance = useAppearance();
  const {
    theme, setTheme, prefs, setPrefs, badges, setBadges,
    selectionPrefs, setSelectionPrefsAndPersist, viewportWidth,
    settingsOpen, setSettingsOpen, settingsSection, setSettingsSection,
    displayPrefsOpen, setDisplayPrefsOpen,
  } = appearance;
  /**
   * 左栏访客组头「设置」的焦点码（0039 · T4c）：一次性下发——GuestSection 展开该码编辑表单后
   * 回调清空；不清会在每次进设置页都重复展开（变成"粘住"）。
   */
  const [guestFocusInvite, setGuestFocusInvite] = useState<string>();
  /**
   * 左栏访客用户行「去设置」的焦点用户（0041 · B4）：一次性下发——GuestSection 展开该用户配置后
   * 回调清空（与焦点码同一模式，避免“粘住”）。
   */
  const [guestFocusUser, setGuestFocusUser] = useState<string>();

  /**
   * 这一帧的等待是**冷启动**还是**应用内导航**（Task 0042 · P5）。
   *
   * 两者的体感要求相反：冷启动用户没有参照物，需要一点"在动"的反馈（骨架）；
   * 而切 Agent / 切会话是用户**刚点的动作**，等待有界，骨架只会把"点了"变成"卡了一下"
   *（用户 2026-11-30 原话"还是有那种加载的感觉"）。
   * 参考 pi-web `components/AppShell.tsx:885`：恢复期 `showPlaceholder = false`，什么都不画。
   *
   * 只由首屏恢复流程收尾时置 false —— 之后一直是 `navigate`，刷新页面才会回到 `cold`。
   */
  const [coldStart, setColdStart] = useState(true);
  const [sessionId, setSessionId] = useState<string>();
  const [messages, setMessages] = useState<Message[]>([]);
  /**
   * 已选中会话、消息还在路上（Task 0019）。**取代** Task 0016 的 `sessionLoading`
   * （两者语义相同，0019 把它挪进纯函数 `chatSurfaceOf` 并补了"内容优先"的顺序规则）——
   * 合并时只留一套状态，避免"同一个加载态两处各判一次"。
   *
   * 为什么需要它：`sessionId` 一被设置，聊天区按旧逻辑就只剩两种判断——
   * "没会话 = 草稿"，"有会话 = 内容"。而"有会话但消息还没回来"这一瞬间会被画成
   * 「发一条消息开始对话」—— 一个**结论**（这个会话是空的），用户接着就看到消息填进来。
   * 只由 `openSession` 设置；回合结束后的 `loadMessages` 不设，否则每次回复完成都会闪一次骨架。
   *
   * 与 B1（缓存）的关系：命中缓存时**不置**这个标志 —— 否则"先用缓存渲染"会被骨架盖住。
   */
  const [messagesLoading, setMessagesLoading] = useState(false);
  /**
   * 会话消息缓存（Task 0016 · B1）。
   *
   * 命中就先用、后台校验；**流式期间不用缓存也不写缓存**（判据 `cacheableOf`）。
   * 三条硬规则与参考取舍见 `message-cache.ts` 头注。
   */
  const messageCache = useRef(createMessageCache());
  /**
   * 会话尾窗的**持久化**缓存（T2）：跨刷新/重启的"先出内容"。
   *
   * 与内存缓存的分工：内存管"同一个页面生命周期内的切会话"（同步、600s）；
   * IndexedDB 管"PWA 被杀/刷新/手机隔天打开"（异步 1–5ms、72h）。
   * 失败自动降级为"骨架 + 网络"（`api/idb-store.ts` 头注）。
   */
  const tailStore = useMemo<TailStore>(() => createTailStore(), []);
  /**
   * 乐观插入的新会话行（sessionId → 行 + 过期时刻）。
   *
   * 只在**当前 Agent** 的列表里生效（条目带 agentId）：切 Agent 时不能把 A 的新会话
   * 画到 B 的列表上（`frontend/code.md` 2.12）。服务端行到达后自动退场。
   */
  const optimisticRows = useRef<Map<string, OptimisticEntry>>(new Map());
  /** 对账去重（T2 · P6）：visibility / online / 重连快照可能同时到达，1.2 s 内只对一次。 */
  const lastRevalidateAt = useRef(0);
  /** WS 首连不算"重连"：首屏自己已经取过一轮（不在启动时白打一套请求）。 */
  const snapshotSeen = useRef(false);
  /** 批注（Task 0003 · P2/P3）：独立于消息的一条状态线，不混进 messages。 */
  const anno = useAnnotations();
  /**
   * 批注落盘（Task 0003 · P5）：边标边存，与发消息解耦。
   * 失败只提示不回滚——批注在本机已可见，丢掉它的代价比"存不上"更大；
   * 下次改动会再写一次（事件流最后一条生效）。
   */
  /** toast 在下面才 useToast()，这里用 ref 转发，避免 TDZ（定义顺序问题）。 */
  const toastRef = useRef<((text: string, tone?: "success" | "error") => void) | undefined>(undefined);
  /*
   * 滚动位置（S5）：刷新后回到上次位置。键带 agentId（跨 Agent 不串），
   * 恢复只在首次挂载做一次（之后由用户滚动接管）。
   */
  const agentListRef = useRef<HTMLDivElement | null>(null);
  /** 保存滚动位置（节流：只用 rAF 标记，写 localStorage 在卸载/切换时） */
  const onAgentListScroll = useCallback(() => {
    const el = agentListRef.current;
    if (el === null || agent?.id === undefined) return;
    try { sessionStorage.setItem(`lifeos.scroll.agents.${agent.id}`, String(el.scrollTop)); } catch { /* 隐私模式 */ }
  }, [agent?.id]);

  const persistAnnotation = useCallback((
    op: "add" | "update" | "remove",
    payload: Annotation | { id: string },
    targetSessionId: string | undefined,
  ) => {
    const aid = agent?.id;
    if (aid === undefined || targetSessionId === undefined) return;
    void fetch(`/api/agents/${aid}/sessions/${targetSessionId}/annotations`, {
      method: "POST", headers: { "content-type": "application/json" },
      // ui 是纯展示态，不落盘（见 phases/P5 的"哪些字段落盘"）
      body: JSON.stringify({ op, annotation: op === "remove" ? payload : stripUi(payload as Annotation) }),
    }).then((r) => { if (!r.ok) toastRef.current?.("批注保存失败（本机仍可见，下次改动会重试）", "error"); })
      .catch(() => { toastRef.current?.("批注保存失败（网络错误）", "error"); });
  }, [agent?.id]);

  /**
   * 把一批批注标成"已发送"并落盘（**一次请求**，不是 N 次）。
   *
   * 为什么单开一个而不是循环调 `persistAnnotation("update")`：
   * 标记总是一批一起发生（这次发送带走的全部批注）。N 次 update 会写 N 次盘、
   * 发 N 个请求，中途失败还会留下"一半已标、一半没标"的坏状态——
   * 那正好会造成"下一轮把剩下的一半又发一遍"，也就是我们要修的那个 bug。
   */
  const persistConsume = useCallback((
    ids: readonly string[],
    sendId: string,
    targetSessionId: string | undefined,
  ) => {
    const aid = agent?.id;
    if (aid === undefined || targetSessionId === undefined || ids.length === 0) return;
    void fetch(`/api/agents/${aid}/sessions/${targetSessionId}/annotations`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "consume", ids: [...ids], consumedBy: sendId }),
    }).then((r) => { if (!r.ok) toastRef.current?.("批注已发送，但状态没存住（刷新后可能重复发送）", "error"); })
      .catch(() => { toastRef.current?.("批注已发送，但状态没存住（网络错误）", "error"); });
  }, [agent?.id]);

  /** 传给消息体的批注操作（用 useMemo 稳定引用，否则每条消息每帧都重建）。 */
  /**
   * 批注作者：当前用户。id 来自 `/api/profile`（`users/<id>/user.json`，实测 `xu-later`）。
   * 拿不到时退回 "user"——宁可 id 不精确，也不要让 `author` 为空字符串。
   */
  const annoAuthor = useMemo<AnnotationAuthor>(
    () => ({ kind: "user", id: profile?.id ?? "user" }),
    [profile?.id],
  );
  const annoActions = useMemo(() => ({
    add: (anchor: Parameters<typeof anno.add>[0], marks: Parameters<typeof anno.add>[1], note: Parameters<typeof anno.add>[2]) => {
      const id = anno.add(anchor, marks, note, annoAuthor);
      persistAnnotation("add", {
        id, author: annoAuthor, messageId: anchor.messageId, blockIndex: anchor.blockIndex,
        start: anchor.start, end: anchor.end, quote: anchor.quote, marks: [...marks], note,
        ui: { mode: "open", pinned: false, dx: 0, dy: 0 },
      }, sessionId);
      return id;
    },
    setMarks: (id: string, marks: readonly string[]) => {
      anno.setMarks(id, marks);
      const next = anno.annotations.find((a) => a.id === id);
      if (next !== undefined) persistAnnotation("update", { ...next, marks: [...marks] }, sessionId);
    },
    setNote: (id: string, note: string) => {
      anno.setNote(id, note);
      const next = anno.annotations.find((a) => a.id === id);
      if (next !== undefined) persistAnnotation("update", { ...next, note }, sessionId);
    },
    togglePinned: anno.togglePinned, setOffset: anno.setOffset,
    remove: (id: string) => {
      anno.remove(id);
      persistAnnotation("remove", { id }, sessionId);
    },
    open: anno.open,
  }), [anno, annoAuthor, persistAnnotation, sessionId]);

  /**
   * 发送失败时要恢复的批注快照。
   * 为什么需要：点发送时批注会被 clear()，而 sendText 的 fail 路径会把文字回填到输入框——
   * 如果不同时恢复批注，用户就丢了刚写的一批批注（实测会丢）。
   */
  const pendingAnnoRestore = useRef<readonly Annotation[] | undefined>(undefined);
  /**
   * 等待打标记的批注 id：发送受理成功后记下，等 `loadMessages` 拉回**带 id 的用户消息**
   * 再用它的 id 作 `consumedBy`。
   *
   * 为什么不能用一次性随机 id：consumedBy 还承担**归属**——已发送的批注要显示在
   * "它被发送的那一轮"的 MarkBar 里（用户 2026-11-04 规则 2）。随机 id 无法反查轮次，
   * 只有落盘的用户消息 id 能。
   */
  const pendingConsumeIdsRef = useRef<readonly string[] | undefined>(undefined);

  /** 批注面板折叠态（默认展开）。 */

  /**
   * 批注列表（表格用）：按"消息顺序 + 段内偏移"排序。
   * 用 messages 的 id 序列当消息顺序，避免按数组下标排（下标会随重渲染变）。
   */
  /** 消息 id 顺序（MarkBar 与发送共用同一套排序，保证"看到的=发出去的"）。 */
  const messageOrderForAnnos = useMemo(
    () => messages.map((m) => m.id).filter((id): id is string => id !== undefined),
    [messages],
  );

  const annoOrdered = useMemo(() => {
    const order = messages.map((m) => m.id).filter((id): id is string => id !== undefined);
    const rank = (id: string): number => { const at = order.indexOf(id); return at < 0 ? Number.MAX_SAFE_INTEGER : at; };
    return [...anno.annotations].sort((a, b) => {
      const byMessage = rank(a.messageId) - rank(b.messageId);
      if (byMessage !== 0) return byMessage;
      if (a.blockIndex !== b.blockIndex) return a.blockIndex - b.blockIndex;
      return a.start - b.start;
    });
  }, [anno.annotations, messages]);

  
  /**
   * 定位：滚到被批注文字处，并展开那条批注的框。
   * 用 DOM 查询 + scrollIntoView；展开通过 store 的 open()（渲染层会按 id 打开）。
   */
  /**
   * 单击批注列表的一行 = **定位 + 钉住**；再点一次 = 取消钉住。
   * （用户 2026-11-03："不用展示那个定位，单击那一行就是定位，就是盯住，
   *   再次单击就是取消钉住。"）
   *
   * 取消钉住时**不滚到原文**——用户是在"收起来"，再把他拉过去没有道理；
   * 也不清偏移（位置是用户摆的，与钉住无关）。
   */
  const onAnnoRowClick = useCallback((id: string) => {
    const target = anno.annotations.find((a) => a.id === id);
    if (target === undefined) return;
    const wasPinned = target.ui.pinned;
    anno.togglePinned(id);
    if (wasPinned) {
      // 取消钉住 = 收卡（Task 0008）：hover 收起已删，否则卡片永不退场。
      window.dispatchEvent(new CustomEvent("lifeos:annotation-close", { detail: { id } }));
      return;
    }
    anno.open(id);
    // 打开并定位到原文（MarkBar 行点击是卡片唯一的打开入口，用户 2026-11-05 裁决）
    window.dispatchEvent(new CustomEvent("lifeos:annotation-locate", { detail: { id } }));
    window.requestAnimationFrame(() => {
      const host = document.querySelector(
        `[data-message-id="${target.messageId}"] [data-testid="message-text"][data-block-index="${target.blockIndex}"]`,
      );
      if (host instanceof HTMLElement) host.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }, [anno]);

  /**
   * ResponseBar 过程区的 per-session 展开态（用户手动点过的才记；没记过的用默认规则）。
   * `undefined` = 该 session 用户从未点过。
   */
  const [responsePrefs, setResponsePrefs] = useState<Record<string, "open" | "folded">>(() => ({}));
  /**
   * 切换过程区的展开态（Task 0015 · P2）。
   *
   * **参数是用户眼前看到的那个值**（`processOpenOf(...)` 的渲染结果），不再自己拿
   * `busyRef` 推一遍——以前两处 live 不同源（渲染用 `messageLive`、点击用 `busyRef`），
   * 两者不一致时点一下会算出与预期相反的 next（"点了没反应"）。
   */
  const toggleResponseProcess = useCallback((currentOpen: boolean) => {
    if (sessionId === undefined) return;
    const next = currentOpen ? "folded" : "open";
    // 副作用放在 updater **外面**：updater 必须是纯函数（StrictMode 会双调用，
    // 写在里面会写两次盘，实测得到与界面相反的值）
    try { localStorage.setItem(`${RESPONSE_PREF_PREFIX}${sessionId}`, next); } catch { /* 忽略 */ }
    setResponsePrefs((prev) => ({ ...prev, [sessionId]: next }));
  }, [sessionId]);

  /** 这条批注当前是否钉住（列表行据此高亮，也让"再点一次取消"可被看见）。 */
  const annoPinnedOf = useCallback(
    (id: string) => anno.annotations.find((a) => a.id === id)?.ui.pinned === true,
    [anno.annotations],
  );

  /** 草稿作用域（会话 id；无会话时 agent/project）——文字草稿与图片附件共用同一归属。 */
  const draftKey = sessionId ?? (agent !== undefined && selectedProjectId !== undefined ? `${agent.id}/${selectedProjectId}` : undefined);
  /*
   * 输入区：附件 / 批注触发 / 贴底由 `hooks/useComposer.ts` 管；
   * **草稿文本与斜杠面板在 `views/Composer.tsx` 里自管**（Task 0043）——
   * 它们逐键变化，留在 App 会让每敲一个字符重渲染整棵 App（实测 15.8ms/键）。
   * App 需要文字时走 `composerRef.current.getText()`；需要改文字时走命令式方法。
   */
  const composer = useComposer(draftKey);
  const {
    attachments, setAttachments, attachmentMap, setAttachmentMap,
    draftRequest, requestDraft, onDraftHandled,
    atBottom, setAtBottom,
  } = composer;
  const composerRef = useRef<ComposerHandle>(null);
  /**
   * 打开命令面板的**转发**：`openModelPalette` 定义在 `composerRef` 之前（依赖顺序），
   * 直接引用会形成"用前声明"的时序问题；与 `sendTextRef` 同一手法（ref 转发）。
   */
  const openPaletteRef = useRef<((items: readonly ComposerCommand[]) => void) | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  /**
   * 检视评论引用（A8 + G3）：**结构化条目**，不是拼进正文的文本。
   * 发送时由 `commentsToText()` 合成（同一条实现，不新造格式）；发送成功清空、失败回填。
   */
  const [commentRefs, setCommentRefs] = useState<CommentRef[]>([]);
  const commentRefsRef = useRef<CommentRef[]>([]);
  /** 附件与该 ref 的**作用域一致**（Task 0019）：[key=draftKey, images] 成对存，
   *  跨渲染回调读到时能判断“这份图是不是当前会话的”，不会把 A 的图发到 B。 */
  const attachmentsRef = useRef<{ key: string | undefined; images: PendingImage[] }>({ key: undefined, images: [] });
  const attachmentSeq = useRef(0);

  // 输入法组字：组字中/刚提交 100ms 内的 Enter 不发送（照 Pi Web ChatInput 的判定，见 reference-baseline）
  /**
   * **输入法组字中**（全局 Esc 用）。
   *
   * 为什么 App 还需要它：`document` 上的 Esc 打断（Task 0007 · A2）也要跳过组字状态。
   * 但"组字"是 textarea 的属性 —— 所以由 Composer 通过 `onComposingChange` 回播一个布尔到 ref，
   * ref 不参与渲染（回播不触发重渲染）。
   */
  const composingRef = useRef(false);
  /** 组字刚结束的时刻（100ms 内不发送）：判定发生在 Composer 内部，App 不需要。 */
  const busyRef = useRef(false);          // 供回调读的即时 busy（state 有渲染延迟）
  /** busy 属于哪个会话：切会话/切 Agent 后旧 busy 不得拿去对账新会话（C120）。 */
  const busySessionRef = useRef<string | undefined>(undefined);
  const submittingRef = useRef(false);    // 防快速连按 Enter 重复提交
  /*
   * 在途提交的**共享落定 promise**（0016）：建会话/新回合提交在途时，后来的 sendText
   * 不再静默丢弃，而是 await 同一份 promise 落定后带最新事实重走（busy→入队 / idle→新回合）。
   * ref 挂 promise、不做数组：不造第二套前端队列，窗口期每条各自 POST，服务端队列一次吃完。
   */
  const createSessionWaiterRef = useRef<Promise<string> | undefined>(undefined);
  const submitSettleRef = useRef<Promise<void> | undefined>(undefined);
  const lastEventAtRef = useRef(0);       // 心跳：最近一次流事件时间（判断"跑丢了"）
  const lostCheckRef = useRef(false);    // 判丢检查互斥（异步查 running 时不要重入）
  /**
   * 输入历史（↑/↓ 浏览）的游标 —— Task 0012。
   *
   * 历史**不在这里存**：它由当前会话的消息派生（`inputHistoryOf(messages)`，见下面 `inputHistory`）。
   * 这里只存"浏览到第几条"，并且**带上它属于哪个作用域**（会话或草稿键）：
   * 作用域一变（切会话/切 Agent/发首条消息从草稿变会话），游标自动作废，
   * 不依赖 React effect 的执行时机去"记得清"（那正是老实现漏清的原因）。
   */
  // 补发必须走 ref 里的最新 sendText：SSE 订阅只建一次（deps 不含 sessionId），
  // 直接调用闭包里的 sendText 会拿订阅那一帧的 sessionId（实测：内容被静默丢弃／发去旧会话）。
  const sendTextRef = useRef<(raw: string) => void>(() => {});
  // 运行事实（协议 P1·1.4）：三态列表、turn 事件、排队区的唯一事实源；呈现层只读它
  const [runFacts, setRunFacts] = useState(emptyRunFacts);
  /** 每秒 +1：只为让"运行耗时"重算（不触发任何请求、不改数据）。 */
  const [elapsedTick, setElapsedTick] = useState(0);
  /**
   * 日期桶折叠（Task 0001 · 拍板 D2）：键 = `${projectId}:${bucket}`。
   * 不持久化：桶键随日期迁移（今天建的明天变"昨天"），昨天的折叠状态对今天的桶无意义。
   */
  const [collapsedDateBuckets, setCollapsedDateBuckets] = useState<Record<string, boolean>>({});
  /**
   * 会话树的展开记忆（Task 0008 · D2）：默认全折叠，存的是「用户展开过哪些会话」。
   * 状态是渲染的事实源；localStorage 只负责"下次打开还记得"（`api/session-tree-fold.ts`，
   * 坏值 → 空集 = 全部折叠，不抛）。
   */
  const [expandedTrees, setExpandedTrees] = useState<ReadonlySet<string>>(() => readExpandedIds());
  useEffect(() => { writeExpandedIds(expandedTrees); }, [expandedTrees]);
  /**
   * 选中会话的**祖先链**（Task 0008 · D7 自动展开的依赖键）。
   *
   * 为什么不把 `groups` 直接放进 effect deps：列表每次刷新/流式 `row` 补丁都会换数组，
   * 那会把用户**手动折起来**的祖先在下一秒又弹开（用户拍板：手动折叠在重新选中前应保留）。
   * 祖先链变化（会话加载后祖先才出现 / 选中了另一条分支）才需要重算。
   */
  const selectedAncestorKey = ancestorsOf(groups.flatMap((group) => group.sessions), sessionId).join(">");
  useEffect(() => {
    if (sessionId === undefined) return;
    setExpandedTrees((previous) => withAncestorsExpanded(previous, groups.flatMap((group) => group.sessions), sessionId));
    // 依赖刻意不含 groups（见上方注释）；sessionId 或祖先链变了才重算
  }, [sessionId, selectedAncestorKey]);
  /** 展开/收起一棵子树（Task 0008）：只改视图状态，不碰会话数据（tree/blocks/分桶都不变）。 */
  const toggleTree = (treeSessionId: string) => {
    setExpandedTrees((previous) => {
      const next = new Set(previous);
      if (next.has(treeSessionId)) next.delete(treeSessionId);
      else next.add(treeSessionId);
      return next;
    });
  };
  /** 新建房间模态（Task 0001 · D5）：锚定在当前选中的 agent × project。 */
  /** 服务端给的跨 Agent 聚合（P8-3）；未收到快照前为空，此时只靠当前 Agent 的行。 */
  /** 每会话"上次是否在跑"（只在翻转时改聚合数字，避免节流重复补丁导致重复加）。 */
  const runningRef = useRef(new Map<string, boolean>());
  const unreadRef = useRef(new Map<string, boolean>());
  /** 每会话当前计进了哪一格（查看时才知道该减 unreadDone 还是 unreadError）。 */
  const unreadSlotRef = useRef(new Map<string, "unreadDone" | "unreadError">());
  /**
   * **所有 Agent 的逐会话状态**（唯一事实源，2026-11-04 重写）。
   *
   * 用户的原话：「这不就是个状态机吗」—— 对。此前用"每 Agent 每项目三个计数器"（+1/-1），
   * 那个模型天生会错：重复补丁重复加、别的 Agent 的补丁被过滤、漏一条就永久错位，
   * 每条路径（查看/删除/重连）都要记得对称地减。
   * 现在只存"这条会话现在是什么状态"，数字由 deriveStatus **数出来**，永不漂移。
   *
   * 三态互斥（与后端 aggregateSlotOf 一致）：running / unreadDone / unreadError；
   * 不在表里 = 不计数（已看过、或从未结束）。
   */
  const [sessionSlots, setSessionSlots] = useState<Map<string, SlotEntry>>(() => new Map());
  /**
   * 槽位的只读镜像：对账 effect 需要**同步**判断"是否真的不一致"（`setState(fn)` 的函数是
   * 渲染期才执行的，在里面置标志位再读会是 false）。这是 React 里读"当前值"的标准做法，
   * 不引入第二份事实源 —— 写入仍然只走 `setSessionSlots`。
   */
  const sessionSlotsRef = useRef(sessionSlots);
  sessionSlotsRef.current = sessionSlots;
  const runFactsRef = useRef(runFacts);
  runFactsRef.current = runFacts;

  const streamRef = useRef(createStreamState());   // 本轮块槽位（思考/文本/工具按 contentIndex 归并）
  const [phase, setPhase] = useState<Phase>("waiting");
  const [retry, setRetry] = useState<{ attempt: number; maxAttempts: number; delayMs: number; message: string; startedAt: number } | undefined>();
  /**
   * 上下文压缩状态（Task 0041 · P2）。三态纯函数派生（`api/compaction-state.ts`）。
   * 只在“正在压缩 / 刚失败”时常显；成功后清回 idle（结果在历史的 CompactionCard 里）。
   */
  const [compaction, setCompaction] = useState<CompactionState>(IDLE_COMPACTION);
  /**
   * 最近一轮失败前，Pi 自动重试了几次（Task 0007 · A1）。
   * 来源是 `auto_retry_end` 的 `attempt`（Pi CLI 同款：`Retry failed after N attempts`）。
   * 只用于失败块的说明文字；换会话/新回合时清空。
   */
  const [retriedTimes, setRetriedTimes] = useState<number | undefined>();
  /** 左侧本轮槽的"结果/中断"说明：属于这一轮（不属于用户消息） */
  const [turnStatus, setTurnStatus] = useState<{ text: string } | undefined>();
  /**
   * 发送失败的**可见残留**（Task 0014 · S11）。
   *
   * 为什么不能放进 `messages`：`fail()` 之后会 `loadMessages()` 用服务端事实整体替换 `messages`，
   * 而"发送被拒"这条在服务端根本不存在（后端没受理），于是刚塞进去的错误气泡会被**立刻冲掉**。
   * 实测现场：用户连点 5 次 409，界面全程无提示，只能来问"为什么发不出去"。
   *
   * 所以错误放独立状态：只有用户发起下一个动作（再发一条 / 切会话）才清。
   * 参考：LibreChat `steer` 的拒绝码要告诉客户端**怎么降级**（`request.ts:384-387`），
   * 我们的 toast 直接用服务端的 `message`（它已写明三种出口）。
   */
  const [tailError, setTailError] = useState<string | undefined>();
  /**
   * 会话加载**已明确失败**（Task 0028 · P2）：超时 / 网络错 / http 错。
   *
   * 与 `messagesLoading` 分开：那个表示"还没到"，这个表示"不会来了"。
   * 混成一个布尔就是缺陷 D2 的成因 —— 界面只能喊"加载中"，而它永远不会结束。
   */
  const [loadFailure, setLoadFailure] = useState<LoadFailure | undefined>();
  /** 会话列表（`/groups`）失败：有缓存时只是提示，无缓存时列表出错误态。 */
  const [groupsFailure, setGroupsFailure] = useState<LoadFailure | undefined>();
  /**
   * 房间（R1 · F1）：左栏最上方的独立入口 + 第 2 列的房间列表。
   *
   * **懒加载**：列表的取数、三态与行内容全在 `views/rooms-panel.tsx`（独立 chunk，
   * 只有点「房间」才下载）。主 chunk 只留两个数字（入口绿点 / 列头计数，见 `roomsSummary`）
   * 与一个"重新取"的计数器 —— 首屏 ≤230000 B 的任务书约束。
   */
  const [roomsMode, setRoomsMode] = useState(false);
  const [roomsSummary, setRoomsSummary] = useState<RoomsSummary | undefined>();
  /** 每次 +1 = 让房间列表重取一次（进入模式 / 列头刷新）。 */
  const [roomsReloadToken, setRoomsReloadToken] = useState(0);
  const [selectedRoomId, setSelectedRoomId] = useState<string | undefined>();
  /**
   * 会话树异常的**去重登记**（Task 0006 · reviewer P1）：孤儿是常态，每次列表重建都会重新算出同一批，
   * 不设闸就是刷屏。只放 sessionId，不做业务判断；`anomalyLogEntriesOf` 是纯函数，这里只持有 Set。
   */
  const seenTreeOrphansRef = useRef<Set<string>>(new Set());
  /*
   * 把 `treeOf()` 的 anomalies 送进日志通道（否则那三条记录是死数据）。
   *
   * 为什么放在 effect 里而不是渲染过程中：渲染会因任何状态变化重跑（输入框每按一键都算），
   * 在渲染里写日志等于把日志变成"按键次数"的函数。这里只在 `groups` 变化时算一次。
   * 分级：orphan → info（常态，首次即止）；cycle / unreachable → warn（数据异常，必可见）。
   */
  useEffect(() => {
    for (const group of groups) {
      const { anomalies } = treeOf(group.sessions);
      if (anomalies.length === 0) continue;
      for (const entry of anomalyLogEntriesOf(anomalies, seenTreeOrphansRef.current)) {
        if (entry.level === "warn") logger.warn("ui", entry.msg, entry.details);
        else logger.info("ui", entry.msg, entry.details);
      }
    }
  }, [groups]);
  const [turnStep, setTurnStep] = useState<TurnStep>(1);

  const turnStartedAtRef = useRef(0);


  const [meta, setMeta] = useState<SessionMeta | undefined>();
  // 没有会话时，头部也要显示「这个 Agent 的默认模型」；配置保存后由 agents_changed 刷新。
  const [agentDefaultModel, setAgentDefaultModel] = useState<{ provider: string; id: string }>();
  /** 无会话时头部 thinking 段用：新会话将拿到的档位（Agent 配置 → settings → Pi 默认） */
  const [agentDefaultThinking, setAgentDefaultThinking] = useState<string>();
  // 头部状态条 task 段：
  // - **有会话**：直接取行对象的 `task`（`SessionRow.task` 带标题与 feature，Task 0011）——不查清单；
  // - **无会话**（草稿）：显示项目默认 Task，需要查一次 `/tasks`（见下方 effect）。
  /** 项目默认 Task 缓存（key = taskTitleKey(agent, project, "default")）：无会话时头部显示它 */
  const [projectDefaultTasks, setProjectDefaultTasks] = useState<Record<string, { id: string; title: string; featureId?: string }>>({});
  /**
   * 已经**请求过**默认 Task 清单的 key（Task 0008 修复）。
   *
   * 守卫不能用"缓存里有值"：项目连默认 Task 都没有时，缓存永远补不上 → effect 每次渲染都重发一次。
   * 实测：`{"items":[]}` 的应答让页面 **3 秒发了 2664 次** /tasks。
   * 规则与单测见 `frontend/src/task-title-cache.ts` / `test/task-title-cache.test.mjs`。
   */
  const requestedDefaultTasks = useRef<Set<string>>(new Set());
  const [activeTool, setActiveTool] = useState<string>();
  const toast = useToast();
  toastRef.current = toast;
  /* loaded 已搬进 useWorkspace（Task 0017 · P5）。 */
  const [showNav, setShowNav] = useFold("agents");
  /*
   * 面板合并（Task 0015 · T15）：项目列 + 会话列 → 一列「项目分组 → 会话」。
   * 折叠键合并为一个 `groups`（P-02 D12）。旧的两个键（projects / sessions）
   * 在启动时迁移一次：任一曾展开过 → groups 展开（宁可多开，不让用户点到死点击）。
   */
  const [showGroups, setShowGroups] = useFold("groups", legacyGroupsOpen());
  const restoreFolds = useRef<{ nav: boolean; groups: boolean } | undefined>(undefined);
  /** 检视面板打开时临时收起的左列（关闭时恢复，与 openHistory 的 restoreFolds 同构） */
  const restoreReviewFolds = useRef<{ nav: boolean; groups: boolean } | undefined>(undefined);
  /** 检视"放不下"只提示一次，避免 resize 时反复弹 toast */
  const reviewWarned = useRef(false);
  /**
   * peer 面板（「查看对话过程」）打开时临时收起的左列。
   *
   * **必须独立**（Task 0034 · P1b.1 缺陷 A）：它与 `restoreFolds` / `restoreReviewFolds` 的写入时机
   * 会重叠（历史 + 检视 + peer 可以先后打开），共用一份 ref 时后打开的那个会盖掉前一个，
   * 关闭时恢复的是**别人的**折叠状态。
   */
  const peerRestoreFolds = useRef<{ nav: boolean; groups: boolean } | undefined>(undefined);
  /** peer 面板"放不下"只提示一次，避免 resize 时反复弹 toast（与 `reviewWarned` 同款） */
  const peerWarned = useRef(false);
  const [showTree, setShowTree] = useFold("tree");
  /**
   * 分组折叠（Task 0015 · T15）：`{ [projectId]: true }` = 该组收起。
   * P-02 D12 说"折叠状态存单键数组"；这里用"只存收起的组"（默认全展开），
   * 因为项目通常 3–5 个，全展开是常态，只记住用户明确收起的那几个更省存储也更直观。
   */
  /**
   * 分组折叠状态，**按项目 id 持久化**（layout-model §1.2-3「切换 tab 不丢列表状态」；
   * novu `NavigationGroup` 同法：`navigation-group.tsx:5-21` 用 localStorage 存收起集）。
   *
   * 为什么不能只放 state：刷新/切 tab/切助手后折叠全被重置，用户每次都要重新收一遍。
   * 只存**收起的**那几个（默认全展开）——项目通常 3–5 个，全展开是常态。
   */
  /* collapsedGroups 与其落盘 effect 已搬进 useWorkspace（Task 0017 · P5）。 */
  /*
   * 弹层与模态（Task 0017 · P5）：整块搬进 `hooks/useOverlays.ts`。
   * 搬走：confirm / overview(+anchor) / history / addingProject / configAgent /
   * mobileNav(+level) / peerTarget / renaming。它们都不属于会话数据，只"开合"。
   */
  const overlays = useOverlays();
  const {
    confirm, setConfirm, overview, setOverview, overviewAnchor,
    history, setHistory, addingProject, setAddingProject,
    configAgent, setConfigAgent, mobileNav, setMobileNav,
    mobileNavLevel, setMobileNavLevel, peerTarget, setPeerTarget, renaming, setRenaming,
    workbenchOpen, setWorkbenchOpen, composeOpen, setComposeOpen,
  } = overlays;
  const isMobile = useIsMobile();
  /**
   * 手机头部"更多"动作层的开合（Task 0016 · P7-S5）。
   *
   * 为什么需要：手机头部平铺 6 个图标把标题挤到 **8px**（360px 宽）/ **0px**（≤336px）。
   * 形态与理由见 `mobile-header-actions.tsx` 头注。
   * （`mobileNav` / `mobileNavLevel` 已由 `useOverlays` 提供，见上方解构——Task 0017 · P5。）
   */
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  /**
   * 通知中心（E2）：铃铛 + 抽屉。
   *
   * 为什么要有它：toast 是纯瞬时的（2.6s / 8s 后从数组里删掉），用户没盯着屏幕的那一刻
   * 发生了什么，之后就再也查不回来（用户 2026-11-30：「现在是通知了一会儿就消失了，没法查看历史的」）。
   * 这里是**可查的历史**，toast 保留为"此刻的反馈"，两者并存。
   */
  const [notices, setNotices] = useState<NoticeState>(emptyNoticeState);
  const [noticesOpen, setNoticesOpen] = useState(false);
  /** 队列动作在途（按钮统一置灰）与就地编辑的那一条（E 阶段）。 */
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueEditing, setQueueEditing] = useState<{ id: string; text: string } | undefined>(undefined);
  /** 队列动作在途的**即时值**：`pendingActions` 是稳定引用（useMemo），读 state 会读到旧值。 */
  const queueBusyRef = useRef(false);
  /** 切会话/换 Agent 时收起：动作层里全是"当前上下文"的动作，留着会指向旧会话。 */
  useEffect(() => { setMobileActionsOpen(false); }, [sessionId, agent?.id]);
  const mobileHistoryPushed = useRef(false);
  const ignoreMobilePop = useRef(false);
  /**
   * 当前会话是不是「从手机导航里选进来的」（Task 0002 · feature f-ak1atrehekpe）。
   *
   * 只回答一件事：聊天页的「返回」有没有站内历史可退。
   * 不从路由读（没有 router），也不读 `history.length`（含进入应用之前的页面，分不清内外）——
   * 在导航的叶子动作里置位，判定在 `api/mobile-back.ts` 的纯函数里。
   * 深链 / 通知 / 冷启动恢复都不经过这里，所以保持 false = 回根。
   */
  const mobileChatFromNav = useRef(false);
  useAppHeight();
  const { panelOpen, setPanelOpen, fileTabs, activeFileTabId, setActiveFileTabId, openFile, closeFileTab, updateTabPrefs } = useFilePanel();
  /*
   * 检视面板（Task 0017 · P5）：整块搬进 `hooks/useReviewSurface.ts`。
   * 搬走：reviewOpen / reviewRatio / reviewTask（唯一状态源）/ reviewData /
   * reviewLoading / reviewFailed / reviewTaskPaths / reviewCandidates(+Loading)。
   * 纪律原样保留（比例存 localStorage、候选懒加载、taskDir 单一状态源）。
   */
  const review = useReviewSurface();
  const {
    reviewOpen, setReviewOpen, reviewRatio, setReviewRatio,
    reviewTask, setReviewTask, reviewData, setReviewData,
    reviewLoading, setReviewLoading, reviewFailed, setReviewFailed,
    reviewTaskPaths, setReviewTaskPaths,
    reviewCandidates, setReviewCandidates,
    reviewCandidatesLoading, setReviewCandidatesLoading,
  } = review;
  const { box, beginDrag, viewport, widths } = useColumnWidth({
    /*
     * 工作台（Task 0023 · S1）：打开时左两列不参与预算（NO_LEFT），右栏才参与；
     * 关闭时逐位回到旧公式（S1-R1 的零回归闸锁住这个等价性）。
     * 面板/历史/检视是**对话工作台**的右侧物件，工作台页面没有它们 —— 同步置 false，
     * 否则右栏会跟它们抢预算，把中栏压到 MIN_CHAT 以下。
     */
    folded: workbenchOpen ? { nav: true, groups: true } : { nav: !showNav, groups: !showGroups },
    panelOpen: !workbenchOpen && panelOpen,
    historyOpen: !workbenchOpen && history !== undefined,
    reviewOpen: !workbenchOpen && reviewOpen,
    reviewRatio,
    rightOpen: workbenchOpen,
  });

  const current = useRef<string | undefined>(undefined);
  /**
   * **当前打开的会话属于哪个 Agent**（Task 0006 · reviewer P0）。
   * 跨 Agent 子行打开后，“重试 / 重新加载当前会话”这类动作必须回到它的所有者，
   * 而 `agent`（当前侧栏选中的 Agent）可能不是它。
   */
  const sessionOwnerIdRef = useRef<string | undefined>(undefined);
  /** 当前 agent id 的即时值（P8 的思考按需取用；`loadThinkingOf` 是稳定回调，不能闭包旧 agent）。 */
  const agentIdRef = useRef<string | undefined>(undefined);
  const ctx = useRef<{ agentId?: string }>({});
  const selectedProjectRef = useRef<string | undefined>(undefined);
  useEffect(() => { selectedProjectRef.current = selectedProjectId; }, [selectedProjectId]);

  // 批注高亮样式表：标记表驱动，运行时生成（加标记不改代码）。
  // 只建一次；标记表变动时重跑即可。
  useEffect(() => { rebuildHighlightStyles(); }, []);


  // 右侧"与其他 Agent 对话"抽屉：点开工具详情时打开（Task 0013 · M1）
  /*
   * `peerTarget` = 用户的**意图**（点了「查看对话过程」）；`activePeer` = **事实**（那一栏真的画出来了）。
   *
   * 为什么必须有这一层（Task 0034 · P1b.1 缺陷 B）：`setPanelOpen(false)` 共有 7 条路径，
   * 只有 `closePeerPanel` 一条顺手清了 `peerTarget`。于是其余 6 条之后，**看不见的面板仍在
   * `focus.watching` 里订阅对端会话的所有细节事件** —— 与 `MAX_WATCHING` 注释「细节只给在看的人」正相反。
   *
   * 修法**不是**在 7 处各补一行 `setPeerTarget(undefined)`（下一条新增的关闭路径必然再漏；
   * 这一族在 Task 0017 吃过一次，见 `specs/code/frontend/code.md` 2.16「按归属清理必须一处」）。
   * 而是把"到底在不在看"派生到这一处：**渲染条件与 `sendFocus` 的 `watching` 都只认它**，
   * 于是 7 条关闭路径自动正确。
   *
   * 判据 = **承载 + 意图**，不是宽度（reviewer 0005 · P1b.1 r1 的 P0-1）：
   * - 桌面：`panelOpen && box.panel > 0` —— 右栏**开着**且真有宽度；
   * - 手机：`panelOpen` —— 全屏浮层，与列宽无关。
   *
   * 为什么不能只用 `box.panel > 0`（上一版就是这么写的，实测漏了第五种成因）：
   * `box.panel` 的语义是"**右侧这一栏有多宽**"，不是"这一栏里画的是谁"。
   * 实测路径（1400 视口）：开 peer → 点「收起文件面板」→ 对端面板消失（这帧对）→
   * 再点「展开文件面板」→ `box.panel > 0` 又成立 → **对端面板复活**且 watching 也回来
   * （`toggleFilePanelAction` 关面板时不清 `peerTarget`）。
   * 也就是说：**栏还在，里面换人了** —— 而用户此刻看的是文件树。
   *
   * 反过来，`panelOpen` 单独也不够：窗口变窄到放不下时 `box.panel` 会变 0（面板被布局收掉），
   * 那时 `panelOpen` 仍是 true，只看它就会给一个看不见的面板继续订阅（旧缺陷 B 的病）。
   * 所以两者**都要**。
   */
  const activePeer = peerTarget !== undefined && panelOpen && (isMobile || box.panel > 0) ? peerTarget : undefined;
  /*
   * `activePeer` 的即时值，供事件回调（快照/焦点上报）读取。
   *
   * 为什么在渲染期赋值而不是 `useEffect`（与 `streamHandlers.current` 同一理由）：`sendFocus` 会被
   * 事件通道回调触发，那里的闭包是建立连接那一次渲染的；只有渲染期写入的 ref 才是"此刻"。
   */
  const activePeerRef = useRef<PeerTarget | undefined>(undefined);
  activePeerRef.current = activePeer;
  /** 打开对话抽屉之前右侧面板是否已经开着：关闭抽屉时还原，避免留下空面板。 */
  const panelWasOpenBeforePeer = useRef(false);

  /** 关闭对话抽屉：还原"打开前"的右侧面板状态（用户本来没开面板就一并关掉），并恢复临时收起的左列。 */
  function closePeerPanel(): void {
    setPeerTarget(undefined);
    if (!panelWasOpenBeforePeer.current) setPanelOpen(false);
    /*
     * 把打开时为腾位置临时收起的左列还回去（与 `closeHistory` / `closeReview` 同构）。
     *
     * 为什么只在这里（和窗口变窄的兜底 effect）恢复，而不是按 `activePeer` 派生到一处：
     * 恢复是**改折叠状态**，而折叠状态也是用户亲手在管的东西。其余 6 条关闭路径都是
     * "用户开/关了别的东西把面板顶掉"（点左列开关、开历史、开文件面板…），在那里恢复会跟用户
     * 刚做的动作相反 —— 用户点「助手」想展开那列，恢复又把它收回去，就是一次**死点击**
     * （2026-11-25 实跑 T-A22 抓到的就是这个：`nav:false`）。
     * `openPeerPanel` 每次打开都会重置这个 ref，所以其余路径留下的"没还"的记录不会泄到下一次。
     */
    const previous = peerRestoreFolds.current;
    if (previous !== undefined) {
      peerRestoreFolds.current = undefined;
      setShowNav(previous.nav); setShowGroups(previous.groups);
    }
  }

  /** 全局事件流的基线序号（快照时取得）：不超过它的事件是快照之前的重放，丢弃。 */
  const baselineRef = useRef(0);
  /** 本连接的 id（PUT /api/events/focus 要带）；断线重连后由新快照更新。 */
  const connectionRef = useRef<string | undefined>(undefined);

  /** 当前活动回合的 turnId（C119）：终态必须匹配它，旧回合的 done 不得关闭新回合。 */
  const activeTurnIdRef = useRef<string | null>(null);
  const streaming = useRef(false);
  /**
   * 发送方标记：乐观插入过的 user 消息属于哪个会话（Task 0030，`api/user-message.ts`）。
   *
   * 后端现在把 user 消息落盘映射成 `user_message` 事件；发送方自己已经乐观插入过同一条，
   * 事件到达时必须跳过（否则重复）。一轮恰好一条 user 消息 → "本会话第一条事件"就是自己那条，
   * 消费即清。排队消息不置它（sendText 的队列分支在乐观插入之前 return），
   * 它下发时的事件正常插入。
   */
  const selfSentRef = useRef<SelfSent | undefined>(undefined);
  /**
   * 从服务端载入的"这一轮还在跑"的尾部块（打开/切回/重连时服务端已经生成的那部分）。
   *
   * **为什么必须有它**（用户 2026-11-19："先回复了一些内容，突然一下没了"）：
   * 跑到一半才打开会话时，`loadMessages` 会拿到该轮**已生成的部分**，
   * 而 `streamRef`（客户端的流式状态机）是空的 —— 它只知道"我到了之后收到的事件"。
   * 下一个 delta 到达时若直接 `[…list.slice(0,-1), {…last, blocks}]` 替换，
   * **打开之前生成的正文会被整体覆盖掉**，屏幕上只剩新来的那几句。
   *
   * 做法（对齐 pi-web 的"服务端事实与流式增量分开管"）：
   * 把服务端那份块当作**种子**灌进流式状态机的第一个 segment，
   * 之后同一个 contentIndex 的增量就自然**接在**原有文本后面，而不是替换。
   */
  const streamSeed = useRef<Block[] | undefined>(undefined);
  const scrollRef = useRef<HTMLElement>(null);
  /** 检视面板的容器（可复制区域之一；与 `<main>` 是兄弟节点，必须单独列）。 */
  const reviewRef = useRef<HTMLElement>(null);
  /* 选中行为（selectionPrefs）已搬进 useAppearance（Task 0017 · P5）。 */
  /**
   * 选中行为（Task 0013 复制 + 0018 功能条）：
   * 对话区域（`<main>`，允许功能条）与检视面板（只复制，不弹条——D11）里拖选/双击/三击：
   *  - 「选中后自动复制」开（默认）：松手即写剪贴板 + 「已复制 · N 字」胶囊 1000ms + 功能条（无复制按钮）；
   *  - 关：松手只弹功能条（复制/批注/引用），点复制才复制（同一个胶囊反馈）。
   * 判据与动作组合都在纯函数层（copy-on-select.ts 的 shouldCopy/selectionAction），这里只挂事件与渲染。
   */
  const { feedback: copyFeedback, toolbar, closeToolbar, submitCopy } = useCopyOnSelect(
    useMemo(() => [
      // getter 对象：事件时现取 ref（main 允许功能条；检视面板不弹）
      { get current() { return scrollRef.current; }, toolbar: true },
      { get current() { return reviewRef.current; } },
    ], []),
    selectionPrefs,
    (message) => toast(message, "error"),
  );

  /**
   * 批注的外部触发（Task 0018）：功能条点「批注」→ 按 messageId 路由到对应块。
   * 锚点计算留在块内（index/text 都在那）；块处理完调 onDraftHandled 清除。
   * `draftRequest` / `onDraftHandled` 与 nonce 逻辑已搬进 useComposer。
   */
  const onAnnotateFromToolbar = useCallback(() => {
    if (toolbar === null || toolbar.messageId === undefined) return;
    requestDraft(toolbar.messageId);
    closeToolbar();
  }, [toolbar, closeToolbar, requestDraft]);

  /** 引用（D15）：格式化后追加进输入框（不覆盖已有草稿），焦点交给用户接话。 */
  const onQuoteFromToolbar = useCallback(() => {
    if (toolbar === null) return;
    const { text, speaker } = toolbar;
    closeToolbar();
    /*
     * 格式化模块**按需加载**（首屏预算门禁）：点「引用」时才需要它，
     * 首屏不必为一次点击带一个格式化函数。失败只丢这一次引用，不打断会话。
     */
    void import("./api/selection-quote").then(({ quoteDraftOf }) => {
      const quote = quoteDraftOf(text, speaker);
      if (quote === "") return;
      // 判空与拼接在 Composer 内（它才持有文字）；这里只表达"追加"这个意图。
      composerRef.current?.appendText(quote);
      composerRef.current?.focus();
    }).catch(() => undefined);
  }, [toolbar, closeToolbar]);
  const followTail = useRef(true);
  /**
   * 消息渲染窗口（Task 0042 · P3-a）：**行级尾随窗口**。
   *
   * 为什么从「消息条数」换成「行」：旧版 `visibleStartOf` 拿到 naive 下标后会往前取整到
   * 「轮起点」，而实测 `01a21597`（312 条消息里只有 1 条 user）的 `turnStartOf` 塔缩成 `{0,1}`
   * → `startIndex` 恒 ≤ 1 → 窗口对它**整体失效**；同时 `visibleCount` 能涨到 1262
   * （用户机器上 6737，`messages` 只有 1237）→ 每次渲染跑全量 → 主线程冻结 3.5s。
   * 这不是参数没调好，是量纲错了：单轮 300+ 条回复时，「多少条消息」不能表达「多少屏内容」。
   *
   * 数值与阶梯全部照搬 pi-desktop `lib/transcript-window.ts:24-36`（15/60/40 + clamp），
   * 纯函数在 `api/render-window.ts`，20 条单测对应它的同名用例。
   */
  const [windowState, setWindowState] = useState<WindowState>(resetWindow);
  /**
   * 服务端还有没有更早的消息（B3）。`undefined` = 还没问过/不知道，按"有"处理不影响渲染。
   *
   * 为什么需要：`visibleCount` 只放大**客户端**渲染窗口，而首屏只下载了最后 200 条 ——
   * 用户滚到第 200 条时窗口还能再涨，但**数据到头了**，界面就卡在那个哨兵上。
   */
  /**
   * 会话的刻度列表（Task 0020）：`/rail` 端点返回的投影，**整会话**一份（不随渲染窗口变）。
   *
   * 为什么按会话存一份而不是随消息派生：前端只有窗口内的消息（首屏 200 条），
   * 长会话的早期轮次根本不在内存里（实测最长会话 2290 条 entry / 548 条刻度）。
   * 切会话时清掉（作用域归属，`frontend/code.md` 2.12）。
   */
  const [railTicks, setRailTicks] = useState<RailTickView[]>([]);
  /** `railTicks` 的最新值转发（`openSession` 里要读，不能进依赖表）。 */
  const railTicksRef = useRef<RailTickView[]>([]);
  railTicksRef.current = railTicks;
  /** 刻度请求的在飞标记（同一会话同一时刻只发一次，见 `loadRailTicks`）。 */
  const railInFlight = useRef<string | undefined>(undefined);
  /** 内容列（`max-w-reading` 那一层）：竖条要量它的左缘才知道"能用多宽"。 */
  const contentRef = useRef<HTMLDivElement | null>(null);
  /*
   * 最新值转发（Task 0020）：`jumpToTick` 是一个跨 `await` 的循环，每轮都要读到**最新的**
   * 消息列表 / 渲染窗口起点 / 是否还有更早。把它们塞进 useCallback 依赖会让每次渲染都换一个
   * 新函数（竖条的 onJump 跟着变，memo 失效）；所以用 ref 转发最新值，依赖表保持稳定。
   */
  const messagesRef = useRef<Message[]>([]);
  messagesRef.current = messages;
  /** 渲染窗口的最新值（冻结快照/到顶阶梯要读它；放 ref 是为了不进 effect 依赖）。 */
  const windowStateRef = useRef<WindowState>(resetWindow());
  windowStateRef.current = windowState;
  /** 已加载的**行数**（= 轮数，渲染期算出来），到顶阶梯要它判"还有没挂载的"。 */
  const loadedRowsRef = useRef(0);
  /*
   * 冻结观测（Task 0033 · P0）：装一次，之后主线程只负责报活与记动作。
   * 为什么在 App 里而不是 main.tsx：快照要读 App 的内部状态（会话/消息数/界面开关）。
   * 装配幂等（StrictMode 双跑 effect 由 installFreezeWatch 内部挡住）。
   */
  useEffect(() => {
    if (isOwner) installFreezeWatch();   // 冻结监视的 worker 会 POST /api/logs（owner-only）
  }, [isOwner]);

  /* 快照登记：状态一变就把"能解释卡顿的因子"写进寄存器（一次属性赋值，不触发渲染）。 */
  useEffect(() => {
    updateSnapshot({
      ...(agent?.id !== undefined ? { agentId: agent?.id } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      messages: messages.length,
      windowSize: windowState.windowSize,
      loadedRows: loadedRowsRef.current,
      busy,
      phase,
      ...(activeTool !== undefined ? { activeTool } : {}),
      panelOpen,
      historyOpen: history !== undefined,
      reviewOpen,
    });
  }, [agent?.id, sessionId, messages.length, windowState.windowSize, busy, phase, activeTool, panelOpen, history, reviewOpen]);

  /** 等锚点出现的上限（ms）。放大渲染窗口要提交一帧，长会话展开十几轮需要几步；400ms 是安全余量。 */
  const RAIL_ANCHOR_WAIT_MS = 400;
  /**
   * 用刻度预览文字定位块时，取前多少个字符做匹配。
   *
   * 为什么不取全量、也不取 1–2 个字符：太短会撞（"好的"、"是的"这类开头一个会话里几十处），
   * 太长会被服务端的截断长度卡住（preview 本身已截断）。24 字符在实测会话里唯一命中率 100%
   * （260 条刻度里 `locateReplyBlock` 全部找到；命中不到时退回容器，不会静默不动）。
   */
  const RAIL_PREVIEW_MATCH_CHARS = 24;

  /** 已下载消息的 id 顺序（竖条用来判"已下载到哪一条"，见 `MessageRail` 的 `loadedIds`）。 */
  const messageIds = useMemo(() => messages.map((message) => message.id), [messages]);

  /**
   * 等一次 React 提交（状态更新 + 布局效果跑完）。
   *
   * 为什么需要：`loadOlder` 是"发请求 → `setMessages(prev => ...)`"，而跳转循环紧接着要读
   * `messagesRef.current`（下一次渲染才更新）。不等就判"没长"，第一次点击会误报"到头了"（实测）。
   */
  const nextCommit = (): Promise<void> => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => { setTimeout(resolve, 0); }));
  });
  const windowStartRowRef = useRef(0);
  const hasOlderRef = useRef(false);

  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  hasOlderRef.current = hasOlderMessages;
  const olderCursorRef = useRef<string | undefined>(undefined);
  const loadingOlderRef = useRef(false);
  /**
   * 导航条正在拖动（Task 0020 · P7）。
   *
   * 拖动中**暂停"滚到顶自动加载更早一页"**：否则拖到顶 → 前置一页 → "距底距离"锚点把
   * `scrollTop` 弹回新的最大值 → 滑块跳回中间。用户看到的是"我拖到最顶，它自己弹回来"。
   * 松手后再允许加载（那时用户已经看到"到顶了"，弹跳可接受）。
   */
  const railScrubbingRef = useRef(false);

  /** 顶部哨兵：滚到这里就再加载一页（IntersectionObserver，root = 消息区）。 */
  const loadEarlierRef = useRef<HTMLDivElement>(null);
  /*
   * **阅读锚点方案已退役**（Task 0046 改实现，Task 0048 清死代码）。
   *
   * 原实现（Task 0042 · P3-b）记「视口顶部那一行 + 相对 top」，恢复时按它算补偿量。
   * 但锚点记于**用户刚开始上滚**那一刻，恢复发生在**分页请求回来之后** ——
   * 实测中间用户又滚了 28000px，用旧 top 算出的补偿量差一屏（800–1280px），
   * 表现就是"滚动一段后往回跳"。
   *
   * 现在用下面 `lastScrollHeight` 的**增量**（内容涨多少、scrollTop 加多少，与用户滚哪无关）。
   * `api/reading-anchor.ts` 的纯函数保留（有单测、是"锚点该怎么算"的知识），但**无生产调用点**。
   */
  /**
   * 上一次渲染时的 `scrollHeight`（Task 0046 修「滚动一段后往回弹」）。
   *
   * 为什么用它而不是锚点：锚点在"用户持续滚动"时必然过期 ——
   * 实测 `pendingAnchor` 记于 `scrollTop = 28414`，恢复时已是 `56482`（中间滚了 2.8 万 px），
   * 用旧锚点算出的补偿量差一屏（800–1280px），表现就是"往回跳"。
   *
   * `scrollHeight` 的增量是**客观事实**：内容在上面插入了多少，`scrollTop` 就该加多少，
   * 与用户滚到哪里无关，所以不会过期。
   */
  const lastScrollHeight = useRef<number | undefined>(undefined);
  /**
   * 我为了"保持视觉位置"而累计加出去的 `scrollTop`（Task 0046）。
   *
   * 为什么要单独记：`scrollTop` 是绝对坐标，内容在顶部插入后我会给它加 `grew`
   *（视觉位置不动）。但"用户是不是还在已加载内容的顶部"这个判断**不能**用绝对 `scrollTop` ——
   * 补偿之后它已经变成 28000+，于是"贴顶"永远判不成，分页卡死（实测）。
   *
   * `scrollTop - compensated` = 用户相对于已加载内容顶部的真实位置。
   */
  const compensated = useRef(0);
  /** 分页状态机（Task 0042 · P3-c）：意图触发 + exhausted.stalled + 失败冷却。 */
  const [pager, setPager] = useState<PagerPhase>(PAGER_IDLE);
  const pagerRef = useRef<PagerPhase>(PAGER_IDLE);
  pagerRef.current = pager;
  /** 焦点交给 Composer（它持有 textarea）；App 只表达"该聚焦了"这个意图。 */

  /**
   * 程序化聚焦 composer（2026-11-14 用户报"重新进入输入时光标跑到最前"）。
   *
   * 光标纠正的规则随组件搬进了 `views/Composer.tsx`（它才拿得到 textarea）；
   * App 侧只表达"该聚焦了"，不再持有 DOM ref。
   */
  function focusComposer(): void {
    composerRef.current?.focus();
  }

  useEffect(() => {
    current.current = sessionId;
    agentIdRef.current = agent?.id;
    /*
     * remembered 的键必须是**会话的属主**（Task 0006 · reviewer P1）：
     * 开了跨 Agent 子行却按当前 Agent 写，下次进那个 Agent 会去开一条不属于它的会话（必然 404）。
     * `sessionOwnerIdRef` 在 `openSession` 里写入，服务端刚返回的那一轮已经能读到。
     *
     * 0080：访客分支——键带身份维度（`guestLastSessionKeyOf(userId)`），且**不写 owner 键**。
     * 改前访客的 sessionId 变化也在写 `lifeos.lastSession.<agentId>`，同浏览器与主人
     * 互相覆盖（混用污染）；owner 读点语义不变（访客不再出现在那个键空间里）。
     */
    if (principal.kind === "guest") {
      if (sessionId !== undefined) writeLast(guestLastSessionKeyOf(principal.user.id), sessionId);
      return;
    }
    const ownerId = sessionOwnerIdRef.current ?? agent?.id;
    if (sessionId !== undefined && ownerId !== undefined) writeLast(lastSessionKey(ownerId), sessionId);
  }, [sessionId, agent?.id, principal]);
  // —— 用户档案（你本人）：取一次；失败不阻断界面（只是没头像/用默认名） ——
  useEffect(() => {
    // B1：访客不取主人的档案（那是主人端点）；访客名字来自 principal.user。
    if (!isOwner) return;
    let alive = true;
    void fetch("/api/profile").then((r) => r.ok ? r.json() : undefined)
      .then((data: { id?: unknown; name?: unknown; avatar?: unknown } | undefined) => {
        if (!alive || data === undefined || typeof data.name !== "string") return;
        const avatar = data.avatar as { revision?: unknown } | null | undefined;
        setProfile({
          // 用户是实体（T9）：id 缺失时用名字兜底（老后端），不影响渲染
          id: typeof data.id === "string" ? data.id : data.name,
          name: data.name,
          avatar: avatar === null || avatar === undefined ? null : { file: "", revision: typeof avatar.revision === "number" ? avatar.revision : 0 },
        });
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);
  /* 显示偏好 / 徽标 / 视口跟踪的 effect 已搬进 useAppearance（Task 0017 · P5）。 */
  useEffect(() => { if (sessionId !== undefined) setRunFacts((f) => markViewed(f, sessionId)); }, [sessionId]);   // 成为焦点即清未读（协议 P1·1.4）
  // 焦点上报（任务 0007）：切会话/切 Agent/页面可见性变化 → 服务端据此路由细节流，并在可见时记已读
  useEffect(() => { sendFocus(); }, [agent?.id, sessionId]);
  // 打开/关闭"与其他 Agent 对话"抽屉时也要重报：对端会话要加进/移出 watching。
  //
  // 依赖是 `activePeer` 而**不是** `peerTarget`（Task 0034 · P1b.1 缺陷 B）：面板被别的路径关掉时
  // `peerTarget` 不变，只有 `activePeer` 变 undefined —— 靠 peerTarget 当依赖，关闭那一刻不会重报，
  // 服务端就一直留着那条 watching（T-A22 守的就是这条）。
  // `activePeer` 要么是同一个对象引用、要么是 undefined，所以这里不会每渲染重报。
  useEffect(() => { sendFocus(); }, [activePeer]);
  useEffect(() => {
    const onVisibility = () => sendFocus();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  useEffect(() => { if (agent !== undefined) writeLast(LAST_AGENT, agent.id); }, [agent?.id]);

  /*
   * 草稿的读与写都在 `views/Composer.tsx`（Task 0043）：state 与 localStorage 必须同处，
   * 分家就会出现"搬了 state 忘了落盘 → 草稿静默丢失"。
   * App 侧只通过 `composerRef` 的命令式方法改文字（`setText` / `clear` / `appendText`）。
   */
  /*
   * 改输入的**两个语义**（Task 0043）：不保留 `setInput(str)` 这种"看参数猜意图"的写法，
   * 调用点一眼就能看出是"清空"还是"回填"（`frontend/code.md` 2.1：不用值比较猜语义）。
   */
  const clearInput = useCallback(() => { composerRef.current?.clear(); }, []);
  const fillInput = useCallback((text: string) => { composerRef.current?.setText(text); }, []);
  /**
   * 判空回填（0016）：失败回填前先看输入框——用户在等落定期间可能又打了字，
   * 直接 setText 会冲掉刚写的。非空 → 不动输入框，只保留调用方的 toast。
   */
  const fillInputGuarded = useCallback((text: string) => {
    if ((composerRef.current?.getText() ?? "").trim() !== "") return;
    composerRef.current?.setText(text);
  }, []);

  /**
   * 本会话的输入历史（最近一条在前）—— Task 0012。
   *
   * **派生，不自记**：事实源是服务端会话消息（`messages` 由 `GET …/sessions/:id` 或流事件重建），
   * 所以切会话天然隔离、刷新也不丢，不需要"发送时往一个数组里塞"这条第二事实源。
   * 为什么不用 localStorage：Pi TUI 是在打开会话时用该会话消息 `populateHistory` 重置，
   * pi-web 直接派生（`ChatWindow.tsx:822-833`）；三家都不额外持久化一份发送流水（见 01-background 行业参考）。
   */
  const inputHistory = useMemo(() => inputHistoryOf(messages), [messages]);
  /** 历史的作用域：有会话 = 会话 id；草稿 = agent/项目。切作用域即换历史（游标随 scope 作废）。 */
  const historyScope = draftKey ?? "";

  // 只在"贴底"时跟随；流式期间直接设 scrollTop（smooth 会追不上 delta，产生抖动）。
  // 依赖里带上窗口：首帧后的展开（下面那个 effect）会让已挂载行变多、`scrollHeight` 变大，
  // 贴底的人必须被重新钉到新底部，否则会"凭空往上飘一屏"。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || !followTail.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, windowState.windowSize, windowState.initialCommit]);

  /**
   * 首帧后的**展开**（Task 0042 · P3-a 自检修正）。
   *
   * pi-desktop `transcript-window.ts:16-22`：15 行只活**一帧**，"the expansion to the full window
   * lands in the next frame"。我们第一版抄了常量却没抄这一步，代价是：
   * 已加载行数 ≤ 60 的会话（打开后看得到的就是那几条）**永远只挂 15 行**，
   * 而且由于 `escalateAtTop` 传的 `initialCommit` 与渲染不一致，连"滚到顶"都无法自愈。
   *
   * 这段**必须**在 `useLayoutEffect` 里跑（与 pi-desktop `:679-687` 同一个阶段）：
   * 浏览器**尚未绘制**，所以"15 行 → 60 行"不会让用户看到一次跳版。
   * 贴底的人额外重新钉一次底部（行变多 → `scrollHeight` 变大）。
   */
  useLayoutEffect(() => {
    if (!windowState.initialCommit) return;
    if (messages.length === 0) return;      // 空会话不发：等真的有行再展
    const next = expandAfterFirstCommit(windowState);
    if (next === undefined) return;
    /*
     * **不要在这里加"只展一次"的 ref**（实测踩过，2026-12-01）。
     *
     * 加过的版本写成 `if (expandedOnceRef.current) return;`，而 `resetChatState()` 会把窗口
     * 重置回 `initialCommit: true`（切会话）——于是**第二个会话永远只挂 15 行**：
     * ref 仍是 true，展开那一步被跳过。
     * `expandAfterFirstCommit()` 本身就是幂等的（`initialCommit` 为假时返回 undefined），
     * 靠它就够了；加一层 ref 只会把"新会话"误当成"已展开过"。
     */
    setWindowState(next);
  }, [windowState, messages.length]);

  /** 回到最新：只在用户离开底部时出现；点击后恢复跟随。 */
  function jumpToLatest() {
    const el = scrollRef.current;
    followTail.current = true;
    setAtBottom(true);
    if (el === null) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) el.scrollTop = el.scrollHeight;
    else el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  useEffect(() => {
    // URL 三键反映当前状态：切到"没有会话的项目"也要更新（否则刷新会退回旧项目/旧会话）
    if (agent === undefined) return;
    const params = new URLSearchParams();
    params.set("agent", agent.id);
    if (selectedProjectId !== undefined) params.set("project", selectedProjectId);
    if (sessionId !== undefined) params.set("session", sessionId);
    window.history.replaceState(window.history.state, "", `?${params.toString()}`);
  }, [agent?.id, selectedProjectId, sessionId]);

  // 手机表面统一进浏览器 history：nav/workbench/history/file 至少各有一个可退的 sentinel。
  // 内部层级变化复用同一个 sentinel；系统返回时退一层，再补一个 sentinel，直到根级关闭。
  // 工作台（Task 0023）排在 nav 之后：它从抽屉里打开，打开时抽屉已关。
  const mobileSurface = mobileNav ? "nav" : workbenchOpen ? "workbench" : history !== undefined ? "history" : panelOpen ? "file" : undefined;
  useEffect(() => {
    if (!isMobile) return;
    if (mobileSurface === undefined) { mobileHistoryPushed.current = false; return; }
    const state = { ...(window.history.state ?? {}), lifeosMobile: mobileSurface };
    if (!mobileHistoryPushed.current) {
      window.history.pushState(state, "", window.location.href);
      mobileHistoryPushed.current = true;
    } else {
      window.history.replaceState(state, "", window.location.href);
    }
  }, [isMobile, mobileSurface]);

  useEffect(() => {
    if (!isMobile) return;
    const onPop = () => {
      if (ignoreMobilePop.current) { ignoreMobilePop.current = false; mobileHistoryPushed.current = false; return; }
      if (mobileNav) {
        if (mobileNavLevel !== "agents") {
          setMobileNavLevel(mobileNavLevel === "sessions" ? "projects" : "agents");
          window.history.pushState({ ...(window.history.state ?? {}), lifeosMobile: "nav" }, "", window.location.href);
          mobileHistoryPushed.current = true;
        } else {
          setMobileNav(false);
          mobileHistoryPushed.current = false;
        }
        return;
      }
      if (workbenchOpen) { setWorkbenchOpen(false); mobileHistoryPushed.current = false; return; }
      if (history !== undefined) { setHistory(undefined); mobileHistoryPushed.current = false; return; }
      if (panelOpen) { setPanelOpen(false); mobileHistoryPushed.current = false; }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [isMobile, mobileNav, mobileNavLevel, workbenchOpen, history, panelOpen, setPanelOpen]);

  /** 关闭手机表面：先把状态关掉，再消费 sentinel，避免把应用本身退出。 */
  function dismissMobile(close: () => void) {
    close();
    if (isMobile && mobileHistoryPushed.current) {
      ignoreMobilePop.current = true;
      mobileHistoryPushed.current = false;
      window.history.back();
    }
  }

  /** 手机导航返回：优先消费浏览器历史（系统返回/边缘滑动同一套）；根级关闭。 */
  function mobileNavBack() {
    if (mobileNavLevel === "agents") { dismissMobile(() => setMobileNav(false)); return; }
    if (mobileHistoryPushed.current) window.history.back();
    else setMobileNavLevel(mobileNavLevel === "sessions" ? "projects" : "agents");
  }

  // 右边缘向左滑：和系统返回共用 sentinel；只在已有手机表面时触发，不会退出应用。
  useEdgeBack(isMobile, () => {
    if (mobileHistoryPushed.current) window.history.back();
    else if (mobileNav) mobileNavBack();
    else if (history !== undefined) closeHistory();
    else if (panelOpen) closeFilePanel();
  });

  /**
   * 聊天页左上角的「返回」（Task 0002）：有站内来源就退一层，没有历史就回根。
   * 落点判定在 `mobileChatBackTargetOf`（纯函数，`test/mobile-back.test.mjs` 穷举）。
   */
  function mobileChatBack() {
    openMobileNav(mobileChatBackTargetOf({ fromNav: mobileChatFromNav.current, projectId: selectedProjectId }));
  }

  /** 手机导航入口：有会话时是“返回”，无会话时是“打开导航”；都从语义父级开始。 */
  function openMobileNav(level: Level = "agents") {
    if (!isMobile) return;
    setMobileNavLevel(level);
    setMobileNav(true);
  }

  // 工作台（Task 0023 · S1）：桌面 Esc 退出（compose 模态打开时让位——它的焦点陷阱会拦 Esc）。
  useEffect(() => {
    if (!workbenchOpen || isMobile) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !composeOpen) setWorkbenchOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [workbenchOpen, isMobile, composeOpen]);

  /** 文件面板关闭入口：手机需要消费 history sentinel。 */
  function closeFilePanel() {
    dismissMobile(() => setPanelOpen(false));
  }

  /** 打开完整历史：并排优先；若当前列宽下放不下（history=0），临时把左三列收进导航轨，关闭时恢复。 */
  function openHistory(sid: string, name: string, ownerAgentId?: string) {
    setPanelOpen(false);
    // Folded 语义：true = 收起。这里试算"三列全开"时的并排空间
    const trial = layout({ viewport, widths, requested: { nav: false, groups: false }, panelOpen: false, historyOpen: true });
    // 并排要"对话够宽"才有意义：对话挤到 560 以下就先把左三列收进导航轨（关闭时恢复）
    if (trial.history === 0 || trial.chat < 560) {
      restoreFolds.current = { nav: showNav, groups: showGroups };
      setShowNav(false); setShowGroups(false);
    }
    // 带上**所有者**（跨 Agent 子行的完整历史必须去它自己的 Agent 取，否则 404）
    setHistory({ sessionId: sid, title: name, ...(ownerAgentId !== undefined ? { agentId: ownerAgentId } : {}) });
  }
  /**
   * 检视面板的宽度拖拽：比例制（D12）——拖动改 `reviewRatio`（不存 px）。
   *
   * 关键（2026-11-05 修）：比例与像素用**同一对纯函数**换算（`reviewPxOfRatio` / `reviewRatioOfPx`），
   * 且上限取 `box.reviewBudget`（layout 算出的右侧预算）——拖动与布局共用一把尺子，
   * 不会出现"拖到头还在存更大的比例"（旧实现导致 163px 死区 + 换屏跳变）。
   */
  function beginReviewDrag(event: ReactMouseEvent) {
    event.preventDefault();
    // 锚点会随夹紧**重设**：拖过上下限后立刻重设，回拖 1px 面板就跟着动（无死区）。
    // 比例与像素共用 layout 的 `reviewRatioOfPx`（分母 = 视口，上限 = box.reviewBudget），
    // 与布局同源——旧实现分母是"视口 − 聊天保底"，拖起来只跟手一半（用户报的“拖动有问题”）。
    let anchorX = event.clientX;
    let anchorWidth = box.review;
    const budget = box.reviewBudget;
    const startViewport = viewport;
    const move = (moveEvent: MouseEvent) => {
      // 把手在检视面板左缘 → 右拉=面板变小（与 c4/c5 同号语义）
      const raw = anchorWidth - (moveEvent.clientX - anchorX);
      const clamped = Math.min(budget, Math.max(MIN_REVIEW, raw));
      if (clamped !== raw) { anchorX = moveEvent.clientX; anchorWidth = clamped; }
      const next = reviewRatioOfPx(startViewport, clamped, budget);
      setReviewRatio(next);
      localStorage.setItem("lifeos.reviewRatio", String(next));
    };
    const stop = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", stop);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }

  /** 检视 diff 请求序号：只有**最后一次发起**的请求有权写状态（Task 0018 竞态修复）。
   *  用户实测：连续切换 0015/0017/0018 时，先发出的慢响应晚到覆盖新选择 —— 标题显示 0018、
   *  内容却是 0015（前端规 2.12：切走后旧终态不得改新视图）。 */
  const reviewLoadSeq = useRef(0);
  async function loadReview(taskDir: string) {
    const seq = ++reviewLoadSeq.current;
    setReviewLoading(true);
    setReviewFailed(null);
    try {
      const response = await fetch("/api/review/diff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ taskDir }),
      });
      const body = await response.json().catch(() => undefined) as { items?: ReviewData["items"]; error?: { message?: string } } | undefined;
      if (seq !== reviewLoadSeq.current) return;   // 已被更新的请求取代：丢弃，不覆盖新选择
      if (!response.ok || body?.items === undefined) {
        setReviewFailed(body?.error?.message ?? `加载失败（HTTP ${response.status}）`);
        setReviewData(null);
        return;
      }
      setReviewData({ items: body.items });
    } catch (error) {
      if (seq !== reviewLoadSeq.current) return;   // 旧请求的错误同样不得覆盖
      setReviewFailed(error instanceof Error ? error.message : String(error));
      setReviewData(null);
    } finally {
      if (seq === reviewLoadSeq.current) setReviewLoading(false);   // loading 只由最新请求收口
    }
  }

  /** 进入检视：用户指名 Task 目录（D15c）。Agent 代开（D16a）走工具→同此函数的语义。 */
  /**
   * D31：拉检视候选。只在打开面板时调（懒加载），失败静默降级（选择器退化成"只有当前 Task"，
   * 检视本身仍然可用——候选列表是"方便"，不是"必需"）。
   */
  function loadReviewCandidates() {
    const aid = ctx.current.agentId;
    const pid = currentGroup?.project.id ?? selectedProjectId;
    if (aid === undefined || pid === undefined) return;
    setReviewCandidatesLoading(true);
    void fetch(`/api/agents/${aid}/projects/${pid}/review-candidates`)
      .then((response) => response.ok ? response.json() as Promise<{ items?: TaskCandidateView[] }> : undefined)
      .then((data) => { if (data?.items !== undefined) setReviewCandidates(data.items); })
      .catch(() => { /* 失败静默：选择器留空，检视功能不受影响 */ })
      .finally(() => setReviewCandidatesLoading(false));
  }

  function openReview(taskDir: string) {
    setReviewTask(taskDir);
    setReviewOpen(true);
    void loadReview(taskDir);
    loadReviewCandidates();
  }

  function closeReview() {
    setReviewOpen(false);
    setReviewTask(undefined);
    setReviewData(null);
    setReviewFailed(null);
    const previous = restoreReviewFolds.current;
    if (previous !== undefined) {
      restoreReviewFolds.current = undefined;
      setShowNav(previous.nav); setShowGroups(previous.groups);
    }
  }

  // 检视放不下时（窄屏 / 文件面板 + 历史同时开）：先收左列（同 openHistory 的降级），
  // 仍放不下就**明确提示**，不静默消失（2026-11-05 实测：1366 + 文件面板时点了没反应）。
  useEffect(() => {
    if (!reviewOpen || box.reviewFits) { reviewWarned.current = false; return; }
    if (showNav || showGroups) {
      restoreReviewFolds.current ??= { nav: showNav, groups: showGroups };
      setShowNav(false); setShowGroups(false);
      return;
    }
    /*
     * 只在**桌面**弹这条提示（P7-S6）：手机上检视走全屏表面，没有"右侧"这回事，
     * 那句"把窗口放宽"永远不成立 —— 弹出来只会让人以为功能坏了。
     */
    if (!isMobile && !reviewWarned.current) {
      reviewWarned.current = true;
      toast("右侧放不下检视面板：先关掉文件面板或完整历史，或把窗口放宽", "error");
    }
  }, [reviewOpen, box.reviewFits, showNav, showGroups, setShowNav, setShowGroups, toast, isMobile]);

  function closeHistory() {
    dismissMobile(() => {
      setHistory(undefined);
      const previous = restoreFolds.current;
      if (previous !== undefined) {
        restoreFolds.current = undefined;
        setShowNav(previous.nav); setShowGroups(previous.groups);
      }
    });
  }

  // 窗口变窄导致历史列放不下：自动收左三列（保持并排），收起面板
  useEffect(() => {
    if (history === undefined) return;
    if (box.history === 0 && (showNav || showGroups)) {
      restoreFolds.current ??= { nav: showNav, groups: showGroups };
      setShowNav(false); setShowGroups(false);
    }
  }, [history, box.history, showNav, showGroups, setShowNav, setShowGroups]);

  /*
   * 面板放不下就收起（视口挤压保护）。
   *
   * Task 0034 · P1b.1 缺陷 A 在这里只补两件事：**桌面才提示**、**提示一次**。
   * 宽度不够时的“先收左列”不在这里做，而在 `openPeerPanel` 的 trial 里（`:4296-4320`）——
   * 两个理由：
   *  ① 用户点左列的「助手」开关想展开它时，若这里又把列收回去，就是一次**死点击**
   *     （`layout.ts` 顶部注释里已经为这个坑写过一次："点图标展开变成死点击"）；
   *  ② T-A22 的关闭路径正是“点列车把面板挤掉”，这里收列会让那条路径永远不成立。
   * 所以：**点击时**尽力把面板开出来（收列）；**已经开着但窗口变窄**时，只关掉并告知原因。
   *
   * 改之前的写法是直接 `setPanelOpen(false)`：用户看到的是"点了没反应"（零解释，
   * 与 `reviewOpen` 那一族同一个病）。
   */
  useEffect(() => {
    // 复位“已提示”：与 `reviewWarned` 同款——提示只对**这一次**开不出来只发一次，
    // 不能是整个会话只一次（2.6s 后 toast 消失，用户再点一次就真的没反应了）。
    if (!panelOpen || box.panelFits) { peerWarned.current = false; return; }
    if (isMobile) return;
    const peer = peerTarget !== undefined;
    /*
     * 同时清 `peerTarget`（只当它在场时）：它是"用户意图"，没有面板承载时留着会变成一个阴的出口——
     * 下次用户用头部按钮打开**文件**面板时，那个宽席会被这个残留的意图抢走
     * （渲染条件先看 `activePeer`，而它的判据只是 `box.panel > 0`）。
     */
    if (peer) setPeerTarget(undefined);
    setPanelOpen(false);
    // 窗口变窄导致面板被强行关掉：临时收起的列也还回去（否则用户会发现列白收了一场）
    const previous = peerRestoreFolds.current;
    if (previous !== undefined) {
      peerRestoreFolds.current = undefined;
      setShowNav(previous.nav); setShowGroups(previous.groups);
    }
    /*
     * 只在**桌面**弹（上面 `isMobile` 那条已拦）：手机上 peer 面板走全屏表面，
     * 没有"右侧"这回事，"把窗口放宽"永远不成立——弹出来只会让人以为功能坏了
     * （与检视那条 `!isMobile` 同理，`mobile-contract.mjs` 已经为那个坑写过一条断言）。
     */
    if (peer && !peerWarned.current) {
      peerWarned.current = true;
      toast("右侧放不下对话过程：把这个窗口放宽一些，或先关掉文件面板", "error");
    }
  }, [isMobile, panelOpen, box.panelFits, peerTarget, setShowNav, setShowGroups, setPanelOpen, setPeerTarget, toast]);

  // 输入框自适应高度已搬进 `views/Composer.tsx`（Task 0043，deps 由它自己的文字驱动）。

  /**
   * 一次取回「项目 + 每项目的会话行」（Task 0016 · 剩余项 #6）。
   *
   * 改之前是 1 次 `/projects` + **每个项目 1 次** `/sessions`：本机 0.31 s，
   * 但走隧道时那是 3 次串行 RTT（≈0.9 s），而字节其实不多 —— 痛在往返次数。
   * 新端点 `/groups` 内部调的是同一对实现（`listAgentProjects` + `sessionRowsOf`），
   * 所以形状不会漂（api 规范 2.7）。
   *
   * 失败兜底不变：返回空数组，原因由调用方提示（S5 的既有语义）。
   */
  /**
   * 记一条加载失败（Task 0028 · P2）。
   *
   * 为什么单独一句：缺陷 D2 的一半是"失败完全不可见" —— 前端日志里连一条都没有
   * （`~/.lifeos/logs/frontend-*.jsonl` 全天只有 sse-open）。这里保证**每次失败都留痕**。
   * 不写正文与凭据（`specs/code/backend/code.md` 2.10）。
   */
  function logFailure(failure: LoadFailure): void {
    logger.error("load", `加载失败：${failure.label}`, failureLogOf(failure));
  }

  /**
   * 列表聚合（`/groups`）。**带闸 + 带失败原因**（Task 0028 · P2）。
   *
   * 以前它把一切失败都 `return []`：接口 500 与"确实没有项目"在界面上完全一样，
   * 而调用方还会因为"空结果"把缓存也丢掉（`specs/code/backend/code.md` 2.9 的反面）。
   * 现在返回 `{ groups, failure }`：`groups` 为空且 `failure` 存在时，调用方保留缓存并提示。
   */
  async function fetchGroups(id: string): Promise<{ groups: Group[]; failure?: LoadFailure }> {
    const result = await fetchJsonWithTimeout<{ items?: Group[] }>(
      `/api/agents/${id}/groups`,
      GROUPS_LOAD_TIMEOUT_MS,
      "groups",
    );
    if (!result.ok) {
      logFailure(result.failure);
      return { groups: [], failure: result.failure };
    }
    const items = result.value.items;
    return { groups: Array.isArray(items) ? items : [] };
  }

  /**
   * 首屏只拉最后 N 条（P3-S3；T2 把 200 降到 50）。
   *
   * **50 的依据**（不是拍脑袋）：
   * - 渲染窗口是**行**级的：WINDOW_INITIAL = 15、WINDOW_MIN = 60、WINDOW_STEP = 40
   *   （api/render-window.ts，数值照抄 pi-desktop transcript-window.ts:24-30）。
   *   50 条 ≥ WINDOW_STEP（一次到顶至少能让窗口有内容可挂），≈ WINDOW_MIN（再往上一屏就转
   *   ?before= 分页：先长窗口、再取页的两阶段阶梯）。
   * - 实测（evidence/t2/measure-payload.mjs，真实会话）：tail=50 为 32–49 KB raw / 6.2–11.7 KB
   *   gzip；tail=200 是 139–217 KB。服务端处理 113–359 ms 不是瓶颈（隧道单请求 0.73–0.88 s）。
   * - pi-web 的同名默认值是 50（app/api/sessions/[id]/route.ts:65-77：tail 默认 50、上限 1000、
   *   支持 before 回退）——与它对齐，也与我们自己的窗口单位对齐。
   *
   * 更早的历史走滚动哨兵 + ?before=<olderCursor>（每次 200 条，用户主动上滚才发生）。
   */
  const LOAD_TAIL_COUNT = 50;

/**
 * 加载超时（Task 0028 · P2）。
 *
 * 取值依据（实测 127 个真实会话，`?tail=200&deferThinking=1`）：
 * p50 = 11ms、p90 = 53ms、p99 = **206ms**、最大 256ms（最大响应 439KB）。
 * 15s 对 p99 有 ~70× 余量 —— 它拦的是"请求排不到队 / 后端假死"，不是正常慢。
 * 同值参考：pi-web `app/api/models-config/catalog/route.ts:13` `FETCH_TIMEOUT_MS = 15_000`。
 */
const SESSION_LOAD_TIMEOUT_MS = 15_000;
/** 列表聚合（`/groups`）：单个响应更大（全部项目的会话摘要），但仍远小于会话详情，取同一档。 */
const GROUPS_LOAD_TIMEOUT_MS = 15_000;
/** 排队区：与它同类（读路径 10s 档，frontend 2.33）。 */
const QUEUE_LOAD_TIMEOUT_MS = 10_000;
/** 对账端点与思考正文：小响应、非关键路径，10s 足够且更快给出出口。 */
const RECONCILE_TIMEOUT_MS = 10_000;
const THINKING_LOAD_TIMEOUT_MS = 10_000;

  type SessionPayload = {
    messages: Message[]; meta?: SessionMeta; integrity?: { orphanParents?: number };
    /** 全会话条数（分页元信息，P3-S3）：用于判断"上面还有更早的" */
    total?: number;
    /** 这次返回的第一条在全会话里的下标 */
    tailStart?: number;
    /** 还能不能再往前取（B3 游标分页） */
    hasOlder?: boolean;
    /** 再往前取时传给 `?before=` 的锚点（首条的 entry id） */
    olderCursor?: string;
  };

  /**
   * 只做网络取数（不碰任何 React 状态）—— 缓存命中时它变成后台刷新。
   *
   * **必须有闸**（Task 0028 · P2）：这个 `await` 是整个"永久骨架"的现场 ——
   * 请求排不到队时它永不返回，`messagesLoading` 永远为 true（Task 0027 · E6 / R3-2③）。
   * 现在四种结局都收敛成 `LoadResult`，调用方据此给出内容 / 骨架 / 错误出口。
   */
  async function fetchSessionPayload(id: string, sid: string): Promise<LoadResult<SessionPayload>> {
    /*
     * `deferThinking=1`（P8 / B2）：思考正文不随行下发，只留 `deferred: true`。
     * 实测 200 条窗口的响应 1475 KB → **493 KB**（思考占 999 KB / 68%），而首屏思考块默认折叠。
     * 展开时走 `loadThinking()`（见下方）取回那一段。
     */
    return await fetchJsonWithTimeout<SessionPayload>(
      `/api/agents/${id}/sessions/${sid}?tail=${LOAD_TAIL_COUNT}&deferThinking=1&deferToolPayload=1`,
      SESSION_LOAD_TIMEOUT_MS,
      "session",
    );
  }

  /**
   * 取一段思考正文（P8 / B2）：只有被 `deferThinking` 置空的块会调到这里。
   * 作用域显式绑定在**当前** agent/session 上（规范 2.12：跨作用域状态要带归属）——
   * 切走之后旧块的展开请求不该打到新会话上。
   */
  /**
   * 取回一个工具块的完整正文（Task 0044 · P1）。
   *
   * 与 `loadThinkingOf` 完全同构：作用域取**即时值**（`agentIdRef` + `current`），
   * 不闭包旧 agent；过 `toolPayloadQueue` 的闸（并发 3 + 同 key 去重）。
   *
   * 为什么额度与 thinking 分开：一屏里思考卡可能自动展开好几个，
   * 若共用额度，用户点开工具块时槽位已被思考占满 —— 那是两个互不相干的用户动作。
   */
  const loadToolPayloadOf = useCallback(async (input: { entryId: string; callId: string }): Promise<{ arguments: unknown; result?: string }> => {
    const id = agentIdRef.current;
    const sid = current.current;
    if (id === undefined || sid === undefined) throw new Error("no_session");
    return loadToolPayload(id, sid, input.entryId, input.callId);
  }, []);

  /**
   * 取数**绑定作用域**（Task 0028 · P8）。
   *
   * 为什么不能只有一个全局 `loadThinkingOf`：它按"当前主对话的 agent+session"拼 URL，
   * 而**侧边栏（PeerPanel）看的是另一条会话**（另一个 agent + 另一个 sessionId）。
   * 复用同一个回调会让侧边栏拿着主对话的坐标去取下端的 entry → 404 → 显示「思考正文没取回来」。
   * 参考 pi-web：`loadThinkingContent(sessionId, entryId, blockIndex)` 把 sessionId 当**入参**传，
   * 不依赖"当前是哪个会话"这个隐式状态（`components/MessageView.tsx:150-161`）。
   */
  const thinkingLoaderFor = useCallback((agentId: string, sessionId: string) =>
    async (origin: ThinkingOrigin): Promise<string> => withThinkingSlot(
      `${agentId}\u0000${sessionId}\u0000${origin.entryId}\u0000${origin.blockIndex}`,
      async () => {
        const result = await fetchJsonWithTimeout<{ text?: unknown }>(
          `/api/agents/${agentId}/sessions/${sessionId}/entries/${origin.entryId}/thinking?blockIndex=${origin.blockIndex}`,
          THINKING_LOAD_TIMEOUT_MS,
          "thinking",
        );
        if (!result.ok) {
          logger.warn("load", "思考正文取回失败", failureLogOf(result.failure));
          throw new Error(result.failure.kind === "timeout" ? "thinking_timeout" : `thinking_${result.failure.status ?? result.failure.kind}`);
        }
        return typeof result.value.text === "string" ? result.value.text : "";
      },
    ), []);

  /*
   * 工具正文取回的**作用域工厂**（Task 0046 修，2026-12-02）。
   *
   * 为什么需要：`loadToolPayloadOf` 用的是"当前主对话"的 agent/session，
   * 而侧边栏（PeerPanel）显示的是**另一条会话** —— 复用它会把请求打到错的会话上，
   * 后端返回 `session_not_found`，前端原来还把它糊成"这条工具记录已经不在了"。
   *
   * 与 `thinkingLoaderFor` 完全同构：作用域在调用点绑定，取数入口共用同一套队列
   * （并发上限 3 + 同 key 去重，`api/tool-payload.ts`）。
   */
  const toolPayloadLoaderFor = useCallback((agentId: string, sessionId: string) =>
    async (input: { entryId: string; callId: string }): Promise<{ arguments: unknown; result?: string }> =>
      loadToolPayload(agentId, sessionId, input.entryId, input.callId), []);

  const loadThinkingOf = useCallback(async (origin: ThinkingOrigin): Promise<string> => {
    const id = agentIdRef.current;
    const sid = current.current;
    if (id === undefined || sid === undefined) throw new Error("no_session");
    /*
     * 过闸（Task 0028 · P7）：一屏里可能同时展开多个思考卡（执行中/失败轮会自动展开），
     * 而每条请求在后端都要重读解析整个会话文件（实测 4.2MB 会话单条 21–23ms）。
     * 不设上限时实测**峰值并发 9 条** → 把浏览器 6 条连接占满 → 切会话详情请求排队 → 页面像卡死。
     * `withThinkingSlot` 同时做两件事：限流 3 条 + 同 key 去重（主对话与侧边栏共享同一次请求）。
     */
    const key = `${id}\u0000${sid}\u0000${origin.entryId}\u0000${origin.blockIndex}`;
    return withThinkingSlot(key, async () => {
      /*
       * 参数来自**同一个原点**（Task 0028 · P1）：`entryId` 与 `blockIndex` 都属于那一条 entry。
       * 之前这里接的是 `(entryId, blockIndex)` 两个独立入参，而调用方给的 `blockIndex` 是"整轮合并块"
       * 的下标、`entryId` 却是这一轮第一条回复的 id —— 两者不同源，错配率实测 96–99%（0027 · R4）。
       */
      const result = await fetchJsonWithTimeout<{ text?: unknown }>(
        `/api/agents/${id}/sessions/${sid}/entries/${origin.entryId}/thinking?blockIndex=${origin.blockIndex}`,
        THINKING_LOAD_TIMEOUT_MS,
        "thinking",
      );
      if (!result.ok) {
        logger.warn("load", "思考正文取回失败", failureLogOf(result.failure));
        throw new Error(result.failure.kind === "timeout" ? "thinking_timeout" : `thinking_${result.failure.status ?? result.failure.kind}`);
      }
      return typeof result.value.text === "string" ? result.value.text : "";
    });
  }, []);

  /**
   * 会话所属项目的**已知程度**（Task 0006 · agent 切换不等 /groups）：
   *
   * - `undefined`：按现有线索推断（列表里找，找不到用选中项目兜底）——所有既有的打开路径；
   * - `null`：**明确还不知道**（切换助手时 `/groups` 还没回来就早开上次会话）。此时**不用**推断：
   *   那个兜底（`selectedProjectRef`）还是**上一个助手/上一个项目**的值，拿它当"已知项目"
   *   会让 `isTailUsable()` 把真正属于新会话的尾窗判成"另一个项目"而拒绝 —— 早开就白开了；
   *   写缓存时也会把会话记到错误的项目下（下次读又被拒）。键里不写项目即可（两边都知道才比较）；
   * - 字符串：已知，直接用它。
   */
  type ProjectScope = string | null | undefined;

  /**
   * 会话所属项目：列表里有就用列表的（唯一事实源），没有就用当前选中的项目。
   *
   * 缓存键带 project（`api/session-store.ts`）；打开时（从通知/URL 直达）列表可能还没到，
   * 用选中项目是当时唯一可用的信息，写下去后下次就有准确归属了。
   *
   * `scope` 由调用方显式给出"已知程度"（见 `ProjectScope`）：传了就不再推断。
   */
  function projectIdOfSession(sid: string, scope?: ProjectScope): string | undefined {
    if (scope !== undefined) return scope ?? undefined;
    for (const group of groups) {
      if (group.sessions.some((item) => item.sessionId === sid)) return group.project.id;
    }
    return selectedProjectRef.current ?? undefined;
  }

  /** 读持久化尾窗（失败自动降级为 undefined，见 `api/idb-store.ts`）。 */
  async function readPersistedTail(id: string, sid: string, scope?: ProjectScope): Promise<PersistedTail | undefined> {
    const projectId = projectIdOfSession(sid, scope);
    return await tailStore.readTail({
      agentId: id,
      sessionId: sid,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  }

  /**
   * 写持久化尾窗（T2）。
   *
   * 只写**服务端真相**（取回成功之后），不写乐观插入的内容、不写空数组；
   * 写失败/清理失败都是静默的（缓存是增强，不是主路径），但适配器会留一条 warn。
   */
  function persistTail(id: string, sid: string, data: SessionPayload, scope?: ProjectScope): void {
    if (!worthPersisting(data.messages)) return;
    const projectId = projectIdOfSession(sid, scope);
    void tailStore.writeTail(tailRecordOf({
      agentId: id,
      sessionId: sid,
      at: Date.now(),
      ...(projectId !== undefined ? { projectId } : {}),
      messages: data.messages,
      ...(data.meta !== undefined ? { meta: data.meta } : {}),
      ...(data.total !== undefined ? { total: data.total } : {}),
      ...(data.tailStart !== undefined ? { tailStart: data.tailStart } : {}),
      ...(data.hasOlder !== undefined ? { hasOlder: data.hasOlder } : {}),
      ...(data.olderCursor !== undefined ? { olderCursor: data.olderCursor } : {}),
    })).then(() => tailStore.pruneTails()).catch(() => { /* 降级：缓存写不进去不影响页面 */ });
  }

  /**
   * 服务端列表到达时的**唯一**落地入口（T2 · P5）。
   *
   * 为什么必须过这里：乐观插入的行在服务端行到来前不能被一次普通 `setGroups(server)`
   * 抹掉（用户遇到的就是“刚建的会话消失了”）。合并规则在 `api/optimistic-row.ts`（可穷举）。
   *
   * @returns 合并后的列表（调用方需要用它做后续落点判断，如“上次会话在哪个项目”）。
   */
  function applyServerGroups(agentId: string, server: Group[]): Group[] {
    const merged = mergeServerRows({ agentId, server, optimistic: optimisticRows.current, now: Date.now() });
    optimisticRows.current = merged.optimistic;
    setGroups(merged.groups);
    return merged.groups;
  }

  async function loadMessages(id: string, sid: string, scope?: ProjectScope, opts?: { refresh?: boolean }): Promise<SessionPayload | undefined> {
    /*
     * refresh（Task 0044 · R3）：同会话的**对账 / 轮次结束 / 重连补拉**——与「会话切换」本质不同：
     * 用户可能正在翻历史，贴底与内容替换都必须条件化（见收尾分支），不能无条件置真 + 整体替换。
     */
    const refresh = opts?.refresh === true;
    /*
     * 缓存优先（Task 0016 · B1）：命中就**先用**，再后台刷新。
     *
     * 参考：LibreChat `client/src/data-provider/Messages/queries.ts:269-275`（命中即不重取）+
     * lobe-chat `transcript.ts:40-46`（流式期间 skipFetch，不用陈旧快照盖住内存行）。
     * 我们两样都做：命中 → 立刻用（0 往返），然后**仍然**后台取一次并覆盖（LibreChat 没有这一步，
     * 所以它的缓存永不到期；我们靠 TTL + 这次刷新兜住"别处改了"）。
     */
    // refresh 时跳过两个早画分支（Task 0044 · R3）：同会话的缓存/磁盘都是旧快照，用它替换列表
    // 会丢掉用户已翻出的内容（拽回问题的另一半）；直接走网络 + 增量合并（收尾分支）。
    const cached = refresh ? undefined : messageCache.current.get(id, sid);
    if (cached !== undefined) {
      // 先用缓存渲染：不显示骨架（这就是收益来源——退出再进入是瞬间的）
      setMessages(cached.messages);
      if (cached.meta !== undefined) setMeta(cached.meta as SessionMeta);
      followTail.current = true;
      setAtBottom(true);
      /*
       * 这份缓存是"当时正在跑"的快照 → **立刻**把生成态摆出来（Task 0044 · P2）。
       *
       * 为什么必须在这里而不是等 `await` 之后：那一段正是"画了缓存但还没拿到真相"的窗口，
       * 用户看到的是静态内容 + 没有生成信号 —— 如果这一轮其实在跑，那就是**静默显示旧内容**
       *（`frontend/code.md` 2.32 的反面）。等真相回来时下面那段会再校正一次，这不冲突。
       *
       * ## 缓存不得**复活**已经结束的回合（Task 0047）
       *
       * 用户 2026-12-02：点停止后（服务端 10:37:21 已 `runTurn` 完成）界面继续显示
       * `3/4 · 模型处理 … 91s`、按钮还是停止钮、过程组还写"执行中"，而左侧列表已经没有呼吸数字了。
       * 因果：`finishFocused` 先正确 `setBusy(false)`，紧接着调 `loadMessages()`；
       * 而缓存里存的是**早些时候**那次详情响应的 `meta.running: true` → 这里又把 busy 设回来。
       * 判据在 `api/running-verdict.ts`（可穷举）：服务端刚说的、或本地已收到的终态事实，
       * 都压过缓存；只有“两样都没有”时缓存才是有效信号（那才是 Task 0044 · P2 的收益）。
       */
      if (shouldRestoreRunning({
        cachedRunning: cachedRunningOf(cached),
        knownTurn: runFactsRef.current.lastTurn[sid]?.state,
      })) {
        busyRef.current = true;
        busySessionRef.current = sid;
        setBusy(true);
        setTurnStep(3);
        lastEventAtRef.current = Date.now();
      }
    }
    /*
     * 网络先发（T2）：IDB 读通常是 1–5 ms，但**不能**加在网络上——先让请求上路，再等磁盘。
     * 两者并行：缓存命中时用户看到的是"磁盘内容 + 后台真相"，未命中时与旧行为完全一致。
     */
    const networkPromise = fetchSessionPayload(id, sid);
    /** 这一帧的内容来自上次缓存而不是服务端真相：失败时要告诉用户（见下面失败分支）。 */
    let paintedFromDisk = false;
    if (!refresh && cached === undefined) {
      const persisted = await readPersistedTail(id, sid, scope);
      if (persisted !== undefined && persisted.messages.length > 0 && current.current === sid) {
        paintedFromDisk = true;
        setMessages(persisted.messages);
        if (persisted.meta !== undefined) setMeta(persisted.meta as SessionMeta);
        setHasOlderMessages(persisted.hasOlder === true);
        olderCursorRef.current = persisted.olderCursor;
        followTail.current = true;
        setAtBottom(true);
        trail(`load-messages:disk:${persisted.messages.length}`);
        // 与内存缓存同一条判据：不复活已经结束的回合（`running-verdict.ts`）
        if (shouldRestoreRunning({
          cachedRunning: cachedRunningOf(persisted),
          knownTurn: runFactsRef.current.lastTurn[sid]?.state,
        })) {
          busyRef.current = true;
          busySessionRef.current = sid;
          setBusy(true);
          setTurnStep(3);
          lastEventAtRef.current = Date.now();
        }
      }
    }
    const loaded = await networkPromise;
    if (!loaded.ok) {
      /*
       * 失败出口（Task 0028 · P2）：**必须**在这里落地，否则界面只能继续喊"加载中"。
       * 三种失败都走同一条路：记日志 → 交给 `chatSurfaceOf` 出 error 态 → 用户看到原因与重试。
       *
       * 缓存已经画出来时内容优先（`chatSurfaceOf` 的第一条）：不把内容换成错误页，
       * 但必须说明"这是上次缓存"——静默显示旧内容就是撒谎（`frontend/code.md` 2.32）。
       */
      logFailure(loaded.failure);
      if (current.current === sid) {
        setLoadFailure(loaded.failure);
        if (paintedFromDisk) setTailError(OFFLINE_CACHE_NOTICE);
      }
      return undefined;
    }
    const data = loaded.value;
    if (current.current === sid) {
      setLoadFailure(undefined);
      // 真相回来了：只清掉我们自己写的那条缓存提示，不动别的提示（URL 不一致等）
      if (paintedFromDisk) setTailError((current) => (current === OFFLINE_CACHE_NOTICE ? undefined : current));
    }
    /*
     * **取回真相后必须收尾**（Task 0047）：这一段是 `openSession` 早就有、而 `loadMessages` 一直缺的。
     *
     * 没有它的现场：`finishFocused` 收到 `done` → 正确地 `setBusy(false)` → 紧接着调本函数
     * → 缓存分支把 busy 又设回 true → 真相回来说 `running: false`，**却没有任何一行把它收回**。
     * 于是界面永久停在「生成中」，用户只能反复点停止。
     *
     * 判据与 `openSession` 同源（`shouldSettleStopped`，可穷举）：不忙就不动；服务端说在跑就不动；
     * 本地正在收增量也不动（那时一次取数结果可能与推流交错，由 `done` 事件负责收尾）。
     * 这里的“忙”限定在**当前会话**上（C120：中途切走不得收拾别人的回合）。
     */
    if (shouldSettleStopped({
      busy: busyRef.current && busyBelongsTo(busySessionRef.current, sid),
      ...(data.meta !== undefined ? { serverRunning: data.meta.running } : {}),
      streaming: streaming.current,
    })) {
      settleLocalTurn("取回会话详情：服务端已不在跑这一轮");
      setRunFacts((f) => settleStopped(f, sid, Date.now()));   // 列表那侧的事实也一并收敛（与 openSession 同口径）
    }
    // 会话文件引用断裂（C117）：消息可能"消失"，明确告诉用户，不要静默
    if ((data.integrity?.orphanParents ?? 0) > 0) {
      toast(`会话文件存在断裂分支（${data.integrity?.orphanParents} 处），部分消息可能不显示；已记录日志`, "error");
    }
    /*
     * 贴底条件化（Task 0044 · R3）：只有两种情况该贴底——
     * ① 会话切换（非 refresh，换了一条会话理应到底）；② 用户本来就贴底（保持跟随）。
     * 同会话的刷新（对账/轮末/重连）**不得**把已离开底部的用户拽回去。
     */
    const stick = !refresh || followTail.current;
    if (stick) {
      followTail.current = true;
      setAtBottom(true);
      setMessages(data.messages ?? []);
      trail(`load-messages:${(data.messages ?? []).length}`);
    } else {
      /*
       * R3：用户在翻历史 → 尾部增量合并（保留已翻出的页，只追加真正的新行）；
       * mergeNewerTail 返回 null = 没有新东西 → 不动列表（阅读位置零扰动）；
       * reset=true = 会话已大改（压缩/分支）→ 整体替换 + 贴底（位置已无意义，安全优先）。
       */
      const merged = mergeNewerTail(messagesRef.current, data.messages ?? []);
      if (merged !== null) {
        setMessages(merged.list);
        trail(`load-messages:merged(+${merged.list.length - messagesRef.current.length})`);
        if (merged.reset) {
          followTail.current = true;
          setAtBottom(true);
        }
      } else {
        trail("load-messages:no-op");
      }
    }
    /*
     * 种子（见 `streamSeed` 的注释）：尾部是"还在跑"的 assistant 时，把它的块记下来。
     * 只有这样，随后到达的增量才会**接在**这些块后面，而不是把它们覆盖掉。
     * 不在这条分支里重置 `streamRef`：它属于"这一轮"，`openSession` 已经在 resetChatState 里清过了。
     */
    const tail = (data.messages ?? [])[(data.messages ?? []).length - 1];
    streamSeed.current = data.meta?.running === true && tail?.role === "assistant" ? tail.blocks : undefined;
    /*
     * 游标状态（B3）：首屏/切换一次性重置。**同会话刷新且用户在翻历史时不重置**（Task 0044 · R3）——
     * 用户已翻出的页仍在列表里，它们的游标仍然有效；用尾部窗口的游标覆盖会让下一次 load-older
     * 拉到重复页（去重后一无所得 → 误判 stalled）。
     */
    if (stick) {
      setHasOlderMessages(data.hasOlder === true);
      olderCursorRef.current = data.olderCursor;
    }

    /**
     * 批注生命周期（Task 0008）：发送受理成功后挂起的批注，在这里补打 `consumedBy`。
     *
     * 锚点 = **这条用户消息的真实 id**：现在消息已从服务端拉回、带着落盘的 entry id。
     * 为什么等到这里：乐观插入的那条 user 消息没有 id（App 不知道后端生成的 id），
     * 而锚点必须落盘、可反查轮次（已发送的批注要显示在"被发送那一轮"的 MarkBar）。
     */
    const waitingIds = pendingConsumeIdsRef.current;
    if (waitingIds !== undefined && waitingIds.length > 0) {
      const lastUser = [...(data.messages ?? [])].reverse().find((m) => m.role === "user" && m.id !== undefined);
      pendingConsumeIdsRef.current = undefined;
      if (lastUser?.id !== undefined) {
        anno.markConsumed(waitingIds, lastUser.id);
        persistConsume(waitingIds, lastUser.id, sid);
      }
      // 找不到 user 消息（异常）：保持挂起，下次 loadMessages 再试——不丢、也不会误标到别轮
    }

    // 批注存在会话 custom entry 里，不在 messages 投影中 → 单独拉一次（Task 0003 · P5）
    void fetch(`/api/agents/${id}/sessions/${sid}/annotations`)
      .then((r) => (r.ok ? r.json() : undefined))
      .then((payload: { annotations?: Annotation[] } | undefined) => {
        if (payload?.annotations === undefined) return;
        // 服务端只存数据字段，ui 用默认值补齐（展开、未钉住、默认位置）
        anno.replaceAll(payload.annotations.map((a) => ({
          ...a,
          ui: { mode: "open" as const, pinned: false, dx: 0, dy: 0 },
        })));
      })
      .catch(() => { /* 拉不到就当没有批注：不阻塞会话打开 */ });
    if (data.meta !== undefined) setMeta(data.meta);
    /*
     * 写缓存（Task 0044 · P2 改了规则）。
     *
     * 改之前：正在跑的会话**不写缓存，且把已有缓存删掉**（防止切回来看到"半句话"）。
     * 代价实测：`01a22ab7`（4383 条 / 18.5MB，长期 running）每次切进去都重新下载整份载荷 ——
     * 用户原话"这个对话我看每次都会有一个加载的过程"。
     *
     * 现在：**照写，`running` 已经在那份 meta 里**。切回来先画缓存，页面据
     * `cachedRunningOf()` 给"正在生成"的信号，同时后台照常重取一次覆盖。
     * 这样"可能看到几百毫秒前的内容"取代了"每次等整份载荷"——
     * 前者用户知情（有生成中提示），后者是纯等待。
     */
    if (cacheableOf(data.meta)) {
      messageCache.current.set(id, sid, {
        messages: data.messages ?? [],
        ...(data.meta !== undefined ? { meta: data.meta } : {}),
        ...(data.total !== undefined ? { total: data.total } : {}),
        ...(data.tailStart !== undefined ? { tailStart: data.tailStart } : {}),
      });
      // 持久化一份（T2）：下次冷启动/刷新先画它，再对账。
      persistTail(id, sid, data, scope);
    }
    return data;
  }

  /**
   * 往前取一页（B3）：`?before=<olderCursor>` → 把更早的一页**前置**进消息数组。
   *
   * 为什么必须有：首屏只下最后 200 条，而这个会话有 280 条 —— 用户滚到顶时窗口还能涨，
   * 但数据已经到头，界面卡在"加载更早的消息…"上不动（修复前实测就是这样）。
   *
   * 三条纪律：
   * 1. **游标失效要重置**：会话被压缩/切换分支时后端回 409 `cursor_not_found` ——
   *    此时重新拉最新一页（消息 id 变了，旧游标永远取不到东西），不假装"没有更早的"；
   * 2. **不写缓存**：缓存存的是"首屏那一页"，混进历史会让下次进入时窗口与游标不一致；
   * 3. **并发保护**：哨兵进视口可能连发几次，`loadingOlderRef` 挡住重复请求。
   */
  async function loadOlder(id: string, sid: string): Promise<void> {
    const cursor = olderCursorRef.current;
    if (cursor === undefined || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    /** 请求发出时"最旧那条"的身份：结算时用它判"这一页到底加没加东西"。 */
    const beforeOldest = messagesRef.current[0]?.id;
    try {
      /*
       * 同一条闸（Task 0028 · P2）：翻历史是"更明显的等待"（用户正盯着顶部），
       * 抓不住时限时它会与首屏一样永久转圈。409（游标失效）的语义保持不变。
       */
      const result = await withTimeout<Response>(
        (signal) => fetch(`/api/agents/${id}/sessions/${sid}?before=${encodeURIComponent(cursor)}&deferThinking=1&deferToolPayload=1`, { signal }),
        SESSION_LOAD_TIMEOUT_MS,
        "session-older",
      );
      if (!result.ok) {
        logger.warn("load", "加载更早失败（保留哨兵，可再试）", failureLogOf(result.failure));
        setPager((phase) => failRequest(phase, Date.now()));
        return;
      }
      const response = result.value;
      if (response.status === 409) {
        // 游标失效（压缩/分支切换）：重新拉最新一页，状态机归零（旧游标永远取不到东西）。
        // R4（Task 0044）：这是同会话刷新 —— 用户可能正在翻历史，不得拽回底部（refresh 模式：
        // mergeNewerTail 判定大改时才会整体替换 + 贴底；尾部无交集的场景下压缩必然大改 ✓）。
        setPager(resetPager());
        await loadMessages(id, sid, undefined, { refresh: true });
        return;
      }
      if (!response.ok) {
        logger.warn("load", "加载更早被拒绝", { status: response.status, label: "session-older" });
        setPager((phase) => failRequest(phase, Date.now()));
        return;
      }
      const data = await response.json() as SessionPayload;
      if (current.current !== sid) return;              // 期间切走了：不要把别人的历史拼进来
      const older = data.messages ?? [];
      if (older.length === 0) {
        setHasOlderMessages(false);
        setPager((phase) => settleRequest(phase, { before: beforeOldest, after: beforeOldest, hasOlder: false }));
        return;
      }
      /*
       * 按稳定 id 去重（Task 0042 · P1-b）。
       *
       * 为什么不能裸拼：服务端的 "不再重复补压缩标记" 是**新**行为 ——
       * 而已经缓存的响应、正在飞的旧请求仍是重复的；且压缩后 `firstKeptEntryId`
       * 可能落在窗口内，同一 entry 天然会出现在两页里。同一个 `id` 进数组两次 →
       * `key={message.id}` 重复 → React reconciliation 变成未定义行为
       * （实测滚到顶 8 次：1 张卡变 23 张，切到草稿态后 DOM 里还残留 4 张）。
       * 参考 dsh `conversation-assembler.ts:223-231`：它也自己 `filter`，不靠上游保证。
       */
      setMessages((existing) => mergeOlderPage(older, existing));
      trail(`load-older:+${older.length}`);
      setHasOlderMessages(data.hasOlder === true);
      olderCursorRef.current = data.olderCursor;
      /*
       * 结算分页状态机（Task 0042 · P3-c）：
       * "这一页有没有让最旧那条变" 是**唯一**能判出 stalled 的事实 ——
       * 不判它的话，"后端说有更早但取不到"会滚一下发一次，永远转圈
       * （opencode `history-machine.ts:40-46` 的 `exhausted.stalled`）。
       *
       * ⚠️ "新的最旧那条"必须取自**这一页的数据**（`older[0]`），不能读 `messagesRef.current[0]` ——
       * 后者在 `setMessages` 之后仍是旧值（React 还没提交），于是 `after === before` 恒成立，
       * 每次翻页都会被误判成 stalled，界面立刻写"这就是全部了"。
       * 这个缺陷在开发实例上**实测抓到过**（滚到顶 1 次就 exhausted，而实际还有 600 多条）。
       */
      const afterOldest = older[0]?.id;
      setPager((phase) => settleRequest(phase, { before: beforeOldest, after: afterOldest, hasOlder: data.hasOlder === true }));
      /*
       * ⚠️ 这里**刻意什么都不做**（Task 0042 · P3-a 的一个实测教训）。
       *
       * 曾经写成 `loadedRows += older.length` —— 那是把**消息条数**加到了**行数**上，
       * 于是 `loadedRows` 虚高 3~3.5 倍（一行≈3.5 条消息），`growWindow` 又 clamp 到它，
       * 预算便一路涨到接近全量 → 窗口失效（开发实例实测：滚到顶 1 次就渲染 112 条、
       * `scrollHeight` 从 1.1 万涨到 4 万）。
       *
       * `loadedRows` 的**唯一事实源是渲染期的 `spans.length`**（每轮一行），
       * 取回一页之后下一次渲染自然就变多了 —— 不需要在这里手算，也不该手算。
       */
    } catch {
      /* 网络失败：保留哨兵，用户上滑可再试（不静默改成"没有更早的"） */
      setPager((phase) => failRequest(phase, Date.now()));
    }
    finally { loadingOlderRef.current = false; }
  }

  /**
   * 取本会话的刻度（Task 0020 · P1）。
   *
   * 独立端点而不是从会话详情里取：详情已经 0.15 MB（`?tail=200`），
   * 而刻度最长的一份实测 ≈37 KB（548 条 × 每条约 225 B 含 100 字预览）；而且它**整会话**都要，
   * 与详情的"只给最后一页"是两种取数范围，混在一起会让详情被迫拉全量。
   *
   * 失败不阻塞会话：只记一条 warn，竖条不出现（`frontend/code.md` 2.33 的"失败要有出口"，
   * 这里的出口是"这条辅助功能隐身"，而不是把整页报错）。
   */
  const loadRailTicks = useCallback(async (id: string, sid: string): Promise<void> => {
    /*
     * 同一个会话的刻度请求**同一时刻只发一次**（Task 0020 · P7）。
     *
     * 实测（2026-11-19）：打开会话时 `/rail` 连发了 **2 次**（相隔 2ms）——
     * 开发模式下 StrictMode 会把挂载期的 effect 跑两遍，于是 `openSession` → `loadRailTicks` 也跑两遍。
     * 生产不会双跑，但"同一份数据连发两次请求"是不该有的行为（37KB × 2，且以后加节流会更乱）。
     */
    const key = `${id}/${sid}`;
    if (railInFlight.current === key) return;
    railInFlight.current = key;
    try {
    const result = await fetchJsonWithTimeout<{ items?: RailTickView[] }>(
      `/api/agents/${id}/sessions/${sid}/rail`,
      RECONCILE_TIMEOUT_MS,
      "rail",
    );
    // 期间切走了：不要把上一个会话的刻度写给新会话（归属守卫，`frontend/code.md` 2.12）
    if (current.current !== sid) return;
    if (!result.ok) {
      logger.warn("load", "刻度列表取不到（竖条不出现）", failureLogOf(result.failure));
      setRailTicks([]);
      return;
    }
    const items = result.value.items;
    setRailTicks(Array.isArray(items) ? items : []);
    trail(`load-rail:${Array.isArray(items) ? items.length : 0}`);
    /*
     * **不**在后台把整个会话拉下来（Task 0042 自检修正，2026-12-01）。
     *
     * 原来这里会调 `ensureFullHistory`：为了"竖条滑块 ↔ 正文高度互逆"，
     * 打开长会话后补到会话开头（上限 20 页）。P4 改读整条分支之后它的两个前提都变了：
     *
     * 1. **页数依据过期**：注释写"实测最长会话 2290 条 → 12 页"，那是**模型投影**时代的数。
     *    按显示消息重量（`probe-page-count.mjs`，最大 12 个真实会话）：最坏 **23 页**（4648 条），
     *    20 页封顶**已经补不到开头** —— 花掉流量，目标（互逆）依然不成立。
     * 2. **代价变大**：整条分支的数据量是投影的数倍，实测打开 `01a1a583` 不滚动就下载
     *    **10.03 MB / 21 次请求**（base 那一版是 0.48 MB / 1 次）。
     *
     * pi-desktop 的取舍与此一致（`useTranscriptScroll.ts:735-740`）：minimap 只描述
     * **已挂载的行**，因为"a dash for a withheld row would jump nowhere"。
     * 我们的刻度仍然覆盖整个会话（点它能按需补页），但**滑块/百分比的行程按"已加载段"算**，
     * 不再假装它代表整段（那需要凭空估高未加载行的高度，试过三种补丁都不成立）。
     */
    } finally {
      if (railInFlight.current === key) railInFlight.current = undefined;
    }
  }, []);

  /**
   * 点一条刻度 → 跳到那条消息（Task 0020 · P4）。
   *
   * 三条分支（判定在 `api/rail-jump.ts` 的纯函数里）：
   *  - visible   ：已渲染，直接滚；
   *  - inWindow  ：已下载但在渲染窗口外，先放大窗口，等一帧再滚；
   *  - notLoaded ：还没下载，循环补取（有页数上限），取到再滚；取不到给出口。
   *
   * 为什么不复用批注定位：那条路径只用 `scrollIntoView`，预设目标已经渲染。
   * 这里的目标可能**根本没下载**（实测最长会话 2290 条 entry），所以要先补数据。
   */
  /**
   * 在一轮（`host` 容器）的多个正文块里，找出**这一条刻度自己的那一块**。
   *
   * 轮末回复被折叠进过程条后，`host` 只是"这一轮的容器"，一轮可能有十几块正文。
   * 服务端给的 `preview` 就是那条消息正文的截断，所以**文字匹配**是两者之间唯一的可靠对应
   *（id 只到"轮"，块级没有 id —— 见 Task 0028 的 `blockOrigins`，那条路径要额外请求）。
   *
   * 归一化两件事（缺一都匹配不到）：
   *  1. **去掉所有空白**（换行/缩进）；
   *  2. **去掉 Markdown 标记字符**（`*` `_` `` ` `` `#` `>` `|` 等）—— preview 是**原文**，
   *     而 DOM 里是**渲染结果**（`**扫码成功了**` 在页面上没有星号）。实测带粗体/标题的刻度
   *     全部匹配失败，去掉标记后命中。
   */
  const normalizeForMatch = (text: string): string =>
    text.replace(/\s+/g, "").replace(/[*_`#>~|[\]()-]/g, "");
  const locateReplyBlock = (host: string | undefined, preview: string): HTMLElement | null => {
    if (host === undefined) return null;
    const container = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(host)}"]`);
    if (container === null) return null;
    const blocks = [...container.querySelectorAll<HTMLElement>('[data-testid="message-text"]')];
    if (blocks.length <= 1) return blocks[0] ?? null;
    const needle = normalizeForMatch(preview).slice(0, RAIL_PREVIEW_MATCH_CHARS);
    if (needle.length < 3) return null;
    for (const block of blocks) {
      if (normalizeForMatch(block.textContent ?? "").includes(needle)) return block;
    }
    return null;
  };

  const jumpToTick = useCallback(async (tick: RailTickView): Promise<void> => {
    /*
     * 锚点候选（顺序有意义）：先试这条消息自己，不行再试 `host`。
     *
     * 为什么需要回落（2026-11-19 用户实测"点答没有跳转"）：轮末回复常被**过程条折叠**
     *（`folded.add(i)`，条挂在这一轮第一条回复上），它的 `data-message-id` 从没进 DOM，
     * `querySelector` 找不到锚点就静默不动。`host` 由服务端给出（`src/rail-ticks.ts`），
     * 不让前端按渲染规则再推一遍 —— 渲染规则会变，投影是事实。
     */
    const tickId = tick.id;
    const id = agentIdRef.current;
    const sid = current.current;
    if (id === undefined || sid === undefined) return;
    const candidates = railAnchorCandidates(tickId, tick.host);
    /*
     * **轮末回复被过程条折叠时，必须先展开过程区**（用户 2026-11-19："我点击那个横条跳转过去时，
     * 跳转的位置距离那句话真正出现的地方是有差距的，不是严格对应上的"）。
     *
     * 为什么：`host` 是这一轮**第一条回复**，而过程条把这一轮其余回复全部收进 `folded.add(i)`。
     * 于是"滚到 host"= 滚到这一轮的开头，正文可能在几条回复之后 —— 实测 `top = -358`（滚过去了）。
     * 展开之后那条回复的块才进 DOM，才能定位到它自己的正文。
     */
    if (tick.host !== undefined && tick.host !== tickId) {
      localStorage.setItem(`${RESPONSE_PREF_PREFIX}${sid}`, "open");
      setResponsePrefs((prev) => ({ ...prev, [sid]: "open" }));
    }
    /**
     * 等锚点出现（最多 `RAIL_ANCHOR_WAIT_MS`），找到就滚过去。
     *
     * 为什么必须**等**而不是查一次：放大渲染窗口（`expandWindow`）是 React 状态更新，
     * 提交之后目标那一整轮才会被渲染出来。第一版只等了两个 `requestAnimationFrame`，
     * 19 轮一起展开时远远不够 —— 实测点 `a21` 时两个候选都还没渲染，于是静默不滚（"点了没反应"）。
     */
    const scrollWhenReady = async (): Promise<string | undefined> => {
      const started = performance.now();
      while (performance.now() - started < RAIL_ANCHOR_WAIT_MS) {
        for (const candidate of candidates) {
          /*
           * 定位**这一条自己的正文块**，不滚消息容器。
           *
           * 为什么（2026-11-19 用户："跳转过去时，位置距离那句话真正出现的地方有差距"）：
           * 轮末回复被过程条折叠后，`host` 是这一轮第一条回复的容器，而这一轮有**多个**正文块
           * （实测一轮 6 段回复、16 个块）。只滚容器 = 落在这一轮的开头，实测偏 284px；
           * 展开过程区后仍然如此，因为容器本身很高。
           *
           * 定位方式：按**刻度预览文字**在这一轮的所有正文块里找最匹配的那一块
           * （预览由服务端按同一条消息的正文截断，是最可靠的对应关系），找不到才退回容器。
           */
          const node = locateReplyBlock(candidate, tick.preview)
            ?? document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(candidate)}"]`);
          if (node === null) continue;
          // 用户主动离开底部了：不要让随后的流式 delta 把他拽回来
          followTail.current = false;
          setAtBottom(false);
          /*
           * **长距离跳转不用 smooth**（用户 2026-11-19："用户都点击了横条，你肯定要把当前所有
           * 指向性的东西都切到对应的地方去啊，你现在只是往上跳了一格？"）。
           *
           * 实测：从会话末尾点第 525 条，`scrollIntoView({behavior:"smooth"})` 在 200ms 时
           * 只滚了 377px（目标要 6000+px），看起来就是"只跳了一格，然后慢慢爬"。
           * 短距离（同一屏内）用 smooth 是舒服的，长距离只会让人觉得"没反应"。
           */
          const container = scrollRef.current;
          const mainRect = container?.getBoundingClientRect();
          const nodeRect = node.getBoundingClientRect();
          const distance = mainRect === undefined ? 0 : Math.abs(nodeRect.top - mainRect.top);
          const near = distance <= (mainRect?.height ?? 0) * 1.5;
          node.scrollIntoView({ block: "center", behavior: near ? "smooth" : "auto" });
          return candidate;
        }
        await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
      }
      return undefined;
    };
    /**
     * 把渲染窗口移到目标行（Task 0042 · P3-a）。
     *
     * 旧版是"把窗口撑大到覆盖目标"（`Math.max(count, len - index + PAGE)`）——
     * 有上限后它必须改成"把窗口**移到**目标"，否则点一次竖条就把预算抬到全量。
     * 目标行在倒数第 k 行 → 新预算 = k + 一个步进（保证目标落在窗口里，且留一屏上下文）。
     */
    const expandWindow = (index: number): void => {
      const total = loadedRowsRef.current;
      const targetFromTail = Math.max(1, total - index);
      setWindowState((current) => ({ ...current, windowSize: Math.max(WINDOW_MIN, targetFromTail + WINDOW_STEP) }));
    };

    const order = messagesRef.current.map((message) => message.id);
    const verdict = railJumpOf(tickId, order, windowStartRowRef.current);
    if (verdict.kind === "visible") {
      void scrollWhenReady();
      return;
    }
    if (verdict.kind === "inWindow") {
      expandWindow(verdict.index);
      void scrollWhenReady();
      return;
    }

    // notLoaded：一页页往前取
    for (let page = 0; page < RAIL_JUMP_MAX_PAGES; page += 1) {
      if (current.current !== sid) return;                 // 期间切走了
      const before = messagesRef.current.length;
      await loadOlder(id, sid);
      /*
       * `loadOlder` 里是 `setMessages(prev => [...older, ...prev])`，**要等 React 提交**之后
       * `messagesRef.current` 才是新的。不等就判"没长"→ 第一次点击会误报"到头了"（实测）。
       */
      await nextCommit();
      if (current.current !== sid) return;
      const grew = messagesRef.current.length > before;
      const found = messagesRef.current.some((message) => message.id === tickId);
      if (found) {
        const index = messagesRef.current.findIndex((message) => message.id === tickId);
        expandWindow(index);
        void scrollWhenReady();
        return;
      }
      if (!grew) {
        /*
         * 这一页没带来新消息：可能是"真的到头了"，也可能是**请求失败**（`loadOlder` 失败时不抛错、
         * 只记 warn 并保留哨兵）。两者对用户的含义完全不同（一个要去看完整历史、一个该重试），
         * 所以按 `hasOlder` 分：还有更早的却取不到 = 网络/服务问题。
         */
        const reason: RailJumpFailure = hasOlderRef.current ? "network" : "no_more";
        toast(railJumpFailureText(reason), "error");
        return;
      }
    }
    toast(railJumpFailureText("page_limit"), "error");
  }, [loadOlder, toast]);

  /*
   * 曾经有一个 `ensureFullHistory`（打开长会话后后台把历史补到会话开头）。
   * 它已被删除，原因写在 `loadRailTicks` 里那段注释（页数依据过期 + 10 MB 代价 + 目标仍不成立）。
   */

  /** 只刷新头部 meta（模型/思考级别/是否在跑）：不重载消息，避免打断正在流的那一轮。 */
  async function refreshMeta(id: string, sid: string) {
    const result = await fetchJsonWithTimeout<{ meta?: SessionMeta }>(
      `/api/agents/${id}/sessions/${sid}`,
      RECONCILE_TIMEOUT_MS,
      "session-meta",
    );
    if (!result.ok) { logger.warn("load", "刷新头部 meta 失败（不阻塞界面）", failureLogOf(result.failure)); return; }
    if (result.value.meta !== undefined) setMeta(result.value.meta);
  }

  /** 无会话时刷新头部默认模型；配置保存会广播 agents_changed，最终走到这里。 */
  // 运行态定期对账（2026-10-26）：`done` 事件可能漏掉（标签页后台被节流、半开连接、
  // 或客户端乱序守卫丢弃），而心跳正常时看门狗不会重连，绿色呼吸点就永久亮着。
  // 服务端持事实，所以每 30 秒用 /api/runtime 收敛一次；只动运行态，不碰未读与归属。
  //
  // **徽标槽位也要一起对账**（Task 0037）：槽位的维护路径只有"补丁"与"重取列表"，
  // 而重取只对当前 Agent 生效 —— 别的 Agent 的终止补丁一旦被漏掉（或像 2026-11-24 那个
  // `{running:null, unread:null}` 的分支顺序缺陷那样被吞掉），它的呼吸数字就**永不收敛**，
  // 用户看到的就是"都没有会话在跑了，为什么还有呼吸的 1"。运行集合是服务端事实，用它纠正。
  //
  // 行上的点同理：它由 `groups[].activity.state` 派生（不是 `runFacts`），所以对账发现不一致时
  // 要重取一次列表 —— 否则会出现"数字对了、点还在呼吸"的反向不一致（与 2026-11-05 那个
  // "点在有数字没有"同一族，两次都是两条呈现路径各自为政）。重取只在**真不一致**时发生。
  useEffect(() => {
    // B1：运行态对账是主人端点（/api/runtime）；访客不轮询它。
    if (!isOwner) return;
    let cancelled = false;
    const reconcileRunning = async () => {
      if (document.visibilityState !== "visible") return;   // 后台标签页不做无意义请求
      const response = await fetch("/api/runtime").catch(() => undefined);
      if (cancelled || response?.ok !== true) return;
      const data = await response.json().catch(() => undefined) as { running?: Array<{ sessionId: string; agentId?: string; projectId?: string }> } | undefined;
      if (cancelled || data?.running === undefined) return;
      setRunFacts((facts) => applyRunningFacts(facts, data.running ?? [], Date.now()));
      const running = (data.running ?? []).flatMap((entry) => entry.agentId === undefined
        ? []
        : [{ sessionId: entry.sessionId, agentId: entry.agentId, ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}) }]);
      const reconciled = reconcileRunningSlots(sessionSlotsRef.current, running);
      if (reconciled === undefined) return;                 // 已一致：不重渲染、不重取
      // 只有「服务端说已结束、槽位还停在 running」才需要多一次列表重取：
      // 行上的呼吸点与徽标同源不同路（行看 `activity.state`，数字看槽位），残留时两边都得清。
      const stale = staleRunningSlots(sessionSlotsRef.current, running);
      setSessionSlots(reconciled);
      if (stale.length > 0 && ctx.current.agentId !== undefined) void reloadGroups();
    };
    const timer = window.setInterval(() => { void reconcileRunning(); }, RUN_RECONCILE_MS);
    void reconcileRunning();                                  // 打开页面先对一次
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  /**
   * 分页渲染：顶部哨兵进入视口 → 再加载一页（Task 0016 · P4-S2）。
   *
   * 为什么用 IntersectionObserver 而不是 onScroll 判断 scrollTop：
   * 滚动事件每帧都在发，判断逻辑放进渲染路径会让"滚动"本身成为 JS 成本；
   * 哨兵只在真正靠近顶部时回调一次（pi-web `ChatWindow.tsx:320-358` 同结构）。
   *
   * 关键：加载前先记下"距底部距离"，`visibleCount` 变大、内容前置之后用它恢复——
   * 否则视口里的内容会整体下移（用户感觉"页面自己滚走了"）。
   */
  /**
   * 到顶时的**两阶段阶梯**（Task 0042 · P3-a）：先长窗口，盖住已加载量才取页。
   *
   * 旧实现两个都做（同时 `+50` 窗口 + 发取页请求），于是窗口涨得比内容快
   * → `visibleCount 6737 > messages 1237`。pi-web `ChatWindow.tsx:676-698` 与
   * pi-desktop `transcript-window.ts:32-36` 都是**互斥**分支。
   *
   * 触发源不止哨兵：内容不足一屏时列表不能滚，哨兵永远不回调 → 更早的历史不可达
   * （lobe `useEarlierHistoryTrigger.ts:18-24`）。所以滚轮/键盘/触控手势都走这里。
   */
  const escalateEarlier = useCallback((gesture: boolean) => {
    const container = scrollRef.current;
    if (container === null) return;
    if (railScrubbingRef.current) return;          // 竖条拖动中不加载（见 `railScrubbingRef`）
    const now = Date.now();
    /*
     * 判"是否贴顶"用**相对位置**：`scrollTop` 减去我为保持视觉位置累计加出去的量。
     * 直接用绝对 `scrollTop` 会在内容插入后被自身的补偿污染（实测：补偿到 28655 后
     * 永远判不成贴顶 → 分页卡死）。没滚动条时给 undefined（交给 gesture 判据）。
     */
    const relativeTop = Math.max(0, container.scrollTop - compensated.current);
    const scrollTop = container.scrollHeight > container.clientHeight ? relativeTop : undefined;
    if (!intendsEarlier({ scrollTop, gesture })) return;
    /*
     * 窗口的“已加载行数”取当前消息窗口的上界（行数 = `spans` 的长度，在渲染期算）。
     * 这里用 ref 读最新值，避免把这个 effect 变成每条消息都重建。
     */
    const loadedRows = loadedRowsRef.current;
    const action = escalateAtTop({ ...windowStateRef.current, loadedRows, initialCommit: false });
    if (action === "none") return;
    /*
     * **`grow` 不受分页状态机管**（2026-12-01 自检修正 D2b）。
     *
     * 现场：130 轮的会话滚到顶、把 14 页全取完之后，`pager` 落成 `exhausted`
     * （服务端确实没有更早的了），但**窗口还锁着 5 行没挂**（`hiddenAbove > 0`）——
     * 于是哨兵还在、`escalateEarlier` 却被 `canRequest(exhausted) === false` 挡住，
     * 那 5 行**永远挂不出来**。实测：DOM 里 user 行停在 125/130，而 `messages` 里是 130。
     *
     * 判据：`grow` 只是把已下载的行挂出来，**不需要网络**，与"还有没有更早的一页"无关；
     * 只有 `load-older` 才该看分页状态。所以先处理 `grow`，再问 `canRequest`。
     */
    if (action === "grow") {
      setWindowState((current) => ({ ...current, windowSize: growWindow(current.windowSize, loadedRows), initialCommit: false }));
      return;
    }
    if (!canRequest(pagerRef.current, now)) return;
    /*
     * action === "load-older"
     *
     * **先问能不能发，再置 loading**（Task 0042 自检修正）。
     * 旧顺序是 `setPager(loading)` → `loadOlder()`，而后者在"没有游标"时直接 return，
     * 于是哨兵永久停在「正在取更早的消息…」（`frontend/code.md` 2.33 的"没有出口的等待"）。
     * 实测现场：40 轮 / hasOlder=false 的会话，滚到顶之后哨兵一直是 loading。
     * 真的无页可取了 → 落一个**终止态**（"已经到最早一条了"），而不是空白或转圈。
     */
    const aid = agentIdRef.current;
    const sid = current.current;
    if (aid === undefined || sid === undefined) return;
    if (!canLoadOlder({ hasOlder: hasOlderRef.current, cursor: olderCursorRef.current })) {
      setPager((phase) => (phase.status === "idle" ? exhaustedNow() : phase));
      return;
    }
    setPager((phase) => startRequest(phase, now));
    void loadOlder(aid, sid);
  }, []);

  useEffect(() => {
    const sentinel = loadEarlierRef.current;
    const container = scrollRef.current;
    if (sentinel === null || container === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting !== true) return;
      escalateEarlier(false);
    }, { root: container, threshold: 0 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [escalateEarlier, windowState.windowSize, messages.length, sessionId, hasOlderMessages, agent?.id]);

  /**
   * 意图触发（Task 0042 · P3-c）：滚轮向上 / 向上键 / 向下拖。
   *
   * 为什么必须有：`01a21597` 折叠态只有 577px 可滚，而整轮折成一张过程条的会话
   * 可能**完全不能滚** —— 那时哨兵永远不进视口，更早的历史就永远取不到。
   */
  useEffect(() => {
    const container = scrollRef.current;
    if (container === null) return;
    const onWheel = (event: WheelEvent) => { if (event.deltaY < 0) escalateEarlier(true); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowUp" || event.key === "Home" || event.key === "PageUp") escalateEarlier(true);
    };
    let touchStartY: number | undefined;
    const onTouchStart = (event: TouchEvent) => { touchStartY = event.touches[0]?.clientY; };
    const onTouchMove = (event: TouchEvent) => {
      const current = event.touches[0]?.clientY;
      // 手指往下拖 = 内容往上走 = 想看更早的
      if (touchStartY !== undefined && current !== undefined && current > touchStartY) escalateEarlier(true);
    };
    container.addEventListener("wheel", onWheel, { passive: true });
    container.addEventListener("keydown", onKeyDown);
    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: true });
    return () => {
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("keydown", onKeyDown);
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
    };
  }, [escalateEarlier]);

  /**
   * 窗口/页变化后**保持阅读位置**（Task 0042 · P3-b 起；2026-12-02 改写实现；0044 重写补偿写入）。
   *
   * 用 `useLayoutEffect`：必须在浏览器绘制前写完 `scrollTop`，否则用户会看到一帧错位。
   *
   * 实现从"锚点行"改成"**scrollHeight 增量**"：锚点在用户持续滚动时会过期
   * （实测记于 28414、用时已 56482，差 2.8 万 px → 补偿量差一屏 → 用户看到往回跳）。
   *
   * ## 0044 的两个修正（0043 探针定位：上翻历史被拽回底部）
   *
   * - **R1 写入不得超上限**：grew 里可能混有「尚未挂进 DOM 的窗口行高」与「行内容渐进增高」
   *   （图片/高亮/流式测量，ResizeObserver 异步），全额 `scrollTop += grew` 会被浏览器
   *   clamp 到上限 = **贴回底部**（探针：28149→37413 而当时上限 31595，5/5 次拽回同形）。
   *   补偿目标 `min(scrollTop + grew, ceiling)`，超出部分**不补偿**。
   * - **R2 compensated 记实际位移且能回落**：只记 `applied`（实际生效的位移）而不是声称的 grew，
   *   否则 clamp 虚增让 `relativeTop = scrollTop - compensated` 恒为 0，上滑永远触发 grow；
   *   上方行回收/内容变矮（grew < 0）时视口跟随上移、补偿同步回落。
   *   贴底的人仍交给 followTail 那个 effect。
   */
  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (container === null) return;
    const previous = lastScrollHeight.current;
    const currentHeight = container.scrollHeight;
    lastScrollHeight.current = currentHeight;
    if (previous === undefined) return;      // 首次渲染不补偿（否则会凭空跳一下）
    const grew = currentHeight - previous;
    if (grew > 0) {
      if (followTail.current) return;        // 贴底交给 followTail
      /*
       * R1：grew 只有在「全部增量都在视口上方」时才能全额补偿——上方挂 X，上限同步 +X，
       * `scrollTop + X ≤ 新上限` 数学上恒成立，永不超。
       * 目标一旦超上限，说明 grew 混入了「不在视口上方」的成分（尚未挂进 DOM 的窗口行 /
       * 行内容渐进增高 / 下方变化）——无法安全分离，**整笔不补偿**：
       * 宁可让内容跳一下，也不把人 clamp 到底部边缘再被 followTail 钉死
       * （0044 首版用 min 补到上限，实测落点离底 ≤900px < 60 阈值 → 依然被置真钉死，拽回没归零）。
       */
      const ceiling = Math.max(0, currentHeight - container.clientHeight);
      if (container.scrollTop + grew > ceiling) return;
      container.scrollTop += grew;
      compensated.current += grew;           // 全额生效，补偿量 = 实际位移（R2）
      return;
    }
    if (grew < 0) {
      // R2：上方行被回收/内容变矮 → 视口上方少了 |grew|，视口必须跟随上移（否则视觉向下跳），
      // 补偿量同步回落。贴底的人交给 followTail。
      if (followTail.current) return;
      const target = Math.max(0, container.scrollTop + grew);   // grew 为负
      const applied = target - container.scrollTop;
      if (applied < 0) {
        container.scrollTop = target;
        compensated.current += applied;
      }
    }
  }, [windowState.windowSize, messages.length]);

  /**
   * 运行耗时的本地心跳（任务 0005）：每秒让"在跑多久"重算一次。
   * 只在**真有会话在跑**时才启动 —— 空闲页面上不该有每秒的 setState。
   */
  useEffect(() => {
    const anyRunning = groups.some((group) => group.sessions.some((item) => item.activity.state === "running"));
    if (!anyRunning) return;
    const timer = window.setInterval(() => setElapsedTick((n) => n + 1), ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, [groups]);

  async function refreshAgentDefaultModel(id: string) {
    const response = await fetch(`/api/agents/${id}/config`).catch(() => undefined);
    const data = response?.ok === true
      ? await response.json().catch(() => ({})) as {
        config?: { defaultProvider?: string; defaultModel?: string } | null;
        effective?: { defaultProvider?: string; defaultModel?: string; thinkingLevel?: string } | null;
      }
      : {};
    if (ctx.current.agentId !== id) return;
    // 有效默认：后端已按 Agent 配置 → 系统 settings → 模型清单第一项裁决；
    // 个人配置为空的**新 Agent** 也要显示系统/清单默认，不能再只读 config。
    const effective = data.effective;
    const config = data.config;
    const source = effective ?? config;
    setAgentDefaultModel(
      source?.defaultProvider !== undefined && source.defaultModel !== undefined
        ? { provider: source.defaultProvider, id: source.defaultModel }
        : undefined,
    );
    // 档位与模型同源显示：无会话时它表示"新会话将用哪个档位"，不是编造的值（后端给的就是 Pi 的解析结果）
    setAgentDefaultThinking(typeof effective?.thinkingLevel === "string" ? effective.thinkingLevel : undefined);
  }

  function pickLatest(list: SessionItem[]): SessionItem | undefined {
    return [...list].sort((a, b) => (a.time.lastActivityAt < b.time.lastActivityAt ? 1 : -1))[0];
  }

  /** 归档助手 = 从列表移除（数据全留）；当前选中的被删时回落到第一个。 */
  async function removeAgent(item: Agent) {
    const response = await fetch(`/api/agents/${item.id}`, { method: "DELETE" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}) as { error?: { message?: string } });
      toast(body.error?.message ?? "删除失败", "error");
      return;
    }
    const next = agents.filter((entry) => entry.id !== item.id);
    setAgents(next);
    toast(`已归档「${item.name}」（会话与记录全部保留，可恢复）`);
    if (agent?.id === item.id && next[0] !== undefined) await selectAgent(next[0]);
  }

  /** 换会话与开草稿共用的清理：流、历史、状态条、busy 归零；消息清空；**输入上下文一并换新**
   *  （评论引用/命令面板是"这一轮"的暂存，切走即清——规范 2.12；附件不清：按会话缓存，切回仍在）。
   *  `current` / `sessionId` 由调用方设置——两者必须同步生效，异步结果据此判断“是否已切走”（C120）。 */
  function resetChatState() {
    setHistory(undefined);
    setWindowState(resetWindow());        // P3-a：窗口按会话重置（新会话不继承旧预算）
    compensated.current = 0;              // 补偿量按会话归零（Task 0046）
    lastScrollHeight.current = undefined;
    setPager(resetPager());               // P3-c：分页状态机归零（不继承上一个会话的 exhausted）
    streamRef.current = createStreamState();
    setPhase("waiting");
    setRetry(undefined);
    setRetriedTimes(undefined);   // 换会话/开草稿：上一轮的重试次数不再适用于新会话
    setCompaction(IDLE_COMPACTION);   // 压缩状态也是**会话级**（frontend/code.md 2.12）：切走即清，不把 A 的失败带到 B
    setTurnStatus(undefined);
    setActiveTool(undefined);
    activeTurnIdRef.current = null;
    busySessionRef.current = undefined;
    busyRef.current = false;
    streaming.current = false;
    selfSentRef.current = undefined;   // 会话作用域（规范 2.12）：切走即清，上一条会话的发送标记不带入新会话
    setBusy(false);
    setMessages([]);
    setMeta(undefined);
    setMessagesLoading(false);           // 上一份"消息在路上"的结论对新会话不成立（Task 0019）
    setCommentRefs([]);                  // 评论引用来自旧会话的检视上下文，切走即清（Task 0019）
    commentRefsRef.current = [];
    setRailTicks([]);                    // 刻度按会话存（Task 0020）：切走即清，不让上一条会话的竖条留一帧
    // 命令面板由 `views/Composer.tsx` 在 `draftKey` 变化时清（Task 0043 搬走；Task 0019 的教训不变）
    /*
     * 分页状态必须一起复位（Task 0042 · P1-c）。
     *
     * 漏了它的现场（实测）：从长会话点「在 lifeos 新建会话」→ 草稿态页面上仍挂着
     * 「加载更早的消息…」哨兵，而 `olderCursorRef` 还指向**上一个会话**的游标 ——
     * 点下去会把别人的历史拼进来（而且请求本身是错的：跨会话用游标）。
     * 同理 `hasOlderMessages` 不复位，下一条新会话会被“这个会话还有更早”的旧结论污染。
     */
    setHasOlderMessages(false);
    olderCursorRef.current = undefined;
    loadingOlderRef.current = false;     // 在飞的翻页请求已与新会话无关（它的结果会被 `current.current` 守卫挡掉）
  }

  async function openSession(a: Agent, sid: string, scope?: ProjectScope) {
    // 打开任何会话 = 离开房间列表（第 2 列切回会话视图）；房间模式的入口不会被"自动"留在身后。
    setRoomsMode(false);
    if (!isOwner) {
      /*
       * B2：访客**不能**走访主的会话详情端点（`GET /api/agents/.../sessions/:id`）。
       * 这里只把"当前会话"指过去（左栏选中态正确）；消息区在 B3 用 guest 端点接。
       *
       * 0040（F3 修，既存洞）：打开会话 = 离开房间——旧模型只 setSessionId 不清房态，
       * 房间视图还盖在上面，点左栏会话"回不去"。清 activeRoomId 后会话可见；
       * 房间入口（guest-open-room / 对话区房钮）随时可回。
       */
      setActiveRoomId(undefined);
      setAgent(a);
      ctx.current = { agentId: a.id };
      guestFocusRef.current = { agentId: a.id, sessionId: sid };
      setSessionId(sid);
      setMessages([]);
      setMeta(undefined);
      setResolving(false);
      // 打开会话即报焦点：服务端据此把这条会话的 delta/tool 细节事件投到这个连接（与主人同一时机）。
      sendFocus();
      return;
    }
    trail("open-session");
    resetChatState();
    setTailError(undefined);              // 切会话：旧会话的失败残留不带到新会话
    setSessionId(sid);
    /*
     * 有缓存就不显示骨架（B1 的收益就在这里）：否则"先用缓存渲染"会被骨架盖住，
     * 用户看到的仍然是"加载中"。`resetChatState` 刚把 messages 清空，
     * 缓存里那份马上填回去（同一个 tick 内），所以中间不会闪空态。
     *
     * 加载态标志用 main 的 `messagesLoading`（Task 0019 把它统一进 `chatSurfaceOf`，
     * 取代了 0016 另起的 `sessionLoading`）—— 合并时只留一套，避免同一事实两处各判一次。
     */
    setLoadFailure(undefined);            // 切会话：上一个会话的失败结论不带到新会话（Task 0028 · P2）
    const hasCache = messageCache.current.get(a.id, sid) !== undefined;
    setMessagesLoading(!hasCache);
    current.current = sid;                 // 同步生效：下面的异步结果据此判断"是否已切走"（C120）
    sessionOwnerIdRef.current = a.id;      // 所有者（跨 Agent 子行不是当前 agent；重试/重载走它）
    let data: Awaited<ReturnType<typeof loadMessages>>;
    try {
      data = await loadMessages(a.id, sid, scope);
    } finally {
      // 只在仍然停在这个会话时才关：切走后新会话自己有它的加载周期（C120 同款守卫）
      if (current.current === sid) setMessagesLoading(false);
    }
    // 刻度列表（Task 0020）：整会话一份，与会话详情并行取；失败只是竖条不出现，不阻塞会话
    if (current.current === sid) void loadRailTicks(a.id, sid);
    /*
     * 排队区（E 阶段）：**打开会话就要取一次**，不能只靠 `queue_changed`。
     * 队列是落盘的（E-3 刷新后仍在），而事件只在"变化时"推 —— 刷新页面后没人会推，
     * 只订阅事件的界面会永远显示空队列。
     */
    if (current.current === sid) void loadQueue(a.id, sid);
    // 切回来时这一轮可能还在跑：必须恢复生成态，否则下一条会被当成"新回合"（C120）
    if (current.current === sid && data?.meta?.running === true) {
      busyRef.current = true;
      busySessionRef.current = sid;
      setBusy(true);
      setTurnStep(3);
      lastEventAtRef.current = Date.now();
      streaming.current = data.messages.length > 0 && data.messages[data.messages.length - 1]?.role === "assistant";
    } else if (current.current === sid) {
      setRunFacts((f) => settleStopped(f, sid, Date.now()));   // 服务端说不在跑：清掉可能残留的运行点
      // 最近一轮若是被中断（lost）：状态条给出原因，而不是只剩一个"重新发送"按钮（任务 0006）
      // Task 0007：提示与按钮同源——`turnNoticeOf()` 与 `resendPlan()` 向 `turnOutcomeOf()` 问同一个问题；
      // 此处服务端已说不在跑（上面 running 分支进不来），所以 busy=false，提示提按钮时按钮一定在。
      /*
       * 对账端点也加闸（Task 0028 · P2）：它决定"上一轮是完成还是被中断"的文案。
       * 失败不阻塞会话打开（用户已经在看内容了），但**必须留一条 warn**——
       * 以前这里的 `.catch(() => undefined)` 是典型静默失败（`specs/code/backend/code.md` 2.9）。
       */
      void (async () => {
        const result = await fetchJsonWithTimeout<{ turn?: { state: string } | null }>(
          `/api/agents/${a.id}/sessions/${sid}/turns/last`,
          RECONCILE_TIMEOUT_MS,
          "turns-last",
        );
        if (current.current !== sid) return;
        if (!result.ok) {
          logger.warn("run", "对账失败（不影响会话内容显示）", failureLogOf(result.failure));
          return;
        }
        /*
         * 对账端点回的是**最近一轮**的结局，且此处服务端已说不在跑（上面的 running 分支进不来），
         * 所以 busy=false：提示与「重新发送」按钮同时在场或同时不在。
         */
        const notice = turnNoticeOf({ outcome: outcomeOfTurn(result.value.turn), busy: false });
        if (notice !== undefined) setTurnStatus(notice);
      })();
    }
    // 打开会话也要保证“有效默认”已加载：顶部在非覆盖分支显示它。
    // human 会话（0038）：没有模型可加载——反而要**清掉**上一个 AI 的默认值，防头部串味。
    if ((a.kind ?? "ai") === "human") setAgentDefaultModel(undefined);
    else void refreshAgentDefaultModel(a.id);
    /*
     * 返回取到的数据（`undefined` = 失败）：切助手时据此判断"早开的这条是不是真的拿到了"，
     * 决定要不要回落到列表里的最新会话（Task 0006）。既有调用方忽略返回值，行为不变。
     */
    return data;
  }

  /*
   * 点左栏「用户」行（0038 · T4a）：打开 owner 本人（human 实体）的会话。
   * 与 selectAgent 的区别：human 没有 projects——第 2 列合成一个 workspace 组
   * （`GET /api/agents/:id/sessions` 的行，判据不猜）；无项目语义（selectedProjectId undefined，
   * 发送分支也不读它）；不取默认模型（openSession 对 human 清它，防头部串味）。
   * 无会话 → 草稿态，首条发送时建（sendHumanText 与 AI 的"直接发送=建会话"一致）。
   */
  async function selectHuman(entity: Agent & { kind: "human" }, opts?: { openNewest?: boolean }) {
    setRoomsMode(false);
    if (!isOwner) return;   // 实体名册 owner-only：访客壳取不到 entities，防御性拦一道
    setAgent(entity);
    ctx.current = { agentId: entity.id };
    setAgentDefaultModel(undefined);
    setAgentDefaultThinking(undefined);
    setSelectedProjectId(undefined);
    setSessionId(undefined);
    setMessages([]);
    setMeta(undefined);
    setResolving(false);
    setShowGroups(true);
    setGroupsReady(false);
    /*
     * 0003：人走**与 Agent 完全相同的取数**（`/api/agents/<id>/groups`）——
     * 旧实现只调 `/sessions` 然后手动 `setGroups([workspace])`，于是“点我只看到一个项目”，
     * 而实际上他拥有 8 个项目（空项目也是项目，要渲染成组头）。**前端不造数据**。
     */
    const fetched = await fetchGroups(entity.id);
    const next = applyServerGroups(entity.id, fetched.groups);
    rememberGroups(entity.id, fetched.groups);
    syncSlotsFromRows(entity.id, next);
    setGroups(next);
    setGroupsFailure(fetched.failure);
    setGroupsReady(true);
    // 最新一条直接打开（与启动默认选中同一体验）；无行 → 草稿态。
    const newest = opts?.openNewest === false ? undefined : next
      .flatMap((group) => group.sessions)
      .sort((a, b) =>
        (b.time?.lastMessageAt ?? b.time?.createdAt ?? "").localeCompare(a.time?.lastMessageAt ?? a.time?.createdAt ?? ""))[0];
    if (newest !== undefined) void openSession(entity, newest.sessionId);
  }

  async function selectAgent(a: Agent) {
    // 切助手 = 离开房间模式（助手行与房间入口是同一列里的两个选择，选中态互斥）。
    setRoomsMode(false);
    if (!isOwner) {
      // B2：访客的"切助手"不走 `/groups`（主人端点），直接用已取到的 guest 分组。
      setAgent(a);
      ctx.current = { agentId: a.id };
      guestFocusRef.current = { ...guestFocusRef.current, agentId: a.id };
      sendFocus();
      setSessionId(undefined);
      setMessages([]);
      setResolving(false);
      const groups = guestGroupsRef.current[a.id] ?? [];
      setGroups(groups);
      setSelectedProjectId(groups[0]?.project.id);
      setShowGroups(true);
      return;
    }
    /*
     * 切助手 = 一次新的会话解析（Task 0019）：列表要重取，之后还要挑这个助手的默认/最近会话。
     * 这段期间不写"没有会话"的结论 —— 实测（列表接口慢 500ms）改前会先画
     * 「发一条消息开始对话」，1.2 秒后消息填进来，同一个位置换了两次说法。
     * 收尾在函数末尾（成功与异常都要收，否则聊天区会永久停在骨架）。
     */
    setResolving(true);
    setAgent(a);
    ctx.current = { agentId: a.id };
    /*
     * P1（Task 0006）：列表请求**一开始就发**，后面不再拿它当"能否打开上次会话"的前置。
     *
     * 实测（2026-12-09）：公网 `/groups` TTFB 0.77–2.44 s（49,845B）。改之前它 `await` 在
     * `openSession` 之前 —— 缓存里的上次会话明明可以立刻画，却要等整份列表。
     * 与 T1 首屏（三个请求并行）同一模式，只是没应用到"切助手"这条最常用的路径。
     */
    const groupsPromise = fetchGroups(a.id);
    // 通知中心（E2）：切助手就取一次（落盘的，不能只靠事件）
    void loadNotices(a.id);
    current.current = undefined;
    activeTurnIdRef.current = null;
    busySessionRef.current = undefined;
    busyRef.current = false;
    streaming.current = false;
    selfSentRef.current = undefined;   // 切助手即清（会话作用域）
    setBusy(false);
    setSessionId(undefined);
    setMessages([]);
    /*
     * 切助手零闪烁（2026-11-29）：先同步读"上次会话 + 它的缓存"。
     * 缓存命中 → 立刻把消息填回去、不立骨架；命中判断不再等 fetchGroups（实测 coder 175ms）。
     * `readLast` / `messageCache.get` 都是同步的，可在清空后同一 tick 内填回。
     */
    const rememberedEarly = readLast(lastSessionKey(a.id));
    const cachedEarly = rememberedEarly !== undefined ? messageCache.current.get(a.id, rememberedEarly) : undefined;
    const switchSurface = switchSurfaceOf({
      cachedMessageCount: cachedEarly?.messages.length,
      hasCachedMeta: cachedEarly?.meta !== undefined,
    });
    setMeta(undefined);
    if (switchSurface === "content" && cachedEarly !== undefined && rememberedEarly !== undefined) {
      // 内容优先：缓存里的消息先画出来，sessionId 一起设上（chatSurfaceOf 判 content，骨架不出现）。
      setSessionId(rememberedEarly);
      setMessages(cachedEarly.messages);
      if (cachedEarly.meta !== undefined) setMeta(cachedEarly.meta as SessionMeta);
      followTail.current = true;
      setAtBottom(true);
    }
    setAgentDefaultModel(undefined);
    setShowGroups(true);
    /*
     * 缓存命中时上面已把消息填回（switchSurface==="content"），这里不再立骨架。
     * 未命中才顶骨架覆盖 fetchGroups + openSession 那段（2026-11-17 P1-S1 的语义不变）。
     */
    setMessagesLoading(switchSurface !== "content");
    void refreshAgentDefaultModel(a.id);
    // S5 缓存优先：先用上次的列表渲染（零白屏），API 回来立刻覆盖
    const cached = readGroupsCache(a.id);
    if (cached !== undefined) setGroups(cached);
    else void tailStore.readGroups(a.id).then((snapshot) => {
      // IndexedDB 兜底（T2）：只在列表还空的时候补一帧，绝不盖住已有的缓存/服务端结果
      // 过期结果丢弃（Task 0006）：读 IDB 的这段时间用户可能已切走
      if (ctx.current.agentId !== a.id) return;
      if (snapshot !== undefined) setGroups((previous) => (previous.length > 0 ? previous : (snapshot as Group[])));
    });
    // 切 Agent = 会话列的"已确认"作废：新 Agent 的列表还没回来（Task 0019）。
    // 缓存有内容就先画缓存（listSurfaceOf 内容优先），没有就画骨架——两种都不会撒谎。
    setGroupsReady(false);
    /*
     * P1（Task 0006）：**有"上次会话"就现在开，不等 `/groups`**。
     *
     * `openSession` 自己就是缓存优先的（内存 → IndexedDB → 网络后台刷新），所以这里发出后：
     * - 内存缓存命中：同一 tick 就把消息填回（上面的 `cachedEarly` 已经画过一次，`openSession`
     *   的 `resetChatState` 后 `loadMessages` 会从同一份缓存再填回，不会闪空）；
     * - 只有 IndexedDB 尾窗（刷新后的常见情形）：1–5 ms 内画出上次内容，网络照常后台对账。
     * 两种情况都不再有"等整份 `/groups`（TTFB 0.77–2.44 s）"这道门。
     *
     * `projectId` 传三态里的 `null`（明确不知道）或从缓存列表里查到的项目：
     * 不能用 `selectedProjectRef`（这还是上一个助手的项目），见 `ProjectScope` 的注释。
     */
    const cachedProjectId = rememberedEarly === undefined
      ? undefined
      : cached?.find((group) => group.sessions.some((item) => item.sessionId === rememberedEarly))?.project.id;
    if (cachedProjectId !== undefined) setSelectedProjectId(cachedProjectId);
    const earlyOpen = rememberedEarly === undefined
      ? undefined
      : openSession(a, rememberedEarly, cachedProjectId ?? null).catch((error) => {
          logger.warn("load", "切换助手：上次会话早开失败", { detail: String(error) });
        });
    const fetched = await groupsPromise;
    /*
     * 过期结果守卫（Task 0006）：等列表的这段时间（公网可能 2 s）用户可能又切了助手。
     * 不守卫就会把旧 Agent 的列表 / 项目 / 打开结论写到新 Agent 的界面上。
     */
    if (ctx.current.agentId !== a.id) return;
    // 空结果 + 有缓存 = 接口失败（或真没项目，但那时缓存也该是空）：保留缓存不覆盖
    const next = fetched.groups.length === 0 && cached !== undefined ? cached : fetched.groups;
    if (fetched.groups.length > 0) rememberGroups(a.id, next);
    if (fetched.failure !== undefined) setGroupsFailure(fetched.failure);
    // 落地过 `applyServerGroups`：乐观插入的行（若是本 Agent 的）不会被这次列表抹掉
    const applied = applyServerGroups(a.id, next);
    setGroupsReady(true);
    const remembered = rememberedEarly;
    const owner = applied.find((group) => group.sessions.some((item) => item.sessionId === remembered));
    /*
     * 落点项目的优先级（2026-11-17 微调）：**有会话的项目**优先于"默认项目"。
     *
     * 为什么：默认项目（workspace）常常是空的，而用户点助手的心智是"接着聊"
     * （`mobile.md` §2："聊天（默认上次会话）"）。先按默认项目开会落到空态
     * "发一条消息开始对话"，与他点进来的期待相反。
     * 实测：Architect 的 workspace 0 条、lifeos 4 条 —— 旧顺序落到 workspace（空态）。
     */
    const home = owner
      ?? applied.find((group) => group.sessions.length > 0)
      ?? applied.find((group) => group.project.isDefault)
      ?? applied[0];
    /*
     * 早开是否“站得住”：列表里有这一行，且属主是本 Agent（跨 Agent 子行不算）。
     * 只有列表**权威地**说它不存在/不属本 Agent、**且**早开真的失败了（`undefined`）时，
     * 才回落到最新一条（保持旧行为：旧版本把外来会话记在当前 Agent 键下时也能自愈）。
     * 早开成功但列表缺行（服务端还没索引）→ 保留已画内容（01-background：不要拿列表推翻事实）。
     */
    const earlyRememberedValid = remembered !== undefined
      && applied.some((group) => group.sessions.some((row) => row.sessionId === remembered && (rowAgentIdOf(row) ?? a.id) === a.id));
    const earlyData = earlyOpen !== undefined ? await earlyOpen : undefined;
    const earlyInvalid = earlyOpen !== undefined && earlyData === undefined && fetched.failure === undefined && !earlyRememberedValid;
    /*
     * 早开时**不要**因为"列表里找不到它"就把项目改到别处（Task 0006）：会话已经开着，
     * 列表缺行可能是服务端还没索引（乐观插入/刚建的新会话）——把项目切到另一个会让人以为走错了地方。
     * 列表里能找到行（owner）时，按服务端事实校正项目归属。
     */
    if (earlyOpen === undefined || owner !== undefined || earlyInvalid) setSelectedProjectId(home?.project.id);
    /*
     * 点助手 = **切助手 + 打开上次的会话**（`mobile.md` §2 的 IM 模型："聊天（默认上次会话）"）。
     *
     * 但**不阻塞抽屉切级**：`mobile-nav.tsx` 的 `onClick` 改成不等这一整个 promise
     * （改之前它 `await` 到"projects + 每个项目的 sessions + 那个会话的消息"全部回来才切级，
     * 实测 2850 ms 抽屉一动不动 = "点了没反应"）。
     *
     * 现在两个动作同时发：抽屉**下一帧**就切到项目级；这里在后台继续加载。
     * 加载期间聊天区由 `sessionLoading` 顶骨架（P1-S1），不会显示"对话是空的"。
     */
    /*
     * “点助手 = 接着聊” 必须用**行属主**打开（Task 0006 · reviewer P1，第 1 处）：
     * `pickLatest` 按 lastActivityAt 取最新，而列表现在含跨 Agent 子行 ——
     * **刚派活的子会话恰恰是最新一条**，用当前 Agent 打开直接 404。
     *
     * `remembered` 也要先验归：旧版本可能把外来会话记在当前 Agent 的键下（修复前的写入就是错的），
     * 那种值要么在列表里找不到行、要么行属主不是本 Agent → 当成没有，回落最新一条。
     */
    const homeRows = home?.sessions ?? [];
    const rememberedRow = remembered !== undefined ? homeRows.find((row) => row.sessionId === remembered) : undefined;
    const rememberedOwned = rememberedRow !== undefined && (rowAgentIdOf(rememberedRow) ?? a.id) === a.id ? rememberedRow : undefined;
    const targetRow = rememberedOwned ?? pickLatest(homeRows);
    const target = targetRow?.sessionId;
    /*
     * 收尾要分两步：`openSession` 返回时消息已经到手，但 `setMessages` 是本轮末尾才生效 ——
     * 若在 `openSession` 之后才清 `resolving`，渲染顺序保证内容先落地、结论不空转；
     * 反过来（先清后 open）会闪一帧「发一条消息开始对话」。所以等 openSession 结束再清。
     *
     * 没有可打开的目标时也要收掉加载态（0016 · P1-S1 的那半条仍然成立）：
     * 否则聊天区会永久停在骨架。
     */
    try {
      if (earlyOpen === undefined) {
        if (target !== undefined) await openSession(agentFor(rowAgentIdOf(targetRow)) ?? a, target);
        else setMessagesLoading(false);
      } else if (earlyInvalid && target !== undefined && target !== remembered) {
        /*
         * 列表权威地说"这条不在了 / 不属本 Agent"（旧版本把外来会话记错键就是这一类），
         * 而早开也确实失败了：回落到列表里的最新一条 —— 不能让用户停在一个打不开的错误页上。
         */
        await openSession(agentFor(rowAgentIdOf(targetRow)) ?? a, target);
      } else {
        /*
         * P1 已经开着这条会话（内容可能早已画出来）：只等它收尾，**不再 openSession**。
         * 再开一次就是重复网络请求 + `resetChatState` 把已画内容清掉重填（验收句：不重复打开）。
         * 早开成功但列表缺行时也走这里：保留已画内容直到用户离开（01-background 不变）。
         */
        await earlyOpen;
      }
    } finally {
      // 过期调用不得收掉新助手的加载态（Task 0006：等列表期间用户可能已切走）
      if (ctx.current.agentId === a.id) setResolving(false);
    }
  }

  /**
   * 选项目 = **只切项目**（Task 0016 · P1-S2，用户 2026-11-16 拍板"桌面同改"）。
   *
   * 改之前它末尾还有 `openSession(pickLatest(...))`——点项目顺手打开该项目最新会话。
   * 代价实测（`evidence/perf-levels.mjs`）：手机上点项目行 **1711 ms**、4 条长任务 / 1497 ms，
   * 而且这 1.4 秒里屏幕显示"发一条消息开始对话"（用户会以为对话丢了）。
   *
   * 语义上也本该分开：`specs/frontend-mobile/mobile.md` §2 的模型 B 是四屏
   * （消息流 → 聊天 → 详情 → 项目），项目与会话是两个屏，不是一个动作。
   * 参考项目同样分离：LobeHub `src/routes/(mobile)/page` 与 `/chat` 是两套页面。
   *
   * 保持不变的是**清理语义**（清历史/会话/meta + 刷新默认模型）——
   * 那是"离开上一个上下文"的代价，与会话加载无关，不需要等网络。
   */
  function selectProject(project: Project): void {
    if (agent === undefined) return;
    setHistory(undefined);
    setSelectedProjectId(project.id);
    setShowGroups(true);
    setSessionId(undefined);
    current.current = undefined;          // 同步失效：在途的 openSession 结果不得写回
    setMessagesLoading(false);           // 目标是无会话的项目级，不是加载中
    resetChatState();
    void refreshAgentDefaultModel(agent.id);
  }

  /**
   * 重取会话列表。
   *
   * **同时校正状态机**（2026-11-08 修）：`sessionSlots` 是数字的唯一事实源，
   * 但它只由「快照重建」和「row 补丁」维护 —— 一旦某条补丁发早了/发漏了，
   * 数字就会永久错位（用户实测：绿色 1 挂着但行上没有绿点，因为补丁说未读、
   * 重取之后行的绿点没了，而槽位没人减）。
   *
   * 修法：重取回来的每一行**就是服务端此刻的真相**，用它覆盖槽位。
   * 这样任何"补丁与事实不一致"都会被下一次重取自愈，不需要再补一堆对称的减一。
   */
  /**
   * 用**列表行**校正 `sessionSlots`（Task 0017 · todo #2）。
   *
   * 为什么单独抽：`sessionSlots` 是徽标数字的唯一事实源，原来只有两条维护路径
   * —— SSE **快照重建**（`onStreamSnapshot`）与 `row` 补丁。**首次加载**走
   * `fetchGroups` + `setGroups`，**不播种 slots** → 冷启动时列表里已有 running/unread
   * 的会话不出数字，要等一次补丁或重连才有（`ui-contract` 的「P1·1.5 聚合数量」21 项红的根因，
   * P0 已查清）。
   *
   * 语义（与 `reloadGroups` 原来的那段完全一致）：
   * - 行说它有某种状态 → 槽位记上（覆盖旧的）；
   * - 行说它没有状态了 → 槽位删掉（这正是"绿点消失但数字还在"的修复点）；
   * - 没变化就不改（避免无意义重渲染）。
   */
  function syncSlotsFromRows(agentId: string, next: readonly Group[]): void {
    setSessionSlots((previous) => {
      let changed = false;
      const slots = new Map(previous);
      for (const group of next) {
        for (const item of group.sessions) {
          // 行的四态 → 槽位：与 `rowActivityOf()` 同源的一份映射（`api/session-slots.ts`）
          const want = slotOfActivity(item.activity);
          const current = slots.get(item.sessionId);
          if (want === undefined) {
            if (current === undefined) continue;
            // 行说这条没有状态了 → 槽位也不该有（这正是"绿点消失但数字还在"的修复点）
            slots.delete(item.sessionId);
            changed = true;
            continue;
          }
          const effectiveProject = group.project.id;
          if (current !== undefined && current.slot === want && current.agentId === agentId && current.projectId === effectiveProject) continue;
          slots.set(item.sessionId, { agentId, projectId: group.project.id, slot: want });
          changed = true;
        }
      }
      return changed ? slots : previous;
    });
  }

  async function reloadGroups() {
    const id = ctx.current.agentId;
    if (id === undefined) return undefined;
    const fetched = await fetchGroups(id);
    const next = fetched.groups;
    rememberGroups(id, next);
    const applied = applyServerGroups(id, next);
    syncSlotsFromRows(id, applied);
    setGroupsFailure(fetched.failure);
    return applied;
  }

  /** 进入房间模式：展开第 2 列并让列表取一次（重复点 = 刷新）。 */
  function openRooms() {
    setRoomsMode(true);
    setShowGroups(true);
    setRoomsReloadToken((token) => token + 1);
  }

  /** 记下列表里每个会话属于哪个 Agent（Agent 级注意点用）。 */
  function rememberGroups(agentId: string, next: Group[]): void {
    setRunFacts((f) => rememberMeta(f, next.flatMap((group) => group.sessions.map((item) => ({ sessionId: item.sessionId, agentId, projectId: group.project.id })))));
    // 缓存（S5：刷新时先渲染缓存，API 回来再覆盖）——键带 agentId，跨 Agent 不串
    try { localStorage.setItem(`lifeos.groups.${agentId}`, JSON.stringify(next)); } catch { /* 隐私模式 */ }
    /*
     * IndexedDB 镜像（T2）：localStorage 是首帧同步主路径（已是现状），但它在隐私模式/配额满时
     * 会静默失败。镜像一份到 IDB，**只在 localStorage 读不到时**作为异步兜底（读优先级写死在
     * `readGroupsCache` → `tailStore.readGroups` 两处，页面不另判）。
     */
    void tailStore.writeGroups({ agentId, schemaVersion: TAIL_SCHEMA_VERSION, at: Date.now(), groups: next.map((group) => group) });
  }

  /** 读缓存（S5）：只在切 Agent 的第一时间用，API 回来后必然覆盖。 */
  function readGroupsCache(agentId: string): Group[] | undefined {
    try {
      const raw = localStorage.getItem(`lifeos.groups.${agentId}`);
      if (raw === null) return undefined;
      const parsed = JSON.parse(raw) as Group[];
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
    } catch { return undefined; }
  }

  /**
   * 回前台 / 上网 / WS 重连时**对账一次**（T2 · P6）。
   *
   * 为什么不是定时轮询：服务端有事实，但"什么时候变"由用户的回前台/网络变化触发；
   * 每 30 s 那一条（`/api/runtime`）管的是运行态，两条各管各的，不合并、不新增第三条。
   *
   * 三条去重：
   * - 页面不可见不做（后台标签页的请求只会抢连接）；
   * - 1.2 s 内只对一次（visibility + online + 重连快照常常同时到达）；
   * - 当前会话**正在跑**时不动消息（流事件负责它），只刷列表。
   */
  function revalidateNow(reason: string): void {
    if (document.visibilityState !== "visible") return;
    const now = Date.now();
    if (now - lastRevalidateAt.current < REVALIDATE_MIN_INTERVAL_MS) return;
    lastRevalidateAt.current = now;
    const aid = ctx.current.agentId;
    const sid = current.current;
    logger.info("load", "revalidate", { reason, agentId: aid, sessionId: sid });
    /*
     * 访客（W9）：对账**不许**走主人端点——`/groups`、`/api/agents/.../messages`、`/api/logs`
     * 对访客都是 403（C2 默认拒绝），切回标签页就会看到"加载失败：请求被拒绝"。
     * 访客的对账路径 = 重新拉一次自己的 workspace（左栏），并让对话区重拉自己的消息。
     */
    if (!isOwner) {
      const focus = guestFocusRef.current;
      if (focus.sessionId !== undefined) setGuestRefreshKey((key) => key + 1);
      void refreshGuestWorkspace();
      return;
    }
    if (aid !== undefined && sid !== undefined && !busyRef.current) void loadMessages(aid, sid, undefined, { refresh: true });
    if (aid !== undefined) void reloadGroups();
  }

  // —— 全局事件流（任务 0007）——
  // 一条连接承载所有 Agent：回合级事件（turn/done/error/agents_changed）发给所有连接，细节事件只给焦点。
  // 分流规则在 event-router.ts（纯函数，有测试）；这里只执行动作。
  // 处理函数每次渲染都换新（读到最新的 agent/会话/列表），由 ref 转发——EventSource 全局只建一次。
  // 被动订阅者（右侧"与其他 Agent 对话"面板要自己挑属于对端会话的事件）。
  // 复用同一条 SSE 连接：服务端把对端会话加进 focus.watching 后，细节事件本来就会推到这里。
  const liveSubscribers = useRef<Set<(event: unknown) => void>>(new Set());
  /**
   * 访客的实时帧（B1 追加）：**同一个事件通道**，按"自己的会话 id 集合"过滤。
   * B3 的对话区消费这个 store；B1 只负责"连上 + 过滤 + 丢弃别人的帧"。
   */
  const guestLive = useRef(createGuestLiveStore()).current;
  const guestOwnSessions = useRef<Set<string>>(new Set());
  /** 访客左栏数据（按 agentId 分组；B2 由 `loadGuestWorkspace()` 填，切助手时直接取）。 */
  const guestGroupsRef = useRef<Record<string, Group[]>>({});
  /**
   * 访客首屏装配的落定态（Task 0079）：loading = 装配在飞（paint 门挡住整壳，不再画「助手 0」假空态）；
   * ok = 行已就绪；failed = 取数失败（助手列显式错误态 + 重试，与「真的没有助手」可区分）。
   * 修的就是 0078 定位的缺陷：过去 ：4369 的访客分支同步把 ready 置真，装配窗口内被判「empty」。
   */
  const [guestBoot, setGuestBoot] = useState<GuestBoot>("loading");
  /** 访客对话区的重拉键（W9：回前台/上网对账时 +1，GuestConversation 据此重拉自己的消息）。 */
  const [guestRefreshKey, setGuestRefreshKey] = useState(0);
  /*
   * 0020 客侧房间视图：坐标（成员列表取最新一间，R2-125 改按成员判）与当前视图开关分开存 ——
   * 装配可反复同步；视图开关尊重用户的离开（dismissed 只活在本页生命周期，刷新即重置，
   * 所以刷新后仍默认回房间——恢复靠 cookie + 成员判（GET /api/rooms），不靠 localStorage 存 roomId）。
   */
  /**
   * 客侧房间状态（0040 · T6b 多房间收敛）：
   * - `guestRooms`：我所在的全部房间（workspace.rooms 同步，降序 = 最新在前）；
   * - `activeRoomId`：当前进的房间；**undefined = 在会话视图**（取代旧 guestRoomActive + guestRoomDetected 两变量；
   *   旧模型的既存洞：openSession 不清房态 → 点左栏会话"回不去"——F3 修在本文件的 openSession 访客分支）；
   * - `guestRoomDismissed`：1 间房时"用户主动离开不再自动拉回"（刷新即重置）；>1 间用户显式选择，不参与；
   * - `roomSwitcherOpen`：切换器（唯一入口的 Modal 列表；1 间房永远直接进、不经过列表）。
   * 全部置位/清零入口清单见 Task 0040 的 02-design §2。
   */
  const [guestRooms, setGuestRooms] = useState<Array<{ id: string; title: string }>>([]);
  const [activeRoomId, setActiveRoomId] = useState<string>();
  const guestRoomDismissed = useRef(false);
  const [roomSwitcherOpen, setRoomSwitcherOpen] = useState(false);
  /**
   * 会话视图里的「回房间」目标：1 间 = 那间（直接进）；>1 = 「我的房间」（点开切换器）；
   * null = 没房（入口结构性不显示，A4）。id 为空串的假房只用于按钮 label（GuestConversation 只读 title）。
   */
  const guestRoomEntry = guestRooms.length === 0 ? null
    : guestRooms.length === 1 ? guestRooms[0]
    : { id: "", title: "我的房间" };
  const openRoomEntry = () => {
    guestRoomDismissed.current = false;
    if (guestRooms.length === 1) { setActiveRoomId(guestRooms[0].id); return; }
    setRoomSwitcherOpen(true);
  };
  /** 当前活跃房间的坐标（activeRoomId → rooms 反查）；undefined = 不在房间视图。 */
  const activeRoom = guestRooms.find((room) => room.id === activeRoomId);
  /**
   * 0037：房间入口打开的会话随开随带的标题（抽屉点行传 item.title、成员私聊传成员显示名）。
   * 按 sessionId 对上才用：没有清空时机要维护——别的路径开新会话后 sessionId 变了自然不命中。
   */
  const [guestRoomSessionMeta, setGuestRoomSessionMeta] = useState<{ sessionId: string; title?: string }>();
  /*
   * 0035 · E2 断路修复：已登录访客打开**另一张房间链接**时，resolvePrincipal 直挂访客壳、
   * 带「加入」的 GuestPortal 只在未登录时挂载 → 老用户无路可走。修法沿用 0025 的流内横幅
   * （不动 resolvePrincipal 分流、不做 Modal）：URL 是 /g/<code> 且探测出「有我没加入的房」
   * （alreadyMember !== true，后端 0057 权威）→ 顶部横幅「你在打开房间「X」，还没有加入 [加入]」；
   * 点击 POST /api/guest/join → refreshGuestWorkspace（左栏出现房间）→ 自动进房。
   * alreadyMember:true / 非房间码 / 探测失败 / 用户关闭（本页生命周期）→ 都不显示。
   */
  /** 0040（F4）：横幅数据带**全部目标房**（多房码一次 join 全加；文案列房名，不再只取 [0]）。 */
  const [guestJoinData, setGuestJoinData] = useState<{ code: string; rooms: Array<{ id: string; title: string }> }>();
  const [guestJoinBusy, setGuestJoinBusy] = useState(false);
  const [guestJoinError, setGuestJoinError] = useState<string>();
  const [guestJoinDismissed, setGuestJoinDismissed] = useState(false);
  /**
   * 访客对账一次左栏（W9）：只走 guest 端点，主人端点（`/groups` 等）对访客是 403。
   * 与首屏那段同一套应用逻辑：更新助手/分组，保留当前选中的助手与会话。
   */
  // 0035：/g/<code> 探测 → 有未加入的房 → 显示「加入」横幅（只探测一次；失败静默不拦壳）。
  useEffect(() => {
    if (principal.kind !== "guest") return;
    const urlCode = guestCodeFromPath(window.location.pathname);
    if (urlCode === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const probe = await guestAuth.invite(urlCode);
        if (cancelled || probe.alreadyMember === true) return;
        // 0040（F4 修）：码含的**全部房间**进横幅（不再取 [0]——多房码只显示第一间是既存单房假设）。
        const joinRooms = probe.rooms ?? [];
        if (joinRooms.length === 0) return;
        setGuestJoinData({ code: urlCode, rooms: joinRooms });
      } catch { /* 探测失败（码不可用/网络）：不显示横幅，壳照常 */ }
    })();
    return () => { cancelled = true; };
  }, [principal]);

  /**
   * 0035：横幅「加入」→ POST /join → 刷新访客左栏 → 进房。
   * 0040（F4 修 + 多房规则）：refreshGuestWorkspace 扩展为**同步 rooms**；加入后按首进默认规则——
   * 1 间 → 直接进那间；>1 → **开切换器让人选**（多房码一次 join 全加，"那间"没有唯一答案——architect 拍板）。
   */
  const joinGuestRoomFromBanner = useCallback(async () => {
    if (guestJoinData === undefined) return;
    const joinedIds = new Set(guestJoinData.rooms.map((room) => room.id));
    setGuestJoinBusy(true);
    setGuestJoinError(undefined);
    try {
      await guestAuth.join(guestJoinData.code);
      const workspace = await refreshGuestWorkspace();
      const joined = (workspace?.rooms ?? []).filter((room) => joinedIds.has(room.id));
      setGuestJoinData(undefined);
      if (joined.length === 1) {
        guestRoomDismissed.current = false;
        setActiveRoomId(joined[0].id);
      } else {
        setRoomSwitcherOpen(true);
      }
    } catch (cause) {
      setGuestJoinError(guestErrorText(cause));
    } finally {
      setGuestJoinBusy(false);
    }
  }, [guestJoinData]);

  async function refreshGuestWorkspace(): Promise<GuestWorkspace | undefined> {
    try {
      const workspace = await loadGuestWorkspace(principal);
      guestGroupsRef.current = workspace.groupsByAgent;
      setAgents(workspace.agents);
      // 0040（F4 修）：房间列表也跟着对账（join/被移出房间后这里同步）。
      setGuestRooms(workspace.rooms);
      const active = guestFocusRef.current.agentId ?? workspace.agents[0]?.id;
      if (active !== undefined) {
        const nextGroups = workspace.groupsByAgent[active] ?? [];
        setGroups(nextGroups);
        setSelectedProjectId((previous) => (nextGroups.some((group) => group.project.id === previous) ? previous : nextGroups[0]?.project.id));
      }
      setGroupsReady(true);
      return workspace;
    } catch { /* 网络还没恢复：保留现有列表，下一次事件再试 */ }
    return undefined;
  }
  /**
   * 访客的焦点（B3 修：细节事件只投给"有焦点"的连接）。
   * 用 ref 而不是读 state：openSession/selectAgent 里同一 tick 就要能把焦点发出去。
   */
  const guestFocusRef = useRef<{ agentId?: string; sessionId?: string }>({});
  const liveEvents = useRef({
    subscribe(listener: (event: unknown) => void) {
      liveSubscribers.current.add(listener);
      return () => { liveSubscribers.current.delete(listener); };
    },
  }).current;

  const streamHandlers = useRef<{ snapshot: (snapshot: StreamSnapshot) => void; event: (payload: AgentEvent) => void } | undefined>(undefined);
  streamHandlers.current = { snapshot: onStreamSnapshot, event: onStreamEvent };

  useEffect(() => {
    /*
     * 常驻事件通道（Task 0028 · P3）。
     *
     * **换的是传输，不是协议**：帧的解包、重连退避、陈旧看门狗都在 `event-channel.ts` 里（纯逻辑、有单测）；
     * 这里只把 `snapshot` / `event` 两个回调接到既有处理器上 —— 分流规则仍是 `event-router.ts`。
     *
     * 为什么必须换：浏览器同源 HTTP/1.1 只有 6 条连接，每个标签页一条常驻 SSE 会把整页堵死
     * （实测：6 标签 × 1 SSE → 六个标签 fetch 全部超时；6 标签 × 1 WS → 全部 1–6ms）。
     *
     * 排障时可用 `?transport=sse` 退回 SSE（服务端保留兼容路径，见 `src/server.ts` 的 426 分支）。
     */
    /*
     * 访客也连**同一条** `/api/events`（B1 追加，用户要求"流程一模一样"）：
     * 只处理属于自己会话的帧，其余直接丢弃（后端通道暂时无鉴权，先用过滤挡）。
     */
    let alive = true;
    let guestFocusHandler: (() => void) | undefined;
    if (!isOwner) {
      const loadOwnSessions = () => {
        void guestAuth.sessions().then((items) => {
          // **合并**而不是覆盖：刚在本地建好、列表还没返回的新会话不能被这次刷新抹掉。
          if (alive) for (const item of items) guestOwnSessions.current.add(item.sessionId);
        }, () => { /* 取不到就保留现有集合（空集合 = 所有帧都丢弃，安全方向） */ });
      };
      loadOwnSessions();
      // 新开会话后集合要更新：切回本页/重新聚焦时刷一次（事件驱动，不轮询）。
      guestFocusHandler = loadOwnSessions;
      window.addEventListener("focus", guestFocusHandler);
    }
    const transport = new URLSearchParams(window.location.search).get("transport") === "sse" ? "sse" : "ws";
    const channel = createEventChannel({
      snapshot: (snapshot) => {
        logger.debug("transport", "channel-snapshot");   // debug 只本地，不上报
        setChannelReady(true);
        if (!isOwner) {
          /*
           * 访客不消费主人的流式快照，但**必须**在这里记下 connectionId 并补报一次焦点——
           * 细节事件（delta / thinking / tool_*）只投给"有焦点"的连接（`src/events.ts` 的 matchesFocus），
           * 没有这一步访客永远只能收到 turn/done，界面就表现为"没有过程、最后直接回复"。
           */
          connectionRef.current = (snapshot as { connectionId?: string }).connectionId;
          sendFocus();
          return;
        }
        streamHandlers.current?.snapshot(snapshot as StreamSnapshot);
      },
      event: (event) => {
        const parsed = event as unknown as AgentEvent;
        if (!isOwner) {
          // 访客：只收自己会话的帧；别人的帧**丢弃**（不渲染、不报错）。B3 用 guestLive 渲染。
          guestLive.apply(parsed as GuestFrame, guestOwnSessions.current);
          return;
        }
        streamHandlers.current?.event(parsed);
        for (const listener of liveSubscribers.current) listener(parsed);
      },
      status: (state) => {
        if (state === "open") logger.info("transport", "channel-open", { transport });
        else if (state === "retry") logger.warn("transport", "channel-retry", { transport });
      },
    }, { transport, pingMs: STREAM_PING_MS, staleMs: STREAM_STALE_MS, watchdogMs: STREAM_WATCHDOG_MS });
    return () => {
      alive = false;
      if (guestFocusHandler !== undefined) window.removeEventListener("focus", guestFocusHandler);
      channel.close();
    };
  }, []);

  /**
   * B2：访客左栏（助手 ← `/api/guest/scopes`，会话 ← `/api/guest/sessions`）。
   * 映射成与主人同一套 `Agent / Group / SessionRow`，所以左列组件一行不用改。
   */
  /**
   * 访客首屏装配（B2）：**唯一落定路径**——挂载与失败重试都走这里（Task 0079，不新造机制）。
   * 映射成与主人同一套 `Agent / Group / SessionRow`，所以左列组件一行不用改。
   * 成功 → 填左栏 + `guestBoot="ok"`；失败 → `guestBoot="failed"`（显式，不再静默空列——
   * 那会让「取数失败」和「这个人真的没有助手」长得一样，三种验收都可能假绿）。
   * ready 三标志照旧收尾（不挂永久骨架，chatSurface 等读者语义不变）。
   */
  async function bootGuestWorkspace(): Promise<void> {
    try {
      const workspace = await loadGuestWorkspace(principal);
      guestGroupsRef.current = workspace.groupsByAgent;
      setAgents(workspace.agents);
      // 0040（T6b）：rooms 跟着 workspace 走（成员判，降序）；默认规则三态——
      // 0 间：会话视图；1 间：直接进（保持现状；用户主动离开后 dismissed 不再自动拉回，刷新即重置）；
      // >1 间：**不自动进**（让人选，删掉"每次都进最新一间"的旧行为），入口开切换器。
      setGuestRooms(workspace.rooms);
      if (workspace.rooms.length === 1 && !guestRoomDismissed.current) setActiveRoomId(workspace.rooms[0].id);
      const first = workspace.agents[0];
      if (first !== undefined) {
        setAgent(first);
        ctx.current = { agentId: first.id };
        guestFocusRef.current = { ...guestFocusRef.current, agentId: first.id };
        const groups = workspace.groupsByAgent[first.id] ?? [];
        setGroups(groups);
        setSelectedProjectId(groups[0]?.project.id);
      }
      setAgentsReady(true);
      setGroupsReady(true);
      setResolving(false);
      setGuestBoot("ok");
      // 0080：访客恢复——上次会话仍在可见行内才恢复（越界/换账号安静回落草稿，restoreTargetOf）。
      // 零新增请求：rows 来自刚取回的 workspace；openSession 复用既有 guest 分支（同步置态，
      // 消息由 GuestConversation 走 guest 端点拉）。
      // 行集合的**来源**：loadGuestWorkspace ← 后端 listGuestSessions（0070
      // `roomRegisteredSessionIds` 已排除房间私聊）——restoreTargetOf 只做成员判定、
      // 不自判房间语义（guest-restore UT 钉判据唯一）；若 0070 过滤被去掉，恢复会绕过
      // 房间逻辑直接打开私聊，那是来源层的回归，不是本函数的。
      if (principal.kind === "guest") {
        const remembered = readLast(guestLastSessionKeyOf(principal.user.id));
        const rows = Object.entries(workspace.groupsByAgent).flatMap(([agentId, groups]) =>
          groups.flatMap((group) => group.sessions.map((session) => ({ agentId, sessionId: session.sessionId }))),
        );
        const target = restoreTargetOf({ rememberedId: remembered, rows });
        if (target !== undefined) {
          const targetAgent = workspace.agents.find((item) => item.id === target.agentId);
          if (targetAgent !== undefined) void openSession(targetAgent, target.sessionId);
        }
      }
    } catch {
      // 0079：失败显式。助手列渲染 failed 态（role=alert + 重试），paint 门已放行（failed ≠ loading）。
      setAgentsReady(true);
      setGroupsReady(true);
      setResolving(false);
      setGuestBoot("failed");
    }
  }

  useEffect(() => {
    if (isOwner) return;
    // 0079：paint 门（见 main return 前）保证落定前不画左栏，所以这里不需要 alive 守卫——
    // StrictMode 双跑只是多一次同样的装配，结果幂等（与改造前同性质）。
    void bootGuestWorkspace();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, principal]);

  /**
   * 焦点上报的当前值（只读 ref，任何时候调用都是最新的）。
   *
   * **认身份**（2026-12-10 演示：访客只收到 turn/done，没有 delta/tool —— 因为服务端只把细节事件
   * 投给"有焦点"的连接，而访客侧读的是主人那套 `ctx.current`，永远是空的）。
   */
  function currentFocus(): RouteFocus {
    const visible = document.visibilityState === "visible";
    if (!isOwner) {
      return { agentId: guestFocusRef.current.agentId, sessionId: guestFocusRef.current.sessionId, visible };
    }
    return { agentId: ctx.current.agentId, sessionId: current.current, visible };
  }

  /** 把焦点告诉服务端（细节流路由 + 可见时记已读）。连接未建立时跳过，连接建立后快照里会再报一次。 */
  function sendFocus(): void {
    const connectionId = connectionRef.current;
    if (connectionId === undefined) return;
    // 访客没有会话/助手时不发空焦点（空焦点等于"哪条都不投"，白耗一次请求）。
    if (!isOwner && (guestFocusRef.current.agentId === undefined || guestFocusRef.current.sessionId === undefined)) return;
    const focus = currentFocus();
    void fetch("/api/events/focus", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        connectionId, agentId: focus.agentId, sessionId: focus.sessionId, visible: focus.visible,
        // 右侧**看得见**的对端会话：它的 delta/tool 事件也要投到这个连接（服务端 focus.watching）。
        // 用 `activePeerRef` 而不是 `peerTarget`：面板被任何一条路径关掉后就必须停止订阅（缺陷 B）。
        ...(activePeerRef.current !== undefined
          ? { watching: [{ agentId: activePeerRef.current.agentId, sessionId: activePeerRef.current.sessionId }] }
          : {}),
      }),
    }).catch(() => undefined);
  }

  /** 快照（连接即发，之后只推快照之后的事件）：运行与未读以服务端为准；当前会话在跑则补齐消息。 */
  function onStreamSnapshot(snapshot: StreamSnapshot): void {
    connectionRef.current = snapshot.connectionId;
    /*
     * WS **重连**也要对账一次（T2 · P6）：后台可能改过标题/删过会话，而重连快照只带运行与未读。
     * 首连跳过（首屏自己已经取过一轮）。
     */
    if (snapshotSeen.current) revalidateNow("reconnect");
    snapshotSeen.current = true;
    baselineRef.current = snapshot.seq;
    setRunFacts((f) => applySnapshotFacts(f, { running: snapshot.running, unread: snapshot.unread }, Date.now()));
    // 快照 = 服务端全量事实：用它**重建**逐会话状态（不是累加）。
    // 每条 running 里的会话 → running；每条 unread 里的会话 → 按服务端给的 state 分格。
    // 这同时修掉了"切换 Agent 后别的 Agent 数字停住"—— 快照里本来就带所有 Agent。
    setSessionSlots(() => {
      const next = new Map<string, { agentId: string; projectId?: string; slot: "running" | "unreadDone" | "unreadError" }>();
      for (const r of snapshot.running ?? []) {
        if (r.sessionId === undefined || r.agentId === undefined) continue;
        next.set(r.sessionId, { agentId: r.agentId, ...(r.projectId !== undefined ? { projectId: r.projectId } : {}), slot: "running" });
      }
      for (const u of snapshot.unread ?? []) {
        if (u.sessionId === undefined || u.agentId === undefined) continue;
        if (next.has(u.sessionId)) continue;   // 在跑的优先（互斥）
        const slot = (u as { state?: string }).state === "error" ? "unreadError" as const : "unreadDone" as const;
        next.set(u.sessionId, { agentId: u.agentId, ...(u.projectId !== undefined ? { projectId: u.projectId } : {}), slot });
      }
      return next;
    });
    // **行的点也要跟着快照走**（2026-11-04）：`sessionSlots` 重建了聚合，
    // 但 `groups` 里那一行的 `activity.state` 还是旧的 —— 重连后会出现
    // "徽标说有 1 条未读、行上却没有绿点"（或反过来）的不一致。
    // 用与后端**同一个** `rowActivityOf` 重建行的四态，保证行与徽标说同一套话。
    setGroups((previous) => previous.map((group) => ({
      ...group,
      sessions: group.sessions.map((item) => {
        const runningEntry = (snapshot.running ?? []).find((r) => r.sessionId === item.sessionId);
        const unreadEntry = (snapshot.unread ?? []).find((u) => u.sessionId === item.sessionId);
        if (runningEntry === undefined && unreadEntry === undefined && item.activity.state === "idle") return item;
        const next = rowActivityOf({
          ...(runningEntry !== undefined ? { runningSince: runningEntry.startedAt } : {}),
          ...(unreadEntry !== undefined ? { unreadSince: unreadEntry.completedAt } : {}),
          now: Date.now(),
        });
        return next.state === item.activity.state && item.activity.state === "idle" ? item : { ...item, activity: next };
      }),
    })));
    lastEventAtRef.current = Date.now();
    const aid = ctx.current.agentId;
    const cur = current.current;
    const here = snapshot.running.find((entry) => entry.agentId === aid && entry.sessionId === cur);
    // 断线重连时快照说"不在跑"但本会话 UI 还在生成态 → 只有 busy 属于当前会话才收尾（C120）
    if (here === undefined && busyRef.current && busyBelongsTo(busySessionRef.current, cur)) {
      void reconcileLostRun("运行已中断（连接恢复时该会话已不在运行）");
    }
    if (here !== undefined) {
      activeTurnIdRef.current = here.turnId ?? null;
      if (!busyRef.current && aid !== undefined && cur !== undefined) {
        // 这一轮在后台跑着（或断线期间跑着）：补齐已生成的内容，之后的 delta 由焦点流接上
        void loadMessages(aid, cur, undefined, { refresh: true }).then((data) => {
          if (current.current === cur && data !== undefined) streaming.current = data.messages[data.messages.length - 1]?.role === "assistant";
        });
      }
    }
    busyRef.current = here !== undefined;
    busySessionRef.current = here !== undefined ? cur : undefined;
    setBusy(here !== undefined);
    sendFocus();
  }

  /** 一条事件：路由为动作，逐个执行。 */
  function onStreamEvent(payload: AgentEvent): void {
    if (payload.agentId !== undefined && "sessionId" in payload && typeof payload.sessionId === "string") {
      const sessionId = payload.sessionId;
      const agentId = payload.agentId;
      const projectId = "projectId" in payload && typeof payload.projectId === "string" ? payload.projectId : undefined;
      setRunFacts((f) => rememberMeta(f, [{ sessionId, agentId, projectId }]));
    }
    for (const action of routeEvent(payload as unknown as RouteEvent, currentFocus(), baselineRef.current)) runStreamAction(action, payload);
  }

  /**
   * 从一条补丁更新"这条会话现在是什么状态"（状态机的**唯一入口**）。
   *
   * 所有 Agent 的补丁都走这里 —— 别的 Agent 的行不在当前列表里，但它的数字必须在。
   * 数字由 deriveStatus 数出来，所以这里只描述状态，不做加减。
   *
   * 判断本身在 `api/session-slots.ts` 的 `nextSlotEntry()`：补丁里的多个字段是**独立事实**，
   * 不能像 2026-11-24 之前那样用 else-if 挑一支（`{running:null, unread:null}` 会只清未读、
   * 留下呼吸的 1；案例见该模块头注与 `test/session-slots.test.mjs` T80）。
   */
  function applySlotFromPatch(sessionId: string, agentId: string, projectId: string | undefined, patch: RowPatchPayload): void {
    setSessionSlots((previous) => {
      const current = previous.get(sessionId);
      const next = nextSlotEntry(current, agentId, projectId, patch);
      if (next === undefined) {
        if (current === undefined) return previous;
        const kept = new Map(previous);
        kept.delete(sessionId);
        return kept;
      }
      if (current !== undefined && current.slot === next.slot && current.agentId === next.agentId && current.projectId === next.projectId) return previous;
      const kept = new Map(previous);
      kept.set(sessionId, next);
      return kept;
    });
  }

  /**
   * 一行的局部补丁（任务 0005）：**只重建那一行**，其余行引用不变。
   *
   * 为什么不是 reloadGroups：那样一个字段变化要 1+N 次请求、每次全扫 JSONL
   * （实测 60ms / 5,999B）。这里只做对象合并，零请求。
   *
   * `running` / `unread` / `failure` 传 `null` 表示"清掉"（终态会发 `running: null`）。
   */
  function applyRowPatch(agentId: string, sessionId: string, patch: RowPatchPayload | undefined, projectId?: string): void {
    if (patch === undefined || patch === null) return;
    // 不再提前返回（2026-11-04）：别的 Agent 的行不在当前列表里，但它的**数字**必须在。
    // 用户实测：「我给 frontend agent 下发了 session，切回当前会话后那边没有呼吸的 1」。
    // 删除：把这一行移出列表（别的标签页删了它，这边要跟着消失）。
    // 只删这一行，不重取整个列表 —— 与其它补丁一致。
    if (patch.removed === true) {
      // 会话被删除：持久化尾窗也一起清（否则下次冷启动会先画一条已不存在的会话）
      void tailStore.deleteTails(agentId, sessionId);
      setGroups((previous) => previous.map((group) => {
        if (!group.sessions.some((item) => item.sessionId === sessionId)) return group;
        return { ...group, sessions: group.sessions.filter((item) => item.sessionId !== sessionId) };
      }));
      // 数字也要减：助手行/项目行的徽标来自服务端聚合，删除补丁不会触发重发快照，
      // 不在这里减的话，行消失了但数字还在（用户实测：「删了一个未读，数量没有减少」）。
      // `was` 由服务端判定（与 aggregateStatus 共用 aggregateSlotOf），前端不自己推算。
      // 删了 → 这条不再有状态（数字由数出来，自然少一）
      applySlotFromPatch(sessionId, agentId, projectId, patch);
      return;
    }
    // 只有当前 Agent 的行在列表里：别的 Agent 的补丁跳过列表更新，
    // 但**状态更新不受影响**（它在函数末尾，所有 Agent 都执行）。
    if (agentId !== ctx.current.agentId) {
      applySlotFromPatch(sessionId, agentId, projectId, patch);
      return;
    }
    setGroups((previous) => {
      let touched = false;
      const next = previous.map((group) => {
        const index = group.sessions.findIndex((item) => item.sessionId === sessionId);
        if (index === -1) return group;
        touched = true;
        const current = group.sessions[index]!;
        const activity = { ...current.activity };
        if ("running" in patch) {
          if (patch.running === null) { delete activity.running; if (activity.state === "running") activity.state = "idle"; }
          else if (patch.running !== undefined) {
            activity.running = { ...patch.running, elapsedMs: Math.max(0, Date.now() - Date.parse(patch.running.since)) };
            activity.state = "running";
          }
        }
        if ("unread" in patch) {
          if (patch.unread === null) { delete activity.unread; if (activity.state === "unread") activity.state = "idle"; }
          else if (patch.unread !== undefined) { activity.unread = patch.unread; if (activity.running === undefined) activity.state = "unread"; }
        }
        if ("failure" in patch) {
          if (patch.failure === null) { delete activity.failure; if (activity.state === "failure") activity.state = "idle"; }
          else if (patch.failure !== undefined) { activity.failure = patch.failure; if (activity.running === undefined) activity.state = "failure"; }
        }
        const sessions = [...group.sessions];
        sessions[index] = {
          ...current,
          activity,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...("task" in patch ? { task: patch.task ?? null } : {}),
          ...(patch.lastActivityAt !== undefined ? { time: { ...current.time, lastActivityAt: patch.lastActivityAt } } : {}),
        };
        return { ...group, sessions };
      });
      return touched ? next : previous;
    });

    // 状态机：所有 Agent 都更新（不受是否当前 Agent 影响 —— 用户实测的那个 bug）
    applySlotFromPatch(sessionId, agentId, projectId, patch);

  }


  function runStreamAction(action: RouteAction, payload: AgentEvent): void {
    switch (action.kind) {
      case "drop":
        return;
      case "run": {
        setRunFacts((f) => applyRunEvent(f, payload as never, Date.now(), current.current));
        if (payload.type === "turn" && "sessionId" in payload && payload.sessionId === current.current) applyFocusedTurn(payload);
        return;
      }
      case "message":
        if (payload.type === "user_message") return applyUserMessage(payload);
        if (payload.type === "done") return finishFocused(payload, "done");
        if (payload.type === "error") return finishFocused(payload, "error");
        if (payload.type === "retrying") return applyRetrying(payload);
        if (payload.type === "retry_end") {
          lastEventAtRef.current = Date.now();
          // Pi 的 auto_retry_end 带着"试到第几次"与最终错误（agent-session.ts:1966-1969）；
          // Pi CLI 用它说 "Retry failed after N attempts: <原因>"（interactive-mode.ts:3768）。
          // 留下来给失败块用：否则用户只看到"超时了"，不知道系统已经自动试过 N 次。
          if (payload.success !== true && typeof payload.attempt === "number") setRetriedTimes(payload.attempt);
          setRetry(undefined);
          return;
        }
        if (payload.type === "compaction") return applyCompaction(payload);
        applyStreamMessage(payload);
        return;
      case "refresh-groups":
        if (action.agentId === ctx.current.agentId) void reloadGroups();   // 列表的运行点/未读点随之刷新
        return;
      case "completion": {
        const sid = action.sessionId;
        const agentName = agents.find((item) => item.id === action.agentId)?.name ?? "助手";
        const known = groups.flatMap((group) => group.sessions).find((item) => item.sessionId === sid)?.title.display;
        const announce = (label: string) => toast(`${agentName} · ${label} ${action.outcome === "done" ? "已完成" : "失败"}`, action.outcome === "done" ? "success" : "error", {
          label: "查看",
          run: () => void openFromNotice(action.agentId, sid),
        });
        if (known !== undefined && known !== "") { announce(known.slice(0, 24)); return; }
        // 后台 Agent 的列表没有加载：按需取该 Agent 的会话标题（取不到就用短 id，提示照常出现）
        void fetch(`/api/agents/${action.agentId}/sessions`)
          .then((response) => (response.ok ? response.json() as Promise<{ items: Array<{ sessionId: string; title?: { raw: string; display: string } }> }> : undefined))
          .then((body) => {
            const title = body?.items.find((item) => item.sessionId === sid)?.title?.display;
            announce(title !== undefined && title !== "" ? title.slice(0, 24) : `会话 ${sid.slice(-6)}`);
          })
          .catch(() => announce(`会话 ${sid.slice(-6)}`));
        return;
      }
      case "row":
        applyRowPatch(action.agentId, action.sessionId, action.patch as RowPatchPayload, action.projectId);
        return;
      case "queue-changed":
        // 排队区只认服务端那一份（E 阶段）：整体替换，删/改/调序/自动下发都会推一条
        setRunFacts((previous) => applyQueueSnapshot(previous, action.sessionId, action.items as QueueItem[]));
        return;
      case "notices-changed":
        // 通知中心（E2）：整体快照 + 未读数（服务端是唯一事实源，与队列同一条纪律）
        setNotices((previous) => applyNotices(previous, action.agentId, action.items as Notice[], action.unread));
        return;
      case "agents-changed":
        void onAgentsChanged();
        return;
      case "review-open": {
        /**
         * D32：Agent 请求打开检视面板。
         * **只在"我现在待的这个 agent×project"上生效**——否则用户在 A 项目里会被 B 项目的请求把面板抢走。
         * 不在当前项目时给一条提示（用户要知道"别处有东西找我看"），但不强切上下文。
         */
        const hereAgent = ctx.current.agentId;
        const hereProject = currentGroup?.project.id ?? selectedProjectId;
        if (hereAgent === action.agentId && (hereProject === undefined || hereProject === action.projectId)) {
          openReview(action.taskDir);
        } else {
          // 不在当前项目：提示但**不强切上下文**（切项目会打断用户手上的事）
          toast(`Agent 想让你检视 Task ${action.taskId} 的改动（在另一个项目里）`);
        }
        return;
      }
    }
  }

  /** 焦点会话的一轮开始/结束（回合级事件里属于当前会话的部分）。 */
  function applyFocusedTurn(payload: AgentEvent): void {
    if (payload.type !== "turn" || !("turnId" in payload)) return;
    if (payload.state === "running") {
      activeTurnIdRef.current = payload.turnId;
      busyRef.current = true;
      busySessionRef.current = current.current;
      setBusy(true);
    } else if (activeTurnIdRef.current === payload.turnId) activeTurnIdRef.current = null;
  }

  /**
   * 一条 user 消息落盘（Task 0030）：回执/排队下发的到达即插入。
   *
   * 为什么在 `applyStreamMessage` 之前拦截：它不是 assistant 段，不进块归并（frontend 2.7 的段模型边界）；
   * 它也不触碰 streaming/busy —— turn(running) 已由 `applyFocusedTurn` 置忙，
   * 首个 assistant 细节事件照旧走"本轮第一个流式事件"的分支（含 rail 重取，序号随之就绪）。
   * 插入/去重判据在 `api/user-message.ts`（纯函数，穷举测试）。
   */
  function applyUserMessage(payload: AgentEvent): void {
    if (payload.type !== "user_message") return;
    const sessionId = "sessionId" in payload ? payload.sessionId : undefined;
    if (typeof sessionId !== "string" || sessionId !== current.current) return;   // 双保险（路由已按焦点过滤）
    const data = applyUserMessageEvent(messagesRef.current, payload, selfSentRef.current, sessionId);
    selfSentRef.current = data.consumedSelfSent ? undefined : selfSentRef.current;
    if (data.messages === messagesRef.current) return;   // 跳过（发送方已有乐观插入）：不重设列表
    setMessages([...data.messages]);
  }

  /** 细节事件（delta/thinking/tool_* …）：焦点会话的消息管道（一条助手消息里的块有序，交给 stream-blocks 归并）。 */
  function applyStreamMessage(payload: AgentEvent): void {
    lastEventAtRef.current = Date.now();
    const tailIsStreaming = streaming.current;
    if (!tailIsStreaming) {
      streamRef.current = createStreamState();   // 前一条不是本轮的占位消息 → 从空状态起
      streamSeed.current = undefined;
      /*
       * 本轮的第一个流式事件 = "这一轮真的开始了"。
       *
       * 在这里重取一次刻度（Task 0020 · P7）：此刻用户发的那条消息**已经进服务端投影**
       *（模型都在生成了），所以条上会立刻多出一条"问"刻度；"答"刻度仍等轮末（`finishFocused`）。
       *
       * 为什么不在"受理成功（202）"时取：实测那一刻投影里还没有这条消息，取回来是旧的
       *（受理后 2 秒查 `/rail` 仍是 80 条）。这一条是**实测出来的时序事实**，不是猜的。
       */
      const railAgent = agentIdRef.current;
      const railSession = current.current;
      if (railAgent !== undefined && railSession !== undefined) void loadRailTicks(railAgent, railSession);
    } else if (streamRef.current.segments.length === 0 && streamSeed.current !== undefined) {
      /*
       * 种子播种：服务端已经给出这一轮的前半段，客户端流式状态机还是空的。
       * 用那个**真实 segment 键**建第一段，把服务端块按下标放进去 ——
       * 之后同一个 contentIndex 的增量会 `text + delta` 接在后面（而不是从空白重建）。
       */
      const segment = "segment" in payload && typeof payload.segment === "string" ? payload.segment : undefined;
      streamRef.current = seedStreamState(streamSeed.current, segment);
      streamSeed.current = undefined;
    }
    const next = applyStreamEvent(streamRef.current, payload as never);
    streamRef.current = next;
    setPhase(next.phase);
    setActiveTool(next.activeTool);
    const blocks = blocksOfStream(next);
    // 最终回答取最后一段 text；过程文本仍在 blocks 里可见，不把整轮块拼成一个答案。
    const text = finalTextOfStream(next) || textOfBlocks(blocks);
    busyRef.current = true;
    busySessionRef.current = current.current;
    setBusy(true);
    streaming.current = true;
    setMessages((list) => {
      const last = list[list.length - 1];
      if (!tailIsStreaming || last === undefined || last.role !== "assistant") {
        return [...list, { role: "assistant", text, blocks, streaming: true }];
      }
      return [...list.slice(0, -1), { ...last, text, blocks, streaming: true }];
    });
  }

  /** Pi 的自动重试：显示"失败原因 + 第几次/共几次"。 */
  function applyRetrying(payload: AgentEvent): void {
    if (payload.type !== "retrying") return;
    const data = payload as unknown as { attempt: number; maxAttempts: number; delayMs: number; message: string };
    lastEventAtRef.current = Date.now();
    setRetry({ attempt: data.attempt, maxAttempts: data.maxAttempts, delayMs: data.delayMs, message: data.message, startedAt: Date.now() });
    busyRef.current = true;
    busySessionRef.current = current.current;
    setBusy(true);
  }

  /**
   * 上下文压缩（Task 0041 · P2）：状态条的唯一入口。
   *
   * 为什么要它：此前压缩对用户完全不可见（Pi 发了 compaction_start/end，我们没接）——
   * 实测有一个会话因为该压不压，连续 6 轮回复被截断，而用户只看到“达到输出上限”。
   *
   * 只做一件事：把事件交给纯函数派生状态；**不改 messages / 不碰流式状态机**
   * （压缩不产生消息，成功后的结果由服务端落的 compaction entry 在历史里呈现）。
   */
  function applyCompaction(payload: AgentEvent): void {
    lastEventAtRef.current = Date.now();
    setCompaction((previous) => applyCompactionEvent(previous, payload as never));
  }

  /** 焦点会话的终态：收尾生成态、按需重载消息。非焦点的终态已由路由转成完成提示。 */
  function finishFocused(payload: AgentEvent, outcome: "done" | "error"): void {
    const turnId = "turnId" in payload ? payload.turnId : undefined;
    if (isStaleTerminal(turnId, activeTurnIdRef.current)) return;
    if (outcome === "error" && "message" in payload) {
      const data = payload as unknown as { message?: string; kind?: FailureKind };
      toast(`${failureLabel(data.kind)}${data.message === undefined ? "" : ` · ${data.message}`}`, "error");
    }
    activeTurnIdRef.current = null;
    busySessionRef.current = undefined;
    streaming.current = false;
    selfSentRef.current = undefined;   // 轮已终态：未消费的发送标记作废（消息真相由 loadMessages 落定）
    busyRef.current = false;
    setBusy(false);
    setTurnStep(4);
    setRetry(undefined);
    const elapsed = Math.max(1, Math.round((Date.now() - turnStartedAtRef.current) / 1000));
    setTurnStatus({ text: `4/4 · ${outcome === "done" ? "完成" : "失败"} · ${elapsed}s` });
    trail(`finish-turn:${outcome}`);
    if (current.current !== undefined && ctx.current.agentId !== undefined) {
      void loadMessages(ctx.current.agentId, current.current, undefined, { refresh: true });
      // 轮次结束：这一轮的"轮末回复"刚刚成为事实，重取刻度（Task 0020）
      void loadRailTicks(ctx.current.agentId, current.current);
    }
  }

  /** 从完成提示切过去：切 Agent（如需）→ 项目 → 会话。 */
  /**
   * 取一次通知中心（E2）。
   *
   * 与队列同一个理由：通知是**落盘**的，而事件只在变化时推 —— 刷新页面后没人会推，
   * 只订阅事件的界面会永远显示"没有通知"。
   */
  async function loadNotices(aid: string): Promise<void> {
    const result = await fetchJsonWithTimeout<{ items?: Notice[]; unread?: number }>(
      `/api/agents/${encodeURIComponent(aid)}/notices`,
      QUEUE_LOAD_TIMEOUT_MS,
      "notices",
    );
    if (!result.ok) return;   // 通知取不到不影响主内容（它只是历史）
    setNotices((previous) => applyNotices(
      previous, aid,
      Array.isArray(result.value.items) ? result.value.items : [],
      typeof result.value.unread === "number" ? result.value.unread : 0,
    ));
  }

  /**
   * 待发送消息的动作集合（E 阶段）。
   *
   * **稳定引用**（`useMemo`）：它挂在消息流里的每一条待发送消息上，
   * 每次渲染新建对象会让那些组件的 props 恒变（frontend 2.31 的同一条纪律：
   * 渲染热路径上的"空集合"必须是稳定引用）。
   */
  const pendingActions: PendingActions = useMemo(() => ({
    editing: queueEditing,
    busy: queueBusy,
    onEditChange: setQueueEditing,
    onMove: (item, to) => void queueAction("move", "已调整顺序", { itemId: item.id, to }),
    onEdit: (item) => setQueueEditing({ id: item.id, text: item.text }),
    onRemove: (item) => void queueAction("remove", "已删除排队消息", { itemId: item.id }),
    onSaveEdit: (item, text) => void queueAction("edit", "已修改排队消息", { itemId: item.id, text }),
    onSendNow: (item) => void queueAction("send", "已发送这条排队消息", { itemId: item.id }),
  }), [queueEditing, queueBusy]);

  /**
   * 队列动作（E 阶段）：**所有写操作走这一处**。
   *
   * 为什么收成一个函数：改/删/调序/继续发送四个动作的失败处理完全一样
   * （把服务端原文吐给用户、不本地改状态）。各写一份必然有一处忘了 catch。
   *
   * **不乐观更新**：发完请求等服务端推 `queue_changed` 回来才更新界面 ——
   * 队列是服务端事实，本地先改再被推回纠正会让界面闪一下（api 2.7 的同一条纪律）。
   */
  async function queueAction(kind: "move" | "edit" | "remove" | "resume" | "send", okText: string, payload?: { itemId?: string; to?: number; text?: string }): Promise<void> {
    /*
     * **读 ref，不读闭包**（实测缺陷，2026-12-02）：
     * 这个函数被 `pendingActions`（useMemo，依赖只有 `[queueEditing, queueBusy]`）捕获，
     * 于是它拿到的是**首次渲染时**的 `agent` / `sessionId` —— 两者在那时都是 `undefined`
     * → 前两个 `if` 直接 return，点击**完全没反应**（请求一个都没发）。
     * 与 `ctx` / `current` / `selectedProjectRef` 同一手法：跨渲染保持的回调一律读 ref。
     */
    const aid = ctx.current.agentId ?? agent?.id;
    const sid = current.current ?? sessionId;
    if (aid === undefined || sid === undefined) return;
    if (queueBusyRef.current) return;
    const base = `/api/agents/${encodeURIComponent(aid)}/sessions/${encodeURIComponent(sid)}/queue`;
    const itemPath = payload?.itemId !== undefined ? `${base}/${encodeURIComponent(payload.itemId)}` : base;
    const init: RequestInit =
      kind === "move" ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: payload?.to ?? 0 }) }
      : kind === "edit" ? { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: payload?.text ?? "" }) }
      : kind === "remove" ? { method: "DELETE" }
      : { method: "POST" };
    const path = kind === "move" ? `${itemPath}/move`
      : kind === "resume" ? `${base}/resume`
      : kind === "send" ? `${itemPath}/send`
      : itemPath;

    queueBusyRef.current = true;
    setQueueBusy(true);
    try {
      const response = await fetch(path, init).catch(() => undefined);
      if (response === undefined) { toast("网络错误：队列没改成功", "error"); return; }
      if (!response.ok) {
        const body = await response.json().catch(() => ({}) as { error?: { message?: string } });
        toast(body.error?.message ?? `队列操作失败（${response.status}）`, "error");
        return;
      }
      if (kind === "edit") setQueueEditing(undefined);
      toast(okText, "success");
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(false);
    }
  }

  /** 点一条通知：跳过去并标它已读（服务端随后推校准）。 */
  async function openNotice(notice: Notice): Promise<void> {
    const aid = agent?.id;
    if (aid !== undefined) {
      setNotices((previous) => markOneRead(previous, aid, notice.id));
      void fetch(`/api/agents/${encodeURIComponent(aid)}/notices/read`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [notice.id] }),
      }).catch(() => undefined);
    }
    setNoticesOpen(false);
    if (notice.sessionId !== undefined) await openFromNotice(aid ?? "", notice.sessionId);
  }

  async function markAllNotices(): Promise<void> {
    const aid = agent?.id;
    if (aid === undefined) return;
    setNotices((previous) => markAllNoticesRead(previous, aid));
    void fetch(`/api/agents/${encodeURIComponent(aid)}/notices/read`, { method: "POST" }).catch(() => undefined);
  }

  async function openFromNotice(agentId: string, sessionId: string): Promise<void> {
    const target = agents.find((item) => item.id === agentId);
    if (target === undefined) return;
    await selectAgent(target);
    const fetched = await fetchGroups(agentId);
    const next = fetched.groups;
    rememberGroups(agentId, next);
    const applied = applyServerGroups(agentId, next);
    if (fetched.failure !== undefined) setGroupsFailure(fetched.failure);
    const owner = applied.find((group) => group.sessions.some((item) => item.sessionId === sessionId));
    if (owner !== undefined) setSelectedProjectId(owner.project.id);
    /*
     * 打开用**行属主**兜一层（Task 0006 · reviewer P1 同族）：通知里的 agentId 是“这条未读属于哪个 Agent”，
     * 正常就是属主，但列表重建后以**行的 agentId** 为准更保险（两者不一致时以行属主为准）。
     */
    const row = owner?.sessions.find((item) => item.sessionId === sessionId);
    await openSession(agentFor(rowAgentIdOf(row)) ?? target, sessionId);
  }

  /** 助手列表变化（新建/归档，工具与 HTTP 都会广播）→ 自动重取，无需手动刷新。 */
  async function onAgentsChanged(): Promise<void> {
    trail("agents-changed");
    // 0038（T4a）：取实体名册（ai+human），agents 由它**一处派生**（filter kind==="ai"）。
    const data = (await (await fetch("/api/entities")).json()) as { items: Array<Agent & { kind?: "ai" | "human" }> };
    const items = Array.isArray(data.items) ? data.items : [];
    setEntities(items.map((entry) => ({ ...entry, kind: entry.kind ?? "ai" })));
    const aiItems = items.filter((entry) => (entry.kind ?? "ai") === "ai");
    setAgents(aiItems);
    try { localStorage.setItem("lifeos.entities", JSON.stringify(items)); } catch { /* 隐私模式 */ }
    // 归档回退选第一个 **AI** 助手（human 不走 selectAgent——它没有项目/会话那套解析）。
    if (agent !== undefined && !items.some((item) => item.id === agent.id)
      && (agent.kind ?? "ai") !== "human" && aiItems[0] !== undefined) {
      await selectAgent(aiItems[0]);
    } else {
      const next = await reloadGroups();   // 项目/会话也可能变了（lifeos_project_* 工具的写操作走这条），不刷新=没闭环
      const pid = selectedProjectRef.current;
      if (next !== undefined && pid !== undefined && !next.some((g) => g.project.id === pid)) {
        // 当前项目被工具/别处移除：立即回退到默认/第一个项目，不把选中态留在已删除项目上
        const fallback = next.find((g) => g.project.isDefault) ?? next[0];
        if (fallback !== undefined && agent !== undefined) {
          setSelectedProjectId(fallback.project.id);
          const latest = pickLatest(fallback.sessions);
          /* 回退也要用行属主（reviewer P1 第 2 处）：回退目标可能是跨 Agent 子行（最新一条）。 */
          if (latest !== undefined) await openSession(agentFor(rowAgentIdOf(latest)) ?? agent, latest.sessionId);
          else { setSessionId(undefined); setMessages([]); setMeta(undefined); }
        } else {
          setSelectedProjectId(undefined);
          setSessionId(undefined);
          setMessages([]);
          setMeta(undefined);
        }
      } else if (next !== undefined && current.current !== undefined && !next.some((g) => g.sessions.some((s) => s.sessionId === current.current))) {
        // 当前会话被工具/别处删除：回退到该项目最新会话，没有就清空
        const group = next.find((g) => g.project.id === pid);
        const latest = pickLatest(group?.sessions ?? []);
        /* 同上（reviewer P1 第 3 处）：回退目标用**行属主**，不再默认当前 Agent。 */
        const latestOwner = agentFor(rowAgentIdOf(latest));
        if (latest !== undefined && latestOwner !== undefined) await openSession(latestOwner, latest.sessionId);
        else { setSessionId(undefined); setMessages([]); setMeta(undefined); }
      }
      // 默认模型可能变了（配置保存）→ 无会话时刷新默认模型；有会话时刷新 meta
      if (ctx.current.agentId !== undefined) {
        void refreshAgentDefaultModel(ctx.current.agentId);
        if (!busyRef.current && current.current !== undefined) void refreshMeta(ctx.current.agentId, current.current);
      }
    }
  }

  // 页面唤醒 / 网络恢复时以后端为准对账（C119，对齐 pi-web 的 visibility/online reconcile）：
  // 不依赖事件重放；只问"这一轮还在跑吗"，不在跑就交给 reconcileLostRun（完成/中断三分支）。
  useEffect(() => {
    const reconcileTransport = () => {
      if (!isOwner) return;   // 访客对账走 guest 端点（revalidateNow 的访客分支），不碰主人会话端点
      const aid = ctx.current.agentId;
      const sid = busySessionRef.current;
      if (aid === undefined || sid === undefined || !busyRef.current || sid !== current.current) return;
      void (async () => {
        try {
          const data = await (await fetch(`/api/agents/${aid}/sessions/${sid}`)).json() as { meta?: { running?: boolean } };
          if (data.meta?.running === true) return;
          void reconcileLostRun("连接恢复：后端已不再运行这一轮", { agentId: aid, sessionId: sid });
        } catch { /* 网络还没恢复：等下一次 */ }
      })();
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      reconcileTransport();
      // 回前台对账（T2 · P6）：当前会话消息 + 列表各一次（1.2 s 内去重）
      revalidateNow("visibility");
    };
    const onOnline = () => { reconcileTransport(); revalidateNow("online"); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.id, sessionId]);

  // 首屏：URL 三键 > 上次会话 > 上次 agent > 第一个 agent
  useEffect(() => {
    /*
     * `resolving` 必须**无论如何都收尾**（Task 0019）：它是"还没确定"的标志，
     * 卡在 true 就等于聊天区永久骨架。所以整个恢复流程包在 try/finally 里。
     */
    /*
     * B1/B2：访客**不跑主人的启动取数**（会打 /api/agents 等主人端点）。
     * 0079：也不再由这里代置 ready——过去这行同步 `setAgentsReady(true)` 让装配窗口内
     * `ready=true + agents=[]` 被判「empty」画「助手 0」（假空态）。访客的落定由
     * `bootGuestWorkspace()` 独立负责；loading 期间 paint 门挡住整壳，这些标志无人读。
     */
    if (!isOwner) return;
    void tailStore.pruneTails();
    void (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const wantAgent = params.get("agent");
        const wantProject = params.get("project");
        const wantSession = params.get("session");
        /*
         * ① 同步阶段（T2 · 冷启动并行）：先确定"上次是谁、上次哪条会话"，不等任何网络。
         *
         * 为什么必须在 await 之前：`/api/agents`、`/groups`、`/sessions/:id` 各 0.73–0.88 s
         *（隧道实测），串行就是 2.2–2.6 s 的骨架。先把候选定下来，后面三个请求**同时**发。
         */
        const cachedAgents = (() => {
          try { return JSON.parse(localStorage.getItem("lifeos.agents") ?? "[]") as Agent[]; } catch { return [] as Agent[]; }
        })();
        const candidateId = wantAgent ?? readLast(LAST_AGENT) ?? cachedAgents[0]?.id;
        const candidateAgent = candidateId === undefined
          ? undefined
          : cachedAgents.find((item) => item.id === candidateId) ?? { id: candidateId, name: "" };
        /*
         * 候选会话只在这两种情况下取"上次的"：
         * - URL 点了名（`?session=`）→ 就是它；
         * - URL **什么都没给** → 接着上次（`entry-target.ts` ⓸）。
         * URL 明确给了项目但没给会话 = 用户点过「新建会话」（草稿意图，`entry-target.ts` ③）：
         * 此时不能自作主张打开上次的会话——那会让"新建会话"先闪一下旧对话（ui-contract 实测抓到）。
         */
        const candidateSession = wantSession !== null
          ? wantSession
          : wantProject !== null
            ? undefined
            : (candidateId === undefined ? undefined : readLast(lastSessionKey(candidateId)));
        const candidateCache = candidateAgent === undefined ? undefined : readGroupsCache(candidateAgent.id);
        if (candidateCache !== undefined) setGroups(candidateCache);
        /*
         * ② 并行阶段：列表与"上次会话详情"同时发；会话详情内部先画 IndexedDB 缓存
         *（`loadMessages` 的持久化分支），所以它不必等列表、也不等 agents。
         * `.catch` 只把异常变成一条 warn：首屏不能因为一次会话加载失败就白屏。
         */
        const groupsPromise = candidateAgent === undefined ? undefined : fetchGroups(candidateAgent.id);
        /*
         * 早期并行打开（提速）：**只限 readLast 分支**（键 = 属主，写入端 Task 0006 reviewer P1 已保证自洽）。
         * URL 点名（`?agent=A&session=X`）**不走这里**（0002 后补：三键可不一致，手改/旧链接会让
         * earlyOpen 用错属主 → 404；X 的属主要等列表到了反查——:4740 的 target 判定 + α 守卫已兕住）。
         */
        const earlyOpen = candidateAgent !== undefined && candidateSession !== undefined && wantSession === null
          ? openSession(candidateAgent, candidateSession).catch((error) => {
              logger.warn("load", "首屏会话加载失败", { detail: String(error) });
            })
          : undefined;
        // localStorage 没有列表缓存时，用 IndexedDB 镜像补一帧（不 await：服务端结果会覆盖）
        if (candidateAgent !== undefined && candidateCache === undefined) {
          void tailStore.readGroups(candidateAgent.id).then((snapshot) => {
            if (snapshot === undefined) return;
            setGroups((previous) => (previous.length > 0 ? previous : (snapshot as Group[])));
          });
        }
        /*
         * 启动取数（S5）：**后端不可用不能白屏**。
         * 之前用 `data.items.find(...)` 直取——500 时 body 是 `{error}`，`items` 是 undefined，
         * 整个 App 抛 TypeError 白屏（实测：打桩全 500 → rootHTML=0）。
         * 现在的分级：
         * ① 成功 → 正常流程（并写缓存）；
         * ② 失败但有缓存 → 用缓存渲染 + 顶部提示"后端不可用（显示的是上次数据）"；
         * ③ 失败且无缓存 → 骨架/空态 + 错误出口（不白屏）。
         */
        let items: Agent[] = [];
        let entitiesAll: Array<Agent & { kind: "ai" | "human" }> = [];
        let offline = false;
        try {
          // 0038（T4a）：取实体名册（ai+human），agents 由它**一处派生**；human 进左栏「用户」组。
          const response = await fetch("/api/entities");
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const payload = (await response.json()) as { items?: Array<Agent & { kind?: "ai" | "human" }> };
          entitiesAll = (Array.isArray(payload.items) ? payload.items : []).map((entry) => ({ ...entry, kind: entry.kind ?? "ai" }));
          setEntities(entitiesAll);
          items = entitiesAll.filter((entry) => entry.kind === "ai");
        } catch {
          offline = true;
          // 离线兜底：用 useWorkspace 初值（lifeos.entities 缓存，老缓存已按 ai 映射）；human 不参与离线渲染。
          entitiesAll = entities;
          items = entities.filter((entry) => entry.kind === "ai");
        }
        if (offline) setTailError("后端暂时不可用" + (items.length > 0 ? "，当前显示的是上次的数据" : "") + "。检查服务是否在运行，恢复后刷新即可。");
        setAgents(items);
        /*
         * 通知中心（E2）：**启动时也要取一次**。
         * 只在 selectAgent 里取不够 —— 开机自动选中的那个 Agent 不走 `selectAgent`
         * （实测：刷新后角标一直是 0，直到手动切一次助手）。
         */
        if (items[0] !== undefined) void loadNotices(items[0].id);
        /*
         * 助手列"已确认"（Task 0019）：成功或失败都算——失败时列表是缓存，也已经是终态
         * （上面已经给了"后端不可用"的出口）。这样骨架只出现在"真的还没有任何数据"那一瞬。
         */
        setAgentsReady(true);
        if (!offline) { try { localStorage.setItem("lifeos.entities", JSON.stringify(entitiesAll)); } catch { /* 隐私模式 */ } }
        /*
         * 0003 · 冷启动 `?agent=<human>`：人也是实体（reviewer 指出的第 2 处消费点）——
         * 旧代码在 ai 列表里找不到就落到第一个 AI，URL 被静默忽略。这里优先命中 human 实体，
         * 走同一套 `/groups`；URL 点名了会话就开那一条（不额外开“最新”）。
         */
        const wantedHuman = wantAgent === null ? undefined : entitiesAll.find((entry): entry is Agent & { kind: "human" } => entry.id === wantAgent && entry.kind === "human");
        if (wantedHuman !== undefined) {
          await selectHuman(wantedHuman, { openNewest: false });
          if (wantSession !== null && wantSession !== undefined) void openSession(wantedHuman, wantSession);
          setResolving(false);
          return;
        }
        const found = items.find((item) => item.id === wantAgent)
          ?? items.find((item) => item.id === readLast(LAST_AGENT))
          ?? items[0];
        if (found === undefined) { setGroupsReady(true); setResolving(false); return; }   // 一个 Agent 都没有：会话列就是真空态（Task 0019）
        setAgent(found);
        ctx.current = { agentId: found.id };
        void refreshAgentDefaultModel(found.id);
        // S5：缓存优先——先渲染上次的列表（零白屏），API 回来立刻覆盖
        // 缓存只影响"画什么"（listSurfaceOf 内容优先），不冒充"服务端已确认"（Task 0019）
        const cachedGroups = readGroupsCache(found.id);
        if (found.id !== candidateAgent?.id) setGroups(cachedGroups ?? []);
        if (cachedGroups !== undefined) setGroups(cachedGroups);
        /*
         * 候选与最终选中的 Agent 不一致（URL 指向的 Agent 不在缓存/不存在）：早期那条列表请求
         * 是别的 Agent 的，不能拿来用；给它补一次。一致时直接用已发出的那个 Promise（并行）。
         */
        const fetched = groupsPromise !== undefined && found.id === candidateAgent?.id
          ? await groupsPromise
          : await fetchGroups(found.id);
        // 拉回空数组且我们有缓存 = 接口失败（或真没项目，但那时缓存也该是空）：
        // 保留缓存不覆盖，否则"后端挂了"会变成"项目全没了"这种更吓人的假象
        const next = fetched.groups.length === 0 && cachedGroups !== undefined ? cachedGroups : fetched.groups;
        // 服务端列表的**唯一落地入口**：合并乐观插入的行（T2 · P5）
        const groups = applyServerGroups(found.id, next);
        setGroupsReady(true);            // 会话列已确认（失败也在此收尾，否则骨架会一直挂着）
        if (fetched.failure !== undefined) setGroupsFailure(fetched.failure);
        // 持久化/缓存写的是**服务端真相**（乐观行不进缓存：它还没有落盘事实）
        if (fetched.groups.length > 0) rememberGroups(found.id, next);
        /*
         * **首次加载也播种 slots**（Task 0017 · todo #2）：原来是唯一的缺口 ——
         * 冷启动时列表里已有 running/unread 的会话不出数字，要等一次 `row` 补丁或重连快照才有。
         * 缓存命中也播种：缓存里的 activity 可能与服务端不同步，但随后的 `fetched` 会覆盖它。
         */
        syncSlotsFromRows(found.id, groups);
        /*
         * 落点判定全部交给 `entryTargetOf`（Task 0042 · P1-d）：
         * URL 的三键与"服务端此刻的项目/会话"可能对不上，旧实现在这里**静默替换**
         * （实测 `?project=workspace&session=<属于lifeos>` 会打开 workspace 的最新会话并改写 URL）。
         * 现在：会话说了算、不一致要说、不存在要说、草稿不是缺失 —— 四条都在纯函数里可穷举。
         */
        const remembered = readLast(lastSessionKey(found.id));
        const target = entryTargetOf({
          wantProject: wantProject ?? undefined,
          wantSession: wantSession ?? undefined,
          groups,
          remembered,
        });
        // 0080 约束①：历史污染容忍——被咨询过的 remembered 不在可见列表（且列表成功）→ 忽略
        // 且**清掉**（entryTargetOf ④ / P1d-7 已保证不打开它，这里补"清"，不让访客时代写进
        // owner 键空间的键永久留着）。列表失败不清：失败 ≠ 不存在。
        if (rememberedStaleOf({
          rememberedId: remembered,
          consulted: wantSession === null && wantProject === null,
          targetSessionId: target.sessionId,
          listFailed: fetched.failure !== undefined,
        })) writeLast(lastSessionKey(found.id), undefined);
        setSelectedProjectId(target.projectId);
        // 草稿：不打开任何会话（2026-10-29 决策）；其余情形有 target.sessionId 才开
        if (target.draft) {
          if (target.notice !== undefined) setTailError(target.notice);
          setResolving(false);
          return;
        }
        /*
         * 早期会话已经打开/正在打开时不再打开第二遍（T2 · 冷启动并行）：
         * - 目标就是候选会话（或列表里没有可点的目标）→ 等它收尾（内容早已从缓存画出）；
         * - 列表**没拿到**（失败）→ 不用一份失败的列表去推翻 URL/上次会话的事实
         *   （`entry-target.ts` ②' 的同一条："没看到"不等于"不存在"）。
         */
        const keepEarly = earlyOpen !== undefined
          && candidateSession !== undefined
          && found.id === candidateAgent?.id
          && (target.sessionId === candidateSession || target.sessionId === undefined || fetched.failure !== undefined);
        if (keepEarly && earlyOpen !== undefined) {
          await earlyOpen;
        } else if (target.sessionId !== undefined) {
          /*
           * α（0045）：target 可能是**跨 Agent 子会话**——entryTargetOf 的 latestOf 取最近活跃不看属主，
           * `found` 是侧栏 Agent；用侧栏 Agent 开别人的会话 = 404 四连。**行在列表里**时用行属主
           * （行自带 agentId，0006 reviewer P0 加的）——这是 404 修复的本体，COLD-1/COLD-4 靠它。
           * **行不在列表**（URL 直开、列表只覆盖当前 Agent 的项目等）→ 回落到 `found`（旧行为）：
           * 此时没有属主事实可用，用 URL/侧栏的 agent 是唯一可选项；回草稿会把正常会话变成草稿页
           * （ui-contract 19 条内容类用例实测：都在这种形态下，回草稿 = 一条会话都不开）。
           */
          const ownerRow = fetched.groups
            .flatMap((group) => group.sessions)
            .find((item) => item.sessionId === target.sessionId);
          const owner = ownerRow === undefined ? found : agentFor(rowAgentIdOf(ownerRow)) ?? found;
          await openSession(owner, target.sessionId);
        }
        /*
         * 事实不一致时明说 —— **必须在 `openSession` 之后**（2026-12-01 自检修正）。
         *
         * `openSession` 开头有 `setTailError(undefined)`（"切会话：旧会话的失败残留不带到新会话"），
         * 先设后开 = 被那次清理立刻抹掉。实测：`?project=workspace&session=<属于lifeos>`
         * 修前完全看不到提示（页面里没有"属于"三个字），而"打开的是点名那条"是对的 ——
         * 也就是说**提示存在但被自己人擦掉了**，这种缺陷单测测不到（`entryTargetOf` 返回的
         * notice 是对的），只有真机整条链路才暴露。
         */
        if (target.notice !== undefined) setTailError(target.notice);
      } finally {
        setResolving(false);          // 会话解析收尾：此后"没有会话"才能被当成草稿态（Task 0019）
        setGroupsReady(true);         // 同一条纪律：会话列不能因为一次异常永久停在骨架
        setAgentsReady(true);
        setColdStart(false);          // 首屏恢复结束：此后所有等待都是"应用内导航"（P5：不立骨架）
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 新建会话 = 前端草稿：只清空聊天区，不建任何服务端会话（2026-10-29 用户拍板）。
   *  参考 Pi Web `components/AppShell.tsx:901-954 handleNewSession`：点“新建会话”零请求，首条消息才建会话。
   *  已经处于草稿时不再重复（三个入口已禁用，这里只是兜底）：判据 `sessionId === undefined`。 */
  function newSession() {
    if (agent === undefined || sessionId === undefined) return;
    resetChatState();
    setSessionId(undefined);      // draftKey 随之落到 agent/project；URL 去 session
    current.current = undefined;
    setShowGroups(true);
    // 桌面把光标放进输入框；手机不抢焦点，否则会弹键盘（参考 Pi Web AppShell.tsx:945-953）。
    if (!isMobile) requestAnimationFrame(focusComposer);
  }

  /**
   * 在**指定的项目**下开新会话草稿（Task 0006）。
   *
   * 与 `newSession()` 的差别只有一件事：归属由参数决定，不由 `selectedProjectId` 的现值决定。
   * 为什么这样更可靠：入口长在那个项目的分组头里，"点谁就在谁下面开"不再依赖"上次选中了谁"；
   * 改前点会话行/点其他分组头都不会改 `selectedProjectId`，于是草稿会落回上一个项目。
   *
   * 为什么自己写而不复用 `selectProject()`：后者是"切到项目级"（Task 0016 之后它已经不打开会话了），
   * 但它会 `setHistory(undefined)` 并整组重置折叠态；开草稿要保留当前折叠与面板。
   * 所以这里只复用它那套**清理语义**，落点是空白草稿。
   */
  function newSessionIn(project: Project) {
    if (agent === undefined) return;
    if (!isOwner) {
      // B3：访客的"新建会话"走 guest 端点，建完直接打开（不落草稿态）。
      void guestAuth.createSession({ agentId: agent.id, projectId: project.id }).then((created) => {
        // 新会话的帧也要能进来（否则 guestLive 会把它的 turn/delta 全丢掉：既没实时、也不会补拉）。
        guestOwnSessions.current.add(created.sessionId);
        const currentGroup = (guestGroupsRef.current[agent.id] ?? []).find((group) => group.project.id === project.id);
        if (currentGroup !== undefined) {
          currentGroup.sessions = [guestCreatedRowOf(created, agent.id, project, new Date().toISOString()), ...currentGroup.sessions];
          setGroups((groups) => groups.map((group) => (group.project.id === project.id ? { ...group, sessions: currentGroup.sessions } : group)));
        }
        setSelectedProjectId(project.id);
        void openSession(agent, created.sessionId);
      }, (cause: unknown) => toast(guestErrorText(cause), "error"));
      return;
    }
    // 已经在这个项目的草稿里：幂等（本组按钮已禁用，这里是兜底，不重复 reset）
    if (selectedProjectId === project.id && sessionId === undefined) return;
    if (selectedProjectId !== project.id) {
      setHistory(undefined);
      setSelectedProjectId(project.id);
      void refreshAgentDefaultModel(agent.id);
    }
    resetChatState();
    setSessionId(undefined);      // draftKey 随之落到新项目；URL 去 session
    current.current = undefined;
    setShowGroups(true);
    // 折叠的组点了 ＋ 要能看见结果：展开它
    setCollapsedGroups((previous) => ({ ...previous, [project.id]: false }));
    if (!isMobile) requestAnimationFrame(focusComposer);
  }

  async function registerProject(path: string): Promise<string | null> {
    if (agent === undefined) return "没有当前助手";
    const response = await fetch(`/api/agents/${agent.id}/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }),
    });
    const data = await response.json() as {
      project?: { id: string; name?: string };
      defaultTask?: { id: string; title: string };
      error?: { message: string };
    };
    if (!response.ok || data.project === undefined) return data.error?.message ?? "注册失败";
    const pid = data.project.id;
    // 绑定即创建默认 Task（src/projects.ts）：这里是它唯一的用户可见确认，别让它静默发生
    if (data.defaultTask !== undefined) {
      toast(`已添加项目 ${data.project.name ?? pid} · 默认 Task ${data.defaultTask.id} ${data.defaultTask.title}`, "success");
    }
    setAddingProject(false);
    const next = await reloadGroups();
    const target = (next ?? []).find((g) => g.project.id === pid);
    if (target !== undefined) selectProject(target.project);
    return null;
  }

  async function unbindProject(project: Project) {
    if (agent === undefined) return;
    const response = await fetch(`/api/agents/${agent.id}/projects/${project.id}`, { method: "DELETE" });
    if (!response.ok) return;
    const next = await reloadGroups();
    if (selectedProjectId === project.id) {
      const fallback = (next ?? []).find((g) => g.project.isDefault) ?? (next ?? [])[0];
      if (fallback !== undefined) selectProject(fallback.project);
      else {
        setSelectedProjectId(undefined);
        setSessionId(undefined);
        setMessages([]);
        setMeta(undefined);
        void refreshAgentDefaultModel(agent.id);
      }
    }
  }

  /**
   * 取一次排队区（E 阶段）。
   *
   * 失败**静默**（只是队列区不显示）—— 队列不是主内容，一个取不到它不该弹错误。
   * 但要走带闸的 `fetchJsonWithTimeout`（frontend 2.33）：没有闸的读请求会永久等待。
   */
  async function loadQueue(aid: string, sid: string): Promise<void> {
    const result = await fetchJsonWithTimeout<{ items?: QueueItem[] }>(
      `/api/agents/${encodeURIComponent(aid)}/sessions/${encodeURIComponent(sid)}/queue`,
      QUEUE_LOAD_TIMEOUT_MS,
      "queue",
    );
    if (!result.ok) return;
    if (current.current !== sid) return;   // 切走了：不把旧会话的队列填进新会话（C120 同款守卫）
    setRunFacts((previous) => applyQueueSnapshot(previous, sid, Array.isArray(result.value.items) ? result.value.items : []));
  }

  async function commitRename(session: SessionItem, value: string) {
    setRenaming(undefined);
    const trimmed = value.trim();
    const ownerId = rowAgentIdOf(session);
    if (ownerId === undefined || trimmed === "" || trimmed === session.title.raw) return;
    await fetch(`/api/agents/${ownerId}/sessions/${session.sessionId}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: trimmed }),
    });
    await reloadGroups();
  }

  async function removeSession(session: SessionItem) {
    /* 删除/重命名也走**所有者**（reviewer P0 同族）：跨 Agent 子行用当前 Agent 会 404，用户看到的是“删不掉但也不报错”。 */
    const ownerId = rowAgentIdOf(session);
    if (ownerId === undefined) return;
    const response = await fetch(`/api/agents/${ownerId}/sessions/${session.sessionId}`, { method: "DELETE" });
    if (!response.ok) return;
    // 会话没了，它的排队区也不该留着（服务端已随删除清掉；这里清本地那份）
    setRunFacts((previous) => applyQueueSnapshot(previous, session.sessionId, []));
    // 会话没了，它那份未发送的图片草稿也失去归属：不清理就会在长开标签里永久占着 base64（单张上限 10MB）
    setAttachmentMap((map) => {
      if (map[session.sessionId] === undefined) return map;
      const { [session.sessionId]: _dropped, ...rest } = map;
      return rest;
    });
    const next = await reloadGroups();
    if (session.sessionId === sessionId) {
      const currentGroup = (next ?? []).find((g) => g.project.id === selectedProjectId);
      const sibling = pickLatest((currentGroup?.sessions ?? []).filter((s) => s.sessionId !== session.sessionId));
      if (sibling !== undefined) { const owner = agentFor(rowAgentIdOf(sibling)); if (owner !== undefined) { await openSession(owner, sibling.sessionId); return; } }
      const fallbackGroup = (next ?? []).find((g) => g.project.isDefault) ?? (next ?? [])[0];
      if (fallbackGroup !== undefined) selectProject(fallbackGroup.project);
      else {
        setSessionId(undefined);
        setMessages([]);
        setMeta(undefined);
        if (agent !== undefined) void refreshAgentDefaultModel(agent.id);
      }
    }
  }

  /**
   * 发送（行业通行做法）：
   * - 生成中按 Enter **不丢内容** → 记入排队，本轮结束后自动发送（并显示“已排队”）；
   * - 发送失败（网络/4xx）→ **回填草稿**，不静默吃掉用户输入；
   * - `submittingRef` 防快速连按 Enter 重复提交。
   */
  // 附件状态与 ref 同步：sendText 可能从跨渲染的回调（sendTextRef）进来，读 ref 才不会拿到旧值。
  // **ref 带作用域**（Task 0019）：图已按会话分区，ref 若只是"最后一份数组"，
  // 跨渲染回调会在切会话后读到别的会话的图。读侧一律用 `pendingImages()`。
  useEffect(() => { attachmentsRef.current = { key: draftKey, images: attachments }; }, [draftKey, attachments]);
  /** 本次渲染/回调要发的图：ref 属于同一作用域就用它（跨渲染回调），否则用当前渲染的 state。 */
  function pendingImages(): PendingImage[] {
    return attachmentsRef.current.key === draftKey ? attachmentsRef.current.images : attachments;
  }
  useEffect(() => { commentRefsRef.current = commentRefs; }, [commentRefs]);

  /** 把用户选的/粘贴的/拖入的文件逐个变成附件；超限或非法时提示并跳过。 */
  async function collectImages(files: readonly File[]) {
    if (files.length === 0) return;
    let next = pendingImages();
    let added = 0;
    for (const file of files) {
      if (!file.type.startsWith("image/")) { toast(`只能发送图片：${file.name || "未命名"}`, "error"); continue; }
      const converted = await fileToImage(file).catch(() => undefined);
      if (converted === undefined) { toast("读取图片失败", "error"); continue; }
      attachmentSeq.current += 1;
      const verdict = addImage(next, { id: String(attachmentSeq.current), ...converted });
      if (!verdict.ok) { toast(verdict.message, "error"); continue; }
      next = verdict.images;
      added += 1;
    }
    if (added > 0) { setAttachments(next); attachmentsRef.current = { key: draftKey, images: next }; }
  }

  /*
   * human 会话的发送（0038 · T4a）：T2 透传——POST 只追加落盘，服务端回 201 transport:"human"
   * 且不发任何事件；所以这条分支**不进** busy/streaming/turnStep/队列，成功后本地补一行 user
   * 消息（无 assistant 占位）。无会话时先建（POST /api/agents/:id/sessions——human 无 projects，
   * 服务端用 defaultProjectId ?? "workspace" 兜底，server.ts:627）；建后发首条被拒 → 删空会话
   * （与 AI 分支同一补偿语义）。无项目语义：不读 selectedProjectId。
   */
  async function sendHumanText(text: string) {
    const human = agent;
    if (human === undefined) return;
    /*
     * 0003：人发消息落在**当前选中的项目**（旧实现恒走 `/sessions` 回落默认项目）。
     * 缺省顺序：已选项目 → groups 里 isDefault 的那个 → 第一个项目 → workspace。
     * （不用 entity.defaultProjectId：human 实体不保证带它，groups 本身就是权威。）
     */
    const pid = selectedProjectId
      ?? groups.find((group) => group.project.isDefault)?.project.id
      ?? groups[0]?.project.id
      ?? "workspace";
    const project = groups.find((group) => group.project.id === pid)?.project
      ?? { id: pid, name: pid, isDefault: false };
    let sid = sessionId;
    let createdJustNow = false;
    if (sid === undefined) {
      clearInput();
      try {
        const created = await fetch(`/api/agents/${human.id}/projects/${encodeURIComponent(pid)}/sessions`, { method: "POST" });
        if (!created.ok) {
          const body = await created.json().catch(() => ({}) as { error?: { message?: string } });
          throw new Error(body.error?.message ?? "新建会话失败");
        }
        sid = ((await created.json()) as { sessionId: string }).sessionId;
        createdJustNow = true;
        // 乐观行：发送后列表立刻有反应（服务端行到达后按 sessionId 覆盖，与 AI 同一份实现）。
        const optimistic = optimisticRowOf({
          sessionId: sid,
          agentId: human.id,
          project: { id: project.id, name: project.name },
          text,
          at: new Date().toISOString(),
          // 参与者事实（Task 0082）：首条消息是用户发的，乐观行同样带真实参与者。
          ...(profile !== undefined && human !== undefined ? {
            participants: [userParticipantOf(profile), agentParticipantOf(human)].filter((p) => p !== undefined),
          } : {}),
        });
        optimisticRows.current.set(sid, { row: optimistic, expiresAt: Date.now() + OPTIMISTIC_TTL_MS });
        setGroups((previous) => insertRow(previous, optimistic));
        setSessionId(sid);
        setSelectedProjectId(pid);
      } catch (cause) {
        toast(cause instanceof Error ? cause.message : "新建会话失败", "error");
        fillInputGuarded(text);
        return;
      }
    } else {
      clearInput();
    }
    try {
      const response = await fetch(`/api/agents/${human.id}/sessions/${sid}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}) as { error?: { message?: string } });
        throw new Error(body.error?.message ?? `发送失败（HTTP ${response.status}）`);
      }
      // 201：消息已由服务端落盘（appendHumanMessage，同一 Pi 投影）——本地补一行（事实渲染，不编造回复）。
      setMessages((list) => [...list, { role: "user", text, blocks: userBlocks(text, []) }]);
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "发送失败", "error");
      fillInputGuarded(text);
      if (createdJustNow && sid !== undefined) {
        // 首条被拒：空会话不留（2026-10-29 决策，与 AI 分支同一条）；乐观行一并回滚。
        await fetch(`/api/agents/${human.id}/sessions/${sid}`, { method: "DELETE" }).catch(() => undefined);
        optimisticRows.current.delete(sid);
        setGroups((previous) => removeRow(previous, sid));
        setSessionId(undefined);
      }
    }
  }

  /*
   * 房间发送（Task 0001 · D6）：当前会话是房间 root 时，发送走房间端点。
   * - 不 @：只落房间消息（服务端不唤醒任何人）；
   * - @ 成员：mentionAgentId 走**结构化字段**（正文里的 @名字 是人读的展示，不参与路由判定）。
   * 409 = 被住的成员正在跑：服务端 message 已写明三种出口，原样 toast。
   * 乐观补行：不 @ 或 @ 别的成员时补一条时间线行；@ root 自己的那条由会话流承担（同源去重会跳过房间行）。
   */
  async function sendText(raw: string) {
    /*
     * B3 修复（演示实测：访客在主人 Composer 里发消息 → 打到主人端点，绕过了投影闸门）：
     * 访客身份的**任何**发送都必须走 `guestAuth.sendMessage`（`/api/guest/sessions/:id/messages`）。
     * 这里是双保险：访客正常用 GuestConversation 的输入框（它本来就走 guest 端点），
     * 但只要有路径落到主人的发送函数，也必须被拦到 guest 端点，绝不走 `/api/agents/.../messages`。
     */
    if (!isOwner && sessionId !== undefined) {
      const text = raw.trim();
      if (text === "") return;
      clearInput();
      try {
        await guestAuth.sendMessage(sessionId, text);
      } catch (cause) {
        toast(guestErrorText(cause), "error");
        fillInput(text);
      }
      return;
    }
    const text = raw.trim();
    const pending = pendingImages();      // 本次发送携带的图片（发送成功才真正清空）
    if ((text === "" && pending.length === 0) || agent === undefined) return;
    /*
     * human 会话的发送分支（0038 · T4a）：T2 透传——只落盘不跑模型（201 transport:"human"，无事件）。
     * **不进** busy/streaming/turn 机制（那套是"等 AI 回合"的，human 没有回合可等，等不到收尾会永久挂住）。
     * 也没有项目/图片/队列语义（human 无 projects；images 会被后端 400）。
     */
    if ((agent.kind ?? "ai") === "human") {
      await sendHumanText(text);
      return;
    }
    if (!busyRef.current) {
      setTurnStep(1);
      turnStartedAtRef.current = Date.now();
    }   // 1/4：用户发送（steer 不新起一轮，不改步骤）
    // 还没有会话（新 Agent / 空项目）：**直接输入发送 = 建会话 + 发送**，不必先点"新建会话"
    // （参照 Pi Web 的 new session draft：输入框在无会话时可用，首条消息落地时才真正建会话）
    let sid = sessionId;
    let createdJustNow = false;      // 本次发送才建的会话（失败补偿要删掉它，见下）
    if (sid === undefined) {
      /*
       * 0016：原来这里三条件合并成一句静默 `return`——建会话窗口（POST /sessions 在途，
       * 亚秒级）内的连发被无提示、无回填地吃掉。拆开，各自给出路：
       */
      if (selectedProjectId === undefined) {
        // 确实无法提交：可见提示 + 判空回填
        toast("请先选择一个项目再发送", "error");
        fillInputGuarded(text);
        return;
      }
      if (busyRef.current) {
        // 没有 sid 却 busy（异常态）：宁可提示，不可静默
        toast("上一回合仍在运行，稍候再发送", "error");
        fillInputGuarded(text);
        return;
      }
      if (submittingRef.current) {
        /*
         * 建会话在途：await **同一次**建会话（共享 waiter），不建第二个会话——POST /sessions
         * 全程恰好 1 次（契约测试断言 =1）。落定后继续往下：首条的续体已同步置 busy →
         * 本条落进下方入队分支，每条各自 POST，服务端队列一次吃完（不丢、不合并）。
         */
        const waiter = createSessionWaiterRef.current;
        if (waiter === undefined) { toast("发送未完成，请重试", "error"); fillInputGuarded(text); return; }   // 防御：不应发生
        try {
          sid = await waiter;
        } catch {
          toast("发送未完成：会话创建失败", "error");   // 首条的 catch 已 toast 具体原因；本条判空回填
          fillInputGuarded(text);
          return;
        }
      } else {
        submittingRef.current = true;
        clearInput();
        const waiter = (async () => {
          let created: Response;
          try {
            created = await fetch(`/api/agents/${agent.id}/projects/${selectedProjectId}/sessions`, { method: "POST" });
          } catch {
            throw new Error("网络错误：新建会话失败");
          }
          if (!created.ok) {
            const body = await created.json().catch(() => ({}) as { error?: { message?: string } });
            throw new Error(body.error?.message ?? "新建会话失败");
          }
          return ((await created.json()) as { sessionId: string }).sessionId;
        })();
        createSessionWaiterRef.current = waiter;
        try {
          sid = await waiter;
          createdJustNow = true;
          /*
           * 乐观插入（T2 · P5）：行是**已经发生的事实**（会话 id 刚由服务端返回、项目就是当前选中的），
           * 先插进去，用户按发送后列表立刻有反应（≤100 ms），不用等一次 `/groups`（隧道 0.73–0.88 s）。
           * 服务端行（带真实标题/counts）到达后按 sessionId 覆盖（`api/optimistic-row.ts`）。
           */
          const createdProject = groups.find((group) => group.project.id === selectedProjectId)?.project
            ?? { id: selectedProjectId ?? "", name: selectedProjectId ?? "", isDefault: false };
          const optimistic = optimisticRowOf({
            sessionId: sid,
            agentId: agent.id,
            project: { id: createdProject.id, name: createdProject.name },
            text,
            at: new Date().toISOString(),
            // 参与者事实（Task 0082）：首条消息是用户发的，乐观行同样带真实参与者。
            ...(profile !== undefined && agent !== undefined ? {
              participants: [userParticipantOf(profile), agentParticipantOf(agent)].filter((p) => p !== undefined),
            } : {}),
          });
          optimisticRows.current.set(sid, { row: optimistic, expiresAt: Date.now() + OPTIMISTIC_TTL_MS });
          setGroups((previous) => insertRow(previous, optimistic));
          setSessionId(sid);
          setMessages([]);
          void reloadGroups();
        } catch (cause) {
          toast(cause instanceof Error ? cause.message : "新建会话失败", "error");
          fillInputGuarded(text);
          return;
        } finally {
          submittingRef.current = false;
          createSessionWaiterRef.current = undefined;
        }
      }
    }
    /*
     * 忙时入队尝试（B3 服务端队列，E 阶段语义）。0016 提成局部函数：
     * 「在途提交落定后重查 busy」的路径要**重试同一次入队**——同一件事只有一处实现。
     * 返回 "idle" = 服务端判空闲（时间差，这一轮刚好结束）→ 调用方落到普通新回合；
     * 其余结局（入队成功 / 明确拒绝 / 网络错误）都已就地反馈，调用方直接 return。
     *
     * 用户的动作只有两个：发消息（运行中就排队）、打断（Esc）。没有"插话"这个概念。
     * 队列由服务端持有（`state/queued/`），这里只发一条请求，界面等 `queue_changed` 回来才更新 ——
     * 前端自己往数组里 push 会与服务端那份漂移（刷新就露馅）。
     * `images` 随消息排队（2026-12-02 缺陷修复）：与新回合分支同一形状。
     */
    const attemptEnqueue = async (enqSid: string, enqText: string, enqPending: PendingImage[]): Promise<"queued" | "idle" | "failed" | "network"> => {
      const queuedImages = enqPending.length > 0 ? toRequestImages(enqPending) : undefined;
      const response = await fetch(`/api/agents/${agent.id}/sessions/${enqSid}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(queuedImages !== undefined ? { text: enqText, images: queuedImages, behavior: "followUp" } : { text: enqText, behavior: "followUp" }),
      }).catch(() => undefined);
      if (response?.status === 409 && (await response.json().catch(() => ({ }) as { error?: { code?: string } })).error?.code === "session_idle") {
        // 刚好空闲了：落到普通发送（不提示"改为新回合"——用户没做错任何事）
        busyRef.current = false; busySessionRef.current = undefined; setBusy(false);
        return "idle";
      }
      if (response?.ok === true) {
        /*
         * 清输入用 `clearInput()`（Task 0043 输入框独立化），但**不**设 `busySessionRef` /
         * **不**往 `messages` 塞这条 user 消息——它还在队列里没发出去；真发出去时服务端会跑
         * 一轮并落盘，消息列表按服务端事实渲染（否则用户会看到"我说了两遍"）。
         * `images` 已随消息入队：附件托盘同清（它们在队列里，不在草稿里）。
         */
        clearInput();
        if (enqPending.length > 0) { setAttachments([]); attachmentsRef.current = { key: draftKey, images: [] }; }
        toast(enqPending.length > 0 ? `已排队（含 ${enqPending.length} 张图片）：本轮结束后自动发送` : "已排队：本轮结束后自动发送");
        return "queued";
      }
      if (response !== undefined) {
        /*
         * 入队被明确拒绝（如 queue_failed）：给出失败原因并停住——4xx 不静默掉进普通发送分支。
         * 连发窗口里输入框已被首条清空：判空回填，用户改一改可以重发。
         */
        const body = await response.json().catch(() => ({}) as { error?: { message?: string } });
        setTailError(body.error?.message ?? `排队失败（${response.status}）`);
        busyRef.current = false; busySessionRef.current = undefined; setBusy(false);
        fillInputGuarded(enqText);
        return "failed";
      }
      // 网络错误：连发窗口里输入框已被首条清空 → 判空回填；否则不动（用户重按 Enter 即可）
      fillInputGuarded(enqText);
      return "network";
    };
    if (busyRef.current) {
      if ((await attemptEnqueue(sid, text, pending)) !== "idle") return;
    }
    /*
     * 0016：原来这里 `if (submittingRef.current) return;` ——入队被判 409 session_idle 回落、
     * 撞上在途的新回合提交时，本条文本静默消失。改为：**等在途落定 → 重查 busy** →
     * busy 重试入队（上面的 helper，同一处实现），idle 走新回合。
     */
    if (submittingRef.current) {
      const settle = submitSettleRef.current;
      if (settle !== undefined) await settle.catch(() => undefined);
      if (busyRef.current && (await attemptEnqueue(sid, text, pending)) !== "idle") return;
    }
    submittingRef.current = true;
    let settleSubmit!: () => void;
    submitSettleRef.current = new Promise<void>((resolve) => { settleSubmit = resolve; });   // 在途者等待点（上方）
    setTailError(undefined);             // 用户发起新动作：清掉上一次的失败残留（tailError 的唯一清理点之一）
    activeTurnIdRef.current = null;      // C119：新回合等 turn(running) 事件来认领 turnId
    clearInput();                       // 事务开始：清该会话草稿（失败会回填）
    setAttachments([]); attachmentsRef.current = { key: draftKey, images: [] };
    streamRef.current = createStreamState();
    setPhase("waiting");
    setRetry(undefined);
    setRetriedTimes(undefined);   // 新回合：重新计数（上一轮试了几次与本轮无关）
    setCompaction(IDLE_COMPACTION);   // 新回合：上一次的压缩失败提示不再适用
    setTurnStatus(undefined);
    setActiveTool(undefined);
    lastEventAtRef.current = Date.now();   // 发送即重置心跳：否则"页面静置>60s 后发送"会被误判成丢轮
    busyRef.current = true;
    busySessionRef.current = sid;
    setBusy(true);
    streaming.current = true;
    followTail.current = true;
    setAtBottom(true);
    setMessages((list) => [...list, { role: "user", text, blocks: userBlocks(text, pending) }, { role: "assistant", text: "", blocks: [], streaming: true }]);
    // 记下"这条 user 消息是我乐观插入的"（Task 0030）：本会话的第一条 `user_message` 事件到达时
    // 跳过插入并消费。失败回滚（fail）也要清 —— 那条消息没发出去，不能把下一个回执误判成重复。
    selfSentRef.current = { sessionId: sid };
    trail("send");
    const fail = (message: string) => {
      // 错误放独立状态（不进 messages）：否则紧接着的 loadMessages 会把它整体冲掉（见 tailError 注释）
      selfSentRef.current = undefined;
      setTailError(message);
      toast(message, "error");           // 立刻可见，用户马上知道"没发出去"以及为什么
      setMessages((list) => list.slice(0, -1));   // 撤掉乐观插入的那条空 assistant，不伪造一条假回复
      fillInputGuarded(text);                  // 失败回填草稿（0016 判空：等落定期间用户又打了字则只 toast）
      // 批注也要回填：否则"发送失败"等于把用户刚写的一批批注也弄丢了
      const snapshot = pendingAnnoRestore.current;
      if (snapshot !== undefined) { anno.restore(snapshot); pendingAnnoRestore.current = undefined; }
      if (pending.length > 0) { setAttachments([...pending]); attachmentsRef.current = { key: draftKey, images: [...pending] }; }
      // 评论引用也回填：否则"发送失败"等于把用户刚挑的几条评论弄丢了
      const refsSnapshot = commentRefsRef.current;
      if (refsSnapshot.length > 0) { setCommentRefs(refsSnapshot); commentRefsRef.current = refsSnapshot; }
      busyRef.current = false;
      busySessionRef.current = undefined;
      setBusy(false);
      setTurnStep(4);
      // 失败后重新拉一次消息：让"消息列表 / 批注渲染层"回到服务端事实。
      // 不这么做的话，上面那次乐观插入 + 回滚会让批注渲染层重建在 DOM 尚未稳定时发生，
      // 高亮不会重画（实测：批注数据回来了，但文字上没有颜色）。
      if (sid !== undefined) void loadMessages(agent.id, sid, undefined, { refresh: true });
    };
    try {
      const response = await fetch(`/api/agents/${agent.id}/sessions/${sid}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(pending.length > 0 ? { text, images: toRequestImages(pending) } : { text }),
      });
      if (!response.ok) {
        const error = await response.json() as { error?: { message?: string } };
        if (createdJustNow) {
          // 首条消息被明确拒绝（非 2xx）：刚建的会话里没有写入任何内容，删掉并退回草稿（2026-10-29 决策）。
          // 参考项目不删（Pi Web 靠列表过滤 + 空闲回收）；我们没有空闲回收，留着就是一个看不见也删不掉的会话。
          await fetch(`/api/agents/${agent.id}/sessions/${sid}`, { method: "DELETE" }).catch(() => undefined);
          // 乐观行回滚（T2 · P5）：会话已经不在了，行也不能留在列表里
          optimisticRows.current.delete(sid);
          setGroups((previous) => removeRow(previous, sid));
          void tailStore.deleteTails(agent.id, sid);
          const backToDraft = selectedProjectId === undefined ? undefined : `${agent.id}/${selectedProjectId}`;
          // 文字挂回项目草稿键（退回草稿后 draftKey 换成它）。
          // 先落盘再切：`setSessionId(undefined)` 会让 Composer 的 `draftKey` 变化 → 它会去读新键，
          // 所以**这一份必须写在切之前**，否则新键里还没有这段文字。
          if (backToDraft !== undefined) writeDraft(backToDraft, text);
          // resetChatState 会清评论引用（Task 0019）：退回草稿态后用户还要重发，先抓快照再回填
          const refsSnapshot = commentRefsRef.current;
          resetChatState();
          setSessionId(undefined);
          current.current = undefined;
          setTurnStep(1);
          if (pending.length > 0) { setAttachments([...pending]); attachmentsRef.current = { key: draftKey, images: [...pending] }; }
          if (refsSnapshot.length > 0) { setCommentRefs(refsSnapshot); commentRefsRef.current = refsSnapshot; }
          void reloadGroups();
          toast(`发送失败：${error.error?.message ?? "请求被拒绝"}`, "error");
          return;
        }
        fail(`[出错] ${error.error?.message ?? "请求失败"}`);
      } else {
        setTurnStep(2);   // 2/4：后端受理（202）
        /*
         * 这里**不**重取刻度。实测（2026-11-19）：202 只代表"已受理"，那一刻
         * `messagesOf()` 的投影里**还没有**这条用户消息 —— 受理后 2 秒再查 `/rail`，
         * 仍是旧的 80 条。刻度的重取点在"本轮第一个流式事件"，见 `onStreamEvent`。
         */
        // 评论引用已被这次发送消费 → 清空（失败路径不动它，用户还能重发）
        setCommentRefs([]); commentRefsRef.current = [];
        window.setTimeout(() => { if (busyRef.current) setTurnStep(3); }, 250);   // 3/4：模型处理（含等待/思考/工具/输出）

        /**
         * **受理成功**才给批注打"已消费"（用户 2026-11-04 定案）。
         *
         * 为什么在受理后而不是回合跑完之后：`consumedBy` 的语义是"这一批已经随这条用户消息发出去了"。
         * 后端一旦 202，消息就进了模型上下文；回合后续失败也不该重发这批批注
         * （重发等于让 Agent 收到两遍同样的意见）。
         */
        // consume 推迟到 loadMessages 之后：consumedBy 需要**这条用户消息的真实 id**，
        // 而 id 只有在服务端落盘、前端重新拉取后才知道（乐观插入的那条没有 id）。
        // 推迟期间：批注既不清空也不标记（失败仍会带上，符合用户规则 3）。
      }
    } catch {
      fail("[出错] 网络错误");
    } finally {
      submittingRef.current = false;
      submitSettleRef.current = undefined;   // 0016：先撤等待点再结算，新等待者不会拿到已结算的旧 promise
      settleSubmit();
    }
  }

  sendTextRef.current = sendText;      // 每次渲染刷新（跨渲染的回调走 ref，避免拿到旧闭包）

  // —— 斜杠命令（对齐 Pi CLI / Pi Web 的常用项；能力都走 Pi 原生接口） ——
  /* palette 已搬进 useComposer（Task 0017 · P5）。 */

  const copyLastAssistant = () => {
    const tail = [...messages].reverse().find((message) => message.role === "assistant" && message.text !== "");
    if (tail === undefined) { toast("没有可复制的回复", "error"); return; }
    void navigator.clipboard.writeText(tail.text).then(() => toast("已复制最后一条回复"));
  };

  const exportMarkdown = () => {
    const lines = messages.map((message) => `## ${message.role === "user" ? "用户" : "Agent"}\n\n${message.text}`);
    const blob = new Blob([`# ${sessionTitle || "会话"}\n\n${lines.join("\n\n")}`], { type: "text/markdown" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${sessionTitle || "session"}.md`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  async function compactNow() {
    if (agent === undefined || sessionId === undefined) return;
    if (busyRef.current) { toast("先打断当前回复再压缩", "error"); return; }
    const response = await fetch(`/api/agents/${agent.id}/sessions/${sessionId}/compact`, { method: "POST" }).catch(() => undefined);
    const body = response === undefined ? {} : await response.json().catch(() => ({})) as { summary?: string; error?: { message?: string } };
    if (response?.ok !== true) { toast(body.error?.message ?? "压缩失败", "error"); return; }
    toast(`已压缩上下文${body.summary === undefined ? "" : "（摘要已写入会话）"}`);
    void loadMessages(agent.id, sessionId, undefined, { refresh: true });
  }

  async function openModelPalette() {
    const response = await fetch("/api/models-config").catch(() => undefined);
    if (response?.ok !== true) { toast("读取模型清单失败", "error"); return; }
    const data = await response.json() as { providers: Array<{ id: string; models: Array<{ id: string }> }> };
    const items: ComposerCommand[] = data.providers.flatMap((provider) => provider.models.map((model) => ({
      key: `${provider.id}/${model.id}`,
      label: `${provider.id} / ${model.id}`,
      hint: "切换本会话模型",
      run: () => { void applyModel(provider.id, model.id); },
    })));
    if (items.length === 0) { toast("模型清单是空的", "error"); return; }
    // 面板是 Composer 的状态：通过命令的返回值让它打开（`run` 返回数组 = 二级面板）。
    openPaletteRef.current?.(items);
  }

  async function applyModel(provider: string, model: string) {
    if (agent === undefined || sessionId === undefined) return;
    const response = await fetch(`/api/agents/${agent.id}/sessions/${sessionId}/model`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider, model }),
    }).catch(() => undefined);
    // Pi 的 setModel 会校验 provider 有没有 API key（抛 "No API key for …"）：把真正原因告诉用户，不吞成"切换失败"
    const body = response === undefined ? {} : await response.json().catch(() => ({})) as { error?: { message?: string } };
    const ok = response?.ok === true;
    toast(ok ? `已切到 ${provider}/${model}` : (body.error?.message ?? "切换失败"), ok ? "success" : "error");
    if (ok) void loadMessages(agent.id, sessionId, undefined, { refresh: true });
  }

  async function applyThinking(level: string) {
    if (agent === undefined || sessionId === undefined) return;
    const response = await fetch(`/api/agents/${agent.id}/sessions/${sessionId}/thinking`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level }),
    }).catch(() => undefined);
    // Pi 会按模型能力夹取档位：提示里显示实际生效值（用接口回的 level，不回显入参）
    const body = response === undefined ? {} : await response.json().catch(() => ({})) as { level?: string; error?: { message?: string } };
    const ok = response?.ok === true;
    toast(ok ? `思考级别：${body.level ?? level}` : (body.error?.message ?? "切换失败"), ok ? "success" : "error");
    if (ok) void loadMessages(agent.id, sessionId, undefined, { refresh: true });
  }

  // 草稿态（还没有会话）所有命令都无法执行：置灰并说明“发送后可用”（决策 ②；参考 Open WebUI 只列可用的命令）。
  const draftMode = sessionId === undefined;
  /**
   * `/new` 的落点：**当前项目**（Task 0006）。
   *
   * 按钮已经把归属变成界面位置，但命令没有这层信息，所以它只能落到当前项目。
   * 两者走同一个 `newSessionIn()`，不出现两套“归属规则”。
   * 当前项目在列表里查不到（极少：项目刚被移除）时退回旧行为（保留当前项目不变）。
   */
  function newSessionCommand() {
    const project = groups.find((group) => group.project.id === selectedProjectId)?.project;
    if (project === undefined) { newSession(); return; }
    newSessionIn(project);
  }
  /*
   * 命令清单：**App 算好 `disabled`**，交给 Composer 显示（Task 0043）。
   *
   * `run` 的两种形态：
   * - 返回 `void` → 执行完关闭面板；
   * - 返回数组 → 那是**二级面板的选项**（`/thinking` 选档位），由 Composer 打开。
   * 这样 App 不需要碰 Composer 的 palette 状态。
   */
  const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
  /*
   * human 会话只给通用命令（0038 architect 拍板）：/compact /model /thinking /abort 是
   * AI 语义（模型/回合/压缩，human 会话里不工作也不该宣传）；/name /new /copy /export 通用保留。
   */
  const COMMANDS: ComposerCommand[] = [
    ...(agent?.kind !== "human" ? [
      { key: "/compact", label: "/compact", hint: "压缩上下文（Pi 原生 compact）", disabled: draftMode, run: () => void compactNow() },
      { key: "/model", label: "/model", hint: "切换本会话模型", disabled: draftMode, run: () => void openModelPalette() },
      { key: "/thinking", label: "/thinking", hint: "切换思考级别", disabled: draftMode,
        run: () => THINKING_LEVELS.map((level) => ({
          key: level, label: level,
          hint: meta?.thinkingLevel === level ? "当前" : "思考级别",
          run: () => { void applyThinking(level); },
        })) },
    ] : []),
    { key: "/name", label: "/name <名称>", hint: "重命名会话", disabled: draftMode, run: () => composerRef.current?.setText("/name ") },
    { key: "/new", label: "/new", hint: "新建会话", disabled: draftMode, run: () => void newSessionCommand() },
    { key: "/copy", label: "/copy", hint: "复制最后一条回复", disabled: draftMode, run: copyLastAssistant },
    { key: "/export", label: "/export", hint: "导出为 Markdown", disabled: draftMode, run: exportMarkdown },
    ...(agent?.kind !== "human" ? [
      { key: "/abort", label: "/abort", hint: "打断当前回复（Esc）", disabled: draftMode, run: () => void stop() },
    ] : []),
  ];

  /** 草稿态拒绝执行命令时的说明：/new 是“已经在新会话里”，其余是“发送后才有会话可操作”。 */
  function commandOffNotice(key: string): string {
    return key === "/new" ? "当前已在新建会话" : "发送第一条消息后，命令才可用";
  }

  async function runSlash(command: string) {
    const [name, ...rest] = command.trim().split(/\s+/);
    const arg = rest.join(" ").trim();
    if (name === "/name" && arg !== "") {
      if (agent === undefined || sessionId === undefined) { clearInput(); toast(commandOffNotice("/name"), "error"); return; }
      const response = await fetch(`/api/agents/${agent.id}/sessions/${sessionId}`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: arg }),
      }).catch(() => undefined);
      toast(response?.ok === true ? "已重命名会话" : "重命名失败", response?.ok === true ? "success" : "error");
      if (response?.ok === true) { clearInput(); void reloadGroups(); }
      return;
    }
    const hit = COMMANDS.find((item) => item.key === name);
    if (hit !== undefined) {
      // 手敲命令也要拦：否则 "/model" 会被当成一条消息发出去（草稿态没有会话可操作）
      if (hit.disabled === true) { clearInput(); toast(commandOffNotice(hit.key), "error"); return; }
      clearInput(); hit.run(); return;
    }
    toast(`未知命令 ${name}（按 / 看列表）`, "error");
  }

  /**
   * 打断（Esc / 停止钮）。
   *
   * 与 Pi CLI 对齐（Task 0007 · A2）：重试退避期间按 Esc，只取消"这次自动重试"，
   * 不打断整轮 —— Pi CLI 在这里调的是 `abortRetry()` 而不是 `abort()`
   * （interactive-mode.ts:3749-3752）。原因：重试中用户的意图通常是"别试了，我自己来"，
   * 而不是"这一轮整个不要了"。没在重试时才退回整套打断语义。
   *
   * ## 回执必须是事实，不是中间态（Task 0047）
   *
   * 旧实现只要 `response.ok` 就写「已请求打断」，而服务端在**空闲会话**上也回 200 ——
   * 于是那一轮 30 秒前就结束了，用户还是能反复点出一模一样的"成功"
   * （`evidence/backend-timeline.txt`）。现在分三层：
   * 1. 本地就不忙（没有可打断的）→ **不发请求**，直接说事实并收尾；
   * 2. 服务端回 `aborted: false` → 同一句话，并本地收尾（服务端已经确认不在跑）；
   * 3. 服务端回 `aborted: true` → 「已停止这一轮」（`done` 事件随后收尾）。
   * 文案与分档只在 `api/running-verdict.ts` 一处生成，不在页面里再拼一套。
   */
  async function stop() {
    /*
     * **不清队列**：打断（用户 2026-11-30）"不自动下发队列消息，需要手动触发"——
     * 队列还在，用户点「继续发送」才发。这里本地清掉会让队列凭空消失（服务端那份还在）。
     */
    if (agent === undefined || sessionId === undefined) return;
    if (retry !== undefined) {
      const retryResponse = await fetch(`/api/agents/${agent.id}/sessions/${sessionId}/retry/abort`, { method: "POST" }).catch(() => undefined);
      if (retryResponse?.ok === true) {
        // 服务端会在随后发 retry_end(success=false)，由它统一清 retry 状态；这里只给反馈
        toast("已取消自动重试", "success");
        return;
      }
      // 409 not_retrying：已经不在重试了 → 落到下面按整套打断处理
    }
    /*
     * 本地说不在跑 → 没有可打断的东西，不发那个必然 200 的请求。
     * 判据用 `busy` **且属于这个会话**（C120：别人的回合不归我收拾）。
     * 收尾走同一条路：既然服务端事实与事件都已说结束，把本地状态摆正。
     */
    if (!busyBelongsTo(busySessionRef.current, sessionId) || !busyRef.current) {
      settleLocalTurn("这一轮已经结束了，没有可打断的回复");
      const text = abortOutcomeText({ kind: "already-idle" });
      toast(text.text, text.tone);
      return;
    }
    const response = await fetch(`/api/agents/${agent.id}/sessions/${sessionId}/abort`, { method: "POST" }).catch(() => undefined);
    const body = response?.ok === true
      ? await response.json().catch(() => ({})).then((value) => (typeof value === "object" && value !== null ? value : {}))
      : {};
    const outcome = abortOutcomeOf({
      ok: response?.ok === true,
      ...(response !== undefined ? { status: response.status } : {}),
      ...(typeof body.aborted === "boolean" ? { aborted: body.aborted } : {}),
    });
    /*
     * 服务端明确说没有可打断的东西 → 它已经给了真相（这一轮不在跑），本地必须跟着收尾。
     * 不断言"已请求打断"：那句话在用户眼里等于"马上会停"，而实际上什么都没发生。
     */
    if (outcome.kind === "already-idle") settleLocalTurn("这一轮已经结束了，没有可打断的回复");
    const text = abortOutcomeText(outcome);
    toast(text.text, text.tone);
  }

  /**
   * 把本地“这一轮还在跑”的状态收掉（Task 0047）。
   *
   * 与 `finishFocused` 的收尾同源：`busy=false` + `turnStep=4`；但它**不重载消息、不重取刻度**——
   * 调用它的场合已经知道内容不再变（服务端确认不在跑），重取只会把旧缓存又画一遍。
   * `streaming` 一并清：残留的 `true` 会让 `shouldSettleStopped` 永远拒绝收尾。
   */
  function settleLocalTurn(reason: string): void {
    if (busyRef.current || streaming.current) logger.warn("run", "settle-local", { reason, sessionId: current.current });
    busyRef.current = false;
    busySessionRef.current = undefined;
    streaming.current = false;
    selfSentRef.current = undefined;   // 回合已收束：发送标记作废
    activeTurnIdRef.current = null;
    setBusy(false);
    setTurnStep(4);
    setRetry(undefined);
  }

  /** 恢复三分支（协议 FR-13）：先对账(1.2 端点/JSONL 兜底)再定文案 —— 已完成 / 中断(带重发) / 不可知·按丢失处理 */
  async function reconcileLostRun(fallbackReason: string, target?: { agentId: string; sessionId: string }) {
    const aid = target?.agentId ?? agent?.id; const sid = target?.sessionId ?? sessionId;
    if (!busyRef.current) return;
    if (aid === undefined || sid === undefined) { recoverLostRun(fallbackReason); return; }
    // C120：只对账 busy 所属、且仍是当前会话的那一轮；切走之后晚到的对账不得改新会话
    if (busySessionRef.current !== sid || sid !== current.current) return;
    logger.warn("run", "reconcile-lost", { reason: fallbackReason, sessionId: sid, turnId: activeTurnIdRef.current ?? undefined });
    try {
      const data = await (await fetch(`/api/agents/${aid}/sessions/${sid}/turns/last`)).json() as { turn?: { state: string } | null };
      if (sid !== current.current) return;   // 等响应期间已切走：不得改新会话（C120）
      const state = data.turn?.state;
      if (state === "done") {
        // 分支1：已完成（响应在下方）—— 不再是"错误"提示
        busyRef.current = false; busySessionRef.current = undefined; streaming.current = false; setBusy(false);
        selfSentRef.current = undefined;   // 对账收尾：发送标记作废
        activeTurnIdRef.current = null;
        setTurnStep(4); setRetry(undefined);
        setTurnStatus({ text: "本轮已完成：连接恢复时对账成功，结果在下方" });
        toast("本轮已完成：连接恢复时对账成功，结果在下方", "success");
        void loadMessages(aid, sid, undefined, { refresh: true });
        return;
      }
      if (state === "running") {
        // 分支3：仍在运行（快照/连接恢复竞态）—— 保持生成态不清不动
        lastEventAtRef.current = Date.now();
        return;
      }
      recoverLostRun("受理之后中断：后端已不再运行这一轮（带重发）", { agentId: aid, sessionId: sid });   // 分支2：lost/无回合
    } catch {
      recoverLostRun(fallbackReason, { agentId: aid, sessionId: sid });   // 端点不可达：退回旧文案（保守）
    }
  }

  /** 运行"跑丢了"（后端重启 / 断线）：清生成态、重载消息，尾部空回复处会给重试。 */
  function recoverLostRun(reason: string, target?: { agentId: string; sessionId: string }) {
    const aid = target?.agentId ?? agent?.id;
    const sid = target?.sessionId ?? sessionId;
    if (!busyRef.current) return;
    if (sid !== undefined && busySessionRef.current !== sid) return;   // 不收拾别人的回合
    logger.warn("run", "recover-lost", { reason, sessionId: sid });
    activeTurnIdRef.current = null;
    busyRef.current = false;
    busySessionRef.current = undefined;
    streaming.current = false;
    selfSentRef.current = undefined;   // 判丢收尾：发送标记作废
    setBusy(false);
    setTurnStep(4);
    setRetry(undefined);
    setTurnStatus({ text: reason });
    toast(reason, "error");
    if (aid !== undefined && sid !== undefined && sid === current.current) void loadMessages(aid, sid, undefined, { refresh: true });
  }

  // Esc 打断（不在输入法组字、没有对话框打开时）；生成中每 5s 检查一次心跳
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || composingRef.current || !busyRef.current) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      event.preventDefault();
      void stop();
    };
    document.addEventListener("keydown", onKeyDown);
    const timer = setInterval(() => {
      if (!busyRef.current || lostCheckRef.current) return;
      if (lastEventAtRef.current === 0) return;
      if (Date.now() - lastEventAtRef.current <= 60_000) return;
      // 判丢前先问后端"这一轮还在跑吗"：模型很慢/无流式时，60 秒没有事件不等于丢了
      const agentId = ctx.current.agentId;
      const sid = busySessionRef.current;
      if (agentId === undefined || sid === undefined || sid !== current.current) return;
      lostCheckRef.current = true;
      void (async () => {
        try {
          const response = await fetch(`/api/agents/${agentId}/sessions/${sid}`);
          const data = await response.json() as { meta?: { running?: boolean } };
          if (data.meta?.running === true) { lastEventAtRef.current = Date.now(); return; }   // 还活着：再给一个窗口
          void reconcileLostRun("受理之后中断：后端已不再运行这一轮（进程重启或连接断开）", { agentId, sessionId: sid });
        } catch {
          lastEventAtRef.current = Date.now();   // 连后端都查不到：先不判丢，等下一个窗口
        } finally {
          lostCheckRef.current = false;
        }
      })();
    }, 5000);
    return () => { document.removeEventListener("keydown", onKeyDown); clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function send() {
    // 只在**动作发生时**读一次（不进渲染、不进依赖表）：Composer 持有文字。
    const raw = (composerRef.current?.getText() ?? "").trim();
    // 斜杠命令优先：有命令就走命令，不掺批注（命令是会话动作，不是对话内容）
    if (raw.startsWith("/")) { clearInput(); void runSlash(raw); return; }

    /**
     * 检视评论引用（A8/G3）：发送时**在这里**合成文本（同一条 `commentsToText`），
     * 与批注共用"一次模型调用"的原则（N 条合一条消息，不 N 次调用）。
     * 合成顺序：评论 → 批注 → 用户自己写的话（越靠近用户输入越"新"，与批注同一套约定）。
     */
    const pendingRefs = commentRefsRef.current;
    const refsText = pendingRefs.length === 0 ? "" : commentsToText(pendingRefs.map((ref) => ({ ...ref, replies: ref.replies ?? [] })));

    /**
     * 只发**待发送**的批注（用户 2026-11-04 定案）。
     *
     * `consumedBy` 有值 = 这条记录已经完成生命周期，**永不重发**；
     * `supersededBy` 有值 = 它被新版本取代了，只显示最新那条。
     *
     * **状态跟记录走、不跟内容走**：用户重新编辑产生的是新记录，
     * 即使文字和旧记录一模一样，它也是 pending，必须能再发。
     * 所以这里只判 id/状态，**不做任何内容比对**。
     */
    /** 三路内容合成：评论引用 + 批注 + 用户输入，最终只发**一条**消息 */
    const composeText = (base: string): string => {
      const parts = [refsText, base].filter((part) => part.trim() !== "");
      return parts.join("\n");
    };

    const pendingAnnos = annoOrdered.filter((a) => a.consumedBy === undefined && a.supersededBy === undefined);
    if (pendingAnnos.length > 0) {
      const annosText = annotationsMessage(pendingAnnos, {
        order: messages.map((m) => m.id).filter((id): id is string => id !== undefined),
      });
      // 全是"功能"标记（存档/待办）时 annosText 为空：它们不发给 Agent（用户 2026-11-03）。
      // 这时若用户也没写字，就没有可发的内容——不发，也不清空批注（清空等于把用户的分类丢了）。
      if (annosText === "") {
        if (raw !== "" || refsText !== "") void sendText(composeText(raw));
        return;
      }
      const merged = composeText(raw === "" ? annosText : `${annosText}\n${raw}`);
      // 失败要能重发：记下这一批的 id 与当时的内容（回滚用）。
      pendingAnnoRestore.current = [...anno.annotations];
      pendingConsumeIdsRef.current = pendingAnnos.map((a) => a.id);
      // 不再 die 掉全部批注：它们要保留（MarkBar 常驻），只是下面打上"已消费"
      void sendText(merged);
      return;
    }

    if (raw !== "" || refsText !== "") void sendText(composeText(raw));
  }

  const currentGroup = groups.find((group) => group.project.id === selectedProjectId);
  /**
   * 当前打开的会话：**跨项目扁平查找**，不是从「选中项目」的分组里找。
   *
   * 为什么（Task 0011 的根因）：`selectedProjectId` 与 `sessionId` 是两份独立状态 ——
   * 点另一个项目的会话行、或点另一个项目的分组头，两者就会不一致；从选中项目的分组里
   * `find` 当前会话必然落空，头部大字标题于是变成空、回落产品名「Life OS」。
   * 会话自带项目归属（session ∈ Agent × Project），查它不需要先知道"当前项目"。
   */
  const currentSessionItem = findSessionRow(groups, sessionId);
  /**
   * 头部大字标题（`header h1`）：**只来自会话自己**，与列表同一份派生（Task 0011）。
   *
   * 改前的写法是 `sessionTitle !== "" ? sessionTitle : "Life OS"` —— 产品名兜底。
   * 产品名不是这条会话的任何信息：一旦出现，就说明"选中项目 ≠ 会话所属项目"，
   * 用户看到的却是一个像标题的假名字。规则已抽进 `headerTitleOf()`（纯函数，单测锁住）。
   */
  const sessionTitle = currentSessionItem?.title.display ?? "";
  /*
   * `resolving` 期间标题留空（Task 0019）：恢复/切换还没落定，写「新会话」是一个会被推翻的结论。
   * 留空不是缺陷——它精确表示"还没有确定的事实"，200ms 后填上真名字。
   */
  /** 标题的**唯一**来源：`headerTitleOf()`（纯函数，单测锁住；room 已删，没有第二来源）。 */
  const headerTitle = headerTitleOf({ sessionId, displayTitle: sessionTitle, resolving });
  /** 聊天区表面（Task 0019）：纯函数判定，页面只按结论画。 */
  const surfaceMode = coldStart ? "cold" as const : "navigate" as const;
  const chatSurface = chatSurfaceOf({
    mode: surfaceMode,
    resolving, sessionId, selectedProjectId, messagesLoading, messageCount: messages.length,
    ...(loadFailure !== undefined ? { loadFailure } : {}),
    // 项目级空态的文案要区分"有 11 条对话"与"一条都没有"（P1-S2）：计数就来自列表数据本身
    projectSessionCount: groups.find((group) => group.project.id === selectedProjectId)?.sessions.length ?? 0,
  });

  /**
   * 头部项目段：**会话自己的项目**优先（Task 0011）。
   *
   * `selectedProjectId` 与 `sessionId` 是两份独立状态：点另一个项目的会话行 / 分组头之后
   * 两者就会不一致。旧写法用 `currentGroup`（选中项目）冒充会话的项目，于是 lifeos 的会话
   * 在头部显示成 `workspace`。无会话（草稿）时才用选中项目 —— 那时它是唯一事实。
   */
  const headerProjectName = currentSessionItem?.project.name ?? currentGroup?.project.name ?? "";
  /**
   * 头部 feature 段：显示规则只在 `featureLabelOf()` 一处（`f-default` →「默认」、
   * 有 title → title、有 id 无 title → id、无 task → undefined 即段缺席）。
   */
  const headerFeatureName = featureLabelOf(currentSessionItem?.task)?.text;
  /**
   * 小组标记（0006c2）：当前会话的 Task 有没有组（判据只走 `groupIdOf` 一处）。
   *
   * 数据 = 会话行 `task` 上的 `groupId`（`group.json` 的投影）。缺字段 / 空串 → 不显示，
   * 不写「（无）」——「未知」与「没有」都不是「有组」这个事实（任务书 §2 行 2）。
   * 草稿态（无会话）不显示：默认 Task 的组还不在任何前端数据里，不能拿「没拿到」当结论。
   */
  const currentTaskGroupId = groupIdOf(currentSessionItem?.task);

  // 头部 task 段：有会话用**会话行自己的** Task（标题随行一起下发，不用再查），
  // 无会话用项目默认 Task（纯函数规则见 header-strip.ts 的 headerTaskOf）。
  const headerTaskScope = { agentId: agent?.id ?? "", projectId: currentGroup?.project.id ?? selectedProjectId ?? "workspace" };
  const projectDefaultTask = projectDefaultTasks[taskTitleKey(headerTaskScope.agentId, headerTaskScope.projectId, "default")];
  const headerTask = headerTaskOf({
    hasSession: sessionId !== undefined,
    sessionTaskId: currentSessionItem?.task?.id,
    ...(currentSessionItem?.task?.title !== undefined ? { sessionTaskTitle: currentSessionItem.task.title } : {}),
    ...(projectDefaultTask !== undefined ? { projectDefaultTask } : {}),
  });

  // 无会话时头部也要有 task 段：显示**项目默认 Task**（新建会话必然绑到它，见 headerTaskOf 的注释）。
  // 有会话时不拉这个列表——会话的 Task 由它自己的行对象决定，拿默认顶上会撒谎。
  useEffect(() => {
    // `/api/agents/:id/projects/:pid/tasks` 是 owner-only（W3：访客页 403 的来源之一）——访客不拉。
    if (!isOwner) return;
    const aid = agent?.id;
    const pid = currentGroup?.project.id ?? selectedProjectId;
    if (aid === undefined || pid === undefined || sessionId !== undefined) return;
    const key = taskTitleKey(aid, pid, "default");
    if (projectDefaultTasks[key] !== undefined) return;
    if (!shouldRequest(requestedDefaultTasks.current, key)) return;
    let cancelled = false;
    void fetch(`/api/agents/${aid}/projects/${pid}/tasks`)
      .then((response) => response.ok ? response.json() as Promise<{ items?: TaskItem[] }> : undefined)
      .then((data) => {
        if (cancelled || data?.items === undefined) return;
        // 200 就算请求过：项目还没有默认 Task 时缓存也补不上，不记就是死循环。
        requestedDefaultTasks.current.add(key);
        const fallback = data.items.find((task) => task.isDefault === true);
        if (fallback === undefined) return;   // 项目还没有默认 Task：该段缺席，不编造
        setProjectDefaultTasks((previous) => ({
          ...previous,
          [key]: {
            id: fallback.id,
            title: fallback.title,
            ...(fallback.featureId !== undefined ? { featureId: fallback.featureId } : {}),
          },
        }));
      })
      .catch(() => { /* 失败可见性：该段缺席即可；没有默认 Task 时也不重发 */ });
    return () => { cancelled = true; };
  }, [agent?.id, currentGroup?.project.id, selectedProjectId, sessionId, projectDefaultTasks]);

  /**
   * 会话行的显示标题（Task 0015 · T18）。
   *
   * 修复前后：`item?.title ?? ""` —— 没有标题时渲染**空**，比显示 id 更糟
   * （一行空白，用户不知道那是什么）。现在回落到 `会话 <id 前 8 位>`：
   * id 前 8 位是 Pi session id 的时间有序前缀，同一列表内足以区分。
   *
   * 显示规则（07-id-normalization.md §5）：界面永远优先显示可读名；
   * 只有在没有名字时才显示 id，并且**加视觉区分**（等宽 + 弱色），让人知道"这是 id 不是名字"。
   */
  /**
   * 显示用标题（任务 0005）：**直接用后端算好的 `title.display`**，前端不再自己削。
   *
   * 以前这里是 `shortTitleOf(item.title).slice(0, 50)` —— 与后端各算一遍，
   * 同一条会话在列表与头部可能显示成两个不同的名字（01 §3 第 5 条）。
   * 现在规则只在 `src/row-activity.ts` 的 `displayTitleOf()` 一处。
   */
  const titleOf = (item?: SessionItem) => {
    const display = item?.title.display ?? "";
    return display !== "" ? display : `会话 ${(item?.sessionId ?? "").slice(0, 8)}`;
  };
  /** 这一行是不是"没有名字、只能显示 id"（决定要不要加等宽/弱色）。 */
  const isIdFallback = (item?: SessionItem) => (item?.title.raw ?? "").trim() === "";
  /*
   * 会话属于哪个 feature 的显示规则（Task 0009）：一处纯函数 `featureLabelOf()`——
   * `f-default` 显示「默认」、有 `featureTitle` 显示名字、读不到名字回落 id、没有 task 不显示。
   * 组件与测试都不再自己判这些分支。
   */
  /*
   * 这一行的**所有者 Agent**（Task 0006 · reviewer P0）：跨 Agent 子行属于**别的 Agent**，
   * 拼读取与写回的 URL 必须用它；用当前 Agent 会打到当前 Agent 的目录，实测 26 条外来行里 22 条点不开。
   *
   * 前向兼容：`agentId` 由后端（0005 跨 Agent 子树）补；合并前自动回落当前 Agent（行为与今天完全一致），
   * 合并后**不改前端**就生效。判据里**不**拿它参与建树（树只认 `parentSessionId`，M3 已锁）。
   */
  const rowAgentIdOf = (item?: SessionItem): string | undefined =>
    (item as (SessionItem & { agentId?: string }) | undefined)?.agentId ?? agent?.id;
  /**
   * 降级行的一句话原因（Task 0006 · reviewer P1：`row.unreachable` 后端给了、前端不消费）。
   * 后端形状是 `unreachable?: string`，**已经是给人读的原因**，前端不再拼第二份文案。
   * 为什么必须有：父会话里登记着一条边、界面上却是一行空白，用户只会以为功能坏了（护栏四）。
   */
  const rowUnreachableOf = (item?: SessionItem): string | undefined => {
    const reason = (item as (SessionItem & { unreachable?: string }) | undefined)?.unreachable;
    return reason === undefined || reason === "" ? undefined : reason;
  };
  /** 所有者 Agent 对象；列表里查不到就用最小形状（id 当名字），**不猜**别的 Agent 的显示名。 */
  const agentFor = (agentId: string | undefined): Agent | undefined => {
    if (agentId === undefined) return agent;
    // 0038：human 实体（u-…）不在 agents（派生时滤掉）——先查实体名册拿真名，再回最小形状。
    const entity = entities.find((entry) => entry.id === agentId);
    if (entity !== undefined) return entity;
    return agents.find((entry) => entry.id === agentId) ?? { id: agentId, name: agentId };
  };
  /** 当前打开的会话：上面 `findSessionRow(groups, sessionId)` 已算好（跨项目查找，唯一一处）。 */

  /*
   * 会话的对端（Task 0015 · T17；Task 0082 修订）。
   *
   * 行对象的 `peer` 是**后端 join 好的对端事实**（`lifeos_peer`），对象或 null。
   * 原来这里还有一步“回落当前侧栏 Agent”（用户↔Agent 的对端 = 会话属主，T17）——
   * 跨 Agent 子行（0005）出现后，位置推断身份不再可靠（0082 的缺陷现场）；
   * 且两个消费点（行 meta、header peer 段）都有 `peer != null` 守卫，回落分支从未被真正需要。删除。
   * 行头叠头像已改读 `item.participants`（后端事实），不再经过这里。
   */
  const peerOfSession = (sid: string) =>
    groups.flatMap((group) => group.sessions).find((item) => item.sessionId === sid)?.peer;

  const folded = box.folded;
  // 图标轨常驻（VS Code Activity Bar 范式）：高亮 = 该列展开；点当前图标 = 收起；点未展开的 = 展开。
  // 展开前若右侧（完整历史/文件面板）开着，先关掉它——宽度预算同一套，避免挤爆聊天区。
  function toggleRail(key: "nav" | "groups") {
    // 设置/工作台开着时，点任何 rail 项都**先退出它**（用户 2026-11-09：不要"只能再点设置才能退出"）。
    // 退出后按原逻辑处理该列，用户视线直接落到他点的那一列上。
    if (settingsOpen) setSettingsOpen(false);
    if (workbenchOpen) setWorkbenchOpen(false);
    const open = key === "nav" ? showNav : showGroups;
    const set = key === "nav" ? setShowNav : setShowGroups;
    if (open) { set(false); return; }
    if (history !== undefined) closeHistory();
    else if (panelOpen) setPanelOpen(false);
    set(true);
  }
  /**
   * rail 内容（Task 0009 · 布局模型 L1；2026-11-09 用户二次裁决后定稿；Task 0023 · S1 加工作台）。
   *
   * **顶部身份 + 两个列开关 + 一个功能页 + 一个动作**：
   * - `我`（顶部头像）：**当前页 = 用户工作台**（aria-current）；点击 = 进/出工作台。
   *   与设置互斥：打开一方时先关另一方（两张全页表面不能叠）。
   * - `助手`（toggle，showNav）：高亮 = 助手列展开，点击 = 开关该列（与改动前完全一致）；
   *   工作台开着时不高亮（那两列不在场），点击 = 退出工作台并展开该列。
   * - `对话`（toggle，showGroups）：同上。
   * - `⊞ 写一条`（action）：弹「写一条」模态（S2 发布工具的界面先形）；点击后弹模态并返回。
   * - `设置`（tab，settingsOpen）：高亮 = 当前在设置页，点击 = 进/出设置（rail 底部）。
   *
   * 为什么不把两个列合并成一个「对话」tab（上一版试过）：Agent × Project × Session 三级里，
   * 助手列与会话列是**两个可各自收起的列**——用户 2026-11-09：
   * 「这里的会话按钮还是不能少的，这是我们跟其他的项目不一样的，相当于你把我们之前的功能都减少了」。
   * 所以 rail 保留"列开关"这一层能力，同时用 `mode` 区分它与"功能页"（设置）。
   */
  const railGroupsAll = [
    {
      id: "me",
      sep: true,
      items: [
        {
          key: "workbench", label: "我的工作台", active: workbenchOpen,
          icon: profile === undefined
            ? <span className="h-6.5 w-6.5 animate-pulse rounded-full bg-hover" aria-hidden="true" />
            : <UserAvatar profile={profile} size={26} />,
          onClick: () => {
            if (settingsOpen) setSettingsOpen(false);
            setWorkbenchOpen((open) => !open);
          },
        },
      ],
    },
    {
      id: "columns",
      items: [
        {
          key: "nav", label: "助手", mode: "toggle" as const, active: !workbenchOpen && showNav,
          icon: agent === undefined
            ? <AppIcon name="message-circle" size={18} />
            : <AgentAvatar id={agent.id} name={agent.name} avatar={agent.avatar} size={20} />,
          onClick: () => toggleRail("nav"),
        },
        {
          key: "groups", label: "对话", mode: "toggle" as const, active: !workbenchOpen && showGroups,
          icon: <AppIcon name="message-circle" size={18} />,
          onClick: () => toggleRail("groups"),
        },
      ],
    },
  ];
  const railBottom = [
    {
      // mode:"action"（底座 ③）：点击弹模态后返回，rail 上没有“当前在某页”的事实，不驻留
      key: "compose", label: "写一条", mode: "action" as const, active: false,
      icon: (
        <span aria-hidden className="flex h-7 w-7 items-center justify-center rounded-full bg-accent-solid text-white">
          <AppIcon name="plus" size={16} />
        </span>
      ),
      onClick: () => setComposeOpen(true),
    },
    {
      key: "settings", label: "设置", mode: "tab" as const, active: settingsOpen && !workbenchOpen,
      icon: <AppIcon name="settings" size={18} />,
      onClick: () => {
        // 两张全页表面互斥：进设置先出工作台（反之在工作台那个入口判）
        if (workbenchOpen) setWorkbenchOpen(false);
        setSettingsOpen((open) => !open);
      },
    },
  ];

  /** Agent 级注意点（任务 0007）：该 Agent 下有会话在跑 → 运行点；有完成未读 → 未读点。 */
  // 状态映射（任务 0008）：会话 → 项目 → Agent 的运行与未读全部由同一份会话事实派生
  /**
   * 聚合的输入 = **全部 Agent 的会话四态**（Task 0005 · 2026-11-04 修）。
   *
   * 此前只喂 `groups`（当前选中 Agent 的会话）→ 左侧助手列里没点进去的 Agent 永远没数字，
   * 表现为"切到哪个 Agent 才有数字"，助手列失去"一眼看出谁有动静"的用途。
   *
   * 三个来源合并（优先级从低到高，后面的覆盖前面的）：
   *   ① `runFacts` 的跨 Agent 事实：SSE 快照的 `running`/`unread` + `turn`/`error` 事件
   *      → 覆盖**所有** Agent（这是助手列能显示数字的关键）；
   *   ② 当前 Agent 的 `groups`：带完整 `activity`（服务端四态，含 failure 的 detail）
   *      → 覆盖 ①，因为同一会话这里的信息更全。
   *
   * 为什么不给每个 Agent 各打一次 `/sessions`：13 个 Agent × 全扫 JSONL，
   * 违背本任务"不为展示重复取数"；而 SSE 已经把跨 Agent 的事实推过来了，零请求。
   */
  /**
  /**
   * 聚合输入 = **逐会话状态数出来的**（2026-11-04 状态机重写）。
   *
   * `sessionSlots` 是唯一事实源：每条会话在 running / unreadDone / unreadError 里最多占一格，
   * 不占 = 不计数。这里只是把它按 Agent × 项目数一数 —— 没有计数器，所以不会漂移。
   *
   * 快照到达时用它重建（服务端是全量事实）；`row` 补丁到达时用 `applySlotFromPatch` 改单条。
   * 两条路径写的是**同一份数据的不同部分**，不会互相覆盖。
   */
  const agentAggregate = (() => {
    const buckets = new Map<string, { agentId: string; projectId?: string; running: number; unreadDone: number; unreadError: number }>();
    for (const { agentId: aid, projectId: pid, slot } of sessionSlots.values()) {
      const key = `${aid}\u0000${pid ?? ""}`;
      let entry = buckets.get(key);
      if (entry === undefined) {
        entry = { agentId: aid, ...(pid !== undefined ? { projectId: pid } : {}), running: 0, unreadDone: 0, unreadError: 0 };
        buckets.set(key, entry);
      }
      entry[slot] += 1;
    }
    return [...buckets.values()];
  })();
  const statusFacts: StatusFacts = {
    aggregate: agentAggregate,
    sessions: Object.fromEntries(
      groups.flatMap((group) => group.sessions.map((item) => [
        item.sessionId,
        { meta: { agentId: agent?.id ?? "", projectId: group.project.id }, activity: item.activity },
      ])),
    ),
  };

  /**
   * 滚动位置恢复（S5）：列表渲染完（groups 有内容）后恢复一次。
   * 只用 sessionStorage（同一标签页），刷新后仍有效、关标签页即清——不会让用户下次打开停在半截。
   */
  useEffect(() => {
    const el = agentListRef.current;
    if (el === null || agent?.id === undefined || groups.length === 0) return;
    let cancelled = false;
    // 双 rAF：等布局稳定（列表渲染完、字体应用完）再恢复，否则 scrollTop 会被后续布局重置为 0
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled || agentListRef.current === null) return;
        try {
          const saved = sessionStorage.getItem(`lifeos.scroll.agents.${agent.id}`);
          if (saved !== null && Number(saved) > 0) agentListRef.current.scrollTop = Number(saved);
        } catch { /* 隐私模式 */ }
      });
    });
    return () => { cancelled = true; };
  }, [agent?.id, groups.length]);

  const derived = deriveStatus(statusFacts, { agentId: agent?.id, sessionId, visible: document.visibilityState === "visible" });
  /*
   * 两列的表面（Task 0019）：骨架 / 真空态 / 内容三选一，由纯函数判定（`api/boot-state.ts`）。
   * 页面不写条件组合——写在这就只剩"按结论画"，不会再有人加出"骨架 + 真实行同框"那种组合。
   */
  const sessionRowCount = groups.reduce((sum, group) => sum + group.sessions.length, 0);
  /** 房间总未读（助手列入口的绿点）：列表未取回/读失败时不给（未知不当 0）。 */
  const roomsUnread = roomsSummary?.unread ?? 0;
  // 0079：访客 boot 决定助手列的第三态（failed ≠ 空）；owner 传 undefined → 与原 listSurfaceOf 同值。
  const agentSurface = guestAgentSurfaceOf({ boot: guestTransport ? guestBoot : undefined, ready: agentsReady, count: agents.length, mode: surfaceMode });
  const sessionSurface = listSurfaceOf({ ready: groupsReady, count: groups.length, mode: surfaceMode, failed: groupsFailure !== undefined });
  /** 日期分桶的 now：每次渲染取一次（跨天后的首次重渲染自动迁移桶，拍板 D2）。 */
  const now = new Date();
  const leftColumns = (
    <>
      {!folded.nav && (
        <>
          {/* 列自己画右缘 1px 边（Task 0006）：不再由把手盒子充当分界。
              `relative` 是把手绝对定位的锚点；把手 overflow 到列外 4px，不占布局宽度。 */}
          <ResizeColumn resizeKey="c1" width={box.c1} ariaLabel="助手列" onStart={(event) => beginDrag("c1", event)}
            className="flex-col border-r border-nav-line bg-nav-bg">
            <ColumnHeader label="助手" count={columnCountOf({ ready: agentsReady, count: agents.length })} onHide={() => setShowNav(false)} />
            {/*
              房间入口（R1 · F1）：助手列最上方，与助手行同一套 Row / 选中语言。

              **必须在 `agent-rows` 滚动容器之外**：
              `[data-shot-mask="agent-rows"] [role="button"]` 是既有测试抓「第一个助手行」的锚点
              （ui-contract / boot-frames / layer-paint / session-tree 都这么用）。
              把房间行塞进去，它们会把房间当成助手点。

              仅主人可见：B1 的 `/api/rooms` 全 owner-only（访客 403），对访客画入口 = 假控件。
              未读绿点与助手行的状态点同一语言；加载前不画（未知不是 0）。
            */}
            {isOwner && (
              <div className="shrink-0 px-2 pb-1">
                <Row testId="rooms-entry" selected={roomsMode} onClick={openRooms}
                  status={roomsUnread > 0
                    ? <span className="h-1.5 w-1.5 rounded-full bg-success" data-state-dot="room-unread" title={`${roomsUnread} 条房间未读`} />
                    : undefined}>
                  <span className="flex h-5.5 w-5.5 shrink-0 items-center justify-center rounded-full bg-wash-chip text-ink-500">
                    <AppIcon name="users" size={14} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">房间</span>
                </Row>
              </div>
            )}
            {/*
              * 用户段（0001 · 用户树）：**置顶**——owner 视觉第一（用户原话"我要在列表里"）。
              * **必须在 agent-rows 滚动容器之外**（T1a 锚点不变）：
              * `[data-shot-mask="agent-rows"] [role="button"]` 是 6 个测试文件的"第一个助手行"锚点，
              * 用户行若进容器会把它顶到第一，全部点错而红（0038 活性实测：T1a + 首行点击双双红）。
              * 段内 = owner 行 + 访客组（D-A 拍板：owner 行不展开 agents——平铺段就是他的 agents，
              * 不做两套入口；只有访客展开"人 → 共享 agents → 会话"）。
              * 无 human 时不渲染（结构性缺席：老 fixture 零行为差）。用户行无 actions。
              */}
            {entities.some((entry) => entry.kind === "human") && (
              <div data-testid="user-rows" className="shrink-0 border-b border-nav-line px-2 pb-2 pt-1">
                <p className="px-1 pb-1 text-micro font-medium text-nav-muted">用户</p>
                <div className="space-y-0.5">
                  {/* 显示名 = 实体 name（载体唯一，P0-D）。自我小标已删（0008）；静态门禁禁止它回流。
                      点人行 = selectHuman（与助手行同构；0013 撤销 T10 的「跳设置改名」特例——
                      §3.14 用户也是 Agent，kind 不产生特例行为）；改名入口在设置「我」分区，不占人行点击。
                      状态 = 未读/失败两格（humanStatus 丢弃 running——人不跑模型，§3.10.1）。 */}
                  {entities.filter((entry): entry is Agent & { kind: "human" } => entry.kind === "human").map((entry) => (
                    <Row key={entry.id} testId={`user-row-${entry.id}`} selected={agent?.id === entry.id}
                      status={<StatusMarks status={humanStatus(derived.agents[entry.id])} unit="会话" />}
                      onClick={() => void selectHuman(entry)}>
                      <span className="relative shrink-0">
                        {/* human 实体（T1）无 avatar 字段 → null；形状与 UserAvatar 的 profile.avatar 不同源，不硬转。 */}
                        <UserAvatar profile={{ id: entry.id, name: entry.name, avatar: null }} size={22} />
                        <AvatarBadge kind="human" size={22} />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    </Row>
                  ))}
                </div>
                {/*
                 * 访客组（D-C）：从第二列挪入——「左栏 = 房间入口 + 人列表」，访客是人。
                 * 组件保留（邀请码分组/撤销态/孤儿组），只换挂载点（C496：不重写）；
                 * 展开内新增 agents 层（grants 白名单，见组件内注释）。props 原样（onOpen 链路不变）。
                 */}
                {caps.canAdmin && sessionSurface !== "loading" && (
                  <LazyPanel loading={null}>
                    <GuestOwnerGroup onOpen={(openAgentId, openSessionId) => {
                      const owner = agentFor(openAgentId);
                      if (owner !== undefined) void openSession(owner, openSessionId);
                    }} onOpenInviteEdit={(inviteId) => {
                      // 0039（T4c）：组头「设置」→ 打开设置·访客并展开该码的编辑表单（焦点码一次性下发）。
                      setSettingsOpen(true);
                      setSettingsSection("guest");
                      setGuestFocusInvite(inviteId);
                    }} onOpenUserConfig={(userId) => {
                      // 0044（B4 · D2）：用户行「去设置」→ 打开设置·访客并展开该用户的配置（焦点用户一次性下发）。
                      setSettingsOpen(true);
                      setSettingsSection("guest");
                      setGuestFocusUser(userId);
                    }} />
                  </LazyPanel>
                )}
              </div>
            )}
            {/* 助手行是用户数据（名字、增减助手都会变）：截图基线只比骨架（规范 2.9） */}
            <div ref={agentListRef} onScroll={onAgentListScroll} className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2" data-shot-mask="agent-rows">
              {/*
                * 骨架与真实行**结构互斥**（Task 0019）：表面由 `listSurfaceOf` 判定，两条分支不会同时成立。
                * 改前是两个独立条件（`!loaded && <ListSkeleton/>` + `agents.map(...)`），
                * 于是"服务端已回但 loaded 仍是 false"那一帧出现 12 条骨架 + 14 个助手行同框（用户截图）。
                * 计数同理：未就绪的 0 不是事实，不显示（`columnCountOf`）。
                */}
              {agentSurface === "loading" && <ListSkeleton rows={6} />}
              {/*
                * 0079 · 访客装配失败显式（复刻 Task 0028 的 groups-load-error 模式，不新造 UI 形状）：
                * 「取数失败」与「真的没有助手」必须可区分——前者可重试，后者才写「0」。
                */}
              {guestTransport && guestBoot === "failed" && (
                <div data-testid="agents-load-error" role="alert"
                  className="mx-2 mb-1 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
                  <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1">助手列表加载失败，可能是网络问题。</span>
                  <IconButton label="重新加载助手列表" size="sm" onClick={() => void bootGuestWorkspace()} className="text-danger">
                    <AppIcon name="refresh" size={12} />
                  </IconButton>
                </div>
              )}
              {agentSurface === "ready" && agents.map((item) => (
                <Row key={item.id} selected={item.id === agent?.id} onClick={() => void selectAgent(item)}
                  status={<StatusMarks status={derived.agents[item.id]} unit="会话" />}
                  actions={caps.canAdmin ? (
                    <>
                      <IconButton label={`配置 ${item.name}`} size="sm" onClick={() => setConfigAgent(item)}>
                        <AppIcon name="settings" size={14} />
                      </IconButton>
                      <IconButton label="删除助手" size="sm"
                      onClick={() => {
                        setConfirm({
                          title: "删除助手",
                          message: `归档「${item.name}」？它的会话与记录全部保留（可恢复），不会删除任何对话数据。`,
                          confirmLabel: "归档",
                          danger: true,
                          run: () => void removeAgent(item),
                        });
                      }}>
                        <AppIcon name="trash" size={14} />
                      </IconButton>
                    </>
                  ) : undefined}>
                  {/*
                    * **不能再嵌套 button**（2026-11-09 axe：`nested-interactive` 34 次）：
                    * 行本身已经是 `role="button"`，里面再放一个真 `<button>` 是非法结构，
                    * 读屏与键盘都会出现“两个可点目标叠在一起”。
                    * 改成语义化 span：`role="button"` + tabIndex + Enter/Space，行为不变，
                    * 但不构成嵌套交互元素。
                    */}
                  {/*
                    * 头像**不做交互元素**（2026-11-09 axe `nested-interactive`）：
                    * 行本身就是 role=button，行内再放任何可聚焦/可点的东西都构成“交互元素嵌套”。
                    * 配置入口移到行尾的 actions 区（hover 才出现）—— 与“删除助手”同一处，
                    * 两个动作在同一区域，也不再用“点头像”这种隐藏入口。
                    */}
                  <span className="relative shrink-0">
                    {/* 角标（0001 · A4）：ai 实体戴「AI」文字 badge——与 human 的人形角标几何可区分。 */}
                    <AgentAvatar id={item.id} name={item.name} avatar={item.avatar} size={22} />
                    <AvatarBadge kind="ai" size={22} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                </Row>
              ))}
            </div>
          </ResizeColumn>
        </>
      )}

      {/* 第2列 · 对话（项目分组 → 会话行）：Task 0015 · T15 合并后的一列 */}
      {!folded.groups && (
        <>
          <ResizeColumn resizeKey="c2" width={box.c2} ariaLabel="会话列" onStart={(event) => beginDrag("c2", event)}
            testId="groups-panel" className="flex-col border-r border-nav-line bg-nav-bg">
            {/*
              同一列，两种内容（R1 · F1）：`roomsMode` 时它是房间列表，否则是项目→会话。
              **列头是同一个组件**（label 换掉），不是第二份列；刷新钮只在房间模式给 ——
              房间 B1 还没有 `/api/events`，列表不会自己动；会话列靠 SSE，不需要它。
            */}
            <GroupsColumnHeader
              {...(roomsMode ? { label: "房间" } : {})}
              count={roomsMode
                ? columnCountOf({ ready: roomsSummary?.ready ?? false, count: roomsSummary?.count ?? 0, failed: roomsSummary?.failed })
                : columnCountOf({ ready: groupsReady, count: sessionRowCount, failed: groupsFailure !== undefined })}
              onHide={() => setShowGroups(false)}
              {...(roomsMode ? { onRefresh: () => setRoomsReloadToken((token) => token + 1) } : {})} />
            {roomsMode ? (
              /* 房间列表：独立 chunk（RoomsPanel 是 lazy）。用户数据（标题/成员/时间）→ 遮罩。 */
              <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-shot-mask="room-rows">
                <LazyPanel loading={<ListSkeleton rows={4} />}>
                  <RoomsPanel reloadToken={roomsReloadToken} onSummary={setRoomsSummary}
                    selectedRoomId={selectedRoomId} onSelect={setSelectedRoomId}
                    agents={agents} profile={profile} canAdmin={caps.canAdmin} liveEvents={liveEvents}
                    selectedProjectId={selectedProjectId}
                    onOpenSession={(openAgentId, openSessionId) => {
                      // 私聊/房间会话点开后回到普通会话模式（房间 portal 会盖住聊天列，先退出再开）。
                      setRoomsMode(false);
                      const owner = agentFor(openAgentId);
                      if (owner !== undefined) void openSession(owner, openSessionId);
                    }} />
                </LazyPanel>
              </div>
            ) : (
            <>
            {/* 行内容=用户数据（名称/计数会变）：截图基线只比骨架，不把数据纳入契约 */}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-shot-mask="session-rows">
              {/* 同助手列：骨架 / 真空态 / 内容三选一，互斥（Task 0019）。
                  「还没有项目」是**结论**：只有服务端确认过（groupsReady）才说，否则那一帧
                  会在 200ms 后被 15 条会话替换掉（热刷新实测）。 */}
              {sessionSurface === "loading" && <ListSkeleton rows={6} />}
              {sessionSurface === "empty" && (
                <PanelEmpty title="还没有项目" hint="把外部目录注册为一个项目后，这里会出现。" />
              )}
              {/*
                列表加载失败（Task 0028 · P2）：
                - 有缓存时它只是**提示**（内容仍在下面，用户能继续工作）；
                - 没缓存时列表就是空的，这条提示是唯一线索。
                以前 `fetchGroups` 把失败 `return []`，界面与"确实没有项目"完全一样。
              */}
              {groupsFailure !== undefined && (
                <div data-testid="groups-load-error" role="alert"
                  className="mx-2 mb-1 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
                  <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1">{failureTextOf(groupsFailure)}</span>
                  <IconButton label="重新加载列表" size="sm" onClick={() => { setGroupsFailure(undefined); void reloadGroups(); }} className="text-danger">
                    <AppIcon name="refresh" size={12} />
                  </IconButton>
                </div>
              )}
              {sessionSurface === "ready" && groups.map((group) => {
                const open = collapsedGroups[group.project.id] !== true;
                const status = derived.projects[projectKey(agent?.id ?? "", group.project.id)];
                /*
                 * 会话树（Task 0006 · D1 拍板「子树跟着根走」，**分桶发生在树之后**）：
                 *
                 * 1. `treeOf(group.sessions)` → 深度优先序（父在前、子紧跟）；
                 * 2. `blocksOf` 切成「根 + 它的全部后代」，每块用**根的活动时间**建一条 entry；
                 * 3. 交给 `groupedEntriesOf` 分桶 —— 整棵树落在同一个桶里，不被日期拆散。
                 *
                 * 为什么不能「先分桶再桶内建树」（实测 **0/5** 生效）：桶键是行的 `lastActivityAt`，
                 * 而派活之后父会话继续跑、子会话先停 —— 子在「近 7 天」、父在「昨天」，永远不同桶。
                 * 证据：Task 0006 `01-background.md` §2.5（用 `bucketKeyOf` 对真实数据实测）。
                 */
                const tree = treeOf(group.sessions);
                const sessionById = new Map(group.sessions.map((item) => [item.sessionId, item]));
                const blocks = blocksOf(tree.rows);
                const buckets = groupedEntriesOf(
                  blocks.map((block) => sessionEntryOf(block.root.row, { lastActivityAt: block.root.row.time.lastActivityAt })),
                  now,
                );
                /** 根 id → 整块（分桶后按 entry.id 取回它的子树）。 */
                const blockByRoot = new Map(blocks.map((block) => [block.root.row.sessionId, block] as const));
                /*
                 * 折叠（Task 0008 · D3/D4）：只影响**渲染**，tree / blocks / 分桶一律不变。
                 * - 条数 = 整棵子树（不是直接子），与展开后真正出现的行数一致；
                 * - `visibleTreeIds` = 折叠后应该画出来的行；块结构仍按全部行分桶
                 *   （日期桶计数不随折叠变：它数的是“这个桶有多少会话”这份数据）。
                 */
                const subtreeCounts = subtreeCountsOf(tree.rows);
                const visibleTreeIds = new Set(visibleRowsOf(tree.rows, (id) => expandedTrees.has(id)).map((item) => item.row.sessionId));
                const dateKey = (bucket: string) => `${group.project.id}:${bucket}`;
                // 拍板 D2：「今天」默认展开，其余默认折叠（不持久化：桶键随日期迁移，旧键无意义）
                /* 折叠状态：存「是否展开」（true=展开）。默认（拍板 D2）：今天展开、其余折叠。
                 * 修复（0058）：旧实现写入语义（open 取反）与读取语义（!==true 当折叠）相反，
                 * 导致「今天」点击折叠永远无效——今天恒展开。统一为：读 = 显式值 ?? 默认；写 = 翻转当前值。 */
                const dateOpen = (bucket: string) =>
                  collapsedDateBuckets[dateKey(bucket)] ?? (bucket === "today");
                const toggleDate = (bucket: string) =>
                  setCollapsedDateBuckets((previous) => ({ ...previous, [dateKey(bucket)]: !(dateOpen(bucket)) }));
                return (
                  <div key={group.project.id} data-project-id={group.project.id}>
                    <GroupHeader name={group.project.name} count={group.sessions.length} open={open}
                      selected={group.project.id === selectedProjectId}
                      onToggle={() => setCollapsedGroups((previous) => ({ ...previous, [group.project.id]: open }))}
                      onSelect={() => { setSelectedProjectId(group.project.id); setCollapsedGroups((previous) => ({ ...previous, [group.project.id]: false })); }}
                      onNewSession={() => newSessionIn(group.project)}
                      /*
                       * 主人：已经在这个项目的空草稿里 → 再点「＋」是幂等的，禁用。
                       * 访客：**没有"草稿态"这个概念**（那是主人前端行为），恒可用——否则第一个会话建不出来
                       *（B2 让访客进来就自动选了项目，于是这个条件恒真，演示卡在"没有输入框"）。
                       */
                      onNewSessionDisabled={isOwner && group.project.id === selectedProjectId && sessionId === undefined}
                      // 概览卡入口 = 计数药丸（Task 0010）：锚 = 药丸按钮本身。
                      {...(caps.canAdmin ? {
                        onOverview: (anchor: HTMLElement) => {
                          if (agent === undefined) return;
                          overviewAnchor.current = anchor;
                          setOverview({ agentId: agent.id, projectId: group.project.id, name: group.project.name });
                        },
                      } : {})}
                      actions={<StatusMarks status={status} unit="会话" />} />
                    {open && (
                      <GroupBody>
                        {group.sessions.length === 0 && (
                          <p className="px-1 py-2 text-micro text-nav-muted">该项目还没有会话 · 在右下输入框发消息即可新建</p>
                        )}
                        {buckets.map((bucket) => (
                          <div key={bucket.key} data-testid="date-bucket" data-bucket={bucket.key}>
                            {/*
                              * 桶计数 = **这个桶里渲染出的会话行数**（不是 entry 数）。
                              * D1 之后每条 entry 是一整棵树（根+后代），用 `entries.length` 会把
                              * 一棵 3 行的树报成 "1" —— 与分组头的会话数对不上，用户会以为丢了两条
                              * （2026-12-08 在隔离实例的截图上抓到）。
                              */}
                            <DateBucketHeader label={bucket.label}
                              count={bucket.entries.reduce((n, e) => n + 1 + (blockByRoot.get(e.id)?.descendants.length ?? 0), 0)}
                              open={dateOpen(bucket.key)} onToggle={() => toggleDate(bucket.key)} />
                            {dateOpen(bucket.key) && bucket.entries.map((entry) => {
                              /*
                               * 桶里每条 entry = **一棵树的根**（D1：分桶在树之后）。
                               * 取回它的整块，把「根 + 全部后代」按树序渲染：根 depth 0，后代按 `treeOf` 给的 depth 缩进。
                               * 取不到块 = 分桶与树不同步（理论不可达）：跳过这一条，但不让整组不渲染。
                               */
                              const block = blockByRoot.get(entry.id);
                              if (block === undefined) return null;
                              return [block.root, ...block.descendants].map((treeRow) => {
                              const item = sessionById.get(treeRow.row.sessionId);
                              if (item === undefined) return null;
                              // 折叠掉的子树：不渲染（数据仍在 tree/blocks 里 —— 根永远在可见集合里）
                              if (!visibleTreeIds.has(item.sessionId)) return null;
                              const treeDescendantCount = subtreeCounts.get(item.sessionId) ?? 0;
                              /*
                               * 行首槽：有子树的通行开关，叶子行传**等宽空占位**（Task 0008 · 用户拍板）。
                               * 占位不能省：否则叶子行标题会左移，一屏里标题忽左忽右。
                               */
                              const treeLeading = treeDescendantCount > 0
                                ? <SessionTreeToggle expanded={expandedTrees.has(item.sessionId)} count={treeDescendantCount}
                                    onToggle={() => toggleTree(item.sessionId)} />
                                : <span aria-hidden="true" />;
                          /*
                           * 降级行（Task 0006 · reviewer P1）：边在、子会话取不到（文件被删 / Agent 已归档）。
                           *
                           * 护栏四：**不隐藏、不报错**，把后端给的原因原样显示出来。
                           * 以前 `row.unreachable` 没人消费 → 这种行在界面上是**一行空白**，
                           * 用户只会以为功能坏了。也不给它点击：点下去只会 404。
                           */
                          const unreachable = rowUnreachableOf(item);
                          if (unreachable !== undefined) {
                            return (
                              <div key={item.sessionId} data-tree-depth={treeRow.depth} data-unreachable={item.sessionId}
                                className={treeRow.depth > 0 ? "border-l border-line" : undefined}
                                style={{ paddingLeft: Math.min(treeRow.depth, SESSION_TREE_MAX_INDENT_LEVELS) * SESSION_TREE_INDENT }}>
                                <Row variant="two-line" testId={item.sessionId}
                                  title="取不到的子会话" titleFallback
                                  leading={treeLeading}
                                  meta={<span className="text-danger" title={unreachable}>{unreachable}</span>} />
                              </div>
                            );
                          }
                          // 会话行的三态**只认 `item.activity`**（Task 0005）。
                          // 它同时被两处维护：列表请求（服务端 rowActivityOf 四态）+ SSE `row` 补丁
                          // （applyRowPatch 只重建这一行）。此前这里还叠了 runFacts 一套，
                          // 等于同一个状态两个来源——删掉，四态是唯一判据。
                          const own = derived.sessions[item.sessionId];
                          const runNow = item.activity.state === "running";
                          const unread = item.activity.state === "unread" && own?.unread !== false;
                          const peer = peerOfSession(item.sessionId);
                          const failure = item.activity.failure;
                          /* feature 标签的四个分支只在 `featureLabelOf()` 一处（Task 0009）。 */
                          const feature = featureLabelOf(item.task);
                          /*
                           * 同组标记（0006c2）：与**当前打开的会话**同组才打标。
                           * 判据只走 `sameGroupOf`：两边 groupId 非空且相等，且不是当前行自己
                           * （父子关系已有缩进，不管组），**不列成员**（C491：不显示名字/头像/人数）。
                           */
                          const rowGroupId = groupIdOf(item.task);
                          const sameGroup = sameGroupOf({ current: currentSessionItem?.task, row: item.task, self: item.sessionId === sessionId });
                          // 运行耗时**本地现算**（任务 0005 · D4）：服务端只给 `since`，
                          // 秒数由 `elapsedTick` 每秒推动，零网络。`elapsedTick` 参与计算是为了
                          // 让它成为这个渲染的依赖 —— 没有它，React 不知道要重算。
                          const runningSince = item.activity.running?.since;
                          const elapsedText = runningSince === undefined
                            ? ""
                            : formatElapsed(Math.max(0, Date.now() - Date.parse(runningSince)), elapsedTick);
                          /*
                           * 缩进加在**行容器外层**，不进 `Row` 内部：`Row` 的槽位/覆盖层/悬停底都锚在行根，
                           * 动内部会破 `layer-paint` 的「行级填充只声明在行根」断言（设计 §4.2）。
                           * 层数超上限不再加深（`layout.ts` 的几何依据：240 − 44 − 3×16 = 148 > 0）。
                           */
                          const indent = Math.min(treeRow.depth, SESSION_TREE_MAX_INDENT_LEVELS) * SESSION_TREE_INDENT;
                          return (
                            <div key={item.sessionId} data-tree-depth={treeRow.depth}
                              className={treeRow.depth > 0 ? "border-l border-line" : undefined}
                              style={indent > 0 ? { paddingLeft: indent } : undefined}>
                            <SessionRow testId={item.sessionId} readOnly={!caps.canWrite}
                              selected={item.sessionId === sessionId}
                              leading={treeLeading}
                              title={titleOf(item)} titleFallback={isIdFallback(item)}
                              onSelect={() => { const owner = agentFor(rowAgentIdOf(item)); if (owner !== undefined) void openSession(owner, item.sessionId); }}
                              onHistory={() => openHistory(item.sessionId, titleOf(item), rowAgentIdOf(item))}
                              onRename={() => setRenaming({ sid: item.sessionId, value: item.title.raw })}
                              onDelete={() => setConfirm({
                                title: "删除会话",
                                message: `删除「${item.title.display || "未命名"}」？此操作不可恢复。`,
                                confirmLabel: "删除",
                                run: () => void removeSession(item),
                              })}
                              renaming={renaming?.sid === item.sessionId}
                              renameValue={renaming?.sid === item.sessionId ? renaming.value : ""}
                              onRenameChange={(value) => setRenaming({ sid: item.sessionId, value })}
                              onRenameCommit={(value) => void commitRename(item, value)}
                              onRenameCancel={() => setRenaming(undefined)}
                              participants={<ParticipantToken
                                participants={item.participants}
                                ringClass={item.sessionId === sessionId ? "ring-2 ring-surface" : "ring-2 ring-sunken"} />}
                              meta={
                                <>
                                  {/* 对端名字**只在对端不是当前 Agent 时**出现：
                                      右栏里的会话全部属于当前 Agent，把它的名字每行写一遍没有信息增量；
                                      只有 Agent ↔ Agent 的会话，"对方是谁"才是新信息（T17）。 */}
                                  {item.peer !== null && <><span className="text-ink-700">{peer?.name ?? item.peer.id}</span><span> · </span></>}
                                  {/* 所属 feature（Task 0006 · F6，Task 0009 改成人读名）：与 Task 并排，因为两者回答同一个问题
                                      "这条会话在办哪件事"。`f-default` 显式显示「默认」（弱化样式）——
                                      用户实测把它当成 bug 问过一次；有 title 显示 title，读不到名字回落 id（不编名字）。
                                      悬停 title 保留 id，data-feature-id 留给测试与排障。 */}
                                  {feature !== undefined && (
                                    <><span className={`shrink-0 rounded-control bg-wash-chip px-1 text-micro ${feature.isDefault ? "text-nav-muted" : "text-ink-700"}`}
                                      title={feature.title} data-feature-id={feature.featureId}>{feature.text}</span><span> · </span></>
                                  )}
                                  {/* 任务 0005：Task 名现在直接来自行对象（一次请求即得），不再额外打 /tasks。
                                      编号 + 名字都给：编号用于对照 Task 文档，名字用于人读。 */}
                                  {item.task !== null && <span title={`${item.task.id} ${item.task.title}（${item.task.status}）`}>{item.task.id} {item.task.title}</span>}
                                  {sameGroup && (
                                    <>
                                      <span> · </span>
                                      <span data-testid={`session-group-${item.sessionId}`} data-group-id={rowGroupId}
                                        title={`与当前会话同组（${rowGroupId}）；成员与组长见该 Task 目录的 group.json`}
                                        className="shrink-0 rounded-control bg-wash-chip px-1 text-micro text-ink-700">{SAME_GROUP_LABEL}</span>
                                    </>
                                  )}
                                  {/* 失败态（结论 5）：红点 + 类别。"它挂了"和"它挂在哪"是两件事，
                                      只给红点用户不敢重试（不知道是网络抖还是需求本身有问题）。 */}
                                  {runNow && elapsedText !== "" && (
                                    <><span> · </span><span className="tabular-nums" title="本轮已运行时长">{elapsedText}</span></>
                                  )}
                                  {failure !== undefined && !runNow && (
                                    <><span> · </span><span className="text-danger" title={failure.detail || undefined}>失败：{failureLabel(failure.kind)}</span></>
                                  )}
                                  {/* 运行中**不写阶段文案**（Task 0015 · 10.2 ②）：
                                      `phase` 只有"当前打开会话"一份，列表里每条运行中的会话都用它会显示
                                      同一条文案（真 bug）。列表拿不到"各会话各自的阶段"，就不给——
                                      要看过程点进去，那时状态条给的是真实值。
                                      完成未读也不写字：右侧绿点就是它（design-language §5.2 / D23）。 */}
                                </>
                              }
                              status={runNow
                                ? <span className="h-1.5 w-1.5 rounded-full bg-running animate-dot-breathe" data-state-dot="running" title="生成中" />
                                : failure !== undefined
                                  // 失败优先于未读：同一槽位一种含义，失败是更需要处理的那个（§5.2 四态互斥）
                                  ? <span className="h-1.5 w-1.5 rounded-full bg-danger" title={`失败：${failureLabel(failure.kind)}`} />
                                  : unread
                                    ? <span className="h-1.5 w-1.5 rounded-full bg-success" title="完成未读（查看后消失）" />
                                    : <span className="text-micro text-nav-muted">{timeAgo(item.time.lastActivityAt)}</span>} />
                            </div>
                            );
                            });
                            })}
                          </div>
                        ))}
                      </GroupBody>
                    )}
                  </div>
                );
              })}
              {/* 访客组（场景一 M2d）：项目列表之后，按"访客用户 → 会话"看外面的人聊了什么。
                  数据是 owner API（本地主人），与访客页的 cookie 路径无关；点一条走现有 session 视图。 */}
              {/* agentId（152）：访客组跟着当前 Agent 过滤；undefined = Agent 未就绪，组先不拉。
                  loading=null：chunk 就绪前完全空着 —— 骨架会与真实项目行同帧（I1 互斥量红），
                  且违背 G10「没用过的功能不占位」；失败态仍由 LazyPanel 的错误边界接管。 */}
              {/* 访客组已迁往第一列用户段（0001 · D-C：「左栏 = 房间入口 + 人列表」，访客是人）；
                  第二列不再渲染（onOpen 链路不变，右侧会话区不受影响）。 */}
            </div>
            {/* B2：访客没有"添加项目"（那会去调主人端点；项目来自 scope）。 */}
            {caps.canAdmin && (
              <PanelFooter>
                <AddProjectButton onClick={() => setAddingProject(true)} />
              </PanelFooter>
            )}
            </>
            )}
          </ResizeColumn>
        </>
      )}
    </>
  );
  const anyLeftOpen = showNav || showGroups;
  const closeAllLeft = () => { setShowNav(false); setShowGroups(false); };
  // 重发计划：指向"最后一条用户消息"（失败属于那一轮；动作挂在被重发的那条消息上）
  const resend = resendPlan(messages, busy);
  /*
   * 消息视图的稳定回调（Task 0016 · P4-S3）。
   *
   * **实测结论：只稳回调不足以让 `MessageView` 的 memo 生效**——
   * 探针数"每敲一个字符哪些 props 变了"：`annotationsOfBlock` 50/50、
   * `avatar` 50/50（渲染期算出的 JSX）、`responseBar` 45/50（object literal）。
   * 详见 `Message.tsx` 顶部那段结论。所以最终没有加 memo，
   * 真正解决问题的是 P4-S2 的窗口（322 → 50 条：73 ms → 25–33 ms）。
   *
   * 这两个 useCallback 仍然保留：它们本身无害，且能减少每次渲染的闭包分配。
   * 若将来 App 拆分（todo #1）后 avatar/responseBar 也变成稳定引用，memo 才有意义。
   */
  const annotationsOfBlockOf = useCallback((messageId: string | undefined) =>
    (messageId === undefined ? undefined : (blockIndex: number) => anno.ofBlock(messageId, blockIndex)),
  [anno]);
  const openPeerPanel = useCallback((target: { agentId: string; sessionId: string; agentName: string }) => {
    // 抽屉靠右侧面板承载（layout.ts：panel 宽度要求 panelOpen），所以必须一并打开
    panelWasOpenBeforePeer.current = panelOpen;
    /*
     * 右面板互斥（frontend-spec §3）：完整历史与 peer 面板不能同屏。
     *
     * **直接 `setHistory(undefined)`，不调 `closeHistory()`**（reviewer 0005 · P1b.1 r1 的 P1-2）：
     * `closeHistory()` 末尾会把"开历史时临时收起的左列"还原（`setShowNav(previous.nav)`），
     * 而 React 的状态更新是异步的 —— 紧接着这次 `openPeerPanel` 里那句 trial 读到的
     * `showNav` 还是**旧值**（仍收着），于是判"放不下"、不收列；下一帧列被还原成展开，
     * 宽度不够 → 兜底 effect 关掉面板 + 弹 toast。
     *
     * 实测现场（1280，历史开着点「查看对话过程」）：
     *   基线 peer=0 hist=0 nav=true gh=1 → 历史开 hist=1 nav=false gh=0
     *   → 点 peer：hist=0 nav=true gh=1、面板没出来、toast「右侧放不下对话过程：…」
     * **用户看到**：点的是「查看对话过程」，完整历史被关掉了、左列展开、面板没出来。
     * 2f1f791 对照：历史不会被关、无 toast —— **这条副作用是 A 引入的，而且修完比修之前更糟**。
     *
     * 关历史时**不还原折叠**是对的：用户马上要开对端面板，那个面板自己会做 trial 决定收不收列；
     * 让"关历史"顺手把列展开再让"开面板"收回去，等于两次改同一个状态、还顺序错乱。
     */
    if (history !== undefined) {
      setHistory(undefined);
      /*
       * 把历史那一轮的"临时折叠凭据"**移交给 peer**，不是销毁（reviewer 0005 · P1b.1 r2 的 P1-N2）。
       *
       * 为什么不能直接清掉（上一版就是这么写的，实测出回归）：
       * `restoreFolds` 是"这两列是我为了腾位置收起来的"的**唯一凭据**。
       * 历史把它记下来，然后我们清掉 → 再加上下面 `peerRestoreFolds.current = undefined`，
       * 紧接着的 trial 看到 `showNav/showGroups` **已经是收着的**（历史收的），判"放得下"、不写记录
       * → 关掉 peer 时两列就永远收着了。
       * 实测（1280）：基线 nav=1/groups=1 → 开历史 0/0 → 点 peer 0/0 → **关 peer 后仍是 0/0**；
       * `e4441bf` 对照是 1/1。也就是说"修完比修之前更糟，而且更隐蔽"（要等下一步动作才发现）。
       *
       * 移交之后，关 peer 时由 `closePeerPanel` 按这份记录还原 —— 无论那两列是它自己收的还是历史收的。
       */
      peerRestoreFolds.current = restoreFolds.current;
      restoreFolds.current = undefined;
    }
    /*
     * 没有历史要关时，才清上一轮的记录：面板可能被别的路径（点列车/窗口变窄）关掉，
     * 那些路径不还列（见 `closePeerPanel` 的注释）。不清就会把上一轮的记录应用到下一次的现场。
     *
     * 有历史的那一支**不能**清 —— 那会把上面刚接管的凭据又抹掉（就是 P1-N2 的病）。
     */
    if (history === undefined) peerRestoreFolds.current = undefined;
    /*
     * 先"试算"一次：左列全展开时放不下就**临时收左列**，而不是默默把面板关掉。
     *
     * 为什么必须有这一步（Task 0034 · P1b.1 缺陷 A，实测 2026-11-24）：`panelFits=false` 有两段
     * ——640–783（真没空间）与 **996–1315**（`overlayLeft` 在这一档翻成 false，左列重新占 576px，
     * 面板立刻没位置）。995→996 一个像素就让"能开"变成"点了没反应"，而下面那个兜底 effect 只是
     * `setPanelOpen(false)`，零解释。1280 是 13 寸笔记本的默认缩放宽，不是边缘场景。
     *
     * 做法与 `openHistory`（`:1321-1333`）/ 检视 effect（`:1440-1456`）**逐行同构**：先用纯函数
     * `layout()` 试算"左列全展开"时的结果，放不下则收列并在关闭时恢复。
     * **不改 `layout.ts`**：`overlayLeft` 只按"聊天不被压破"决定停靠，让它看右侧面板是布局语义问题。
     *
     * 两个参数的依据：
     * - `historyOpen: false` 是"模拟我自己的写入之后"（上面已经把 history 清掉了），与 `openHistory`
     *   传 `panelOpen: false` 同一个规矩（先算上自己的副作用）；
     * - 手机上不 trial（`!isMobile`）：那里 peer 面板是**全屏**表面，收左列不会腾出任何宽度，
     *   只会白改一次用户的折叠状态（与兜底 effect 里那条 `!isMobile` 同一个道理）。
     *
     * **trial 的 `requested` 必须是"用户当前状态"，不是"两列全展开"**（reviewer 0005 · P1b.1 r1 的 P1-1）：
     * 这个 trial 要回答的问题是"**现在**能不能开"，而用户可能已经收起了一两列。
     * 上一版固定传 `{nav:false,groups:false}`（= 假设两列都开着），于是 1100 这一档：
     * 用户实际（助手开、分组收）算出来 `panelFits=true`、面板 404 宽 —— 不收也放得下，
     * 却被判"放不下"、把用户刚展开的列收掉了（实测 `1100 基线 navOpen=true → 开 peer 后 navOpen=false`）。
     * 我原来注释里"像 760 那一档，收不收都放不下"这句话推广过头了：1100 不是那一档。
     *
     * "先算一次收完之后"这一步仍然保留：760 那一档收不收都放不下，白收一次会让两列闪一下
     * 而对结果没有帮助 —— 那一档留给兜底 effect 解释。
     */
    const trial = layout({ viewport, widths, requested: { nav: !showNav, groups: !showGroups }, panelOpen: true, historyOpen: false });
    if (!isMobile && !trial.panelFits && (showNav || showGroups)) {
      const foldedTrial = layout({ viewport, widths, requested: { nav: true, groups: true }, panelOpen: true, historyOpen: false });
      if (foldedTrial.panelFits) {
        peerRestoreFolds.current = { nav: showNav, groups: showGroups };
        setShowNav(false); setShowGroups(false);
      }
    }
    setPeerTarget(target);
    setPanelOpen(true);
  }, [panelOpen, history, isMobile, viewport, widths, showNav, showGroups, setShowNav, setShowGroups, setPanelOpen, setPeerTarget]);

  /** 当前项目下的对话条数（P1-S2 项目级空态用："有 11 条，去选一条"≠"还没有对话"）。 */
  const projectSessionCount = groups.find((group) => group.project.id === selectedProjectId)?.sessions.length ?? 0;
  /** 完整历史（头部与手机动作层共用）。 */
  const toggleHistoryAction = useCallback(() => {
    if (sessionId === undefined) return;
    if (history !== undefined) closeHistory(); else openHistory(sessionId, sessionTitle);
  }, [sessionId, sessionTitle, history, closeHistory, openHistory]);

  /**
   * 打开/关闭检视（P7-S5 抽出来复用）。
   *
   * 手机上没有"选 Task"这个独立动作的位置（动作层已经 5 项），
   * 所以手机上这个按钮 = 打开当前 Task 的检视；Task 切换在面板内做（`review-switcher-select`）。
   */
  const openCurrentReview = useCallback(() => {
    const aid = agent?.id;
    const fallbackTask = projectDefaultTasks[taskTitleKey(aid ?? "", currentGroup?.project.id ?? selectedProjectId ?? "workspace", "default")];
    const taskId = meta?.activeTaskId ?? fallbackTask?.id;
    if (aid === undefined || taskId === undefined) {
      // eslint 不适用：这里要给用户可行动的原因（不是静默 return）
      toast("当前没有可检视的 Task（这条会话还没有归属 Task）", "error");
      return;
    }
    /*
     * featureId 必须带上（Task 0001 · 2026-12-09 实测）：Task 编号**只在 feature 内唯一**（协议 §3.7），
     * 而这条请求原来只发 `activeTaskId` 四位编号 → 后端 resolveTaskDir 同号不猜 → 404 `task_not_found`。
     * 实测：architect 有 5 个 `0001`，点“检视当前 Task 的改动”直接“找不到”；同一个 Task 用完整目录名是 200。
     * 来源分两档（都是已经拿到的数据，不额外请求）：会话行 `task.featureId` → 项目默认 Task 缓存。
     * 两档都拿不到就不带（后端唯一命中仍 200，同号则 409 并回候选）。
     */
    const featureId = currentSessionItem?.task?.featureId ?? fallbackTask?.featureId;
    const preferred = currentGroup?.project.id ?? selectedProjectId ?? "workspace";
    const candidates = [preferred, ...[...new Set(groups.map((g) => g.project.id))].filter((p) => p !== preferred)];
    /*
     * 快路径的键必须带 featureId（Task 0001 · 2026-12-10 检视 D1）：
     * Task 编号只在 feature 内唯一，同 Agent×project 跨 feature 同号时旧键会命中另一个 feature 的 taskDir，
     * 先开①再开②会打开①的面板。键与请求身份同源（review-sources-url.ts 的 reviewCacheKey）。
     */
    const known = reviewPathFromCache(reviewTaskPaths, { agentId: aid, projectId: preferred, taskId, featureId });
    if (known !== undefined) { if (!reviewOpen) openReview(known); else closeReview(); return; }
    type SourceResp = { taskDir?: string; items?: Array<{ kind: string; path: string }> };
    /*
     * 409 `task_ambiguous`（同号且没带 featureId）不是“换个 project 再试就能成”。
     * 它的出口是“带 featureId”——直接把它的话放给用户听，而不是全部试完后笼统说“都没找到”。
     */
    let ambiguous: string | undefined;
    const probe = (pid: string): Promise<{ pid: string; data: SourceResp } | undefined> =>
      fetch(reviewSourcesPath({ agentId: aid, projectId: pid, taskId, ...(featureId !== undefined ? { featureId } : {}) }))
        .then(async (response) => {
          if (response.status === 409) {
            const body = await response.json().catch(() => undefined) as { error?: { message?: string } } | undefined;
            ambiguous = body?.error?.message ?? `Task ${taskId} 在多个 feature 下都存在：带 featureId 再试`;
            return undefined;
          }
          return response.ok ? response.json() as Promise<SourceResp> : undefined;
        })
        .then((data) => (data === undefined ? undefined : { pid, data }))
        .catch(() => undefined);
    void (async () => {
      for (const pid of candidates) {
        const hit = await probe(pid);
        if (hit === undefined) {
          if (ambiguous !== undefined) { toast(ambiguous, "error"); return; }
          continue;
        }
        const lifeos = hit.data.items?.find((item) => item.kind === "lifeos");
        if (lifeos === undefined) continue;
        const key = { agentId: aid, projectId: hit.pid, taskId, featureId };
        const taskDir = typeof hit.data.taskDir === "string" ? hit.data.taskDir : lifeos.path.replace(/\/home$/, "");
        setReviewTaskPaths((prev) => withReviewPath(prev, key, taskDir));
        if (!reviewOpen) openReview(taskDir); else closeReview();
        return;
      }
      toast(`Task ${taskId} 在 ${candidates.join(" / ")} 都没找到：可能刚被合并/归档，或后端在重启。刷新后再试`, "error");
    })();
  }, [agent?.id, meta?.activeTaskId, currentSessionItem?.task?.featureId, projectDefaultTasks, currentGroup?.project.id, selectedProjectId, groups, reviewTaskPaths, reviewOpen, openReview, closeReview, toast]);

  /**
   * 文件面板开合（头部与手机动作层共用）。
   *
   * **它必须对 `peerTarget` 表态**（reviewer 0005 · P1b.1 r1 的 P0-1）：
   * 右栏是"文件面板 / 对端面板"二选一，用户点这个按钮的意思是"**我要看文件**"。
   * 上一版：开 peer → 点「收起文件面板」（只 `setPanelOpen(false)`，`peerTarget` 留着）→
   * 再点「展开文件面板」→ 右栏宽度回来了、`peerTarget` 还在 → **对端面板复活**，
   * `watching` 也一起回来（实测最后一帧 `[["coder"]]`）。
   *
   * 所以：
   * - 关（`panelOpen`）：当前画的是对端就交给 `closePeerPanel()` —— 它会清 `peerTarget`、
   *   并在"用户本来没开面板"时一并关面板，语义正好就是"关掉右栏"；
   * - 开（`!panelOpen`）：先清掉残留的 `peerTarget`（用户要的是文件面板，不是把对端叫回来）。
   *
   * 只改 `activePeer` 的判据（加 `panelOpen &&`）挡不住这条路径 —— 展开那一下 `panelOpen` 又是 true 了。
   */
  const toggleFilePanelAction = useCallback(() => {
    if (!panelOpen && history !== undefined) closeHistory();
    if (!panelOpen && isMobile && fileTabs.length === 0) setShowTree(true);
    if (panelOpen) {
      if (peerTarget !== undefined) closePeerPanel(); else closeFilePanel();
      return;
    }
    if (peerTarget !== undefined) setPeerTarget(undefined);
    setPanelOpen(true);
  }, [panelOpen, history, isMobile, fileTabs.length, peerTarget, closeHistory, setShowTree, closeFilePanel, closePeerPanel, setPeerTarget, setPanelOpen]);

  /** 设置开合（头部与手机动作层共用）。 */
  const toggleSettingsAction = useCallback(() => { setSettingsOpen((open) => !open); }, []);

  /**
   * 状态条上的回合提示（Task 0007）：**从与按钮同一份数据派生**。
   *
   * 为什么不用 `turnStatus` 的 state：那个值由打开会话时的一次 `turns/last` 设下，之后回合转 running
   * 也不会被清（`applyFocusedTurn` 只改 busy）。于是出现用户报的现象：提示条还写着"可以点重新发送"，
   * 按钮已经被 busy 抑掉。现在提示由 `resend` 同一个判定得出（同一个 `turnOutcomeOf` + 同一个 `busy`），
   * 从结构上不可能与按钮不一致。`turnStatus` 仍保留，用於非回合类状态文案（对账成功/中断等）。
   *
   * Task 0040：生成中现在**一句结论都不写**（`turnNoticeOf` 在 `busy` 时返回 `undefined`）——
   * 那一刻 `outcome` 不可信（本轮尾段停在 `toolUse`，与"被中断"同值），详见 `turn-notice.ts` 头注。
   */
  const outcomeNotice = turnNoticeOf({ outcome: turnOutcomeOfMessages(messages), busy });
  /**
   * 不可重试错误的出口文案（Task 0007 · 阶段一）：auth / quota / payload_too_large 不给重发，
   * 但必须给"下一步做什么"（`src/next-action.ts` 判 kind=fix，文案在 `failure-text.ts`）。
   * 生成中不显示：那时这一轮还没结束。
   */
  const turnAction = nextActionOfMessages(messages);
  const failureFixHint = !busy && turnAction.kind === "fix" ? fixHint(turnAction.fix) : undefined;
  /**
   * 状态条最终文案：**回合提示优先**（它与按钮同源），否则用 `turnStatus`（非回合类状态，如对账成功）。
   *
   * 两者互斥地覆盖：`outcomeNotice` 在 busy 时也会给出（“正在生成中…”）或不出，所以只要它在，
   * 就不会让一句"可以点重新发送"和"没有按钮"同时出现在屏幕上。
   */
  const renderStatus = outcomeNotice ?? turnStatus;
  /**
   * 当前回合（Task 0015 · P3/P5）：用户 2026-11-07 要求"在 session bar 里面添加"，
   * 并要求**动态状态只在这一处**（"放在 session bar 里面，这样也别做两套了"）。
   *
   * 只在**焦点会话正在跑**时给出（`busy` 已带归属守卫：`busySessionRef` 必须是当前会话），
   * 空闲时不传 —— `SessionBar` 整段不渲染，不留空行。
   *
   * `startedAtMs` 的优先级（**锚点必须与完成后摘要同一个**，否则数字会跳）：
   * 1. 本轮用户消息的 `at`（`lastUserAtMs`）—— `turnWallMsOf()` 的起点就是它，
   *    所以"进行中最后一秒看到的数"与"完成后摘要里的数"能对上；
   * 2. 服务端 `running[].startedAt` —— 刚受理、user 消息还没落盘（`at` 缺失）时兜底；
   * 3. 不传 —— `WorkingRow` 回落到自己的挂载时刻（最后兜底，正常路径不会走到）。
   */
  const sessionTurn: SessionBarTurn | undefined = useMemo(() => {
    const live = busy && sessionId !== undefined && busySessionRef.current === sessionId;
    if (!live) return undefined;
    const anchor = lastUserAtMs(messages) ?? startedAtOf(runFacts, sessionId);
    const startedAtMs = anchor ?? (turnStartedAtRef.current > 0 ? turnStartedAtRef.current : undefined);
    return {
      step: turnStep,
      phase,
      ...(activeTool !== undefined ? { activeTool } : {}),
      ...(retry !== undefined ? { retry } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    };
    // runFacts.startedAt 每次快照/事件都会换新对象；只取这一个字段作依赖，避免无关变化触发重算
  }, [busy, sessionId, turnStep, phase, activeTool, retry, runFacts.startedAt, messages]);

  /**
   * 会话累计事实（Task 0008 · P3 修订）：轮次/工具调用/生成耗时/token/平均速度。
   *
   * 口径与来源写在 `session-totals.ts` 的文档注释里（那边有单测锁住）。
   * 这里只在 messages / meta 变化时重算——它是随消息增长的线性统计，别放进每次渲染里裸跑。
   */
  const sessionTotals = useMemo(
    () => sessionTotalsOf(messages, meta?.usage !== undefined
      ? { input: meta.usage.input, output: meta.usage.output, totalTokens: meta.usage.totalTokens }
      : undefined),
    [messages, meta?.usage],
  );
  /**
   * 头部显示的模型 = **实际运行模型**（Task 0017）。
   *
   * 旧规则（2026-10-22）是：用过 `/model` → 显示覆盖模型；没用过 → 显示 Agent 的有效默认。
   * 它造成了一个真实事故：amr-link 缺凭据，Pi 把实际模型偷偷换成了 deepseek-v4-pro，
   * 而头部因为 `modelOverridden === false` 仍显示 amr-link —— 界面替 bug 打了掩护，
   * 用户直到看见 402 才知道请求打到了别处（实测：`test:ui` 的
   * 「头部显示会话实际模型（与接口 meta 一致）」当场变红）。
   *
   * 现在恒取 `meta.model`（后端 sessionMeta 报的实际模型）。语义上更硬：
   * 头部 = 我发的请求实际打到哪，而不是“我配的是什么”。两者不一致时该被看见，不该被掩盖。
   * 新建会话（还没 meta）时仍用 Agent 默认——那时还没有“实际”。
   */
  const headerModel = sessionId !== undefined
    ? (meta?.model ?? agentDefaultModel)
    : agentDefaultModel;

  /**
   * 头部副标题的**唯一**组装点（Task 0011）：`title` 属性与可见文字共用同一份，不再各拼一次。
   *
   * 三段（项目 / feature / task）都来自**会话自己的行对象**；只有草稿态才用选中项目
   * 与它的默认 Task。改前项目段用 `currentGroup`（选中项目）——两者不一致时
   * 一条 lifeos 的会话会显示成 `workspace`，task 标题也拿 workspace 去查、于是只剩裸 id。
   */
  const headerSegments = buildHeaderSegments({
    // Task 0082（顺带核对结论）：agent 段取**打开会话的属主**，不再是侧栏 Agent。
    // 旧取法（侧栏）在跨 Agent 子行下与 peer 相等 → peer 段被去重（peerName !== agent）→
    // 属主从头部消失（同一处“位置推断身份”错误）。草稿态（无会话）仍回落侧栏。
    agentName: (currentSessionItem !== undefined ? agentFor(rowAgentIdOf(currentSessionItem)) : agent)?.name ?? "",
    // 只有 Agent↔Agent 的会话才有对端（用户↔Agent 的对端就是当前 Agent，写了是重复）
    ...(currentSessionItem?.peer != null ? { peerName: currentSessionItem.peer.name } : {}),
    projectName: headerProjectName,
    ...(headerFeatureName !== undefined ? { featureName: headerFeatureName } : {}),
    sessionTitle,
    headerModel: headerModel ?? null,
    thinkingLevel: sessionId !== undefined ? meta?.thinkingLevel : agentDefaultThinking,
    activeTaskId: headerTask?.id,
    taskTitle: headerTask?.title,
  });
  const headerMetaText = joinHeaderSegments(headerSegments);

  /*
   * 0079 · paint 门（装配落定之前不画壳）：访客装配在飞时整壳先用启动 Spinner（与 App ：8027 同模式）。
   * 修的就是「助手 0」：过去首屏恢复 effect 的访客分支同步把 ready 置真，装配窗口内
   * `agentsReady=true + agents=[]` 被判「empty」画「0」，oracle 与真人在这一帧读到假空态。
   * 门只对访客生效；owner 启动时序保持现状（约束：不改 owner 链路）。
   * effects 照常执行（hooks 不受早退影响），WS / 焦点等启动时序不变。
   */
  if (guestTransport && guestBoot === "loading") {
    return <div className="flex min-h-dvh items-center justify-center bg-sunken"><Spinner size={16} /></div>;
  }

  return (
    <div className="relative flex bg-surface text-ink-900" style={{ height: "var(--app-height, 100dvh)" }}>
      {capsNotice !== undefined && (
        <div role="status" data-testid="caps-notice"
          className={`fixed left-1/2 top-3 -translate-x-1/2 ${LAYER_CLASS.toast} flex items-center gap-2 rounded-panel bg-surface px-3 py-2 text-meta text-ink-700 ring-1 ring-line`}
          style={surfaceStyle("popover")}>
          <span>权限信息读取失败：{capsNotice}（界面按保守默认显示）</span>
        </div>
      )}
      {bootTimedOut && !channelReady && (
        <div role="alert" data-testid="boot-offline"
          className={`fixed left-1/2 top-3 -translate-x-1/2 ${LAYER_CLASS.toast} flex items-center gap-2 rounded-panel bg-danger-soft px-3 py-2 text-meta text-danger ring-1 ring-danger/20`}
          style={surfaceStyle("toast")}>
          <span>连接不上后端（10 秒没收到服务端消息）。检查服务是否在运行。</span>
          <Button size="sm" data-testid="boot-offline-retry" className="pointer-events-auto ml-1" onClick={() => { window.location.reload(); }}>
            重试
          </Button>
        </div>
      )}
      {!isMobile && (
        <NavRail
          groups={caps.canAdmin ? railGroupsAll : railGroupsAll.map((group) => ({ ...group, items: group.items.filter((item) => item.key !== "settings") }))}
          bottom={caps.canAdmin ? railBottom : railBottom.filter((item) => item.key !== "settings")} />
      )}

      {/*
        通知中心抽屉（E2）：浮在最上层（`layer-popover`），不进任何列的布局。
        与 toast 并存：toast 说"刚刚发生了什么"，抽屉回答"之前发生过什么"。
      */}
      {noticesOpen && agent !== undefined && (
        <NoticesPanel
          items={notices.byAgent[agent.id] ?? EMPTY_NOTICES}
          now={Date.now()}
          onJump={(notice) => void openNotice(notice)}
          onMarkAllRead={() => void markAllNotices()}
          onClose={() => setNoticesOpen(false)}
        />
      )}

      {/* 左三列：宽窗口并列；窄窗口改浮层抽屉（聊天保底不被压破） */}
      {!isMobile && !box.overlayLeft && leftColumns}

      {/* 选中即复制的提示（Task 0013）：fixed 定位，不参与任何列布局 */}
      <CopyFeedbackToast feedback={copyFeedback} />
      {/* 项目概览卡（Task 0010）：分组头计数药丸点开；fixed 定位，不参与列布局。
          对话数 = 行同一份 groups 数据（现算，不存 state）；移除项目从卡里走（confirm 复用，
          确认后同时关卡——项目已不在列表上，卡继续开着只会展示旧事实）。 */}
      <ProjectOverviewCard open={overview !== undefined} onClose={() => setOverview(undefined)}
        mobile={isMobile}
        anchorRef={overviewAnchor}
        agentId={overview?.agentId ?? ""} projectId={overview?.projectId ?? ""} name={overview?.name ?? ""}
        sessionCount={groups.find((group) => group.project.id === overview?.projectId)?.sessions.length ?? 0}
        {...(overview !== undefined && groups.find((group) => group.project.id === overview.projectId)?.project.path !== undefined
          ? {
              onRemove: () => {
                const target = groups.find((group) => group.project.id === overview.projectId);
                if (target === undefined) return;
                setConfirm({
                  title: `移除「${target.project.name}」`,
                  message: "只从该助手移除；项目注册、该项目下的会话与记录都会保留。",
                  confirmLabel: "移除",
                  run: () => { setOverview(undefined); void unbindProject(target.project); },
                });
              },
            }
          : {})} />
      {/* 选中功能条（Task 0018）：portal 到 body，fixed 定位；按钮组合弹出时已定死 */}
      {toolbar !== null && (
        <LazyPanel loading={null}>
          <SelectionToolbar
            state={{
              text: toolbar.text,
              anchor: toolbar.anchor,
              annotatable: toolbar.annotatable,
              speaker: toolbar.speaker,
              buttons: toolbar.buttons,
            }}
            onClose={closeToolbar}
            onCopy={submitCopy}
            onAnnotate={onAnnotateFromToolbar}
            onQuote={onQuoteFromToolbar}
          />
        </LazyPanel>
      )}

      {/* 主区 · 聊天（历史作为右侧并列列，不覆盖） */}
      {/* `data-chat-column` + `relative`：房间视图（F2）的 portal 挂点（覆盖 header/main/footer）。 */}
      <div className="relative flex h-full min-w-0 flex-1 flex-col bg-surface" data-chat-column>
        {/*
         * 0035 · E2 断路修复：已登录访客打开另一张房间链接 → 顶部流内横幅给「加入」入口
         * （0025 同形态：不遮顶栏、不弹 toast、role=alert；关闭只活本页生命周期）。
         * 放在容器最顶（owner/guest 条件块之前的中性位置）：owner 块不渲染访客分支。
         * alreadyMember:true / 非房间码 / 探测失败 / 用户关闭 → 都不渲染（结构性不存在）。
         */}
        {guestTransport && guestJoinData !== undefined && !guestJoinDismissed && (
          <div role="alert" data-testid="guest-join-banner"
            className="flex shrink-0 items-center gap-2 border-b border-line bg-sunken px-4 py-2 text-meta text-ink-700">
            <AppIcon name="info" size={14} className="shrink-0" aria-hidden="true" />
            {/* 0040（F4 修）：列**全部**目标房名（多房码一次 join 全加；不再只显示第一间）。 */}
            <span className="min-w-0 flex-1">
              你在打开房间「{guestJoinData.rooms.map((room) => room.title).join("、")}」，还没有加入
              {guestJoinError !== undefined && <span className="text-danger">（{guestJoinError}）</span>}
            </span>
            <Button size="sm" variant="primary" className="shrink-0" data-testid="guest-join-banner-confirm"
              disabled={guestJoinBusy} onClick={() => { void joinGuestRoomFromBanner(); }}>
              {guestJoinBusy ? "正在加入…" : "加入"}
            </Button>
            {guestJoinError !== undefined && (
              <Button size="sm" className="shrink-0" data-testid="guest-join-banner-retry"
                disabled={guestJoinBusy} onClick={() => { void joinGuestRoomFromBanner(); }}>重试</Button>
            )}
            <Button size="sm" className="shrink-0" data-testid="guest-join-banner-dismiss"
              disabled={guestJoinBusy} onClick={() => setGuestJoinDismissed(true)}>关闭</Button>
          </div>
        )}
        {/* 0020：访客在房间 → 房间视图（lazy，主 chunk 只多一个 lazy 引用 + 本处分派）。 */}
        {guestTransport && activeRoom !== undefined && (
          <LazyPanel loading={<div className="flex h-full items-center justify-center"><Spinner size={16} /></div>}>
            <GuestRoom
              room={activeRoom}
              principal={principal}
              live={guestLive}
              onBackToSessions={() => { guestRoomDismissed.current = true; setActiveRoomId(undefined); }}
              {...(guestRooms.length > 1 ? { onSwitchRoom: () => setRoomSwitcherOpen(true) } : {})}
              onOpenSession={(openAgentId, openSessionId, openTitle) => {
                // 0033：访客从房间会话抽屉/成员私聊打开——退出房间视图、按 sessionId 打开
                // GuestConversation（Q3 隔离：不进访客普通会话列表，只是直接打开视图）。
                // 0037（reviewer 0010 A-7/B-5）：agentId 不再丢——走 openSession，其访客分支
                // setAgent(agentFor(openAgentId))，头图/作者名/焦点跟对人（此前 agents[0] 兜底：
                // 点不同 agent 显示错头像/错名，且 sendFocus 拿旧 agentId+新 sessionId 发焦点）。
                // agentFor 查不到（房间成员不在访客 scope）→ {id, name: id} 诚实降级（不猜名）。
                guestRoomDismissed.current = true;
                setActiveRoomId(undefined);
                setGuestRoomSessionMeta({ sessionId: openSessionId, ...(openTitle !== undefined ? { title: openTitle } : {}) });
                const owner = agentFor(openAgentId);
                if (owner !== undefined) void openSession(owner, openSessionId);
              }} />
          </LazyPanel>
        )}
        {/* 「我的房间」切换器（0040 · T6b）：唯一入口的列表（guest-open-room / 对话区房钮 / 房内标题三个触点，
            >1 间才可达——1 间永远直接进）。选中态高亮当前房；选择即进（GuestRoom 换 prop 自行重拉）。 */}
        {roomSwitcherOpen && (
          <Modal title="我的房间" onClose={() => setRoomSwitcherOpen(false)} width={360}>
            <div data-testid="guest-rooms-switcher" className="flex flex-col gap-0.5">
              {guestRooms.map((room) => (
                <ClickableRow key={room.id} shape="row"
                  data-testid={`guest-rooms-switcher-item-${room.id}`}
                  aria-current={room.id === activeRoomId ? "true" : undefined}
                  onClick={() => { guestRoomDismissed.current = false; setActiveRoomId(room.id); setRoomSwitcherOpen(false); }}
                  className={`min-h-11 px-2 sm:min-h-9 ${room.id === activeRoomId ? "bg-wash-chip" : ""}`}>
                  <span className="min-w-0 flex-1 truncate">{room.title}</span>
                  {room.id === activeRoomId && (
                    <AppIcon name="check" size={14} className="shrink-0 text-accent" aria-label="当前房间" />
                  )}
                  <AppIcon name="chevron-right" size={12} className="shrink-0 text-ink-300" />
                </ClickableRow>
              ))}
            </div>
          </Modal>
        )}
        {/* B3：访客用同一个对话区组件（MessageView + 同一套流式状态机），不是第二套界面。 */}
        {guestTransport && activeRoom === undefined && sessionId !== undefined && (
          <LazyPanel loading={<div className="flex h-full items-center justify-center"><Spinner size={16} /></div>}>
            <GuestConversation
              principal={principal}
              sessionId={sessionId}
              live={guestLive}
              refreshKey={guestRefreshKey}
              title={guestTitleOf(groups, sessionId, guestRoomSessionMeta)}
              agentId={agent?.id ?? ""}
              agentName={agent?.name ?? "助手"}
              filesOpen={panelOpen}
              canWrite={caps.canWrite}
              onToggleFiles={() => setPanelOpen(!panelOpen)}
              room={guestRoomEntry}
              onOpenRoom={() => { openRoomEntry(); }} />
          </LazyPanel>
        )}
        {guestTransport && activeRoom === undefined && sessionId === undefined && (
          <>
            <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
              <span data-testid="guest-identity" className="flex min-w-0 items-center gap-1 truncate text-micro text-ink-700">
                <AppIcon name="message-circle" size={14} className="shrink-0 text-ink-500" />
                {principal.user.username}
              </span>
              <Button size="sm" className="ml-auto" data-testid="guest-files-toggle" aria-pressed={panelOpen} onClick={() => setPanelOpen(!panelOpen)}>
                <AppIcon name="layout-sidebar-right" size={14} />文件
              </Button>
              {/* 0020：离开房间后未选会话（空态）也能回房——否则只能刷新才能回去。 */}
              {/* 房间入口（0040）：0 间不显示（A4）；1 间 label=房名直接进；>1 label=「我的房间」开切换器。 */}
              {guestRoomEntry !== null && (
                <Button size="sm" data-testid="guest-open-room" onClick={() => { openRoomEntry(); }}>
                  <AppIcon name="users" size={14} />{guestRoomEntry.title}
                </Button>
              )}
              <Button size="sm" data-testid="guest-logout" onClick={() => {
                void guestAuth.logout().finally(() => { window.location.href = `/g/${principal.inviteCode}`; });
              }}>登出</Button>
            </header>
            <div className="flex flex-1 items-center justify-center bg-sunken text-meta text-ink-500" data-testid="guest-no-session">
              从左侧选一条对话，或者点项目旁的「＋」新建一条。
            </div>
          </>
        )}
        {principal.kind === "owner" && (<>
        {/*
         * 访客身份抢占的逃生口（R2.1-133）：流内横幅——不是 toast、不自动消失；它在 data-chat-column
         * （flex-col）里把顶栏往下推，物理上不可能遮住顶栏按钮（0010 红的是 backdrop 盖顶栏，这次不用任何浮层）。
         * 访客门户 /g/*（guest-entry）与访客传输分支不渲染 owner 分支，天然不显示这条。
         */}
        {ownerHijack && (
          <div role="alert" data-testid="guest-hijack-banner"
            className="flex shrink-0 items-center gap-2 border-b border-line bg-danger-soft px-4 py-2 text-meta text-danger">
            <AppIcon name="info" size={14} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              你现在是访客身份：这个浏览器登录过分享链接，主人接口都被拒绝。点「回到主人」清除访客登录；
              再要看访客视角，请用无痕窗口或另一个浏览器档案。
            </span>
            <Button size="sm" className="shrink-0" data-testid="guest-hijack-back"
              onClick={() => { void guestAuth.logout().finally(() => { window.location.reload(); }); }}>
              回到主人
            </Button>
          </div>
        )}
        {/*
          `relative` 是手机动作层的**定位父级**（P7-S5 修正）：动作层展开时以头部为基准
          `left-11 right-11`，避开左侧返回/菜单按钮与右侧 ⋯ 本身。
          放在 header 上而不是那个 44px 宽的 ⋯ 容器上 —— 后者算出来是 1px（实测）。
        */}
        <header className="relative flex h-11 shrink-0 items-center gap-2 px-4 max-sm:h-auto max-sm:min-h-11 max-sm:pt-safe">
          {isMobile && (sessionId !== undefined ? (
            <IconButton label="返回" data-testid="mobile-chat-back" onClick={mobileChatBack}><AppIcon name="arrow-left" size={18} /></IconButton>
          ) : (
            <IconButton label="打开导航" onClick={() => openMobileNav("agents")}><AppIcon name="menu" size={18} /></IconButton>
          ))}
          {/* 头部的标题与元信息是用户数据（会话标题、模型、任务名）：截图基线只比骨架 */}
          <div className="min-w-0" data-shot-mask="header-data">
            <h1 className="truncate text-body font-semibold text-ink-900">{headerTitle}</h1>
            {/* truncate 时必须带 title：手机上实测只剩 "Life Agent · workspace · …"，
                后半段（模型 / 档位 / 任务）被截掉且没有悬停提示 = 信息不可达。 */}
            <p className="truncate text-micro text-ink-500" data-testid="header-meta" title={headerMetaText}>
              {headerMetaText}
              {/*
                以小组完成（0006c2）：这一行就是本仓的「任务信息区」——task 段在这里，
                而仓里没有独立的 Task 详情面板（右栏只有文件/对端/检视）。
                组不存在 / 字段缺 → 整块不渲染（不是空串、不是「（无）」）；**不列成员**（C491）。
              */}
              {currentTaskGroupId !== undefined && (
                <>
                  <span> · </span>
                  <span data-testid="header-task-group" data-group-id={currentTaskGroupId}
                    title={`这个 Task 以小组完成（${currentTaskGroupId}）；成员与组长见该 Task 目录的 group.json`}
                    className="rounded-control bg-wash-chip px-1 text-micro text-ink-700">{TASK_GROUP_LINE}</span>
                </>
              )}
            </p>
          </div>
          <span className="ml-auto" />
          {/*
            通知中心（E2）：铃铛 + 未读角标。**桌面与手机都放**——
            手机上它比"完整历史"更常被需要（后台会话的结果只能从这里回查）。

            位置（Task 0005）：必须在 `MobileHeaderActions`（⋯）**之前**。
            动作层用 `left-11 right-11` 定位，右侧那 44px 留的是 ⋯ 本身（它是"收起"的唯一入口，
            被动作层盖住就关不掉）；铃若排在 ⋯ 右边，那 44px 就留给铃、动作层正好压住 ⋯——
            实测 320/360/390 三档"再点 ⋯ 可关"全红，就是这个顺序造成的。
          */}
          <span className="relative shrink-0">
            <IconButton label={unreadOf(notices, agent?.id) > 0 ? `通知（${unreadOf(notices, agent?.id)} 条未读）` : "通知"}
              size="lg" active={noticesOpen}
              onClick={() => { setNoticesOpen((open) => !open); if (!noticesOpen && agent !== undefined) void loadNotices(agent.id); }}>
              <AppIcon name="bell" size={16} />
            </IconButton>
            {unreadOf(notices, agent?.id) > 0 && (
              /*
               * 角标：与列表行同一套语义色（`success-soft`/`success`，frontend 2.14）。
               * 数字上限显示 9+：角标是"有没有"的信号，精确数字在抽屉里。
               */
              // 尺寸走内联 style：角标是"有没有新通知"的信号，14px 是它的可读下限
              // （tokens 里没有这么小的档，硬套一个更大的 token 会让角标盖住铃铛）。
              <span data-testid="notices-badge" aria-hidden="true"
                className="pointer-events-none absolute -right-0.5 -top-0.5 rounded-full bg-success px-1 text-center text-white"
                style={{ minWidth: 14, height: 14, fontSize: 10, lineHeight: "14px" }}>
                {unreadOf(notices, agent?.id) > 9 ? "9+" : unreadOf(notices, agent?.id)}
              </span>
            )}
          </span>
          {/*
            手机头部（P7-S5）：标题之后**只有一个 ⋯**（外加刻意保留的铃，排在它左边），
            其余 4 个动作进动作层。⋯ 必须是这一行**最右**的控件——动作层的 `right-11` 靠它定界。
            改之前平铺 6 个图标，标题可用宽度实测 430→78px / 390→38px / 360→**8px** / ≤336→**0px**。
            动作是声明式注册（规范 2.3），加动作只改这个数组，不改布局。
          */}
          {isMobile && (
            <MobileHeaderActions open={mobileActionsOpen}
              onToggle={() => setMobileActionsOpen((open) => !open)}
              onClose={() => setMobileActionsOpen(false)}
              actions={MOBILE_HEADER_ACTIONS({
                canAdmin: caps.canAdmin,
                historyOpen: history !== undefined,
                reviewOpen,
                panelOpen,
                settingsOpen,
                sessionId,
                onHistory: toggleHistoryAction,
                onReview: () => {
                  /*
                   * 手机上的检视（P7-S5）：点它就直接开面板，**不再先要一次"选 Task"**。
                   * 理由：动作层只有 5 个位置，而"选 Task"本来就在面板内部
                   * （`review-switcher-select`）——把它单独列在这里只是重复入口。
                   */
                  openCurrentReview();
                },
                onFiles: toggleFilePanelAction,
                onSettings: toggleSettingsAction,
              })} />
          )}
          {/* 快捷显示设置（老位置）：桌面显示、手机隐藏（手机去设置页）。
              className 里用 `hidden sm:inline-flex` 会让 IconButton 自带的 inline-flex 失效，
              所以外面套一层条件渲染的容器 —— 与页面里其它"手机不渲染"的写法一致。 */}
          {!isMobile && (
            <DisplayPrefsPanel prefs={prefs} viewport={viewportWidth} onChange={setPrefs}
              open={displayPrefsOpen} onOpenChange={setDisplayPrefsOpen} />
          )}
          {!isMobile && <IconButton label="完整历史" size="lg" active={history !== undefined} disabled={sessionId === undefined}
            onClick={toggleHistoryAction}>
            <AppIcon name="history" size={16} />
          </IconButton>}
{/* 检视（桌面）：手机走头部动作层（P7-S5），见 openCurrentReview */}
          {!isMobile && (
          <IconButton label="检视当前 Task 的改动" size="lg" active={reviewOpen}
            onClick={openCurrentReview}>
            <AppIcon name="git-compare" size={18} />
          </IconButton>
          )}
          {/*
            A3 的「箭头」：主按钮看当前 Task，这个按钮打开面板并把焦点放到"检视对象"选择器上。
            为什么不做真正的 split button 下拉：面板里已经有原生 `<select>`（键盘可达、无自绘成本），
            再自绘一个下拉等于同一类 UI 两套实现（frontend-spec 2.3）。
          */}
          {!isMobile && <IconButton label="选择要检视的 Task" size="lg"
            onClick={() => {
              const current = reviewTask;
              if (current === undefined) { toast("先点左边的检视按钮打开面板"); return; }
              openReview(current);
              window.setTimeout(() => {
                document.querySelector<HTMLSelectElement>("[data-review-switcher-select]")?.focus();
              }, 350);
            }}>
            <AppIcon name="selector" size={16} />
          </IconButton>}
          {!isMobile && <IconButton label={panelOpen ? "收起文件面板" : "展开文件面板"} size="lg" active={panelOpen}
            onClick={toggleFilePanelAction}>
            <AppIcon name="layout-sidebar-right" size={16} />
          </IconButton>}
          {/* 设置入口：桌面在图标轨底部；手机走头部动作层（P7-S5，见 MOBILE_HEADER_ACTIONS）。
              改之前手机这里有第 6 个图标，标题被挤到 8px。 */}
        </header>

        <div className="relative min-h-0 flex-1">
          {!settingsOpen && <main ref={scrollRef}
            onScroll={(event) => {
              const node = event.currentTarget;
              const bottom = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
              followTail.current = bottom;
              setAtBottom(bottom);
            }}
            /* overscroll-y-contain（Task 0016 · P2-S2）：滚到头不把浏览器手势带出来
               （Android 下拉刷新 / 边缘返回）。根上的 none 管"页面本身不滚"，这里管"嵌套滚动区不链出"。 */
            className="h-full w-full overflow-y-auto overscroll-y-contain px-4 py-4 sm:px-6 sm:py-5">
            <div ref={contentRef} className="mx-auto flex w-full max-w-reading flex-col gap-4" data-shot-mask="chat-body">
              {/*
                * 聊天区的四种表面（Task 0019）由 `chatSurfaceOf` 判定，互斥：
                *   loading（首屏恢复中 / 消息在路上）→ 消息骨架，**不写任何结论**；
                *   empty-project / empty-session / empty-message → 三种真空态；
                *   content → 下面是消息列表（骨架不出现）。
                * 改前：`sessionId === undefined` 一成立就画「先选择项目」，`sessionId !== undefined`
                * 且 messages 为空就画「发一条消息开始对话」—— 前者在刷新首帧必然出现（sessionId 尚未播种），
                * 后者在每条会话打开时闪一次（消息还在路上）。两处都是把"没到"当成"没有"。
                */}
              {/*
                * `blank`（Task 0042 · P5）：应用内导航中且没有内容 → **什么都不画**。
                * 不画骨架（把"点了"变成"卡了"），也不写任何结论（「先选择项目」「发一条消息开始对话」
                * 都会在 200ms 后被推翻 —— 规范 2.32「未就绪不写结论」）。
                */}
              {chatSurface === "loading" && <MessageSkeleton rows={4} />}
              {chatSurface === "error" && loadFailure !== undefined && (
                /*
                 * 加载失败出口（Task 0028 · P2）。
                 *
                 * 以前这里什么都没有：请求挂住 → 永久骨架；请求 500 → 一片空白。
                 * 现在给"原因 + 重试"，并把技术细节留在日志里（界面上不出现 status/堆栈）。
                 * 为什么用 EmptyState 而不是新造一种形态：`specs/frontend-development/frontend-spec.md` §5
                 * 要求失败态与空态同一套容器，别再长第三种提示样式。
                 */
                <EmptyState
                  icon={<AppIcon name="info" size={22} />}
                  title={failureTextOf(loadFailure)}
                  hint="可以点下面的重试；如果一直失败，看一下后端是否在运行。"
                  action={
                    <button type="button" data-testid="chat-load-retry"
                      onClick={() => { const owner = agentFor(sessionOwnerIdRef.current); if (owner !== undefined && sessionId !== undefined) void openSession(owner, sessionId); }}
                      className="rounded-control bg-accent-solid px-3 py-1.5 text-meta font-medium text-white">
                      重试
                    </button>
                  }
                />
              )}
              {chatSurface === "empty-project" && (
                <EmptyState icon={<AppIcon name="message-circle" size={22} />} title="先选择项目" hint="左侧第 2 列选一个项目。" />
              )}
              {chatSurface === "empty-session" && (() => {
                /* 项目级空态的文案由纯函数给（P1-S2）：有对话说"选一条（N 条）"，
                   一条都没有才说"发一条消息开始对话"。两句在同一个位置只能出现一种事实。 */
                const copy = emptySessionCopyOf(projectSessionCount);
                return <EmptyState icon={<AppIcon name="message-circle" size={22} />} title={copy.title} hint={copy.hint} />;
              })()}
              {chatSurface === "empty-message" && (
                <EmptyState icon={<AppIcon name="message-circle" size={22} />} title="发一条消息开始对话" hint="输入并发送即可，第一条消息会写进这个会话。" />
              )}
              {(() => {
                // 折叠粒度 = **一轮**（用户发一句话 → 下一条用户消息之前）
                // 实测本会话每轮 assistant 消息数中位 6、最多 198：按消息折会碎成上百块，必须按轮分。
                const spans = groupIntoSpans(messages);
                /*
                 * 轮次序号（Task 0030）：每条消息在全量会话里是第几轮。
                 *
                 * 偏移（窗口外的 user 数）由 rail 的全量刻度算出：rail 与会话详情是同一个
                 * `displayMessagesOf` 投影（api 2.7），它的 user 刻度数 − 已加载数组里
                 * 带 rail id 的 user 数 = 窗口外 user 数。数"带 id"是因为流式新增的 user
                 * （乐观插入/回执插入）还没有 id，它由窗口内计数数到，恰好不重不漏。
                 *
                 * 何时可算：短会话（无更早页）窗口 = 全量，偏移恒 0；长会话等 rail 到达。
                 * 两者都不满足时不渲染序号（frontend 2.32：未就绪不写结论，不先画一个错数再改口）。
                 */
                const turnNumbers = (() => {
                  const railReady = !hasOlderMessages || railTicks.length > 0;
                  if (!railReady || messages.length === 0) return undefined;
                  const railUserTotal = railTicks.reduce((count, tick) => count + (tick.role === "user" ? 1 : 0), 0);
                  const railIds = new Set(railTicks.map((tick) => tick.id));
                  const loadedIdUsers = messages.reduce((count, message) => count + (message.role === "user" && message.id !== undefined && railIds.has(message.id) ? 1 : 0), 0);
                  return turnNumbersOf(messages, Math.max(0, railUserTotal - loadedIdUsers));
                })();
                /*
                 * 每条消息属于哪一**行**（= 轮的起点消息下标）。
                 *
                 * 为什么必须是 O(n)：旧写法对每条消息遍历全部 `spans`，是 O(n²) ——
                 * 实测 8000 条消息 44.45ms、3000 条 6.36ms（每次渲染都跑）。
                 * 基准：`repo/bench-turnstart.mjs` 的现成数据（Task 0042 建的）。
                 * 线性版 8000 条 0.18ms，且结果与旧版逐项相等（有单测锁）。
                 */
                const turnStartOf = (() => {
                  const out = new Array<number>(messages.length);
                  for (const span of spans) {
                    const start = Math.max(0, span.userIndex);
                    if (span.userIndex >= 0) out[span.userIndex] = start;
                    for (const reply of span.replyIndexes) out[reply] = start;
                  }
                  for (let i = 0; i < out.length; i += 1) if (out[i] === undefined) out[i] = i;
                  return out;
                })();
                /*
                 * 行级窗口（Task 0042 · P3-a）：行 = 轮（`spans`），不是消息条数。
                 * 实测单轮 312 条的会话里，消息级窗口整体失效（`turnStartOf` 塔缩成一个值）。
                 */
                const loadedRows = spans.length;
                loadedRowsRef.current = loadedRows;
                const slice = reduceWindow({
                  windowSize: windowState.windowSize,
                  loadedRows,
                  initialCommit: windowState.initialCommit,
                });
                const windowStart = { startRow: slice.startRow, hasMore: slice.bounded };
                /*
                 * 窗口起点的**消息下标**：行起点 = `spans[startRow].userIndex`（隐式轮取 -1 → 归 0）。
                 * 渲染循环按消息下标剪裁，所以要在这里把"行"翻译成"消息"一次
                 * （规范 2.39：两套坐标只能有一处换算）。
                 */
                const startSpan = spans[slice.startRow];
                const startMessageIndex = slice.startRow === 0
                  ? 0
                  : Math.max(0, startSpan === undefined ? messages.length : Math.max(0, startSpan.userIndex));
                // 供 `jumpToTick` 读最新值（上面那条 ref 的注释）：渲染期同步，不进依赖表
                windowStartRowRef.current = windowStart.startRow;
                // 反查：任意一条消息（包括没有 user 的孤儿段）→ 它属于哪一轮
                const spanByIndex = new Map<number, (typeof spans)[number]>();
                for (const span of spans) {
                  if (span.userIndex >= 0) spanByIndex.set(span.userIndex, span);
                  for (const reply of span.replyIndexes) spanByIndex.set(reply, span);
                }

                /*
                 * 折叠集合**先算后渲染**（Task 0047）。
                 *
                 * 旧写法在渲染循环里由宿主就地 `folded.add` —— 它隐含依赖「宿主先于被收者渲染」。
                 * 常规折叠的宿主是首条回复，恰好成立；失败重试轮（`failure-only`）的宿主是**尾条**，
                 * 等它渲染时前面几条早就画完了 → 收不掉（实测：4 次重试 4 个头全在）。
                 * `foldDecisionOf` 是纯函数、每轮一次、廉价 —— 在这里对全部轮各问一次即可。
                 */
                const folded = new Set<number>();
                for (const span of spans) {
                  const decision = foldDecisionOf(messages, span);
                  if (decision.kind === "folded") {
                    for (const hiddenIndex of decision.hidden) folded.add(hiddenIndex);
                  }
                }
                /**
                 * 批注按**轮**分组（Task 0008 · P2 修订，用户 2026-11-04 规则）：
                 *
                 *  - **未发送**（pending）→ 全部显示在【最新一轮】Agent 回复的 MarkBar 下，
                 *    不管它标的是哪一轮的文字——它们语义上属于"下一次要发出的消息"；
                 *  - **已发送**（consumedBy = 该轮用户消息 id）→ 显示在**被发送那一轮**的 MarkBar，
                 *    历史不动。
                 *
                 *  这样每条 Agent 回复下面最多一个 MarkBar；一个对话里多个轮次各有各的。
                 */
                const latestReplyId = (() => {
                  const last = spans[spans.length - 1];
                  if (last === undefined) return undefined;
                  const replies = last.replyIndexes.map((i) => messages[i]).filter((m): m is Message => m !== undefined && m.role === "assistant" && m.id !== undefined);
                  return replies[replies.length - 1]?.id;    // 最新轮最后一条回复（占位回复也算）
                })();
                // 各轮"MarkBar 挂点"：轮末回复若被过程条折叠，改挂**该轮第一条可见回复**。
                //
                // 为什么是第一条：过程条挂在轮的第一条回复上，同轮其余回复全部被收进去不渲染
                //（见渲染循环里的 `folded.add`——它在循环里才执行，这里必须**独立复算同一规则**，
                //  否则 MarkBar 会挂到一条不渲染的消息上跟着消失，2026-11-04 实测）。
                // 折叠条件与循环里一致：`process.stats.tools > 0 || thinking > 0` 且该轮不是首条。
                const visibleLastReplyByUserMessageId = new Map<string, string>();
                for (const span of spans) {
                  if (span.userIndex < 0) continue;
                  const user = messages[span.userIndex];
                  if (user?.id === undefined) continue;
                  const replyMsgs = span.replyIndexes.map((i) => messages[i]).filter((m): m is Message => m !== undefined);
                  if (replyMsgs.length === 0) continue;
                  const hasProcess = (m: Message): boolean => {
                    const blocks = m.blocks ?? [];
                    return blocks.some((b) => b.type === "toolCall" || b.type === "thinking");
                  };
                  // 首条回复永远可见（过程条宿主）；只有当"轮内存在其他可见回复"时轮末才算可见。
                  // 规则：若轮内任何一条非首条回复**没有**过程块（单独渲染的最终正文），轮末可见；
                  //      否则（全部折叠）可见轮末 = 首条回复。
                  const anchorable = replyMsgs.some((m, i) => i > 0 && !hasProcess(m));
                  const anchor = anchorable ? replyMsgs[replyMsgs.length - 1] : replyMsgs[0];
                  if (anchor.id !== undefined) visibleLastReplyByUserMessageId.set(user.id, anchor.id);
                }
                const annoGroups = groupAnnotationsByReply(anno.annotations, messages, latestReplyId, visibleLastReplyByUserMessageId);
                // ResponseBar 的过程区展开态（本 session 用户点过则听用户的，否则按 live 定）
                const responsePref = responsePrefs[sessionId ?? ""] ?? readResponsePref(sessionId);
                /*
                 * 回合结论的**唯一挂点**（Task 0040）：一轮恰好一个宿主。
                 *
                 * 旧写法是"跟着进行中/最新那条走"：`messageLive（轮级）|| index === lastAssistantIndex`。
                 * 前半句是轮的属性、却乘到了每一条消息上；后半句又另行指定一个宿主 ——
                 * 两者同时成立时就会挂两处，而折叠失效时前半句会把整轮变成 N 个宿主。
                 * 现在只有一个函数回答这个问题，渲染循环里不再做第二遍判断。
                 */
                const conclusionHost = conclusionHostOf(messages);
                /*
                 * 失败横幅「当前态」的唯一活跃下标（Task 0026）：算一次、逐条消费。
                 * 判据在 `api/failure-historical.ts`（busy / 末条流式 / 末条即失败块，三态同源）。
                 * 旧行为对照：空闲且无流式时它恒等于 `messages.length - 1`，与旧判据完全一致；
                 * busy / 流式窗口里它为 undefined —— 旧失败横幅立即退居历史，不等刷新（用户 2026-12-04 拍板）。
                 */
                const activeFailureIndex = activeFailureIndexOf(messages, busy);
                const rendered = messages.map((message, index) => {
                  /*
                   * 压缩卡（P7-S9b）：位置在消息流最前面，而渲染窗口只保留最后 50 条 ——
                   * 不特判的话"补回队首的压缩标记"会被窗口裁掉，界面上依旧看不到压缩发生过
                   * （实测：接口有 1 条、页面上 0 张卡）。它是"从这里往前被压缩过"的说明，必须常显。
                   */
                  const cardBlock = (message.blocks ?? []).find((block) => block.type === "compaction");
                  if (cardBlock !== undefined) {
                    return <CompactionCard key={message.id ?? `card-${index}`} block={cardBlock} />;
                  }
                  /*
                   * 行级窗口（Task 0042 · P3-a）：`index` 是**消息下标**，窗口按**行**（轮）切。
                   * 用 `turnStartOf` 把消息下标翻译成行起点，再与 `startRow` 比 ——
                   * 两套坐标在这里做一次显式换算，不在别处再算一遍（规范 2.39 唯一事实源）。
                   */
                  if (turnStartOf[index] !== undefined && turnStartOf[index] < startMessageIndex) return null;
                  if (folded.has(index)) return null;
                  // 动作挂在"被重发的那条用户消息"上（不是助手的错误提示）；不另起一行
                  const plan = resend?.index === index ? resend : undefined;
                  const isUser = message.role === "user";
                  // 该轮的全部回复（用户消息之后、下一条用户消息之前）
                  const thisSpan = spanByIndex.get(index);
                  const replies = thisSpan?.replyIndexes ?? [];
                  const replyMessages = replies.map((i) => messages[i]).filter((m): m is Message => m !== undefined);

                  // 过程折叠只处理助手侧，且只在"有过程"时生效（0 工具 0 思考 = 纯聊天，不折）
                  // 折叠后的容器是这一轮的**第一条**回复（通常是 assistant）；其余回复被收进它的过程条
                  let process: { stats: ProcessStats; live: boolean; textIndexes: readonly number[] } | undefined;
                  let mergedBlocks: Block[] | undefined;
                  /** 与 `mergedBlocks` 一一对应的原点（Task 0028 · P1）：取思考正文时用，保证 (entryId, blockIndex) 同源。 */
                  let mergedOrigins: Array<ThinkingOrigin | undefined> | undefined;
                  /** 本轮是否还在生成（轮级；多段回复时挂在第一段上的过程条也要跟着展开）。 */
                  const replyLive = replyMessages.some((m) => m.streaming === true);
                  /*
                   * 压缩卡不能当过程条的宿主（P7-S9b）：它常是**隐式轮**（userIndex = -1）的第一条回复，
                   * 而它后面到第一条用户消息之间的 assistant 段会被整段折进它——卡片没有 ResponseBar，
                   * 折进去的消息就彻底消失了（实测：320 条消息的会话只剩 3 条可见）。
                   *
                   * Task 0040：改成「宿主往后挪」而不是「整轮不折」。旧写法 `firstReplyIsCard → 跳过折叠`
                   * 在「窗口整段落在一轮内部 + 服务端补回压缩卡」时会让 200 段全部单独渲染，
                   * 用户看到「思考过程 + 工具块 + 中断提示」重复 200 遍。现在宿主由 `foldDecisionOf` 统一算，
                   * 卡片既不隐藏、也不当宿主。
                   */
                  const foldHere = thisSpan === undefined ? { kind: "none", reason: "no-reply" } as const : foldDecisionOf(messages, thisSpan);
                  if (!isUser && foldHere.kind === "folded" && foldHere.hostIndex === index) {
                    /*
                     * 参与合并的回复 **不含压缩卡**（Task 0040）：卡片是"从这里往前被压缩过"的**标记**，
                     * 不是这一轮的内容。它已经在循环开头按 `cardBlock` 单独渲染过，再进合并块就会画两遍
                     * （实测：`evidence/probe-render-live.mjs` 的 `cards` 从 1 变 2）。
                     *
                     * 三处必须同时用这份列表：`allBlocks`（统计）/ `textIndexes`（正文下标）/ `originsOf`（合并块）。
                     * 只改一处就会错位：下标算在含卡片的数组上、合并块却剔除了卡片 → 正文被当成过程块。
                     */
                    const contentReplies = replyMessages.filter((message) => !isCardMessage(message));
                    const allBlocks = contentReplies.flatMap((m) => m.blocks);
                    // 时长（Task 0015 · P4）：**墙钟**，与 SessionBar 的累计口径、以及「当前回合」
                    // 进行中那个秒数是同一个函数（`turnWallMsOf`）算出来的。
                    // 以前这里用 Σassistant.durationMs（纯模型时间），跑完会比跑的时候小，
                    // 数字往回跳（实测 sleep 6 的回合：墙钟 34417ms vs ΣdurationMs 28323ms，案例 C004）。
                    // **进行中不算时长**：那一刻的墙钟由 SessionBar 的「当前回合」在显示（它每秒在走）。
                    // 这里只在**完成后**给一个定值，避免同一个数在两个地方各说一套（案例 C004）。
                    const span = spanByIndex.get(index);
                    const wallMs = replyLive || span === undefined ? undefined : turnWallMsOf(messages, span);
                    const tokens = replyMessages.reduce((sum, m) => sum + (m.tokens ?? 0), 0);
                    const stats = statsOf(allBlocks, {
                      ...(wallMs !== undefined && wallMs > 0 ? { durationMs: wallMs } : {}),
                      ...(tokens > 0 && !replyLive ? { tokens } : {}),
                    });
                    const live = replyLive;
                    /*
                     * 失败/中断的轮次保持展开：用户要能看到它停在哪、为什么停。
                     *
                     * 判据取 "整轮的结局"，**不取** "轮内有没有某一段失败"（Task 0047）：
                     * 中途被网关抖一下（Cloudflare 520）之后 Pi 继续跑完了，那一轮仍是成功的。
                     * 旧写法 `replyMessages.some(m => m.failure || m.error)` 与
                     * `foldDecisionOf` 里的同一个判断是**同一事实的两处实现** ——
                     * 两处必须同时改，只改一处等于没改（`specs/code/api/api.md` 2.7）。
                     * 现在两处都调 `endedInFailure`（唯一实现）。
                     */
                    const failed = endedInFailure(messages, thisSpan ?? { replyIndexes: replies });
                    if (hasProcess(stats) && !failed) {
                      /**
                       * "最终正文"= 本轮**最后一段** text（chat.md §3.3），其余块进过程区。
                       *
                       * **流式期间不搬家**（Task 0018 · T1）：轮还在跑时，所有 text 块都留在正文里。
                       *
                       * 为什么（用户 2026-11-16 报"回复过程中文字区域一直在花屏"）：
                       * 模型每开始一个新 text 段（思考→说一句→调工具→再说一句），上一段就从正文
                       * **消失、出现在上方过程区**，同时 React key 从 `t-1` 变成 `p-1` → 整块卸载重建
                       *（Markdown 重解析、代码高亮重画、高度变化）。一轮里 assistant 消息数实测中位 6、
                       * 最多 198（`turn-group.ts` 注释），于是"一直在跳"。
                       * 流式期保持"只追加"，折叠只在**这一轮结束**时发生一次（Measurement: 4 段回复
                       * 产生 22 次位置跳变与 2 次整块重挂，见 Task 0018 evidence/diag13）。
                       */
                      const textIndexes: number[] = [];
                      if (replyLive) {
                        // 流式：全部 text 留在正文（过程区只剩思考/工具）
                        let cursor = 0;
                        for (const m of contentReplies) {
                          m.blocks.forEach((block, bi) => {
                            if (block.type === "text" && block.text.trim() !== "") textIndexes.push(cursor + bi);
                          });
                          cursor += m.blocks.length;
                        }
                      } else {
                        let cursor = 0;
                        let lastText = -1;
                        for (const m of contentReplies) {
                          m.blocks.forEach((block, bi) => {
                            if (block.type === "text" && block.text.trim() !== "") lastText = cursor + bi;
                          });
                          cursor += m.blocks.length;
                        }
                        if (lastText >= 0) textIndexes.push(lastText);
                      }
                      process = { stats, live, textIndexes };
                      // 这一轮的块已合并：渲染时用**全部回复的块**，否则最终正文在后面的回复里就丢了
                      {
                        // 合并块与原点**同一次循环**产出：这样 blocks[i] 与 origins[i] 必然是同一条 entry 里的同一个块
                        //（Task 0028 · P1；分成两次算就是 D3 的成因）。
                        const merged = originsOf(contentReplies);
                        mergedBlocks = merged.blocks;
                        mergedOrigins = merged.origins;
                      }
                      // 隐藏已由循环前的 `folded` 预计算完成（宿主不再就地 add：
                      // failure-only 的宿主是尾条，就地 add 依赖渲染顺序，收不掉前面的）。
                    }
                  }
                  // 头像与名字（Task 0012 · D12b）：每条消息按**它自己的作者**渲染——
                  // 主人看访客会话时，访客的话显示访客的名字与首字母头像，不再显示成主人自己。
                  // 普通会话（只有主人自己说话）仍显示「我」：没有 `author` 的老数据回落当前查看者。
                  // 左右对齐不变（D10：保持现状，只换头像名字）。
                  // 头像尺寸随字号缩放（用户 2026-11-02：字号变大而头像不变会畸形）
                  const avatarSize = avatarSizeOf(22, prefs.font.scale);
                  // 身份只从 `api/user-message.ts` 的 `authorOfMessage` 来（author → 老 speaker → 当前查看者），
                  // 这里只把身份映射成头像组件，不另写一份「谁是谁」的映射。
                  const identity = authorOfMessage(message.author, isUser ? message.speaker : undefined, isUser ? profile : agent, isUser);
                  /*
                   * 署名来源 → 头像（Task T3）：三类身份三种画法，**不写“不是 agent 就是用户”的二元回退**。
                   * 定时任务不是人：不画档案照片/首字母/Agent 色；徽标只是一个 ⏰ 字符（任务书 §3），
                   * 不占头像的几何——它的身份靠名字（「定时任务 S1」）说清楚。
                   */
                  const avatarNode = identity === undefined
                    ? undefined
                    : identity.kind === "agent"
                      ? <AgentAvatar id={identity.id} name={identity.name} avatar={agents.find((item) => item.id === identity.id)?.avatar} size={avatarSize} />
                      : identity.kind === "schedule"
                        ? <span aria-hidden="true">⏰</span>
                        // user（主人）仍用档案头像（含真实图片）；访客没有档案，走「无头像 → 首字母」
                        : <UserAvatar profile={identity.kind === "user" && profile !== undefined ? profile : { id: identity.id, name: identity.name, avatar: null }} size={avatarSize} />;
                  const authorName = identity?.name;

                  // 折叠时 blocks 用合并后的全轮块；不折叠时就是本条消息的块
                  const renderBlocks = mergedBlocks ?? message.blocks;
                  const renderOrigins = mergedOrigins;   // 未折叠时为 undefined：坐标系统一，用本条的 messageId + index

                  /**
                   * MarkBar 的数据（Task 0008 · P2 修订）：按**轮**分组后挂在本回复下的批注。
                   * - pending 全部挂在最新一轮（不管标在哪个轮次的文字上）；
                   * - consumed 挂在被发送那一轮；
                   * 分组逻辑见 `anno-groups.ts`（纯函数 + 单测）。
                   */
                  /**
                   * ResponseBar 的数据（Task 0008 · P3 修订）。
                   *
                   * 只说**这一轮**：过程统计 + 进行中状态 + 回合结论文案。
                   * 会话累计指标（轮次/工具/耗时/token/平均速度/上下文/请求体）归输入框上方的
                   * `SessionBar`（用户 2026-11-05："turnstat bar 把一些信息换为累计的信息"），
                   * 不再挂在回复上——两处都显示同一份数字就是重复。
                   */
                  const isThisStreaming = message.streaming === true;
                  /** 这一轮是否还在生成（**轮级**，不是"这条消息在跑"）。
                   *
                   * 只用于**属于这一轮的那个控件**（过程区展开、等待过渡）；
                   * **不得**用它决定"结论要不要挂在这条上"——轮级的真值乘到每条消息上，
                   * 会让一句回合结论被打印 N 次（Task 0040：实测 200 次）。
                   */
                  const messageLive = isThisStreaming || replyLive;
                  /** 过程区**当前是否展开**（渲染与点击共用这一个值，Task 0015 · P2）：
                   *  以前点击自己拿 `busyRef` 再算一遍，两处 live 不同源时点一下会算出相反的 next。 */
                  const messageProcessOpen = processOpenOf(responsePref, messageLive);
                  const messageResponseBar = message.role === "assistant"
                    ? {
                        // 进行中：轮在跑 → live（等待过渡 / 过程块展开）；占位（无 blocks）→ 等待过渡
                        ...(messageLive ? { live: true, waiting: (message.blocks?.length ?? 0) === 0 } : {}),
                        // **动态状态不在这里**（Task 0015 · P5，用户 2026-11-07）：
                        // "关于动态的东西……直接放到 session bar 里面，这样也别做两套了。只是每一次
                        //  response bar 完成之后，他自己的信息自己给他那儿展示，在正在完成的过程当中，
                        //  就还是显示在 session bar"。
                        // 所以 step / phase / activeTool / retry / 秒数全部只由 SessionBar 的「当前回合」显示，
                        // 这里只在**完成后**给出过程摘要（stats，见 process）。
                        // 回合结论文案（对账成功/中断原因等）：只挂在一轮的那个宿主上（Task 0040）
                        ...(index === conclusionHost && renderStatus !== undefined ? { status: renderStatus } : {}),
                        // 过程区受控展开（per-session 持久；规则唯一来源 processOpenOf）
                        processOpen: messageProcessOpen,
                        onToggleProcess: () => toggleResponseProcess(messageProcessOpen),
                      }
                    : undefined;

                  const messageMarkBar = message.role === "assistant" && message.id !== undefined
                    ? (() => {
                        const list = annoGroups.get(message.id) ?? [];
                        return list.length === 0 ? undefined : {
                          annotations: list,
                          messageOrder: messageOrderForAnnos,
                          onRowClick: onAnnoRowClick,
                          pinnedOf: annoPinnedOf,
                          onRemove: annoActions.remove,
                          onRemoveAll: () => {
                            for (const a of list) annoActions.remove(a.id);
                          },
                        };
                      })()
                    : undefined;

                  // 轮次序号（Task 0030）：完成态的 assistant 才传（流式占位不写结论，规范 2.32）
                  return (
                    <MessageView key={message.id ?? index} role={message.role} blocks={renderBlocks} messageId={message.id} busy={message.streaming === true}
                      {...(renderOrigins !== undefined ? { blockOrigins: renderOrigins } : {})}
                      loadThinking={loadThinkingOf}
                      loadToolPayload={loadToolPayloadOf}
                      annotationsOfBlock={annotationsOfBlockOf(message.id)}
                      annotationActions={annoActions}
                      draftRequest={draftRequest !== null && draftRequest.messageId === message.id ? draftRequest : null}
                      {...(onDraftHandled !== undefined ? { onDraftHandled } : {})}
                      {...(messageResponseBar !== undefined ? { responseBar: messageResponseBar } : {})}
                      {...(messageMarkBar !== undefined ? { markBar: messageMarkBar } : {})}
                      onOpenPeer={openPeerPanel}
                      {...(avatarNode !== undefined ? { avatar: avatarNode } : {})}
                      {...(authorName !== undefined ? { authorName } : {})}
                      authorKind={identity?.kind}
                      {...(turnNumbers !== undefined && message.role === "assistant" && message.streaming !== true ? { turnNumber: turnNumbers[index] } : {})}
                      {...(process !== undefined ? { process } : {})}
                      {...(message.at !== undefined ? { at: message.at } : {})}
                      {...(message.error !== undefined ? { error: message.error } : {})}
                      {...(message.failure !== undefined ? { failure: message.failure } : {})}
                      {...(message.failure !== undefined && index !== activeFailureIndex ? { historical: true } : {})}
                      {...(retriedTimes !== undefined && index === messages.length - 1 ? { retriedTimes } : {})}
                      {...(failureFixHint !== undefined && index === messages.length - 1 ? { fixHintText: failureFixHint } : {})}
                      {...(plan !== undefined ? { onRetry: () => void sendText(plan.text) } : {})} />
                  );
                });
                // 顶部哨兵 + 提示（P4-S2）：只有真的还有更早的内容才出现。
                // 放"渲染数组的最前"而不是 message 列表里，避免被过程条折叠逻辑影响。
                /*
                 * 哨兵出现条件（B3 修正）：客户端渲染窗口之外还有内容 **或** 服务端还有更早的一页。
                 * 只判前者的话，200 条到顶后哨兵消失 —— 用户以为"这就是全部"，而实际还有 80 条。
                 */
                /*
                 * 待发送消息（E 阶段）：**接在消息流末尾**的弱化用户气泡。
                 *
                 * 为什么在这里而不在输入框上方：位置本身就是信息 ——
                 * 它排在我最后一句话的后面，而且"我发了一条消息"这件事必须落到对话上
                 * （第一版只在输入框上方画了一个小列表，实测用户以为消息丢了）。
                 * 它们不是真消息（还没发出去），所以不进 `messages`、不改 `messages.length`、
                 * 不参与末尾判定（重试/结论等）——那些只认服务端事实。
                 */
                const pending = sessionId !== undefined ? (runFacts.queue[sessionId] ?? EMPTY_QUEUE) : EMPTY_QUEUE;
                const pendingNodes = pending.map((item, pendingIndex) => (
                  <PendingMessage key={`pending-${item.id}`} item={item} index={pendingIndex} total={pending.length}
                    actions={pendingActions} />
                ));
                /*
                 * 时间线 = 已渲染的消息 + 待发消息（room 已删 · Task 0006：不再与房间项交错）。
                 * 流式期间本层只追加不重排（frontend 2.31）。
                 */
                const tail = [...rendered, ...pendingNodes];
                if (!windowStart.hasMore && !hasOlderMessages) return tail;
                return [
                  /*
                   * 顶部哨兵（Task 0042 · P3-c）：三种结局各有各的说法，不再一律写"加载更早的消息…"。
                   *
                   * 以前它是一句恒定的"加载中"，于是"到最早了""失败了""正在取"三种状态长得一模一样，
                   * 用户看到的是永久转圈（`specs/code/frontend/code.md` 2.33 要防的正是这个）。
                   * 文案由 `pagerText()` 给（纯函数，单测穷举过四种结局）。
                   */
                  <div key="load-earlier" ref={loadEarlierRef} data-testid="load-earlier"
                    data-pager-status={pager.status}
                    className="flex items-center justify-center rounded-control bg-sunken py-2 text-micro text-ink-500">
                    {pagerText(pager) ?? "加载更早的消息…"}
                  </div>,
                  ...tail,
                ];
              })()}
            </div>
          </main>}
          {/*
            * 消息导航竖条（Task 0020）：贴对话区左缘、垂直居中、一条消息一条刻度。
            * 它是 `main` 的**兄弟**而不是子节点 —— `main` 是滚动容器，放进去会跟着内容滚走。
            * 轨道自身 `pointer-events: none`（只有刻度节点可点），所以不吞正文的拖选与链接。
            */}
          {!settingsOpen && (
            <MessageRail
              ticks={railTicks}
              scrollContainer={scrollRef}
              contentRef={contentRef}
              onJump={(tick) => { void jumpToTick(tick); }}
              loadedIds={messageIds}
              onScrubbingChange={(active) => { railScrubbingRef.current = active; }}
            />
          )}
          {!settingsOpen && !atBottom && (
            <div className={`pointer-events-none absolute inset-x-0 bottom-3 ${LAYER_CLASS.rail} flex justify-center`}>
              <IconButton label="回到底部" size="lg" data-testid="jump-to-latest"
                onClick={jumpToLatest}
                className="pointer-events-auto rounded-full border border-line bg-surface sm:h-9 sm:w-9"
                style={surfaceStyle("popover")}>
                <AppIcon name="arrow-down" size={16} />
              </IconButton>
            </div>
          )}
        </div>

        <footer className="shrink-0 px-4 pb-safe sm:px-6 sm:pb-4">
          <div className="mx-auto w-full max-w-reading">
            {/* SessionBar（Task 0008 · P3 修订）：输入框上方的**会话累计**事实条 + 添加图片。
                用户 2026-11-05："turnstat bar 把一些信息换为累计的信息……图片那个可以融入到
                turnstatusbar 了，或不叫 turnstatusbar？换一个名字" → 改名 SessionBar，图片并进来。
                手机上仍回 composer 底行（那里已有添加图片）。
                **Task 0015 · P3**：用户 2026-11-07 要求把"当前回合"加回来——
                "这个能不能就直接在 session bar 里面呢？就跟之前在 turnstatusbar 里面一样，
                 而 Response bar 里面的还不能取消，相当于是在 session bar 里面添加！"
                所以 `turn` 只在生成中传（空闲时整段不渲染）；ResponseBar 那边一行不改。 */}
            {/*
              压缩状态条（Task 0041 · P2）。三态纯函数派生（`api/compaction-state.ts`）。

              为什么放这里：它与 tailError / 排队区同属“输入区之上的一条即时提示”
              （`frontend-spec` §5：“输入区是一个对象”）。

              三态语义（`frontend/code.md` 2.32）：
                · idle      → 不渲染（用 early return 判，不用 CSS 遮）
                · running   → 中性提示，告诉用户“正在压缩，为什么”
                · failed    → 失败色 + 原因（原因来自 Pi 的 errorMessage；缺失时有兜底文案）

              不做的：不提供“取消压缩”按钮（Pi 的 `abortCompaction` 有，但实测压缩次数极少、
              且用户主动取消会让上下文继续贴着上限 → 更容易溢出）；失败时也不自动重试
              （Task 0041 `02-design.md` §5：概率不支持，做了反而引入新状态）。
            */}
            {compaction.kind !== "idle" && (
              <div
                data-testid="compaction-status"
                role="status"
                aria-live="polite"
                className={`mb-1 flex items-start gap-2 rounded-panel px-3 py-2 text-micro ring-1 ${compaction.kind === "failed"
                  ? "bg-danger-soft text-danger ring-danger/30"
                  : "bg-running-soft text-ink-700 ring-line"}`}
              >
                <span className="shrink-0 font-medium">
                  {compaction.kind === "running" ? "压缩上下文" : "压缩失败"}
                </span>
                <span className="min-w-0 flex-1">
                  {compaction.kind === "running"
                    ? reasonTextOf(compaction.reason)
                    : compaction.message}
                </span>
              </div>
            )}
            {/* human 会话不渲染 SessionBar（0038）：turn 步骤/模型/payload/添加图片全是 AI 语义，human 没有回合也没有模型。 */}
            {agent?.kind !== "human" && (
              <div data-testid="composer-dock" className={`${isMobile ? "hidden" : ""} px-1 pb-1`}>
                <SessionBar totals={sessionTotals}
                {...(meta?.context !== undefined ? { context: meta.context } : {})}
                {...(meta?.payload !== undefined ? { payload: { estimated: meta.payload.effective ?? meta.payload.estimated, limit: meta.payload.limit } } : {})}
                {...(runFacts.lastTurn[sessionId ?? ""] !== undefined ? { turnId: runFacts.lastTurn[sessionId ?? ""]!.turnId } : {})}
                {...(sessionTurn !== undefined ? { turn: sessionTurn } : {})}
                /*
                 * 选图的 `<input type=file>` 只有**一个**，在 Composer 里（Task 0043 搬入）。
                 * 这里原来指 App 自己的 `fileInputRef`，搬走后就悬空了 —— 按钮点了没反应
                 * （实测：SessionBar 有「添加图片」、页面只有一个 file input、那个 input 不归它）。
                 */
                onAttachImage={() => composerRef.current?.pickFiles()} />
              </div>
            )}
            {/* 模型 A：单容器 composer（chat.md §3.5）；palette 与未来横幅都属于这个对象。 */}
            {/* 失败残留（Task 0014 · S11）：发送被拒/网络错误时留在这里，不被随后的重新拉取冲掉。
                与排队区同一容器（"输入区是一个对象"，frontend-spec §5）；下一次发送或切会话才清。 */}
            {tailError !== undefined && (
              <div data-testid="send-error" role="alert"
                className="mb-1 flex items-start gap-2 rounded-panel bg-danger-soft px-3 py-2 text-micro text-danger ring-1 ring-danger/30">
                <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1">{tailError}</span>
                <IconButton label="关闭提示" size="sm" onClick={() => setTailError(undefined)} className="text-danger">
                  <AppIcon name="x" size={12} />
                </IconButton>
              </div>
            )}
            {/*
              队列状态条（E 阶段）：**内容在消息流里**（每条待发送消息是一个用户气泡，见 `PendingMessage`），
              这里只回答"队列整体什么情况、我还能做什么"。同一个对象不在两处重复呈现（api 2.7）。
            */}
            {sessionId !== undefined && (runFacts.queue[sessionId] ?? []).length > 0 && (
              <QueueBar
                count={(runFacts.queue[sessionId] ?? EMPTY_QUEUE).length}
                running={isRunning(runFacts, sessionId)}
                busy={queueBusy}
                onResume={() => void queueAction("resume", "已发送队首消息")}
              />
            )}
            {/*
              输入框（Task 0043）：草稿文本与斜杠面板在 `views/Composer.tsx` 里自管，
              **按键只重渲染这棵子树**（改前每键重渲染整棵 App：实测长会话 15.8ms/键 = 95% 帧预算）。
              App 侧只通过 `composerRef` 的命令式方法改文字。
            */}
            <Composer
              ref={composerRef}
              draftKey={draftKey}
              commands={COMMANDS}
              history={inputHistory}
              historyScope={historyScope}
              onSend={() => void send()}
              onStop={() => void stop()}
              onAbort={() => void stop()}
              onCommandDisabled={(key) => toast(commandOffNotice(key), "error")}
              onPickImages={(files) => void collectImages(files)}
              attachments={attachments}
              onRemoveAttachment={(id) => {
                const next = removeImage(pendingImages(), id);
                setAttachments(next);
                attachmentsRef.current = { key: draftKey, images: next };
              }}
              commentRefs={commentRefs}
              onRemoveCommentRef={(id) => setCommentRefs((prev) => removeCommentRef(prev, id))}
              busy={busy}
              isMobile={isMobile}
              showAttachButton={agent?.kind !== "human" && (isMobile || sessionTotals.turns === 0)}
              canWrite={caps.canWrite}
              draftMode={draftMode}
              /* 发送钮可用性：**有没有文字只有 Composer 知道**，所以只告诉它"文字之外"的条件
                 （待发批注 / 评论引用 / 有没有选中项目）。让 App 每键读一次文字才能算这个布尔，
                 那就把 state 又提回根了。 */
              canSendWithoutText={hasSendableAnnotation(anno.annotations) || commentRefs.length > 0}
              projectSelected={selectedProjectId !== undefined}
              placeholder={isMobile ? "输入消息" : "输入消息 · Enter 发送 · Esc 打断 · / 命令"}
              onComposingChange={(composing) => { composingRef.current = composing; }}
            />
          </div>
        </footer>
        </>)}
      </div>

      {/* 完整历史 · 右侧并列列 */}
      {history !== undefined && (isMobile || box.history > 0) && (
        <>
          <ResizeColumn resizeKey="c5" side={isMobile ? "right" : "left"} ariaLabel="完整历史" width={isMobile ? "100%" : box.history}
            onStart={(event) => beginDrag("c5", event)}
            className={`border-l border-nav-line ${isMobile ? `fixed inset-0 ${LAYER_CLASS.drawer} bg-surface` : ""}`}>
            <div className="flex min-w-0 flex-1 overflow-hidden">
              <LazyPanel>
                <TurnInspector agentId={history.agentId ?? agent?.id ?? ""} sessionId={history.sessionId} title={history.title}
                  agentName={agent?.name ?? "助手"} avatar={agent?.avatar} onClose={closeHistory} />
              </LazyPanel>
            </div>
          </ResizeColumn>
        </>
      )}

      {/* 右侧面板：文件面板，或"与其他 Agent 对话"的详情（抽屉打开时强制显示） */}
      {(panelOpen || activePeer !== undefined) && (isMobile || box.panel > 0) && (
        <>
          <ResizeColumn resizeKey="c4" side={isMobile ? "right" : "left"} ariaLabel="文件面板" width={isMobile ? "100%" : box.panel}
            onStart={(event) => beginDrag("c4", event)}
            className={`border-l border-nav-line bg-surface ${isMobile ? `fixed inset-0 ${LAYER_CLASS.drawer}` : ""}`}>
            {activePeer !== undefined ? (
              <div className="min-w-0 flex-1 overflow-hidden">
                <LazyPanel>
                  <PeerPanel target={activePeer} liveEvents={liveEvents} loadThinking={thinkingLoaderFor(activePeer.agentId, activePeer.sessionId)} loadToolPayload={toolPayloadLoaderFor(activePeer.agentId, activePeer.sessionId)} onOpen={() => { closePeerPanel(); void openFromNotice(activePeer.agentId, activePeer.sessionId); }} onClose={closePeerPanel} />
                </LazyPanel>
              </div>
            ) : isMobile ? (
              showTree ? (
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                  <LazyPanel>
                    <FileTree canWrite={caps.canWrite} onOpenFile={(path, name) => { openFile(path, name); setShowTree(false); }}
                      onHide={closeFilePanel} hideLabel="关闭文件面板" />
                  </LazyPanel>
                </div>
              ) : (
                <div className="min-w-0 flex-1 overflow-hidden">
                  <LazyPanel>
                    <FilePanel tabs={fileTabs} activeId={activeFileTabId}
                      onSelectTab={setActiveFileTabId} onCloseTab={closeFileTab} onPrefsChange={updateTabPrefs}
                      onClose={closeFilePanel} onShowTree={() => setShowTree(true)} />
                  </LazyPanel>
                </div>
              )
            ) : (
              /*
               * 内层不再判 `activePeer`：外层 `activePeer !== undefined ? … : (isMobile ? … : …)` 已经把
               * "有对端"这一支走完了，这里必然没有对端（再判一次 TS 会窄化成 never）。
               * 2026-11-19 自查：这里原本留着一份重复的 PeerPanel 分支，是死代码。
               */
              <>
                {showTree ? (
                  <>
                    <ResizeColumn resizeKey="c4t" width={box.tree} onStart={(event) => beginDrag("c4t", event)}
                      as="div" className="min-w-0 flex-col">
                      {/* 裁切留在内层：ResizeColumn 自己是 overflow-visible（否则把手会被裁掉一半） */}
                      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                        <LazyPanel>
                          <FileTree canWrite={caps.canWrite} onOpenFile={openFile} onHide={() => setShowTree(false)} />
                        </LazyPanel>
                      </div>
                    </ResizeColumn>
                  </>
                ) : (
                  <nav aria-label="收起的列" className="flex w-11 shrink-0 flex-col items-center border-r border-nav-line bg-nav-bg py-1.5">
                    <IconButton label="展开文件树" onClick={() => setShowTree(true)}><AppIcon name="file-text" size={18} /></IconButton>
                  </nav>
                )}
                <div className="min-w-0 flex-1 overflow-hidden">
                  <LazyPanel>
                    <FilePanel tabs={fileTabs} activeId={activeFileTabId}
                      onSelectTab={setActiveFileTabId} onCloseTab={closeFileTab} onPrefsChange={updateTabPrefs}
                      onClose={closeFilePanel} onShowTree={() => setShowTree(true)} />
                  </LazyPanel>
                </div>
              </>
            )}
          </ResizeColumn>
        </>
      )}

      {/* 设置表面（Task 0009 · P1-3）：全页——覆盖除图标轨外的所有区域（含 composer）。
          参照 Twenty/LobeHub：设置是独立页面，不是叠在对话上的浮层。 */}
      {settingsOpen && caps.canAdmin && !isMobile && (
        <div className={`absolute inset-y-0 right-0 left-11 ${LAYER_CLASS.drawer}`}>
          <LazyPanel>
            <SettingsSurface section={settingsSection} onSection={setSettingsSection} selection={selectionPrefs} onSelection={setSelectionPrefsAndPersist}
              owner={isOwner}
              agents={agents} theme={theme} onTheme={setTheme}
              guestFocusInviteId={guestFocusInvite} onGuestFocusConsumed={() => setGuestFocusInvite(undefined)}
              guestFocusUserId={guestFocusUser} onGuestFocusUserConsumed={() => setGuestFocusUser(undefined)}
              prefs={prefs} badges={badges} viewport={viewportWidth} onPrefs={setPrefs}
              onPrefsReset={() => setPrefs(parsePrefs({}))}
              onBadges={setBadges} onBadgesReset={() => setBadges(BADGE_DEFAULTS)}
              onClose={() => setSettingsOpen(false)} />
          </LazyPanel>
        </div>
      )}
      {settingsOpen && caps.canAdmin && isMobile && (
        <div className={`fixed inset-0 ${LAYER_CLASS.drawer} bg-surface`}>
          <LazyPanel>
            <SettingsSurface section={settingsSection} onSection={setSettingsSection} selection={selectionPrefs} onSelection={setSelectionPrefsAndPersist}
              owner={isOwner}
              agents={agents} theme={theme} onTheme={setTheme}
              guestFocusInviteId={guestFocusInvite} onGuestFocusConsumed={() => setGuestFocusInvite(undefined)}
              guestFocusUserId={guestFocusUser} onGuestFocusUserConsumed={() => setGuestFocusUser(undefined)}
              prefs={prefs} badges={badges} viewport={viewportWidth} onPrefs={setPrefs}
              onPrefsReset={() => setPrefs(parsePrefs({}))}
              onBadges={setBadges} onBadgesReset={() => setBadges(BADGE_DEFAULTS)}
              onClose={() => setSettingsOpen(false)} />
          </LazyPanel>
        </div>
      )}

      {/* 用户工作台（Task 0023 · S1）：与设置同一模式——覆盖除图标轨外的区域，对话区不卸载。
          rail 上「我」是入口；工作台开着时右栏（月历）参与预算（layout() 的 rightOpen）。 */}
      {workbenchOpen && !isMobile && (
        <div className={`absolute inset-y-0 right-0 left-11 ${LAYER_CLASS.drawer}`}>
          <LazyPanel>
            <WorkbenchSurface agents={agents} profile={profile} isMobile={false}
              right={{ width: box.right, mode: box.rightMode, budget: box.rightBudget }}
              onRightResizeStart={(event) => beginDrag("right", event)}
              onClose={() => setWorkbenchOpen(false)} />
          </LazyPanel>
        </div>
      )}
      {workbenchOpen && isMobile && (
        <div className={`fixed inset-0 ${LAYER_CLASS.drawer} bg-surface`} style={{ height: "var(--app-height, 100dvh)" }}>
          <LazyPanel>
            <WorkbenchSurface agents={agents} profile={profile} isMobile
              right={{ width: 0, mode: "overlay", budget: 0 }}
              onRightResizeStart={() => {}}
              onClose={() => dismissMobile(() => setWorkbenchOpen(false))} />
          </LazyPanel>
        </div>
      )}

      {/* 检视面板（Task 0010）：与文件面板并存不互斥（D10）；手机上走全屏表面（mobile 模型，D17a 本期不做手机——这段只在桌面渲染） */}
      {/*
        检视面板（P7-S6）：手机会话**不再是"永不渲染"**，而是全屏表面（mobile.md §2）。
        改之前这里是 `reviewOpen && !isMobile && ...` —— 手机上点检视会走到下面那个
        `box.reviewFits` 的兜底 toast，弹"右侧放不下检视面板…或把窗口放宽"：
        那句提示在手机上**永远不成立**（没有"右侧"）。
      */}
      {reviewOpen && isMobile && (
        <div className={`fixed inset-0 ${LAYER_CLASS.drawer} flex flex-col bg-surface sm:hidden`}
          style={{ height: "var(--app-height, 100dvh)" }}>
          <LazyPanel>
            <ReviewPanel taskDir={reviewTask ?? ""} data={reviewData}
              mobile
              loading={reviewLoading} failed={reviewFailed} onReload={() => { if (reviewTask !== undefined) void loadReview(reviewTask); }}
              onClose={closeReview}
              onSwitchTask={(taskDir) => openReview(taskDir)}
              candidates={reviewCandidates}
              candidatesLoading={reviewCandidatesLoading}
              currentTaskId={reviewCandidates.find((item) => item.taskDir === reviewTask)?.taskId}
              onAttachComments={(refs) => {
                const usable = refs.filter((ref) => attachableComment(ref));
                if (usable.length === 0) return;
                setCommentRefs((prev) => usable.reduce((list, ref) => addCommentRef(list, ref), prev));
                focusComposer();
              }} />
          </LazyPanel>
        </div>
      )}
      {reviewOpen && !isMobile && box.review > 0 && (
        <>
          {/* 把手必须贴面板左缘且命中区在面板内：DragHandle 是 absolute，
              放在 aside 外面时包含块是主容器 → 把手跑到视口左缘外（x=-4，探针实测）。
              放进 aside（relative）内部 + !left-0 收进面板，aside 的 overflow-hidden 才不裁它。 */}
          <aside ref={reviewRef} style={{ width: box.review }} data-testid="review-aside" className="relative flex shrink-0 overflow-hidden">
            <DragHandle onStart={(event) => beginReviewDrag(event)} side="left" className="!left-0" />
            <LazyPanel>
              <ReviewPanel taskDir={reviewTask ?? ""} data={reviewData}
                loading={reviewLoading} failed={reviewFailed} onReload={() => { if (reviewTask !== undefined) void loadReview(reviewTask); }}
                onClose={closeReview}
                /* D31：换检视对象（候选由 App 拉，面板不认识 agentId/projectId） */
                onSwitchTask={(taskDir) => openReview(taskDir)}
                candidates={reviewCandidates}
                candidatesLoading={reviewCandidatesLoading}
                currentTaskId={reviewCandidates.find((item) => item.taskDir === reviewTask)?.taskId}
                /* A8/G3：把评论作为**结构化引用**挂到输入框（chip 可逐条移除）；发送时才合成文本，不自动发 */
                onAttachComments={(refs) => {
                  const usable = refs.filter((ref) => attachableComment(ref));
                  if (usable.length === 0) return;
                  setCommentRefs((prev) => usable.reduce((list, ref) => addCommentRef(list, ref), prev));
                  focusComposer();
                }} />
            </LazyPanel>
          </aside>
        </>
      )}

      {configAgent !== undefined && (
        <LazyPanel loading={<PanelLoadingOverlay />}>
          <AgentConfigModal agent={configAgent}
            onSaved={(updated) => {
              setAgents((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
              if (agent?.id === updated.id) setAgent(updated);
            }}
            onClose={() => setConfigAgent(undefined)} />
        </LazyPanel>
      )}

      {/* 「写一条」（rail ⊞，Task 0023 · S1 骨架）：发布 S2 接 Agent 工具；字段与交互现在定形 */}
      {composeOpen && (
        <LazyPanel loading={<PanelLoadingOverlay />}>
          <WorkbenchCompose onClose={() => setComposeOpen(false)} />
        </LazyPanel>
      )}

      {addingProject && (
        <LazyPanel loading={<PanelLoadingOverlay />}>
          <DirectoryPicker onCancel={() => setAddingProject(false)} onSelect={registerProject} />
        </LazyPanel>
      )}

      {confirm !== undefined && (
        <ConfirmDialog title={confirm.title} message={confirm.message} confirmLabel={confirm.confirmLabel} danger={confirm.danger === true}
          onCancel={() => setConfirm(undefined)}
          onConfirm={() => { const run = confirm.run; setConfirm(undefined); run(); }} />
      )}

      {/* 窄窗口：左三列浮层（点空白处收起全部；参照 Pi Web / 通用 AppShell 的 overlay 抽屉） */}
      {!isMobile && box.overlayLeft && anyLeftOpen && (
        <>
          <div className={`absolute inset-0 ${LAYER_CLASS.rail} ${SCRIM_CLASS}`} onClick={closeAllLeft} aria-hidden="true" />
          <div className={`absolute inset-y-0 left-11 right-0 ${LAYER_CLASS.drawer} flex overflow-x-auto`}
            style={surfaceStyle("popover")}>
            {leftColumns}
          </div>
        </>
      )}

      <MobileNav open={isMobile && mobileNav} level={mobileNavLevel}
        onLevelChange={setMobileNavLevel}
        onBack={mobileNavBack}
        onClose={() => dismissMobile(() => setMobileNav(false))}
        agents={agents}
        groups={groups.map((group) => ({
          project: group.project,
          sessions: group.sessions.map((session) => ({
            sessionId: session.sessionId,
            title: titleOf(session),
            titleRaw: session.title.raw,   // 重命名要原文（`title` 是显示形态，可能被截断）
            ...(session.activity.state === "running" ? { running: true } : {}),
          })),
        }))}
        {...(agent !== undefined ? { agent } : {})}
        {...(selectedProjectId !== undefined ? { projectId: selectedProjectId } : {})}
        {...(sessionId !== undefined ? { sessionId } : {})}
        canNewSession={sessionId !== undefined}
        onSelectAgent={async (item) => { const full = agents.find((entry) => entry.id === item.id); if (full !== undefined) await selectAgent(full); }}
        onSelectProject={async (project) => { const full = groups.find((group) => group.project.id === project.id)?.project; if (full !== undefined) selectProject(full); }}
        onOpenSession={(sid) => {
          /* 从导航的会话列表进来 = 有站内来源：返回退一层到 sessions（Task 0002）。 */
          mobileChatFromNav.current = true;
          dismissMobile(() => setMobileNav(false));
          /* 跨 Agent 子行：点它要用**所有者**拼 URL（reviewer P0）；sessions 里查不到就回落当前 Agent。 */
          const row = groups.flatMap((group) => group.sessions).find((entry) => entry.sessionId === sid);
          const owner = agentFor(rowAgentIdOf(row));
          if (owner !== undefined) void openSession(owner, sid);
        }}
        /* 项目概览（P7-S2）：抽屉里项目行 → 全屏卡片。桌面入口不变（分组头计数药丸）。 */
        onOpenProjectInfo={(pid) => {
          if (agent === undefined) return;
          const group = groups.find((item) => item.project.id === pid);
          if (group === undefined) return;
          setOverview({ agentId: agent.id, projectId: pid, name: group.project.name });
        }}
        /* 导航里的「新建会话」也是从会话列表进来的：草稿→首条消息建会话后，返回仍应回 sessions。 */
        onNewSession={() => { mobileChatFromNav.current = true; dismissMobile(() => setMobileNav(false)); void newSession(); }}
        onAddProject={() => { dismissMobile(() => setMobileNav(false)); setAddingProject(true); }}
        onConfigAgent={() => { dismissMobile(() => setMobileNav(false)); if (agent !== undefined) setConfigAgent(agent); }}
        /* 我的工作台（Task 0023 · 底座 ④的入口行）：关抽屉再开全屏表面（同一层 sentinel，不叠栈） */
        onOpenWorkbench={() => { dismissMobile(() => setMobileNav(false)); setWorkbenchOpen(true); }}
        /* 会话动作（P7-S1）：关抽屉后复用桌面同一套实现 —— 重命名进 `renaming` 状态、
           删除进 `confirm` 对话框。不复制写逻辑，也不在这里直接调 API。 */
        onRenameSession={(sid, currentTitle) => {
          // **不关抽屉**：重命名就地在这个抽屉里完成（关掉的话用户看不到输入框，
          // 而且桌面那份列表在手机上是隐藏的）。
          setRenaming({ sid, value: currentTitle });
          setMobileNavLevel("sessions");
        }}
        {...(renaming !== undefined ? { renaming } : {})}
        onRenameChange={(value) => setRenaming((current) => (current === undefined ? current : { ...current, value }))}
        onRenameCommit={(value) => {
          const target = groups.flatMap((g) => g.sessions).find((s) => s.sessionId === renaming?.sid);
          if (target !== undefined) void commitRename(target, value);
        }}
        onRenameCancel={() => setRenaming(undefined)}
        onDeleteSession={(sid) => {
          const target = groups.flatMap((g) => g.sessions).find((s) => s.sessionId === sid);
          if (target === undefined) return;
          dismissMobile(() => setMobileNav(false));
          setConfirm({
            title: "删除会话",
            message: `删除「${titleOf(target)}」？会话文件会一并删除，不能撤销。`,
            confirmLabel: "删除",
            danger: true,
            run: () => { void removeSession(target); },
          });
        }} />
    </div>
  );
}

import { logger, setLogUploadEnabled } from "./api/logger";
import { emptyRunFacts, isRunning, markViewed, applyQueueSnapshot, applyRunEvent, applyRunningFacts, applySnapshotFacts, rememberMeta, settleStopped, startedAtOf } from "./api/run-facts";
import type { QueueItem } from "./api/run-facts";

/**
 * 空队列的**稳定引用**（specs/code/frontend/code.md 2.31 的同一条纪律）：
 * 每次渲染新建 `[]` 会让订阅它的子组件缓存与 memo 全部失效。
 */
const EMPTY_QUEUE: QueueItem[] = [];
/** 空通知列表的稳定引用（同 `EMPTY_QUEUE` 的理由）。 */
const EMPTY_NOTICES: Notice[] = [];
import { routeEvent, type RouteAction, type RouteEvent, type RouteFocus } from "./api/event-router";
import { deriveStatus, projectKey, type StatusFacts } from "./api/status-map";
import { nextSlotEntry, reconcileRunningSlots, slotOfActivity, staleRunningSlots, type SlotEntry } from "./api/session-slots";
import { outcomeOfTurn, turnNoticeOf } from "./api/turn-notice";
import { busyBelongsTo, isStaleTerminal } from "./api/event-guards";
import { abortOutcomeOf, abortOutcomeText, shouldRestoreRunning, shouldSettleStopped } from "./api/running-verdict";
import { LAYER_CLASS, SCRIM_CLASS, surfaceStyle } from "./design/surface";
import { AppIcon } from "./design/icons";
import { applyThemePack, loadActivePackId, loadThemePacks } from "./design/theme-package.ts";
import { ListSkeleton, MessageSkeleton } from "./design/skeleton";
import { cacheableOf, cachedRunningOf, createMessageCache } from "./message-cache";
import { installFreezeWatch, refreshSnapshot, trail } from "./api/freeze-watch";
import { updateSnapshot } from "./api/freeze-snapshot";

/**
 * 访客入口（场景一 M1）：`/g/<code>` 是本应用的**第二条渲染路径**。
 *
 * 为什么在这里分流而不是装一个路由库：全站只有这一条独立入口，
 * 而且访客页**必须不启动主人应用**（不连事件通道、不拉 agents/会话、DOM 里没有侧栏与设置）。
 * 一条 `pathname` 判定 + 一个 `React.lazy` 就够了；将来若出现第二、第三条独立入口，
 * 再统一抽路由（登记在 `.lifeos/projects/lifeos/todo/todo.md`）。
 */
const GuestPortal = lazy(() => import("./views/guest-portal"));

export default function App() {
  /*
   * 身份判定（B1 · 单壳）：`/g/<码>` 且已登录 → **同一个 App**（访客身份）；未登录 → 现有入口页；其余 → 主人。
   * 主人路径同步渲染、零等待（`resolvePrincipal` 对非 `/g/` 立即返回 owner）。
   */
  const guestCode = guestCodeFromPath(window.location.pathname);
  const [principal, setPrincipal] = useState<ResolvedPrincipal | undefined>(
    guestCode === undefined ? { kind: "owner" } : undefined,
  );
  useEffect(() => {
    if (guestCode === undefined) return;
    let alive = true;
    void resolvePrincipal(window.location.pathname, guestCode).then((resolved) => {
      if (alive) setPrincipal(resolved);
    });
    return () => { alive = false; };
  }, [guestCode]);

  if (principal === undefined) {
    return <div className="flex min-h-dvh items-center justify-center bg-sunken"><Spinner size={16} /></div>;
  }
  if (principal.kind === "guest-entry") {
    return (
      <LazyPanel loading={<div className="flex min-h-dvh items-center justify-center bg-sunken"><Spinner size={16} /></div>}>
        <GuestPortal
          code={principal.inviteCode}
          /* 注册/登录成功 → 重新解析身份（cookie 已经有了），**不刷新页面**就进入新壳。 */
          onEntered={() => {
            void resolvePrincipal(window.location.pathname, principal.inviteCode).then((next) => setPrincipal(next));
          }} />
      </LazyPanel>
    );
  }
  return <OwnerApp principal={principal} />;
}
