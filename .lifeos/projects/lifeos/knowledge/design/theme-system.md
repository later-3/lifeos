# 主题系统（现状事实）

> 角色：知识　类型：架构现状　状态：现行（2026-11-14，Task 0015 落地后）
> 本文只写**现在是什么**。为什么这样做见 `specs/code/frontend/code.md` 2.16–2.20；参考出处见 `knowledge/reference-baseline.md`「组件契约与主题架构」节。

## 1 一句话

**主题 = 一份数据包**（`ThemePack`）；引擎是**生成器**；外部主题（VSCode/Obsidian）经**转译器**变成包；**派生层**补齐缺省变量；**校验器**是门禁。用户选的任何主题（内置/导入/自定义）都走同一条应用链路。

## 2 数据链路

```text
外部主题源                  转译器                          主题包（数据）
VSCode *.json ──┐   theme-translators.ts          ┌─ ThemePack
Obsidian *.css ─┼─→  translateVscodeTheme()  ──────┤   · meta{name,source,sourceRef}
                │   translateObsidianTheme()      │   · modes{light,dark}  → 59 个契约变量
                │    extractVscodeSeed()          │   · seedThemeState?（VSCode 种子 → 走引擎再生）
内置 5 预设 ─────┘   （ThemeState 滑块）           │   · fonts?{sans,mono}
                                                  │   · icons?{set}
                                                  └───────────────────────────┐
                                                                              ↓
                                         theme-derive.ts  derivePack()  派生补齐缺失变量
                                                                              ↓
                                         theme-package.ts validateThemePack()  校验（对比度/方向/契约外）
                                                                              ↓
                                         applyThemePack(pack, mode, state)  写 :root
                                                                              ↓
                                         所有组件只吃语义 utility（bg-surface / text-ink-900 …）
```

## 3 关键文件

| 文件 | 职责 |
|---|---|
| `frontend/src/design/theme.ts` | 引擎：`ThemeState` → `Palette`（OKLCH→hex，对比度二分保证 AA）；`VAR_MAP` = **契约变量名与引擎字段的唯一映射**；`applyTheme()` 写 `:root` |
| `frontend/src/design/tokens.css` | 契约变量的**静态首帧值**（与引擎 light 输出逐 hex 一致，`design-system.test` 锁） |
| `frontend/src/design/theme-package.ts` | `ThemePack` 类型、`validateThemePack()`（覆盖度/对比度分级/深浅方向/契约外拦截）、`applyThemePack()`、包持久化（localStorage） |
| `frontend/src/design/theme-translators.ts` | VSCode JSON / Obsidian CSS → `ThemePack`；`extractVscodeSeed()` 把 VSCode 色板反推成 `ThemeState` 走引擎再生 |
| `frontend/src/design/theme-derive.ts` | 派生层：外部主题只给部分变量时，按 10 组规则从种子推（文字档/hover 台阶/soft 底/语法族/批注族…），**只补不改** |
| `frontend/src/design/theme-preview.tsx` | 设置页的**活组件**预览（13 类 primitive），随主题实时变 |
| `frontend/src/design/preloaded-themes.json` | 预置 8 个主题包（4 VSCode + 4 Obsidian，已派生前的原始包） |
| `frontend/index.html` | boot 脚本：React 之前按 localStorage 写首帧色（含激活的外部主题包）+ 同步 `theme-color` |
| `frontend/src/settings-surface.tsx` | 设置页：统一主题列表（Popover 选择器）+ 自定义（改色→存为新主题）+ 导入外部主题 + 字体/图标集 |

## 4 覆盖度与质量数据（2026-11-14 实测）

| 主题 | 派生后覆盖度（59 契约变量） |
|---|---|
| VSCode 2026 Dark / Light、Monokai、Graphite Pie、Gruvbox | 100% |
| Minimal | 97% |
| Quiet Light | 92% |
| Sanctum | 86% |

- 派生前：7%–37%（VSCode 只表达 22 个、Sanctum 只有 4 个）。
- 每个派生项都带**规则说明**（`deriveReport`），未映射项进 `dropped` 报告（零静默）。

## 5 内置主题与用户主题

- **内置**：5 个预设（纯中性 / 冷蓝 / 暖砂 / 樱花 / 墨绿）——走 `ThemeState` 滑块，引擎实时派生。
- **预置外部**：8 个（上方表格）——在 `main.tsx` 首帧前写入 localStorage，boot 脚本可读。
- **用户导入**：设置页粘贴 VSCode JSON 或 Obsidian CSS → 转译 → 校验 → 预览 → 保存。
- **用户自定义**：改主色/底色 → 取名字 → 保存为新主题（进同一列表）。

## 6 门禁（机器检查）

| 命令 | 拦什么 |
|---|---|
| `pnpm lint:tokens` | 页面层字面量颜色/任意值（颜色源文件白名单：`theme*.ts` / `tokens.css`） |
| `pnpm lint:icons` | 页面层直引图标库（唯一入口 `design/icons.tsx`） |
| `pnpm lint:primitives` | 页面层自绘 `<button>`（白名单每条必须写理由） |
| `pnpm design:list` | 组件清单与 `design/AGENTS.md` 自动段（快照测试会红） |
| `test/theme-coverage.test.mjs` | 8 主题覆盖度 ≥85%、只补不改、派生不新增强对比度违规 |
| `test/design-system.test.mjs` | 引擎 light 输出 ↔ tokens.css 静态值逐 hex 一致；全族对比度矩阵；LAYER ↔ CSS 变量一致 |
| `test/refresh-no-jump.test.mjs` | 三件零跳变（颜色/内容/布局）的结构断言 |
| `test/boot-theme.test.mjs` | boot 脚本与引擎同源 |

## 7 已知边界

- **Obsidian 深层 `var()` 链**：部分主题的 `--background-primary` 是 `hsl(var(--base-h), var(--base-s), var(--base-l))` 多层插值，v1 解析到第 5 层仍失败的走兜底 + 报告。
- **语法高亮**：VSCode 的 `tokenColors` 只按 8 个 scope 前缀匹配（`comment/string/number/constant/function/type/keyword/punctuation`）；更细的 scope 不映射。
- **Obsidian 不转译语法色**（它没有这套变量），保留我们默认深浅两套。
- **质感层**（圆角/阴影/字距/动效）目前不随主题包走，仍是引擎全局一套（L3）。
