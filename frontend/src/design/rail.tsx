import type { ReactNode } from "react";
import { badgeTextOf } from "./ui";

/**
 * 左侧图标轨（Task 0009 · 布局模型 L1，2026-11-09 用户二次裁决后定稿）。
 *
 * **两类开子**（这是本产品与 LobeHub 那类产品的差异点）：
 * - `mode: "toggle"` = **列开关**：助手 / 会话。高亮 = 该列**已展开**（`aria-pressed`），
 *   点击逻辑 = **切换该列**（开着就收起、收起就展开），不涉及页面切换。
 *   为什么保留两个而不是合成一个“对话”tab：Agent × Project × Session 三级结构里，
 *   助手列与会话列是两个**可各自收起**的列（用户 2026-11-09：「这里的会话按钮还是不能少的，
 *   这是我们跟其他的项目不一样的」），合成一个 tab 会把两个独立能力压成一个开关。
 * - `mode: "tab"`（默认）= **功能页**：设置。高亮 = 当前所在页（`aria-current="page"`）。
 *
 * 分组（novu `navigation-group.tsx:33-38`）：业务列在一组、系统页推底（`mt-auto`，同 novu `last:mt-auto`）。
 * 数值（layout-model §3）：轨宽 44、图谱 16、命中盒 36、角标用**边框式**（Hoppscotch `TabsNav.vue:96-104`）。
 *
 * 激活态**不用** `accent` / `accent-soft`（2026-11-09 实测修正）：中性预设 `accentC = 0` 时
 * accent 退化成中灰 L\*48.8，比未选中图标的 `ink-500`（L\*42）**还浅** —— 唯一的信号只剩
 * 底色 3.8 的 ΔL\*（列表行是 8.5），方向还是"变亮"（三家都是变暗/变亮但更强）。
 * 现在改用与列表行**同一套选中语言**：底色 `nav-selected` + 文字升到 `ink-900`（L\*42 → 18，互比 2.34）。
 * 两个通道都活，且与 ② 区的选中语义一致（layout-model §3「竖向 rail 用底色 + 图标变色」）。
 */
export type RailTab = {
  key: string;
  label: string;
  icon: ReactNode;
  /** 列开关：该列是否已展开；功能页：是否当前页；动作：无状态 */
  active: boolean;
  /**
   * `toggle` = 列开关（aria-pressed）；`tab` = 功能页（aria-current）；
   * `action` = **动作**（不是页面，也不是开关 —— 点击执行一个动作后返回，rail 无状态变化）。
   *
   * **为什么要第三类**（Task 0023 · S1，architect 拍板 (a)）：「⊞ 写一条」点击后弹模态，
   * 点击者**没有进入任何页面** —— 写成 `tab` 会有人给它 `aria-current="page"`（撒谎：我没有在某个页面上），
   * 写成 `toggle` 会有人给它 `aria-pressed`（撒谎：它不是开关）。类型上给三选一，
   * 误用的唯一出路是显式写 `mode:"action"`，写错就是 typecheck 红。
   */
  mode?: "toggle" | "tab" | "action";
  onClick: () => void;
  /** 未读数（>0 显示角标） */
  badge?: number;
};

export type RailGroup = { id: string; items: RailTab[];
  /**
   * 组后加分隔线（Task 0023 · S1 工作台）：rail 顶部「我」与业务列之间的一条 20px 细线
   * （demo 已验证的形态，14-final-design §2.1 的 ┄）。为什么要显式 prop 而不是看位置猜：
   * 分隔是**语义**（身份区 ≠ 业务区），不是装饰——由调用方声明，不靠 NavRail 猜第几组。
   */
  sep?: boolean; };

export function NavRail({ groups, bottom }: {
  groups: RailGroup[];
  /** 底部系统区（设置等），与业务区开（novu 的 last:mt-auto 同法） */
  bottom?: RailTab[];
}) {
  const item = (tab: RailTab) => {
    const isToggle = tab.mode === "toggle";
    const isAction = tab.mode === "action";
    // aria 语义唯一映射：toggle=pressed（开关）/ tab=page（位置）/ action=两者都不给
    // （动作不驻留：点击后弹模态并返回，rail 上没有“当前在某某”或“某某已开启”的事实）。
    const aria = isToggle
      ? { "aria-pressed": tab.active }
      : isAction
        ? {}
        : { "aria-current": tab.active ? ("page" as const) : undefined };
    return (
      <button key={tab.key} type="button" onClick={tab.onClick}
        aria-label={isToggle ? (tab.active ? `收起${tab.label}` : `展开${tab.label}`) : tab.label}
        {...aria}
        title={isToggle ? (tab.active ? `收起${tab.label}列` : `展开${tab.label}列`) : tab.label}
        // hover 反馈对**两种状态都给**，且用**叠加层**而不是换底色（2026-11-09 用户报"有时变有时不变"）：
        //
        // 旧写法只把 `hover:` 放在未选中分支 → "已展开的列开关"（默认就是展开）hover 毫无反应，
        // 只有"未激活的设置"hover 变白底 —— 同一个轨里两种行为，用户当然判定是 bug。
        //
        // 为什么不能直接写 `hover:bg-xxx`：它会**整体替换**底色，选中态一 hover 就丢了（=闪）。
        // 所以 hover 用一层 `ink-900/6` 的叠加：
        //   浅色下 ink-900 是近黑 → 底色变暗 3.2–3.4（选中/未选中一致）；
        //   深色下 ink-900 是近白 → 底色变亮 4.4–6.4（同向、同样明显）。
        // 一套规则在 2 个状态 × 2 种深浅色下都成立，不需要为每个分支各写一遍。
        className={`group relative flex h-9 w-9 items-center justify-center rounded-control text-ink-500 transition-colors hover:text-ink-900 ${
          tab.mode !== "action" && tab.active ? "bg-wash-selected text-ink-900" : ""
        }`}>
        <span aria-hidden
          className="pointer-events-none absolute inset-0 rounded-control bg-ink-900/6 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
        <span className="relative">{tab.icon}</span>
        {tab.badge !== undefined && tab.badge > 0 && (
          <span className="pointer-events-none absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-nav-edge bg-surface px-1 text-micro font-semibold tabular-nums text-ink-900">
            {badgeTextOf(tab.badge)}
          </span>
        )}
      </button>
    );
  };

  return (
    <nav aria-label="左侧图标轨"
      className="flex w-11 shrink-0 flex-col items-center border-r border-nav-line bg-nav-edge py-1.5">
      {groups.map((group) => (
        <div key={group.id} className="flex flex-col items-center gap-1">
          {group.items.map(item)}
          {group.sep === true && <span aria-hidden className="my-0.5 h-px w-5 bg-nav-line" />}
        </div>
      ))}
      {bottom !== undefined && bottom.length > 0 && (
        // 系统区推到底（不写死高度：用 flex 占位，与 novu `last:mt-auto` 同效）
        <div className="mt-auto flex flex-col items-center gap-1 pt-1">
          {bottom.map(item)}
        </div>
      )}
    </nav>
  );
}
