# 架构规范

> 角色：架构 / 开发　类型：规范（架构）　状态：现行（2026-10-24）
>
> 场景与入口见仓库根 `AGENTS.md`；架构**现状**（实现位置、数据流）见 `knowledge/architecture/`；本文只写约束。

## 怎么用

新增机制/模块时先对照 §2；改 `.lifeos` 模板或协议结构时按 runbook 顺序走结构闸（`pnpm home:check` + `test/doc-links.test.mjs` + `test/home.test.mjs`）；违反 = 架构缺陷。

## 2 条文

### 2.1 模板 = 唯一事实源：家目录结构与目录说明来自 `.lifeos` 模板

- 规则：安装与启动只复制/校验，不解析生成；通用目录说明以 `interaction-harness/skeleton/` 为唯一来源；代码不另写第二份结构清单。
- 依据：案例 C001/C002/C109；机器检查：`pnpm home:check` + `test/home.test.mjs`。

### 2.2 协议 = 结构源：改结构先改协议/模板再落码

- 规则：`.lifeos` 模板/家目录结构/装配文件集任何变化必须同轮更新协议条文与对应测试；"协议不变、代码改结构"是违规并视为缺陷。
- 依据：案例 C109（协议四处对账）；用户裁决"结构即事实、协议不写悬念"。

### 2.3 Pi SDK 复用白名单：先找 SDK 公开接口再自写

- 规则：会话（SessionManager）、模型（ModelRuntime）、设置（SettingsManager）与事件名沿用 Pi；不自研会话/模型/事件命名；用 Pi 新能力先读类型声明 `node_modules/@earendil-works/*/dist/*.d.ts`（与运行时同版本）与 `node_modules/@earendil-works/pi-coding-agent/docs/`（42 篇包内文档）。
- 依据：底座约束（`knowledge/architecture/directory-structure.md`/`foundation.md`）；用户拍板（方案 E：Pi 的 tools/rules 原样回填）。
- 2026-11-25 更新：Pi 由 submodule 改为 **npm 依赖 1.6.0**（`b662503`），依据是 fork 无定制、上游 API 全兼容、npm 包自带 `dist/providers/data`（43 JSON，消除网络依赖）。查 API 一律指向已安装包的 `dist/*.d.ts` —— 它与运行时**同版本**，比源码仓更不会说谎。

### 2.4 装配每轮重读会话指针；Task 切换只影响下一轮

- 规则：扩展每次在 `before_agent_start` 从会话指针重新装配；当前这一轮已装配的内容不改；会话对 Task 的引用以 ID（NNNN）为准，切换不重建会话。
- 依据：案例 C098/C110（"假切换"）。机器检查：`pnpm test`（before_agent_start 用例）。

### 2.5 TypeScript 无 any；跨文件契约（补丁/流事件）有纯函数与类型层

- 规则：不用 any 规避设计问题；prompt 补丁、流事件映射、模型裁决写成纯函数并穷举测试。
- 依据：案例 C071/C106/C110/C111（纯函数化后的回归覆盖都抓到了返工）。机器检查：`pnpm typecheck`（any 0 处）+ `pnpm test`。

### 2.6 密级边界：密钥只进 `config/`；机器特定内容只进 `runbook/`；公开机制进 `knowledge/`

- 规则：知识按"能否定位/登录/干扰系统"判密；本机运维记录不入仓库模板；架构/需求/页面设计命名入 `knowledge/`。
- 依据：2026-10-21 远程访问文档判密（项目 task 0001/0002 系列）＋`knowledge/architecture/remote-access.md` 的边界行。

### 2.7 「从这个 Task 读哪一份文档」只有一个实现，校验器与业务层共用（必须）

- 场景：任何需要拿到 Task 的 `task.md` / `AGENTS.md` / 各文档的代码——装配、列表、`ensureDailyShard`、
  结构校验（`pnpm home:check`）。
- 规则：
  - **必须** 只经由 `src/task-doc-path.ts` 的 `taskDocRootOf(taskDir, scope, dirName)` 得到读根，
    再由它拼文件名；**必须不** 在别的模块里自己 `join(taskDir, "task.md")`。
  - **必须** 判据是"工作区里那份 `task.md` 在不在"（协议 §3.7「读侧能穿透」），
    **必须不** 用"`home/` 目录存不存在"当代替——工作区可能建了一半。
  - **必须** 让结构校验也走这条判定，并在两个根上都检查：文档树读工作区，
    `evidence/` 这类不进版本控制的读主区。
- 为什么：2026-11-19 实测（Task 0029）——`home-check.ts` 自己拼 `join(dir, "task.md")`，
  于是 42 条"Task 缺少 task.md / 缺少 AGENTS.md"、20 条 Task 骨架缺失、2 条"缺少默认 Task"
  全是假阳性（工作区里一直都有）。这类漂移**不会报错**：读主区读到的是"上次合并的版本"或空，
  校验器把"我看不到"当成"不存在"。
