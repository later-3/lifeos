/**
 * 输入框（composer）—— **它自己管"用户正在打什么"**（Task 0043）。
 *
 * ## 为什么要有这个组件
 *
 * 改之前 `input` 与 `palette` 是 `App` 的 state（`useComposer` 在 App 里调），于是
 * **每敲一个字符，整棵 App 重渲染一遍**（消息列表、竖条、面板全跑）。
 * 实测（`01a21597`，真实会话）：
 *
 * | 场景 | 逐字同步 p50 | 占一帧 |
 * |---|---|---|
 * | 草稿（0 消息） | 0.6 ms | 4% |
 * | 打开长会话 | 3.8 ms | 23% |
 * | 滚到顶 8 次（887 条 / 87 行） | **15.8 ms** | **95%** |
 * | 滚回底部 | **13.6 ms** | 81% ← 不回落 |
 *
 * 规模敏感度（0/60/120 条消息 = 0.60/1.40/2.00 ms，3.3×）证明成本随消息区规模增长
 * —— 也就是"按键 → 消息列表重渲染"确实是那条曲线。
 *
 * 参考实现同样把 draft 放在 composer 子树里：
 * pi-web `components/ChatInput.tsx:409`（state 在组件内 + `:96-104` 的 `ChatInputHandle`）、
 * pi-desktop `features/chat/composer/hooks/useComposerDraft.ts:156`。
 * 我们自己的 `views/Message.tsx:49` 也早就写下"方向是把输入框 state 从 App 拆出去"。
 *
 * ## 只搬两个状态
 *
 * 搬：`text`（逐键变）、`palette`（与 text 同源）。
 * **不搬**：`attachments`（不随按键变，且 `attachmentsRef` 的作用域守卫在 App 的发送流程里）、
 * `draftRequest`（消费者在消息区）、`atBottom`（由消息区滚动驱动）。搬得越少回归面越小。
 *
 * ## 对外只暴露"动作"，不暴露"值"
 *
 * `ComposerHandle` 的六个方法都是**命令式**的（照 pi-web `ChatInputHandle` 的形态）。
 * App 需要文字时调 `getText()` **读一次**；不做 `onTextChange` 回调 ——
 * 那会把 state 又提回根（回调里 setState = 原地复活）。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ClipboardEvent } from "react";

import { IconButton, ClickableRow, ComposerButton } from "../design/ui";
import { AppIcon } from "../design/icons";
import { ImageTrigger } from "../design/image-viewer";
import { historyNavigate, NO_HISTORY_CURSOR, type HistoryCursor } from "../api/input-history";
import { attachmentSummary, IMAGE_MIME_TYPES, type PendingImage } from "../api/attachments";
import { commentRefLabel, commentRefPreview, removeCommentRef, type CommentRef } from "../api/composer-comment-refs";

/** 斜杠命令（由 App 算好 `disabled` 传进来——它依赖 App 的会话状态）。 */
export type ComposerCommand = {
  key: string;
  label: string;
  hint?: string;
  disabled?: boolean;
  /**
   * 执行。**返回数组 = 打开二级面板**（`/thinking` 选档位就是这种），返回 `void` = 关闭面板。
   *
   * 为什么用返回值而不是让 App 直接 `setPalette`：palette 是**输入框的状态**，
   * 让 App 去写它等于又把 state 提回根（本任务要消掉的东西）。
   */
  run: () => readonly ComposerCommand[] | void;
};

export type ComposerHandle = {
  /** 空则填入（引用/预填用）：已经有内容时不覆盖用户写的字。 */
  insertIfEmpty: (text: string) => void;
  /** 追加到末尾（引用用，保留已有草稿）。 */
  appendText: (text: string) => void;
  /** 覆盖（发送失败回填、`/name` 预填）。 */
  setText: (text: string) => void;
  /** 清空（发送受理后、命令执行后）。 */
  clear: () => void;
  /** 读当前文字（只在动作发生时调一次，不进渲染、不进依赖表）。 */
  getText: () => string;
  /** 聚焦并把光标放到末尾（引用后接话、新建会话后）。 */
  focus: () => void;
  /** 打开系统选图（SessionBar 的图片入口也走这里，避免两个 `<input type=file>`）。 */
  pickFiles: () => void;
  /**
   * 从外部直接打开命令面板（模型清单这种"异步取回列表再展示"的场景）。
   *
   * 为什么必须有：面板是 Composer 的状态；App 拿到清单后不能自己 setState（那就把状态提回去了），
   * 只能请 Composer 打开。
   */
  openPalette: (items: readonly ComposerCommand[]) => void;
};

