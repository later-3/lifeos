# 开发 Life OS 时怎么遵守交互 harness

> 角色：开发规范　类型：操作　状态：现行（2026-10-23，按协议重写）
>
> 前提：开发 Life OS 的过程本身也是“一个 Agent 与用户在一个项目里工作”，因此**也按协议走**。协议正文只在 `~/.lifeos/interaction-harness/protocol.md`，本文只写**开发时的落点与动作**。

## 1 每一层的落点（协议 §4.2）

| 层 | 位置 | 开发 Life OS 时放什么 |
|---|---|---|
| 共享 workspace | `~/.lifeos/projects/workspace/` | 跨项目通用的飞轮、概念、规范（如协作规范） |
| 共享项目 `lifeos` | `~/.lifeos/projects/lifeos/` | 本项目的设计、规范、知识、待办、项目飞轮、项目概念 |
| Agent × 项目 | `~/.lifeos/agents/<id>/projects/lifeos/` | 该 Agent 在 Life OS 上的会话与 Task |
| Task | `…/tasks/NNNN-标题/` | 一件具体工作：目标、过程、沉淀、状态 |

仓库里的 `.lifeos/projects/lifeos/` 是这些内容的**模板来源**；安装后即为 `~/.lifeos/projects/lifeos/`。改规范时改仓库里的原文件，并同步安装副本（或重装），不在两份之间各改一点。

**同步是「部署动作」，不是内容改动（必须，2026-11-19 修订，Task 0004）**：

- **必须** 改完模板后**报告需要同步**，由程序执行同步；Agent **不得** 用 `cp` 直接写安装副本。
  理由：① 同步是部署动作，不是内容改动；② 工具层守卫（Task 0004 · P4）会拒主区写入——
  直接 `cp` 到 `~/.lifeos/projects/lifeos/` 正是被拒的那一类（主区共享层只由合并写入）。
- **必须** 交由程序同步前先确认"仓库这份是要落地的那一代"（`diff -rq` 看清差哪些；
  **禁止**不带 `-n`、不先 `diff` 就整目录覆盖：它会用仓库的旧一代盖掉安装副本上更新的一代，已造成损失，见案例 C153）。
- **禁止**从 `~/.lifeos` 反向写回仓库（安装副本可以临时热修，但当天必须回写到仓库并再 diff 确认一致）。
- 改完跑 `pnpm home:check` 与 `test/doc-links.test.mjs`。

## 2 每轮要做的动作（协议 §3、§12）

| 动作 | 落点 |
|---|---|
| 新概念先写进所在层的 `concept-space.md`，再使用 | 项目概念在 `projects/lifeos/concept-space.md`；通用概念在共享 workspace |
| 闲聊、日常沉淀 | 默认 Task 的 `daily/<日期>.md`（按天，只追加） |
| 一件具体开发工作的过程与重要事项 | 该 Task 的 `log.md` |
| 正例/反例 | 发生的 Task 的 `cases/<日期>.md`（带编号，标签按需） |
| 可复用的结论 | 所在层的 `flywheel.md`（按协议 §3.1 的更新判据选层） |
| 遗留事项 | 所在层的 `todo/`；Life OS 的未实现登记在 `projects/lifeos/todo/todo.md` |
| 规范 | 对应层的 `specs/<主题>/`，逐层追加加载 |

## 3 Task 的开发约定

- 普通 Task 用 `lifeos_task_create` 建，编号连续（`NNNN-标题`），`task.md` 是唯一状态源；
- 开发类（`development`）：A 改产品行为、B 改协作规范、C 只出结论；必需文档见模板 `template.json`；
- 普通类（`general`）：只有背景与步骤，没有 `log.md`；
- 日常类（`daily`）只属于默认 Task，由系统维护，不手动新建。
- **开工前核基座**（必须）：工作区是**建 Task 那一刻**的提交；如果本 Task 依赖别的阶段（如 P1′ 合入 main），
  先跑 `git log --oneline -3 main` 与 `git merge-base --is-ancestor main HEAD` 确认已包含它，否则**先 rebase 再写**。
  反例见案例 C541：靠「文件里有、函数在」判断依赖是否已就位，写了两小时才发现基座早于前置阶段。

