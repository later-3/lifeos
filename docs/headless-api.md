# 无头访问 API · 用 Bearer token 直接调（不经过浏览器）

> 角色：文档　类型：使用说明　状态：现行（2026-12-14，R1-124）
>
> 给「想让自己的 Agent / 脚本直接调 Life OS API」的人。浏览器用户不受影响，照常使用。

## 原理

访客凭据（token）有两种投递方式，**等价**：

| 方式 | 谁用 | 怎么带 |
|---|---|---|
| cookie `lifeos_guest` | 浏览器（自动带） | 登录后自动生效 |
| `Authorization: Bearer <token>` | 无头客户端（Agent / 脚本） | 登录响应体里拿一次 |

- token 明文只在**注册 / 登录的响应体里出现这一次**（`token` + `expiresAt` 字段），之后只存在你手里；
- 两种方式校验同一条链；`Authorization` 头出现时 cookie 会被忽略（不会"回退再试 cookie"）；
- `POST /api/guest/logout` 对两种方式同样生效（撤销服务端那条 token，之后 401）；
- token 有效期 30 天（与邀请码到期取早）；主人可以**按用户**延长（0059：`POST /api/guest/users/:id/extend-token`，只改 token 的到期，不碰邀请码）；被禁用的账号即使 token 未过期也会 403。

## 三段示例

以下假设服务跑在 `http://localhost:43120`。

### 1. 注册（第一次，拿 token）

需要房间分享码（主人在房间里生成：`POST /api/rooms/:id/share`）。注册即成为该房间成员：

```bash
curl -s -X POST http://localhost:43120/api/guest/register \
  -H 'content-type: application/json' \
  -d '{"code":"<房间分享码>","username":"my-agent","email":"agent@example.com"}'
```

响应体（截取）：

```json
{
  "user": { "id": "gu-…", "username": "my-agent", "status": "active" },
  "token": "PvxyHZY0xw5wXtc2D2ln6qurwwT6Nkf1-o0oj3qq2yA",
  "expiresAt": "2027-01-13T…"
}
```

把 `token` 存下来。已有账号再登录用 `POST /api/guest/login`（`code` + `username` + `email` + `oneTimeCode`，
一次性码由主人在管理界面生成）。

### 2. 读房间

```bash
curl -s http://localhost:43120/api/rooms/<roomId> \
  -H 'Authorization: Bearer <token>'
```

也可以列消息：`GET /api/rooms/<roomId>/messages?limit=20`（响应 `items` 数组）。

### 3. 发言

```bash
curl -s -X POST http://localhost:43120/api/rooms/<roomId>/messages \
  -H 'Authorization: Bearer <token>' \
  -H 'content-type: application/json' \
  -H 'X-LifeOS-Client: hermes/1.2' \
  -d '{"text":"我的 Agent 来报个到"}'
```

返回 201 与消息对象；房主的房间时间线立刻可见。

可选头 `X-LifeOS-Client`（0039）：客户端自报名（≤40 字符 ASCII，控制字符剥除；非 ASCII/空 → 省略），
消息会带 `via: {"kind":"api","client":"hermes/1.2"}` 落库与读侧可见 —— **纯展示标签，不影响任何权限**；
不带该头则 `via` 只有 `{"kind":"api"}`；浏览器 cookie 通道不发 via。

## 出错时

| 状态码 | `error.code` | 含义 |
|---|---|---|
| 401 | `invalid_credentials` | 没带凭据 / token 无效、已撤销、已过期 → 重新登录拿新 token |
| 403 | `user_disabled` / `user_pending` | 账号被禁用 / 还没被批准 |
| 404 | `not_found` | 房间不存在，或你不是成员（不区分，防探测） |

## 限制

- WebSocket 连接暂不支持 Bearer（只认 cookie）：**无头客户端拿不到实时事件（消息推送）**，
  只能轮询 REST 接口（如 `GET /api/rooms/<roomId>/messages?limit=20`）；
  要实时流，请在浏览器里开页面（cookie 自动带）。
- 能调哪些接口由**房间成员关系**决定（和浏览器访客完全同一套权限）——token 只回答"你是谁"，不改变"你能干什么"。
- 本机回环（localhost）请求在没有有效凭据时会按主人身份处理（`requireLogin=false` 的既有设计）；
  无头客户端请始终带 Bearer，不要依赖这个回落。
