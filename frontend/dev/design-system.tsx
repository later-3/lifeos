/**
 * 设计系统样板间（T4）—— **活文档**，不是截图。
 *
 * 为什么有这一页（2026-11-09 用户：「后续的前端都要有一套统一的规范，不会乱套，
 * 且我们视觉风格上统一」）：规范不能只是文字。参照 LobeHub 的 `ui.lobehub.com`、
 * novu 的文档站 —— 新写一个页面时，先来这里找现成的 primitive 与 token，
 * **找不到才新增**。这一页直接 import 真实的 `tokens.css` 与 `design/ui.tsx`，
 * 所以它永远不会与实现漂移（不是截图、不是手抄）。
 *
 * 打开方式（不需要后端、不需要家目录）：
 *   cd frontend && npx vite --port 5399
 *   → http://127.0.0.1:5399/dev/design-system.html
 *
 * 它同时是一个**视觉自检工具**：
 *  - 「状态矩阵」把每个 primitive × 状态并排摆开 —— 少写一个 disabled/focus 态一眼看得出；
 *  - 「浮层配方」把 SURFACE 的 5 个角色并排，深浅色切换时能立即看出"深色浮层糊不糊"；
 *  - 「层级」列出 LAYER 的 5 档与 z 值，顺序错了一眼就发现。
 */
import { createRoot } from "react-dom/client";
import { useState } from "react";

import "../src/index.css";
import { applySurfaceTokens, applyWashAlphas, calculatePalette, clampState, hex, THEME_PRESETS } from "../src/design/theme";
import { applyThemePack } from "../src/design/theme-package";
import preloadedThemes from "../src/design/preloaded-themes.json";
import { LAYER, LAYER_CLASS, SCRIM_CLASS, SURFACE, surfaceStyle } from "../src/design/surface";
import { Button, ComposerButton, controlClass, Field, IconButton, Label, Row, Segmented, Skeleton, Spinner, Tabs } from "../src/design/ui";
import { AppIcon, type IconName } from "../src/design/icons";
import { SessionRow } from "../src/design/ui";
import { GroupHeader } from "../src/views/groups-panel";

/* ── 排版小件 ── */
function Section({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-line py-8">
      <h2 className="text-title font-semibold text-ink-900" style={{ letterSpacing: "var(--tracking-title)" }}>{title}</h2>
      {note !== undefined && <p className="mt-1 max-w-2xl text-meta text-ink-500">{note}</p>}
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-micro text-ink-500">{label}</span>
      <div className="flex min-h-9 items-center gap-2">{children}</div>
    </div>
  );
}