## 4 装配：这些内容怎样进入 Agent 的 prompt（协议 §9）

- 常驻：协议正文、协议目录说明；
- 规范：按 Agent 本身 → 共享 workspace → **Agent 默认 workspace** → 共享项目 → **feature** → Agent × 项目 → Task 的顺序逐层追加（不覆盖；完整口径见协议 §4.3）；
- 当前 Task：指针指向的那一个的 `AGENTS.md`、`task.md` 与类型规则；
- 其他层：只给说明文件索引，正文按需读取；
- 项目仓库自己的 `AGENTS.md`（仓库根）作为“项目规范”单独读取，不继承父目录。

## 5 提升：规范与飞轮怎么上移（协议 §11）

提升不是逐级搬家，看谁必须遵守：只有当前 Task 用 → 留 Task；同一项目的 Task 都用 → 共享项目；同一 Agent 跨项目用 → Agent 的默认 workspace；所有 Agent 用 → 共享 workspace。

动作固定为三步：

1. 把正文**移动**到目标层（规范到 `specs/`，飞轮到 `flywheel.md`），不复制；
2. 在源位置留一行指针（路径 + 一句话）；
3. 在目标层的 `specs/index.json` 登记（规范），再跑 `pnpm test` 与 `pnpm home:check`，确认新层被加载、旧层不再重复注入。

**案例、日志、待办不搬家**：它们留在发生的层；只有从它们提炼出的规范、飞轮可以提升。

## 6 结构检查

- 家目录结构改动后运行 `pnpm home:check`：说明文件缺失、旧结构残留、Task 编号与类型不一致、开发类缺 `log.md`、默认 Task 不唯一等都会报错。
- 安装测试与全流程模拟在 `test/home.test.mjs`、`test/protocol-flow.test.mjs`，改结构时要同步更新。

## 6.5 每件开发任务的固定纪律（2026-11-07 用户指示，必须）

用户 2026-11-07 的原话，逐条落成可检查的要求：

| # | 纪律 | 怎么检查 |
|---|---|---|
| 1 | **参考先查再写**：凡有同类场景，先读 Pi SDK / Pi Web / Pi agent / 顶级开源项目的对应源码，登记 repo + 分支 + commit + 日期 + 行号，写"借什么 / 不借什么" | 任务的参考文档（如 `02-references.md` / `07-references.md`）存在且每条写 `名字 @ commit` + **仓内相对路径**；`knowledge/references/baseline.md` 有对应场景行（副本登记在 `references/index.md`） |
| 1b | **参考要落到"一行"**：不是"我读了它的架构"，而是把参考实现里**那一段判定/渲染/分发分支整段抄下来**，逐行对照自己写的代码；对不上必须能说出理由，说不出就是没照做 | 任务文档里有"参考行 ↔ 我的行"的对照（含被否掉的差异与理由）；用户报告"你没参考 XX"时，能立刻指出参考的哪一行对应哪个文件 行号 |
| 1c | **一个错误前提往往产出多个现象**：用户一次报了两个以上"看起来无关"的现象时，先找它们的**共同前提**，再决定改哪里 | `log.md` 里对多现象报告写明"共同前提是什么"；案例按"一个前提 → 多个现象"组织而非按现象拆开 |
| 2 | **测试覆盖全部场景，且不依赖真模型**：用打桩三杆（挂起 / 失败 / 观察）在同一套 `pnpm test` 里跑完；真模型只用于最后的端到端人工验收 | 任务的测试矩阵文档；用例里不出现真实 provider / 真实 baseUrl / 网络 |
| 3 | **能做工具就做工具**：定位、核对、复用类能力落成 `scripts/` + `tools/<name>/AGENTS.md` + `package.json` 入口 + 自测，不留一次性排查 | `pnpm <name>` 能跑；工具目录有说明书；索引表有该行 |
| 4 | **案例必写**：每次"决策错了 / 返工 / 用户报告"都落 `cases/<日期>.md`，反例四段齐全（现象 → 问题 → 后果 → 纠正） | 案例文件存在且编号连续 |
| 5 | **用户指导意见写进文档，不靠记性**：用户新给的做事方式，先落到任务 `01-background.md` 的"已拍板决策"，再用到跨任务时提升到本规范或项目层 | 决策表里有出处（用户原话 + 日期） |
| 6 | **不需要用户介入的不请示**：只有"取舍 / 风险 / 不可逆 / 效果要看"时才停下来让用户拍板 | `log.md` 里每次停顿都写明"为什么这必须由用户定" |

