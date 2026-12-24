# 房间视图（R1 · F2）——页面事实

> 角色：knowledge/design　类型：事实　状态：现行（2026-12-13，R1）
> 上游：`42-r1-design.md` §3-F2；代码：`frontend/src/views/room-view.tsx`、`frontend/src/api/room-view{,-lib}.ts`。

## 1. 这一页是什么

房间列表（F1）的第 2 列里点一行 → 聊天列上覆盖一层房间视图：
**成员条 + 时间线 + 状态 + 输入（@ 补全）**。它只渲染 `room_messages`，不读 `agent_session` 的注入文本（R4 的「视角」）。

## 2. 挂载：portal 进 `[data-chat-column]`

- App 主 chunk 只提供两个挂点：聊天列 div 的 `data-chat-column` + `relative`，以及 `liveEvents`（已有事件通道）；
- `RoomViewPortal` 在 `rooms-panel` 的 lazy chunk 里 `createPortal` 到该挂点，`absolute inset-0` 覆盖 header/main/footer；
- 为什么：首屏只剩 ~109 B（`check:size` 上限 230000）。F2 完成后 229937 B。
  主 chunk 里每加一个 `lazy()` + 条件渲染 + props 都会超；portal 让整块留在 F1 的 lazy chunk 里。

## 3. 接口（全部 owner-only；形状见 `src/rooms/{routes,store}.ts`）

| 用途 | 端点 | 响应 |
|---|---|---|
| 详情 | `GET /api/rooms/:id` | `{ room }`（members 只有 `principalType/principalId/role`，**没有显示名**） |
| 时间线 | `GET /api/rooms/:id/messages?before=&limit=` | `{ items }`，seq 升序，默认 50；`before` = 取 seq < before 的最新一页 |
| 状态 | `GET /api/rooms/:id/state` | `{ state: { members, cursors, running[], pending[] } }` |
| 发送 | `POST /api/rooms/:id/messages {text}` | 201 `{ message }`；@ 只走正文（`parseMentions` 按成员显示名） |

事件：`room_message`（完整 message）/ `room_turn`（`{roomId, turn:{id,agentId,triggerSeq,state}}`，state = queued/running/done/error）。
事件没有失败原因文本；`done/error` 之后读一次 `state` 校准排队位次。

## 4. 显示名与 @ 的已知缺口（R1）

- Agent 名 = `/api/agents` 的 `name`（与后端 `parseMentions` 的 `agent.json.name` 同源）；
- 用户名 = `/api/profile` 的 `name`（`Xu Later`），但后端用户 mention 名是 users 表的 `username`
  （`src/identity.ts:171` 固定 `"owner"`）→ 选人后正文 `@Xu Later` 会被解析为 `unknown`。
  修法建议：room member 增加 `displayName`（R2 多用户也要用）。
- 房间视图把 mention 渲染成消息下方的芯片条（正文仍走 `MessageView` 的唯一 Markdown 实现）；
  `unknown` 在行下写「没有叫「X」的成员」。

## 5. 状态与失败

- 加载：三读并发；任一失败 → 「原因 + 重试」（`failureTextOf`），不是空态；
- 空：`房间里还没有消息`；
- 发送失败：输入框上方 `role=alert`，草稿回填，不吞输入；
- 排队/在跑：`state.pending` 位次 + `room_turn` running 的呼吸点（`data-state-dot="running"`）；
- 失败：`room_turn error` → 行内「本轮回复失败，再 @ 它一次可重试」（事件没有原因文本）。

## 6. 验证

- 纯函数：`frontend/test/room-view.test.mjs`（合并去重/芯片/状态转移/发送文案，7 条）。
- 真浏览器：`evidence/f2-room.mjs`（建房 → 点行 → 成员条 → 历史 → @ 补全 → 普通消息不触发 → @ 回复 → 刷新不重复），
  活性 `--break` 必红。
