# 授权（D2）：grants + canSee + 数据层过滤

> 事实与判据。设计背景见 `32-demo1-plan-and-dispatch.md` §3、`30-demo1-scope.md` §8。
> 实现：`src/grants.ts`（存取）、`src/authorize/`（判定）、`src/guest/*` 与 `src/server.ts`（接入）。

## 1 表

```sql
grants(id, resource_type, resource_id, principal_type, principal_id, role, expires_at?, created_at)
  -- resource_type: agent | session | project | tool
  -- principal_type: user | agent | anyone      role: owner | editor | runner | viewer
```

- `expires_at` 为空 = 永不过期；所有读都过滤过期行。
- **邀请码注册即落授权**：每条 `allowed` 变成一条 agent grant + 一条 project grant，角色取码上的 `role`。
  码的 `role` 存在 `guest_invites.role`（迁移加列，缺省 `viewer`）。
- 访客与登录用户共用 `principal_type = "user"` + 用户 id（访客 id 来自 `guest_users`）。

## 2 判定入口

`canSee(principal, action, resource)`（`src/authorize/index.ts`）只做分发，规则在四个 policy 文件里：

| 资源 | 文件 | 规则要点 |
|---|---|---|
| agent | `agent.ts` | 主人全权；其他人看 grant；`write/run` 要 editor 起；`manage` 只属于主人 |
| session | `session.ts` | **看会话自己的 `owner_principal`**；别人一律拒（有 agent 级 grant 也不放行） |
| project | `project.ts` | 项目 grant 或所属 Agent 的 grant；`write/run` 要 editor 起 |
| tool | `tool.ts` | 按**角色**下发工具集；显式 tool grant 覆盖 |
| path | `path.ts` | **声明表 `PATH_RULES` + `pathPolicy`**（0063）：工具读、工具写、`/api/fs` 共用；见 §6c |

主人 = `anonymous-local`（回环 + 未开登录）或 `user.isOwner`（`users.kind === "owner"`）。

## 3 工具按角色（取代 #96 的「临时全开」）

| 角色 | 工具 |
|---|---|
| viewer（默认） | `read grep find ls` |
| runner | viewer + `bash` |
| editor | viewer + `write edit` |
| owner | 全部 |

会话创建时 `createSession(..., toolNamesForRole(role))` —— 会话级白名单，主人会话不受影响。

## 3b 每轮工具集按身份（0065 · F2）

**这一轮是谁发的 → 这一轮能用什么工具。** 两层概念，别混：

| 层 | 是什么 | 在哪 |
|---|---|---|
| **registry（能力上限）** | 这条会话的工具**注册表**（Pi `createAgentSession({tools})`）；建超集 = 该 Agent 的策略全集 `effectiveToolsOf(agent)` | 会话创建：访客会话 / 房间私聊（0065 起）；其余会话本来就是全集 |
| **active set（本轮可用）** | 钩子每轮算：`roleForTurn(origin, roomContext)` → `TOOL_SETS[role]`（unrestricted 时用策略集）∩ `effectiveToolsOf` ∩ `registered` | `src/tool-loadout.ts` 的 `before_agent_start`（**唯一 `setActiveTools` 写入口**） |

- **角色单一来源**：`tool-guard.ts` 的 `roleForTurn`（内部 `reduceTurnOrigin` + `roleOfActor`）；tool-guard 的判定与
  tool-loadout 的每轮工具集都从它取，不各写一套。
- **fail-closed**：无 origin / 损坏 origin → `viewer`（并记 warn；`reduceTurnOrigin` 对 batch 缺 `origins` 也回 `none`）。
- **房间上下文封顶 viewer**；`agent` 轮不查 `TOOL_SETS`（unrestricted）；`schedule → owner` 的理由写死在 `roleForTurn` 注释里
  （定时任务是主人自己排的自动化，不是外部来源——#174 加 `sessionTrustFloor` 时**不得**把它算成低信任）。
- **`TOOL_SETS` 不含 `lifeos_*`**：guest 分支天然拿不到系统工具；unrestricted 分支直接用策略集，不会被表砍掉。
- **旧会话不迁移**：0065 之前建的会话 registry 仍是窄集（如访客会话 4 件）→ owner 在这些旧会话里也受 registry 限制
  （fail-closed 方向）。不写会话文件做迁移；重建会话即恢复（todo #176 有再评估判据）。
- 用例：`test/tool-loadout-identity.test.mjs`（12 条矩阵 + 两条集成 + A1 结构 + 三条活性）。

## 4 四个列表接口的过滤方式

| 接口 | 主人 | 访客/外部用户 |
|---|---|---|
| `GET /api/agents` | 全量 | `canSee(agent, read)` 过滤后的 |
| `GET /api/guest/sessions` | 自己 Agent 下全部（可 `?user/?invite/?agent`） | 只有自己的（`owner_principal`） |
| `GET /api/guest/users` | 全量（`?invite=`） | **403 `forbidden`** |
| `GET /api/guest/replies` | 全量（`?state=`） | **403 `forbidden`** |