## 7 并行开发与交付切换（Life OS 专属）

> 起因（2026-10-24）：Coder 在共享 worktree 上开发 Life OS，改前端导致用户页面白屏/语法错误，跑 build/test 触发重启——**开发实例与用户实例必须分开**。

### 7.1 主实例是用户的，不可动（必须）

| | 主实例（用户正在用的） | 开发实例 |
|---|---|---|
| 代码 | 主 worktree `/Users/xulater/Code/lifeos` | 本 Task 的 `repo/`（`<taskDir>/repo/`，`git worktree add`；历史 Task 在 `evidence/worktree/`，协议 §3.7） |
| 数据 | `~/.lifeos` | 独立 `LIFEOS_HOME=~/.lifeos-dev/<Task 编号>` |
| 后端 / 前端 | **43120 / 5173（保留号）** | 由 `node scripts/dev-port.mjs claim --worktree "<本 Task 工作区>"` 分配 |
| 日志 | `~/.lifeos/tmp/dev-supervisor/<YYYYMMDD>/lifeos-dev-supervisor.log` | `LIFEOS_SUPERVISOR_LOG=$LIFEOS_HOME/tmp/dev-supervisor/<YYYYMMDD>/lifeos-<Task 编号>.log` |

- **必须** 不占、不 kill、不写主实例的三样东西：43120/5173、`~/.lifeos`、主 worktree。冲突时改开发实例自己的一侧。
- **必须** 开发实例四件套齐全才算隔离：worktree + 独立 `LIFEOS_HOME` + 独立端口 + 独立日志（缺一即 C160 那种串线）。
- **必须** 动代码前先确认所在目录**就是本 Task 的 worktree**：`git -C <repo> branch --show-current` 应为 `dev/<agent>/<project>/<feature>/<NNNN>`（家目录工作区是 `task/…`）。同一 Agent × feature 下常有多个 Task 的工作区同时存在：切完 Task 写错一个文件，就会落在别的 Task 的 diff 里；写错之后环境未必让你删（实测 `rm`/`mv`/`node unlink` 全 EPERM），该工作区变脏 → 合并被拒（2026-12-22 案例 C545）。
- **必须** 端口只从工具取，不抄示例数字：`node scripts/dev-port.mjs claim --worktree "<本 Task 工作区>"`；收工 `release`。
  登记键是 **`<agentId>/<projectId>/<featureId>/<NNNN>`**（Task 0032 / Task 0055）：Task ID 只在 Agent × Project × feature 内唯一，裸编号或三段键都会让同号 Task 撞同一组端口（真实事故：同一 Agent 两个 feature 下的 `0003`）。
- **必须** 首次在新 worktree 里装独立家目录，不复制用户真实会话（C117）。
- **应该** 把 worktree / home / 端口写进当前 Task 的 `log.md`，便于交接。

### 7.1b 当前目录是权限边界（必须）

> 补充 §7.1：光"知道主 worktree 不能动"不够，要防的是**肌肉记忆在错误目录执行**。

- **必须** 任何破坏性命令之前先 `pwd` 并肉眼确认前缀：
  `~/.lifeos/agents/<agent>/projects/<project>/tasks/<NNNN>-*/`（工作区在它的 `repo/` 或 `evidence/` 下）。
  不是这个前缀 → 停手，不执行。
- **必须** 把下面的命令当作"只在开发 worktree 可用"的白名单：
  `rm -rf node_modules`、`rm -rf pi`、`git checkout -- pi`、`pnpm install`。
  它们的作用是"提交前清掉自己建的软链"——**主 worktree 里这些都不是软链，是用户的资产**。
- **必须** 不 `cd` 进主 worktree 做排查。查它用 `git -C /Users/xulater/Code/lifeos <只读命令>`，
  查文件用绝对路径 `ls /Users/xulater/Code/lifeos/node_modules/...`。
  **不切换当前目录**，就不会把危险命令留在主 worktree 的历史里。
