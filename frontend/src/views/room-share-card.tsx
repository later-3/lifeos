/**
 * 房间分享卡片（R2 · W3 · 0018）：生成 / 复制 / 撤销 / 轮换分享链接，回显当前有效链接。
 *
 * - **三态结构互斥**（frontend 2.32）：`loading`（GET 未回）/ `empty`（share=null，确实无链接）
 *   / `ready`（有链接）三选一分支，不用 `undefined` 兼作"未拿到"；
 * - **失败也到达 loaded**（R2-fix-128 · D3）：GET 失败 → phase 置 loaded + 错误条（`failureTextOf`，
 *   api.md 2.3 的一处实现）+ 重试。不造 `timeout` 态——spinner 永转的根因就是失败不落 loaded；
 *   **失败且 share=null（链接状态未知）只给重试、不渲染生成表单**：未知状态下 POST 异设置会被后端
 *   判成轮换（撤旧建新），用户会在不知情下换掉旧链接（reviewer 0003 复检残余，2026-12-14）；
 *   ready 带错误条时状态已知（share 有值），复制/轮换/撤销照常。
 * - **回显不猜状态**（任务书硬约束）：打开即 GET；生成/撤销/轮换的**每次变更后**再 GET 回读；
 * - **轮换 = DELETE → POST（原设置）→ GET**：后端「同设置 POST=复用」，想换一条必须先撤；
 *   中途失败（旧码已撤、新码没建成）不静默变空态——警示条明说「链接已撤销，请重新生成」
 *   （architect 2026-12-14 放行时拍板）；
 * - **复用件**（硬约束：不新画输入框/按钮）：`Modal`/`ConfirmDialog`（design/overlay）、
 *   `Button`/`IconButton`/`Field`/`controlClass`（design/ui）、`copyText`（api/clipboard）、
 *   `useToast`（design/toast）、`relativeTime`（api/relative-time，未来时间 →「N 天后」）；
 *   有效期档位与 guest-admin 邀请码是**同一份常量**（`EXPIRY_CHOICES` 导出复用）；
 * - **静态 import，不二次 lazy**（0017 同款拍板）：随 room-view 住在 `rooms-panel` lazy chunk；
 * - **owner 可见性是结构性的**：RoomsPanel/RoomView 只在主人壳渲染（`/g/<码>` 路径走访客壳，
 *   App.tsx 的身份判定），打开本卡片的恒为 owner；R2 引入房内成员视图后如需区分，
 *   在 room-view 的入口按钮处加判据（不在本文件挂恒真谓词——architect ③）。
 */
import { useCallback, useEffect, useState } from "react";
import { copyText } from "../api/clipboard";
import { deleteRoomShare, fetchRoomShare, upsertRoomShare, type RoomShare } from "../api/rooms";
import { failureTextOf } from "../api/fetch-timeout";
import { expiryParamOf, maxUsesParamOf, shareModeOf } from "../api/room-share-lib";
import { relativeTime } from "../api/relative-time";
import { ConfirmDialog, Modal } from "../design/overlay";
import { Button, Field, MicroButton, Spinner, controlClass } from "../design/ui";
import { useToast } from "../design/toast";
import { EXPIRY_CHOICES } from "../api/guest";

export type RoomShareCardProps = { roomId: string; roomTitle: string; onClose: () => void };

