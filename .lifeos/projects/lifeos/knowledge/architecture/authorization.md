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

## 5b HTTP owner-only 双闸先例与「打断」的四层主体（f-zdtamigmw11n C1）

**owner-only 双闸先例**（照这两处抄，不另造形态）：`GET /api/entities`（server.ts:311）、
`POST /api/sandbox/diagnostics`（:327）、`POST .../abort`（C1 后）——
**两道闸：**① 不进 `PRINCIPAL_SCOPED` 放行表（`authorize/routes.ts` 默认拒绝，`server.ts:253` 中间件先拦非 owner）；
② 处理器内再判 `isOwnerPrincipal`（第二刀）。为什么两道：放行表是**人维护的**——将来有人把端点加进
`PRINCIPAL_SCOPED`（放宽到 principal 级），第二刀仍把非 owner 拦在处理器外（活性：放宽默认闸 + 摘刀 → 访客 200 → 用例红，已实测）。

**anonymous-local 的语义事实（写测试/写判据前先读）**：`isOwnerPrincipal` 把 `anonymous-local`
（本机回环 + 无 cookie + 未开登录）判 owner（`authorize/types.ts:43-44`）——而**本机 curl 正是 Agent 沙箱的形态**。
所以 HTTP 身份闸拦得住访客/远程匿名，**拦不住本机 curl**；Agent 侧的边界靠①规范（agent-tool-first：事项处理走工具）
②工具内资源鉴权③分期资源闸（todo #214）三层收，不靠 HTTP 身份闸。写验收句时不要写「anonymous-local → 403」
——那等于改身份地基语义，且会拦掉测试/e2e 合法通道。

**打断（abort）的四层主体判据**（`lifeos_session_abort` 工具内 `assertCanAbortSession`，agent-tools.ts）：

| 层 | 谁 | 判据（全部走 `reduceTurnOrigin` 归约，不写字段级第二套） |
|---|---|---|
| L4 管理员 | `holdsTool(GRANT_TOOL_NAME)`（唯一判据，不直接判 isToolAdmin） | 管理员 ∪ 被授予者 |
| L3 归属者 | 调用者归约 owner（快速通道）；guest 名下比 `owner_principal` | 来源与 `assertCanReadSession` 同一（`readGuestSessionLink`；无 link → `owner:local`） |
| L1 当前轮发起者 | 目标最后一条 origin 归约 == 调用者 | agent 比 `actor.agentId === ctx.agentId` 或目标 origin `initiatorSessionId === ctx.sessionId`；guest 比 userId；batch 遍历任一命中 |
| L2 派活发起方 | 目标 origins 任一条 agent origin 的 `initiatorSessionId === ctx.sessionId` | 覆盖“目标后被用户插话 / 处于回执轮”场景 |

- **轮次身份事实**：工具调用的身份 = 该轮发起者归约后的 Actor——用户在 Agent 会话里发起的轮 → owner；
  派活轮 → 发起方 Agent；回执轮 → 回执发送方 Agent。用户授意的打断 → owner 快速通道。
- **跨级停不支持**（方案 R1 Q10）：arch 停不了孙级（tester），须经直接派活方——最小权限，拒文案已说明。
- **会话所属 Agent 不放行**（R1 Q6）：不补第五类——会话主人停自己会话有 UI，模型不停自己。
- HTTP `POST .../abort` 只留主人（owner-only 双闸）；访客打断通道待独立权限模型（todo 登记，不与本节混）。
- 用例：`test/session-abort.test.mjs`（四层正反 + purgeQueue 语义 + idle 如实 + HTTP owner/guest）。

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

**grants 的资源种类（0073 扩展）**：`agent` / `project` 是授权骨架（`userRoleOf` 只数这两类取最弱）；
`session` / `tool` 是会话级绑定；`feature` / `task` 是 project 行的**细化**（resourceId = `a/p/feature[.task]`），
让"用户可见 scopes == grants"精确成立。PATCH 用户 scopes 时只替换前四类、保留 session/tool。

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
- **bash 侧判据是「廉价的第一道筛选」，不是边界**（用户 2026-12-23 拍板，见 6c.4 末尾）：
  **真正的边界是进程层**（macOS seatbelt 6c.2；Linux 待 bwrap/landlock，#210）。
  shell 的判据**不追求完备**——完备需要把"命令位置上的词"变白名单（任何未建模的构造一律拒），
  代价是正常干活被拦；取舍：**正常场景挡得住即可（代码层面 80–90%），专门想办法绕的场景不防**，
  只有大量出现才回头优化。不追的清单登记在 `tasks/0008/todo/todo.md`（未知名包装词、`&` 后台、`CDPATH`、
  `cd ~user`、`xargs`、`find -exec`、glob 展开）。

