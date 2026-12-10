# guest-m1 — 场景一 M1（邀请码 / 访客身份）E2E harness

> 归属：e2e-tester/lifeos/f-bhbk56tf7gmx/0004
> 契约：`15-scenario1-contract.md` §1/§2/§7/§8；任务书：`18-e2e-M1-taskbook.md`
> 零模型、零运行时依赖（Node 24 自带 `http`/`fetch`/`crypto`）；只测 M1，不碰会话/消息/审批（M2/M3）。

## 一条命令

```bash
node scripts/e2e/guest-m1.mjs
```

默认起一个 `guest-m1-mock.mjs`（内存 mock），跑 5 组 M1 检查，落报告到
`tmp/e2e-guest-m1-<时间戳>/`（**总是保留**）：

- `report.md` / `report.json`：结论、每组的期望/实际、关键事实、清理结果；
- `evidence/http.jsonl`：每个请求/响应（token、oneTimeCode、cookie 已脱敏）；
- `evidence/service.log`、`evidence/service.jsonl`：mock 的日志与启动/停止记录。

后端 M1（`src/guest/`）交付后，用同一个 harness 跑真实例：

```bash
# 方式 A：harness 自己起一个临时 HOME/端口的实例（推荐，报告可取证）
node scripts/e2e/guest-m1.mjs --real --start 'cd /path/to/lifeos && node --experimental-strip-types src/install.ts && node --experimental-strip-types src/main.ts --port=$PORT'

# 方式 B：对已运行的主人实例跑（本地管理 API，无鉴权）
node scripts/e2e/guest-m1.mjs --real --base http://127.0.0.1:5173 [--agent <id>] [--project <pid>]
```

真实例模式会先 `PUT /api/agents/:id/external {enabled:true}`；若该路由 404（场景二后端未合入），
报告里记一条警告并假设 agent 已开放。`--start` 的临时 HOME 在成功后默认删除；有失败或 `--keep` 时保留。

## 参数

| 参数 | 说明 |
|---|---|
| `--real` | 用真实 Life OS 实例；默认 mock |
| `--out <dir>` | 报告/证据目录；默认 `tmp/e2e-guest-m1-<时间戳>`，不自动删除 |
| `--start <cmd>` | `--real`：起临时实例（`sh -c`；注入 `LIFEOS_HOME` / `PORT` / `E2E_PORT`） |
| `--base <url>` | `--real`：已运行实例地址（与 `--start` 二选一） |
| `--agent <id>` | `--real`：邀请码 allowed 用的 agent；默认 `GET /api/agents` 第一个 |
| `--project <pid>` | `--real`：邀请码 allowed 用的 project；默认该 agent 的第一个项目 |
| `--keep` | `--real --start`：成功后也保留临时 HOME |
| `--timeout <ms>` | 单条请求超时（默认 15000） |
| `--start-timeout <ms>` | 等实例/mock 就绪超时（默认 20000） |
| `--help` | 打印用法 |

## 检查（5 组，契约 §10 M1 验收句）

| # | 检查 | 断言要点 |
|---|---|---|
| M1-1 | 建码 → 注册 → 自动登录 | 12 位码（去 I/L/O/U/0/1）、备注/到期（默认 30 天）/列表可见；注册 200 + `lifeos_guest` cookie（HttpOnly / SameSite=Lax）；`/me` 同一用户；重复用户名/邮箱 409 `user_exists`；错码 401 `invite_invalid` |
| M1-2 | 换设备用一次性登录码 | 主人生成 6 位码；错码 401 `invalid_credentials`；不带旧 cookie 登录成功并发新 token；复用 401 |
| M1-3 | 禁用即时失效 | 禁用后旧 token 401/403（403 时 `user_disabled`）；恢复后 `/me` 200 + `active` |
| M1-4 | 轮换 / 撤销 / maxUses | 轮换后旧码注册 401、新码成功、`rotatedAt`；撤销后注册 401、`revokedAt`；`maxUses=1` 第二次注册 401；过期码（mock）401 |
| M1-5 | scope 与限流 | `/scopes` 只返回 allowed（1 条，无其他 agent/project）；越界 agent/project 建码 4xx 且不落库；注册第 11 次 429；登录第 11 次 429；登录码 5 次失败后 429 |

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 全部通过（skip 不计失败） |
| 1 | 至少一条断言失败 |
| 2 | 环境/启动/参数错误（例如真实例 `/api/guest/invites` 404 → 后端 M1 未交付） |

