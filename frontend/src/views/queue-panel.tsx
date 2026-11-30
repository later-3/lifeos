// 排队区（E 阶段）：**服务端是唯一事实源**，这里只渲染 + 发请求。
//
// ## 一条队列 = 一条会话
//
// 用户 2026-11-30：「要和具体的 session 绑定，不要错乱了」——
// 所以本组件只接 `agentId` + `sessionId`，所有请求都带这两段。
//
// ## 四个动作 + 一个「继续发送」
//
// 上移 / 下移 / 改 / 删，外加打断之后手动触发下发。
// 每个动作发完请求**不改本地状态**：等服务端推 `queue_changed` 回来才更新
// （specs/code/api/api.md 2.7「同一个对象只有一个形状、一处实现」）。
// 乐观更新在这里没有收益：队列变化低频，而两套状态一定会漂移。
import { useState } from "react";
import { AppIcon } from "../design/icons";
import { IconButton, MicroButton } from "../design/ui";
import type { QueueItem } from "../api/run-facts";

type Props = {
  agentId: string;
  sessionId: string;
  items: QueueItem[];
  /** 会话在跑 = 不能手动下发（服务端也会 409，这里先挡一次让按钮不可点）。 */
  running: boolean;
  onError: (message: string) => void;
  onDone?: (message: string) => void;
};

/** 排队项里"谁发的"那一格：用户 / Agent 名字。 */
function originLabel(item: QueueItem): string {
  return item.from.kind === "agent" ? (item.from.name ?? item.from.agentId) : "我";
}

export function QueuePanel({ agentId, sessionId, items, running, onError, onDone }: Props) {
  /** 正在改哪一条（null = 没有在改）；编辑态就地展开成 textarea + 保存/取消。 */
  const [editing, setEditing] = useState<{ id: string; text: string } | undefined>(undefined);
  /** 正在请求中的动作：同一时刻只允许一个（按钮置灰，避免连续点击造出交错请求）。 */
  const [busy, setBusy] = useState(false);

  if (items.length === 0) return null;

  const base = `/api/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/queue`;

  /** 发一个动作请求；失败把服务端的原因**原文**告诉用户（不吞、不自己编文案）。 */
  async function act(path: string, init: RequestInit, onOk?: () => void): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch(path, init).catch(() => undefined);
      if (response === undefined) { onError("网络错误：队列没改成功"); return; }
      if (!response.ok) {
        const body = await response.json().catch(() => ({}) as { error?: { message?: string } });
        onError(body.error?.message ?? `队列操作失败（${response.status}）`);
        return;
      }
      onOk?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="run-queue" className="mb-1 space-y-1" aria-label="待发送队列">
      {items.map((item, index) => (
        <div key={item.id} data-testid="run-queue-item" data-queue-id={item.id}
          className="rounded-panel bg-surface px-2 py-1.5 text-micro text-ink-700 ring-1 ring-line">
          {editing?.id === item.id ? (
            <div className="flex flex-col gap-1">
              <textarea
                aria-label="编辑排队消息"
                value={editing.text}
                onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                rows={2}
                className="w-full resize-y rounded-inner bg-sunken px-2 py-1 text-body text-ink-900 ring-1 ring-line focus:outline-none focus-visible:ring-accent"
              />
              <div className="flex justify-end gap-1">
                <MicroButton onClick={() => setEditing(undefined)} disabled={busy}>取消</MicroButton>
                <MicroButton tone="accent" disabled={busy || editing.text.trim() === ""}
                  onClick={() => void act(`${base}/${encodeURIComponent(item.id)}`, {
                    method: "PATCH", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ text: editing.text }),
                  }, () => { setEditing(undefined); onDone?.("已修改排队消息"); })}>
                  保存
                </MicroButton>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="shrink-0 tabular-nums text-ink-500">{index + 1}</span>
              <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-ink-500" title={`来源：${originLabel(item)}`}>
                {originLabel(item)}
              </span>
              <span className="min-w-0 flex-1 truncate" title={item.text}>{item.text}</span>
              <span className="flex shrink-0 items-center gap-0.5">
                <IconButton label="上移" size="sm" disabled={busy || index === 0}
                  onClick={() => void act(`${base}/${encodeURIComponent(item.id)}/move`, {
                    method: "POST", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ to: index - 1 }),
                  })}>
                  <AppIcon name="arrow-up" size={12} />
                </IconButton>
                <IconButton label="下移" size="sm" disabled={busy || index === items.length - 1}
                  onClick={() => void act(`${base}/${encodeURIComponent(item.id)}/move`, {
                    method: "POST", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ to: index + 1 }),
                  })}>
                  <AppIcon name="arrow-down" size={12} />
                </IconButton>
                <IconButton label="编辑" size="sm" disabled={busy}
                  onClick={() => setEditing({ id: item.id, text: item.text })}>
                  <AppIcon name="pencil" size={12} />
                </IconButton>
                <IconButton label="删除" size="sm" disabled={busy}
                  onClick={() => void act(`${base}/${encodeURIComponent(item.id)}`, { method: "DELETE" }, () => onDone?.("已删除排队消息"))}>
                  <AppIcon name="x" size={12} />
                </IconButton>
              </span>
            </div>
          )}
        </div>
      ))}
      {/*
        「继续发送」只在**空闲**时可点：会话还在跑的时候下发必然被服务端 409 拒掉
        （打断之后队列保留、需要手动触发，用户 2026-11-30）。
      */}
      <div className="flex justify-end">
        <MicroButton tone="accent" disabled={busy || running}
          title={running ? "会话正在跑，等它结束或先打断" : "把队首那条发出去"}
          onClick={() => void act(`${base}/resume`, { method: "POST" }, () => onDone?.("已发送队首消息"))}>
          继续发送
        </MicroButton>
      </div>
    </div>
  );
}
