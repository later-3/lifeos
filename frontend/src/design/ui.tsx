import { useRef } from "react";
import { AppIcon } from "./icons";
import { ROW_LEADING_WIDTH } from "./layout";
import type { ButtonHTMLAttributes, ReactNode } from "react";

/**
 * 基础控件（前端开发路径 · 闸 2：页面只允许组装 primitive，不许自己画控件）。
 * 所有数值来自 design/tokens.css；这里出现任何 text-[..]/#rgb 都是 bug。
 */

type Variant = "primary" | "secondary" | "ghost" | "danger" | "ghost-danger";
type Size = "sm" | "md";

const VARIANT: Record<Variant, string> = {
  primary: "bg-accent-solid text-white hover:brightness-95 disabled:bg-hover disabled:text-ink-500",
  secondary: "bg-surface text-ink-700 ring-1 ring-line hover:bg-hover hover:text-ink-900 disabled:text-ink-500",
  ghost: "text-ink-700 hover:bg-hover hover:text-ink-900 disabled:text-ink-500",
  // ghost-danger（Task 0010）：信息卡里的危险次级动作 —— 文字用 danger 色、无实底，
  // hover 才染 danger-soft。与实底 danger（主危险钮）分级：卡片主体是信息，危险动作退居次级。
  "ghost-danger": "text-danger hover:bg-danger-soft disabled:text-ink-500",
  danger: "bg-danger text-white hover:brightness-95 disabled:bg-hover disabled:text-ink-500",
};

const SIZE: Record<Size, string> = {
  sm: "h-11 gap-1 px-2.5 text-meta sm:h-7",
  md: "h-11 gap-1.5 px-3.5 text-body sm:h-9",
};

export function Button({ variant = "secondary", size = "md", className = "", children, ...rest }: {
  variant?: Variant; size?: Size; children: ReactNode;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" data-variant={variant} {...rest}
      className={`inline-flex shrink-0 items-center justify-center rounded-control font-medium transition-colors disabled:cursor-not-allowed ${VARIANT[variant]} ${SIZE[size]} ${className}`}>
      {children}
    </button>
  );
}

/**
 * 开关芯片（S4 · 自绘收敛）：带 `aria-pressed` 的单选/多选小片
 * （外观模式、字体候选、主色圆点、徽标强度、语气选择…）。
 *
 * 为什么单列：这一族在设置页出现过 8 次以上，每次都是
 * `<button aria-pressed={on} className={on ? "选中样式" : "未选样式"}>`；
 * 差异只在尺寸/形状，用一个 `shape` 变体覆盖即可（规范 2.3：第二次出现立容器）。
 * 语义：button + aria-pressed（不是 role=radio —— 那是有互斥组时才需要的语义，
 * 由调用方用 role="group" 包一层即可）。
 */
export function ToggleChip({ pressed, shape = "pill", className = "", children, ...rest }: {
  pressed: boolean;
  shape?: "pill" | "dot" | "card";
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  const base = shape === "dot"
    ? "flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 transition-colors"
    : shape === "card"
      ? "rounded-control px-2.5 py-1.5 text-left text-meta transition-colors"
      : "flex h-7 shrink-0 items-center rounded-control px-2.5 text-meta transition-colors";
  const look = shape === "dot"
    ? pressed ? "border-ink-900" : "border-transparent"
    : pressed ? "bg-wash-selected text-ink-900 ring-1 ring-accent" : "bg-surface text-ink-700 ring-1 ring-line hover:bg-wash-hover";
  return (
    <button type="button" aria-pressed={pressed} {...rest} className={`${base} ${look} ${className}`}>
      {children}
    </button>
  );
}

/**
 * 可点行（S4 · 自绘收敛）：整行可点击的容器（历史回合、分组头、目录选择、列表项）。
 *
 * 为什么单列：这些用法在页面里出现过 6 次以上，每次都手写
 * `<button className="flex w-full items-center gap-2 ...">` ——第二次出现就该立容器（规范 2.3）。
 * 它的语义是"一行是一个动作"，不是"一个按钮"，但 DOM 上仍是 button（键盘可达）。
 */
export function ClickableRow({ className = "", children, shape = "control", ...rest }: {
  /**
   * 圆角档（Task 0017 · P3）。
   *
   * 同一个 `ClickableRow` 被两类地方用，圆角**不该一样**：
   * - `control`（默认，6px）＝ 控件级小行：消息折叠头、diff 分组头、目录选择项；
   * - `row`（8px）＝ **导航列里的行**：分组头、设置分区导航、主题列表 ——
   *   它们与 `Row` / `SessionRow` 并列在同一列里，圆角必须与行一致，否则同一列两种行形状。
   *
   * 为什么用显式参数而不是"看父容器自动判断"：后者要靠 CSS 选择器推断层级，
   * 一旦结构变化就静默失效；显式参数让每个调用点自己声明它属于哪一类（可 grep、可断言）。
   *
   * 依据：`design-language.md` §4「圆角 5 档」——行与控件不同档，同档会看起来像按钮。
   */
  shape?: "control" | "row";
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...rest}
      className={`flex w-full min-w-0 items-center gap-2 ${shape === "row" ? "rounded-row" : "rounded-control"} text-left transition-colors hover:bg-wash-hover max-sm:min-h-11 ${className}`}>
      {children}
    </button>
  );
}

