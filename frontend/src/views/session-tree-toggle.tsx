import { AppIcon } from "../design/icons";
import { MicroButton } from "../design/ui";

/**
 * 会话树的折叠开关（Task 0008）：「箭头 + 整棵子树的条数」。
 *
 * 为什么用 `MicroButton`（`design/ui.tsx` 的 primitive）而不是自绘 `<button>`：
 * 控件纪律门禁 (`test/design-discipline.test.mjs`) 要求页面层不新增自绘按钮；
 * 这个控件的形状（密集小按钮 + 文字）正好是 `MicroButton` 的语义，只需加一档 `tone="nav"`：
 * 导航列底是 `nav-bg`，`text-ink-500` 在它上面 4.48:1（差 0.02 不达 AA），`nav-muted` 是 5.27:1。
 *
 * 为什么是「行尾常驻开关」而不是动作/状态：见 `Row` 的 `aside` 与 `02-design.md` §3.2 ——
 * `status` 在 hover 时淡出（要点的东西会消失）、`actions` 是 hover 才出现的覆盖层且已被图标钮占满。
 *
 * 为什么点击要 `stopPropagation`：它已经是主点击区的**兄弟**（规范 2.25），当前不会冒泡进
 * `openSession`；这里再挡一次是防"以后有人把它挪进行内"时静默变成误触
 * （点箭头打开会话 = 本任务明确禁止的行为，浏览器门禁用"零会话读请求"锁了这条）。
 */
export function SessionTreeToggle({ expanded, count, onToggle }: {
  expanded: boolean;
  count: number;
  onToggle: () => void;
}) {
  const label = `${expanded ? "收起" : "展开"} ${count} 个子会话`;
  return (
    <MicroButton
      tone="nav"
      data-tree-toggle=""
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
      /*
       * 常驻可见（不进 `status` 的 hover 淡出）。高度 28 = 与行内动作钮同档的密集控件
       * （WCAG 2.5.8 下限 24）；`tabular-nums` 防 1↔2 位数摆动时整行标题抖动。
       */
      className="inline-flex h-7 items-center gap-0.5 tabular-nums"
    >
      <AppIcon name={expanded ? "chevron-down" : "chevron-right"} size={12} aria-hidden="true" />
      <span>{count}</span>
    </MicroButton>
  );
}
