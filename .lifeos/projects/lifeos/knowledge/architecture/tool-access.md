# 工具权限（现状）

> 角色：架构　类型：说明（知识）　状态：现状（快照：2026-12-22 复核；P2′ 的 `lifeos_git_rm` 未合并）
>
> 只写**现在的事实**，每条都能在代码里找到依据。还没落地的（成员派生、合并护栏、可见性、头像判据）
> 不在这里——见需求 `projects/lifeos/features/f-zczrijefjxbh/`。
> 失效条件：`TOOL_POLICY` 改了档位、新增或删除工具、`effectiveToolsOf` / `setAgentToolGrants` /
> `createLifeOsToolLoadoutExtension` 任一改了、或换了一份构建——以代码为准，然后更新本文。
> 出处：Life Agent 的检视（`agents/lifeosagent/…/f-default/tasks/0005-工具与Agent的权限关系/knowledge/工具与Agent权限关系.md`，
> 2026-12-09 20:12）+ architect 逐条复核（同日，需求 `f-zczrijefjxbh/0001`）。

## 1 一句话

一个 Agent 能用哪些工具，只由**策略表**和它自己的 `agent.json.tools` 决定。
工具内部不再判「能力位」——`capabilities` 已整个删除（Task 0072，`src/tool-policy.ts:1-21`）。
一个例外：`src/agents.ts:34` 的类型声明 `capabilities?: string[];` 在 `d888663` 的合并之后又出现了一行，全仓没有读取方（修复中，`f-zczrijefjxbh`）。
写了它不生效，也不报错。

## 2 策略表（唯一事实源）

- `src/tool-policy.ts` 的 `TOOL_POLICY`：每个工具一条 `{ name, source, access, why }`。
  `access` 两档：`all` 默认全员可用；`admin` 默认只有出厂 Life Agent。`why` 写为什么是这个档位，防以后随手升降。
- 从策略表派生两份名单，别处不另写：`ALL_TOOL_NAMES`（建会话时注册，`src/agent-host.ts:334`）、`LIFEOS_TOOL_NAMES`。
- 规模：**61 个** = Pi 内置 8 + Life OS 自有 53；`all` **47**、`admin` **14**（2026-12-22 按 `TOOL_POLICY` 实数复核——此前写 41/31/10 已漂 20+）。
  admin 档（14）：`lifeos_task_create_other`、`lifeos_merge`、`lifeos_snapshot`、`lifeos_reclaim`、`lifeos_home_install`、
  `lifeos_instance_doctor`、`lifeos_instance_restart`、`lifeos_project_add`、`lifeos_project_remove`、`lifeos_feature_create`、
  `lifeos_feature_add_member`、`lifeos_feature_add_task`、`lifeos_schedule_other`、`lifeos_agent_grant`。
  （P2′ 的 `lifeos_git_rm` 合入后：总 62 / `admin` 15，见 feature `f-b75pwn5nnrer`。）
- 要改档位：改那一条的 `access` 与 `why`。

## 3 管理员

- 判据只有一处：`isToolAdmin(agent)` = `agent.id === LIFE_AGENT_ID`（`"lifeosagent"`，`src/tool-policy.ts:35`、`:109-111`）。
  管理员就是出厂的 Life Agent，不是能力位。
- `lifeos_agent_grant` 自己是 admin 档，且**不可授出**（`:37`；`src/tool-grants.ts:105-107`）——管理员唯一是结构决定的。
- 已知残留（修复中，`f-zczrijefjxbh`）：`src/tool-policy.ts:6-7`、`:105-108` 的注释和 `src/tool-grants.ts:115` 的报错
  把管理员说成「持有 `lifeos_agent_grant` 的 Agent」，是循环定义；以代码为准。

## 4 有效集

- 公式（`effectiveToolsOf`，`src/tool-policy.ts:157-165`）：
  `(all 档 − denied) ∪ (admin 档里「管理员」或「在 granted 里」) − denied`。`denied` 优先于 `granted`。
- 存储：`agent.json.tools = { granted?: string[]; denied?: string[] }`（`:114`）。没有 `tools` 字段 = 按策略表缺省。
- 归一化（`normalizeToolSettings`，`:130-149`，不抛错——配置是数据，坏了按缺省）：去空白、去重；
  策略表外的名字记为 `unknownGranted / unknownDenied`（忽略）；`granted` 里写 all 档工具记为 `meaninglessGranted`（无意义，幂等）。
