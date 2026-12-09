/**
 * 访客入口 `/g/:code`（场景一 M1，访客侧）。
 *
 * ## 这一屏是什么
 *
 * 主人把邀请码链接发给一个人；他在这里**注册 / 登录**，然后只看到"主人允许他看的
 * Agent 与项目"，别的什么都没有：没有侧栏、没有设置、没有其他项目、没有其他访客。
 * （契约 §9：邀请码无效要有说明；未注册填用户名+邮箱；已注册再加一次性登录码；
 *   登录后只看 allowed 范围；等待/停用各有说明。）
 *
 * ## 定位：独立入口，不是主人应用的子页
 *
 * `App.tsx` 在路径命中 `/g/` 时**直接渲染本组件**，不启动主人应用
 * （不连事件通道、不拉 agents 列表）。这样访客拿到的 DOM 里根本不存在主人侧的节点，
 * 不是"藏起来"。（参考 LobeChat 的 `spa-share` 路由：分享/访客页单独渲染。）
 *
 * ## 四态（`frontend-spec.md` §5/§8）
 *
 * | 态 | 界面 |
 * |---|---|
 * | 加载 | 居中 Spinner +「正在确认邀请码…」 |
 * | 无效码 | 「这个链接不可用」+ 找邀请人要新链接（不区分无效/过期/撤销） |
 * | 表单 | 注册 / 登录两个 tab；行内错误带恢复动作（去登录 / 重试） |
 * | 首页 | 可访问范围 + 对话空态（M2）+ 资料改邮箱 + 登出 |
 * | 等待/停用 | 各自一屏，给"下一步"（重新检查 / 联系邀请人） |
 *
 * ## 只读
 *
 * M1 没有会话与发送（契约 §10 M2/M3）。这里**不画假输入框**：空态写清"下一阶段开放"，
 * 而不是放一个点了没反应的发送钮（规范 §5：反馈必须真实）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  emailProblem, guestAuth, guestErrorCode, guestErrorText, guestModeNow, isEmail,
  oneTimeCodeProblem, usernameProblem,
  type GuestMe, type GuestScopeView, type GuestSessionRow,
} from "../api/guest";
import { AppIcon } from "../design/icons";
import { Button, EmptyState, Field, Skeleton, Spinner, Tabs, controlClass } from "../design/ui";
import { useToast } from "../design/toast";

type Phase = "loading" | "invalid" | "form" | "pending" | "disabled" | "home";
type Tab = "register" | "login";

/** 一屏的居中容器（登录/说明卡）；`max-w-bubble` = min(90%, 56ch)。 */
function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh w-full items-center justify-center bg-sunken px-4 py-10">
      <div className="w-full max-w-bubble rounded-panel bg-surface p-5 ring-1 ring-line" style={{ boxShadow: "var(--surface-card)" }}>
        {children}
      </div>
    </main>
  );
}

