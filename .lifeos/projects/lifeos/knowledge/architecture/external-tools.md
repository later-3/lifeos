# 外部工具包装层（`lifeos_ext_*`）

> 角色：架构 / 开发　类型：知识　状态：现行（Task 0085，2026-12-20 用户拍板）

## 一句话

**Agent 不裸调外部命令**。每个外部工具 = 一个 `lifeos_ext_<name>` 工具，外部二进制只是它的实现。
理由（用户原话）：「始终是我们用自己的工具，它可以包装成使用外部的，而不是直接裸用外部工具。
这样方便我们对工具的权限以及使用日志等进行后续的统一管理。」

## 为什么（根因，不是风格）

裸用外部工具会同时踩三件事：

1. **状态目录不受我们管**——`agent-reach` 往 `~/.agent-reach` 写，沙箱拒（EPERM 挡住整个采集任务）；
2. **网络/权限没有按工具的粒度**——裸跑的命令在沙箱眼里都一样，想"只给某个工具出网"做不到；
3. **谁在什么时候跑了什么**——只剩 bash 命令串，没有结构化记录。

包装层把这三件从"每个工具各修一次"变成"**一处定义、处处生效**"。

## 六条统一处理（实现：`src/ext-tools.ts` 的 `runExtTool`）

| # | 处理 | 做法 |
|---|---|---|
| 1 | **状态目录 / HOME 重定向** | 子进程 `HOME=<LIFEOS_HOME>/state/ext/<name>`（不改外部工具代码）；沙箱写放行由 `PATH_RULES` 的 `ext-state` 规则给（Task 0084），**不另写第二份放行** |
| 2 | **权限档** | `TOOL_POLICY` 按工具粒度（默认 `all`；写远端的如 `gh` 可升 `admin` 或按 grant 授） |
| 3 | **action 白名单** | 每个包装声明允许的子命令；**白名单外一律拒**（`ext_action_not_allowed`）——`login/add/update` 这类要用户在场的动作不在表里 |
| 4 | **审计 + 日志** | 每次调用记 `ext_tool_run`（actor / tool / action / exitCode / durationMs / 参数规模）；**不记参数正文** |
| 5 | **错误归一** | 超时 → `ext_timeout`；缺二进制 → `ext_not_installed`（带安装提示）；非零退出 → `ext_failed` + stderr 尾部；**不吞错** |
| 6 | **超时 + 输出上限** | 默认 60s、上限 300s；stdout/stderr 各截 32KB，超出标 `truncated` |

## 加一个新外部工具的步骤

1. `src/ext-tools.ts` 里**不**改（六条是通用的）；
2. 在 `src/agent-tools.ts` 声明一个 `ExtToolSpec`（name / bin / allowedActions / installHint）；
3. 用 `defineTool` 包一层 `runExtTool`（照抄 `lifeos_ext_agent_reach`）；
4. `TOOL_POLICY` 注册（`all` 或 `admin`），并按工具粒度想清楚**白名单里绝不能有什么**；
5. `test/ext-tools.test.mjs` 的契约测试加一条（白名单必须排除要用户在场的动作）。

## 存放规则（用户同时拍板）

- **谁开发谁引入，先放对应 Agent workspace 的 `tools/`**（协议 §3.5）；别的 Agent 都要用才挪共享层；
- 当前第一个包装 `lifeos_ext_agent_reach` 是 coder 引入的。

## 现有包装

| 工具 | 二进制 | 白名单 | 状态目录 |
|---|---|---|---|
| `lifeos_ext_agent_reach` | `agent-reach` | `channels` / `search` / `read` / `doctor` | `state/ext/agent-reach/` |

**明确不放行**（要用户在场）：`login` / `logout` / `add` / `update` / `remove`。