/**
 * 微按钮（S4 · 自绘收敛）：密集区域的小按钮（评审面板的展开/折叠、diff 导航、
 * 行内次要动作）。为什么单列一档而不是用 Button size="sm"：
 * 这里的高度 ~20px、字号 micro，比 Button 的 sm（28）更紧凑——但**命中区**由
 * 外层 padding 补足（评审面板的行高足够），不牺牲可点性。
 * 命中性上它与 Button 同级（都是真 <button> + disabled/focus 语义）。
 */
export function MicroButton({ tone = "quiet", className = "", children, ...rest }: {
  /**
   * `nav`（Task 0008）：导航列里的密集控件（会话树的折叠开关）。
   * 导航列底是 `nav-bg`，`text-ink-500` 在它上面只有 4.48:1（差 0.02 不达 AA），
   * 所以这一档用 `nav-muted`（5.27:1）——与 `Label tone="nav"` / `Row` 的副行同一条依据。
   */
  tone?: "quiet" | "accent" | "danger" | "nav";
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  const look = tone === "accent"
    ? "bg-surface text-accent ring-1 ring-line hover:bg-hover"
    : tone === "danger"
      ? "text-ink-500 hover:bg-hover hover:text-danger"
      : tone === "nav"
        ? "text-nav-muted hover:bg-hover hover:text-ink-900"
        : "text-ink-500 hover:bg-hover hover:text-ink-900";
  return (
    <button type="button" {...rest}
      className={`shrink-0 rounded-inner px-1.5 py-0.5 text-micro transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${look} ${className}`}>
      {children}
    </button>
  );
}

/** 图标按钮：28×28 起（命中区下限），lg=32。tone 决定"主操作"是否用品牌色。 */
export function IconButton({ label, active = false, tone = "default", size = "md", className = "", children, ...rest }: {
  label: string; active?: boolean; tone?: "default" | "accent" | "solid"; size?: "sm" | "md" | "lg" | "xl"; children: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "title">) {
  const box = size === "xl" ? "h-11 w-11" : size === "lg" ? "h-11 w-11 sm:h-8 sm:w-8" : "h-11 w-11 sm:h-7 sm:w-7";
  const look = tone === "solid"
    ? "bg-accent-solid text-white hover:bg-accent-solid disabled:bg-hover disabled:text-ink-500"
    : active ? "bg-accent-soft text-accent" : "text-ink-500 hover:bg-hover hover:text-ink-900";
  return (
    <button type="button" aria-label={label} title={label} {...rest}
      className={`inline-flex shrink-0 items-center justify-center rounded-control transition-colors disabled:cursor-not-allowed ${box} ${look} ${className}`}>
      {children}
    </button>
  );
}

/**
 * composer 发送/停止钮：触达 44（主操作档，frontend-spec §2），视觉圆 32（≈2.1× 输入文字 15px，
 * 三家 A 级参考 2.0–2.5 比例区间的中值，见 reference-baseline "composer 视觉"行；用户拍板 Task 0002 a）。
 * 视觉小圆与触达解耦：内圈直径 32，外圈命中 44。
 */
export function ComposerButton({ label, tone = "solid", disabled = false, onClick, children }: {
  label: string; tone?: "solid"; disabled?: boolean; onClick?: () => void; children: ReactNode;
}) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      className="group inline-flex h-11 w-11 shrink-0 items-center justify-center justify-self-end rounded-full disabled:cursor-not-allowed">
      {/*
        solid 的底 = `ink-900`（正文最深色）+ `text-surface` 反白——**主题不变量**。
        之前用 `accent-solid`：主色被调成低饱和/浅色时（0018 用户实测），它与 composer 底
        几乎同色，生成中的停止钮直接"隐形"、hover 才出现。正文对比度是主题系统保证的
        不变量（≥4.5，换任何主题都成立），实心钮的可见性押在它上面，不再押在主色巧不巧深。
        hover 仍闪 `accent`（主操作提示）；disabled 有 bg-hover 兜底。
      */}
      <span className={`inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors group-hover:[&:not(:disabled)]:bg-accent/85 group-disabled:bg-hover group-disabled:text-ink-500 ${tone === "solid" ? "bg-ink-900 text-surface" : ""}`}>
        {children}
      </span>
    </button>
  );
}

