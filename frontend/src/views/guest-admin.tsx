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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../api/clipboard";
import {
  EXPIRY_CHOICES, INVITE_ROLE_INFO, guestApi, guestErrorText, guestModeNow, groupCode, inviteLink, isLoopbackOrigin,
  loadScopeAgents, loadScopeProjects, loadScopeTasks,
  type CreateInviteInput, type GuestInvite, type GuestInviteRole, type GuestScope, type GuestUser,
  type LoginCode, type ScopeOptionProject, type ScopeOptionTask,
} from "../api/guest";
import { guestMockAgents, guestMockExternal, guestMockScopeProjects, guestMockScopeTasks } from "../api/guest-mock";
import { readGuestNames } from "../api/guest-names";
import { loadRoomList } from "../api/rooms";
import { relativeTime } from "../api/relative-time";
import { AppIcon } from "../design/icons";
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
 * 邀请码范围的摘要（"这个人能看到什么"）——列表里必须能一眼看出来，
 * 否则主人得逐个点开编辑才知道自己授权了什么。名字用本机缓存；没有就显示 id（不猜）。
 */
function scopeSummary(invite: GuestInvite): string {
  const names = readGuestNames();
  const label = (scope: GuestScope) => [scope.agentId, scope.projectId, scope.taskId]
    .filter((id): id is string => id !== undefined)
    .map((id) => names[id] ?? id)
    .join(" · ");
  if (invite.allowed.length === 0) return "没有范围";
  if (invite.allowed.length === 1) {
    const only = invite.allowed[0];
    return only === undefined ? "没有范围" : label(only);
  }
  const first = invite.allowed[0];
  return `${invite.allowed.length} 个范围（${first === undefined ? "" : label(first)} 等）`;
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
      <Field label="备注（只给自己看）">
        <input className={`${controlClass} h-11 sm:h-9`} name="guest-note" autoComplete="off" maxLength={80}
          placeholder="例如：小明（前端组）" value={state.note}
          onChange={(event) => patch({ note: event.currentTarget.value })} />
      </Field>

      {rooms.length > 0 && (
        <Field label="房间（可多选；访客注册后自动入房）">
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
        <Label>角色（访客能用的工具）</Label>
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
          <Label>访客能看到什么（范围）</Label>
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

/* ── 主分区 ───────────────────────────────────────────────────────── */

export function GuestSection({ agents = [], focusInviteId, onFocusConsumed }: {
  agents?: Array<{ id: string; name: string }>;
  /** 左栏访客组头「设置」的焦点码（0039 · T4c）：邀请码列表到位后展开该码的编辑表单（一次性）。 */
  focusInviteId?: string;
  onFocusConsumed?: () => void;
}) {
  const toast = useToast();
  const [invites, setInvites] = useState<GuestInvite[]>();
  /** 房间多选的选项（0034）：房主自己的房。失败为空数组（多选区显示空，不拦邀请码管理）。 */
  const [roomOptions, setRoomOptions] = useState<Array<{ id: string; title: string }>>([]);
  const [users, setUsers] = useState<GuestUser[]>();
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
      setUsers((list) => (list ?? []).map((item) => (item.id === next.id ? next : item)));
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
                  <div key={user.id} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 rounded-control p-2 ring-1 ring-line sm:min-h-9"
                    data-testid="guest-user-row">
                    <span className="min-w-0 truncate text-body text-ink-900">{user.username}</span>
                    <span className="min-w-0 truncate text-meta text-ink-700">{user.email}</span>
                    <StateBadge tone={state.tone}>{state.label}</StateBadge>
                    <span className="min-w-0 flex-1 truncate text-micro text-ink-500">
                      {invite?.note ?? invite?.code ?? "—"} · {user.lastSeenAt === undefined ? "还没进来过" : `最近 ${relativeTime(user.lastSeenAt)}`}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <Button size="sm" data-testid="guest-login-code-generate" onClick={() => { void onLoginCode(user); }} disabled={busy || user.status === "disabled"}>
                        <AppIcon name="history" size={14} />生成登录码
                      </Button>
                      <Button size="sm" variant={user.status === "disabled" ? "secondary" : "ghost-danger"}
                        onClick={() => { void onToggleUser(user); }} disabled={busy}>
                        {user.status === "disabled" ? "恢复" : "停用"}
                      </Button>
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

        </div>
      )}
    </div>
  );
}
