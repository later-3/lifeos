# 家目录审计与清理（home-audit / home-clean）

> 角色：架构　类型：知识（事实 + 契约）　状态：现行（2026-12-24 · 一切归家 C3 更新 tmp 老化口径）
> 来源：`scripts/home-audit.mjs` 头注、Task 0015（家目录瘦身）`02-design.md`（原契约文档，在 architect 的 Task 目录）；
> 本文是仓库模板里的**现行契约**——改判据 = 改契约，要同步本文 + `test/home-audit.test.mjs` + `test/reclaim.test.mjs`。

## 1 判据（契约）

| 分类 | 判据 | 动作 |
|---|---|---|
| **可回收** | `repo/` 分支已合并进 main **且** `git status` 为空 **且** 24h 内无写入 | `git worktree remove`（分支保留） |
| **需拍板·脏 repo** | 有未提交改动 | 永不自动删；先存档或丢弃 |
| **需拍板·文档未提交** | `home/` 有未提交改动 | 不是清理对象，是风险：合并前得先提交 |
| **需拍板·无主克隆** | `reference/<x>` 没有 `origin` | 用户定 |
| **需拍板·超期 tmp** | `tmp/<purpose>/<YYYYMMDD>/` 按**日期子目录**判（见 §2） | 用户定（`lifeos_reclaim scope=tmp`） |
| **必须留** | `home/`（Task 文档真身）、`sessions/`、运行态、`.git` | 从不删 |

- 冷期 24h（`COOLING_MS`）只延迟回收；超期 tmp 阈值 30 天（`STALE_TMP_MS`，`scripts/home-audit.mjs:26`）。
- 安全边界：`home-audit.mjs` **只读**（不写任何文件，`--json` 只打 stdout）。

## 2 tmp/ 按日期老化（C3 · feature f-qaw5zxw33ft5）

- **布局**：`<home>/tmp/<purpose>/<YYYYMMDD>/…`——`lifeos_reclaim` 的 tmp scope 口径
  （`src/reclaim.ts` 的 `scanTmp`）。测试的 run 根由 `scripts/run-tests.mjs` 落成
  `tmp/tests/<YYYYMMDD>/run-*`（C1）。
- **日期布局识别**：`tmp/<purpose>` 的直接子目录里存在**合法日历日** `YYYYMMDD`
  （与 `parseDateSegment` 同口径：`20260230` 不算；`scripts/home-audit.mjs` 的 `isDateSegment`）。
- **老化单元**：
  - 日期布局：每个日期子目录一个单元，`stale = now - 日期子目录 mtime > STALE_TMP_MS(30 天)`；
    `bytes = du` 的子树体积。purpose 行 `tmp[].stale = 任一日期子项 stale`——
    **不再用 purpose 自身 mtime**（那会把整棵 `tests` 绑成一个寿命，G3 不成立）。
  - 非日期布局（`tmp/<purpose>` 下无日期子目录）：沿用旧判据——purpose 自身一个单元，
    `now - purpose mtime > 30 天`。
- **与 `lifeos_reclaim` 的关系**：reclaim 的年龄判据是**树里最迟 mtime**（`treeStat.newestMs`，
  `src/reclaim.ts:239-275`），home-audit 看**日期子目录自身 mtime**（只读观测、不递归 stat）。
  正常使用一致（新建 `run-*` 会刷新日期目录 mtime）；**有权删的判定只在 reclaim**，home-audit 只提示"需看"。
  删除单位是**整个日期目录**（不是单个 `run-*`）。

## 3 `--json` 契约（给 Agent / 巡检 / `home-clean` 读）

既有字段**只加不改**：

- 顶层：`home` / `generatedAt` / `totalBytes` / `breakdown`（含 `tmpBytes`）/ `counts`（含 `staleTmp`）/
  `reclaimable` / `needsDecision`（`dirtyRepo` / `uncommittedDocs` / `referenceOrphans` / `staleTmp`）/
  `reference` / `tmp` / `runtime` / `biggestWorktrees`。
- `tmp[]`：`tmp/` 直接子目录行 `{ name, path（相对 home）, bytes, stale, dated }`；
  `dated: true` = 该 purpose 是日期布局，`stale` 为任一日期子项 stale。
- `needsDecision.staleTmp[]`：**stale 老化单元** `{ name, path（绝对）, bytes }`；
  日期布局下 `name = "<purpose>/<YYYYMMDD>"`（如 `tests/20260101`），非日期布局下 `name = "<purpose>"`；
  日期布局时不再把整个 purpose 另列一次（不重复计字节）。
- `counts.staleTmp` = `needsDecision.staleTmp.length`（stale 单元数）。
- **C3 新增** `tmpChildren[]`：日期子项 `{ name: "<purpose>/<YYYYMMDD>", purpose, stamp, path（相对 home）, bytes, stale }`。

消费方：`scripts/home-clean.mjs` 只读 `reclaimable` 与 `needsDecision.dirtyRepo`（不读 tmp 字段）。

## 4 人读输出

- 分项 `tmp/` 一行：总字节 + 项数（有日期子项时带个数）。
- `=== tmp/ 日期子项 ===`（有日期子项时）：每行 `体积  <purpose>/<YYYYMMDD>  超 30 天|未超龄`。
- 「需你拍板」：`超 30 天的 tmp N 个` 列 stale 单元；`=== 三行判据 ===` 的计数同 `counts.staleTmp`。

## 5 失效条件

- 改 `STALE_TMP_MS` 或 `lifeos_reclaim` 的 tmp scope 布局 / 年龄判据 → 同步本文 +
  `test/home-audit.test.mjs` + `test/reclaim.test.mjs`。
- `tmp/tests` 的 run 根布局变了（C1 的 `scripts/run-tests-core.mjs`）→ 同步 §2 布局一句。