**`/api/fs`**：roots 仍由 `fsScopeFor(principal)` 提供（输入），路径判定改用 `pathPolicy`
（删掉了原来"非主人不许碰家目录"的特判——它被表覆盖）。主人 → 全部根；访客/外部用户 → 只有 project grant
解析出的目录；内置 workspace 没有路径 → 不给根。

### 6c.2 进程隔离：bash 的 OS 沙箱（0068 · P2）

> 沙箱里某个程序跑不动（如 Chromium SIGSEGV）时的标准动作见 [`sandbox-browser.md`](./sandbox-browser.md)（srt 的"诊断→精确允许"，不关沙箱）。

**分界线变了**：P1 之后 agent 的 shell 仍"没有边界"（`python -c "open(config)"` 拦不住，见 6c 威胁模型）；
P2 起 **macOS 上这条道被 OS 沙箱封住**：`bash` 的命令在 `sandbox-exec` 里跑，
profile **由同一张 `PATH_RULES` 生成**（`src/sandbox/profile.ts`）——同一张表，两个执行层。
不支持沙箱的平台（Linux 需 `bubblewrap`、Windows 没有）明确**没有**这层边界（`channels.sandbox = "planned"`）。

- **注入点**：`agent-host` 把 `createBashToolDefinition(cwd, { spawnHook })` 作为**同名 custom tool** 交给
  `createAgentSession`（Pi 的 `customTools` 按名字覆盖内置定义）。`spawnHook` 只拿到 `{command,cwd,env}`，
  所以**每轮主体**由 `tool-loadout` 的 `before_agent_start` 写入（与工具集**同一归约**：
  `reduceTurnOrigin` + `pathSubjectOfActor`），spawnHook 用 `env.PI_SESSION_ID` 取回；取不到 = guest（最严）。
- **profile 形状**：`(deny default)` → essentials（`process*`/`signal`/`file-read*`/`sysctl-read`/
  `mach-lookup`/`ipc-posix*`/`system-socket`/`/dev/null`）→ 规则 deny → 写 allow-only → 网络。
  **顺序即语义**：宽 `(allow file-read*)` 在该层所有 `(deny file-read*)` 之前（seatbelt 后匹配者胜）。
- **路径必须 realpath**：macOS 的 `/var` → `/private/var` 是符号链接，`(subpath "/var/…")` 匹配不到实际访问
  （实测：不 realpath 时 deny 整块失效——guest 能读 `config`、agent 能读 `~/.ssh`）。
- **主体差异**：guest/none → 读=只 cwd（先整块 deny LIFEOS 再 allow cwd）、写=只 cwd；
  agent/owner → 读=按规则 deny 集、写=cwd + `agents/<自己>/**` + TMPDIR + `/dev/null`（write-guard 仍是第一层）。
- **网络**：默认 **拒外网、放行 loopback**（本地测试/开发服务器要它）。
  `config/sandbox.json` 的 `{"network":"allow"}`（**owner-only 写**；坏值/坏 JSON → deny + warn）放开外网，
  但**仅对 agent/owner**；guest/none 永远只有 loopback。**没有域名白名单**——seatbelt 不能按域名过滤，
  要做就得引入本地代理（srt 的做法），登记 todo。
  代价（要说清）：默认 deny 下 agent 的 `pnpm install` / `git push` / `curl` 外网**失败**。
- **fail-closed**：profile 生成抛错或 darwin 上 `sandbox-exec` 不存在 → spawnHook 抛错、该次 bash 直接失败，
  **不降级裸跑**。Linux/Windows → 不包裹 + 启动 warn 一次。
- **覆盖与测试**：`channels.sandbox` 平台化（darwin → `enforced`，其它 → `planned`）；
  `test/sandbox-profile.test.mjs` 断言"每条规则的 deny 都进了 profile、加一行规则就多一条 deny、顺序正确"；
  `test/sandbox-e2e.test.mjs` 真跑 A1（python 读 config 失败）、A2（外网被拒/loopback 通）、
  A3（`git status`/`node -e` 正常）、A9（agent 读 `~/.ssh` 拒；guest 读 cwd 可以、读 LIFEOS 其它拒）。

