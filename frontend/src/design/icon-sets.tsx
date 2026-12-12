/**
 * 多图标集注册表（Task 0015 · S3；Task 0016 · P2-S1 改为命名导入）。
 *
 * A1 建立了"语义名 → 组件"的单源映射；本文件把它扩成**多源**：
 * tabler（默认）/ lucide / phosphor。每个语义名在每个源里都有一条映射（缺项显式写 null）。
 *
 * 纪律（与 Twenty 的字典纪律同源）：
 * - 页面层仍只用 `AppIcon name="..."`，**不感知图标集**；
 * - 换集只改这里 + 主题包的 `icons.set`；
 * - 某源缺某个语义名 → 回退 tabler + 控制台 warn（不静默、不空白）。
 *
 * ## 为什么这里只剩"数据"（Task 0016 · P2-S1）
 *
 * 改之前：`import * as Tabler/Lucide/Phosphor` + `lookup(bag, name)` 动态索引。
 * tree-shaking 对动态索引失效 → **三个库整包进首屏 8572 KB**（主 chunk 9.27 MB 的 ≈87%–92%），
 * 而我们只用 41 个语义名。命名导入后实测 **136 KB / 33 KB gzip**。
 *
 * 现在：本文件**只保留两张事实表**（语义名 → 字符串名，人工维护），
 * 真正的具名 import 与三个静态对象由 `scripts/gen-icon-sets.mjs` 从这两张表 + `icons.tsx` 的 ICONS 生成，
 * 拆在三份 `icon-sets.{tabler,lucide,phosphor}.generated.ts` 里。改了表就 `pnpm gen:icons`；`pnpm lint:icons` 会检查三者一致。
 *
 * 为什么拆三份（Task 0003 · P7）：只有 tabler 是默认集、首屏必需；lucide / phosphor 只在用户切换后需要，
 * 由本文件 `import()` 按需加载（P1 实测两套合占首屏 ≈29.5 KB gzip）。加载完成前 `AppIcon` 回退 tabler，
 * 加载完成后 context 的 `ready` 变化触发一次重渲染。
 *
 * 为什么是"两张字符串表 + 生成"而不是"手写 123 个具名 import"：
 * 手写会让"加一个语义名"变成三处手工同步的活（且忘了不报错）；
 * 生成 + `--check` 把这件事变成机器检查。
 */
import type { IconName } from "./icons";
import { TABLER_ICONS, type IconComponent } from "./icon-sets.tabler.generated";
import { pickFrom } from "./icon-sets-resolve";

export type IconSetId = "tabler" | "lucide" | "phosphor";

export const ICON_SET_LABELS: Record<IconSetId, string> = {
  tabler: "Tabler（默认）",
  lucide: "Lucide（shadcn / Cal.com）",
  phosphor: "Phosphor（六字重）",
};

type AnyIcon = IconComponent;
type LazySetId = "lucide" | "phosphor";

/** 非默认两套的懒加载表：键存在 = 已加载（加载完成前 `iconOf` 返回 null，AppIcon 回退 tabler）。 */
const lazyTables: Partial<Record<LazySetId, Readonly<Record<string, IconComponent | null>>>> = {};
/** 正在进行的 `import()`：同一个集只发一次请求，失败后移除以便重试。 */
const loading = new Map<LazySetId, Promise<void>>();

/** 某图标集是否已可用（tabler 永远可用）。 */
export function iconSetLoaded(set: IconSetId): boolean {
  return set === "tabler" || lazyTables[set] !== undefined;
}

/** 按需加载非默认图标集；重复调用幂等。 */
export function ensureIconSet(set: IconSetId): Promise<void> {
  if (set === "tabler" || lazyTables[set] !== undefined) return Promise.resolve();
  const pending = loading.get(set);
  if (pending !== undefined) return pending;
  const load = set === "lucide"
    ? import("./icon-sets.lucide.generated").then((module) => { lazyTables.lucide = module.LUCIDE_ICONS; })
    : import("./icon-sets.phosphor.generated").then((module) => { lazyTables.phosphor = module.PHOSPHOR_ICONS; });
  const settled = load.finally(() => { loading.delete(set); });
  loading.set(set, settled);
  return settled;
}