- **应该** 开发 worktree 路径含全角括号与中文，终端提示符看不全 —— 正因如此，**不能靠"我应该在 worktree"的直觉**，
  只能靠 `pwd` 的显式确认。

**依据**：C166（2026-11-04，Task 0005）—— 在开发 worktree 里执行了几十次的
`rm -f node_modules frontend/node_modules`，某次在 `cd` 到主 worktree 排查后原样重放，
删掉了用户的依赖。主实例当时仍在内存里运行，**一旦重启就会起不来**；是在继续排查时才发现的。

**命令与步骤见** `projects/lifeos/tools/dev-port/AGENTS.md`（按需读，不常驻）；端口事实以 `knowledge/architecture/foundation.md` 为准。

### 7.1c Task 工作区与实例收尾（必须）

**工作区**（协议 §3.7）：建 Task 时自动建两个，改动只在这里发生。

| 工作区 | 位置 | 分支 |
|---|---|---|
| 项目仓 | `<taskDir>/repo/` | `dev/<agent>/<project>/<feature>/<NNNN>`（历史 Task 为 `evidence/worktree/`） |
| 家目录仓 | `<taskDir>/home/` | `task/<agent>/<project>/<feature>/<NNNN>` |

> 分支名带 agent 与 project 是协议 §3.7 的要求（Task ID 只在 Agent × Project 内唯一）；
> 本文 2026-11-10 版写的是 `dev/<NNNN>-<slug>`，与实现不符，本次对账更正。

- **必须** 不在主区直接改：文档改 `<taskDir>/home/…`，代码改 `<taskDir>/repo/…`；主区 `git status` 应恒为空。
- **必须** 合并只由用户触发（检视通过）：`git -C <仓> merge --no-ff <分支>` → `git worktree remove` → `git worktree prune`。冲突就停，不替用户解。
- **必须** 合并前**工作区与主区都干净**（含 untracked）：不干净就拒绝（`worktree-dirty` / `main-dirty` + `dirtyFiles`），
  文案点名「请 `<agentId>` 在自己工作区 `git add … && git commit`」（2026-12-22 · P1′ 取消「合入前存档」：
  旧实现会在合入前 `git add -A` 把 untracked 一起带进主区，真出过事——一次合并收进了 `.probe.md` 与 `projects/` 副本）。
- **必须** 家目录工作区按 Agent 可见范围裁剪（协议 §3.7）：自己的 + 共享 workspace + 绑定的 project；其他 Agent 与未绑定 project 不在里面。绑定关系变了要重算裁剪。

**提交署名**（2026-11-16 增补，协议 §3.7「提交与署名」）：

- **必须** 提交只发生在工作区里；主区的提交只有两种来源：用户的合并、系统的自动存档（`Life OS <lifeos@localhost>`）。
- **必须** 工作区里的提交作者 = 这个工作区所属的 Agent（`user.name=<agentId>`、`user.email=<agentId>@lifeos.local`）。身份由建工作区的动作写进该工作区（`src/worktree-identity.ts`），**不靠 Agent 传参**。
- **必须** 新 Task 若回执里带了身份没写成功的提示，就按提示显式传 `-c user.name=<agentId> -c user.email=<agentId>@lifeos.local` 提交，并把这件事记进 `log.md`。
- **应该** 提交正文带 trailer `Task: <agentId>/<projectId>/<NNNN>`。
- **必须** 不改写存量无署名提交（协议 §11）：314 条作者是用户身份的提交保持原样，反查靠分支名与 Task 目录归属。
- **可以** 2026-11-16 之前建的存量工作区不补身份（用户 2026-11-16 拍板：存量不管，只要求新建的守规范）；
  需要时 `pnpm worktree:identity` 看现状、`pnpm worktree:identity:fix` 补，**它不是提交前的规定步骤**。

> 为什么这事必须由机制而不是记性保证：2026-11-16 实测 378 条提交里 314 条落成用户的全局身份，
> 带 Agent 名的 64 条全是 Agent 自己记得传 `-c`；改用工作区后（11-12 起）署名归零。