/** 分区小标签（列头、模态分节）——11px + 加字距，和正文拉开层级。 */
/**
 * 列头 / 字段标签（meta 档）。
 *
 * `tone="nav"` 给导航列用：列底是 `nav-bg`，`ink-500` 在它上面只有 4.48:1（差 0.02 不达 AA），
 * 换成 `nav-muted` 是 5.27:1。这不是"随手调色"——导航层自成一层，辅助色也得跟着换
 * （design-language D17；Task 0006 实测）。
 */
export function Label({ children, tone = "default", className = "" }: {
  children: ReactNode; tone?: "default" | "nav"; className?: string;
}) {
  const color = tone === "nav" ? "text-nav-muted" : "text-ink-500";
  return <span className={`text-micro font-medium tracking-wide ${color} ${className}`}>{children}</span>;
}

/** 表单行：标签 + 控件 + 提示。 */
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-meta text-ink-700">{label}</span>
      {children}
      {hint !== undefined && <span className="block text-micro text-ink-500">{hint}</span>}
    </label>
  );
}

/** 输入类控件的统一外观（input / textarea / select 共用）。 */
export const controlClass =
  "w-full rounded-control bg-surface px-2.5 text-body text-ink-900 ring-1 ring-line transition-shadow placeholder:text-ink-300 focus:ring-accent disabled:bg-hover disabled:text-ink-500";

/**
 * 列表行（Task 0006 重做选中语言）。
 *
 * 旧：选中 = 白卡 + `shadow-sm` + `ring-1 ring-line`，未选中 = 透明 —— 问题三个：
 * 1. 白卡（#fff）压在列底（#fafafa）上只差 ΔL* 1.7，比 hover（3.1）**还弱**，主次颠倒；
 * 2. 用阴影做深度 —— 阴影是「浮起层」的词汇，列表行不是浮层（design-language D18）；
 * 3. 助手行与会话行用同一套但会话行带 `font-medium`、助手行不带，同类对象两种语言。
 *
 * 现在：选中 = `nav-selected` 填充（ΔL* 4.9）+ `font-medium`；hover = `nav-accent`（ΔL* 2.8）。
 * 两者比例 1.75 与 A 级参考一致：LobeHub `NavItem` 选中 `variant="filled"`（fill .06）/
 * hover（fill .03）→ 5.2 / 2.8（`src/features/NavPanel/components/NavItem.tsx:157`，
 * 底色来自 `colorFillSecondary` / `colorFillTertiary`）。
 * 不用阴影（D18），也不加第二通道（左色条）—— 选中的底色差已经比旧实现强 2.9 倍。
 */