/**
 * 语义名 → lucide 组件名（`null` = 该源缺此项，AppIcon 回退 tabler）。
 * 键类型是 `IconName`（= `keyof typeof ICONS`）：加语义名时漏了这张表，typecheck 直接红。
 */
const LUCIDE_MAP: Record<IconName, string | null> = {
  adjustments: "SlidersHorizontal",
  "adjustments-horizontal": "SlidersHorizontal",
  alert: "AlertCircle",
  "arrow-down": "ArrowDown",
  "arrow-left": "ArrowLeft",
  "arrow-up": "ArrowUp",
  bell: "Bell",
  check: "Check",
  "chevron-down": "ChevronDown",
  "chevron-left": "ChevronLeft",
  "chevron-right": "ChevronRight",
  "chevrons-down": "ChevronsDown",
  "chevrons-up": "ChevronsUp",
  copy: "Copy",
  file: "File",
  "file-text": "FileText",
  folder: "Folder",
  "folder-open": "FolderOpen",
  "folder-plus": "FolderPlus",
  "git-compare": "GitCompare",
  history: "History",
  info: "Info",
  language: "Languages",
  "layout-sidebar-right": "PanelRight",
  menu: "Menu",
  "message-circle": "MessageCircle",
  minus: "Minus",
  palette: "Palette",
  pencil: "Pencil",
  photo: "Image",
  plug: "Plug",
  plus: "Plus",
  refresh: "RefreshCw",
  selector: "MousePointer2",
  settings: "Settings",
  "text-wrap": "WrapText",
  tool: "Wrench",
  trash: "Trash2",
  upload: "Upload",
  users: "Users",
  wand: "Wand2",
  x: "X",
};

/** 语义名 → phosphor 组件名（同上）。 */
const PHOSPHOR_MAP: Record<IconName, string | null> = {
  adjustments: "Sliders",
  "adjustments-horizontal": "Faders",
  alert: "WarningCircle",
  "arrow-down": "ArrowDown",
  "arrow-left": "ArrowLeft",
  "arrow-up": "ArrowUp",
  bell: "Bell",
  check: "Check",
  "chevron-down": "CaretDown",
  "chevron-left": "CaretLeft",
  "chevron-right": "CaretRight",
  "chevrons-down": "CaretDoubleDown",
  "chevrons-up": "CaretDoubleUp",
  copy: "Copy",
  file: "File",
  "file-text": "FileText",
  folder: "Folder",
  "folder-open": "FolderOpen",
  "folder-plus": "FolderPlus",
  "git-compare": "GitDiff",
  history: "ClockCounterClockwise",
  info: "Info",
  language: "Translate",
  "layout-sidebar-right": "SidebarSimple",
  menu: "List",
  "message-circle": "ChatCircle",
  minus: "Minus",
  palette: "Palette",
  pencil: "PencilSimple",
  photo: "Image",
  plug: "Plugs",
  plus: "Plus",
  refresh: "ArrowsClockwise",
  selector: "Cursor",
  settings: "Gear",
  "text-wrap": "TextAlignLeft",
  tool: "Wrench",
  trash: "Trash",
  upload: "UploadSimple",
  users: "Users",
  wand: "MagicWand",
  x: "X",
};

/**
 * 取某图标集下的组件；缺项返回 null（调用方回退 tabler）。
 * 非默认集尚未加载时也返回 null——调用方先用 tabler 渲染，加载完成后重渲染。
 */
export function iconOf(set: IconSetId, name: string): AnyIcon | null {
  const table = set === "tabler" ? TABLER_ICONS : lazyTables[set];
  return table === undefined ? null : pickFrom(table, name);
}

/**
 * 覆盖度报告：每个源缺哪些语义名（契约测试用；也用于设置页提示）。
 * 来源是**字符串表**而不是组件表：非默认套未加载时也要能报“缺哪几个”（设置页不需要先加载库）。
 */
export function iconSetCoverage(): Record<IconSetId, { total: number; missing: string[] }> {
  const names = Object.keys(TABLER_ICONS) as IconName[];
  const missingOf = (map: Record<IconName, string | null>) => names.filter((name) => map[name] === null);
  return {
    tabler: { total: names.length, missing: [] },
    lucide: { total: names.length, missing: missingOf(LUCIDE_MAP) },
    phosphor: { total: names.length, missing: missingOf(PHOSPHOR_MAP) },
  };
}
