/**
 * 访客入口 `/g/<code>`（**只保留入口态**，Demo1 P3/B4）。
 *
 * 登录成功后不再渲染门户自己的首页/对话/资料——那套已被主人同构的 App 壳取代（B1–B3）：
 * 这里只回答四件事：码能不能用、注册、登录、以及"等批准 / 已停用"两种入口结局。
 * 进入壳的跳转由 `notifyEntered()`（onEntered + 同 URL 重载）完成。
 *
 * 设计依据：`0003/25-single-shell-design.md` §5（B4 删旧门户登录后页面）、`32-demo1-plan-and-dispatch.md` §7。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { type GuestInvitePublic,
  emailProblem, guestAuth, guestErrorCode, guestErrorText, guestModeNow, isEmail,
  oneTimeCodeProblem, usernameProblem,
  type GuestMe,
} from "../api/guest";
import { AppIcon } from "../design/icons";
import { Button, Field, Spinner, Tabs, controlClass } from "../design/ui";
import { useToast } from "../design/toast";

type Phase = "loading" | "invalid" | "form" | "pending" | "disabled" | "entering" | "join";
type Tab = "register" | "login";

/** 一屏的居中容器（入口卡）；`max-w-bubble` = min(90%, 56ch)。 */
function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh w-full items-center justify-center bg-sunken px-4 py-10">
      <div className="w-full max-w-bubble rounded-panel bg-surface p-5 ring-1 ring-line" style={{ boxShadow: "var(--surface-card)" }}>
        {children}
      </div>
    </main>
  );
}

