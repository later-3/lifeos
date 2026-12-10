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

## 7 已知边界

- 没有前端改造：主人/访客界面仍按老形状渲染（D3/D4 起）。
- 分享链接（session 级 grant 给人的入口）尚未开放 —— `sessionPolicy` 已支持显式 session grant，缺的是发放入口。
- 存量库靠 `ensureColumn()` 加列迁移；老邀请码没有 `role` → 按 `viewer` 处理（最保守）。
