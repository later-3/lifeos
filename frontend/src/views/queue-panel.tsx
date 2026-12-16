// 待发送消息（E 阶段）：队列里的每一条**在消息流里**显示成一个用户气泡。
//
// ## 为什么必须在消息流里
//
// 第一版只把它画在输入框上方的一个小列表里。实测（2026-12-02 截图）：
// 用户按 Enter、输入框清空、toast 说"已排队"，然后**聊天区什么都没有** ——
// 用户的心智里"我发了一条消息"这件事没有落到对话上，那条消息像是掉进了一个侧袋。
//
// 行业做法一致：ChatGPT / Claude / LibreChat 的排队消息都作为**用户气泡**出现在消息流末尾，
// 带一个"排队中"的弱化标记。位置本身就是信息：它排在我这句话的后面。
//
// ## 与真实消息的区别只在"弱化"
//
// 真用户消息是实心品牌色 + 白字；待发送的是**中性底**（`bg-hover`，深色下比页面亮、
// 浅色下比页面暗，两个方向都对，见 frontend 2.30）+ 一个"待发送"标签。
// 不用 `bg-sunken`：深色下它比页面暗，看起来像"凹陷的坑"而不是"一条待发的消息"。
//
// ## 一条消息只有一个呈现
//
// 这里画了气泡，就不再在输入框上方重复一份列表（api 2.7：同一个对象只有一个形状）。
// 输入框上方只留一行**状态条**（几条待发 + 继续发送），它回答的是"队列整体什么情况"，
// 不是"队列里有什么"。
import { AppIcon } from "../design/icons";
import { IconButton, MicroButton } from "../design/ui";
import { Markdown } from "./message-markdown";
import { queueItemEditable, queueOriginLabel, type QueueItem } from "../api/run-facts";

/**
 * 排队消息里附带的图片缩略（`data:` URL 直接渲染 —— 入队时图还没落盘，
 * 数据就在队列项里）。跟用户气泡的图同一视觉语言：小圆角、两列、可点开看原图
 * 的行为先不做（第一版：显示即意义，等真实使用反馈）。
 */
function PendingImageStrip({ images }: { images: readonly { data: string; mimeType: string }[] | undefined }) {
  if (images === undefined || images.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2" data-testid="pending-message-images">
      {images.map((image, index) => (
        <img key={index}
          src={`data:${image.mimeType};base64,${image.data}`}
          alt={`排队消息附图 ${index + 1}`}
          className="max-h-40 max-w-48 rounded-control object-cover ring-1 ring-line"
          loading="lazy" />
      ))}
    </div>
  );
}

export type PendingActions = {
  onMove: (item: QueueItem, to: number) => void;
  onEdit: (item: QueueItem) => void;
  onRemove: (item: QueueItem) => void;
  /** 立即发送这一条（Task 0029，用户拍板）：打断后用户心智在气泡上找发送，不在状态条。 */
  onSendNow: (item: QueueItem) => void;
  /** 正在编辑的那一条（就地展开成输入框）。 */
  editing: { id: string; text: string } | undefined;
  onEditChange: (next: { id: string; text: string } | undefined) => void;
  onSaveEdit: (item: QueueItem, text: string) => void;
  /** 有请求在路上：按钮统一置灰（避免连点造出交错请求）。 */
  busy: boolean;
};

/**
 * 一条待发送消息 = 一个用户气泡。
 *
 * 动作**常显**（不做 hover 才出现）：待发送的条数很少（几条），
 * 而"改/删这条"是用户此刻最可能要做的两件事；hover 显现会让手机上没有出口（frontend 2.28 的同一条道理）。
 */