export default function GuestPortal({ code }: { code: string }) {
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>("loading");
  const [tab, setTab] = useState<Tab>("register");
  const [me, setMe] = useState<GuestMe>();
  const [scopes, setScopes] = useState<GuestScopeView[]>();
  const [sessions, setSessions] = useState<GuestSessionRow[]>();
  const [error, setError] = useState<string>();
  const [errorCode, setErrorCode] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [loginCode, setLoginCode] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  const [draftEmail, setDraftEmail] = useState("");
  const [mock, setMock] = useState(guestModeNow() === "mock");
  const alive = useRef(true);
  useEffect(() => {
    // StrictMode 会「挂载 → 卸载 → 再挂载」：**必须在每次挂载时置回 true**，
    // 否则第一次模拟卸载就把标志永久压成 false，之后所有 `if (!alive.current)` 都直接返回
    // （表现是"永远停在加载中"——2026-12-09 走查实测）。
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    document.title = "Life OS · 访客";
  }, []);

  const loadScopes = useCallback(async () => {
    /*
     * 两个请求各自结算（`allSettled`）：
     * - `scopes` 失败 = 访客真的看不到自己能去哪 → 报错（这是身份/授权问题）；
     * - `sessions` 失败 = **M2a 的预期缺口**（2026-12-09 实测真后端还没有这个端点，404 纯文本），
     *   只把「对话」卡显示成空态，不能拖垮范围显示、也不能给访客弹一个他看不懂的错误。
     */
    const [scopeResult, sessionResult] = await Promise.allSettled([guestAuth.scopes(), guestAuth.sessions()]);
    if (!alive.current) return;
    if (scopeResult.status === "fulfilled") setScopes(scopeResult.value);
    else setError(guestErrorText(scopeResult.reason));
    setSessions(sessionResult.status === "fulfilled" ? sessionResult.value : []);
  }, []);

  /** 决定落在哪一屏：已登录 → 首页/等待/停用；未登录 → 表单；码不可用 → 说明。 */
  const resolve = useCallback(async () => {
    setPhase("loading");
    setError(undefined);
    setErrorCode(undefined);
    try {
      const profile = await guestAuth.me();
      if (!alive.current) return;
      setMock(guestModeNow() === "mock");
      setMe(profile);
      setDraftEmail(profile.user.email);
      if (profile.user.status === "pending") { setPhase("pending"); return; }
      setPhase("home");
      await loadScopes();
    } catch (cause) {
      if (!alive.current) return;
      setMock(guestModeNow() === "mock");
      const status = guestErrorCode(cause);
      if (status === "user_disabled") { setPhase("disabled"); return; }
      // 没登录（401）：先确认码本身是否可用，再决定是"表单"还是"链接不可用"。
      try {
        const info = await guestAuth.invite(code);
        if (!alive.current) return;
        setPhase("form");
      } catch (inviteCause) {
        if (!alive.current) return;
        if (guestErrorCode(inviteCause) === "invite_invalid") setPhase("invalid");
        else { setPhase("form"); setError(guestErrorText(inviteCause)); }
      }
    }
  }, [code, loadScopes]);

  useEffect(() => { void resolve(); }, [resolve]);

  const submit = useCallback(async () => {
    setError(undefined);
    setErrorCode(undefined);
    if (tab === "register") {
      const nameProblem = usernameProblem(username);
      const mailProblem = emailProblem(email);
      if (nameProblem !== undefined) { setError(nameProblem); return; }
      if (mailProblem !== undefined) { setError(mailProblem); return; }
    } else {
      const nameProblem = usernameProblem(username);
      const mailProblem = emailProblem(email);
      const codeProblem = oneTimeCodeProblem(loginCode);
      if (nameProblem !== undefined) { setError(nameProblem); return; }
      if (mailProblem !== undefined) { setError(mailProblem); return; }
      if (codeProblem !== undefined) { setError(codeProblem); return; }
    }
    setBusy(true);
    try {
      const profile = tab === "register"
        ? await guestAuth.register(code, username, email)
        : await guestAuth.login(code, username, email, loginCode);
      if (!alive.current) return;
      setMe(profile);
      setDraftEmail(profile.user.email);
      setLoginCode("");
      if (profile.user.status === "pending") { setPhase("pending"); return; }
      setPhase("home");
      await loadScopes();
    } catch (cause) {
      if (!alive.current) return;
      // 账号被停用不是"填错了"：直接落到停用说明屏，而不是让他在表单上反复试。
      if (guestErrorCode(cause) === "user_disabled") { setPhase("disabled"); return; }
      setError(guestErrorText(cause));
      setErrorCode(guestErrorCode(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [code, email, loadScopes, loginCode, tab, username]);

  const logout = useCallback(async () => {
    setBusy(true);
    try {
      await guestAuth.logout();
      if (!alive.current) return;
      setMe(undefined);
      setScopes(undefined);
      setSessions(undefined);
      setProfileOpen(false);
      setTab("login");
      await resolve();
      toast("已登出");
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [resolve, toast]);

  const saveEmail = useCallback(async () => {
    const problem = emailProblem(draftEmail);
    if (problem !== undefined) { setError(problem); return; }
    if (isEmail(draftEmail) && draftEmail.trim().toLowerCase() === me?.user.email.toLowerCase()) {
      setProfileOpen(false);
      return;
    }
    setBusy(true);
    try {
      const profile = await guestAuth.updateEmail(draftEmail);
      if (!alive.current) return;
      setMe(profile);
      setError(undefined);
      setProfileOpen(false);
      toast("邮箱已更新，下次登录用它");
    } catch (cause) {
      if (alive.current) setError(guestErrorText(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [draftEmail, me, toast]);

  /* ── 加载 ── */
  if (phase === "loading") {
    return (
      <Centered>
        <div role="status" className="flex items-center gap-2 text-meta text-ink-500">
          <Spinner size={14} />正在确认邀请码…
        </div>
      </Centered>
    );
  }

  /* ── 链接不可用 ── */
  if (phase === "invalid") {
    return (
      <Centered>
        <div data-testid="guest-invalid" className="flex flex-col gap-2">
          <h1 className="text-title font-semibold text-ink-900">这个链接不可用</h1>
          <p className="text-meta text-ink-700">
            邀请码可能已经过期、被撤销，或者链接复制时少了几位。
            向邀请你的人要一个新链接，就能继续。
          </p>
          <div className="mt-2">
            <Button onClick={() => { void resolve(); }}>重新检查</Button>
          </div>
        </div>
      </Centered>
    );
  }

  /* ── 等待批准 ── */
  if (phase === "pending") {
    return (
      <Centered>
        <div data-testid="guest-pending" className="flex flex-col gap-2">
          <h1 className="text-title font-semibold text-ink-900">等待主人批准</h1>
          <p className="text-meta text-ink-700">
            你已经注册成功了{me === undefined ? "" : `（${me.user.username}）`}。
            主人批准后就能进来；这一步通常很快。
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="primary" onClick={() => { void resolve(); }}>重新检查</Button>
            <Button onClick={() => { void logout(); }} disabled={busy}>换个账号</Button>
          </div>
        </div>
      </Centered>
    );
  }

  /* ── 已停用 ── */
  if (phase === "disabled") {
    return (
      <Centered>
        <div data-testid="guest-disabled" className="flex flex-col gap-2">
          <h1 className="text-title font-semibold text-ink-900">账号已停用</h1>
          <p className="text-meta text-ink-700">邀请你的人停用了这个账号。需要继续使用时，请联系他恢复。</p>
        </div>
      </Centered>
    );
  }

  /* ── 表单 ── */
  if (phase === "form") {
    const loginTab = tab === "login";
    return (
      <main className="flex min-h-dvh w-full flex-col items-center justify-center bg-sunken px-4 py-10">
        <div className="w-full max-w-bubble rounded-panel bg-surface p-5 ring-1 ring-line" style={{ boxShadow: "var(--surface-card)" }}>
          <header className="mb-4">
            <p className="text-micro text-ink-500">Life OS · 访客</p>
            {/*
              * 标题刻意**不用**邀请码备注：那是主人的私人备注（契约 §1「主人备注」），
              * 拿它当访客看到的页面标题既泄露主人的说法，也会让访客莫名其妙。
              */}
            <h1 className="mt-1 text-title font-semibold text-ink-900">进入对话空间</h1>
            <p className="mt-1 text-meta text-ink-500">
              {loginTab ? "用注册时的用户名和邮箱，加上主人给的登录码。" : "第一次来：填用户名和邮箱就能进。"}
            </p>
          </header>

          <Tabs<Tab> value={tab} options={[{ value: "register", label: "注册" }, { value: "login", label: "登录" }]}
            onChange={(next) => { setTab(next); setError(undefined); setErrorCode(undefined); }}
            label="注册或登录" idPrefix="guest-auth" block />

          {/* `Tabs` 会写 `aria-controls=<idPrefix>-panel-<value>`：面板必须真的存在（APG 的 tab/tabpanel 成对）。 */}
          <div role="tabpanel" id={`guest-auth-panel-${tab}`} aria-labelledby={`guest-auth-tab-${tab}`}>
            <form className="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
              <Field label="用户名">
                <input className={`${controlClass} h-11 sm:h-9`} name="username" autoComplete="username" maxLength={32}
                  data-testid="guest-username" value={username}
                  onChange={(event) => setUsername(event.currentTarget.value)} />
              </Field>
              <Field label="邮箱" hint="只有邀请你的人能看到。">
                <input className={`${controlClass} h-11 sm:h-9`} name="email" type="email" inputMode="email"
                  autoComplete="email" data-testid="guest-email" value={email}
                  onChange={(event) => setEmail(event.currentTarget.value)} />
              </Field>
              {loginTab && (
                <Field label="一次性登录码" hint="主人给你的 6 位数字；10 分钟内有效，且只能用一次。">
                  <input className={`${controlClass} h-11 font-mono tracking-widest sm:h-9`} name="one-time-code"
                    inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000"
                    data-testid="guest-login-code" value={loginCode}
                    onChange={(event) => setLoginCode(event.currentTarget.value.replace(/[^\d]/g, ""))} />
                </Field>
              )}

              {error !== undefined && (
                <div role="alert" data-testid="guest-error"
                  className="flex items-start gap-2 rounded-control bg-danger-soft p-2.5 text-meta text-danger ring-1 ring-danger/20">
                  <AppIcon name="alert" size={16} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
                  {errorCode === "user_exists" && tab === "register" && (
                    <Button size="sm" onClick={() => { setTab("login"); setError(undefined); }}>去登录</Button>
                  )}
                  {errorCode === "rate_limited" && (
                    <Button size="sm" onClick={() => { void submit(); }} disabled={busy}>重试</Button>
                  )}
                </div>
              )}

              <Button variant="primary" type="submit" className="w-full" disabled={busy} data-testid="guest-submit">
                {busy ? (loginTab ? "登录中…" : "进入中…") : (loginTab ? "登录" : "进入")}
              </Button>
              {!loginTab && (
                <p className="text-micro text-ink-500">
                  已经注册过？切到「登录」——主人可以给你一个一次性登录码（换设备时用）。
                </p>
              )}
            </form>
          </div>
        </div>
        <p className="mt-3 flex items-center gap-2 text-micro text-ink-500">
          <AppIcon name="info" size={12} />
          只读访问 · 由 Life OS 提供
          {mock && <span className="rounded-control bg-hover px-1.5 py-0.5 text-micro text-ink-700 ring-1 ring-line">演示数据</span>}
        </p>
      </main>
    );
  }

  /* ── 首页 ── */
  const status = me?.user.status;
  return (
    <div className="min-h-dvh w-full bg-sunken" data-testid="guest-home">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex w-full max-w-settings items-center gap-2 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-micro text-ink-500">Life OS · 访客</p>
            <h1 className="truncate text-title font-semibold text-ink-900">{me?.user.username ?? "访客"}</h1>
          </div>
          <Button size="sm" onClick={() => setProfileOpen((open) => !open)} aria-expanded={profileOpen} data-testid="guest-profile-toggle">
            资料
          </Button>
          <Button size="sm" onClick={() => { void logout(); }} disabled={busy}>登出</Button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-settings flex-col gap-4 px-4 py-5">
        {error !== undefined && (
          <div role="alert" className="flex items-start gap-2 rounded-panel bg-danger-soft p-3 text-meta text-danger ring-1 ring-danger/20">
            <AppIcon name="alert" size={16} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
          </div>
        )}

        {profileOpen && (
          <section className="rounded-panel bg-surface p-4" style={{ boxShadow: "var(--surface-card)" }} data-testid="guest-profile">
            <h2 className="text-body font-semibold text-ink-900">资料</h2>
            <p className="mt-0.5 text-micro text-ink-500">
              邮箱用于换设备时登录；改成新的之后，登录也用新邮箱。
            </p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <Field label="邮箱">
                  <input className={`${controlClass} h-11 sm:h-9`} name="profile-email" type="email" inputMode="email"
                    autoComplete="email" value={draftEmail} data-testid="guest-profile-email"
                    onChange={(event) => setDraftEmail(event.currentTarget.value)} />
                </Field>
              </div>
              <Button variant="primary" onClick={() => { void saveEmail(); }} disabled={busy || draftEmail === me?.user.email}>
                保存
              </Button>
            </div>
            <p className="mt-2 text-micro text-ink-500">
              {status === "pending" ? "账号还在等主人批准。" : "账号状态：正常"}
            </p>
          </section>
        )}

        <section className="rounded-panel bg-surface p-4" style={{ boxShadow: "var(--surface-card)" }} data-testid="guest-scopes">
          <h2 className="text-body font-semibold text-ink-900">你可以访问</h2>
          <p className="mt-0.5 text-micro text-ink-500">主人开放给你的范围；这里没有列出的都看不到。</p>
          <div className="mt-3 flex flex-col gap-1">
            {scopes === undefined && <Skeleton rows={2} />}
            {scopes !== undefined && scopes.length === 0 && (
              <p className="text-meta text-ink-500">主人还没有给你开放任何范围，问他要一个邀请码链接。</p>
            )}
            {(scopes ?? []).map((scope) => (
              <div key={`${scope.agentId}/${scope.projectId}/${scope.taskId ?? ""}`}
                className="flex min-h-11 items-center gap-2 rounded-control px-1 sm:min-h-9" data-testid="guest-scope-item">
                <AppIcon name="message-circle" size={16} className="shrink-0 text-ink-500" />
                <span className="min-w-0 flex-1 truncate text-body text-ink-900">
                  {scope.label ?? `${scope.agentId} · ${scope.projectId}`}
                </span>
                <span className="shrink-0 text-micro text-ink-500">只读</span>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-panel bg-surface p-4" style={{ boxShadow: "var(--surface-card)" }} data-testid="guest-sessions">
          <h2 className="text-body font-semibold text-ink-900">对话</h2>
          <p className="mt-0.5 text-micro text-ink-500">你自己开过的对话会出现在这里，主人看不到别人的。</p>
          <div className="mt-2">
            {sessions === undefined
              ? <Skeleton rows={2} />
              : sessions.length === 0
                ? (
                  <EmptyState
                    icon={<AppIcon name="message-circle" size={22} />}
                    title="还没有对话"
                    hint="对话能力在下一阶段开放：到那时你可以在这里向 Agent 提问，回复会先经过主人。"
                  />
                )
                : sessions.map((session) => (
                  <div key={session.sessionId} className="flex min-h-11 items-center gap-2 rounded-control px-1 sm:min-h-9">
                    <span className="min-w-0 flex-1 truncate text-body text-ink-900">{session.title ?? session.sessionId}</span>
                  </div>
                ))}
          </div>
        </section>

        <p className="flex items-center gap-2 px-1 text-micro text-ink-500">
          <AppIcon name="info" size={12} />
          只读访问 · 由 Life OS 提供
          {mock && <span className="rounded-control bg-hover px-1.5 py-0.5 text-micro text-ink-700 ring-1 ring-line">演示数据</span>}
        </p>
      </main>
    </div>
  );
}
