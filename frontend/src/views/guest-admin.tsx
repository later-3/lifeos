/**
 * 设置 → 对外 · 访客（场景一 M1，主人侧）。
 *
 * ## 这一屏回答三个问题
 *
 * 1. **哪些 Agent 可以对访客开放**（`agent.json.external.enabled`）；
 * 2. **谁可以进来**（邀请码：码、备注、到期、人数上限、范围、两个开关）；
 * 3. **谁已经进来了**（访客用户：状态、最后活跃、禁用/恢复、一次性登录码）。
 *
 * ## 布局依据（`frontend-spec.md`）
 *
 * - §4 1:N：一个邀请码下是 N 个用户 → 列表 + 计数 + 独立空态 + 新建入口；
 * - §5 操作分层：每张卡只有一个主操作（创建邀请码 / 禁用 / 生成登录码）；
 * - §2.1 区块×字档：卡题 `body 600`、说明 `meta`、行主文字 `body`、元信息 `micro`；
 * - §5 危险操作：撤销是行内二次确认（`window.confirm` 被规范禁止）；
 * - §6 只组装 primitive：卡片/字段/按钮/空态/骨架都来自 `design/`。
 *
 * ## 为什么这一节是懒加载的
 *
 * 首屏 gzip 预算只剩 ≈14 KB（`scripts/check-bundle-size.mjs`）。访客管理不是首屏内容，
 * 用 `React.lazy` 分包，首屏字节不变；打开设置 → 访客时才取这一块。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../api/clipboard";
import {
  EXPIRY_CHOICES, INVITE_ROLE_INFO, guestApi, guestErrorText, guestModeNow, groupCode, inviteLink, isLoopbackOrigin,
  loadScopeAgents, loadScopeProjects, loadScopeTasks,
  type CreateInviteInput, type GuestInvite, type GuestInviteRole, type GuestOwnerUser, type GuestScope, type GuestUser,
  type LoginCode, type ScopeOptionProject, type ScopeOptionTask,
} from "../api/guest";
import { guestMockAgents, guestMockExternal, guestMockScopeProjects, guestMockScopeTasks } from "../api/guest-mock";
import { readGuestNames } from "../api/guest-names";
import { loadRoomList } from "../api/rooms";
import { relativeTime } from "../api/relative-time";
import { AppIcon } from "../design/icons";
import { Modal } from "../design/overlay";
import { Button, EmptyState, Field, IconButton, Label, Segmented, Skeleton, Switch, ToggleChip, controlClass } from "../design/ui";
import { useToast } from "../design/toast";

/* ── 小工具 ───────────────────────────────────────────────────────── */

/** 角色 → 一句话能力说明（表单底部）。与 `INVITE_ROLE_INFO[tools]` 同一事实的两种粒度。 */
const INVITE_ROLE_SUMMARY: Record<GuestInviteRole, string> = {
  viewer: "访客能看、能问，不能改你的任何文件。",
  runner: "访客能看、能问、能运行命令（bash），不能改你的任何文件。",
  editor: "访客能看、能问、能运行命令，也能在授权目录内改文件。",
};

/* 相对时间与本列表共用一份实现：`api/relative-time.ts`（M2c 的会话列表也用）。 */
const DAY_MS = 24 * 60 * 60 * 1000;

function inviteState(invite: GuestInvite, nowMs = Date.now()): { label: string; tone: "success" | "danger" | "quiet" } {
  if (invite.revokedAt !== undefined) return { label: "已撤销", tone: "danger" };
  if (new Date(invite.expiresAt).getTime() <= nowMs) return { label: "已过期", tone: "quiet" };
  if (invite.maxUses !== undefined && invite.uses >= invite.maxUses) return { label: "已用满", tone: "quiet" };
  return { label: "生效中", tone: "success" };
}

/**
 * 邀请码范围的摘要（**新注册用户的默认授权**——0041 · B4 收敛：码是入场券，不再是既有用户的权限事实）——
 * 列表里必须能一眼看出来，否则主人得逐个点开编辑才知道默认给了什么。名字用本机缓存；没有就显示 id（不猜）。
 */
function scopeSummary(invite: GuestInvite): string {
  const names = readGuestNames();
  const label = (scope: GuestScope) => [scope.agentId, scope.projectId, scope.taskId]
    .filter((id): id is string => id !== undefined)
    .map((id) => names[id] ?? id)
    .join(" · ");
  const body = invite.allowed.length === 0 ? "无（纯房卡）"
    : invite.allowed.length === 1
      ? (invite.allowed[0] === undefined ? "无（纯房卡）" : label(invite.allowed[0]))
      : `${invite.allowed.length} 个范围（${invite.allowed[0] === undefined ? "" : label(invite.allowed[0])} 等）`;
  return `默认授权：${body}`;
}

function userState(status: GuestUser["status"]): { label: string; tone: "success" | "danger" | "quiet" } {
  if (status === "disabled") return { label: "已停用", tone: "danger" };
  if (status === "pending") return { label: "待批准", tone: "quiet" };
  return { label: "生效中", tone: "success" };
}