**实例收尾**（2026-11-10 实测：不清收尾累积到 32.5 G / 28 个监听端口）。任务交完或换 Task 时按顺序做：

```bash
# 1) 停自己起的后端与前端（只停自己端口上的）
# 2) 释放端口（登记键 <agent>/<project>/<feature>/<NNNN>；只给 --task 时要求唯一匹配）
node scripts/dev-port.mjs release --key <agent>/<project>/<feature>/<NNNN>
# 3) 删独立家目录（先确认里面没有要留的东西）
rm -rf ~/.lifeos-dev/NNNN
# 4) 对账：没有自己的进程与端口残留
lsof -nP -iTCP:<自己端口> -sTCP:LISTEN     # 应无输出
```

- **必须** `LIFEOS_HOME` **不得指向真家目录 `~/.lifeos`**。启动参数那一层的闸管不到“事后被改指向”，收尾时要抽查（2026-11-10 实测抓到 3 个 dev 后端指向真家目录：43127/43177/43178）。
- **可以** 删已合并的旧工作区（`ahead=0`）—— 分支不删，历史留着；先 `git worktree list` 与磁盘目录对账，有孤立目录（`.git` 指向已 prune 的 admin）时直接 `rm -rf`。
- **必须** 不要把 `node_modules` 长期留在工作区里（每个 0.6 G）；不用了就删，下次 `pnpm install` 重建。

### 7.3 交付与切换（必须走流程）

1. **必须** 开发实例验证通过（测试回执 + 手测证据）；
2. **必须** 给出变更摘要 + 验证证据 + 预览地址（`dev-port list` 里该 Task 的端口）；
3. **必须** 等用户确认；
4. **必须** 再合并到主 worktree（merge / cherry-pick），不在主 worktree 里边改边跑；
5. **应该** 在用户同意的时间窗重建并重启主实例（43120/5173）；
6. **必须** 切换后复验（首页、会话、关键路径），失败按回滚方案退回；
7. **必须** 把"改了什么、验证了什么、何时切换"记进 Task 的 `log.md`。
8. **必须** 发布前端到 hk-server（自 2026-12-08 起静态由服务器直发）：`bash ~/.lifeos/projects/lifeos/tools/deploy-web/deploy-web.sh`。
   **重启主实例不会再让手机看到新前端**（Mac 的 `frontend/dist` 与服务器 `/srv/lifeos` 是两份）；只在合并后、主区构建后执行，
   幂等（产物没变时自动 no-op）；发布后复验 `/`、主包与 `/api/runtime`，失败按 `tools/deploy-web/AGENTS.md` 回滚。

  > 回写说明（Task 0064 · 2026-12-08）：这一条原先只存在于**安装副本**（`~/.lifeos/...`），仓库模板没有。
  > 按「禁止从安装副本反向写，但热修当天必须回写」的条文回写到此处，此后两边一致。

### 7.4 禁止项（必须）

- **禁止** 在主实例运行期间修改主 worktree 的 `src/**`、`frontend/**`；**检查方式**：主实例的 supervisor 日志里出现"⚠ 主 worktree 的 src/ 被改动了"即为违规；`git status --short` 显示 `src/` 有 `M`/`??` 且没有对应 Task 的 `repo/`（历史 Task 为 `evidence/worktree/`）即为违规。
- **禁止** 在主 worktree 执行 `pnpm build`、`pnpm test:ui:update`、`pnpm home:install`；
  **检查方式（2026-11-16 新增，因为原来没有）**：`pnpm instance:drift` —— 它比较主实例进程的启动时刻与
  `dist/server.mjs` / `frontend/dist/index.html` 的 mtime。产物比进程新 = 主区在实例运行期间被构建过。
  **`git status` 看不见这条**：`dist/` 与 `frontend/dist/` 都在 `.gitignore` 里，工作区被排除。
  实测代价（2026-11-16）：当天在主区 build 4 次 → 前端 10:29 重建、进程 10:01 启动 →
  用户在浏览器里拿到新前端、后端跑的却是旧代码（当时还有一条「有新版本」提示条会把这件事显式叫出来；
  该提示条已于 2026-11-17 按 Task 0024 删除，所以现在这类错版只能靠本条检查发现）。
