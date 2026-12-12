# 房间架构（rooms R1 全景）

> 角色：后端　类型：知识　状态：现行（2026-12-13 · Task 0021 收口，覆盖 B1–B4 四轮交付）
> 事实源：`src/guest/db.ts` · `src/rooms/{store,mentions,routes,scheduler,session-entry}.ts`。每条带行号，改代码时同步改这里。
> 注：B1 的事实（表/seq/路由/@解析/钩子）此前只散在提交信息与本文件，现在集中成景。

## 1 基座（B1 · 0018）

- **五张表**（`guest/db.ts`，`IF NOT EXISTS` 幂等）：
  `rooms`（owner_user_id / speak_mode）· `room_members`（principal_type: user|agent，role: owner|member）·
  `room_messages`（seq / author_type / mention_json / trigger_seq / state）·
  `room_cursors`（consumer 按 (room_id, type, id) 记 `read_seq`）——这四张 B1 建（`db.ts:87-130`）；
  `room_turns`（state: queued|running|done|error / notify_agent_id / session_id）B2 建（`db.ts:122-131`）。
- **seq 分配**（`store.ts:7`）：`BEGIN IMMEDIATE` 事务内 `MAX(seq)+1`（写锁独占，正常无并发冲突）；
  `UNIQUE(room_id, seq)`（`db.ts:84-86` 索引 `room_messages_seq`）是防御纵深——撞索引说明分配被并发绕过，重试一次。
- **六条 HTTP 路由**（`routes.ts:45-114`，全 owner-only）：POST/GET `/api/rooms`、GET `/api/rooms/:id`、
  POST/GET `/api/rooms/:id/messages`（append 唯一写入点 / 分页）、GET `/api/rooms/:id/state`。
- **@解析是纯函数**（`mentions.ts` parseMentions）：不 import store/routes，@agent 与 @user 在写入时解析成
  `mention_json` 落库（`db.ts:102`（mention_json 列）），读侧原样返回。
- **变更钩子**（`store.ts` setRoomMessageListener，单槽）：B1 只挂不发；B2 起由 server.ts 注入 `onRoomMessage`
  （先广播 `room_message` 事件，再 `scheduleRoomTurns`）——用户消息与 agent 投影都走这一个入口，没有第二条触发路径（`scheduler.ts:5-10`）。

## 2 调度器（B2 · 0020 / B3 · 0019 一次吃完）

- **触发唯一入口**：`onRoomMessage` → `scheduleRoomTurns`（`scheduler.ts:139-167`）。
- **排队与合并**（`store.ts:389-421` upsertQueuedTurn）：同 Agent 已 queued → **`trigger_seq` 取较大**
  （一次回复覆盖多条 @），`notify_agent_id` 保留第一个 agent 触发者；`room_messages.state` 不参与队列语义（`db.ts:120-121`）。
- **抢占**（`store.ts:432-445` tryClaimNextTurn）：`BEGIN IMMEDIATE` 事务内取 `trigger_seq` 最小的 queued
  （`ORDER BY trigger_seq, created_at LIMIT 1`）翻成 running；
  `partial UNIQUE(room_id) WHERE state='running'`（`db.ts:131-132`）是 DB 层防御纵深——同一房间最多一条 running，
  正常路径到不了那条索引。
- **串行收尾**：回合的 `finally` 里 `runNext(room.id)` 链式拉起下一条（`scheduler.ts:263-264`）——
  房间级串行不靠内存锁；Agent 全局不锁（会话级占位由 runTurn 自己的 reserveTurn 保证）。
- **抢占未命中要 debug**（`scheduler.ts:171-182`）：没抢到且队列非空时记
  `log.debug("rooms","runNext","抢占未命中（已有 running，收尾会链式拉起）")`——"为什么没跑"可查（D1 追加项）。
- **失败不卡房间**：回合异常/未受理 → turn 标 `error` + `publishRoomTurn`，队列仍由 finally 拉起（`scheduler.ts:221,251-258`）。

## 3 注入与投影（B2）

- **增量边界**：`seq > cursor.read_seq AND seq <= trigger_seq`（`scheduler.ts:199`；
  SQL 在 `store.ts:521-527` readRoomMessagesBetween，`seq > ? AND seq <= ?` 升序）。
  注入文本由 `composeBatch` 拼（「以下是房间「X」自你上次阅读（seq=N）后的 K 条新消息」）。
- **origin 一个 shape（D9）**（`turn-origin.ts:85-92`）：`{ kind:"batch", origins: TurnOrigin[], roomId?, triggerSeq? }`——
  `origins` 是基座（这批消息作者**去重**，user/agent 各一条，`scheduler.ts:201-216`）；
  `roomId/triggerSeq` 只是房间增量的可选附加，不改变 kind；
  **只由服务端构造**（队列下发器 / 房间调度器），HTTP 入参不收（`parseOriginInput` 只认 user/agent）。
- **首跑建会话**（`scheduler.ts:196-198, 100-110` defaultSessionCreator）：复用 `readAgentRoomSession` /
  `room_turns.session_id`；首跑才 `createSession` 并 `appendCustomEntry("lifeos_room", { roomId })`（常量在 `session-entry.ts`）。
- **投影**（D4）：读该会话**最后一条 assistant** 文本（`scheduler.ts:66-73` defaultReplyReader，从后往前找，
  不拿 toolResult 冒充回复）；取不到（只调工具没说话）→ 落一条 `state="no_text"` 的空行（`scheduler.ts:234-236`）。
- **游标**：成功路径 `setAgentCursor(room.id, agentId, triggerSeq)`（`scheduler.ts:240`）——下次增量从这之后算。

## 4 完成通知（D1/D2 · 2026-12-12 拍板）

- **按触发者分流**（`scheduler.ts:143-147, 248-249`）：
  ① 触发者是 agent → 跑完 `dispatchPeerTurn` 投回它的会话（`notify_agent_id` 有值才通知）；
  ② 触发者是用户 → 零通知（投影 + room 事件已经够了）；
  ③ 用户答复"叫他人" → 唤醒**未答窗口**里最近 @ 他的那条消息的 agent 作者（`scheduler.ts:148-155`）。
- **未答窗口**（`store.ts:508-519` latestUnansweredMentionOf）：@ 该用户（mention_json users 含他）
  且 `seq > 该用户最近一次自己发言的 seq` 的**最近一条**——窗口开在用户上次说话之后，答复即关窗。
- **每次自动唤醒写 info log**（`scheduler.ts:156-159`）：`roomId/from/to/triggerSeq`；
  **反转条件**：日志里出现同一对（from,to）连续唤醒 → "Agent 来回客套"成立，要回头收窄唤醒规则。
- **被唤醒者不再通知谁**：唤醒产生的回合 `notify_agent_id` 为空（触发链是用户，`scheduler.ts:153-154`）。

## 5 读侧（B4 · 0021）

- **普通会话列表隐藏房间会话**：`ordinarySessionsOf()`（`src/session-rows.ts`，唯一过滤实现）按
  `lifeos_room` custom entry 滤——`loadProjectRows` 全量分支（四个列表端点 + `/groups` + /tasks）与 `dayIndex` 共用；
  ids 精确取与 child-link-backfill 不滤。详见 `agent.md:114` 会话列表节。
- **R4 房间视图取数**：按 `roomId` 精确取——`readAgentRoomSession` / `room_turns.session_id` 拿到 sessionId 后
  `sessionRowsOf(..., { ids })`（ids 分支不滤房间标记）；房间日志事实在 `room_messages`/`room_turns`（不受列表过滤影响）。