export function RoomShareCard({ roomId, roomTitle, onClose }: RoomShareCardProps) {
  const toast = useToast();
  const [phase, setPhase] = useState<"loading" | "loaded">("loading");
  const [share, setShare] = useState<RoomShare | null>(null);
  const [loadFailure, setLoadFailure] = useState<string | undefined>();
  const [busy, setBusy] = useState<"post" | "delete" | "rotate" | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  /** 轮换中途失败（旧码已撤、新码没建成）：明示「已撤销，请重新生成」，不静默空态（architect ④）。 */
  const [rotateNotice, setRotateNotice] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [days, setDays] = useState("");
  const [maxUses, setMaxUses] = useState("");

  /** 每次变更后回读 GET（不猜状态）：回包只是中间事实，GET 才是回显的事实源。 */
  const reload = useCallback(async () => {
    const result = await fetchRoomShare(roomId);
    if (!result.ok) {
      // 失败也置 loaded（D3）：phase 停在 loading = spinner 永转，错误条与重试永远走不到。
      // 文案用 failureTextOf（一处实现），不手拼 kind 字符串给用户看裸 "http"。
      setLoadFailure(failureTextOf(result.failure));
      setPhase("loaded");
      return;
    }
    setLoadFailure(undefined);
    setShare(result.value);
    setPhase("loaded");
  }, [roomId]);

  useEffect(() => { void reload(); }, [reload]);

  const maxUsesProblem = maxUsesParamOf(maxUses);
  const problem = "problem" in maxUsesProblem ? maxUsesProblem.problem : undefined;

  const generate = useCallback(async () => {
    if (problem !== undefined) return;
    setBusy("post");
    setActionError(undefined);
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

  const revoke = useCallback(async () => {
    setBusy("delete");
    setActionError(undefined);
    const deleted = await deleteRoomShare(roomId);
    if (!deleted.ok) {
      setBusy(undefined);
      setActionError(deleted.failure.message ?? "撤销失败，稍后再试。");
      return;
    }
    await reload();
    setBusy(undefined);
    toast("已撤销分享链接", "success");
  }, [reload, roomId, toast]);

  /**
   * 轮换：撤旧 → 按原设置建新 → GET 回读。设置用原链接的绝对值
   * （换一条 ≠ 改期限：新码继承原到期时刻与上限）。中途失败 → rotateNotice。
   */
  const rotate = useCallback(async () => {
    if (share === null) return;
    setBusy("rotate");
    setActionError(undefined);
    setRotateNotice(false);
    const deleted = await deleteRoomShare(roomId);
    if (!deleted.ok) {
      setBusy(undefined);
      setActionError(deleted.failure.message ?? "轮换失败：旧链接还在，可重试。");
      return;
    }
    const posted = await upsertRoomShare(roomId, {
      expiresAt: share.expiresAt,
      ...(share.maxUses !== undefined ? { maxUses: share.maxUses } : {}),
    });
    if (!posted.ok) {
      // 旧码已撤、新码没建成：GET 回读确认事实（应为 null），卡片亮警示条指路「生成」。
      await reload();
      setRotateNotice(true);
      setBusy(undefined);
      return;
    }
    await reload();
    setBusy(undefined);
    toast("已换新链接（旧链接失效）", "success");
  }, [reload, roomId, share, toast]);

  const mode = shareModeOf(phase, share);

  return (
    <Modal title="分享链接" subtitle={`${roomTitle} · 拿到链接的人可注册进房`} onClose={onClose} width={460}>
      {mode === "loading" ? (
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
          {/* 失败且无已知链接（share=null）→ 状态未知：只给「重试」，不渲染生成表单——
              此时 POST 异设置会被后端判成轮换（撤旧建新），用户会在不知情下换掉旧链接
              （reviewer 0003 复检残余）。ready 带错误条时状态已知，动作保留。 */}
          {mode === "empty" && loadFailure === undefined ? (
            <div className="flex flex-col gap-3" data-testid="room-share-empty">
              {rotateNotice && (
                <p className="rounded-inner bg-danger-soft px-2.5 py-2 text-micro text-danger" data-testid="room-share-rotate-notice">
                  链接已撤销，未生成新的——请重新点「生成链接」。
                </p>
              )}
              <p className="text-body text-ink-700">还没有分享链接。生成后把链接发给要进房的人。</p>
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
              {problem !== undefined && <p className="text-micro text-danger">{problem}</p>}
              {actionError !== undefined && <p className="text-micro text-danger">{actionError}</p>}
              <div>
                <Button variant="primary" disabled={busy !== undefined || problem !== undefined}
                  onClick={() => void generate()} data-testid="room-share-generate">
                  {busy === "post" ? "生成中…" : "生成链接"}
                </Button>
              </div>
            </div>
          ) : (
            share !== null && (
              <div className="flex flex-col gap-3" data-testid="room-share-ready">
                <Field label="当前链接" hint={`到期 ${relativeTime(share.expiresAt)} · 已用 ${share.uses}${share.maxUses !== undefined ? `/${share.maxUses}` : "（不限）"}`}>
                  <input readOnly className={`${controlClass} h-11 truncate font-mono text-micro sm:h-9`}
                    value={share.url} data-testid="room-share-url" aria-label="分享链接" />
                </Field>
                {actionError !== undefined && <p className="text-micro text-danger">{actionError}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" disabled={busy !== undefined}
                    onClick={() => {
                      void copyText(`${window.location.origin}${share.url}`).then(
                        () => toast("已复制", "success"),
                        () => toast("复制失败：请手动选中链接复制", "error"),
                      );
                    }} data-testid="room-share-copy">复制链接</Button>
                  <Button disabled={busy !== undefined} onClick={() => void rotate()} data-testid="room-share-rotate">
                    {busy === "rotate" ? "轮换中…" : "轮换"}
                  </Button>
                  <Button variant="danger" disabled={busy !== undefined}
                    onClick={() => setConfirmRevoke(true)} data-testid="room-share-revoke">撤销</Button>
                </div>
              </div>
            )
          )}
        </div>
      )}
      {confirmRevoke && (
        <ConfirmDialog danger title="撤销这条分享链接？" confirmLabel="撤销链接"
          message="撤销后链接立即失效：新的人无法再凭它注册进房；已在房里的成员不受影响。"
          onConfirm={() => { setConfirmRevoke(false); void revoke(); }}
          onCancel={() => setConfirmRevoke(false)} />
      )}
    </Modal>
  );
}