**另外**：`/api/guest/invites*`、`/api/guest/audit`、`/api/guest/users/:id/*`、`PUT /api/agents/:id/external`
也加了主人守卫 —— 身份闸门放行 `guest` 之后，不判角色的话访客能自己建邀请码。

## 5 会话归属

`guest_sessions.owner_principal`（迁移加列）= 用户 id 的前缀串。读侧以它为准，`user_id` 退化为索引列。
`assertGuestCanAccess()` 现在走 `canSee(session, read)`，越权一律 404（不泄露存在性）。

## 6 怎么验

```bash
pnpm typecheck && pnpm test        # 0 fail
node --experimental-strip-types <task>/evidence/d2-acceptance.mjs   # 12 条：隔离/主人列表/401/工具集/授权落库
node --experimental-strip-types <task>/evidence/d2-browser.mjs      # 8 条：真 Chromium 里的授权边界
```

## 6b `GET /api/me`（前端据此渲染）

```json
{ "kind": "anonymous-local" | "user" | "guest",
  "user": { "id": "...", "username": "...", "kind": "owner|external" } | null,
  "capabilities": { "canAdmin": true, "canWrite": true } }
```

- `anonymous-local`（本机未开登录）与登录 owner → 两个都是 true；
- `guest` 与外部登录用户 → 按 grants 的**最高角色**：viewer / runner → 都 false，editor → `canWrite:true`，`canAdmin` 恒 false；
- 纯匿名 → 401 `identity_required`。

取"最高角色"的原因：capabilities 是界面级开关（顶部菜单/写按钮），不是某个资源上的判定；
具体资源仍由 `canSee()` 逐次判。

## 6c 路径 / 文件权限：声明表 + 单一判据（0063）

**唯一判据**：`src/authorize/path.ts` 的 `pathPolicy(subject, action, {path, roots?})`。
工具读（`read/grep/find/ls`，以及 `bash/powershell` 的**读方向**）、工具写（`write-guard` 的判据③）、`/api/fs`
三个调用点都只调它；`canSee(principal, action, {type:"path", path})` 也分发到同一函数。

**声明表 `PATH_RULES`**（受保护路径只在这里出现一次；加一行 = 加一个受保护目录）：

**pattern 两种形态（0067）**：不带前缀 → **相对 LIFEOS home**（`resolveHome()`，既有规则全部如此）；
`~` / `$HOME` / `${HOME}` / `/` 开头 → **绝对路径**，前三种展开成 **OS home**（`os.homedir()`）。
绝对形态是为了家目录之外的凭据路径（否则 `homeRelative()` 返回 undefined 就走"owner/agent 一律放行"）。

| id | 对应路径 | owner | agent | guest | none |
|---|---|---|---|---|---|
| config | `config/` 下（LIFEOS home） | rw | none | none | none |
| state | `state/` 下 | rw | none | none | none |
| users | `users/` 下 | rw | none | none | none |
| sessions | 会话目录（agents → projects → sessions） | **none** | **none** | **none** | **none** |
| memory-runtime（四行：agents / projects / 共享 projects / 全局 memory 的 data·daemon·skills·logs） | 各处记忆库运行时 | rw | none | none | none |
| memory | `agents/<id>/memory/` 下（除运行时） | rw | self：read | none | none |
| worktree-marker | `.lifeos-worktree.json` | rw | none | none | none |
| credentials-ssh | `~/.ssh/` 下（OS home） | rw | none | none | none |
| credentials-netrc | `~/.netrc`（OS home） | rw | none | none | none |

**凭据两行的证据级别**（写清，别把推断写成"参考实现如此"）：
- `~/.ssh`：**A** —— srt README:193/268/353/362 的 `denyRead: ['~/.ssh']`「Deny read to SSH directory」；
- `~/.netrc`：**A** —— srt `test/sandbox/credential-deny.test.ts:108` 把 `~/.netrc` 当凭据文件 feed 进 deny 规则；
- **候补（B 推断，未进默认表）**：`~/.aws/**`、`~/.gnupg/**`、`~/.config/gcloud/**`、`~/.npmrc`、
  `~/.git-credentials`、`~/.docker/config.json`、`~/.kube/config`。**判据：拿到 A 级来源（参考实现/实测）再加一行**
  ——协议 §3.13 不许自创约束；机制已支持（加 pattern 即可）。登记在 `todo`。

判定：解析成绝对路径 → 按**最具体**命中的规则（`patternSpecificity`：第一个 `**` 之前的段数 → 确定段数，
枚举 `{a,b}` 也算确定段，所以 `memory-runtime` 压过 `memory`）；**同具体度**依次按
**更严者胜**（none < read < rw，按该主体解出的实际 access）与 **rule id 字典序**定 → **结果与规则在表里的顺序无关**。
命中即按 `allow`；不命中时 owner/agent 放行、guest 仅在其**可访问根**内（`/api/fs` 的 roots 来自 `fsScopeFor`，
工具侧是会话 cwd）、无 origin 只读放行；**fail-closed**：路径非绝对 / 主体认不出 / 规则匹配抛错 → 拒 + warn。
拒绝理由一律带 `path policy: … 命中规则 <id>（…）—— <why>`（可查"被哪条规则拒的"；原文兜底同口径带 rule id）。