- **禁止** 重启或 kill 主实例、修改用户 `~/.lifeos` 数据；
- **禁止** 同一 Task 开第二份实例（要并行就另起 Task），也禁止用固定 `43130` 启动（C160 就是这么撞车的）。
- **禁止** 把"开发中"的状态当成"已交付"。

### 7.5 谁在启动：用户实例与开发实例（必须分清）

> 起因（2026-11-03）：初版自检不区分启动者，**拦住了用户自己**用 `pnpm dev:all` 起主实例（报"保留号/用户家目录/主 worktree"等 7 条），而真正该拦的 Agent 改主 worktree 却没被碰到。闸装错了位置。

- **必须** 用启动者区分身份：Pi 注入的 `PI_*` 环境变量在就是 Agent（`launchKind()`），用户手敲终端没有。
- **必须** 用户实例（主 worktree + `~/.lifeos` + 43120/5173）**一条隔离检查都不跑**——那些参数对它本来就合法；它只有守卫。
- **必须** 用户实例检测到主 worktree 的 `src/` 改动时**不重启后端**，只打印"谁在改 + 改成什么"，后端继续用旧代码运行（自己改代码要看效果时用 `LIFEOS_SUPERVISOR_ALLOW_MAIN_EDITS=1`）。
- **必须** 开发实例（Agent 起的）四件套 + 登记表检查全开；不通过即 `exit 2` 不重试。
- **必须** 后端连续快速退出要熔断（60 秒内 5 次即 `exit 3`），不进入"每秒重启"的循环（C160 的 91 万行日志、2026-11-03 演练的家目录错误都在这一层）。

**怎么检查**：`test/dev-supervisor-guard.test.mjs`（T0016-21..24）；手动看启动首行 `自检通过（启动者=user|agent）`。

### 7.6 例外（可以）

- **可以** 在用户明确说"直接改当前实例"时按用户指示执行；**必须** 在 `log.md` 记录授权与影响范围。

### 7.7 其它运行环境约束（沿用）

- **应该** 不在有真实网页会话运行时 live-edit 服务端源码（案例 C116）。自 2026-10-25 起 `pnpm dev` 已改为 supervisor：有改动时先排空、等在跑的回合结束再重启，工具保证了这条；但重启前仍要确认没有人在关键回合里（supervisor 会等，不会打断）。
- **必须** 区分运行实例与开发实例：用户实例用 `pnpm start`（构建产物、不带热更新）或既有服务入口；`pnpm dev`（supervisor）只允许在开发实例使用，且**禁止绕过 supervisor 直接用 `node --watch` 起后端**（那会在回合中途杀进程，2026-10-25 事故）。
- **应该** 替换**被进程持有的**数据文件前先停后端：会话 JSONL（`sessions/*.jsonl`）被旧进程追加时用陈旧叶 id，写断 parent 链（案例 C117），顺序：停服务 → 备份 → 重装 → 起服务。**只改文档/知识类文件（如 `knowledge/`、`specs/` 下的 `.md`）不需要停服务，直接 `cp` 同步后 `diff` 验证（依据 Task 0002，2026-10-24）。
- **应该** 中断后先看 `logs/` 与 JSONL 尾条，用 `turns/last` 对账；不要把"没在跑"当"已完成"。

**依据**：C116（live-edit 杀回合）、C117（重装写断分支）、C118（Coder 共享 worktree 影响用户实例）。

## 7.8 检视模式：交付前把改动摊在同一份 diff 上（必须）

**为什么有这一节**：检视不是"再读一遍代码"，而是**把 Agent 的自我检查交给用户复核**。
所以它必须与改动**同源同处**（同一份 diff、同一处行），而不是把 diff 贴进聊天里。

- **必须** 检视对象是**一个 Task**：后端把它展开成「项目 worktree（代码）」+「该 Task 的文档（`~/.lifeos`）」两组源。
  用户/Agent 只需要给出 Task 编号，不拼路径（`GET …/review-candidates` 会告出哪些 Task 有东西可看）。
- **必须** 评论**绑检视对象，不绑对话**：换会话、换设备、重启后端都还在（落 `~/.lifeos/state/review-comments/`）。
  评论是用户意见的正式载体，不是聊天的附件。