- 同族条文：`specs/code/api/api.md` 2.7（同一个对象只有一个形状、一处实现）。
- 机器检查：`test/home-check-worktree.test.mjs`（T-A 工作区形态不报、T-A 活性：工作区里真缺时必须报；
  把 `checkTask` 改回读主区 → 必红）。

### 2.8 程序写进主区的数据当场收干净：新增写入只提交自己的路径，存档例外必须 `-A`（必须）

- 场景：任何**程序自己**往主区（家目录仓 `~/.lifeos` / 项目仓主工作区）提交的动作。分**两类**，
  `-A` 用不用**按类**决定，不按"哪种写法更省事"决定：
  - **新增写入**（写什么提交什么）：建 `feature.json` 登记、daily 分片（默认 Task 没有家目录工作区时）、
    其它运行入口——写完**当场**收干净，只为自己的路径负责。
  - **存档**（把主区**此刻已有的全部改动**一并存下来）：`archiveIfDirty`（`src/task-worktree.ts:232-282`）
    在「建工作区前」做的那一次。它存在的理由只有一个：`git worktree add` **只从 commit 检出**，
    不把用户当前的手改一起存下，工作区就少文件且**不报错**。
- 规则：
  - 新增写入：**必须** 在**写成功之后立刻**提交（或明确说明为什么这里不提交），**必须不** 指望
    「下一次动作顺手收掉」——下一次可能是合并，而合并遇到脏主区会直接拒绝（用户被卡住，且看不出卡在哪）。
  - 新增写入：**必须** 只提交**自己写的那条/那批路径**（`commitMainPaths`，`src/task-worktree.ts:207-217`
    的 `git add -- <paths>`），**必须不** 用 `-A` 收别人的改动：主区里同时可能有用户的、别的程序的
    未提交内容，"替别人提交"会绕过检视。
  - 存档：**必须** `-A`（`src/task-worktree.ts:243`，带子检出排除与暂存后 mode 守卫），
    这是本条**唯一**允许 `-A` 的地方；**必须不** 把它当成通用写法抄到新增写入里。
  - 两类**必须** 共用**一处**提交实现 `commitStaged`（`src/task-worktree.ts:183-197`：身份
    `Life OS <lifeos@localhost>`、暂存区为空不提交、失败不抛）；新用途导出/复用它，
    **必须不** 另写一份 `git commit`。**合并不再存档**（2026-12-22 · P1′）：`task-merge.ts` 删掉了
    合入前的 `git add -A`+commit，现在两侧不干净就**拒**（`worktree-dirty` / `main-dirty`）——
    所以“工作区里的改动由合并顺手收掉”这条预期不再成立，Agent 必须自己提交。
  - **必须** 失败不阻断主流程（数据已经写下），但原因**必须**走 `skipped` 之类的可见通道
    （`specs/code/backend/code.md` 2.9：不静默吞错）。
- 为什么两条并存：它们的目的**相反**——新增写入要**可归因**（谁写的谁提交，不替别人收），
  存档要**完整**（用户手改一条不落地 = 丢数据，且不报错）。把前者当通用规则，存档就漏；
  把后者当通用规则，就替别人提交。
  2026-12-10 合并现场实测（reviewer `f-zczrijefjxbh/0001`）：条文写「不得用 `-A`」而
  `archiveIfDirty` 必须 `-A`，两条都成立、缺的是**适用范围**。此前依据：2026-12-09 三次实测
  （Task 0005 / case C168）——建 Task 的登记发生在「建工作区前存档」之后，于是每建一条 Task 主区就多一条
  未提交改动，紧接着的 `lifeos_merge` 家目录源必报 `dirty`，两份纯文档 Task 因此合并不了；
  2026-12-10 再实测（Task 0061）——默认 Task 没有家目录工作区时 daily 分片写主区（合并删除工作区之后这是**稳态**），
  一天一条 `??` 卡住所有人的合并入口。
- 存档之后仍要求内容可读：`-A` 会连**未解决的冲突标记**一起提交（C168 实测三条标记就是这样进的 main）。
  对策是合并约定（`specs/development-harness/development-harness.md` 7.9）+ 门禁（`src/conflict-markers.ts`），
  **不是**让存档放弃 `-A`。
- 不属本条：`src/review.ts:266,557` 的 `-A` 是把工作区快照进**临时 index**（`GIT_INDEX_FILE`），
  不产生提交、不碰主区提交历史。
- 机器检查：`test/task-main-clean.test.mjs`（MC-01 连建两条后主区为空、MC-02′ 提交后紧接合并能合入、
  MC-02″ 未提交被拒（worktree-dirty）、MC-03 登记失败不造空提交、MC-05 只提交给定路径）；
  `test/daily-commit.test.mjs`（DL-1 写分片后主区为空、DL-2 紧接着合并 `merged`、DL-3 只提交分片、
  DL-4 提交失败可见不阻断、DL-5 工作区形态不误提交）。
