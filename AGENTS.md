# Life OS Development Rules

## 开始之前（每个任务）

- 交互 harness 协议常驻注入（装配层 `src/assembly.ts`：协议正文 + 当前 Task 的 `AGENTS.md` / `task.md` / 类型规则）；要讨论协议本身，读 `~/.lifeos/interaction-harness/protocol.md`。
- Life OS 的开发建设是一个项目（全局 id = `lifeos`）：**项目内容的事实源 = 仓库 `.lifeos/projects/lifeos/`**；安装副本 = `~/.lifeos/projects/lifeos/`。改了模板仓库文件后 `pnpm home:install` 重装（保留 `~/.lifeos/config/`），`pnpm home:check` 校验结构。
- 每个目录的说明文件 `AGENTS.md` 是协议条文（协议 §5.2）：背景与目的 · 里面有什么 · 什么时候读 · 怎么用；建目录即写说明，说明文字的通用模板在 `~/.lifeos/interaction-harness/skeleton/`。

## 场景入口地图（按顺序读）

| 场景 | 按顺序读（相对仓库根） |
|---|---|
| 前端改动 | `.lifeos/projects/lifeos/specs/frontend-development/process.md`（固定四步）→ `.lifeos/projects/lifeos/specs/frontend-development/frontend-spec.md` →（碰手机时）`.lifeos/projects/lifeos/specs/frontend-mobile/mobile.md` → `.lifeos/projects/lifeos/knowledge/design/<页面>.md` → `.lifeos/projects/lifeos/specs/code/frontend/code.md` |
| 后端 / 会话改动 | `.lifeos/projects/lifeos/knowledge/architecture/agent.md`、`.lifeos/projects/lifeos/knowledge/architecture/conversation.md`（先读事实）→ `.lifeos/projects/lifeos/specs/code/backend/code.md` |
| 参考项目（登记：有哪些 / 在哪 / 什么版本 / 哪个面） | `.lifeos/projects/lifeos/knowledge/references/index.md`（唯一参考根 `~/.lifeos/reference/`；拉新副本前先查同 remote；引用格式 `名字 @ commit` + 仓内相对路径；体检 `pnpm reference:check`） |
| 参考基线（借什么 / 不借什么，按场景分面） | `.lifeos/projects/lifeos/knowledge/references/baseline.md`（A 前端 / B 后端架构 / C 测试 / D 文档素材 / E 方法论 / F 元；找不到场景行先补行） |
| 参考图 / 视觉参考 | `frontend/resources/AGENTS.md`（**先读索引**：每张图的内容/布局/风格/可借/不可借 + 四级读取阶梯）→ 需要细节再看联系表/单张缩略 → 最后才读原图 |
| 接口 / 事件改动 | `.lifeos/projects/lifeos/knowledge/architecture/agent.md`、`.lifeos/projects/lifeos/knowledge/architecture/conversation.md`（先读事实）→ `.lifeos/projects/lifeos/specs/code/api/api.md` |
| **Agent 间协作 / 队列 / 通知** | `knowledge/architecture/conversation.md` §15（会话队列：三结局判定、下发必须在占位释放之后、失败放回队首）/ §16（通知中心：四个 kind、判据复用 `onSession`、标已读不删历史）→ `knowledge/architecture/agent.md`（`lifeos_send` 六参数与完成唤醒、`lifeos_session_read`）→ `knowledge/architecture/tasks.md` §1.1（Task 属 feature）/ §1.2（`lifeos_active_scope`） |
| **会话列表 / 状态点 / 状态数量** | `knowledge/architecture/agent.md` §4（`SessionRow` 字段与来源、四态唯一实现）→ `knowledge/architecture/conversation.md` §13b（`row` 补丁事件的三条发送规则）→ `specs/code/api/api.md` 2.7/2.8（一个形状一处实现；局部补丁）→ `specs/code/testing/testing.md` 2.15（界面契约必须断言到几何，**0×0 的假断言会让回归恒绿**）→ 规模/虚拟化计划见 `knowledge/architecture/session-list-rendering.md` |
| 测试用例 | `.lifeos/projects/lifeos/specs/code/testing/testing.md`；检视时的证据规则见 `.lifeos/projects/lifeos/specs/review/review.md` |
| 检视 / 评审 | `.lifeos/projects/lifeos/specs/review/review.md` → 按范畴核对 `.lifeos/projects/lifeos/specs/code/` 对应条文 |
| **检视模式（Task diff 检视）** | `knowledge/architecture/review-mode.md`（检视对象在哪、模块分层、评论数据模型与四条规则、Pi 工具清单、界面结构）→ 改代码时再按 §3 的分层读对应模块 |
| 架构 / 底座 | `.lifeos/projects/lifeos/knowledge/architecture/directory-structure.md`、`.lifeos/projects/lifeos/knowledge/architecture/foundation.md`（事实现状）→ `.lifeos/projects/lifeos/specs/code/architecture/architecture.md`（约束） |
| 家目录结构 / 安装 | `.lifeos/projects/lifeos/knowledge/architecture/directory-structure.md` → `.lifeos/projects/lifeos/knowledge/architecture/foundation.md` → `pnpm home:check` |
| 起并行开发实例（worktree / 端口 / 独立家目录） | `.lifeos/projects/lifeos/specs/development-harness/development-harness.md` §7（规则）→ `.lifeos/projects/lifeos/tools/dev-port/AGENTS.md`（命令与排障） |
| 记忆 | `.lifeos/projects/lifeos/knowledge/architecture/agent-memory.md` + `.lifeos/projects/lifeos/knowledge/requirements/agent-memory.md` |
| 新参考场景 | `.lifeos/projects/lifeos/knowledge/references/baseline.md`：找不到场景行先补行（新项目同时登记进同目录 `index.md`），**不许用"行业惯例"当依据** |
| **README / 配图 / 宣传片素材** | `scripts/readme-studio/MAINTAINING.md`（维护流程 + 门禁 + 5 个反面案例 + 症状→原因）→ `DIRECTOR.md`（素材怎么演）→ `AGENTS.md`（工具箱怎么跑、坑） |
| 远程访问 | 公开机制 `.lifeos/projects/lifeos/knowledge/architecture/remote-access.md`；本机运维记录 `~/.lifeos/projects/lifeos/runbook/`（仅本机，不进仓库） |
| 主机间同步 / 入口切换（Mac ↔ pop-os） | 脚本自带头注与判据 `scripts/host-sync.mjs`（双向三方对齐 + freeze 不杀）、`scripts/host-switch.mjs`（改 hk Caddy 的 /api 上游 + bootId 验证）；判定在 `*-core.mjs`，单测 `test/host-sync.test.mjs` / `test/host-switch.test.mjs`；设计与边界在 architect 的 0016 `02-design.md` §2.3/§2.4/§3.2/§3.3/§9 |
| 还没实现的东西 | `.lifeos/projects/lifeos/todo/todo.md` 一句话登记；实现后删除登记，把事实写进对应文档 |
| Task / 协作机制 | 协议 §3.7（Task 与类型）、§7（会话与指针）、§11（提升与维护）；类型规则在 `~/.lifeos/interaction-harness/task-types/<类型>/AGENTS.md` |
| 代码规范总目录 | `.lifeos/projects/lifeos/specs/code/AGENTS.md`（五环节归口边界；按上表各行分别进入对应正文） |

