# dev-port/

开发实例的端口分配与登记。**命令与步骤细节在这里，不在规范里**（规范每轮注入，细节按需读）。

## 背景与目的

条文曾经把端口写死成 `43130` / `5174`，于是所有 Agent 照抄同一个号：同一台机器上第二个实例必然撞车，`dev-supervisor` 每秒 `EADDRINUSE` 崩溃重启、日志涨到 91 万行（共享层案例 C160，2026-11-02）。

这个工具把"号从哪里来"从人的记忆变成一次**可登记、可复查**的分配。**权威是活进程探测**（真能 `listen` 才算空闲）；登记表只回答"这个号属于哪个 Task"，不占号。

## 什么时候用

- 要为某个 Task 起一套开发实例（worktree + 独立家目录 + 后端 + 前端）之前：`claim`；
- 想知道现在有哪些实例在跑、占了哪些号：`list`；
- 收工、换 worktree、或任务结束：`release`。

只改文档、只跑测试、不需要起实例时**不用它**。

## 从零起一套实例（四步，订单不能换）

```bash
# 0) 变量：本 Task 的编号与目录（下文用 $T / $W 代表）
T=0016
W="$HOME/.lifeos/agents/<agentId>/projects/<projectId>/features/<featureId>/tasks/<NNNN-标题>/repo"

# 1) 新 Task 的 worktree 由建 Task 自动建在 repo/（协议 §3.7），不用手动 add；
#    只有手工起的临时实例才需要先建：
git -C /Users/xulater/Code/lifeos worktree add "$W" -b dev/$T-<短名>

# 2) 新 worktree 里没有依赖：先补齐，否则后端起不来
#    Pi 是 npm 依赖（2026-11-25 起，不再是 submodule）；node_modules 是安装产物（不在 git 里）
cd "$W"
pnpm install --prefer-offline          # 装依赖（含 @earendil-works/pi-*，约 616MB）
#    演练/离线时可以先软链主仓的，确认能跑再补装：
#    ln -s /Users/xulater/Code/lifeos/node_modules node_modules

# 3) 装独立家目录（首次；不复制用户真实会话）
LIFEOS_HOME="$HOME/.lifeos-dev/$T" node --experimental-strip-types src/install.ts

# 4) claim 端口，按输出起两个进程
#    登记键 = <agent>/<project>/<feature>/<NNNN>（协议 §3.7：Task ID 只在 Agent×Project×feature 内唯一，
#    两个 Agent、或同一 Agent 两个 feature 下的同号 Task 必须是两组不同的端口）。最省事的说法是只给 worktree：
node scripts/dev-port.mjs claim --worktree "$W"
LIFEOS_HOME="$HOME/.lifeos-dev/$T" LIFEOS_SUPERVISOR_LOG="$HOME/.lifeos-dev/$T/tmp/dev-supervisor/$(date +%Y%m%d)/lifeos-$T.log" \
  node scripts/dev-supervisor.mjs --port=<backend>
VITE_DEV_API=http://127.0.0.1:<backend> pnpm --dir frontend exec vite --port <web>
```

> **不用设 `LIFEOS_API`**：supervisor 自 2026-11-13 起（Task 0010 · C216）默认检查
> `--port` 指向的自己那个后端（drain/运行数不再打向 43120 用户实例）。
> 只有当后端不在 `127.0.0.1:<--port>` 时才需要 `LIFEOS_API` 显式指定。

**注意**：`dev-port.mjs` 在 **worktree 里**才有（它是仓库文件）。在别的目录调用时用绝对路径，或先 `cd "$W"`。

## 用法

```bash
# 1) 分配（输出 key / backend / web，并写进登记表）。三种说法等价，选一种：
node scripts/dev-port.mjs claim --worktree "<Task 工作区绝对路径>"          # 自动反推归属（推荐）
node scripts/dev-port.mjs claim --agent coder --project lifeos --feature f-default --task 0032
node scripts/dev-port.mjs claim --key coder/lifeos/f-default/0032

# 2) 按输出启动（示例里的号是占位，实际用 claim 给你的）
LIFEOS_HOME=~/.lifeos-dev/0032 \
LIFEOS_SUPERVISOR_LOG=~/.lifeos-dev/0032/tmp/dev-supervisor/$(date +%Y%m%d)/lifeos-0032.log \
node scripts/dev-supervisor.mjs --port=<backend>

VITE_DEV_API=http://127.0.0.1:<backend> pnpm --dir frontend exec vite --port <web>

# 3) 看现状 / 收工
node scripts/dev-port.mjs list [--prune]
node scripts/dev-port.mjs release --key coder/lifeos/f-default/0032
node scripts/dev-port.mjs release --task 0032      # 登记表里唯一匹配时才释放；多条匹配会报错并列候选（带 feature）
```