- **必须** 闭环由人收口：Agent 处理完 → 在**线程里回复**"改了什么、改在哪"（自动交棒给用户）→ 用户查看后**自己关闭**。
  Agent **不得**关闭用户提出的评论（服务端 403）。
- **必须** 未闭环评论就是责任方的待办：Agent 侧 `lifeos_review_comments({ pendingForMe: true })`，
  用户侧候选列表的 `N 条等你`——**同一套 `pendingFor` 口径**，不另写一套过滤。
- **应该** 交付前自己先看一眼渲染效果（代码与 md 都要看：md 的源码 diff 常常看不出"文档变成什么样了"）。

**零 git 写操作**：检视只读（`git diff` / `git show` / 临时 index），不提交、不改分支、不动 worktree。
"通过后合入"是人的动作，不是检视模式的功能。

**细节（按需读）**：架构与数据模型 → `knowledge/architecture/review-mode.md`；界面 → `knowledge/design/review-panel.md`；
Agent 工具清单 → `review-mode.md` §7。

## 7.9 合并共享清单：union 只给纯追加文件，带唯一键的清单手解（必须）

**场景**：多个 Task 的工作区分支会往**同一份共享清单**里追加——`flywheel.md`（每层一份）、
`todo/todo.md`、`specs/index.json`。两侧都在末尾加一行，git 必然报在同一处，
**每合必冲突**（2026-12-10 实测：10 个 home 分支里 4 次纯追加冲突）。

**本质**：冲突本身不是问题，**处理冲突的成本**才是。纯追加文件的"解决方案"永远是"两条都留"，
这个决定可以由机械规则做出；而带唯一键的清单"两条都留"会**破坏不变式**。
所以判据不是"是不是清单"，是"**两侧都留会不会坏**"。

**条文**

- **必须** 按三问判 `union`，全过才上（任何一问否 = 不上）：
  1. 只有追加，没有修改/删除语义？
  2. 没有唯一键（行没有编号、对象没有 id）？
  3. 读侧/解析器容忍重复（重复条目是良性的，不产生歧义）？
- **必须** `flywheel.md` 上 `merge=union`（三问全过：每条是一句独立结论，重复只是同一条经验写了两遍）。
  落点是**两个仓各自**的 `.gitattributes` 根文件，规则一行 `**/flywheel.md merge=union`——
  按**文件类型**判，不按路径枚举（新增一层飞轮不必回来改配置；枚举必然漂）。
- **必须** 记住 `.gitattributes` **不在** `home:sync` 的同步范围（只同步 `interaction-harness/` 与
  `projects/<pid>/specs/`）：它必须两个仓各写一份，改一份不等于改两份。
- **必须不** 给 `todo/todo.md` 上 union：行有唯一编号 `#N`，且编号被 Task 文档与案例引用；
  union 会把两条同号条目**静默**留下（实测：Task 0013 的 `evidence/union-merge-test.sh` 场景 4——
  合并"成功"、`#47` 出现两次）。
- **必须不** 给 `specs/index.json` 上 union：JSON 语法不容许"两侧都留"（同脚本场景 3——
  合并"成功"，`JSON.parse` 报 `Unexpected non-whitespace character after JSON`）。
- **必须** 这两份**手解**，解法固定：
  - `todo/todo.md`：取两侧并集；同号时后合并方改号，并 `grep -rn "#<旧号>"` 全仓改引用（编号是引用锚点）。
  - `specs/index.json`：取两侧条目并集、按 `id` 排序；解完 `node -e 'JSON.parse(...)'` 验语法，再跑
    `pnpm home:check`（它查"索引指向的正文存在"）。
- **应该** 把"按目录派生"当成 `specs/index.json` 的长期解，但**不在合并现场做**：派生要改 `src/assembly.ts`
  的读取路径，并补一条"每条正文都在索引里"的**反向**校验（`home:check` 现在只查正向：索引 → 正文存在）。
  那是代码改动，另立 Task（见 Task 0013 的 `todo/todo.md`）。
- **必须** 合并后**看 diff**，不拿"没冲突"当结论：union 的代价是**一侧删掉的行、另一侧改到同一区域时会被保留**
  （被取代的结论要在合并后人工删）。C168 的教训是"两边都在 ≠ 冲突已解决"。