### 6c.3 写守卫判据 ④：可写前缀是代码里的声明表（coder 0007 · 2026-12-23）

**事实**：`write-guard.ts` 的 `decideWrite` 第 ④ 条「非主区内容 → 允许」**不再问 git 的忽略表**。放行来源只有两类，都在代码里：

| 类 | 判据 | 闸 |
|---|---|---|
| (a) 工作区挂载点内部 | `worktreeMountOf(target)`（`src/worktree-mount.ts`，唯一判据） | 必须是注册过的工作区 + 在该挂载点允许的范围内（N1/N2/R1–R3） |
| (b) 声明表的可写前缀 | `writableAreaOf(subject, target, { home })`（`src/authorize/path.ts`）= `WRITABLE_PREFIXES` ∪ `PATH_RULES` 里对该主体给 `rw` **且属于运行数据类**的行（白名单 `RUNTIME_DATA_RULES`，默认不收） | 受保护先于可写（函数内构造成立，不靠调用顺序） |

两类都再加一道**收紧方向**的输入：目标在主区索引里（tracked，`git ls-files`）→ 仍拒（`reference/AGENTS.md` 这类 `add -f` 跟踪的主区文档）。
索引**读不到**时判据 ④ 不放行（`trackedFilesOf` 返回 `undefined`，并记 warn）；家目录不是 git 仓 → 没有被跟踪的文件（空集）。

**为什么**（授权判据的输入分级）：旧判据是「`git check-ignore` 说被忽略且未 tracked → 允许」，而忽略表的四个来源
（工作区 `.gitignore` · `.git/config` 的 `core.excludesFile` · `.git/worktrees/<n>/config.worktree` · `.git/info/exclude`）
全在 Agent 可写位置——reviewer 实测一条 `git config core.excludesFile <f>` 就能让 `projects/<pid>/knowledge/x.md`、
`agents/<别的 agent>/specs/x.md` 从拒变放行（`reviewer/lifeos/f-b75pwn5nnrer/0003` §2.1-④；案例 C552）。
规则：**放行方向的输入必须在信任边界内（= 代码）；收紧方向的输入才可以读边界外的事实**。

**边界（诚实写清）**：
- 挂载点 (a) 不能写成文本模式：`**/*/{home,repo,worktree}/**` 比 `worktreeMountOf` 宽，`knowledge/x/home/evil.md` 会绕过两道闸；
- 判据 ④ 只管家目录仓，家目录之外一律不算（`worktreeMountOf` 是纯路径判定）；
- **判据用真实落点**（`src/real-path.ts`：`realpath.native` + 最近存在的祖先；交叉核对 #2 / #6）：符号链接、大小写与 Unicode 归一化变体都按解析后的位置判。
  可写前缀 / 工作区里指向别处的链接 → 拒；悬空的链接（目标还不存在）解析不了 → 拒；大小写不敏感的文件系统上 tracked 文件的大小写变体 → 仍拒。
  ③ 仍判原始路径（绝对规则按 `process.env.HOME` 展开，要能点名 rule id）；真实落点那一遍由 ④ 的 `writableAreaOf` 再过一次 `pathPolicy`。
  残留边界：tracked 文件**已从盘上消失**时，它的大小写变体是个新文件（git 在 status 里把它报成原路径的修改，可见）；判完之后链接被换（TOCTOU）不在守卫范围；
  `task-git-rm.ts` 的 `realResolveOf` 仍是 JS realpath（不解大小写），迁到共享 helper 要带它的用例单独做；bash 守卫的 git 写判定（`isInsideWorktree`）仍判字符串——它本来就自称"不是安全边界"；
- 顺带收紧的（旧判据下是"顺带放行"的）：OS/程序产物（`.DS_Store`、`attachments/`、`cache/`、散落的 `*.log`、`.commitmsg-*`）、
  非家目录根的嵌套 `state/` 与 `config/`、不在 `PATH_RULES` 形状里的 `projects/<pid>/sessions/`、`projects/<pid>/specs/reference/`（真家目录 `.gitignore` 漂移所致）；
