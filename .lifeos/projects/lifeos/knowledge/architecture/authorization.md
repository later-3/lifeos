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

主人 = `anonymous-local`（回环 + 未开登录）或 `user.isOwner`（`users.kind === "owner"`）。

## 3 工具按角色（取代 #96 的「临时全开」）

| 角色 | 工具 |
|---|---|
| viewer（默认） | `read grep find ls` |
| runner | viewer + `bash` |
| editor | viewer + `write edit` |
| owner | 全部 |

会话创建时 `createSession(..., toolNamesForRole(role))` —— 会话级白名单，主人会话不受影响。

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

## 6c 文件浏览（`/api/fs/*`）：按 principal 过滤

- **主人**（本机 / 登录主人）→ 全部根（`readRoots()`：家目录 + 用户加过的根），行为与从前一致。
- **访客 / 外部用户** → 只有 `grant(project)` 覆盖的项目目录（`resource_id = agent/project` 解析成真实路径）；
  内置 `workspace` 没有文件系统路径 → **不给**；没有 project grant → `roots: []`。
- **硬拒绝**：非主人访问 `LIFEOS_HOME` 内任何路径（`config/`、`state/`、`agents/`、`sessions/`）→ **403 `forbidden`**，
  **不因为"它在某个根里面"就放行**（洞就出在这里：默认根 = 家目录）。
- `POST /api/fs/roots`（加根）非主人 → 403；`browse`（目录选择器）也必须落在自己的根内。
- 实现：`src/authorize/fs.ts` 的 `fsScopeFor()` + `src/fs.ts` 的 `guardPath()`（唯一硬判据）+ `server.ts` 五条路由。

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
