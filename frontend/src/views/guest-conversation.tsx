/**
 * 访客的对话区（B3）：**与主人同一套**消息组件与输入框，不另写气泡。
 *
 * - 历史：`GET /api/guest/sessions/:id/messages`（user + approved 文本）→ `MessageView`；
 * - 发送：`guestAuth.sendMessage`，乐观插入自己的消息 + `pending`「等待主人处理」；
 * - 实时：订阅 B1 的 `guestLive`（App 已按 sessionId 过滤），帧交给**与主人同一个**流式状态机
 *   `api/stream-blocks.ts` → `blocksOfStream()` → `MessageView`。于是工具过程、流式增量、
 *   状态点全部沿用主人那一套，没有第二套渲染。
 *
 * ## 已知限制（B3b 由后端补）
 *
 * `GET .../messages` 只回 user + approved 文本、不含工具条目：**刷新后历史里的"过程"会消失**，
 * 只有实时时能看到。这里"能显示就显示、缺就空"，不为它写第二套渲染。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  applyStreamEvent, blocksOfStream, createStreamState, type StreamState,
} from "../api/stream-blocks";
import { statsOf } from "../api/process-stats";
import { guestAuth, guestErrorText, type GuestMessage } from "../api/guest";
import type { GuestFrame, GuestLiveStore } from "../api/guest-live";
import { Composer, type ComposerCommand, type ComposerHandle } from "./Composer";
import { useIsMobile } from "../use-mobile";
import type { Principal } from "../principal";
import { AppIcon } from "../design/icons";
import { Button, ComposerButton, EmptyState, Skeleton, Spinner, controlClass } from "../design/ui";
import { useToast } from "../design/toast";
import { MessageView, type Block } from "./Message";
import { AgentAvatar } from "./agent-avatar";
import { UserAvatar } from "./user-avatar";

/**
 * 历史里的一条（B3b 起三种）：user / assistant 文本、工具条目（无 role、无输出）。
 * 工具条目也走 `MessageView` 的 toolCall 块——渲染是主人那一套，不新造工具行。
 */
type Row =
  | { id: string; kind?: undefined; role: "user" | "assistant"; text: string; at: string; failed?: boolean }
  | { id: string; kind: "tool"; name: string; status?: "ok" | "error"; argsSummary?: string; at: string };

const rowOf = (message: GuestMessage): Row => {
  if ("kind" in message && message.kind === "tool") {
    return {
      id: message.id, kind: "tool", name: message.name, at: message.at,
      ...(message.status !== undefined ? { status: message.status } : {}),
      ...(message.argsSummary !== undefined ? { argsSummary: message.argsSummary } : {}),
    };
  }
  const textItem = message as Extract<GuestMessage, { role: "user" | "assistant" }>;
  return {
    id: textItem.id,
    role: textItem.role,
    text: textItem.text,
    at: textItem.at,
    ...(textItem.state === "failed" ? { failed: true } : {}),
  };
};

/** 流式帧 → 主人的事件类型（只取对话区需要的；其余忽略）。 */
/** 访客没有斜杠命令（命令面板是主人的能力；权限驱动的"没有命令"不是第二套输入框）。 */
const GUEST_COMMANDS: readonly ComposerCommand[] = [];

const STREAM_TYPES = new Set([
  "message_start", "message_end", "thinking", "thinking_end", "delta", "tool_call", "tool_start", "tool_update", "tool_result",
]);