- 规则派生是**白名单**（`RUNTIME_DATA_RULES`，默认不收，恰为四条）：`config` / `state` / `ext-state` / `backup`——它们是运行数据，主人经界面 / 工具直接落盘是常态。
  对 owner 的可写面因此 = 声明前缀 ∪ 这 4 条。不派生的：`users`、`memory`（没被忽略的文档区）、四条 `memory-runtime`（记忆库的运行时存储，走 `lifeos_memory_*`）——
  表里的 owner `rw` 说的是**特权通道**（`PUT /api/profile`、`lifeos_memory_*`）能做什么，不是 owner 这一轮的 `write` 工具能直写主区（架构师裁决）；
  `worktree-marker`（注册标记，拍板收紧）、`credentials-*`（家目录之外）。
  （第一版按 `rw` 自动派生，让 owner 多出两处可写——2026-12-23 交叉核对 D1，案例 C554；W6 逐条机器验证“被模板 .gitignore 忽略”）；
- 未进表的忽略项保持拒（架构师裁决；逐条理由在 `authorize/path.ts` 该节注释）：`attachments/`、`cache/`（走各自的模块通道）、散落的 `*.log`（不该由 Agent 写进家目录）、
  根级 `tasks/**/reference/`（过程资料，走 Task 工作区）、`.DS_Store`。唯一放开 `.commitmsg-*`（Agent 的 `git commit -F` 稿子）——它是“段内通配”，用 `namePrefix`（最后一段以它开头，任意深度）表达，不去扩共用的模式引擎。
- `lifeos_snapshot` 的 D9 自检同病同治：读 `<home>/.gitignore` 文本（`gitignoreIgnoresDir`，只认恰好忽略该目录的四种写法），不经 git；
  `lifeos_git_rm` 的 `trackedOf`（`git ls-files -- <路径>`，只读索引）不受忽略表影响，已核无影响（`test/git-rm.test.mjs` X1）。

**加一行可写前缀之前必须回答**（写在 `authorize/path.ts` 该节注释里；W5 把第 3 条做成机器判据）：谁在写它（A 级证据）· 是否已被 `PATH_RULES` 保护 · 是否真被模板 `.gitignore` 忽略。

**怎么验**：`test/authorize-static.test.mjs`——S 组结构（判据路径的代码里不得出现忽略表来源；用 TypeScript 解析器去注释，S0 自检测量通道）、
A 组攻击复现（四个来源真改掉仍拒）、W 组表自洽、R 组真实落点（符号链接 / 悬空链接 / 大小写变体）。既有对照：`test/write-guard.test.mjs` G3/G3b/G8/G9/G10/N1–N5/M1/R1–R7/A1。

### 6c.4 入口路径（coder 0008；0008 修订 D1–D5）：所有通道同一个真实落点，`real` 由**执行者的 landing** 求出

- **入口清单**（2026-12-23 实测的六条）：`write`/`edit` 的 `path`、`read/grep/find/ls` 的 `path`、`bash` 的写目标
  （重定向 / `mkdir` / `ln` / `tee` / `sed -i` / `dd` / 解释器引号）、`bash` 的读 token（**含裸名**）、`/api/fs` 的 `path`（guest 可达）、guest 的 `roots` 基准。
- **根因（reviewer 0003 D1–D4）**：判据用的串 ≠ 执行者消费的串。Pi 会**词法折叠** `..`（`resolveToCwd`），shell token 不折；
  守卫拿“原始串 + 未折叠串的 realpath”去判，执行者拿折叠后的串打开——错位一步就判过 ≠ 落到那。
- **实现**：`src/entry-path.ts` 是唯一入口解析，**按执行者分语义**：
  - `piLandingPathOf`：复刻 Pi `resolveToCwd`（`normalizePath` 剥 `@` / `file://` / Unicode 空白 / `~` → OS home，再 `path.resolve` 词法折叠）；
  - `shellLandingPathOf`：去引号（调用方）、`~` 展开、相对拼 cwd；**不剥 `@`、不认 `file://`、不折 `..`**（字面文件 `@leak` 不是 `/leak`）；
  - `resolveLocalEntry`：`/api/fs`（node fs 打开的就是 `resolve(path)`）。
  `resolveEntryPathOf` 必须声明 `semantics`（`pi` / `shell` / `local`）；`real = realPathOf(landing)`。