export function PendingMessage({ item, index, total, actions }: {
  item: QueueItem;
  index: number;
  total: number;
  actions: PendingActions;
}) {
  const editing = actions.editing?.id === item.id;
  return (
    <div className="flex flex-col items-end gap-1" data-testid="pending-message" data-queue-id={item.id}>
      <div className="flex select-none items-center gap-1.5 text-micro text-ink-500">
        <span className="rounded bg-hover px-1.5 py-0.5">待发送 · {index + 1}/{total}</span>
        <span data-testid="pending-origin">{queueOriginLabel(item.from)}</span>
      </div>
      {editing ? (
        <div className="flex w-full max-w-bubble flex-col gap-1">
          <textarea
            aria-label="编辑排队消息"
            value={actions.editing?.text ?? ""}
            onChange={(event) => actions.onEditChange({ id: item.id, text: event.target.value })}
            rows={2}
            className="w-full resize-y rounded-bubble bg-surface px-3 py-2 text-content text-ink-900 ring-1 ring-accent focus:outline-none"
          />
          {item.images !== undefined && item.images.length > 0 && (
            /*
             * 编辑态也显示图（只读缩略）：编辑改的是文字，图不可改
             * （改图 = 删掉这条重排）。不显示的话用户会以为编辑会丢图。
             */
            <PendingImageStrip images={item.images} />
          )}
          <div className="flex justify-end gap-1">
            <MicroButton onClick={() => actions.onEditChange(undefined)} disabled={actions.busy}>取消</MicroButton>
            <MicroButton tone="accent" disabled={actions.busy || (actions.editing?.text ?? "").trim() === ""}
              onClick={() => actions.onSaveEdit(item, actions.editing?.text ?? "")}>
              保存
            </MicroButton>
          </div>
        </div>
      ) : (
        <>
          <div className="max-w-bubble rounded-bubble rounded-br-md bg-hover px-4 py-2.5 text-content text-ink-900 ring-1 ring-line"
            data-testid="pending-message-text">
            <Markdown text={item.text} />
            <PendingImageStrip images={item.images} />
          </div>
          <span className="flex items-center gap-0.5">
            {/**
              * 立即发送（Task 0029，用户 2026-12-04 拍板）：用户心智在**这条消息**上找发送 ——
              * 他没找到输入框上方状态条的小按钮（那是队列整体的出口，不是这条消息的）。
              * 文字 MicroButton 而不是图标：可发现性就是本动作的目的，图标做不到；
              * tone=accent 与 QueueBar 的「继续发送」同一视觉语义（都是"发出去"的主操作）。
              * 发送逻辑在后端一个原子端点（`POST …/queue/:id/send`），不在这里拼 move+resume
              * 两段请求（api 2.7：一个动作一处实现；中间态会让顺序被改了却没发出去）。
              *
              * 定时任务的项**没有这一颗**（Task T3）：那条文字不是你写的，提前发它 = 用它的署名
              * 跑一轮你没说过的话。编辑按钮同理。删除/调序保留（取消提醒、控制顺序）。
              */}
            {queueItemEditable(item.from) && (
              <MicroButton tone="accent" disabled={actions.busy} data-testid="pending-send-now"
                onClick={() => actions.onSendNow(item)}>
                立即发送
              </MicroButton>
            )}
            <IconButton label="上移" size="sm" disabled={actions.busy || index === 0}
              onClick={() => actions.onMove(item, index - 1)}>
              <AppIcon name="arrow-up" size={12} />
            </IconButton>
            <IconButton label="下移" size="sm" disabled={actions.busy || index === total - 1}
              onClick={() => actions.onMove(item, index + 1)}>
              <AppIcon name="arrow-down" size={12} />
            </IconButton>
            {queueItemEditable(item.from) && (
              <IconButton label="编辑" size="sm" disabled={actions.busy} data-testid="pending-edit" onClick={() => actions.onEdit(item)}>
                <AppIcon name="pencil" size={12} />
              </IconButton>
            )}
            <IconButton label="删除" size="sm" disabled={actions.busy} onClick={() => actions.onRemove(item)}>
              <AppIcon name="x" size={12} />
            </IconButton>
          </span>
        </>
      )}
    </div>
  );
}

/**
 * 队列状态条（输入框上方一行）：几条待发 + 继续发送。
 *
 * **不列内容**（内容在消息流里）。它只回答"队列整体什么情况、我还能做什么"：
 * - 会话在跑：会自动发出，不需要用户操作 → 不显示按钮；
 * - 会话空闲（打断后 / 异常结束）：不会自动发，必须手动 → 显示按钮。
 *
 * 两种文案分开写，是因为**行为真的不同**（用户 2026-11-30：「自动，除非是手动打断场景和异常结束」）；
 * 用一句"待发送 N 条"糊住，用户就不知道要不要自己点。
 */
export function QueueBar({ count, running, busy, onResume }: {
  count: number;
  running: boolean;
  busy: boolean;
  onResume: () => void;
}) {
  if (count === 0) return null;
  return (
    <div data-testid="run-queue" data-queue-count={count} data-queue-paused={running ? "0" : "1"}
      className="mb-1 flex items-center justify-between gap-2 rounded-control bg-sunken px-3 py-1.5 text-micro text-ink-700">
      <span className="min-w-0 truncate">
        {running
          ? `${count} 条待发送 · 本轮结束后自动发出`
          : `${count} 条待发送 · 已暂停（打断或出错后不自动发）`}
      </span>
      {!running && (
        <MicroButton tone="accent" disabled={busy} onClick={onResume}>继续发送</MicroButton>
      )}
    </div>
  );
}