> 场景入口地图只回答"读哪份、什么顺序"；条文本身在对应正文里维护，本文件不复制条文。

## 工程原则（摘要；详细条文归 `.lifeos/projects/lifeos/specs/code/`）

- TypeScript 保持严格类型，不用 `any` 规避设计问题；不忽略输入校验、路径边界、并发与持久化错误。
- **以 Pi SDK 为底座**：复用它的公开接口与默认数据结构，不重复实现 Session、Agent、Tool；用 Pi 的新能力先读类型声明 `node_modules/@earendil-works/*/dist/*.d.ts`（34 个）与包内文档 `node_modules/@earendil-works/pi-coding-agent/docs/`（42 篇）；Pi 以 **npm 依赖**引入（`@earendil-works/pi-{ai,agent-core,coding-agent}@1.6.0`），不是 submodule，也没有 fork。
- 运行数据写入必须具备原子性或明确的冲突保护；不把凭据、Cookie、Token、模型密钥或正式数据提交进 Git。
- **只放现在要用的目录与文件**；不为设想中的需求预建空壳；目录含义由该目录的 `AGENTS.md` 说明。
- 保留用户已有改动；不使用 `git reset --hard`、`git clean -fd`、`git checkout .` 等破坏工作区的命令；只暂存当前任务明确修改的文件，不使用 `git add .`。
- **未经用户明确要求，不提交、不推送、不部署。**

## 模型配置

- 格式：与 Pi Agent 一致（`https://github.com/earendil-works/pi`）
- 存放位置：`~/.lifeos/config/models.json`（含密钥，永不进 Git）

## 验证

- `pnpm typecheck`、`pnpm test` 为基础门禁；前端改动按前端行的顺序走四步后再过 `pnpm verify`
  （typecheck + lint:tokens + test + test:ui + **test:layer** + **test:visual**）。
- **`test:layer`（`frontend/test/layer-paint.mjs`）**：层绘制不变量——行级填充只声明在行根、
  动作覆盖层不自绘底色、状态标记不越出行矩形、同一列里的行圆角同档。**改行/列表/覆盖层必跑。**
- **`test:visual`（`scripts/visual-matrix.mjs`）**：组件取景框视觉矩阵（12 框 × 4 主题 = 48 张，
  含 hover 与外部主题两维）。基线在 `frontend/test/visual-matrix/`，**入 git**；
  `--update` 前必须人眼确认差异报告。
- 家目录或模板结构改动后运行 `pnpm home:check`（结构不符合协议即失败）。
- 数值/颜色只在 `frontend/src/design/tokens.css`，控件只在 `frontend/src/design/`，布局宽度只改 `design/layout.ts`；视觉变化必须回应截图基线 diff（`pnpm test:ui:update` + 人眼确认）。