- **判定**：`decideEntryPath` 两遍都判、取严：real 那遍配 **real 基准**（home / OS home 先 realpath）；
  display 那遍配**与 display 同形的基准**（调用方给的 home / OS home 原样）——**不得**用“real 那遍兜住了”降级 display 那遍（N4）；
  **不因 `display===real` 跳过第二遍**；real 先判（带得出 rule id）、display 后判。
- **类型约束**：`RealPath` 是 brand，只有 `realPathOf` 能产出；`decideWrite` 的入参是 `{target: string; real: RealPath}`——
  入口不解析就交给判据 = 编译错误。`decideWriteEntry` 是写工具的唯一入口（`semantics` **必填、无默认值**；缺省/undefined 一律 fail-closed，N2）；
  读侧 `readPathVerdict`/`bashReadVerdict` 内部走同一解析。
- **bash = 命令状态机（`src/command-walk.ts`，M1/M2 修订）**：按**执行顺序**走一遍，维护
  `{logicalPwd, physicalCwd, oldPwd, dirStack, createdDirs, createdLinks}`：
  - `mkdir`（含 `-p`）建出的目录进 `createdDirs`，后续 `cd` **认它**（M1 根因 = 只认已存在）；
    “穿过未落盘目录”的路径用 createdDirs 物理解析（`realPathOf` 在 `<cwd>/d/../leak` 上会因为 `d` 不存在而失败）；
  - `pushd` / `popd` / `cd -` / `cd -L` / `cd -P` 同款更新（M2）；`cd` 失败时 PWD 不变；
  - 同命令 `ln -s` 跟踪；`git -C` / 递归脚本按 physical cwd；`bash script` / `bash -c` 递归走同一状态机（状态不回流）；
  - **认不出来且会改变状态的构造一律 fail-closed**：子 shell `( … )`、命令替换 `$( … )` / 反引号、
    `eval` / `source` / `.` / `exec`、`cd`/`pushd` 到变量展开目标（`cd "$D"`）、控制结构（`for`/`if`/…）、
    管道里的 `cd`、嵌套超深。默认从“不认识当没发生”反转为“不认识 = 拒”。
  - 读守卫与写守卫**只消费状态机的事件**（`read` / `write` / `git-write`），不各自解析命令（结构测试 S5）。
- **工作区挂载点**：`<taskDir>/repo`（与 `home`）是软链时，只允许指向**本 Task** 的注册工作区（marker 的 `taskId` + `kind`）；
  指向主区文档区 / 别的 Task → 拒。
- **残留（如实）**：硬链接（`realpath` 分不出）；判完之后链接被换（TOCTOU）；Pi 读工具的 NFD / 弯引号回退只在“给定名字不存在、变体存在”时有差；
  shell 仍不是硬边界；裸名判定会让“参数恰好是受保护目录名”的命令被误拒（与原文字面兜底同一类，登记 todo）。
- **怎么验**：`test/path-bypass.test.mjs` P1–P7 + D1–D5 + T1–T4 + N1/N2/N4 + M1/M2 + fail-closed（双向）+ S1–S5（结构：入口解析只有一处、
  Pi/shell landing 只在 entry-path、`realpath.native` 只在 real-path、`decideWrite` 只收 brand、**状态字段只在 command-walk.ts 更新**、
  S1 递归扫描 `src/**/*.ts` + S1b 活性自测）；reviewer 脚本 `reviewer/lifeos/f-zczrijefjxbh/0003/evidence/repro-*.mjs` /
  `recheck-*.mjs` 改前红→改后绿；fail-closed 活性：摘掉判定 → fail-closed 用例红。

- **范围与取舍（用户 2026-12-23 拍板）**：bash 判据是**廉价的第一道筛选**，不是边界；**正常场景挡得住即可**，
  专门绕过不防（不追完备，不为了单个用例扩大解析器）。四件“正常人会打的字”已做：常见前缀词拆内层
  （builtin/command/time/!/env/nice/timeout/nohup）、cwd 变更目标必须是字面路径（`cd d*` 拒）、
  `bash -c` 选项按 getopt（`-o pipefail` 不把 pipefail 当命令串）、`mkdir` 簿记按真实语义（无 `-p` 父不存在不记；
  `-m 755` 的 755 不是目录；未知选项拒）。未知名包装词 / `&` 后台 / `CDPATH` / `cd ~user` / `xargs` / `find -exec` /
  glob 展开 → todo，不阻塞。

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