/** 状态徽标（不是控件；颜色只承担语义——success / danger / 中性）。 */
function StateBadge({ tone, children }: { tone: "success" | "danger" | "quiet"; children: React.ReactNode }) {
  const look = tone === "success"
    ? "bg-success-soft text-success ring-success/20"
    : tone === "danger"
      ? "bg-danger-soft text-danger ring-danger/20"
      : "bg-hover text-ink-700 ring-line";
  return <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-micro ring-1 ${look}`}>{children}</span>;
}

/** 一行的元信息（`·` 分隔）。 */
function MetaLine({ items }: { items: Array<string | undefined> }) {
  const shown = items.filter((item): item is string => item !== undefined && item !== "");
  return <span className="text-micro text-ink-500">{shown.join(" · ")}</span>;
}

/* ── 邀请码表单 ───────────────────────────────────────────────────── */

type ScopeDraft = { key: string; agentId: string; projectId: string; taskId: string; featureId: string };

type Draft = {
  /** 有 id = 编辑已有邀请码。 */
  id?: string;
  note: string;
  days: number;
  maxUses: string;
  autoReply: boolean;
  requireApproval: boolean;
  /** 角色：决定访客注册后能用的工具集（后端默认 viewer）。 */
  role: GuestInviteRole;
  scopes: ScopeDraft[];
  /** 房间多选（0034 · 0055）：邀请码包含的房（可空 = 纯 Agent 码）。 */
  roomIds: string[];
};

let scopeSeq = 0;
const newScope = (agentId = "", projectId = ""): ScopeDraft => ({ key: `s${++scopeSeq}`, agentId, projectId, taskId: "", featureId: "" });

function draftOf(invite?: GuestInvite): Draft {
  if (invite === undefined) {
    // 契约 v1.4：默认"给码即可聊，回复直接可见"；需要审批的码再把开关关掉（2026-12-09 用户拍板）。
    return { note: "", days: 30, maxUses: "", autoReply: true, requireApproval: false, role: "viewer", scopes: [newScope()], roomIds: [] };
  }
  const left = Math.max(1, Math.round((new Date(invite.expiresAt).getTime() - Date.now()) / DAY_MS));
  return {
    id: invite.id,
    note: invite.note ?? "",
    days: left,
    maxUses: invite.maxUses === undefined ? "" : String(invite.maxUses),
    autoReply: invite.autoReply,
    requireApproval: invite.requireApproval,
    role: invite.role ?? "viewer",
    roomIds: (invite.rooms ?? []).map((room) => room.roomId),
    scopes: invite.allowed.length === 0
      ? [newScope()]
      : invite.allowed.map((scope) => ({
        key: `s${++scopeSeq}`, agentId: scope.agentId, projectId: scope.projectId,
        taskId: scope.taskId ?? "", featureId: scope.featureId ?? "",
      })),
  };
}

/** 范围的一行：Agent → 项目 → 任务（可选；选任务即带上 featureId）。 */
function ScopeRow({ scope, agents, onChange, onRemove, canRemove }: {
  scope: ScopeDraft;
  agents: Array<{ id: string; name: string }>;
  onChange: (next: ScopeDraft) => void;
  onRemove: () => void;
  canRemove: boolean;
}) {
  const [projects, setProjects] = useState<ScopeOptionProject[]>();
  const [projectError, setProjectError] = useState<string>();
  const [tasks, setTasks] = useState<ScopeOptionTask[]>();
  const [taskError, setTaskError] = useState<string>();
  const mock = guestModeNow() === "mock";

  /*
   * 只有一个可选的 Agent 时直接替他选上（少一次点击、也避免"表单看起来是空的"）。
   * 两个以上不预选：那是一个真实选择，替他决定等于藏了一个默认值。
   */
  useEffect(() => {
    if (scope.agentId !== "" || agents.length !== 1) return;
    const only = agents[0];
    if (only === undefined) return;
    onChange({ ...scope, agentId: only.id, projectId: "", taskId: "", featureId: "" });
  }, [agents, onChange, scope]);

  useEffect(() => {
    if (scope.agentId === "") { setProjects(undefined); return; }
    let alive = true;
    setProjectError(undefined);
    void loadScopeProjects(scope.agentId).then(
      (items) => { if (alive) setProjects(items); },
      (cause: unknown) => {
        if (!alive) return;
        if (mock) setProjects(guestMockScopeProjects());
        else setProjectError(guestErrorText(cause));
      },
    );
    return () => { alive = false; };
  }, [scope.agentId, mock]);

  useEffect(() => {
    if (scope.agentId === "" || scope.projectId === "") { setTasks(undefined); return; }
    let alive = true;
    setTaskError(undefined);
    void loadScopeTasks(scope.agentId, scope.projectId).then(
      (items) => { if (alive) setTasks(items); },
      (cause: unknown) => {
        if (!alive) return;
        if (mock) setTasks(guestMockScopeTasks(scope.projectId));
        else setTaskError(guestErrorText(cause));
      },
    );
    return () => { alive = false; };
  }, [scope.agentId, scope.projectId, mock]);

  const projectList = projects ?? [];
  const taskList = tasks ?? [];

  return (
    <div className="rounded-control ring-1 ring-line" data-testid="guest-scope-row">
      <div className="flex flex-col gap-2 p-2 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <label className="block">
            <Label>Agent</Label>
            <select className={`${controlClass} h-11 sm:h-9`} data-testid="guest-scope-agent" value={scope.agentId}
              onChange={(event) => onChange({ ...scope, agentId: event.currentTarget.value, projectId: "", taskId: "", featureId: "" })}>
              <option value="">选择 Agent</option>
              {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </label>
        </div>
        <div className="min-w-0 flex-1">
          <label className="block">
            <Label>项目</Label>
            <select className={`${controlClass} h-11 sm:h-9`} data-testid="guest-scope-project" value={scope.projectId}
              disabled={scope.agentId === ""}
              onChange={(event) => onChange({ ...scope, projectId: event.currentTarget.value, taskId: "", featureId: "" })}>
              <option value="">{scope.agentId === "" ? "先选 Agent" : projectList.length === 0 ? "没有项目" : "选择项目"}</option>
              {projectList.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
        </div>
        <div className="min-w-0 flex-1">
          <label className="block">
            <Label>任务</Label>
            <select className={`${controlClass} h-11 sm:h-9`} data-testid="guest-scope-task" value={scope.taskId}
              disabled={scope.projectId === ""}
              onChange={(event) => {
                const taskId = event.currentTarget.value;
                const picked = taskList.find((task) => task.id === taskId);
                onChange({ ...scope, taskId, featureId: picked?.featureId ?? "" });
              }}>
              <option value="">默认任务（f-default）</option>
              {taskList.map((task) => (
                <option key={`${task.featureId}/${task.id}`} value={task.id}>
                  {task.id} · {task.title}{task.featureId !== "f-default" && task.featureId !== "" ? ` · ${task.featureId}` : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex items-end sm:pt-5">
          <IconButton label="移除这个范围" size="lg" disabled={!canRemove} onClick={onRemove}>
            <AppIcon name="minus" size={16} />
          </IconButton>
        </div>
      </div>
      {(projectError !== undefined || taskError !== undefined) && (
        <p className="px-2 pb-2 text-micro text-danger [overflow-wrap:anywhere]">{projectError ?? taskError}</p>
      )}
      {mock && projectError === undefined && taskError === undefined && (
        <p className="px-2 pb-2 text-micro text-ink-500">演示数据：项目/任务选项来自本机缓存的示例。</p>
      )}
    </div>
  );
}

function InviteForm({ draft, agents, rooms, saving, onSubmit, onCancel }: {
  draft: Draft;
  agents: Array<{ id: string; name: string }>;
  /** 房间多选的选项（0034 · 0055）：房主自己的房（id/title）。 */
  rooms: Array<{ id: string; title: string }>;
  saving: boolean;
  onSubmit: (draft: Draft) => void;
  onCancel: () => void;
}) {
  const [state, setState] = useState<Draft>(draft);
  const [touched, setTouched] = useState(false);
  useEffect(() => { setState(draft); setTouched(false); }, [draft]);
  /** 房间多选（0034）：勾选即进 draft.roomIds（toggle）。 */
  const toggleRoom = (roomId: string) => setState((current) => ({
    ...current,
    roomIds: current.roomIds.includes(roomId)
      ? current.roomIds.filter((id) => id !== roomId)
      : [...current.roomIds, roomId],
  }));

  const scopes = state.scopes.filter((scope) => scope.agentId !== "" && scope.projectId !== "");
  const scopeProblem = scopes.length === 0 ? "至少选一个 Agent 与项目，访客才有地方提问。" : undefined;
  const maxUsesProblem = state.maxUses.trim() !== "" && !/^\d+$/.test(state.maxUses.trim())
    ? "最多注册人数填整数，空着表示不限。"
    : undefined;
  const canSave = scopeProblem === undefined && maxUsesProblem === undefined && !saving;

  const patch = (next: Partial<Draft>) => setState((current) => ({ ...current, ...next }));

  return (
    <form className="flex flex-col gap-3 rounded-panel bg-sunken p-3 ring-1 ring-line" data-testid="guest-invite-form"
      onSubmit={(event) => { event.preventDefault(); setTouched(true); if (canSave) onSubmit(state); }}>
      <h3 className="text-body font-semibold text-ink-900">{state.id === undefined ? "新的邀请码" : "编辑邀请码"}</h3>
      <div className="rounded-control bg-accent-soft px-2.5 py-2 text-micro text-ink-700 ring-1 ring-accent-line" data-testid="guest-invite-default-note">
        这里的授权和角色都是<strong>入场券的默认值</strong>：注册时一次性复制给新用户，之后改码
        <strong>不影响已注册用户</strong>——要改某个人的权限，去下方用户行点「配置」。
      </div>

      <Field label="备注（只给自己看）">
        <input className={`${controlClass} h-11 sm:h-9`} name="guest-note" autoComplete="off" maxLength={80}
          placeholder="例如：小明（前端组）" value={state.note}
          onChange={(event) => patch({ note: event.currentTarget.value })} />
      </Field>

      {rooms.length > 0 && (
        <Field label="房间（可多选；新用户注册时自动入房）">
          <div className="flex flex-wrap gap-1.5" data-testid="guest-invite-rooms">
            {rooms.map((room) => (
              <ToggleChip key={room.id} pressed={state.roomIds.includes(room.id)}
                onChange={() => toggleRoom(room.id)}>{room.title}</ToggleChip>
            ))}
          </div>
        </Field>
      )}

      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="min-w-0 flex-1">
          <Field label="有效期" hint="到期后注册和登录都不再被接受。">
            <select className={`${controlClass} h-11 sm:h-9`} name="guest-days"
              value={String(state.days)}
              onChange={(event) => patch({ days: Number(event.currentTarget.value) })}>
              {EXPIRY_CHOICES.includes(state.days as (typeof EXPIRY_CHOICES)[number])
                ? null
                : <option value={String(state.days)}>{state.days} 天</option>}
              {EXPIRY_CHOICES.map((days) => <option key={days} value={String(days)}>{days} 天</option>)}
            </select>
          </Field>
        </div>
        <div className="min-w-0 flex-1">
          <Field label="最多注册人数" hint="空着表示不限；用满后新注册会被拒绝。">
            <input className={`${controlClass} h-11 sm:h-9`} name="guest-max-uses" inputMode="numeric" autoComplete="off"
              placeholder="不限" value={state.maxUses}
              onChange={(event) => patch({ maxUses: event.currentTarget.value })} />
          </Field>
        </div>
      </div>

      <div>
        <Label>角色（新用户的默认工具）</Label>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Segmented<GuestInviteRole> value={state.role}
            options={(["viewer", "runner", "editor"] as const).map((role) => ({ value: role, label: INVITE_ROLE_INFO[role].label }))}
            onChange={(role) => patch({ role })} />
          <span className="text-micro text-ink-500" data-testid="guest-role-tools">{INVITE_ROLE_INFO[state.role].tools}</span>
        </div>
        <p className="mt-1 text-micro text-ink-500">只读最安全；可运行给 bash；可编辑才能写文件。默认只读。</p>
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <Label>默认授权（新用户能看到什么）</Label>
          <Button size="sm" onClick={() => patch({ scopes: [...state.scopes, newScope()] })} data-testid="guest-add-scope">
            <AppIcon name="plus" size={14} />添加范围
          </Button>
        </div>
        <div className="flex flex-col gap-2">
          {state.scopes.map((scope) => (
            <ScopeRow key={scope.key} scope={scope} agents={agents}
              canRemove={state.scopes.length > 1}
              onChange={(next) => patch({ scopes: state.scopes.map((item) => (item.key === next.key ? next : item)) })}
              onRemove={() => patch({ scopes: state.scopes.filter((item) => item.key !== scope.key) })} />
          ))}
        </div>
        {touched && scopeProblem !== undefined && <p className="mt-1 text-micro text-danger">{scopeProblem}</p>}
      </div>

      <div className="flex flex-col gap-2 border-t border-line pt-3">
        <label className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-meta text-ink-700">Agent 回复直接给访客看</span>
            <span className="block text-micro text-ink-500">关着时，回复要先等你批准（批准界面在下一阶段）。</span>
          </span>
          <Switch checked={state.autoReply} label="Agent 回复直接给访客看"
            onCheckedChange={(next) => patch({ autoReply: next })} />
        </label>
        <label className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-meta text-ink-700">注册后需要我批准</span>
            <span className="block text-micro text-ink-500">开着时，新访客先停在“等待批准”，不能马上提问。</span>
          </span>
          <Switch checked={state.requireApproval} label="注册后需要我批准"
            onCheckedChange={(next) => patch({ requireApproval: next })} />
        </label>
        {/* 文案跟角色走：这句话挂在可选角色的表单里，写死「始终只读」与 runner/editor 自相矛盾（W8）。 */}
        <p className="text-micro text-ink-500" data-testid="guest-role-summary">{INVITE_ROLE_SUMMARY[state.role]}</p>
      </div>

      {touched && maxUsesProblem !== undefined && <p className="text-micro text-danger">{maxUsesProblem}</p>}

      <div className="flex items-center justify-end gap-2">
        <Button onClick={onCancel} disabled={saving}>取消</Button>
        <Button variant="primary" type="submit" disabled={!canSave} data-testid="guest-save-invite">
          {saving ? "保存中…" : state.id === undefined ? "创建邀请码" : "保存修改"}
        </Button>
      </div>
    </form>
  );
}

/* ── 用户配置表单（0041 · B4：授权 + 角色 + 房间，就地展开，不叠 Modal）─────────── */

/**
 * 与邀请码表单的分工（D2 拍板）：码上是**入场券默认值**（注册时一次性复制），
 * 这里是**某个用户自己的授权事实**（0073 grants 的界面）；两边同名控件、不同事实源，
 * 保存互不影响——这正是「改码不影响已注册用户」要在界面上兑现的形态。
 */
type UserConfigDraft = {
  scopes: ScopeDraft[];
  role: GuestInviteRole;
  roomIds: string[];
};

/** 打开快照 = 脏基线（code.md 2.6：初始基线用打开时的原始值，不跟请求刷新）。 */
function userConfigOf(user: GuestOwnerUser): UserConfigDraft {
  return {
    role: user.role,
    roomIds: [...user.rooms],
    scopes: user.scopes.map((scope) => ({
      key: `s${++scopeSeq}`, agentId: scope.agentId, projectId: scope.projectId,
      taskId: scope.taskId ?? "", featureId: scope.featureId ?? "",
    })),
  };
}

/** 草稿 → PATCH scopes 请求体：**允许空数组**（= 收回全部授权，后端 0073 语义；与邀请码表单不同）。 */
function userScopesOfDraft(draft: UserConfigDraft): GuestScope[] {
  return draft.scopes
    .filter((scope) => scope.agentId !== "" && scope.projectId !== "")
    .map((scope): GuestScope => (scope.taskId === ""
      ? { agentId: scope.agentId, projectId: scope.projectId }
      : {
        agentId: scope.agentId, projectId: scope.projectId,
        ...(scope.featureId !== "" ? { featureId: scope.featureId } : {}),
        taskId: scope.taskId,
      }));
}

/** 脏检测：与打开快照比语义字段（忽略 ScopeDraft.key 生成键；房间集合与顺序无关）。 */
function userConfigDirty(draft: UserConfigDraft, base: UserConfigDraft): boolean {
  return JSON.stringify(userScopesOfDraft(draft)) !== JSON.stringify(userScopesOfDraft(base))
    || draft.role !== base.role
    || [...draft.roomIds].sort().join(",") !== [...base.roomIds].sort().join(",");
}

function UserConfigForm({ user, draft, base, agents, rooms, saving, error, onSubmit, onCancel, onChange }: {
  user: GuestOwnerUser;
  draft: UserConfigDraft;
  /** 打开快照（脏基线，code.md 2.6）。 */
  base: UserConfigDraft;
  agents: Array<{ id: string; name: string }>;
  /** 可分配的房间选项（房主的房，同邀请码表单的选项源）。 */
  rooms: Array<{ id: string; title: string }>;
  saving: boolean;
  /** 保存编排的失败点（0041 · 串行两请求）：scopes 未存 = 三块都未动；rooms 未存 = 授权已生效。 */
  error?: { step: "scopes" | "rooms"; message: string };
  onSubmit: () => void;
  onCancel: () => void;
  onChange: (next: UserConfigDraft) => void;
}) {
  // 只选了 Agent 没选项目（或反过来）的行不会被保存（与邀请码表单同一语义）；
  // 与邀请码不同的是：**全部清空是合法状态**（= 收回全部授权）。
  const incomplete = draft.scopes.some((scope) => (scope.agentId !== "" || scope.projectId !== "")
    && (scope.agentId === "" || scope.projectId === ""));
  const dirty = userConfigDirty(draft, base);
  const canSave = !incomplete && dirty && !saving;

  return (
    <form className="flex flex-col gap-3 rounded-panel bg-sunken p-3 ring-1 ring-line" data-testid="guest-user-config"
      onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <Label>{user.username} 的授权与房间</Label>
        <span className="text-micro text-ink-500">只影响这个人；他的邀请码不受影响，之后改码也不影响他。</span>
      </div>
      {error !== undefined && (
        <p className="text-micro text-danger" role="alert" data-testid="guest-user-config-error">
          {error.step === "scopes"
            ? `授权没有保存（角色和房间都未改动）：${error.message}`
            : `授权已保存，但房间没有保存：${error.message}（重试安全：已生效的部分不会被重复改动）`}
        </p>
      )}
      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <Label>授权（能看到哪些 Agent / 项目）</Label>
          <Button size="sm" onClick={() => onChange({ ...draft, scopes: [...draft.scopes, newScope()] })} data-testid="guest-user-add-scope">
            <AppIcon name="plus" size={14} />添加范围
          </Button>
        </div>
        <div className="flex flex-col gap-2">
          {draft.scopes.length === 0 && (
            <p className="text-micro text-ink-500" data-testid="guest-user-config-empty-scopes">
              没有授权：他还能登录，但看不到任何 Agent / 项目。
            </p>
          )}
          {draft.scopes.map((scope) => (
            <ScopeRow key={scope.key} scope={scope} agents={agents}
              canRemove={draft.scopes.length > 0}
              onChange={(next) => onChange({ ...draft, scopes: draft.scopes.map((item) => (item.key === next.key ? next : item)) })}
              onRemove={() => onChange({ ...draft, scopes: draft.scopes.filter((item) => item.key !== scope.key) })} />
          ))}
        </div>
        {incomplete && <p className="mt-1 text-micro text-danger">每个范围都要选到项目；只选了 Agent 的行不会被保存。</p>}
      </div>
      <div>
        <Label>角色（能用的工具）</Label>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Segmented<GuestInviteRole> value={draft.role}
            options={( ["viewer", "runner", "editor"] as const).map((role) => ({ value: role, label: INVITE_ROLE_INFO[role].label }))}
            onChange={(role) => onChange({ ...draft, role })} />
          <span className="text-micro text-ink-500">{INVITE_ROLE_INFO[draft.role].tools}</span>
        </div>
        <p className="mt-1 text-micro text-ink-500">只影响这个人（角色是用户级单值，0073）。</p>
      </div>
      <div>
        <Label>房间（成员关系，与授权分开）</Label>
        {rooms.length === 0
          ? <p className="mt-1 text-micro text-ink-500">还没有房间。在房间列表建一个后，这里就能把人加进去。</p>
          : (
            <div className="mt-1.5 flex flex-wrap gap-1.5" data-testid="guest-user-config-rooms">
              {rooms.map((room) => (
                <ToggleChip key={room.id} pressed={draft.roomIds.includes(room.id)}
                  onChange={() => onChange({ ...draft, roomIds: draft.roomIds.includes(room.id)
                    ? draft.roomIds.filter((id) => id !== room.id)
                    : [...draft.roomIds, room.id] })}>
                  {room.title}
                </ToggleChip>
              ))}
            </div>
          )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
        <Button onClick={onCancel} disabled={saving}>取消</Button>
        <Button variant="primary" type="submit" disabled={!canSave} data-testid="guest-user-config-save">
          {saving ? "保存中…" : "保存"}
        </Button>
      </div>
    </form>
  );
}

/* ── 主分区 ───────────────────────────────────────────────────────── */

export function GuestSection({ agents = [], focusInviteId, focusUserId, onFocusConsumed }: {
  agents?: Array<{ id: string; name: string }>;
  /** 左栏访客组头「设置」的焦点码（0039 · T4c）：邀请码列表到位后展开该码的编辑表单（一次性）。 */
  focusInviteId?: string;
  /** 左栏用户行「去设置」的焦点用户（0041 · B4）：列表到位后展开该用户的配置（一次性）。 */
  focusUserId?: string;
  onFocusConsumed?: () => void;
}) {
  const toast = useToast();
  const [invites, setInvites] = useState<GuestInvite[]>();
  /** 房间多选的选项（0034）：房主自己的房。失败为空数组（多选区显示空，不拦邀请码管理）。 */
  const [roomOptions, setRoomOptions] = useState<Array<{ id: string; title: string }>>([]);
  const [users, setUsers] = useState<GuestOwnerUser[]>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  /** Agent 对外开关（`Record<agentId, enabled>`）。 */
  const [external, setExternal] = useState<Record<string, boolean>>({});
  /** mock 模式且后端没起时，Agent 列表也得有个来源（否则这一屏一个开关都没有）。 */
  const [agentFallback, setAgentFallback] = useState<Array<{ id: string; name: string }>>([]);
  /** 添加用户（0039 · T4b）：内联表单（访客用户卡头部展开）；邀请码下拉取全量码。 */
  const [addUserOpen, setAddUserOpen] = useState(false);
  const [addUserInviteId, setAddUserInviteId] = useState("");
  const [addUsername, setAddUsername] = useState("");
  const [addEmail, setAddEmail] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string>();
  /** 本机局域网地址（复制链接时把 127.0.0.1 换成它，不然访客手机上打不开）。 */
  const [lanList, setLanList] = useState<string[]>([]);
  const [externalBusy, setExternalBusy] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [saving, setSaving] = useState(false);
  const [rowBusy, setRowBusy] = useState<string>();
  const [confirmRevoke, setConfirmRevoke] = useState<string>();
  const [loginCode, setLoginCode] = useState<{ user: GuestUser; code: LoginCode }>();
  /**
   * 用户行配置（0041 · B4 · D2）：一次展开一行；打开快照是脏基线。
   * 保存 = 串行两个 PATCH（scopes → rooms），失败即停、错误条点名哪步（详 02-design §4）。
   */
  const [configUserId, setConfigUserId] = useState<string>();
  const [configBase, setConfigBase] = useState<UserConfigDraft>();
  const [configDraft, setConfigDraft] = useState<UserConfigDraft>();
  const [configSaving, setConfigSaving] = useState(false);
  const [configError, setConfigError] = useState<{ step: "scopes" | "rooms"; message: string }>();
  /**
   * 「应用到用户」（0041 · B4 · D3 拍板**只做覆盖、不改房间**）：挂在某个邀请码上，
   * 用该码的默认授权**整体替换**所选用户的授权与角色（串行逐用户，全量替换幂等，重试安全）。
   */
  const [applyInvite, setApplyInvite] = useState<GuestInvite>();
  const [applySelected, setApplySelected] = useState<string[]>([]);
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyFailures, setApplyFailures] = useState<Array<{ username: string; message: string }>>();
  const [mode, setMode] = useState(guestModeNow());
  const alive = useRef(true);
  useEffect(() => {
    // StrictMode 会「挂载 → 卸载 → 再挂载」：**必须在每次挂载时置回 true**，
    // 否则第一次模拟卸载就把标志永久压成 false，之后所有 `if (!alive.current)` 都直接返回
    // （表现是"永远停在加载中"——2026-12-09 走查实测）。
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [inviteList, userList] = await Promise.all([guestApi.listInvites(), guestApi.listUsers()]);
      if (!alive.current) return;
      setInvites(inviteList);
      setUsers(userList);
      // 房间多选（0034）的选项源：房主自己的房（id/title 就够，不带未读聚合）。
      const rooms = await loadRoomList();
      if (alive.current && rooms.ok) {
        setRoomOptions(rooms.value.map((item) => ({ id: item.room.id, title: item.room.title })));
      } // 失败不拦邀请码管理：多选区显示为空即可
      setMode(guestModeNow());
    } catch (cause) {
      if (alive.current) setError(guestErrorText(cause));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // 焦点码（0039 · T4c）：列表到位 → 展开该码的编辑表单（同"编辑"按钮），一次性（回调清空防粘住）。
  useEffect(() => {
    if (focusInviteId === undefined || invites === undefined) return;
    const invite = invites.find((entry) => entry.id === focusInviteId);
    if (invite !== undefined) setDraft(draftOf(invite));
    onFocusConsumed?.();
  }, [focusInviteId, invites, onFocusConsumed]);

  /** 展开某用户的配置（0041 · B4）：快照即脏基线；换行展开互斥（同一次只开一行）。 */
  const openUserConfig = useCallback((userId: string) => {
    const user = users?.find((entry) => entry.id === userId);
    if (user === undefined) return;
    setConfigUserId(userId);
    setConfigBase(userConfigOf(user));
    setConfigDraft(userConfigOf(user));
    setConfigError(undefined);
  }, [users]);

  const closeUserConfig = useCallback(() => {
    setConfigUserId(undefined);
    setConfigBase(undefined);
    setConfigDraft(undefined);
    setConfigError(undefined);
  }, []);

  // 焦点用户（0041 · B4）：列表到位 → 展开该用户的配置（一次性，回调清空防粘住）。
  useEffect(() => {
    if (focusUserId === undefined || users === undefined) return;
    if (users.some((entry) => entry.id === focusUserId)) openUserConfig(focusUserId);
    onFocusConsumed?.();
  }, [focusUserId, users, openUserConfig, onFocusConsumed]);

  /**
   * 保存用户配置（0041 · B4）：**一个动作、两个请求、串行**——
   * 先授权后房间；失败即停、错误条点名哪步（「三块都未动」vs「授权已生效、房间未动」）；
   * 全量替换天然幂等，重试安全。成功后重拉列表让该行与左栏同源刷新（不整页 reload）。
   */
  const onConfigSubmit = useCallback(async (userId: string, next: UserConfigDraft) => {
    setConfigSaving(true);
    setConfigError(undefined);
    try {
      try {
        await guestApi.updateUserScopes(userId, { scopes: userScopesOfDraft(next), role: next.role });
      } catch (cause) {
        if (alive.current) setConfigError({ step: "scopes", message: guestErrorText(cause) });
        return;
      }
      try {
        await guestApi.updateUserRooms(userId, { rooms: next.roomIds });
      } catch (cause) {
        if (alive.current) setConfigError({ step: "rooms", message: guestErrorText(cause) });
        return;
      }
      toast("已保存");
      closeUserConfig();
      await load();
    } finally {
      if (alive.current) setConfigSaving(false);
    }
  }, [closeUserConfig, load, toast]);

  /**
   * 应用到用户（0041 · B4 · D3：只覆盖授权与角色，**不动房间**——
   * rooms 全量替换会踢人出房、连带历史可见性变化；码上的 rooms 是入场券语义，不是成员事实源）。
   * 串行逐用户；失败不中断后面的用户（幂等，重试安全）；失败名单留在弹窗里。
   */
  const onApplyConfirm = useCallback(async () => {
    const invite = applyInvite;
    if (invite === undefined || applySelected.length === 0) return;
    const role = invite.role ?? "viewer";
    setApplyBusy(true);
    setApplyFailures(undefined);
    const failures: Array<{ username: string; message: string }> = [];
    for (const userId of applySelected) {
      const user = users?.find((entry) => entry.id === userId);
      try {
        await guestApi.updateUserScopes(userId, {
          scopes: invite.allowed.map((scope) => ({ ...scope })),
          role,
        });
      } catch (cause) {
        failures.push({ username: user?.username ?? userId, message: guestErrorText(cause) });
      }
    }
    setApplyBusy(false);
    if (failures.length > 0) {
      setApplyFailures(failures);
      return;
    }
    toast(`已覆盖 ${applySelected.length} 个用户的授权`);
    setApplyInvite(undefined);
    setApplySelected([]);
    await load();
  }, [applyInvite, applySelected, users, load, toast]);

  /*
   * 对外开关：先用 props 里的 cached agents，再读一次真实 `/api/agents`（可能带 `external`）。
   * **只补未知 id**：agents 变化（agents_changed 刷新）时不能用 mock/缺省值覆盖已知的真实状态，
   * 否则"打开开关 → 父层刷新 agents → 回显被打回未开放"（43120 实测）。
   */
  useEffect(() => {
    setExternal((current) => {
      const next = { ...current };
      for (const agent of agents) {
        if (!(agent.id in next)) next[agent.id] = guestMockExternal(agent.id) === true;
      }
      return next;
    });
  }, [agents]);

  useEffect(() => {
    // 拿不到就空数组（复制链接不能用它当门槛）；后端 `/api/lan` 在 0007 里加。
    void guestApi.lanAddresses().then((items) => { if (alive.current) setLanList(items); });
  }, []);

  useEffect(() => {
    void loadScopeAgents().then(
      (items) => {
        if (!alive.current) return;
        setExternal((current) => {
          const next = { ...current };
          for (const item of items) next[item.id] = item.external || guestMockExternal(item.id) === true;
          return next;
        });
      },
      () => {
        // 后端没起：mock 模式给一份演示 Agent，让"建码 → 注册"能走通；真实模式保持空列表并说明。
        if (guestModeNow() === "mock") setAgentFallback(guestMockAgents());
      },
    );
  }, []);

  const agentOptions = useMemo(() => {
    const base = agents.filter((agent) => agent.id !== "");
    if (base.length > 0) return base;
    return agentFallback;
  }, [agents, agentFallback]);
  const enabledAgents = useMemo(
    () => agentOptions.filter((agent) => external[agent.id] === true),
    [agentOptions, external],
  );

  const onToggleAgent = useCallback(async (agentId: string, enabled: boolean) => {
    setExternalBusy(agentId);
    setExternal((current) => ({ ...current, [agentId]: enabled }));
    try {
      const result = await guestApi.setAgentExternal(agentId, enabled);
      // 以**服务端**为准回显（PUT 返回体；再拉一次 `/api/agents` 兜底真实值）。
      setExternal((current) => ({ ...current, [agentId]: result.enabled === true }));
      void loadScopeAgents().then((items) => {
        if (!alive.current) return;
        setExternal((current) => {
          const next = { ...current };
          for (const item of items) next[item.id] = item.external;
          return next;
        });
      }, () => { /* 拉不到就保留 PUT 的结果 */ });
      toast(enabled ? "已开放给访客" : "已关闭对外");
    } catch (cause) {
      setExternal((current) => ({ ...current, [agentId]: !enabled }));
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setExternalBusy(undefined);
    }
  }, [toast]);

  const onCreate = () => setDraft(draftOf(undefined));

  const onSave = useCallback(async (value: Draft) => {
    const allowed: GuestScope[] = value.scopes
      .filter((scope) => scope.agentId !== "" && scope.projectId !== "")
      .map((scope): GuestScope => (scope.taskId === ""
        ? { agentId: scope.agentId, projectId: scope.projectId }
        : {
          agentId: scope.agentId, projectId: scope.projectId,
          ...(scope.featureId !== "" ? { featureId: scope.featureId } : {}),
          taskId: scope.taskId,
        }));
    const input: CreateInviteInput = {
      ...(value.note.trim() !== "" ? { note: value.note.trim() } : {}),
      // 房间（0034 · 0055）：勾选的房随码创建/编辑（后端 mergeRooms 兼容旧 roomId 入参）。
      ...(value.roomIds.length > 0 ? { rooms: value.roomIds.map((roomId) => ({ roomId })) } : {}),
      allowed,
      expiresAt: new Date(Date.now() + value.days * DAY_MS).toISOString(),
      ...(value.maxUses.trim() !== "" ? { maxUses: Number(value.maxUses.trim()) } : {}),
      autoReply: value.autoReply,
      requireApproval: value.requireApproval,
      role: value.role,
    };
    setSaving(true);
    try {
      if (value.id === undefined) await guestApi.createInvite(input);
      else await guestApi.updateInvite(value.id, input);
      toast(value.id === undefined ? "已创建邀请码" : "已保存");
      setDraft(undefined);
      await load();
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setSaving(false);
    }
  }, [load, toast]);

  const onCopy = useCallback(async (invite: GuestInvite) => {
    const link = inviteLink(invite.code, lanList);
    try {
      await copyText(link);
      // 主人要一眼看出复制的是哪个 IP（回环地址别人打不开，这是演示里真踩过的坑）。
      if (isLoopbackOrigin(window.location.origin) && lanList.length === 0) {
        toast(`已复制：${link}（未取到局域网地址，请用本机 IP 手动替换 127.0.0.1）`, "error");
      } else {
        toast(`已复制：${link}`);
      }
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    }
  }, [lanList, toast]);

  const onRotate = useCallback(async (invite: GuestInvite) => {
    setRowBusy(invite.id);
    try {
      const next = await guestApi.rotateInvite(invite.id);
      setInvites((list) => (list ?? []).map((item) => (item.id === next.id ? next : item)));
      toast("已生成新码，旧链接立即失效");
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setRowBusy(undefined);
    }
  }, [toast]);

  const onRevoke = useCallback(async (invite: GuestInvite) => {
    setRowBusy(invite.id);
    try {
      const next = await guestApi.revokeInvite(invite.id);
      setInvites((list) => (list ?? []).map((item) => (item.id === next.id ? next : item)));
      setConfirmRevoke(undefined);
      toast("已撤销：新注册停止，已登录的人不受影响");
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setRowBusy(undefined);
    }
  }, [toast]);

  const onToggleUser = useCallback(async (user: GuestUser) => {
    setRowBusy(user.id);
    try {
      const next = await guestApi.setUserEnabled(user.id, user.status === "disabled");
      // stop/enable 响应不带授权字段（GuestUser）：合并不整体替换，保留本行的 scopes/role/rooms。
      setUsers((list) => (list ?? []).map((item) => (item.id === next.id ? { ...item, ...next } : item)));
      toast(next.status === "disabled" ? "已停用，他的登录立即失效" : "已恢复");
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setRowBusy(undefined);
    }
  }, [toast]);

  const onLoginCode = useCallback(async (user: GuestUser) => {
    setRowBusy(user.id);
    try {
      const code = await guestApi.createLoginCode(user.id);
      setLoginCode({ user, code });
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setRowBusy(undefined);
    }
  }, [toast]);

  const inviteById = useMemo(() => new Map((invites ?? []).map((invite) => [invite.id, invite])), [invites]);

  /**
   * 添加用户（0039 · T4b）：`POST /api/guest/users`（owner 直接建，guestApi.createUser）。
   * 成功 201 → 清表单 + 刷新用户/码计数 + toast「出现在哪个组」；错误行内可读
   * （400 缺字段 / 404 invite_not_found / 409 invite_invalid 撤销·过期·用尽 / 409 user_exists）。
   * 邀请码必选（空不发请求，本地提示）；username/email 必填（空不发）。
   */
  const submitAddUser = async () => {
    if (addBusy) return;
    if (addUserInviteId === "") { setAddError("先选一个邀请码（新用户挂在它下面）"); return; }
    if (addUsername.trim() === "" || addEmail.trim() === "") { setAddError("username 与 email 都必填"); return; }
    setAddBusy(true);
    setAddError(undefined);
    try {
      const user = await guestApi.createUser({ inviteId: addUserInviteId, username: addUsername.trim(), email: addEmail.trim() });
      const invite = inviteById.get(user.inviteId);
      const groupName = invite?.name ?? invite?.note ?? "未命名组";
      setAddUserOpen(false);
      setAddUserInviteId(""); setAddUsername(""); setAddEmail("");
      toast(`已添加 ${user.username}（组：${groupName}）`, "success");
      void load();
    } catch (cause) {
      setAddError(guestErrorText(cause));
    } finally {
      setAddBusy(false);
    }
  };

  return (
    <div data-testid="guest-admin">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-title font-semibold text-ink-900" style={{ letterSpacing: "var(--tracking-title)" }}>对外 · 访客</h2>
          <p className="mt-1 text-meta text-ink-500">
            建一个邀请码，把链接发给对方；他打开 /g/&lt;码&gt; 注册后，就能在你授权的 Agent/项目里对话（能不能改文件由权限决定）。
          </p>
        </div>
        {/*
          * 状态标记**不是按钮**：它只回答"这屏的数据从哪来"。做成按钮会多一个 24px 的伪控件
          * （设置表面的命中区契约是 ≥28，手机 ≥44），而"重新探测"并不是用户日常要做的动作
          * —— 清掉 `lifeos.guest.api` 或刷新即可。状态就只做状态。
          */}
        {mode === "mock" && (
          <span className="shrink-0 rounded-control bg-hover px-2 py-1 text-micro text-ink-700 ring-1 ring-line"
            title="后端接口还没就绪：当前用本地演示数据（契约 §7 的 /api/guest/* 尚未实现）。">
            演示数据
          </span>
        )}
      </div>

      {error !== undefined && (
        <div role="alert" className="mt-4 flex items-start gap-2 rounded-panel bg-danger-soft p-3 text-meta text-danger ring-1 ring-danger/20">
          <AppIcon name="alert" size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
          <Button size="sm" onClick={() => { void load(); }}>重试</Button>
        </div>
      )}

      {loading && invites === undefined ? (
        <div className="mt-4 rounded-panel bg-surface p-4" style={{ boxShadow: "var(--surface-card)" }}>
          <Skeleton rows={4} />
        </div>
      ) : (
        <div className="mt-4 flex flex-col gap-4">
          {/* ① Agent 对外开关 */}
          <section className="rounded-panel bg-surface" style={{ boxShadow: "var(--surface-card)" }} data-testid="guest-agents-card">
            <header className="border-b border-line px-4 py-2.5">
              <h3 className="text-body font-semibold text-ink-900">Agent 对外开关</h3>
              <p className="mt-0.5 text-micro text-ink-500">只有在这里打开的 Agent，才能被邀请码引用。</p>
            </header>
            <div className="flex flex-col gap-1 p-3">
              {agentOptions.length === 0 && (
                <EmptyState title="还没有 Agent" hint="先在左侧建一个 Agent，再回来开放给访客。" />
              )}
              {agentOptions.map((agent) => (
                <div key={agent.id} className="flex min-h-11 items-center gap-3 rounded-control px-1 sm:min-h-9">
                  <span className="min-w-0 flex-1 truncate text-body text-ink-900">{agent.name}</span>
                  <span className="shrink-0 text-micro text-ink-500">{external[agent.id] === true ? "已开放" : "未开放"}</span>
                  <Switch checked={external[agent.id] === true} label={`${agent.name} 对外`}
                    disabled={externalBusy === agent.id}
                    testId={`guest-agent-switch-${agent.id}`}
                    onCheckedChange={(next) => { void onToggleAgent(agent.id, next); }} />
                </div>
              ))}
            </div>
          </section>

          {/* ② 邀请码 */}
          <section className="rounded-panel bg-surface" style={{ boxShadow: "var(--surface-card)" }} data-testid="guest-invites-card">
            <header className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <h3 className="text-body font-semibold text-ink-900">邀请码</h3>
                <p className="mt-0.5 text-micro text-ink-500">轮换会立刻让旧链接失效；撤销只停新注册，已经登录的人不受影响。</p>
              </div>
              <Button variant="primary" size="sm" onClick={onCreate} data-testid="guest-create-invite"
                disabled={enabledAgents.length === 0} title={enabledAgents.length === 0 ? "先打开某个 Agent 的对外开关" : undefined}>
                <AppIcon name="plus" size={14} />创建邀请码
              </Button>
            </header>
            <div className="flex flex-col gap-2 p-3">
              {draft !== undefined && (
                <InviteForm draft={draft} agents={enabledAgents} rooms={roomOptions} saving={saving}
                  onSubmit={(value) => { void onSave(value); }} onCancel={() => setDraft(undefined)} />
              )}
              {invites !== undefined && invites.length === 0 && draft === undefined && (
                <EmptyState
                  icon={<AppIcon name="message-circle" size={22} />}
                  title="还没有邀请码"
                  hint={enabledAgents.length === 0 ? "先在上面打开一个 Agent 的对外开关。" : "创建一个，把链接发给对方。"}
                  action={<Button size="sm" variant="primary" onClick={onCreate} disabled={enabledAgents.length === 0}>创建邀请码</Button>}
                />
              )}
              {(invites ?? []).map((invite) => {
                const state = inviteState(invite);
                const busy = rowBusy === invite.id;
                const confirming = confirmRevoke === invite.id;
                // 房间码（roomId 有值，0033）在管理页只展示（R2-fix-128 · D4）：编辑必 400
                // （房间码无 allowed，PATCH 被后端拦）；轮换/撤销是房间链接变更、且语义与房间
                // 分享卡片相反（卡片=撤旧建新，管理页 rotateInvite=原地换码）——都归卡片一处；
                // 这里只留复制（同一条 /g/<code>）与一行指路，不默默少按钮。
                const isRoom = invite.roomId !== undefined;
                return (
                  <div key={invite.id} className="rounded-control p-2 ring-1 ring-line" data-testid={isRoom ? "guest-invite-room-row" : "guest-invite-row"}>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="min-w-0 truncate font-mono text-body text-ink-900" data-testid="guest-invite-code">{groupCode(invite.code)}</code>
                      {isRoom && (
                        <span className="shrink-0 rounded-control bg-hover px-2 py-1 text-micro text-ink-700 ring-1 ring-line" data-testid="guest-invite-room-tag">房间链接</span>
                      )}
                      <StateBadge tone={state.tone}>{state.label}</StateBadge>
                      {invite.note !== undefined && <span className="min-w-0 truncate text-meta text-ink-700">{invite.note}</span>}
                    </div>
                    <div className="mt-1">
                      <MetaLine items={isRoom ? [
                        invite.revokedAt !== undefined ? `撤销于 ${relativeTime(invite.revokedAt)}` : `到期 ${relativeTime(invite.expiresAt)}`,
                        `已用 ${invite.uses}/${invite.maxUses === undefined ? "不限" : invite.maxUses}`,
                        `${invite.userCount ?? 0} 位访客`,
                        `${invite.sessionCount ?? 0} 条对话`,
                      ] : [
                        `范围：${scopeSummary(invite)}`,
                        // 房间名（0034 · 0055）：码包含的房与 Agent 并列展示；名字用房主自己的房表映射。
                        ...(invite.rooms !== undefined && invite.rooms.length > 0
                          ? [`房间：${invite.rooms.map((room) => roomOptions.find((option) => option.id === room.roomId)?.title ?? room.roomId).join("、")}`]
                          : []),
                        invite.revokedAt !== undefined ? `撤销于 ${relativeTime(invite.revokedAt)}` : `到期 ${relativeTime(invite.expiresAt)}`,
                        `已用 ${invite.uses}/${invite.maxUses === undefined ? "不限" : invite.maxUses}`,
                        `角色：${INVITE_ROLE_INFO[invite.role ?? "viewer"].label}`,
                        `${invite.userCount ?? 0} 位访客`,
                        `${invite.sessionCount ?? 0} 条对话`,
                        invite.autoReply ? "回复直接可见" : "回复需批准",
                        invite.requireApproval ? "注册需批准" : undefined,
                      ]} />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Button size="sm" onClick={() => { void onCopy(invite); }} disabled={busy}>
                        <AppIcon name="copy" size={14} />复制链接
                      </Button>
                      {!isRoom && <Button size="sm" onClick={() => { setDraft(draftOf(invite)); }} disabled={busy}>编辑</Button>}
                      {!isRoom && (
                        <Button size="sm" data-testid={`guest-apply-users-${invite.id}`}
                          onClick={() => { setApplyInvite(invite); setApplySelected([]); setApplyFailures(undefined); }}
                          disabled={busy || invite.revokedAt !== undefined}>
                          <AppIcon name="users" size={14} />应用到用户
                        </Button>
                      )}
                      {!isRoom && (
                        <Button size="sm" onClick={() => { void onRotate(invite); }} disabled={busy || invite.revokedAt !== undefined}>
                          <AppIcon name="refresh" size={14} />轮换
                        </Button>
                      )}
                      {!isRoom && (confirming ? (
                        <>
                          <Button size="sm" variant="danger" onClick={() => { void onRevoke(invite); }} disabled={busy}>确认撤销</Button>
                          <Button size="sm" onClick={() => setConfirmRevoke(undefined)} disabled={busy}>取消</Button>
                        </>
                      ) : (
                        <Button size="sm" variant="ghost-danger" onClick={() => setConfirmRevoke(invite.id)}
                          disabled={busy || invite.revokedAt !== undefined}>
                          <AppIcon name="trash" size={14} />撤销
                        </Button>
                      ))}
                    </div>
                    {isRoom && (
                      <p className="mt-1.5 text-micro text-ink-500">
                        房间链接：在房间列表进房 → 顶栏「分享」里生成、轮换、撤销；这里只展示。
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* ③ 访客用户 */}
          <section className="rounded-panel bg-surface" style={{ boxShadow: "var(--surface-card)" }} data-testid="guest-users-card">
            <header className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <h3 className="text-body font-semibold text-ink-900">访客用户</h3>
                <p className="mt-0.5 text-micro text-ink-500">停用会立刻让他的登录失效；登录码 10 分钟内有效，且只能看一次。</p>
              </div>
              {/* 添加用户（0039 · T4b）：头部动作 → 内联表单展开（与该节行内展开语言一致，不叠 Modal）。 */}
              <Button size="sm" variant="primary" data-testid="guest-add-user" onClick={() => { setAddUserOpen((value) => !value); setAddError(undefined); }}>
                <AppIcon name="plus" size={14} />添加用户
              </Button>
            </header>
            <div className="flex flex-col gap-2 p-3">
              {addUserOpen && (
                <form className="flex flex-col gap-2 rounded-panel bg-sunken p-3 ring-1 ring-line" data-testid="guest-add-user-form"
                  onSubmit={(event) => { event.preventDefault(); void submitAddUser(); }}>
                  <label className="flex flex-col gap-1">
                    <span className="text-micro font-medium text-ink-500">邀请码（必选：新用户挂在它下面）</span>
                    <select value={addUserInviteId} onChange={(event) => setAddUserInviteId(event.currentTarget.value)}
                      data-testid="guest-add-user-invite" className={`${controlClass} h-9`}>
                      <option value="">选一个邀请码…</option>
                      {(invites ?? []).map((invite) => {
                        const stateLabel = invite.revokedAt !== undefined ? "已撤销"
                          : new Date(invite.expiresAt).getTime() < Date.now() ? "已过期"
                          : invite.maxUses !== undefined && invite.uses >= invite.maxUses ? "已用完" : undefined;
                        return (
                          <option key={invite.id} value={invite.id} disabled={stateLabel !== undefined}>
                            {invite.name ?? invite.note ?? groupCode(invite.code)}{stateLabel !== undefined ? `（${stateLabel}）` : ""}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-micro font-medium text-ink-500">用户名</span>
                    <input value={addUsername} onChange={(event) => setAddUsername(event.currentTarget.value)}
                      data-testid="guest-add-user-username" autoComplete="off" className={`${controlClass} h-9`} placeholder="例如：小明" />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-micro font-medium text-ink-500">邮箱</span>
                    <input value={addEmail} onChange={(event) => setAddEmail(event.currentTarget.value)}
                      data-testid="guest-add-user-email" autoComplete="off" className={`${controlClass} h-9`} placeholder="ming@example.com" />
                  </label>
                  {addError !== undefined && (
                    <p className="text-micro text-danger" role="alert" data-testid="guest-add-user-error">{addError}</p>
                  )}
                  <div className="flex items-center justify-end gap-2">
                    <Button size="sm" type="button" onClick={() => { setAddUserOpen(false); setAddError(undefined); }}>取消</Button>
                    <Button size="sm" variant="primary" type="submit" disabled={addBusy} data-testid="guest-add-user-submit">
                      {addBusy ? "添加中…" : "添加"}
                    </Button>
                  </div>
                </form>
              )}
              {loginCode !== undefined && (
                <div className="rounded-control bg-accent-soft p-3 ring-1 ring-accent-line" data-testid="guest-login-code">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-meta text-ink-700">{loginCode.user.username} 的登录码</span>
                    <code className="font-mono text-title font-semibold text-ink-900">{`${loginCode.code.code.slice(0, 3)} ${loginCode.code.code.slice(3)}`}</code>
                    <Button size="sm" onClick={async () => {
                      try { await copyText(loginCode.code.code); toast("登录码已复制"); }
                      catch (cause) { toast(guestErrorText(cause), "error"); }
                    }}><AppIcon name="copy" size={14} />复制</Button>
                    <Button size="sm" onClick={() => setLoginCode(undefined)}>知道了</Button>
                  </div>
                  <p className="mt-1 text-micro text-ink-500">
                    只显示这一次 · {relativeTime(loginCode.code.expiresAt)}过期 · 让对方打开 {inviteLink(inviteById.get(loginCode.user.inviteId)?.code ?? "…", lanList)} 登录
                  </p>
                </div>
              )}
              {users !== undefined && users.length === 0 && (
                <EmptyState icon={<AppIcon name="message-circle" size={22} />} title="还没有访客注册"
                  hint="把邀请码链接发给对方，他注册后就会出现在这里。" />
              )}
              {(users ?? []).map((user) => {
                const state = userState(user.status);
                const busy = rowBusy === user.id;
                const invite = inviteById.get(user.inviteId);
                return (
                  <Fragment key={user.id}>
                    <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 rounded-control p-2 ring-1 ring-line sm:min-h-9"
                      data-testid="guest-user-row">
                      <span className="min-w-0 truncate text-body text-ink-900">{user.username}</span>
                      <span className="min-w-0 truncate text-meta text-ink-700">{user.email}</span>
                      <StateBadge tone={state.tone}>{state.label}</StateBadge>
                      <span className="min-w-0 flex-1 truncate text-micro text-ink-500">
                        {invite?.note ?? invite?.code ?? "—"} · {user.lastSeenAt === undefined ? "还没进来过" : `最近 ${relativeTime(user.lastSeenAt)}`}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <Button size="sm" data-testid={`guest-user-config-open-${user.id}`}
                          onClick={() => (configUserId === user.id ? closeUserConfig() : openUserConfig(user.id))}>
                          <AppIcon name="settings" size={14} />配置
                        </Button>
                        <Button size="sm" data-testid="guest-login-code-generate" onClick={() => { void onLoginCode(user); }} disabled={busy || user.status === "disabled"}>
                          <AppIcon name="history" size={14} />生成登录码
                        </Button>
                        <Button size="sm" variant={user.status === "disabled" ? "secondary" : "ghost-danger"}
                          onClick={() => { void onToggleUser(user); }} disabled={busy}>
                          {user.status === "disabled" ? "恢复" : "停用"}
                        </Button>
                      </span>
                    </div>
                    {configUserId === user.id && configBase !== undefined && configDraft !== undefined && (
                      <UserConfigForm user={user} draft={configDraft} base={configBase}
                        agents={agentOptions} rooms={roomOptions} saving={configSaving}
                        error={configError}
                        onChange={setConfigDraft}
                        onCancel={closeUserConfig}
                        onSubmit={() => { void onConfigSubmit(user.id, configDraft); }} />
                    )}
                  </Fragment>
                );
              })}
            </div>
          </section>

        </div>
      )}

      {/* 应用到用户（0041 · B4 · D3：只覆盖授权与角色，不动房间）。不选人 → 主按钮不可点，不弹空确认。 */}
      {applyInvite !== undefined && (
        <Modal title="把默认授权应用到已有用户"
          subtitle={`用「${applyInvite.name ?? applyInvite.note ?? groupCode(applyInvite.code)}」的默认授权覆盖所选用户`}
          onClose={() => { if (!applyBusy) setApplyInvite(undefined); }}
          footer={
            <>
              <Button onClick={() => setApplyInvite(undefined)} disabled={applyBusy}>取消</Button>
              <Button variant="primary" onClick={() => { void onApplyConfirm(); }}
                disabled={applyBusy || applySelected.length === 0} data-testid="guest-apply-confirm">
                {applyBusy ? "应用中…" : `覆盖 ${applySelected.length} 个用户`}
              </Button>
            </>
          }>
          <div className="flex flex-col gap-3">
            <p className="text-micro text-ink-700" data-testid="guest-apply-note">
              将把所选用户现有的授权<strong>整体替换</strong>为该码的默认值（角色同改）；
              <strong>不会改动他们的房间</strong>。只做覆盖、不做合并。
            </p>
            {applyFailures !== undefined && applyFailures.length > 0 && (
              <div className="rounded-control bg-danger-soft p-2 ring-1 ring-danger/20" data-testid="guest-apply-failures">
                <p className="text-micro font-medium text-danger">这些用户没有覆盖成功（其他用户已生效；重试安全）：</p>
                {applyFailures.map((failure) => (
                  <p key={failure.username} className="text-micro text-ink-700">{failure.username}：{failure.message}</p>
                ))}
              </div>
            )}
            {(users ?? []).length === 0
              ? <EmptyState title="还没有访客用户" hint="先邀请注册，再回来把默认授权发给他们。" />
              : (
                <div className="flex flex-col gap-1" data-testid="guest-apply-user-list">
                  {(users ?? []).map((user) => {
                    const checked = applySelected.includes(user.id);
                    return (
                      <label key={user.id}
                        className="flex min-h-11 items-center gap-2.5 rounded-control px-2 py-1.5 ring-1 ring-line sm:min-h-9">
                        <input type="checkbox" checked={checked}
                          data-testid={`guest-apply-user-${user.id}`}
                          onChange={() => setApplySelected((current) => current.includes(user.id)
                            ? current.filter((id) => id !== user.id)
                            : [...current, user.id])} />
                        <span className="min-w-0 flex-1 truncate text-body text-ink-900">{user.username}</span>
                        <span className="min-w-0 truncate text-micro text-ink-500">{user.email}</span>
                        <StateBadge tone={userState(user.status).tone}>{userState(user.status).label}</StateBadge>
                      </label>
                    );
                  })}
                </div>
              )}
          </div>
        </Modal>
      )}
    </div>
  );
}