## 不测（留 M2/M3）

- 会话新建/继续、消息、审批、工具白名单（M2/M3）；共享/可见性；A2A；前端 UI。
- 登录码 10 分钟过期、token 30 天到期（等待成本高，不是 M1 的核心风险）；`requireApproval=true` 的 pending 流程。

## 已知假设

- 错误体形如 `{error:{code}}`（契约 §8）；`/scopes` 数组字段接受 `scopes` 或 `items`。
- 限流按“请求次数”计数（10 次/10 分钟/邀请码+IP）；若后端把校验放在限流之前，M1-5 会红（这是契约歧义，交给架构师裁决）。
- 过期码只在 mock 模式验证（`expiresAt` 设为过去时间）；真实例以 `maxUses` 用尽覆盖同一 `401 invite_invalid` 错误族。

## guest-m2.mjs（M2e：会话 / 消息 / 可见性）

```bash
node --experimental-strip-types scripts/e2e/guest-m2.mjs --keep
```

- 进程内起真 HTTP 服务（复用 `test/server-harness.mjs`），用 M2b 测试同款 stub（`stubPrompt` / `stubFailure`）
  在 `getSession(session).prompt` 上打桩，**不调真实模型**；`--real` 不适用（stub 只在同进程里能打上）。
- 5 组检查：建会话/列表/隔离（A 1、B 0、B 直读 404、匿名 401）；`autoReply=true` → approved；
  `autoReply=false` → pending 不下发；failed 行可见、原始错误不外泄；主人列表/过滤/普通 session 可打开。
- 报告：`tmp/e2e-guest-m2-<时间戳>/report.md` + `evidence/requests.jsonl`；`--keep` 保留临时 HOME（失败总是保留）。
- **UI 已覆盖**：`scripts/e2e/guest-ui.mjs` 用真浏览器跑访客 UI 全流程（P1 **7/7**、8.5s，
  含刷新后无 pageerror、主人「访客 (n)」→ 用户 → 会话 → 打开、4 张截图），
  `--break <selector-key>` 证明断言会红。`playwright-core` 是**仓库依赖**（`package.json` devDependencies，
  2026-12-09 起；不再回退 Codex 缓存副本）。

### 看页面（agent-browser）与 7 个已知坑

「写脚本验已知断言」用 `guest-ui.mjs`；「先看看页面长什么样」走端口守卫：

```bash
# <dev-port> = 本实例的端口（不是 43120 / 5173）
pnpm browser --port <dev-port> open http://127.0.0.1:PORT/
pnpm browser --port <dev-port> snapshot -i      # 拿到 @e1 这类 ref
```

坑（都实测过，出处 `23-browser-decision.md` §7 / `knowledge/architecture/browser-capability.md`）：

1. `--cdp` 模式下所有 session **共享 cookie** → 并行必须让它自己起浏览器；
2. `--cdp` **拒绝** `--allowed-domains` → 安全策略只在自起浏览器上生效；
3. `--action-policy` 的 `{"deny":[…]}` 形态**被接受但静默不生效**，必须 `{"default":"deny","allow":[…]}`（守卫已内置）；
4. `--allowed-domains` 挡域名不挡端口（`127.0.0.1:43120` 能过）→ **端口守卫必须在入口**；
5. 主人与访客共用同一个 `--cdp` 浏览器时要先清 cookie，否则 owner 带着访客 cookie 崩；
6. stale ref：导航/DOM 变化后必须重新 `snapshot`（P4 里重试过 3 次）；
7. 安装带 ~19MB 原生二进制（按平台 optionalDependencies），`--omit=optional` 会缺二进制；
   我们**不跑** `agent-browser install`，用 `AGENT_BROWSER_EXECUTABLE_PATH` 指向已有 Chromium。
