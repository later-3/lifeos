# 身份（D1 地基）：谁能发一个请求

> 事实与判据。运行方式见任务书 `32-demo1-plan-and-dispatch.md` §2；本文只写"现在是什么样、怎么查"。
> 实现：`src/identity.ts`（唯一实现）+ `src/guest/db.ts` 的两张新表 + `src/server.ts` 的一个中间件。

## 1 四种 principal

| principal | 什么时候 | `/api/*` 是否放行 |
|---|---|---|
| `user` | 带 `lifeos_session` cookie 且 token 有效（用户未 disabled） | ✅ |
| `guest` | 带 `lifeos_guest` cookie 且 token 有效（访客，属于某个邀请码） | ✅ |
| `anonymous-local` | 没有有效 cookie + 请求来自**回环** + `requireLogin === false` | ✅ |
| `anonymous` | 其余（远程且没有有效 cookie / 回环但已开登录） | ❌ 401 `identity_required` |

判定写在 `pickPrincipal(facts)`（纯函数，可穷举单测）：用户 > 访客 > 本机匿名 > 匿名。
请求侧由 `resolvePrincipal(c)` 收集事实（验两种 cookie、看 socket 地址、读配置）后调用它。

**guest 为什么也算有身份**：访客的 `/api/guest/*`（会话/消息）本来就带 `lifeos_guest` cookie；
若当他是匿名，局域网演示的访客流程会立刻 401 —— 那不是身份地基，是把功能打断。

## 2 白名单（不需要身份）

`isIdentityFreePath()`：

- `GET /api/lan`
- `GET /api/guest/invite/:code`（公开探测邀请码）
- `POST /api/guest/register` · `POST /api/guest/login`
- `POST /api/guest/logout`（没有有效 cookie 时也应当能成功清 cookie）

其余 `/api/*` 都要过闸门。

## 3 配置

`$LIFEOS_HOME/config/auth.json`：

```json
{ "requireLogin": false }
```

- **文件缺失 / 坏 JSON → 一律当 `false`**（坏文件另记一条 `warn`，不静默改变行为）；
- 按 mtime 缓存：改完**不必重启**也生效（任务书验收仍按"重启"做，两者都成立）；
- `requireLogin: false`（默认）时，**本机行为与改动前完全一致**（回滚点）。

## 4 表

```sql
users(id, kind, username, email, status, created_at, last_seen_at)      -- kind: owner | external
  UNIQUE(kind, username)
user_sessions(id, user_id, token_hash, created_at, last_seen_at, revoked_at, client_label)
  UNIQUE(token_hash)
```

- 与访客那套（`guest_users` / `guest_tokens`）**并列，不复用**：访客是"某个邀请码下的外部人"，
  这里是"这个 Life OS 的用户"，唯一性与生命周期不同；
- 启动自检 `ensureOwnerUser()`：没有 owner 就建一个（`username: "owner"`，`status: active`），**不强制登录**；
- token：32 字节 base64url，库里只存 sha256；登出 = `revoked_at`（前端删 cookie 只是顺带，见 `29-scenario-separation.md` §8.1）。

## 5 中间件位置（踩过的坑）

`src/server.ts` 的 `createApp()` 里，`app.use("/api/*", identityGate())` **必须注册在所有 `/api` 路由之前**。
Hono 按注册顺序匹配：晚于路由注册的 `use`，对已经返回响应的请求不会再跑 ——
第一版放在路由表末尾，实测 `/api/agents` 仍是 200（闸门等于没装）。

## 6 行为变化（必须知道）

- **本机**（回环）：`requireLogin=false` 时零变化；开了登录后本机也必须带 cookie。
- **局域网/远程**：从这一天起，**没有有效 cookie 的 `/api/*` 一律 401**（G6 想关闭的暴露面）。
  访客带 `lifeos_guest` cookie 仍可用；`/g/*` 页面与白名单端点不受影响。

## 7 怎么验

```bash
pnpm typecheck && pnpm test                     # 0 fail
# 真实例（临时 HOME + 随机端口）四条判据一键跑：
bash <task>/evidence/d1-acceptance.sh
```

输出里应有：`/api/agents → 200`（未开登录）、`→ 401 identity_required`（开登录无 cookie）、
`→ 200`（带登录 cookie）、`/api/lan` 与 `/api/guest/invite/<不存在>` 仍 200、`user_sessions` 有对应的 `client_label` 行。