export function GuestConversation({ principal, sessionId, title, live, agentId, agentName, onToggleFiles, filesOpen = false, canWrite = true, refreshKey = 0, room, onOpenRoom }: {
  principal: Extract<Principal, { kind: "guest" }>;
  sessionId: string;
  title: string;
  live: GuestLiveStore;
  /** 当前会话所属 Agent（头像按 id 推色阶 + 首字母，与主人同一个 `AgentAvatar`）。 */
  agentId: string;
  agentName: string;
  /** 右侧文件面板开关（与主人同一个 FileTree/FilePanel，按需加载）。 */
  onToggleFiles?: () => void;
  filesOpen?: boolean;
  /** 写能力（D2）：只读时输入区的写盘入口（附件）禁用，不隐藏整条栏。 */
  canWrite?: boolean;
  /** 外部对账键（W9）：回前台/上网后 App 递增，本组件据此重拉消息（只走 guest 端点）。 */
  refreshKey?: number;
  /** 0020 房间邀请：访客所在房间的坐标；无房间不渲染入口（props 可选，行为零变化）。 */
  room?: { id: string; title: string } | null;
  /** 0020：点「房间」回到房间视图（壳把消息区换回 GuestRoom）。 */
  onOpenRoom?: () => void;
}) {
  const toast = useToast();
  const [history, setHistory] = useState<Row[]>();
  const [error, setError] = useState<string>();
  const composerRef = useRef<ComposerHandle>(null);
  const isMobile = useIsMobile();
  const [sending, setSending] = useState(false);
  /** 刚发出的消息在等主人处理（服务端不下发 pending，只有我们知道它存在）。 */
  const [pending, setPending] = useState(false);
  /** 实时段（流式正文 + 工具块 + 是否在跑）。 */
  const [streaming, setStreaming] = useState<{ blocks: Block[]; running: boolean }>();
  const stream = useRef<StreamState>(createStreamState());
  const scrollRef = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(async (): Promise<boolean> => {
    setError(undefined);
    try {
      const items = await guestAuth.messages(sessionId);
      if (!alive.current) return false;
      setHistory(items.map(rowOf));
      return true;
    } catch (cause) {
      if (alive.current) setError(guestErrorText(cause));
      return false;
    }
  }, [sessionId]);

  useEffect(() => {
    setHistory(undefined);
    setStreaming(undefined);
    setPending(false);
    stream.current = createStreamState();
    void load();
  }, [load]);

  /** 外部对账（W9）：refreshKey 变化时**保留屏幕内容**重拉一次，不闪骨架、不清流式段。 */
  const lastRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey === lastRefreshKey.current) return;
    lastRefreshKey.current = refreshKey;
    void load();
  }, [refreshKey, load]);

  /** 同一套流式状态机消费实时帧。 */
  useEffect(() => {
    return live.subscribe((frame: GuestFrame) => {
      if (frame.sessionId !== sessionId) return;
      const type = typeof frame.type === "string" ? frame.type : "";
      if (type === "turn") {
        const running = frame.state === "running";
        if (running) {
          stream.current = createStreamState();
          setStreaming({ blocks: [], running: true });
        } else {
          setStreaming((current) => (current === undefined ? current : { ...current, running: false }));
          /*
           * 一轮结束：补拉历史；**成功了就把流式块清掉**（A 修复：不清理会出现"历史最终回复 + 流式块"两条同文）。
           * 失败时保留流式块（用户至少还看得到刚才的内容），不闪。
           */
          window.setTimeout(() => {
            void load().then((ok) => {
              if (ok && alive.current) { setStreaming(undefined); stream.current = createStreamState(); }
            });
          }, 600);
        }
        return;
      }
      if (type === "user_message") return; // 自己发的那条本地已乐观插入
      if (type === "done" || type === "error") {
        setStreaming((current) => (current === undefined ? current : { ...current, running: false }));
        window.setTimeout(() => {
          void load().then((ok) => {
            if (ok && alive.current) { setStreaming(undefined); stream.current = createStreamState(); }
          });
        }, 600);
        return;
      }
      if (!STREAM_TYPES.has(type)) return;
      if (type === "message_start") setPending(false);
      stream.current = applyStreamEvent(stream.current, { ...(frame as object), type } as never);
      setStreaming({ blocks: blocksOfStream(stream.current), running: true });
    });
  }, [live, load, sessionId]);

  // 贴底跟随（与主人同款）：往上翻就不再抢滚动。
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node === null || !followTail.current) return;
    node.scrollTop = node.scrollHeight;
  }, [history, streaming, pending]);

  /* 与主人同一套头像/作者名（2026-12-10 演示：访客侧缺这两样，截图红框处空白）。 */
  const avatarSize = 22; // 访客没有字号偏好可读；用主人的默认档，不自造尺寸体系
  const assistantAvatar = <AgentAvatar id={agentId} name={agentName} size={avatarSize} />;
  const userAvatar = <UserAvatar profile={{ id: principal.user.id, name: principal.user.username, avatar: null }} size={avatarSize} />;
  const authorOf = (role: "user" | "assistant") => (role === "user" ? principal.user.username : agentName);

  const send = useCallback(async (raw: string) => {
    const text = raw.trim();
    if (text === "" || sending) return;
    const at = new Date().toISOString();
    setSending(true);
    setError(undefined);
    setHistory((current) => [...(current ?? []), { id: `local_${at}`, role: "user", text, at }]);
    try {
      const result = await guestAuth.sendMessage(sessionId, text);
      if (!alive.current) return;
      // 成功（202/200）→ 清空输入框（之前只在失败时回填，成功一直留着）。
      composerRef.current?.clear();
      setPending(result.state === "pending");
      if (result.state === "failed") {
        // 直接失败：行标红，并给一句可行动的话（事件通道若在，也能看到失败帧）。
        setHistory((current) => [...(current ?? []), { id: `failed_${at}`, role: "assistant", text: "处理失败，请稍后再试", at, failed: true }]);
      }
    } catch (cause) {
      if (!alive.current) return;
      setError(guestErrorText(cause));
      toast(guestErrorText(cause), "error");
      composerRef.current?.setText(text);   // 失败回填
    } finally {
      if (alive.current) setSending(false);
    }
  }, [sending, sessionId, toast]);

  /*
   * A 修复的双保险：即使某次补拉失败、streaming 没被清，只要**历史里最后一条 assistant 的正文**
   * 与流式正文相同，就不再渲染流式那一条（页面上同一句回复只出现一次）。
   */
  const lastAssistantText = [...(history ?? [])].reverse()
    .find((row) => row.kind !== "tool" && row.role === "assistant" && row.failed !== true) as { text: string } | undefined;
  const liveText = (streaming?.blocks ?? [])
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((block) => block.text).join("").trim();
  const showLive = streaming !== undefined && streaming.blocks.length > 0
    && !(lastAssistantText !== undefined && lastAssistantText.text.trim() !== "" && liveText === lastAssistantText.text.trim());

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col" data-testid="guest-conversation">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
        <div className="min-w-0">
          <h1 className="truncate text-body font-semibold text-ink-900">{title}</h1>
          <p className="truncate text-micro text-ink-500">由主人授权 · 回复直接可见</p>
        </div>
        <span className="ml-auto" />
        {room !== undefined && room !== null && onOpenRoom !== undefined && (
          <Button size="sm" data-testid="guest-open-room" onClick={onOpenRoom}>
            <AppIcon name="users" size={14} />{room.title}
          </Button>
        )}
        {onToggleFiles !== undefined && (
          <Button size="sm" data-testid="guest-files-toggle" aria-pressed={filesOpen} onClick={onToggleFiles}>
            <AppIcon name="layout-sidebar-right" size={14} />文件
          </Button>
        )}
        {streaming?.running === true && <Spinner size={14} className="text-accent" />}
      </header>

      <div ref={scrollRef} onScroll={(event) => {
        const node = event.currentTarget;
        followTail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
      }} className="min-h-0 flex-1 overflow-y-auto px-4 py-4" data-testid="guest-messages">
        <div className="mx-auto flex w-full max-w-reading flex-col gap-4">
          {error !== undefined && (
            <div role="alert" data-testid="guest-chat-error"
              className="flex items-start gap-2 rounded-control bg-danger-soft p-2.5 text-meta text-danger ring-1 ring-danger/20">
              <AppIcon name="alert" size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
              <Button size="sm" onClick={() => { void load(); }}>重试</Button>
            </div>
          )}
          {history === undefined && <Skeleton rows={4} />}
          {history !== undefined && history.length === 0 && streaming === undefined && (
            <EmptyState icon={<AppIcon name="message-circle" size={22} />} title="还没有消息"
              hint="在下面输入你的问题；回复经主人批准后出现。" />
          )}
          {(history ?? []).map((row) => (
            row.kind === "tool" ? (
              /*
               * 工具条目（B3b）：后端**有意不给输出**。用 `resultLength: 0` 表达"结果已终结、正文不在"
               * （lobe-chat 的同一契约：有 resultLength 就不该当成"还在跑"），于是折叠行显示「完成」/「出错」，
               * 展开只有参数、**没有结果区**——不编一个假的输出。
               */
              <div key={row.id} data-testid="guest-message" data-role="assistant" data-kind="tool">
                <MessageView role="assistant" busy={false} align="end" at={Date.parse(row.at)}
                  blocks={[{
                    type: "toolCall" as const,
                    id: row.id,
                    name: row.name,
                    /*
                     * `argsSummary` 是后端给的**参数摘要字符串**（≤80 字符），后端不给原始参数对象。
                     * 放进 `command` 槽只为让它显示在折叠行（`argPreview` 优先读 command）——
                     * 展开后这一项不是事实源，真正的参数在主人侧；这里不伪造别的字段。
                     */
                    ...(row.argsSummary !== undefined ? { arguments: { command: row.argsSummary } } : {}),
                    resultLength: 0,
                    ...(row.status === "error" ? { isError: true } : {}),
                  }]} />
              </div>
            ) : row.failed === true ? (
              <div key={row.id} data-testid="guest-message" data-role="assistant" data-state="failed"
                className="flex items-start gap-2 self-start rounded-control bg-danger-soft px-3 py-2 text-meta text-danger ring-1 ring-danger/20">
                <AppIcon name="alert" size={16} className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1">{row.text}</span>
              </div>
            ) : (
              <div key={row.id} data-testid="guest-message" data-role={row.role}>
                <MessageView role={row.role} blocks={[{ type: "text" as const, text: row.text }]} busy={false}
                  align="end" at={Date.parse(row.at)}
                  avatar={row.role === "assistant" ? assistantAvatar : userAvatar}
                  authorName={authorOf(row.role)} />
              </div>
            )
          ))}
          {showLive && streaming !== undefined && (() => {
            /*
             * 过程区（与主人同一套 `process` + `responseBar`）：工具/思考收进可折叠的过程条，
             * 最终正文留在外面。访客侧没有字号偏好，用默认 22 的头像尺寸。
             */
            const liveStats = statsOf(streaming.blocks);
            const textIndexes = streaming.blocks
              .map((block, index) => (block.type === "text" && block.text.trim() !== "" ? index : -1))
              .filter((index) => index >= 0);
            return (
              <div data-testid="guest-live" data-running={streaming.running ? "true" : "false"}>
                <MessageView role="assistant" blocks={streaming.blocks} busy={streaming.running} align="end"
                  avatar={assistantAvatar} authorName={agentName}
                  process={{ stats: liveStats, live: streaming.running, textIndexes }} responseBar={{}} />
              </div>
            );
          })()}
          {pending && (
            <div data-testid="guest-pending"
              className="flex items-center gap-2 self-end rounded-control bg-hover px-2.5 py-1.5 text-micro text-ink-700 ring-1 ring-line">
              <Spinner size={12} />等待主人处理
            </div>
          )}
        </div>
      </div>

      <footer className="shrink-0 px-4 pb-safe sm:px-6 sm:pb-4">
        <div className="mx-auto w-full max-w-reading">
          {/*
            * B 修复：**直接用主人的 Composer**（同一份），不再手工拼 textarea。
            * 主人有的工具条/范围行/附件行在访客侧同样存在；只读时由 `canWrite` 把写入口禁用（不隐藏整条栏）。
            */}
          <Composer
            ref={composerRef}
            draftKey={`guest:${sessionId}`}
            commands={GUEST_COMMANDS}
            history={[]}
            historyScope={`guest:${sessionId}`}
            onSend={() => { void send(composerRef.current?.getText() ?? ""); }}
            onAbort={() => { /* 访客没有"打断"能力：后端按 grant 判，UI 上不做动作 */ }}
            onStop={() => { /* 同上 */ }}
            onCommandDisabled={() => { /* 访客没有命令面板里的命令 */ }}
            onPickImages={() => toast("访客消息暂不支持图片附件", "error")}
            attachments={[]}
            onRemoveAttachment={() => { /* 没有附件可移除 */ }}
            commentRefs={[]}
            onRemoveCommentRef={() => { /* 访客没有检视评论 */ }}
            busy={sending}
            isMobile={isMobile}
            showAttachButton={true}
            canWrite={canWrite}
            draftMode={false}
            canSendWithoutText={false}
            projectSelected={true}
            placeholder="输入消息 · Enter 发送 · Shift+Enter 换行"
            onComposingChange={() => { /* 全局 Esc 打断对访客无意义 */ }}
          />
        </div>
      </footer>
    </div>
  );
}