export function Row({ selected = false, className = "", children, onClick, testId, actions, status, leading, actionsAlwaysVisible = false, variant = "single", title, titleFallback = false, titleLead, participants, meta, renaming = false, renameValue = "", onRenameChange, onRenameCommit, onRenameCancel }: {
  selected?: boolean; className?: string; children?: ReactNode; onClick?: () => void; testId?: string;
  /**
   * 行内动作（hover 出现的图标按钮）。
   *
   * **必须**通过这个 prop 传，由 Row 把它们渲染成"主点击区的**兄弟**"而不是子节点 ——
   * 行本身是 `role="button"`，里面再放 `<button>` 是非法结构（axe `nested-interactive`：
   * 读屏与键盘会出现两个可点目标叠在一起）。2026-11-09 axe 审计一次报了 34 处。
   *
   * **hover 才出现，不占常驻空间**（2026-11-10 用户：助手行的「配置/删除」两钮常驻显示，
   * 「整个 Agent 的列表显得莫名其妙地有点长」）：动作区与 `status` 叠在同一个栅格格里，
   * hover 时状态淡出、动作淡入——与会话行同款（`groups-panel.tsx SessionRow`）。
   * 键盘焦点与触屏有覆盖分支（`group-has-[:focus-visible]` / `@media(hover:none)`），
   * 不需要在自己的使用点重复写任何可见性分支（规范 2.3：同类第二次出现 → 容器统一）。
   */
  actions?: ReactNode;
  /**
   * 行尾的槽内容（数量徽标、时间这类“状态”）。
   * **槽宽由它决定**（Task 0010：不再预留动作区的 92px）；hover 时它 `opacity` 淡出、
   * 动作区覆盖上来——布局不跟着变，但动作会压住标题尾部（预期行为，见槽位注释）。
   */
  status?: ReactNode;
  /**
   * 行首槽（Task 0008 · 用户拍板：折叠开关放在**行首**）。
   *
   * 与 `actions` / `status` 是同一层级的**槽**，不是行内容：
   * - 它渲染在主点击区**之前**、与主点击区是**兄弟**（主区是 `role="button"`，
   *   开关塞进 `children` 里就是 axe `nested-interactive`，2026-11-09 审计报过 34 处）；
   * - 槽宽固定为 `ROW_LEADING_WIDTH`（`design/layout.ts`）：开关只对有子树的行渲染，
   *   叶子行传一个空占位（`<span aria-hidden />`），**所有标题左缘才对得齐**；
   * - 不用 `aside` / `status` / `actions` 兼职：`status` 在行 hover 时淡出（要点的东西会消失）、
   *   `actions` 是 hover 才出现的覆盖层且已被图标钮占满。
   *
   * 不传时（助手行/手机抽屉/设置导航等既有调用点）DOM 与旧版完全一致。
   */
  leading?: ReactNode;
  /**
  /**
   * 动作区**常显**（不靠 hover / focus 触发）。
   *
   * 什么时候必须开：**调用方所在表面没有 hover**。典型是手机抽屉
   * （`views/mobile-nav.tsx` 的会话行）—— 那里的行是"点一下就进会话"，
   * 焦点不会留在行上，而 `[@media(hover:none)]` 分支的可见性挂在 `group-focus-within` 上
   * → 动作永远不可见、也点不到（`pointer-events-none`）。
   *
   * 2026-11-16 实测（P7-S1）：不给这个开关时，手机上的 ⋯ 按钮存在但点击穿透到行，
   * 用户看到的是"点了一下就进了会话"，而不是弹出动作菜单。
   *
   * 默认 false：桌面列表保持"悬停才出现"（用户 2026-11-10 明确要求行不要变长）。
   */
  actionsAlwaysVisible?: boolean;
  /**
   * 行的形态（Task 0017 · P3：**一份实现，两种形态**）。
   *
   * - `single`（默认）：单行 32（`h-11` → `sm:h-8`），内容来自 `children`；
   * - `two-line`：双行 56（`h-14`），第一行标题、第二行「参与者 · 元信息」，
   *   内容来自 `title` / `participants` / `meta`，并支持内联重命名。
   *
   * **为什么合并**：合并前 `Row` 与 `SessionRow` 是两份独立实现，方向相反 ——
   * `Row` 把悬停底画在主点击区（无圆角 → 方角块）、`SessionRow` 画在行根（有圆角）。
   * 同一机制两份实现必然漂（2026-11-16 用户截图就是它漂出来的）。现在只有一份。
   */
  variant?: "single" | "two-line";
  /** two-line 的第一行标题。 */
  title?: string;
  /** 标题是回落的 id（用等宽 + nav-muted 显示，并给 title 提示）。 */
  titleFallback?: boolean;
  /**
   * 标题前的固定小图标（房间行用它区分「这是房间」）。
   * 不进标题字符串：图标是结构，不是可读名 —— 读屏念到的标题必须仍是人类可读的那几个字。
   */
  titleLead?: ReactNode;
  /** two-line 的第二行开头（参与者头像）。 */
  participants?: ReactNode;
  /** two-line 的第二行正文（对端 · Task · 状态）。 */
  meta?: ReactNode;
  renaming?: boolean;
  renameValue?: string;
  onRenameChange?: (value: string) => void;
  onRenameCommit?: (value: string) => void;
  onRenameCancel?: () => void;
}) {
  const interactive = onClick !== undefined;
  const twoLine = variant === "two-line";
  return (
    /*
     * 底色**只画在这一层**（Task 0017 · P1，层模型 L2）。
     *
     * 2026-11-16 用户截图（`3eac831e…`）：悬停一行看到「左边方角块 + 右边圆角小胶囊 +
     * 中间一条缝 + 上下两块缺口」。原因是视觉属性没随结构搬迁 —— `37e8aede` 把行拆成
     * 「容器 + 主点击区 + 动作槽」时，`rounded-row` 留在容器、`hover:bg-nav-accent` 留在内层，
     * 于是底色画在没有圆角的子区域上；`5f76f56` 又把覆盖层连它自带的 `bg-nav-accent` 搬进来，
     * 成了第二个绘制者（6px 圆角、矮 4px），两色一深一浅就露出缝与缺口。
     *
     * 现在：悬停/选中底一律由**行根**画一次。行内任何子元素都不画行级底色
     * （`frontend/test/layer-paint.mjs` 断言「行级填充只声明在行根」）。
     *
     * `data-testid` 挂在**行根**（不是主点击区）：`ui-contract` 与会话行的探针都按
     * 「`[data-testid]` = 行根，其子元素里有 `[role=button]`」取值（Task 0017 · P3 合并不改变这个契约）。
     */
    <div data-testid={testId} aria-current={selected ? "true" : undefined}
      className={`group/row relative flex w-full items-center rounded-row text-body transition-colors ${
        twoLine ? "h-14" : "h-11 sm:h-8"
      } ${
        selected ? "bg-wash-selected font-medium text-ink-900" : "text-ink-700 hover:bg-wash-hover"
      } ${className}`}>
      {/* 行首槽：固定宽度，开关与空占位共用（否则叶子行标题会左移） */}
      {leading !== undefined && (
        <span className="flex h-full shrink-0 items-center justify-center" style={{ width: ROW_LEADING_WIDTH }}>{leading}</span>
      )}
      <div
        {...(interactive
          ? {
            role: "button" as const,
            tabIndex: 0,
            onClick,
            onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
              if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onClick?.(); }
            },
          }
          : {})}
        className={`flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 ${twoLine ? "pl-2 pr-0" : "px-2"}`}>
        {twoLine ? (
          <span className="flex min-w-0 flex-1 flex-col">
            {renaming ? (
              <input autoFocus value={renameValue}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => onRenameChange?.(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); onRenameCommit?.(event.currentTarget.value); }
                  if (event.key === "Escape") { event.preventDefault(); onRenameCancel?.(); }
                }}
                onBlur={() => onRenameCancel?.()}
                onClick={(event) => event.stopPropagation()}
                className="min-w-0 rounded-control bg-surface px-1 text-body text-ink-900 ring-1 ring-accent" />
            ) : titleLead === undefined ? (
              /*
               * 没有图标时**保持原 DOM**（直接子 span）。这不是洁癖：`span.truncate` 作为
               * flex-col 的直接子项会被 stretch 到整行宽；包进一层 row-flex 后它只剩内容宽，
               * 行尾槽夹具（`[data-slot-fixture="bare"]`）的「标题右缘 = 行右缘」会当场变红。
               */
              <span className={`truncate text-body ${titleFallback ? "font-mono text-nav-muted" : "text-ink-900"}`}
                data-fallback={titleFallback ? "id" : undefined}
                title={titleFallback ? "这条会话还没有标题（显示的是会话 id）" : undefined}>{title}</span>
            ) : (
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="shrink-0 text-ink-500" aria-hidden="true">{titleLead}</span>
                <span className={`min-w-0 flex-1 truncate text-body ${titleFallback ? "font-mono text-nav-muted" : "text-ink-900"}`}
                  data-fallback={titleFallback ? "id" : undefined}
                  title={titleFallback ? "这条会话还没有标题（显示的是会话 id）" : undefined}>{title}</span>
              </span>
            )}
            {/* 副行用 nav-muted 而不是 ink-500：ink-500 在 wash-hover / wash-selected 的合成底上
                只有 4.10 / 4.03（浅色），低于 AA 4.5；nav-muted 达标（见 tokens.css 的头注）。 */}
            <span className="flex min-w-0 items-center gap-1.5 text-micro text-nav-muted">
              {participants}
              <span className="min-w-0 truncate">{meta}</span>
            </span>
          </span>
        ) : children}
      </div>
      {/*
        * 槽 + 覆盖层：状态与动作叠在同一格，格宽 = 两者较宽者 ——
        * 状态和按钮都不会"额外占一个固定空间"；hover 时状态淡出、动作淡入。
        *
        * 动作是主点击区的**兄弟**（不嵌套、不抢行的点击）。
        *
        * ## `actionsAlwaysVisible`（Task 0016 · P7-S1）—— 与 Task 0017 的覆盖层合并后保留
        *
        * 触发条件是**调用方所在表面没有 hover**（典型：手机抽屉里"点一下就导航走"的行）。
        * 那类行里焦点不会停留，而 `[@media(hover:none)]` 分支挂在 `group-focus-within` 上
        * → 动作永远不可见、也点不到（`pointer-events-none`）。实测：手机上的 ⋯ 按钮存在但
        * 点击穿透到行，用户看到的是"点了一下就进了会话"。
        *
        * 打开时：状态隐藏、动作常显且可点（`opacity-100 pointer-events-auto`）；
        * 关闭时：完全沿用 Task 0017 的覆盖层与"不画底色"约定（底色由行根画一次）。
        */}
      {/*
        * 槽宽 = **status 的内容宽**（Task 0010，2026-12-08 用户拍板 A）。不再预留固定宽度。
        *
        * 为什么改（实测）：两行制行原来恒定 `w-23`(92)（= 3×28 图标 + 2×2 gap + 4 pr，
        * 2026-11-16 Task 0017 按动作区真实宽度给的）。可静止时只显示状态——时间 ≈ 34px、
        * 状态点 12px——于是 **58–80px 是空的**，标题被白白裁短。用户截图里的
        * 「标题 ↔ 时间」大空白就是这个，且它违反 `specs/code/frontend/code.md` 2.28
        * 「行尾动作 hover 出现，**不占常驻空间**」。
        *
        * 现在：槽宽跟着 status 走（opacity 淡出不释放布局 → hover 前后几何不变），
        * 动作区仍是 `absolute right-0` + 92 宽（数值不变，只是不再常驻），
        * **hover 时向左压住标题尾部** ≈ (92 − 槽宽)。
        *
        * **覆盖是预期行为，不是缺陷** —— 不要把它改回常驻占位：
        * Slack / Discord / Linear 的行尾动作都压在内容上；用户 2026-12-08 在
        * 「槽宽按内容、hover 时动作覆盖」与「常驻占位」之间选的是前者。
        * 门禁是 `ui-contract`「静止时动作区不参与布局 + 槽宽 ≈ 状态宽」，
        * **不再**断言「动作区不压标题」（那条断言的来历见 `frontend/test/ui-contract.mjs`）。
        */}
      <span className="relative flex shrink-0 items-center justify-end group/slot">
        {status !== undefined && (
          <span className={`flex min-w-0 items-center transition-opacity
            group-hover/row:opacity-0 group-has-[:focus-visible]/slot:opacity-0
            [@media(hover:none)]:group-focus-within/row:opacity-0 ${twoLine ? "pr-1.5" : "pr-1"}
            ${actionsAlwaysVisible ? "opacity-0" : ""}`}>{status}</span>
        )}
        {actions !== undefined && (
          /*
           * 覆盖层**不画底色**（层模型 L4）：它只负责让位与内容。
           * 参照 LobeHub `NavItem.tsx:44-60` @`867a15a`——它用
           * `mask-image` 淡出被遮的文字，注释原文：
           * 「Fade the covered text itself instead of painting a row-colored plate over it,
           *   so the overlay matches any row background (hover / active / none)」。
           * 我们照这件事做：底色由行根提供，覆盖层透明，因此任何主题/任何行底都正确。
           */
          <span className={`absolute right-0 flex items-center gap-0.5 pr-1 transition-opacity
            ${actionsAlwaysVisible
              ? "opacity-100"
              : `opacity-0 pointer-events-none
                 group-hover/row:opacity-100 group-hover/row:pointer-events-auto
                 group-has-[:focus-visible]/slot:opacity-100 group-has-[:focus-visible]/slot:pointer-events-auto
                 [@media(hover:none)]:group-focus-within/row:opacity-100 [@media(hover:none)]:group-focus-within/row:pointer-events-auto`}`}>
            {actions}
          </span>
        )}
      </span>
    </div>
  );
}