- 已知缺口（修不修见 `f-zczrijefjxbh` 的 `02-design.md` O-3）：对非管理员，`granted` 里的 `lifeos_agent_grant`
  仍会被算进有效集（工具出现在列表里），调用被 `src/tool-grants.ts:114-116` 拒。只有手改配置才会出现。

## 5 怎么生效

- 建会话：注册**全部**工具，只激活有效集（`src/agent-host.ts:334`、`:368-373`）。授予 / 收回只改 active set，不重建会话。
- 另有一个**会话级**白名单，与 Agent 级有效集是两件事：访客会话注册的工具被收窄到只读四件
  （`src/agent-host.ts:457-462`、`src/guest/sessions.ts:6-7`、`:22-23`）；它决定「注册了什么」，有效集决定「激活了什么」。
- 每轮开始：`before_agent_start` 钩子现读 `agent.json`，与 active set 不一致才 `setActiveTools`
  （`src/tool-loadout.ts:20-64`）。读不到配置按缺省（非管理员的 admin 档工具被移除）。
- 所以改授权只是改数据：不用重新构建、不用重启，**下一轮生效**。
- Pi 依据（1.6.0，与运行时同版本的 `dist`）：`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1176-1199`
  （`setActiveToolsByName` 会重建系统提示）、`:1553-1603`（`_prepareRun` 在 `before_agent_start` **之后**才取 active set 并 diff 系统提示）。
- 已知残留（修复中，`f-zczrijefjxbh`）：写侧同步内存会话的代码是死的——`setToolLoadoutApplier` 全仓没有调用点，
  授权回执里的 `appliedSessions` 恒为 0（`src/tool-grants.ts:50-54`、`:157-161`）；`src/tool-loadout.ts:4` 的注释说「写侧已同步」，不属实。

## 6 授权入口与硬约束

- 唯一写实现：`setAgentToolGrants`（`src/tool-grants.ts:76-181`）。入口只有 Pi 工具 `lifeos_agent_grant`（出厂 Life Agent 持有）。
  HTTP 没有写 `tools` 的端点（`grep -n "tools" src/server.ts` 0 命中）。
- 三条硬约束（都在代码里）：不能改自己（`:86-89`）、不能授出 grant 工具（`:105-107`）、非管理员调用被拒（`:114-116`）。
  校验在读盘**之前**：未知工具名、空参数、同名同时出现在 `grants` 与 `revokes`，都不会留下副作用。
- 顺序红线：校验 → 落盘 → 广播。落盘失败不动内存、不广播（`:147-154`）。成功后广播 `agents_changed`（`:167`）。
- 语义（`:126-133`）：`grants` 对 admin 档 = 进 `granted`，对 all 档 = 从 `denied` 移除；`revokes` 相反。
  落盘按策略表顺序，两个数组都空了就删掉 `tools` 字段。
- 其他会写 `agent.json` 的地方（改名、头像、隐藏项目、读时剥旧字段）都原样带回 `tools`，不改它。

## 7 工具内部的第二道闸（拿到工具也受限）

「权限 = 有没有这个工具」说的是工具层；下面这些工具内部另有一条与权限无关的约束。