/** 把一组 token 摆成色块（值与主题引擎同源：不是手抄的 hex）。 */
function Palette({ mode }: { mode: "light" | "dark" }) {
  const palette = calculatePalette(clampState({ mode }));
  const groups: Array<[string, Array<[string, [number, number, number]]>]> = [
    ["表面", [
      ["surface", palette.surface], ["sunken", palette.sunken], ["hover", palette.hover], ["line", palette.line],
    ]],
    ["导航", [
      ["nav-bg", palette.navBg], ["nav-edge", palette.navEdge], ["nav-accent", palette.navAccent],
      ["nav-selected", palette.navSelected], ["nav-line", palette.navLine], ["nav-muted", palette.navMuted],
    ]],
    ["文字", [
      ["ink-900", palette.ink900], ["ink-700", palette.ink700], ["ink-500", palette.ink500], ["ink-300", palette.ink300],
    ]],
    ["强调 / 语义", [
      ["accent", palette.accent], ["accent-solid", palette.accentSolid], ["accent-soft", palette.accentSoft],
      ["success", palette.success], ["danger", palette.danger], ["running", palette.running],
    ]],
  ];
  return (
    <div className="flex flex-col gap-4">
      {groups.map(([group, entries]) => (
        <div key={group} className="flex flex-col gap-2">
          <Label>{group}</Label>
          <div className="flex flex-wrap gap-2">
            {entries.map(([name, color]) => {
              const value = hex(...color);
              return (
                <div key={name} className="w-28">
                  <div className="h-12 rounded-panel ring-1 ring-line" style={{ background: value }} />
                  <div className="mt-1 font-mono text-micro text-ink-700">{name}</div>
                  <div className="font-mono text-micro text-ink-500">{value}</div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/*
 * 主题选择（Task 0017 · P1.5）：截图矩阵要跑「内置主题 × 外部主题包」两维。
 *
 * 为什么必须能切外部主题：本轮两个缺陷里有一个**只在外部主题下可见**——
 * Quiet Light 的 `list.activeSelectionBackground` 被直连成 `--color-nav-selected`，
 * 饱和度是引擎的 7 倍，压在它上面的状态点/光环全部失真。
 * 而原来的视觉矩阵只设 `localStorage.theme = { mode }`，**从不加载外部主题包**，
 * 所以那个缺陷在 24 张基线里一张都看不见。
 *
 * 用法：`/dev/design-system.html?mode=dark&theme=quiet-light`
 *   theme ∈ builtin（默认，走引擎预设）| quiet-light | monokai
 */
type ShotTheme = "builtin" | "quiet-light" | "monokai";

function readShotParams(): { mode: "light" | "dark"; theme: ShotTheme } {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") === "dark" ? "dark" : "light";
  const raw = params.get("theme");
  const theme: ShotTheme = raw === "quiet-light" ? "quiet-light" : raw === "monokai" ? "monokai" : "builtin";
  return { mode, theme };
}

function App() {
  const initial = readShotParams();
  const [mode, setMode] = useState<"light" | "dark">(initial.mode);
  const [shotTheme, setShotTheme] = useState<ShotTheme>(initial.theme);
  const [tab, setTab] = useState("one");
  const [seg, setSeg] = useState("a");
  const [text, setText] = useState("");

  const applyShotTheme = (theme: ShotTheme, next: "light" | "dark") => {
    if (theme === "builtin") {
      const palette = calculatePalette(clampState({ mode: next }));
      const root = document.documentElement.style;
      const map: Array<[string, [number, number, number]]> = [
        ["--color-surface", palette.surface], ["--color-sunken", palette.sunken], ["--color-hover", palette.hover],
        ["--color-line", palette.line], ["--color-nav-bg", palette.navBg], ["--color-nav-edge", palette.navEdge],
        ["--color-nav-accent", palette.navAccent], ["--color-nav-selected", palette.navSelected],
        ["--color-nav-line", palette.navLine], ["--color-nav-muted", palette.navMuted],
        ["--color-accent", palette.accent], ["--color-accent-solid", palette.accentSolid], ["--color-accent-soft", palette.accentSoft],
        ["--color-ink-900", palette.ink900], ["--color-ink-700", palette.ink700], ["--color-ink-500", palette.ink500],
        ["--color-ink-300", palette.ink300], ["--color-success", palette.success], ["--color-danger", palette.danger],
        ["--color-running", palette.running],
      ];
      for (const [name, color] of map) root.setProperty(name, hex(...color));
      // wash 的 α 与产品同一条路径（Task 0017 · P2）：内置主题恒为 100%（视觉零变化）
      applyWashAlphas(root, {
        navAccent: hex(...palette.navAccent), navSelected: hex(...palette.navSelected),
        sunken: hex(...palette.sunken), navBg: hex(...palette.navBg),
      }, next);
      document.documentElement.dataset.themeMode = next;
      applySurfaceTokens(next);
      return;
    }
    // 外部主题：与产品同一条路径（applyThemePack：引擎兜底 → 包覆盖）
    const want = theme === "quiet-light" ? "Quiet Light" : "Monokai";
    const pack = (preloadedThemes as Array<{ meta: { name: string } }>).find((item) => item.meta.name === want);
    if (pack !== undefined) {
      applyThemePack(pack as never, next, clampState({ mode: next }));
    }
  };

  // 首帧即最终主题（截图不能有一帧内置色再变成外部主题）
  useState(() => { applyShotTheme(initial.theme, initial.mode); return null; });

  const switchMode = (next: "light" | "dark") => {
    setMode(next);
    document.documentElement.style.colorScheme = next;
    applyShotTheme(shotTheme, next);
  };

  return (
    <div className="mx-auto max-w-4xl px-6 py-10 text-ink-900">
      <header className="flex items-end justify-between gap-4 border-b border-line pb-6">
        <div>
          <h1 className="text-title font-semibold" style={{ letterSpacing: "var(--tracking-title)" }}>Life OS 设计系统</h1>
          <p className="mt-1 text-meta text-ink-500">
            这一页直接 import 真实的 tokens.css 与 design/ui.tsx —— 不是截图，不会漂移。
            新写页面前先来这里找，找不到才新增。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Segmented value={shotTheme} onChange={(value) => { const next = value as ShotTheme; setShotTheme(next); applyShotTheme(next, mode); }}
            options={[{ value: "builtin", label: "内置" }, { value: "quiet-light", label: "Quiet Light" }, { value: "monokai", label: "Monokai" }]} />
          <Segmented value={mode} onChange={(value) => switchMode(value as "light" | "dark")}
            options={[{ value: "light", label: "浅色" }, { value: "dark", label: "深色" }]} />
        </div>
      </header>

      <Section title="色板" note="值与 theme.ts 的 calculatePalette 同源（深色不是第二套手挑值，是同一公式派生）。">
        <Palette mode={mode} />
      </Section>

      <Section title="字阶" note="只有 5 档（micro 11 / meta 12 / body 13.5 / content 15 / title 17）。超出即缺陷（audit-ui 计数上限 5）。">
        <div className="flex flex-col gap-2">
          {[["title", "页面标题 17"], ["content", "长正文 15"], ["body", "默认正文 13.5"], ["meta", "标签/辅助 12"], ["micro", "元信息 11"]].map(([token, sample]) => (
            <div key={token} className="flex items-baseline gap-4">
              <span className="w-16 shrink-0 font-mono text-micro text-ink-500">{token}</span>
              <span className={`text-${token}`}>{sample}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="圆角" note="6 档：inner 4 / control 6 / row 8 / panel 10 / bubble 14 / full。行与控件不同档 —— 同档会看起来像按钮。">
        <div className="flex flex-wrap gap-3">
          {[["inner", "4"], ["control", "6"], ["row", "8"], ["panel", "10"], ["bubble", "14"], ["full", "9999"]].map(([name, px]) => (
            <div key={name} className="flex flex-col items-center gap-1">
              <div className={`h-14 w-20 bg-accent-soft ring-1 ring-line rounded-${name}`} />
              <span className="font-mono text-micro text-ink-500">{name} {px}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="按钮" note="每个 variant × size × 状态。缺任何一个状态都是缺陷（这里一眼看得出）。">
        {(["primary", "secondary", "ghost", "danger"] as const).map((variant) => (
          <div key={variant} className="flex flex-wrap items-center gap-3">
            <span className="w-20 shrink-0 font-mono text-micro text-ink-500">{variant}</span>
            <Button variant={variant} size="md">默认</Button>
            <Button variant={variant} size="sm">小号</Button>
            <Button variant={variant} size="md" disabled>禁用</Button>
            <span className="text-micro text-ink-300">（hover / focus 用 Tab 与鼠标试）</span>
          </div>
        ))}
      </Section>

      <Section title="图标按钮" note="命中区 ≥28（sm 28 / md 32 / lg 32 / xl 44）；label 必填（可访问名）。">
        <div className="flex items-center gap-3">
          <IconButton label="设置" size="sm"><AppIcon name="adjustments" size={14} /></IconButton>
          <IconButton label="新增" size="md"><AppIcon name="plus" size={16} /></IconButton>
          <IconButton label="完成" size="lg" active><AppIcon name="check" size={16} /></IconButton>
          <IconButton label="删除" size="xl" tone="solid"><AppIcon name="trash" size={18} /></IconButton>
          <IconButton label="禁用示例" size="md" disabled><AppIcon name="plus" size={16} /></IconButton>
          <ComposerButton label="发送">↑</ComposerButton>
        </div>
      </Section>

      <Section title="列表行 / 标签 / 输入">
        <div className="flex max-w-sm flex-col gap-1">
          <Row selected><span className="min-w-0 flex-1 truncate">选中行（bg-nav-selected + 字重 500）</span></Row>
          <Row><span className="min-w-0 flex-1 truncate">普通行（hover 变 nav-accent）</span></Row>
          <Row><span className="min-w-0 flex-1 truncate">第三行</span></Row>
        </div>
        <div className="flex items-center gap-3">
          <Label>列头标签</Label>
          <Label tone="nav">导航层标签</Label>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-nav-accent px-1.5 text-micro font-medium tabular-nums text-nav-muted">23</span>
          <Spinner />
        </div>
        <div className="max-w-xs"><Field label="字段标签" hint="辅助说明（meta 档）"><input className={controlClass} value={text} onChange={(event) => setText(event.currentTarget.value)} placeholder="输入…" /></Field></div>
        <div className="max-w-sm"><Skeleton rows={3} /></div>
      </Section>

      <Section title="Tabs / Segmented" note="两种都只用 token；Tabs 是页面内切换，Segmented 是档位切换（不承担导航）。">
        <Tabs value={tab} onChange={setTab} label="示例页签" idPrefix="ds"
          options={[{ value: "one", label: "第一" }, { value: "two", label: "第二" }, { value: "three", label: "第三" }]} />
        <Segmented value={seg} onChange={setSeg}
          options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} />
      </Section>

      <Section title="浮层配方（SURFACE）" note="5 个角色一套配方。深浅色切换时看这里 —— 深色下浮层边界是否还看得见，一眼就能判断。">
        <div className="flex flex-wrap items-start gap-4">
          {(Object.keys(SURFACE) as Array<keyof typeof SURFACE>).map((tone) => (
            <div key={tone} className="flex flex-col gap-1">
              <div className={`w-40 ${SURFACE[tone].radius} ring-1 ring-line bg-surface ${SURFACE[tone].padding}`}
                style={surfaceStyle(tone)}>
                <div className="text-body font-medium text-ink-900">{tone}</div>
                <div className="text-micro text-ink-500">{SURFACE[tone].shadow.replace("var(--surface-", "").replace(")", "")}</div>
              </div>
              <span className="font-mono text-micro text-ink-500">{SURFACE[tone].radius} · {SURFACE[tone].layer}</span>
            </div>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-3 text-micro text-ink-500">
          <span>遮罩：<code className={`${SCRIM_CLASS} px-2 py-0.5 text-ink-900`}>{SCRIM_CLASS}</code></span>
        </div>
      </Section>

      <Section title="层级（LAYER）" note="只能用这 5 个名字（design-system.test 拦裸 z 数字）。顺序错了的现象是「某浮层莫名被盖住」，很难排查。">
        <div className="flex flex-col gap-1">
          {(Object.keys(LAYER) as Array<keyof typeof LAYER>).map((name) => (
            <div key={name} className="flex items-center gap-3">
              <span className="w-20 font-mono text-micro text-ink-500">{name}</span>
              <span className="w-10 font-mono text-micro text-ink-900">{LAYER[name]}</span>
              <code className="text-micro text-ink-500">.{LAYER_CLASS[name]}</code>
            </div>
          ))}
        </div>
      </Section>

      <Section title="主题预设" note="5 个预设 × 深浅色。切换后上面的色板会跟着变（同一套公式）。">
        <div className="flex flex-wrap gap-2">
          {Object.keys(THEME_PRESETS).map((preset) => (
            <span key={preset} className="rounded-control bg-sunken px-2 py-1 text-micro text-ink-700">{preset}</span>
          ))}
        </div>
      </Section>

      <Section
        title="截图区（视觉矩阵的取景对象）"
        note="Task 0017 · P1.5：每个 data-shot-zone 是一个取景框，由 scripts/visual-matrix.mjs 按 id 裁剪。全部是真实组件，零用户数据。带 data-shot-hover 的框先悬停再截图——hover 态必须进矩阵，否则悬停类缺陷在矩阵里不可见。"
      >
        <ShotZones />
      </Section>

      <ListRowCompareSection />

      <Section
        title="行尾槽（Task 0010）"
        note="槽宽 = 状态内容宽，不预留动作区的空间；hover 时状态淡出、动作覆盖上来并压住标题尾部 —— 这是用户 2026-12-08 拍板的形态（Slack/Discord/Linear 同款），不是缺陷。三种形态各一条夹具（时间 / 状态点 / 无状态）。"
      >
        <RowSlotFixtures />
      </Section>

      <footer className="py-10 text-micro text-ink-500">
        改动这一页不需要后端：<code className="font-mono">cd frontend &amp;&amp; npx vite --port 5399</code> →
        <code className="font-mono"> /dev/design-system.html</code>
      </footer>
    </div>
  );
}

/* ── 列表行 A/B 形态对比（Task 0015 · A3，用户实际观感拍板用）────────────
 * A = 两行社交风（名字行 + preview 行）；B = 单行收敛（preview 不显示）。
 * 两个形态是同一个组件的不同 props（showPreview/density），结构零差异——
 * 拍板选的是"默认形态"，不是两套代码。 */
type RowView = "A" | "B";

/*
 * ── 截图区（Task 0017 · P1.5：视觉矩阵的取景对象）────────────────────────
 *
 * 为什么把截图对象搬到这一页：参考两家做截图的（Rocket.Chat 截 Storybook story、
 * Mattermost 只截 6 个内容固定的页面），**没有人截带用户数据的应用页面**。
 * 我们之前截的是 28 条会话、14 个助手名的真实界面 → 用户正常使用就漂 → 恒红。
 *
 * 这里每个 `data-shot-zone` 是一个取景框：`scripts/visual-matrix.mjs` 按 id 裁剪截图。
 * 全部是**真实组件**（Row / SessionRow / GroupHeader / Button / Field …），不是仿制品，
 * 所以它不会与实现漂移。
 *
 * `data-shot-hover` 标出"要悬停的那一行"——视觉矩阵对带这个标记的取景框先悬停再截图，
 * 这样 hover 态才在矩阵里有一席之地（原来 24 张里 hover 是 0 张，
 * 于是"悬停底裂成两块"这类缺陷在矩阵里根本不可见）。
 */
function ShotZones() {
  /* 每个状态各自一个取景框（Task 0017 · P1.5）：
   * 视觉矩阵按 `data-shot-zone` 的 id 裁剪，所以**状态必须是独立的框**，
   * 不能靠点按钮切（那样矩阵里只有切换后的那一个状态）。
   * 带 `data-shot-hover` 的框由矩阵先悬停再截图。 */
  const rowActions = (
    <>
      <button type="button" aria-label="配置" className="flex h-7 w-7 items-center justify-center rounded-control text-ink-500 hover:bg-hover hover:text-ink-900"><AppIcon name="adjustments" size={14} /></button>
      <button type="button" aria-label="删除" className="flex h-7 w-7 items-center justify-center rounded-control text-ink-500 hover:bg-hover hover:text-ink-900"><AppIcon name="trash" size={14} /></button>
    </>
  );
  const rowStatus = <span className="text-micro text-nav-muted">3 个会话 · 2 未读</span>;
  const agentAvatar = <span className="flex h-5 w-5 items-center justify-center rounded-full bg-ink-900 text-micro font-semibold text-surface">FD</span>;

  const sessionRow = (selected: boolean, title: string, status: React.ReactNode) => (
    <SessionRow
      selected={selected}
      title={title}
      titleFallback={false}
      participants={<span className="flex h-4 w-4 items-center justify-center rounded-full bg-ink-900 text-[9px] font-semibold text-surface">F</span>}
      meta="Frontend Developer · Task 0015 · 进行中"
      status={status}
      onSelect={() => {}}
      onRename={() => {}} onHistory={() => {}} onDelete={() => {}}
      renaming={false} renameValue="" onRenameChange={() => {}} onRenameCommit={() => {}} onRenameCancel={() => {}} />
  );

  return (
    <div className="flex flex-col gap-4">
      <div data-shot-zone="row-idle" className="rounded-panel bg-nav-bg p-2">
        <Row onClick={() => {}} actions={rowActions} status={rowStatus}>{agentAvatar}<span className="min-w-0 flex-1 truncate">Frontend Developer</span></Row>
      </div>

      <div data-shot-zone="row-selected" className="rounded-panel bg-nav-bg p-2">
        <Row selected onClick={() => {}} actions={rowActions} status={rowStatus}>{agentAvatar}<span className="min-w-0 flex-1 truncate">Frontend Developer</span></Row>
      </div>

      <div data-shot-zone="row-hover" className="rounded-panel bg-nav-bg p-2">
        <div data-shot-hover>
          <Row onClick={() => {}} actions={rowActions} status={rowStatus}>{agentAvatar}<span className="min-w-0 flex-1 truncate">Frontend Developer</span></Row>
        </div>
      </div>

      <div data-shot-zone="session-idle" className="rounded-panel bg-nav-bg p-2">
        {sessionRow(false, "未选中的会话", <span className="text-micro text-nav-muted">16:04</span>)}
      </div>

      <div data-shot-zone="session-selected" className="rounded-panel bg-nav-bg p-2">
        {sessionRow(true, "统一主题架构讨论", <span className="text-micro text-nav-muted">16:04</span>)}
      </div>

      <div data-shot-zone="session-hover" className="rounded-panel bg-nav-bg p-2">
        <div data-shot-hover>
          {sessionRow(false, "未选中的会话（悬停看右侧动作）", <span className="text-micro text-nav-muted">16:04</span>)}
        </div>
      </div>

      <div data-shot-zone="session-running" className="rounded-panel bg-nav-bg p-2">
        {/* 运行态：状态点在 L3，压在这个主题的选中底上是否还认得出（本轮用户截图 #1 的现场） */}
        {sessionRow(true, "正在跑的会话（光环压在选中底上）", <span className="h-1.5 w-1.5 rounded-full bg-running animate-dot-breathe" data-state-dot="running" title="生成中" />)}
      </div>

      <div data-shot-zone="session-unread" className="rounded-panel bg-nav-bg p-2">
        {sessionRow(true, "完成未读的会话（绿点压在选中底上）", <span className="h-1.5 w-1.5 rounded-full bg-success" title="完成未读（查看后消失）" />)}
      </div>

      <div data-shot-zone="group-header-idle" className="rounded-panel bg-nav-bg p-2">
        <GroupHeader name="workspace" count={24} open onToggle={() => {}} onOverview={() => {}} onNewSession={() => {}} />
      </div>

      <div data-shot-zone="group-header-hover" className="rounded-panel bg-nav-bg p-2">
        <div data-shot-hover>
          <GroupHeader name="workspace" count={24} open onToggle={() => {}} onOverview={() => {}} onNewSession={() => {}} />
        </div>
      </div>

      <div data-shot-zone="controls" className="flex flex-wrap items-center gap-3 rounded-panel bg-surface p-3 ring-1 ring-line">
        <Button variant="primary">主操作</Button>
        <Button variant="secondary">次级</Button>
        <Button variant="ghost">幽灵</Button>
        <Button variant="danger">危险</Button>
        <Button variant="primary" disabled>禁用</Button>
        <span className="mx-2 h-5 w-px bg-line" />
        <IconButton label="设置"><AppIcon name="adjustments" size={14} /></IconButton>
        <IconButton label="删除" tone="solid"><AppIcon name="trash" size={14} /></IconButton>
      </div>

      <div data-shot-zone="form" className="flex max-w-sm flex-col gap-3 rounded-panel bg-surface p-3 ring-1 ring-line">
        <Field label="字段标签" hint="辅助说明（meta 档）"><input className={controlClass} defaultValue="示例内容" /></Field>
        <div className="flex items-center gap-3">
          <Label>列头标签</Label>
          <Label tone="nav">导航层标签</Label>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-sunken px-1.5 text-micro font-medium tabular-nums text-nav-muted">23</span>
          <Spinner />
        </div>
      </div>
    </div>
  );
}

function ListRowCompareSection() {
  /* 列表行形态拍板（2026-11-13）：**B 单行收敛为默认**——真实组件就是
   * design/ui.tsx 的 Row（助手行）与 SessionRow（会话行，收编自 groups-panel）。
   * 两行社交风（次行=最后消息）涉及后端数据与内容策略，用户后续单独建 task。 */
  const [selected, setSelected] = useState(false);
  return (
    <Section
      title="列表行（既有组件：Row / SessionRow）"
      note="助手行与会话行都是设计系统内的成熟容器（axe 嵌套修复、状态↔动作同格互换、键盘/触屏覆盖分支）。社交风两行（次行=最后消息）涉及后端数据，后续单独 task。"
    >
      <div className="flex items-center gap-3">
        <Button variant="secondary" size="sm" onClick={() => setSelected((v) => !v)}>切换选中态</Button>
        <span className="text-micro text-ink-500">点击切换选中底（hover 任意行看右侧动作互换；Tab 聚焦同样可见）</span>
      </div>
      <div className="flex flex-col gap-1 rounded-panel bg-nav-bg p-2">
        <Row selected={selected} onClick={() => setSelected((v) => !v)}
          actions={
            <>
              <button type="button" title="设置" aria-label="设置" className="flex h-7 w-7 items-center justify-center rounded-control text-ink-500 hover:bg-hover hover:text-ink-900"><AppIcon name="adjustments" size={14} /></button>
              <button type="button" title="删除" aria-label="删除" className="flex h-7 w-7 items-center justify-center rounded-control text-ink-500 hover:bg-hover hover:text-ink-900"><AppIcon name="trash" size={14} /></button>
            </>
          }
          status={<span className="text-micro text-nav-muted">3 个会话 · 2 未读</span>}>
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-ink-900 text-xs font-semibold text-surface">FD</span>
          <span className="truncate">Frontend Developer</span>
        </Row>
        <SessionRow
          selected={!selected}
          title="统一主题架构讨论"
          titleFallback={false}
          participants={<span className="flex h-5 w-5 items-center justify-center rounded-full bg-ink-900 text-micro font-semibold text-surface">F</span>}
          meta="Frontend Developer · Task 0015 · 进行中"
          status={<span className="text-micro text-nav-muted">16:04</span>}
          onSelect={() => setSelected((v) => !v)}
          onRename={() => {}}
          onHistory={() => {}}
          onDelete={() => {}}
          renaming={false}
          renameValue=""
          onRenameChange={() => {}}
          onRenameCommit={() => {}}
          onRenameCancel={() => {}}
        />
      </div>
    </Section>
  );
}

function MiniIcon({ label, name }: { label: string; name: IconName }) {
  return (
    <button type="button" title={label} aria-label={label}
      className="flex h-7 w-7 items-center justify-center rounded-control text-ink-500 hover:bg-hover hover:text-ink-900">
      <AppIcon name={name} size={14} />
    </button>
  );
}

/*
 * ── 行尾槽取景（Task 0010）────────────────────────────────────────────
 *
 * 为什么放在这一页：它是行的一个**行为契约**（静止槽宽 = 状态宽；hover 时动作覆盖），
 * 而不是某个页面的局部细节 —— 写进活文档，下一个人改行前能看见它。
 *
 * 三种形态各一条固定夹具（零用户数据）：
 *   · `time`：长标题 + 时间 —— 旧实现预留 92px，标题被白裁一段；
 *   · `dot`：运行/未读点（比时间窄）—— 槽宽跟着收窄；
 *   · `bare`：没有状态（降级行就是这个形态）—— 槽宽必须为 0，标题延到右缘。
 *
 * `data-slot-fixture` 是 `frontend/test/ui-contract.mjs` 的量取锚点（与 `data-shot-zone`
 * 同一个思路：夹具是页面的一部分，测试按语义属性取，不靠猜 DOM 层级）。
 * **不带** `data-shot-zone`：它不需要新的截图基线（变化是几何，不是像素）。
 */
const SLOT_FIXTURE_TITLE = "这是一条足够长的会话标题：用来验证行尾槽不再预留 92px 之后，同一行同一文案能多显示好几个字（旧实现只给时间留了一小段，剩下全是空白）";

function RowSlotFixtures() {
  const participants = <span className="flex h-4 w-4 items-center justify-center rounded-full bg-ink-900 text-[9px] font-semibold text-surface">F</span>;
  const sessionRow = (title: string, status: React.ReactNode) => (
    <SessionRow
      selected={false}
      title={title}
      titleFallback={false}
      participants={participants}
      meta="Frontend Developer · Task 0010 · 进行中"
      status={status}
      onSelect={() => {}} onRename={() => {}} onHistory={() => {}} onDelete={() => {}}
      renaming={false} renameValue="" onRenameChange={() => {}} onRenameCommit={() => {}} onRenameCancel={() => {}} />
  );
  return (
    <div className="flex flex-col gap-1 rounded-panel bg-nav-bg p-2">
      <div data-slot-fixture="time">
        {sessionRow(SLOT_FIXTURE_TITLE, <span className="text-micro text-nav-muted">16:04</span>)}
      </div>
      <div data-slot-fixture="dot">
        {sessionRow("运行中的会话（状态点比时间窄）", <span className="h-1.5 w-1.5 rounded-full bg-running" data-state-dot="running" title="生成中" />)}
      </div>
      <div data-slot-fixture="bare">
        {/* 降级行的真实形态（`App.tsx`：取不到的子会话）：没有状态、没有动作。 */}
        <Row variant="two-line" title="没有状态的行：槽宽应为 0，标题一直延到右缘" participants={participants} meta="Frontend Developer · Task 0010" />
      </div>
    </div>
  );
}


createRoot(document.getElementById("root")!).render(<App />);