/**
 * 计数徽标的文本（`design-language.md` §5.2：超过 99 写 `99+`）。
 *
 * **一处实现**：导航轨角标、状态计数药丸、房间未读三种用法共用；
 * 以前 App 的 `CountBadge` 与 `NavRail` 各写了一遍三元式。
 */
export function badgeTextOf(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/**
 * 未读数字徽标（房间行 / 其它「有 N 条要你看」的位置）。
 *
 * 样式照 `design-language.md` §5.2：数字 + `success-soft` 底 + `success` 字 + `micro` + `tabular-nums`。
 * 与状态点**同槽互斥**——调用方在同一格只放其中一种（那里就一个含义）。
 */
export function UnreadBadge({ count, label }: { count: number; label?: string }) {
  if (count <= 0) return null;
  const text = `${count} 条未读`;
  return (
    <span role="status" aria-label={label ?? text} title={label ?? text}
      className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-success-soft px-1 text-micro font-medium leading-none tabular-nums text-success">
      {badgeTextOf(count)}
    </span>
  );
}

export function EmptyState({ icon, title, hint, action }: {
  icon?: ReactNode; title: string; hint?: string; action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
      {icon !== undefined && <span className="text-ink-300">{icon}</span>}
      <p className="text-body text-ink-700">{title}</p>
      {hint !== undefined && <p className="max-w-64 text-meta text-ink-500">{hint}</p>}
      {action !== undefined && <div className="mt-1">{action}</div>}
    </div>
  );
}

/**
 * 工作指示（全站唯一的旋转件）：淡轨道 + 弧。颜色跟 currentColor，尺寸只给三种。
 * 时长/缓动来自 tokens.css 的 --animate-arc（系统开启减少动态效果时自动停转）。
 */
export function Spinner({ size = 14, className = "" }: { size?: 12 | 14 | 16; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={`animate-arc shrink-0 ${className}`}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" opacity="0.18" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-1.5 px-2 py-1" aria-hidden="true">
      {Array.from({ length: rows }).map((_, index) => (
        <div key={index} className="h-7 animate-pulse rounded-control bg-hover" />
      ))}
    </div>
  );
}


/**
 * Tabs：真正的 tab 语义（APG）：tablist/tab/tabpanel、aria-selected、方向键/Home/End。
 * 与 Segmented 区分：Segmented 是“模式切换”，Tabs 是“分区切换”；两者命中区都至少 28px。
 */
export function Tabs<T extends string>({ value, options, onChange, label, idPrefix, block = false }: {
  value: T; options: { value: T; label: string }[]; onChange: (next: T) => void;
  label: string; idPrefix: string; block?: boolean;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const select = (index: number) => {
    const next = options[index];
    if (next === undefined) return;
    onChange(next.value);
    requestAnimationFrame(() => refs.current[index]?.focus());
  };
  return (
    /*
     * **窄容器降级**（Task 0023 · 修正批 1 · 规格缺口）：tab 文案**永不折行**。
     *
     * 现象（reviewer 实测 390 宽）：`动态 / 笔记` 折成两行，整条 tab 行从 44 变成两倍高，
     * 而它的高度是命中区契约的一部分（mobile.md §3：≥44）。折行还会让"同一行里 4 个 tab"
     * 变成参差不齐的两行，用户看到的是"这一排坏了"。
     *
     * 收敛在**这一个 primitive** 里（frontend 2.20：同一个能力只写一处，不在工作台单独加样式）：
     * - 文案 `whitespace-nowrap`（永不断字换行）；
     * - `block`（等分）时 `min-w-0 flex-1` + `truncate`：容器真的放不下就**省略号**，
     *   而不是把行撑高（等分是调用方明确要的形态，宽度不够只能省略）；
     * - 非 block（自然宽）时按钮 `shrink-0`，整条 tablist `max-w-full overflow-x-auto`：
     *   放不下就横向滚，高度不变。
     */
    <div role="tablist" aria-label={label} aria-orientation="horizontal"
      className={`inline-flex h-11 max-w-full shrink-0 items-center overflow-x-auto rounded-control bg-hover ${block ? "w-full" : ""}`}>
      {options.map((option, index) => (
        <button key={option.value} type="button" role="tab"
          id={`${idPrefix}-tab-${option.value}`}
          aria-controls={option.value === value ? `${idPrefix}-panel-${option.value}` : undefined}
          aria-selected={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          ref={(element) => { refs.current[index] = element; }}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") { event.preventDefault(); select((index + 1) % options.length); }
            else if (event.key === "ArrowLeft") { event.preventDefault(); select((index - 1 + options.length) % options.length); }
            else if (event.key === "Home") { event.preventDefault(); select(0); }
            else if (event.key === "End") { event.preventDefault(); select(options.length - 1); }
          }}
          className={`h-11 whitespace-nowrap rounded-control px-2.5 text-body transition-colors ${
            block ? "min-w-0 flex-1" : "shrink-0"
          } ${
            option.value === value ? "bg-surface text-ink-900 shadow-sm" : "text-ink-700 hover:text-ink-900"
          }`}>
          <span className="block truncate">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

/** 分段控件（渲染/源码、模式切换）：容器单色底，选中项浮白。 */
export function Segmented<T extends string>({ value, options, onChange }: {
  value: T; options: { value: T; label: string }[]; onChange: (next: T) => void;
}) {
  return (
    <div className="inline-flex shrink-0 items-center rounded-control bg-hover p-0.5">
      {options.map((option) => (
        <button key={option.value} type="button" onClick={() => onChange(option.value)}
          /*
           * 命中区（Task 0016 · P7-S3）：手机 44 / 桌面 28。
           * 改之前写死 `min-h-7`（28px）——设置页的"浅色/深色"分段实测 **46×28**，
           * 手指点不准（`mobile.md` §3：手机所有可点元素 ≥44）。
           */
          className={`min-h-11 px-2 text-micro transition-colors sm:min-h-7 rounded-inner ${
            option.value === value ? "bg-surface text-ink-900 shadow-sm" : "text-ink-500 hover:text-ink-900"
          }`}>
          {option.label}
        </button>
      ))}
    </div>
  );
}


/**
 * 会话行（收编自 groups-panel.tsx，Task 0015 · A2：跨文件使用的行组件归 design/ 注册表）。
 *
 * 结构（2026-11-09 两次审计的实证修正，迁移原样保留）：
 * - 双行 56：第一行只有标题；第二行 `[参与者头像] 对端 · Task · 状态`；
 * - 外层容器只管底色与 hover 分组；主点击区与动作区是**兄弟**（axe `nested-interactive`）；
 * - 状态槽与动作区叠同一格（槽宽 = 状态内容宽，Task 0010）：hover 状态淡出、动作覆盖，几何不随 hover 变；
 * - 副行用 nav-muted（ink-500 在 nav-accent/nav-selected 上不达 AA）；
 * - 内联重命名（Enter 提交 / Esc / 失焦取消）。
 */
/**
 * 会话行（双行 56）。
 *
 * 第一行：**只有标题**（"是哪件事"）——头像已移到第二行，
 * 因为它属于元信息，且左边 Agent 列已经表达了"和谁"。
 * 第二行：`[参与者小头像] 对端 · Task · 状态`（"和谁、属于什么、现在怎样"）。
 */
export function SessionRow({ selected, title, titleFallback, participants, meta, status, leading, onSelect, onRename, onHistory, onDelete, renameValue, renaming, onRenameChange, onRenameCommit, onRenameCancel, testId, readOnly = false }: {
  selected: boolean;
  title: string;
  titleFallback: boolean;
  /** 第二行开头的参与者头像（`ParticipantToken`）。 */
  participants: ReactNode;
  meta: ReactNode;
  status: ReactNode;
  /** 行首槽（Task 0008：会话树折叠开关或等宽空占位）。见 `Row` 的 `leading`。 */
  leading?: ReactNode;
  onSelect: () => void;
  onRename: () => void;
  onHistory: () => void;
  onDelete: () => void;
  testId?: string;
  renaming: boolean;
  renameValue: string;
  onRenameChange: (value: string) => void;
  onRenameCommit: (value: string) => void;
  onRenameCancel: () => void;
  /**
   * 只读（访客身份）：不渲染「会话历史/重命名/删除」三个动作。
   * 访客没有这些能力（后端也没有对应端点），出现就是假控件（2026-12-10 演示实测泄漏）。
   */
  readOnly?: boolean;
}) {
  /*
   * **薄包装，不是第二份实现**（Task 0017 · P3）。
   *
   * 合并前这里是独立实现（自己画底色、自己拼槽位），与 `Row` 方向相反：
   * `Row` 把悬停底画在主点击区（无圆角 → 方角块），这里画在行根（有圆角）。
   * 同一机制两份实现必然漂 —— 2026-11-16 用户截图就是它漂出来的（C201）。
   *
   * 现在只有 `Row` 一份实现（`variant="two-line"`）；本组件只保留"会话行专用的形状参数"。
   * 契约不变：`data-testid` 在行根、主点击区带 `role=button`、动作区是主点击区的兄弟。
   */
  return (
    <Row
      variant="two-line"
      selected={selected}
      testId={testId}
      title={title}
      titleFallback={titleFallback}
      participants={participants}
      meta={meta}
      status={status}
      leading={leading}
      renaming={renaming}
      renameValue={renameValue}
      onRenameChange={onRenameChange}
      onRenameCommit={onRenameCommit}
      onRenameCancel={onRenameCancel}
      actions={readOnly ? undefined : (
        <>
          <IconButton label="会话历史" size="sm" onClick={(event) => { event.stopPropagation(); onHistory(); }}><AppIcon name="history" size={14} /></IconButton>
          <IconButton label="重命名会话" size="sm" onClick={(event) => { event.stopPropagation(); onRename(); }}><AppIcon name="pencil" size={14} /></IconButton>
          <IconButton label="删除会话" size="sm" onClick={(event) => { event.stopPropagation(); onDelete(); }}><AppIcon name="trash" size={14} /></IconButton>
        </>
      )}
      onClick={onSelect}
    />
  );
}

/**
 * 开关（Switch，Task 0002 · 场景一 M1）。
 *
 * ## 为什么现在才加
 *
 * 之前"是/否"只有两种写法：设置页的 `<input type=checkbox>`（外观/交互分区）与
 * 自绘 `aria-pressed` 按钮。访客这一批一次出现 **三处同形开关**（Agent 对外、自动回复、
 * 注册需批准），再各写一遍就是规范 2.3 说的"第二次出现立容器"。
 *
 * ## 语义与几何
 *
 * - 语义：`role="switch"` + `aria-checked`（不是 `aria-pressed`——那是"按下的按钮"，
 *   开关是"有状态的设置项"，APG Switch 明确用 switch）；
 * - 命中区：桌面 28 高 / 手机 44 高（`h-11 sm:h-7`），轨道视觉 36×20（不承担命中）；
 * - 键盘：原生 `<button>`，Space/Enter 都触发；可访问名由调用方给（`label` 或外部 `<label>` 关联）。
 * - 颜色：开 = `accent-solid`（主操作语义），关 = `hover`（表面差）+ `ink-500` 圆钮。
 *   不用 success 绿：它在本系统里是"完成"的语义（状态徽标），不是"开启"。
 */
export function Switch({ checked, onCheckedChange, label, disabled = false, id, testId }: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  /** 可访问名（视觉上已有文字时由调用方用 `<label htmlFor>` 关联 `id`）。 */
  label: string;
  disabled?: boolean;
  id?: string;
  testId?: string;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label}
      {...(id !== undefined ? { id } : {})}
      {...(testId !== undefined ? { "data-testid": testId } : {})}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control transition-colors disabled:cursor-not-allowed sm:h-7 sm:w-auto sm:justify-start sm:px-0">
      <span aria-hidden
        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
          disabled ? "bg-hover" : checked ? "bg-accent-solid" : "bg-hover ring-1 ring-line"
        }`}>
        <span className={`absolute h-4 w-4 rounded-full transition-transform ${
          checked ? "translate-x-4 bg-white" : "translate-x-0.5 bg-ink-500"
        } ${disabled ? "opacity-50" : ""}`} />
      </span>
    </button>
  );
}
