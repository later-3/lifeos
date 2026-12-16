/**
 * 房间分享卡片（R2 · W3 · 0018 → 0034 多条化）：把房放进邀请码，一房可有多条链接。
 *
 * - **GET 是列表**（0056）：`{ items: [...] }`（`share` = items[0] 只是旧前端兼容层，本文件已读 items）；
 *   每条：码 / 到期 / 已用 / 顺带分享的 Agent 数 / 复制 / 撤销。
 * - **三态结构互斥**（frontend 2.32）：`loading`（GET 未回）/ `empty`（items 空，确实无链接）
 *   / `ready`（有 ≥1 条）三选一分支；
 * - **失败也到达 loaded**（R2-fix-128 · D3）：GET 失败 → phase 置 loaded + 错误条 + 重试；
 *   **失败且 items 为空（链接状态未知）只给重试、不渲染生成表单**：未知状态下 POST 异设置会被后端
 *   判成轮换（撤旧建新），用户会在不知情下换掉旧链接（reviewer 0003 复检残余）；
 * - **回显不猜状态**（任务书硬约束）：打开即 GET；生成/撤销的**每次变更后**再 GET 回读；
 * - **撤销一条**（0056）：`DELETE ?inviteId=` 只把本房移出该码；移出后码里啥都不剩 → 后端整条撤销。
 *   旧「轮换」（撤旧建新）在多条语义下由「撤销一条 + 生成」组合替代，不再单设按钮；
 * - **「放进已有邀请码」**：见 todo（0034 时间盒内不做）；
 * - **复用件**（硬约束：不新画输入框/按钮）：`Modal`/`ConfirmDialog`（design/overlay）、
 *   `Button`/`Field`/`controlClass`（design/ui）、`copyText`（api/clipboard）、`useToast`、
 *   `relativeTime`；有效期档位与 guest-admin 邀请码是同一份常量（`EXPIRY_CHOICES`）；
 * - **静态 import，不二次 lazy**：随 room-view 住在 rooms-panel lazy chunk；
 * - **owner 可见性是结构性的**：打开本卡片的恒为 owner（architect ③，不在本文件挂恒真谓词）。
 */
import { useCallback, useEffect, useState } from "react";
import { copyText } from "../api/clipboard";
import { deleteRoomShare, fetchRoomShare, upsertRoomShare, type RoomShareItem } from "../api/rooms";
import { failureTextOf } from "../api/fetch-timeout";
import { expiryParamOf, maxUsesParamOf } from "../api/room-share-lib";
import { relativeTime } from "../api/relative-time";
import { ConfirmDialog, Modal } from "../design/overlay";
import { Button, Field, MicroButton, Spinner, controlClass } from "../design/ui";
import { useToast } from "../design/toast";
import { EXPIRY_CHOICES } from "../api/guest";

export type RoomShareCardProps = { roomId: string; roomTitle: string; onClose: () => void };