**只给 `--task` 会被拒绝**（分配时）：Task ID 只在 Agent × Project × feature 内唯一，两个 Agent 的 `0003`、
同一 Agent 两个 feature 下的 `0003` 都是两件事。要释放时只给 `--task` 可以，但要求登记表里恰好一条匹配 ——
同号 Task 同时存在时报错并列出候选（候选键里带 feature），不替你挑。

## 输入输出与副作用

| 项 | 内容 |
|---|---|
| 输入 | `claim`：`--worktree <path>` 或 `--agent`+`--project`+`--feature`+`--task`，或 `--key <agent>/<project>/<feature>/<NNNN>`（三者选一，缺项报错不猜） |
| 登记键 | `<agent>/<project>/<feature>/<NNNN>`（与协议 §3.7 的分支名同构）；三段旧键在读取时按 `worktree` 反推迁移（**端口不变**），推不出的保留旧键、仍可 release |
| 输出 | `claim`：`{key, agentId, projectId, featureId, taskId, backend, web, worktree}`；`list`：Task / Agent / 项目 / Feature / 后端 / 前端 / 活动 / worktree 表格 |
| 号段 | 后端 `43130–43199`、前端 `5174–5199`；保留号 `43120` / `5173` **永不分配** |
| 写 | `~/.lifeos/state/dev-ports.json`（原子写：临时文件 + rename；`schemaVersion: 3`） |
| 不写 | 不杀进程、不改代码、不碰主实例数据 |

## 规则要点（与规范一致）

- 同一 Task 重复 `claim` 会**复用**原来那组号（重启后地址不变，便于记）；
- 已被别的 Task 登记、或实际被占用的号会跳过；
- 号段耗尽时**显式报错**，不返回保留号也不越界；
- `list --prune` 清掉"已没有进程在听"的幽灵条目；`release` 只删登记，不杀进程（杀进程用 `pnpm stop --port=`）。

## 常见失败：新 worktree 里后端起不来（`Cannot find module`）

**症状**：新 worktree 里 `src/agent-host.ts` 报
`Cannot find module '@earendil-works/pi-coding-agent'`，或后端启动即崩。

**为什么**：`git worktree add` **只检出主仓的树，不装依赖** —— `node_modules` 在 `.gitignore` 里，
新 worktree 里根本没有它。Pi 从 2026-11-25 起是 **npm 依赖**（`@earendil-works/pi-{ai,agent-core,coding-agent}@1.6.0`），
与其他依赖一样来自 `pnpm install`，**没有 submodule 这一步了**。

```
git worktree add /tmp/test HEAD
ls /tmp/test/node_modules      →  不存在
```

**正常解法**：

```bash
cd "$W"
pnpm install --prefer-offline          # 约 616MB
```

**快一点**（只验证、不长期开发）：软链主区的依赖。它们都在 `.gitignore` 里，不是源码。

```bash
W="<本 Task 的 worktree>"
ln -sfn /Users/xulater/Code/lifeos/node_modules "$W/node_modules"
```

**注意**：软链的 `node_modules` 是**未跟踪**的。合并前确认 `git status` 里没有它；
不要用 `git add -A`（会把软链记成 `120000` / 把 `pi` 之类记进去 —— 2026-11-25 实测踩过，
现在 `archiveIfDirty` 的后置守卫会拦，但别依赖它）。

**别做**：`rm -rf node_modules` 之后指望 `git checkout` 能恢复；`node_modules` 从来不在 git 里
（`development-harness.md` §7.1b 的命令白名单就是这么来的 —— 主区的 `node_modules` 是用户的资产）。

## 兜底：supervisor 启动自检

`dev-supervisor.mjs` 启动时会先自检，任何一条不满足就**打印原因并退出（exit 2）**，不进入重启循环：

- 端口是保留号 `43120`，或端口已被占用（会打印占用者）；
- `LIFEOS_HOME` 指向用户家目录 `~/.lifeos`；
- 在当前主 worktree 里启动；
- 日志用了共享默认路径 `<home>/tmp/dev-supervisor/<YYYYMMDD>/lifeos-dev-supervisor.log`。

判定逻辑在 `scripts/dev-supervisor-guard.mjs`（纯函数，有测试）。

## 实现与测试

- `scripts/dev-ports-core.mjs`：分配逻辑（纯函数 + 可注入探测）；
- `scripts/dev-port.mjs`：命令行；
- `scripts/dev-supervisor-guard.mjs`：启动自检；
- `test/dev-port.test.mjs`（26 条）、`test/dev-supervisor-guard.test.mjs`（8 条）。