**写方向的路径主体 = 这一轮的真实主体（0067 修的真洞）**：`write-guard` 曾写死 `{kind:"agent"}`，
导致 guest 列在写方向从未生效（访客能往 `config/` 写）。现在 `decideWrite` / `decideBash` 的 `subject` 必填，
由扩展从会话分支归约：`currentOriginOf → reduceTurnOrigin → pathSubjectOfActor`
（`reduceTurnOrigin` 在 `src/turn-actor.ts` 一处；`Actor→subject` 只有 `pathSubjectOfActor` 一处）。
带来的语义恢复：**owner 写 `config/**` 按表放行**（表里就是 owner rw）。

### 6c.1 规则 × 通道覆盖表（0067 · 覆盖诚实）

每条规则自带 `channels: Record<通道, "enforced" | "planned">`（**数据**，不是文档段落；也**不进 `Decision`**）。
通道：`tool-read` / `tool-write` / `api-fs` / `bash-read` / `bash-write` / `sandbox`。
本轮前五个 `enforced`、`sandbox: "planned"`（P2 用它生成 sandbox profile）。

**声明 = 实现**由 `test/path-channels.test.mjs` 机器校验：规则 × 通道跑**该通道的真实入口**
（`readPathVerdict` / `decideWrite` / `pathPolicyFor` / `bashReadVerdict` / `decideBash`），
声明 enforced 而实测放行 = 红；`planned` 只允许出现在 `sandbox`（别处声明 planned = 藏了一个没接的层）。

**威胁模型（不要把它当比它更强的东西）**：
- **guest / 外部用户 = 不可信**：表内规则 + 可访问根之外一律拒（工具与 `/api/fs` 两条路都测）。
- **owner / agent（我们自己的 AI）= 可信**：默认放行；表内对 agent 的 none 是**纵深**，不是 agent 的硬边界
  —— agent 有 `bash`，shell 边界是独立问题（todo #170；`python -c "open(...)"` 这类评估型命令挡不住）。
  **不得**在文档/回执里把"agent 被表拦"说成"agent 被制度性限权"。
- **shell 读方向**：`bash/powershell` 的命令串也过表（段解析 + 变量展开 + 原文兜底）；"解析不出"按原文命中处理。
- **sessions/ 对所有人 none（含主人）**：读会话用 `lifeos_session_read` 或界面。

**`/api/fs`**：roots 仍由 `fsScopeFor(principal)` 提供（输入），路径判定改用 `pathPolicy`
（删掉了原来"非主人不许碰家目录"的特判——它被表覆盖）。主人 → 全部根；访客/外部用户 → 只有 project grant
解析出的目录；内置 workspace 没有路径 → 不给根。

## 6d 生效性（D3）

- **禁用用户**：`status=disabled` 与"吊销该用户全部 `guest_tokens` / `user_sessions`"在**同一事务**；
  恢复（enable）**不**复活 token —— 禁用是作废凭据，恢复是允许重新登录（主人再发一次性登录码）。
- 已吊销 + 用户被禁用 → 鉴权回 **403 `user_disabled`**（不是 401，否则用户只会以为登录过期）。
- **撤销邀请码**：只停新注册；**已登录用户继续可用**（语义不变，测试锁住）。
- **审计**：`GET /api/guest/audit?limit=&offset=&invite=&action=&userId=&agent=` →
  `{items:[{id,action,userId,inviteId,agentId,sessionId,createdAt,detail}], total}`。
  `detail` 是变更摘要（`enabled=true` / `role=runner autoReply=true`），老行为 NULL。
- **审计的唯一读法是 CLI**（用户 2026-12-10 拍板：不在前端呈现，只做后端留痕）：

  ```bash
  pnpm audit:guest                                  # 最近 50 条，一行一条、人读
  node --experimental-strip-types scripts/guest-audit.mjs --action agent_external_changed --limit 5
  node --experimental-strip-types scripts/guest-audit.mjs --user laterzxhp --invite verify-runner --json
  ```

  输出形如 `18:20  主人  调整对外  Life Agent → 已开放` / `18:35  laterzxhp  用 verify-runner 建会话  Life Agent  01a264a5`。
  ID 一律翻成名字（agent 名 / 用户名 / 邀请码备注 / 会话 id 前 8 位），**翻不到显示原 ID，不猜**。
  过滤与接口共用 `auditWhereOf()`（一处实现）；`reply_approved` 这类"主人做的、作用于某访客"的动作，
  显示成 `主人 … 对 <username>`（库里记的 `user_id` 是被作用者，不是执行者）。

## 7 已知边界

- 没有前端改造：主人/访客界面仍按老形状渲染（D3/D4 起）。
- 分享链接（session 级 grant 给人的入口）尚未开放 —— `sessionPolicy` 已支持显式 session grant，缺的是发放入口。
- 存量库靠 `ensureColumn()` 加列迁移；老邀请码没有 `role` → 按 `viewer` 处理（最保守）。