export function RoomShareCard({ roomId, roomTitle, onClose }: RoomShareCardProps) {
  const toast = useToast();
  const [phase, setPhase] = useState<"loading" | "loaded">("loading");
  /** 0056：多条。空数组 = 无有效链接（`share` 兼容层不再读——兼容责任在 api 层）。 */
  const [items, setItems] = useState<RoomShareItem[]>([]);
  const [loadFailure, setLoadFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<"post" | "delete" | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  /** 撤销确认挂在具体某条上（多条语义：一次只撤一条）。 */
  const [confirmRevoke, setConfirmRevoke] = useState<RoomShareItem | undefined>();
  const [days, setDays] = useState("");
  const [maxUses, setMaxUses] = useState("");

  /** 每次变更后回读 GET（不猜状态）：回包只是中间事实，GET 才是回显的事实源。 */
  const reload = useCallback(async () => {
    const result = await fetchRoomShare(roomId);
    if (!result.ok) {
      // 失败也置 loaded（D3）：phase 停在 loading = spinner 永转，错误条与重试永远走不到。
      setLoadFailure(failureTextOf(result.failure));
      setPhase("loaded");
      return;
    }
    setLoadFailure(undefined);
    setItems(result.value);
    setPhase("loaded");
  }, [roomId]);

  useEffect(() => { void reload(); }, [reload]);

  const maxUsesProblem = maxUsesParamOf(maxUses);
  const problem = "problem" in maxUsesProblem ? maxUsesProblem.problem : undefined;

  const generate = useCallback(async () => {
    if (problem !== undefined) return;
    setBusy("post");
    setActionError(undefined);
    // POST 不带 inviteId：后端复用"只含本房"的有效码，否则新建（0056）。
    const posted = await upsertRoomShare(roomId, { ...expiryParamOf(days, EXPIRY_CHOICES), ...maxUsesParamOf(maxUses) });
    if (!posted.ok) {
      setBusy(undefined);
      setActionError(posted.failure.message ?? "生成失败，稍后再试。");
      return;
    }
    await reload();
    setBusy(undefined);
    toast("已生成分享链接", "success");
  }, [days, maxUses, problem, reload, roomId, toast]);

  /** 撤销一条（0056）：DELETE ?inviteId= 只移出本房；码里只剩它时由后端整条撤销。 */
  const revoke = useCallback(async (item: RoomShareItem) => {
    setBusy("delete");
    setActionError(undefined);
    const deleted = await deleteRoomShare(roomId, item.inviteId);
    if (!deleted.ok) {
      setBusy(undefined);
      setActionError(deleted.failure.message ?? "撤销失败，稍后再试。");
      return;
    }
    await reload();
    setBusy(undefined);
    toast("已撤销该链接（其他链接不受影响）", "success");
  }, [reload, roomId, toast]);

  const loading = phase === "loading";
  const empty = phase === "loaded" && loadFailure === undefined && items.length === 0;
  const hasUnknownState = phase === "loaded" && loadFailure !== undefined && items.length === 0;

  return (
    <Modal title="分享链接" subtitle={`${roomTitle} · 拿到链接的人可注册进房`} onClose={onClose} width={460}>
      {loading ? (
        <div className="flex items-center gap-2 py-6 text-ink-500" data-testid="room-share-loading">
          <Spinner size={14} /> <span className="text-body">读取当前链接…</span>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {loadFailure !== undefined && (
            <div className="flex items-center justify-between gap-2 rounded-inner bg-danger-soft px-2.5 py-2 text-micro text-danger">
              <span>{loadFailure}</span>
              {/* 重试回到 loading（反馈：看得见在重试），结果无论成败都落 loaded —— D3。 */}
              <MicroButton tone="accent" onClick={() => { setPhase("loading"); void reload(); }}>重试</MicroButton>
            </div>
          )}

          {/* 失败且无已知链接（items 空）→ 状态未知：只给「重试」，不渲染生成表单——
              此时 POST 异设置会被后端判成轮换（撤旧建新），用户会在不知情下换掉旧链接。 */}
          {hasUnknownState ? (
            <p className="text-body text-ink-700" data-testid="room-share-unknown">链接状态未知，请重试读取。</p>
          ) : empty ? (
            <p className="text-body text-ink-700" data-testid="room-share-empty">还没有分享链接。生成后把链接发给要进房的人。</p>
          ) : (
            <ul className="flex flex-col gap-2" data-testid="room-share-list">
              {items.map((item) => (
                <li key={item.inviteId} className="flex flex-col gap-1.5 rounded-control bg-sunken p-2.5 ring-1 ring-line"
                  data-testid={`room-share-item-${item.inviteId}`}>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 truncate font-mono text-body text-ink-900" data-testid="room-share-code">{item.code}</code>
                    <span className="ml-auto shrink-0 text-micro text-nav-muted">
                      {relativeTime(item.expiresAt)} · 已用 {item.uses}{item.maxUses !== undefined ? `/${item.maxUses}` : ""}
                    </span>
                  </div>
                  <input readOnly className={`${controlClass} h-9 truncate font-mono text-micro`}
                    value={item.url} data-testid="room-share-url" aria-label={`分享链接（${item.code}）`} />
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button size="sm" disabled={busy !== undefined}
                      onClick={() => {
                        void copyText(`${window.location.origin}${item.url}`).then(
                          () => toast("已复制", "success"),
                          () => toast("复制失败：请手动选中链接复制", "error"),
                        );
                      }} data-testid={`room-share-copy-${item.inviteId}`}>复制链接</Button>
                    <Button size="sm" variant="danger" disabled={busy !== undefined}
                      onClick={() => setConfirmRevoke(item)} data-testid={`room-share-revoke-${item.inviteId}`}>撤销</Button>
                    <span className="min-w-0 truncate text-micro text-nav-muted" title={item.agents.map((agent) => agent.agentId).join("、")}>
                      顺带 {item.agents.length} 个 Agent
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {actionError !== undefined && <p className="text-micro text-danger">{actionError}</p>}

          {/* 生成表单：空态时是主入口；有链接时也在（一房可多条，生成=再放一条）。 */}
          {!loading && !hasUnknownState && (
            <div className="flex flex-col gap-2 border-t border-line pt-3" data-testid={empty ? "room-share-generate-panel" : "room-share-generate-more"}>
              {empty && (
                <div className="flex flex-col gap-3 sm:flex-row">
                  <div className="min-w-0 flex-1">
                    <Field label="有效期" hint="默认 30 天（后端 INVITE_TTL_DAYS）；到期后注册和凭码登录不再被接受。">
                      <select className={`${controlClass} h-11 sm:h-9`} name="room-share-days"
                        value={days} onChange={(event) => setDays(event.currentTarget.value)}>
                        <option value="">默认</option>
                        {EXPIRY_CHOICES.map((choice) => <option key={choice} value={String(choice)}>{choice} 天</option>)}
                      </select>
                    </Field>
                  </div>
                  <div className="min-w-0 flex-1">
                    <Field label="最多注册人数" hint="空着表示不限；用满后新注册会被拒绝。">
                      <input className={`${controlClass} h-11 sm:h-9`} name="room-share-max-uses" inputMode="numeric"
                        autoComplete="off" placeholder="不限" value={maxUses}
                        onChange={(event) => setMaxUses(event.currentTarget.value)} />
                    </Field>
                  </div>
                </div>
              )}
              {problem !== undefined && <p className="text-micro text-danger">{problem}</p>}
              <div>
                <Button variant="primary" disabled={busy !== undefined || problem !== undefined}
                  onClick={() => void generate()} data-testid="room-share-generate">
                  {busy === "post" ? "生成中…" : empty ? "生成链接" : "再生成一条"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {confirmRevoke !== undefined && (
        <ConfirmDialog danger title="把这个房间移出这条邀请码？" confirmLabel="移出并撤销"
          message={`链接 ${confirmRevoke.code} 将不再包含本房：新的人无法再凭它进房；已在房里的成员不受影响。这条码如果只剩本房，会整条撤销。`}
          onConfirm={() => { const item = confirmRevoke; setConfirmRevoke(undefined); void revoke(item); }}
          onCancel={() => setConfirmRevoke(undefined)} />
      )}
    </Modal>
  );
}