type Props = {
  /** 草稿归属：变了就换草稿（读 localStorage）。 */
  draftKey: string | undefined;
  /** 斜杠命令清单（App 算好 `disabled`）。 */
  commands: readonly ComposerCommand[];
  /** 输入历史（本会话的 user 文本，最近一条在前）与它的作用域。 */
  history: readonly string[];
  historyScope: string;
  /** 发送（Enter）/ 打断（Esc）/ 停止钮。 */
  onSend: () => void;
  onAbort: () => void;
  onStop: () => void;
  /** 命令被禁用时提示一句（文案在 App，因为有"草稿态"这种场景知识）。 */
  onCommandDisabled: (key: string) => void;
  /** 选图 / 粘贴图 / 拖入图。 */
  onPickImages: (files: readonly File[]) => void;
  /** 待发附件（状态仍在 App：发送流程要用它）。 */
  attachments: readonly PendingImage[];
  /** 移除一张附件（传 id；附件数组本身仍在 App）。 */
  onRemoveAttachment: (id: string) => void;
  /** 检视评论引用 chip。 */
  commentRefs: readonly CommentRef[];
  onRemoveCommentRef: (id: string) => void;
  busy: boolean;
  isMobile: boolean;
  /** 桌面上图片入口在 SessionBar 里；空会话时 SessionBar 不渲染，入口回落到输入框（既有行为）。 */
  showAttachButton: boolean;
  /** 草稿态（没有会话）：命令面板顶部给一句说明。 */
  draftMode: boolean;
  /**
   * "没有文字也能发"的条件：有待发批注 / 评论引用。
   *
   * **只传这一半**：有没有文字由 Composer 自己判（它才持有文字）。
   * 如果让 App 每键算 `text.trim() !== ""`，那就等于把 state 提回根 —— 收益归零。
   */
  canSendWithoutText: boolean;
  /** 有没有选中项目（没项目就不能发）。 */
  projectSelected: boolean;
  placeholder: string;
  /**
   * 组字状态变化时回播（App 的全局 Esc 打断要跳过组字）。
   * **回播不触发渲染**（App 侧写进 ref），所以不会把输入态又变成 App 的 state。
   */
  onComposingChange?: (composing: boolean) => void;
};

/**
 * 停止按钮的实心方框（原在 `App.tsx` 的 `IconPlayerStopIcon`）。
 *
 * 为什么留在组件内而不是加进 `design/icons.tsx` 的语义表：它是**实心**填充，
 * 而语义表里的图标都是描边集（换图标集时会风格不一致）。搬组件时原样带过来，不改视觉。
 */
function StopGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
  );
}

/** 光标纠正的唯一规则（原在 App，搬进来的原因：它只服务 textarea）。 */
function correctCaret(el: HTMLTextAreaElement): void {
  if (el.value !== "" && el.selectionStart === 0 && el.selectionEnd === 0) {
    el.setSelectionRange(el.value.length, el.value.length);
  }
}

const DRAFT_PREFIX = "lifeos.draft.";

function readDraft(key: string | undefined): string {
  if (key === undefined) return "";
  try { return localStorage.getItem(`${DRAFT_PREFIX}${key}`) ?? ""; } catch { return ""; }
}

function writeDraft(key: string | undefined, text: string): void {
  if (key === undefined) return;
  try {
    if (text === "") localStorage.removeItem(`${DRAFT_PREFIX}${key}`);
    else localStorage.setItem(`${DRAFT_PREFIX}${key}`, text);
  } catch { /* 隐私模式忽略 */ }
}