- **必须** 兜底靠门禁不靠记忆：存档类提交带 `-A`（`specs/code/architecture/architecture.md` 2.8），
  所以冲突标记可能被一起提交——项目仓 `test/doc-markers.test.mjs`、家目录仓 `pnpm home:check`，
  两边同一份判据（`src/conflict-markers.ts`）。

**怎么检查**

- `git check-attr merge -- <path>` → `union` / `unspecified`（一条命令回答"这个文件到底吃不吃这条规则"）。
- 改 `.gitattributes` 后跑一遍实测脚本（Task 0013 的 `evidence/union-merge-test.sh`）：无属性必冲突、
  有属性两侧都在、JSON 与编号清单各复现一次"静默坏"。
- 合并后、`git add` 之前，两个仓各自的门禁必须绿。

**依据**：2026-12-10 · Task 0013（本节即该 Task 的产物）；实测输出在该 Task 的 `log.md` 与 `evidence/`。

## 7.10 vite / dev 实例的锁卫生（必须，2026-12-14）

**场景**：worktree 的 `node_modules` 软链主区 → `frontend/node_modules/.vite/`（dep 优化缓存）是**共享资源**；
多个 Agent 并行起 vite（test:ui、dev 实例、手动调试）时互相竞争，一个僵死全体排队。

**条文**

- **必须** 起 vite 前后出现「60s 未就绪且**输出为空**」时，第一步查进程表：
  `pgrep -af "vite.*--host 127.0.0.1"`（isolated-instance 的签名）与 `ls frontend/node_modules/.vite/deps_temp_*`
  —— 僵死遗留先清，**只杀自己 Task 的**（`--host 127.0.0.1` + freePort 是自己起的；别人登记的端口不动）。
- **必须** 脚本/手动调起 vite 用**按路径**方式 `node node_modules/vite/bin/vite.js`（与 `scripts/build.mjs` 同模式）：
  `.bin/vite` wrapper 硬编码 `NODE_PATH` 指向主区 `.pnpm`，带它 CLI 会卡死不退出（2026-12-14 实测主区与工作区都卡）。
- **必须不** 把「同一命令时绿时红」当成参数问题排查——那是共享资源（锁/端口/进程）在变；
  先隔离变量（清进程/换端口对照），再下结论。
- **应该** 同一实例反复 claim 的端口起不来时用 `--port=0` 对照（本 Task 实测 43130 卡死、0 端口秒起）；
  实际端口与登记不一致时在交付回执里写明。
- **不应该** 在全量测试（`pnpm test`）运行期间并行跑 build / vite 实例 / e2e——
  `build-staging` 的 120s 构建门禁会在资源争抢下假红（实测 2026-12-14：并行红、单独重跑 13/13 绿）。

**依据**：2026-12-14 · Task 0020 · 案例 C452（`.lifeos/projects/lifeos/cases/2026-12-14.md`）。
### 7.11 Task 目录名含特殊字符（`#`）时构建工具会断（必须，2026-12-14）

**现象**：Task 目录名含 `#`（如 `0040-#138：…`）时，worktree 内 `pnpm build` 报
`Failed to resolve /src/main.tsx from …/frontend/index.html`——vite/rollup 把路径里的 `#` 当 URL fragment，
`#` 后整段被截断。同代码复制到无 `#` 路径一次构建通过（0040 实测）。

**条文**：

- **必须**：worktree/Task 路径含 `#`（或其它 URL 保留字符）时，构建与产物测量改在
  **gitignored 的探针目录**做：把工作区内容复制过去（排除 `.git`/`node_modules`/`dist`），
  symlink 主仓 `node_modules` 与 `frontend/node_modules`，在探针里 build。
  项目仓 `tmp/` 与家目录 `tmp/` 都在 .gitignore（不脏 status）。
- **必须**：实验完成后探针源码与工作区逐文件 diff 一致才清理（还原干净可核对）。
- **必须不**：为绕开它去改 index.html 的 src 形态或 vite 配置——那是交付物，探针是测量手段。

**依据**：2026-12-14 · Task 0040（`agents/coder/…/tasks/0040-#138…/cases/2026-12-14.md` 附带发现）。