| 工具 | 仍受限的地方 | 位置 |
|---|---|---|
| `lifeos_task_create_other` | **缺陷**：对被授予的非管理员一调即被拒（内层还留着「只有管理员能跨 Agent 建 Task」）。修复中：coder `f-zczrijefjxbh/0001` | `src/agent-tools.ts:412`、`:526` |
| `lifeos_feature_create` | 跨 project 只有出厂 Life Agent 能做 | `src/agent-tools.ts:1981` |
| `lifeos_feature_add_member` | 出厂 Life Agent，或该 feature 的创建者 | `src/agent-tools.ts:2011` |
| `lifeos_feature_add_task` | 只能登记自己的 Task，除非出厂 Life Agent | `src/agent-tools.ts:2039` |
| `lifeos_agent_grant` | 不能改自己；不能授出 | `src/tool-grants.ts:86-89`、`:105-107` |
| `lifeos_review_comment_resolve` | 只能关自己提的评论 | `src/review-comments.ts:483-486` |
| `lifeos_memory_*` | 跨项目只能读写项目共享层，读不到别的 Agent 的私有项目记忆 | `src/agent-tools.ts:944-948`（`resolveMemoryRole`） |
| `lifeos_session_read` | 没有 Agent 边界：任何 Agent 可读任何会话 | `src/session-read.ts:47-48` |
| `lifeos_media_avatar_set` | 没有判据：任何 Agent 能改任何 Agent 的头像（只动头像字段） | `src/agent-tools.ts:1568-1601` |
| `lifeos_agent_delete` | 全员档；归档出厂 Agent 目前没有被禁止。修复中：coder `f-zczrijefjxbh/0002` | `src/agents.ts:203-215` |
| `lifeos_snapshot` | 拿到工具也只能备到 `backup/<purpose>/`：`purpose` 必须匹配 `^[a-z0-9][a-z0-9-]*$`；范围写死四类（sessions/state/memory 四根/config），不收 attachments/media/reference/logs/tmp；dry-run 缺省；同一 purpose 并发写由 `.lock`（pid 判活）拦 | `src/snapshot.ts`（`validatePurpose` / `snapshotRoots` / `acquireLock`） |
| `lifeos_reclaim` | 拿到工具也只能删三 scope 里**判据写死**的目录：`tmp/<purpose>/<YYYYMMDD>/`、`~/lifeos-rehearsal-*`、`backup/<purpose>/<YYYYMMDD-HHMMSS>/`；`references` **不在枚举里**（编译期断言 + 运行时拒）；`latest` 指向的那份拒删；永久排除 agents/projects/state/attachments/media/interaction-harness/config；dry-run 缺省；`keep`/`olderThanDays` 无默认值；删前按判据重建路径比对、不跟随软链 | `src/reclaim.ts`（`SCOPE_ENUM_CONTRACT` / `validateReclaimRequest` / `expectedPathOf` / `exclusionHit`） |

## 8 边界立场

工具权限是**协作纪律**，不是安全边界：它防误用，不防对抗；真正的边界是检视——改动要么在某个 Task 的工作区里（能被检视），要么被拒。

- 事实：本地 HTTP API 监听 `127.0.0.1`（`src/main.ts:84`）且没有鉴权（`src/server.ts` 的写路由里，与鉴权相关的只有 `:100` 的日志脱敏正则）；
  `bash` / `powershell` 是全员档；bash 守卫自述「不是安全边界，真正的边界是检视」（`src/write-guard.ts:450-453`、`:565`）。
- 所以有 `bash` 的 Agent 理论上能绕过工具层。用户 2026-12-09 拍板：不做本地 API 令牌、不搬权限存储、不做 bash 沙箱。
- 另一条路：`agent.json` 在 Agent 自己的 Task 家目录工作区里可编辑，**提交后合并**才生效。
  合并前有护栏：差异里 `agent.json` 的 `tools.granted/denied` 变过就不合（`blocked`，`src/task-merge.ts`
  的 `agentToolsChangesOf`；机器检查 `test/task-merge-guard.test.mjs` 的 MG-01′/04′/07′/08′）。

## 9 可见性

现状没有任何界面或接口展示有效工具集：`GET /api/agents/:id` 只回原始记录（`src/server.ts:236-241`）；
`lifeos_agent_list` 只回 id / name / description / archived（`src/peer.ts:623-642`）。要看就用 §10 现算。

## 10 怎么重算（只读）

在项目仓里用同一份实现现算（Node 24，可直接跑 `.ts`）：

```bash
cd ~/Code/lifeos && node --input-type=module -e '
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TOOL_POLICY, effectiveToolsOf } from "./src/tool-policy.ts";
const root = join(homedir(), ".lifeos", "agents");
const admin = TOOL_POLICY.filter((p) => p.access === "admin").map((p) => p.name);
for (const name of readdirSync(root).sort()) {
  const raw = JSON.parse(readFileSync(join(root, name, "agent.json"), "utf8"));
  const eff = effectiveToolsOf(raw);
  console.log(raw.id, raw.archivedAt ? "(archived)" : "", eff.length, admin.filter((n) => eff.includes(n)).join(","));
}'
```

每行是：Agent id、是否已归档、有效工具数、持有的 admin 档工具。这是会变的数据，不写进本文。

## 11 相关

- feature 的成员与工具权限无关（成员不带来任何权限）；feature 的机制见 `tasks.md`。
- 本机制的缺陷清单、设计与任务书：需求 `f-zczrijefjxbh`（`~/.lifeos/projects/lifeos/features/f-zczrijefjxbh/docs/`）。