export const Composer = forwardRef<ComposerHandle, Props>(function Composer({
  draftKey, commands, history, historyScope,
  onSend, onAbort, onStop, onCommandDisabled, onPickImages,
  attachments, onRemoveAttachment, commentRefs, onRemoveCommentRef,
  busy, isMobile, showAttachButton, draftMode, canSendWithoutText, projectSelected, placeholder, onComposingChange,
}, ref) {
  /** 逐键变化的就是这一个（+ 与它同源的 palette）。 */
  const [text, setTextState] = useState(() => readDraft(draftKey));
  const [palette, setPalette] = useState<{ items: readonly ComposerCommand[]; index: number } | undefined>();

  const textRef = useRef(text);
  textRef.current = text;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 输入法组字中（Enter 要让给输入法确认候选词）。 */
  const composingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const historyCursorRef = useRef<HistoryCursor>(NO_HISTORY_CURSOR);

  /**
   * 命令式写入的**待落地值**。
   *
   * 为什么需要它（实测会踩的坑）：App 在"退回草稿态"这条路径上是
   * `setSessionId(undefined)` 之后紧接着 `setText(text)` —— 而 `draftKey` 是 prop，
   * 那一刻传进来的还是**旧键**。等重新渲染、效果跑起来时它去读新键的 localStorage（空），
   * 就会把刚写进去的文字**覆盖掉**。所以：命令式写入先记在这里，切键效果优先采用它。
   */
  const pendingTextRef = useRef<string | undefined>(undefined);

  /** 写文字 + 落草稿：**两件事必须在同一处**，否则"搬了 state 忘了落盘"会让草稿静默丢失。 */
  const setText = useCallback((next: string) => {
    setTextState(next);
    pendingTextRef.current = next;
    writeDraft(draftKey, next);
  }, [draftKey]);

  /*
   * 切草稿归属 = 换一份草稿（既有行为，原在 App 的 effect 里）。
   * 与写入同处：读和写都在这个组件内，中间没有第二个状态。
   */
  useEffect(() => {
    /*
     * 切草稿归属 = 换一份草稿。
     *
     * **命令式写入优先**：若上一个动作是"先写文字再切键"（退回草稿态那条路径），
     * 这里的 `pendingTextRef` 就是那段文字 —— 用它，并落盘到**新键**。
     * 否则读新键的草稿（正常切会话）。
     */
    const pending = pendingTextRef.current;
    pendingTextRef.current = undefined;
    if (pending !== undefined) {
      setTextState(pending);
      writeDraft(draftKey, pending);
    } else {
      setTextState(readDraft(draftKey));
    }
    historyCursorRef.current = NO_HISTORY_CURSOR;
    setPalette(undefined);
  }, [draftKey]);

  /*
   * 输入框自适应高度（既有行为原样搬入）：支持 `field-sizing` 的浏览器走 CSS，
   * 其余用 JS 兜底，直到高度连续 20 帧稳定才停（避开冷启动时样式未注入的假测量）。
   */
  useEffect(() => {
    const node = textareaRef.current;
    if (node === null || "field-sizing" in node.style) return;
    const measure = () => {
      node.style.height = "auto";
      const max = parseFloat(getComputedStyle(node).getPropertyValue("--composer-max-height")) || 176;
      node.style.height = `${Math.min(node.scrollHeight, max)}px`;
    };
    let stable = 0;
    let prev = "";
    let rafId = 0;
    const tick = () => {
      measure();
      stable = node.style.height === prev ? stable + 1 : 0;
      prev = node.style.height;
      if (stable < 20) rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [text]);

  useImperativeHandle(ref, () => ({
    insertIfEmpty(next: string) {
      if (textRef.current.trim() !== "") return;
      setText(next);
      requestAnimationFrame(() => this.focus());
    },
    appendText(next: string) {
      if (next === "") return;
      const current = textRef.current;
      setText(current === "" ? next : `${current}\n\n${next}`);
    },
    setText(next: string) {
      setText(next);
    },
    clear() {
      setText("");
      historyCursorRef.current = NO_HISTORY_CURSOR;
    },
    getText() {
      return textRef.current;
    },
    focus() {
      const el = textareaRef.current;
      if (el === null) return;
      el.focus();
      correctCaret(el);
    },
    pickFiles() {
      fileRef.current?.click();
    },
    openPalette(items: readonly ComposerCommand[]) {
      setPalette(items.length === 0 ? undefined : { items, index: 0 });
    },
  }), [setText]);

  /** 关掉面板并执行命令；命令返回数组时打开二级面板。 */
  const runCommand = useCallback((item: ComposerCommand) => {
    setPalette(undefined);
    if (item.disabled === true) { onCommandDisabled(item.key); return; }
    const sub = item.run();
    if (Array.isArray(sub)) setPalette({ items: sub, index: 0 });
  }, [onCommandDisabled]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // 调色板打开时：↑/↓ 选择、Enter 执行、Esc 关闭
    if (palette !== undefined) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const total = palette.items.length;
        let next = palette.index;
        // 跳过置灰项：焦点不会停在"按了也没反应"的条目上
        for (let step = 1; step <= total; step += 1) {
          const candidate = (palette.index + delta * step + total * total) % total;
          if (palette.items[candidate]?.disabled !== true) { next = candidate; break; }
        }
        setPalette({ ...palette, index: next });
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const item = palette.items[palette.index];
        if (item !== undefined) runCommand(item);
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); setPalette(undefined); return; }
    }
    /*
     * 输入历史：↑/↓ 浏览**本会话**发过的消息（chat.md §3.5）。
     * 规则全在纯函数里（`api/input-history.ts`，逐条契约见 `test/input-history.test.mjs`）：
     *   · 历史从当前会话消息派生，切会话即换；
     *   · ↑ = 更旧、↓ = 更新；已在浏览时输入框非空也继续走。
     */
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const step = historyNavigate({
        cursor: historyCursorRef.current,
        scope: historyScope,
        history,
        direction: event.key === "ArrowUp" ? "older" : "newer",
        inputEmpty: text === "",
      });
      if (step !== undefined) {
        event.preventDefault();
        historyCursorRef.current = step.cursor;
        setText(step.text);
        return;
      }
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    const native = event.nativeEvent;
    // 组字中（输入法正在选词）不发送：把 Enter 让给输入法去确认候选词
    const composing = composingRef.current || native.isComposing || native.keyCode === 229;
    // 组字刚结束的 100ms 内也不发送：某些浏览器会把"确认候选词的那次 Enter"再冒泡一次
    const recentlyComposed = Date.now() - lastCompositionEndRef.current < 100;
    if (composing || recentlyComposed) {
      if (recentlyComposed) event.preventDefault();
      return;
    }
    event.preventDefault();
    onSend();
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    onPickImages(files);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
    if (files.length === 0) return;   // 纯文本粘贴走默认行为
    event.preventDefault();
    onPickImages(files);
  };

  return (
    <div data-testid="composer"
      onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
      onDrop={onDrop}
      className="relative flex flex-col rounded-panel bg-surface ring-1 ring-line focus-within:ring-accent">
      {palette !== undefined && (
        <div aria-label="斜杠命令" className="max-h-56 overflow-y-auto overflow-hidden rounded-t-panel border-b border-line bg-sunken p-1">
          {/* 草稿态：一句说明放在面板顶部，下面各行只留命令名（不逐行重复“发送后可用”） */}
          {draftMode && (
            <p className="mb-1 flex items-center gap-1.5 border-b border-line px-2 pb-1.5 pt-1 text-micro text-ink-700">
              <AppIcon name="info" size={12} className="shrink-0 text-ink-500" aria-hidden="true" />
              发送第一条消息后，命令才可用
            </p>
          )}
          {palette.items.map((item, index) => {
            const off = item.disabled === true;
            return (
              <ClickableRow key={item.key} disabled={off}
                onMouseEnter={() => { if (!off) setPalette({ ...palette, index }); }}
                onClick={() => runCommand(item)}
                className={`gap-2 px-2 py-1.5 text-meta disabled:cursor-not-allowed ${
                  off ? "text-ink-500" : index === palette.index ? "bg-hover text-ink-900" : "text-ink-700"
                }`}>
                <span className="shrink-0 font-mono">{item.label}</span>
                {item.hint !== undefined && (
                  <span className={`ml-auto min-w-0 truncate text-micro ${off ? "text-ink-500/70" : "text-ink-500"}`}>{item.hint}</span>
                )}
              </ClickableRow>
            );
          })}
        </div>
      )}
      {/* 检视评论引用 chip（A8/G3）：一条一个，可单独移除；发送时才合成文本 */}
      {commentRefs.length > 0 && (
        <div data-testid="composer-comment-refs" className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
          {commentRefs.map((ref) => (
            <span key={ref.id} data-comment-ref={ref.id}
              className="group/ref relative flex max-w-full items-center gap-1 rounded-inner bg-anno-query-soft px-1.5 py-0.5 text-micro text-anno-query ring-1 ring-anno-query-soft">
              <span className="shrink-0 font-mono" data-comment-ref-label>{commentRefLabel(ref)}</span>
              <span className="min-w-0 truncate text-ink-700" data-comment-ref-preview>{commentRefPreview(ref)}</span>
              <IconButton label={`移除评论引用 ${commentRefLabel(ref)}`} size="sm"
                onClick={() => onRemoveCommentRef(ref.id)}
                data-comment-ref-remove className="text-anno-query hover:text-danger">
                <AppIcon name="x" size={10} />
              </IconButton>
            </span>
          ))}
          <span className="pb-0.5 text-micro text-ink-500">{commentRefs.length} 条评论引用（发送时一并带上）</span>
        </div>
      )}
      {/* 附件托盘：只有有图时出现，所以无图的基线不变 */}
      {attachments.length > 0 && (
        <div data-testid="composer-attachments" className="flex flex-wrap items-end gap-2 border-b border-line px-3 py-2">
          {attachments.map((image) => (
            <div key={image.id} className="relative">
              <ImageTrigger src={`data:${image.mimeType};base64,${image.data}`} alt="待发送的图片" testId="attachment-thumb-trigger">
                <img src={`data:${image.mimeType};base64,${image.data}`} alt="" data-shot-mask="attachment-thumb"
                  className="h-14 w-14 rounded object-cover ring-1 ring-line" />
              </ImageTrigger>
              <button type="button" aria-label="移除图片"
                onClick={() => onRemoveAttachment(image.id)}
                className="absolute -right-1 -top-1 rounded-full bg-ink-900 p-0.5 text-surface ring-1 ring-line">
                <AppIcon name="x" size={10} />
              </button>
            </div>
          ))}
          <span className="pb-1 text-micro text-ink-500">{attachmentSummary([...attachments])}</span>
        </div>
      )}
      <input ref={fileRef} type="file" hidden multiple
        accept={IMAGE_MIME_TYPES.join(",")}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";           // 允许连续选同一张图
          onPickImages(files);
        }} />
      {/* 输入行：textarea 与发送/停止钮在同一 flex 行（items-end），末行对齐、互相占位 */}
      <div className="flex items-end gap-1.5 py-1.5 pl-2 pr-1.5">
        <textarea ref={textareaRef} value={text} rows={1} aria-label="输入消息" placeholder={placeholder}
          onChange={(event) => {
            const next = event.target.value;
            // 用户一打字就退出历史浏览（Pi TUI 里每个编辑动作都调 exitHistoryBrowsing）。
            // 只认 textarea 的 change（只有用户输入会触发它，程序 setText 不会），
            // 不用"文字是否等于历史某条"去猜（规范 2.1：禁止靠值比较猜语义）。
            historyCursorRef.current = NO_HISTORY_CURSOR;
            setText(next);
            if (next.startsWith("/") && !next.includes(" ") && !next.includes("\n")) {
              const items = commands.filter((item) => item.key.startsWith(next.trim()));
              setPalette(items.length === 0 ? undefined : { items, index: 0 });
            } else if (palette !== undefined && !next.startsWith("/")) {
              setPalette(undefined);
            }
          }}
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          onCompositionStart={() => { composingRef.current = true; onComposingChange?.(true); }}
          onClick={(event) => correctCaret(event.currentTarget)}
          onCompositionEnd={() => { composingRef.current = false; lastCompositionEndRef.current = Date.now(); onComposingChange?.(false); }}
          className="composer-autogrow w-full min-w-0 flex-1 resize-none bg-transparent pl-2 pr-1 pt-2 pb-2 text-content leading-relaxed text-ink-900 placeholder:text-ink-500" />
        {/* 发送/停止钮与 textarea 同行对齐（ChatGPT 同型），不占独立区域 */}
        <div className="flex items-end justify-end gap-2 pb-0 pl-2 pr-2">
          {/* 图片入口：手机一直在 composer 内；桌面上在 SessionBar 里（用户 2026-11-05 要求并进那条）。
              但**空会话时 SessionBar 整条不渲染**（2026-11-09 审核：空白条 + 孤立图标看着像坏了），
              这时入口回落到 composer 内 —— 功能一个都不能少，位置随状态走。 */}
          {showAttachButton && (
            <IconButton label="添加图片" onClick={() => fileRef.current?.click()}
              data-testid="attach-image" className="shrink-0">
              <AppIcon name="photo" size={16} />
            </IconButton>
          )}
          {busy ? (
            <ComposerButton label="停止（Esc）" onClick={onStop}>
              <StopGlyph />
            </ComposerButton>
          ) : (
            <ComposerButton label="发送"
              disabled={!projectSelected || (text.trim() === "" && !canSendWithoutText)}
              onClick={onSend}>
              <AppIcon name="arrow-up" size={16} />
            </ComposerButton>
          )}
        </div>
      </div>
    </div>
  );
});