export default function GuestPortal({ code, onEntered }: {
  code: string;
  /**
   * 注册/登录成功后的回调：App 的 principal 只在挂载时解析一次，入口页内部成功后必须让它重新解析。
   * 实测真实链路下单页重解析不可靠，所以随后还会**同 URL 重载一次**（演示优先的兜底）。
   */
  onEntered?: () => void;
}) {
  const toast = useToast();
  const entered = useRef(false);
  const notifyEntered = () => {
    if (entered.current) return;
    entered.current = true;
    onEntered?.();
    window.location.replace(window.location.href);
  };

  const [phase, setPhase] = useState<Phase>("loading");
  /** 探测结果（0034）：落地页清单与加入判据都读它（rooms/agents/alreadyMember）。 */
  const [invitePublic, setInvitePublic] = useState<GuestInvitePublic>();
  const [tab, setTab] = useState<Tab>("register");
  const [me, setMe] = useState<GuestMe>();
  const [error, setError] = useState<string>();
  const [errorCode, setErrorCode] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [loginCode, setLoginCode] = useState("");
  const [mock, setMock] = useState(guestModeNow() === "mock");
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    document.title = "Life OS · 访客";
  }, []);

  /** 决定落在哪一屏：已登录 → 交给 App 壳；未登录 → 表单；码不可用 → 说明。 */
  const resolve = useCallback(async () => {
    setPhase("loading");
    setError(undefined);
    setErrorCode(undefined);
    try {
      const profile = await guestAuth.me();
      if (!alive.current) return;
      setMock(guestModeNow() === "mock");
      setMe(profile);
      if (profile.user.status === "pending") { setPhase("pending"); return; }
      // 已登录 → 带 cookie 探测（0057）：码里有我没加入的房间 → 先给「加入」确认，不许静默入房（Q2）。
      try {
        const probe = await guestAuth.invite(code);
        if (!alive.current) return;
        setInvitePublic(probe);
        if (probe.alreadyMember !== true && (probe.rooms?.length ?? 0) > 0) { setPhase("join"); return; }
      } catch { /* 探测失败不拦登录态：按原路径进壳（rooms 归档等极端场景，壳内仍有列表） */ }
      setPhase("entering");
      notifyEntered();
    } catch (cause) {
      if (!alive.current) return;
      setMock(guestModeNow() === "mock");
      if (guestErrorCode(cause) === "user_disabled") { setPhase("disabled"); return; }
      try {
        const probe = await guestAuth.invite(code);
        if (!alive.current) return;
        setInvitePublic(probe);
        setPhase("form");
      } catch (inviteCause) {
        if (!alive.current) return;
        if (guestErrorCode(inviteCause) === "invite_invalid") setPhase("invalid");
        else { setPhase("form"); setError(guestErrorText(inviteCause)); }
      }
    }
  }, [code]);

  useEffect(() => { void resolve(); }, [resolve]);

  const submit = useCallback(async () => {
    setError(undefined);
    setErrorCode(undefined);
    const nameProblem = usernameProblem(username);
    const mailProblem = emailProblem(email);
    if (nameProblem !== undefined) { setError(nameProblem); return; }
    if (mailProblem !== undefined) { setError(mailProblem); return; }
    if (tab === "login") {
      const codeProblem = oneTimeCodeProblem(loginCode);
      if (codeProblem !== undefined) { setError(codeProblem); return; }
    }
    setBusy(true);
    try {
      const profile = tab === "register"
        ? await guestAuth.register(code, username, email)
        : await guestAuth.login(code, username, email, loginCode);
      if (!alive.current) return;
      setMe(profile);
      setLoginCode("");
      if (profile.user.status === "pending") { setPhase("pending"); return; }
      setPhase("entering");
      notifyEntered();
    } catch (cause) {
      if (!alive.current) return;
      // 账号被停用不是"填错了"：直接落到停用说明屏，而不是让他在表单上反复试。
      if (guestErrorCode(cause) === "user_disabled") { setPhase("disabled"); return; }
      setError(guestErrorText(cause));
      setErrorCode(guestErrorCode(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [code, email, loginCode, tab, username]);

  /** 已登录补加入（0057 · 0034）：POST /join 后重载身份进壳（与注册/登录同一出口）。 */
  const join = useCallback(async () => {
    setError(undefined);
    setBusy(true);
    try {
      await guestAuth.join(code);
      if (!alive.current) return;
      setPhase("entering");
      notifyEntered();
    } catch (cause) {
      if (!alive.current) return;
      if (guestErrorCode(cause) === "user_disabled") { setPhase("disabled"); return; }
      setError(guestErrorText(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [code]);

  const logout = useCallback(async () => {
    setBusy(true);
    try {
      await guestAuth.logout();
      if (!alive.current) return;
      setMe(undefined);
      setTab("login");
      toast("已登出");
      await resolve();
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [resolve, toast]);

  if (phase === "loading" || phase === "entering") {
    return (
      <Centered>
        <div role="status" className="flex items-center gap-2 text-meta text-ink-500">
          <Spinner size={14} />{phase === "loading" ? "正在确认邀请码…" : "正在进入…"}
        </div>
      </Centered>
    );
  }

  if (phase === "invalid") {
    return (
      <Centered>
        <div data-testid="guest-invalid" className="flex flex-col gap-2">
          <h1 className="text-title font-semibold text-ink-900">这个链接不可用</h1>
          <p className="text-meta text-ink-700">
            邀请码可能已经过期、被撤销，或者链接复制时少了几位。向邀请你的人要一个新链接，就能继续。
          </p>
          <div className="mt-2"><Button onClick={() => { void resolve(); }}>重新检查</Button></div>
        </div>
      </Centered>
    );
  }

  if (phase === "join") {
    // 已登录但码里还有没加入的房间（0034 · 0057）：列出来让访客确认，**不许静默入房**（Q2）。
    const rooms = invitePublic?.rooms ?? [];
    const roomNames = rooms.map((room) => room.title).join("、");
    const agents = invitePublic?.agents ?? [];
    return (
      <Centered>
        <div data-testid="guest-join" className="flex flex-col gap-2">
          <h1 className="text-title font-semibold text-ink-900">加入房间</h1>
          <p className="text-meta text-ink-700" data-testid="guest-join-hint">
            你已登录为 {me?.user.username ?? "访客"}。这个邀请码还可以加入：{roomNames === "" ? "（房间列表为空）" : roomNames}
          </p>
          {agents.length > 0 && (
            <p className="text-meta text-ink-500">加入后可与这些 Agent 对话：{agents.map((agent) => agent.name).join("、")}</p>
          )}
          {error !== undefined && (
            <div role="alert" data-testid="guest-join-error"
              className="flex items-start gap-2 rounded-control bg-danger-soft p-2.5 text-meta text-danger ring-1 ring-danger/20">
              <AppIcon name="alert" size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
            </div>
          )}
          <div className="mt-2 flex items-center gap-2">
            <Button variant="primary" data-testid="guest-join-confirm" onClick={() => { void join(); }} disabled={busy}>
              {busy ? "正在加入…" : "加入"}
            </Button>
            <Button onClick={() => { void logout(); }} disabled={busy}>换个账号</Button>
          </div>
        </div>
      </Centered>
    );
  }

  if (phase === "pending") {
    return (
      <Centered>
        <div data-testid="guest-pending" className="flex flex-col gap-2">
          <h1 className="text-title font-semibold text-ink-900">等待主人批准</h1>
          <p className="text-meta text-ink-700">
            你已经注册成功了{me === undefined ? "" : `（${me.user.username}）`}。主人批准后就能进来；这一步通常很快。
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="primary" onClick={() => { void resolve(); }}>重新检查</Button>
            <Button onClick={() => { void logout(); }} disabled={busy}>换个账号</Button>
          </div>
        </div>
      </Centered>
    );
  }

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

  const loginTab = tab === "login";
  return (
    <main className="flex min-h-dvh w-full flex-col items-center justify-center bg-sunken px-4 py-10">
      <div className="w-full max-w-bubble rounded-panel bg-surface p-5 ring-1 ring-line" style={{ boxShadow: "var(--surface-card)" }}>
        <header className="mb-4">
          <p className="text-micro text-ink-500">Life OS · 访客</p>
          {(() => {
            // 0034：落地页按探测清单给三种形态（rooms 优先；旧 roomId/roomTitle 只作兜底一版）。
            const rooms = invitePublic?.rooms ?? (invitePublic?.roomId !== undefined && invitePublic.roomId !== null
              ? [{ id: invitePublic.roomId, title: invitePublic.roomTitle ?? "房间" }] : []);
            const agents = invitePublic?.agents ?? [];
            const hasRooms = rooms.length > 0;
            return (
              <>
                <h1 className="mt-1 text-title font-semibold text-ink-900" data-testid="guest-landing-title">
                  {hasRooms ? "加入房间" : "进入对话空间"}
                </h1>
                {hasRooms && (
                  <p className="mt-1 text-meta text-ink-700" data-testid="guest-landing-rooms">
                    房间：{rooms.map((room) => room.title).join("、")}
                  </p>
                )}
                {agents.length > 0 && (
                  <p className="mt-1 text-meta text-ink-700" data-testid="guest-landing-agents">
                    Agent：{agents.map((agent) => agent.name).join("、")}
                  </p>
                )}
                {!hasRooms && agents.length === 0 && (
                  <p className="mt-1 text-meta text-ink-500">加入后可以在这里与助手的 Agent 对话。</p>
                )}
                <p className="mt-1 text-meta text-ink-500">
                  {loginTab ? "用注册时的用户名和邮箱，加上主人给的登录码。" : hasRooms ? "第一次来：填用户名和邮箱，注册后直接进房。" : "第一次来：填用户名和邮箱就能进。"}
                </p>
              </>
            );
          })()}
        </header>

        <Tabs<Tab> value={tab} options={[{ value: "register", label: "注册" }, { value: "login", label: "登录" }]}
          onChange={(next) => { setTab(next); setError(undefined); setErrorCode(undefined); }}
          label="注册或登录" idPrefix="guest-auth" block />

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
        由主人授权 · Life OS
        {mock && <span className="rounded-control bg-hover px-1.5 py-0.5 text-micro text-ink-700 ring-1 ring-line">演示数据</span>}
      </p>
    </main>
  );
}
