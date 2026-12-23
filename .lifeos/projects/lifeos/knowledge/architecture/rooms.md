# 房间架构（rooms R1 全景）

> 角色：后端　类型：知识　状态：现行（2026-12-13 · B5 增补，覆盖 B1–B5 五轮交付）
> 事实源：`src/guest/db.ts` · `src/rooms/{store,mentions,routes,scheduler,session-entry}.ts`。每条带行号，改代码时同步改这里。
> 注：B1 的事实（表/seq/路由/@解析/钩子）此前只散在提交信息与本文件，现在集中成景。

## 1 基座（B1 · 0018）

- **五张表**（`guest/db.ts`，`IF NOT EXISTS` 幂等）：
  `rooms`（owner_user_id / speak_mode）· `room_members`（principal_type: user|agent，role: owner|member）·
  `room_messages`（seq / author_type / mention_json / trigger_seq / state）·
  `room_cursors`（consumer 按 (room_id, type, id) 记 `read_seq`）——这四张 B1 建（`db.ts:87-130`）；
  `room_turns`（state: queued|running|done|error|skipped / notify_agent_id / session_id）B2 建（`db.ts:122-131`；skipped 为 0034 增补终态）。
- **seq 分配**（`store.ts:7`）：`BEGIN IMMEDIATE` 事务内 `MAX(seq)+1`（写锁独占，正常无并发冲突）；
  `UNIQUE(room_id, seq)`（`db.ts:84-86` 索引 `room_messages_seq`）是防御纵深——撞索引说明分配被并发绕过，重试一次。
- **七条 HTTP 路由**（`routes.ts`，全 owner-only，B7 加第七条）：POST/GET `/api/rooms`、GET `/api/rooms/:id`（B5 起成员带 `displayName`，R2·0017 起再带 `joinedAt`——memberRowOf 一处读，列表/详情同源）、
  POST/GET `/api/rooms/:id/messages`（append 唯一写入点 / 分页）、GET `/api/rooms/:id/state`、
  POST `/api/rooms/:id/read`（B7 · 0024 未读推进）。
  **矩阵枚举跟着注册点走**（B7 · 0024）：路由段在各自模块（`guest/routes.ts` / `rooms/routes.ts`），
  `test/route-matrix.test.mjs` 的枚举清单必须含全部注册模块——只读 server.ts 会漏掉整段路由
  （实测漏 36 条，`:roomId` 替换成死代码）；活性下限 ≥110 变红即枚举漏登记。
- **@解析是纯函数**（`mentions.ts` parseMentions）：不 import store/routes，@agent 与 @user 在写入时解析成
  `mention_json` 落库（`db.ts:102`（mention_json 列）），读侧原样返回。
- **变更钩子**（`store.ts` setRoomMessageListener，单槽）：B1 只挂不发；B2 起由 server.ts 注入 `onRoomMessage`
  （先广播 `room_message` 事件，再 `scheduleRoomTurns`）——用户消息与 agent 投影都走这一个入口，没有第二条触发路径（`scheduler.ts:5-10`）。

## 2 调度器（B2 · 0020 / B3 · 0019 一次吃完 / B5 · 0022 执行前装载）

- **执行前先装载（B5 · Critical 修复）**：`defaultExecutor` 先 `getSession()`（磁盘恢复进内存）再 `runTurn`——
  `runTurn` 的前置是「已装载」，否则 `not_found`；重启后房间静默失效的根因就是 B2 直接 `runTurn`。
  磁盘上也没有时**不新建**（新建是首跑路径 `defaultSessionCreator` 的职责，静默新建会造出没有
  `lifeos_room` 标记的孤儿会话），报 `session_unloaded` 交失败路径（`scheduler.ts:78-95`）。
  用例 `test/rooms-restart.test.mjs`（真实链路 + `forgetSessionForRestartTest` 模拟重启）。
- **触发唯一入口**：`onRoomMessage` → `scheduleRoomTurns`（`scheduler.ts:152-184`）。
- **排队与合并**（`store.ts:414-450` upsertQueuedTurn）：同 Agent 已 queued → **`trigger_seq` 取较大**
  （一次回复覆盖多条 @），`notify_agent_id` 保留第一个 agent 触发者；`room_messages.state` 不参与队列语义（`db.ts:120-121`）。
- **抢占**（`store.ts:458-486` tryClaimNextTurn）：`BEGIN IMMEDIATE` 事务内取 `trigger_seq` 最小的 queued
  （`ORDER BY trigger_seq, created_at LIMIT 1`）翻成 running；UPDATE 检查 `changes`（B7 · 0024），
  0 行返回 undefined + debug log（防御纵深，BEGIN IMMEDIATE 下当前不可达，不返回假 running）；
  `partial UNIQUE(room_id) WHERE state='running'`（`db.ts:131-132`）是 DB 层防御纵深——同一房间最多一条 running，
  正常路径到不了那条索引。
- **启动复位陈旧 running + 逐房拉起（B7 · 0024 · Critical；拉起为 B9 · 0026 增补）**：
  `resumeStaleRoomTurns()`（`scheduler.ts`）= `resetStaleRunningTurns()`（`store.ts:502-516`，`running` 全翻 error、幂等）
  + 对受影响的每个房间各调一次 `runNext`（复用既有调度入口，不新写调度；`server.ts` 启动序列调一次）。
  依据：进程刚起内存里不可能有真跑的回合，残留必是上次进程中途退出留下的——不复位则 tryClaim 让路到天荒地老；
  **只复位不拉起**则复位后房间仍要等下一条消息才动，排队中的 queued 白等（kill 前刚入队的那条）。
  **不在 claim 里做**：运行中的内存态与残留只在“进程刚起”能区分。
  用例 `test/rooms-restart.test.mjs`（复位前 claim 取不到；B9 用例：真实重启形状 A running + B queued →
  复位后 B 自动跑完投影，不投新消息——注意 `upsertQueuedTurn` 对同一 agent 的第二条是 merge 不产生第二行，
  造两行现场要用两个 agent）。
- **串行收尾**：回合的 `finally` 里 `runNext(room.id)` 链式拉起下一条（`scheduler.ts:276-278`）——
  房间级串行不靠内存锁；Agent 全局不锁（会话级占位由 runTurn 自己的 reserveTurn 保证）。
- **抢占未命中要 debug**（`scheduler.ts:185-196`）：没抢到且队列非空时记
  `log.debug("rooms","runNext","抢占未命中（已有 running，收尾会链式拉起）")`——"为什么没跑"可查（D1 追加项）。
- **失败不卡房间**：回合异常/未受理 → turn 标 `error` + `publishRoomTurn`，队列仍由 finally 拉起（`scheduler.ts:255-277`）。

## 3 注入与投影（B2）

- **增量边界**：`seq > cursor.read_seq AND seq <= trigger_seq`（`scheduler.ts:211-216`；
  SQL 在 `store.ts:606-626` readRoomMessagesBetween，`seq > ? AND seq <= ?` 升序；
  **B8 起排除本 Agent 自己的投影**：第 4 参 `exclude`，SQL 追加 `AND NOT (author_type=? AND author_id=?)`，
  不传 = 旧行为（§8）。排除在查询侧一处，composeBatch 与 origins 两个下游自动对）。
  注入文本由 `composeBatch` 拼（「以下是房间「X」自你上次阅读（seq=N）后的 K 条新消息」）。
- **origin 一个 shape（D9）**（`turn-origin.ts:85-92`）：`{ kind:"batch", origins: TurnOrigin[], roomId?, triggerSeq? }`——
  `origins` 是基座（这批消息作者**去重**，user/agent 各一条，`scheduler.ts:217-231`）；
  `roomId/triggerSeq` 只是房间增量的可选附加，不改变 kind；
  **只由服务端构造**（队列下发器 / 房间调度器），HTTP 入参不收（`parseOriginInput` 只认 user/agent）。
- **首跑建会话**（`scheduler.ts:206-208, 114-128` defaultSessionCreator）：复用 `readAgentRoomSession` /
  `room_turns.session_id`；首跑才 `createSession` 并 `appendCustomEntry("lifeos_room", { roomId })`（常量在 `session-entry.ts`）。
- **投影**（D4）：读该会话**最后一条 assistant** 文本（`scheduler.ts:97-103` defaultReplyReader，从后往前找，
  不拿 toolResult 冒充回复）；取不到（只调工具没说话）→ 落一条 `state="no_text"` 的空行（`scheduler.ts:246-250`）。
- **游标**：成功路径 `setAgentCursor(room.id, agentId, triggerSeq)`（`scheduler.ts:258`）——下次增量从这之后算。
  **投影 seq 恒 > 游标值（B8 实锚，不是推测）**：投影先写（`appendRoomMessage`，seq=全局 MAX+1 ≥ trigger_seq+1，
  `store.ts:363-365`）、游标后推（=trigger_seq）；既有用例断言 `cursor == projection.seq - 1`（rooms-scheduler.test.mjs 验收 2）。
  所以投影必然落在下一轮增量窗口 `(T, T']` 里 → 必须查询侧排除（§8），不是靠游标语义躲。

## 4 完成通知（D1/D2 · 2026-12-12 拍板）

- **按触发者分流**（`scheduler.ts:156-161, 263-264`）：
  ① 触发者是 agent → 跑完 `dispatchPeerTurn` 投回它的会话（`notify_agent_id` 有值才通知）；
  ② 触发者是用户 → 零通知（投影 + room 事件已经够了）；
  ③ 用户答复"叫他人" → 唤醒**未答窗口**里最近 @ 他的那条消息的 agent 作者（`scheduler.ts:148-155`）。
- **未答窗口**（`store.ts:515-542` latestUnansweredMentionOf）：@ 该用户（mention_json users 含他）
  且 `seq > 该用户最近一次自己发言的 seq` 的**最近一条**——窗口开在用户上次说话之后，答复即关窗。
- **每次自动唤醒写 info log**（`scheduler.ts:164-169`）：`roomId/from/to/triggerSeq`；
  **反转条件**：日志里出现同一对（from,to）连续唤醒 → "Agent 来回客套"成立，要回头收窄唤醒规则。
- **通知抛错不外泄（B7 · 0024）**：`notifyTrigger` 整体 try/catch + warn log（`scheduler.ts`）——通知是
  收尾后的附加动作，不属于回合成败；不接住则 executeTurn 的 catch 会把已落定的 done 翻成 error、
  再发一条 error 事件。与 `store.ts` 的 emit（监听方抛错不影响消息本身）同一手法。
  用例 `test/rooms-scheduler.test.mjs` B7 Fix3（先红：终态 error；后绿：running→done 事件序列）。
- **被唤醒者不再通知谁**：唤醒产生的回合 `notify_agent_id` 为空（触发链是用户，`scheduler.ts:163-164`）。

## 6 B5（0022）+ B6（0023 · 2026-12-13）：重启装载 / 显示名 / 事件 roomId

- **重启装载**：见 §2 首条（Critical：executor 先 `getSession()`，磁盘也没有 → `session_unloaded` 不新建）。
- **显示名（displayName）一处实现**：owner=user profile 的 name、agent=`agent.json.name`、外部 user=username
  （`store.ts:148-165` userDisplayNameOf，经 `store.ts:167-180` memberDisplayNames 出口）。
  四个消费方：@ 解析（appendRoomMessage）、注入署名（composeBatch）、GET /api/rooms/:id 下发
  `members[].displayName`（`routes.ts:70-79`）、createRoom 同名拒绝（**基准换成显示名**，签名删掉
  `ownerUsername`，`store.ts:267`）。`@owner`（旧 username）进 unknown 不报错——拍板接受（2026-12-13 派活）。
- **turn/done/error 事件带 roomId**：形状加可选 `roomId`（`events.ts`，agent-host.ts `roomIdOfSessionState`
  与 pendingSessions 同一实现）；`runTurn` 四处 publish（running/done/done/error）在内存会话有
  `lifeos_room` 标记时带上，普通会话不带；前端据此抑制「会话已完成/失败」toast（房间会话是隐藏会话，
  点开只会让人误解）。用例 `test/rooms-turn-events.test.mjs`（含重启恢复路径与普通会话反例）+
  `test/rooms-error-events.test.mjs`（两条失败路径 × 房间/普通对照）。
  注：B5 只带了三处（error 那处漏了），B6（0023）补上——前端 F3 对 error 也判 `roomId`，
  漏了会让房间回合失败仍弹「失败 · 查看」。

## 5 读侧（B4 · 0021）

- **普通会话列表隐藏房间会话**：`ordinarySessionsOf()`（`src/session-rows.ts`，唯一过滤实现）按
  `lifeos_room` custom entry 滤——`loadProjectRows` 全量分支（四个列表端点 + `/groups` + /tasks）与 `dayIndex` 共用；
  ids 精确取与 child-link-backfill 不滤。详见 `agent.md:114` 会话列表节。
- **R4 房间视图取数**：按 `roomId` 精确取——`readAgentRoomSession` / `room_turns.session_id` 拿到 sessionId 后
  `sessionRowsOf(..., { ids })`（ids 分支不滤房间标记）；房间日志事实在 `room_messages`/`room_turns`（不受列表过滤影响）。

## 7 B7（0024 · 2026-12-13）：启动复位 / user 已读游标 / 通知边界 / 矩阵枚举

- **启动复位陈旧 running**：见 §2（Critical；`store.ts:502-516` + `server.ts:2331` 唯一调用点）。
- **user 已读游标（Major）**：`setUserCursor(roomId, userId, seq)`（`store.ts:558-571`，user 游标此前**无任何写入口**，
  前端按 read_seq=0 算 → 徽标永远假未读）；唯一写入口 `POST /api/rooms/:id/read {seq}`（`routes.ts:128-141`）——
  语义 = 房主**显式**「我看到这里了」（architect 2026-12-13 拍板），不用 GET 带副作用；返回夹过之后的实际值
  （cursor 形状与 GET /state 的 cursors 元素一致，api 2.7 一处实现）；seq 夹到当前最大消息 seq（不造未来值）；
  不设单调下限（协议 §3.13：无参考/实测不自创约束；R1 无「标未读」需求）。前端由 F4 消费（另派）。
  用例 `test/rooms.test.mjs` B7 三条（推进/夹值/失败路径）+ `test/route-matrix.test.mjs` mustBeOwner 第七条。
- **通知边界**：见 §4（notifyTrigger 整体 try/catch，done 不被通知故障改写）。
- **claim 的 UPDATE 结果检查**：见 §2（changes=0 → undefined + debug log，防御纵深）。
- **矩阵枚举跟着注册点走**：见 §1 末条（测试事实，影响所有未来 `register*Routes` 模块）。

## 8 B8（0025 · 2026-12-13）：增量不回读本 Agent 自己的投影

- **缺陷**（architect 演示房真跑抓到，seq 4）：Agent 每次 @ 都把自己上一轮回复当「别人刚说的新消息」——
  增量窗口 `(cursor, trigger_seq]` 含自己投影（成因即 §3 游标条：投影先写、seq=MAX+1 > cursor=trigger_seq）。
  代价：每轮浪费一段推理去自我识别，还可能被自己的旧话带偏。
- **修法**：`readRoomMessagesBetween` 加可选第 4 参 `exclude`（`store.ts:606-626`，
  SQL 追加 `AND NOT (author_type=? AND author_id=?)`，缺省 = 旧行为）；
  调用侧 `scheduler.ts:211-216` 传 `{authorType:"agent", authorId:turn.agentId}`。
  **排除在查询侧一处**：composeBatch（注入文本）与 origins 去重两个下游自动对——
  不在调用侧 filter（那样未来新增消费点会忘滤）。
- **存储不动**：投影照写 room_messages；别人的投影照读（B 被平时注入含 A 的回复，这是期望行为）。
- **用例**（`test/rooms-scheduler.test.mjs` 末两条）：
  ① A 再 @：注入不含自己投影（文本行 + seq 编号行 + origins 三断言）；
  ② B @：注入含 A 投影（含「Agent <A 显示名>」署名行）。
- **D9 夹具随修订**：旧夹具靠「B 回读自己投影」制造 agent 作者（被本修复消灭的行为），
  改为 A 投影 + B 触发（他人投影，产品真实场景）；测试意图（origins 列 agent 作者 + speakerSection 渲染）不变。
  门禁：typecheck 0 错；test 2951 条 fail 0（skip 9 存量口径）。

## 9 #110a（0029 · 2026-12-13）：GET /api/rooms 就地聚合（末条/未读/成员显示名）

- **为什么**：前端列表原来每房发 2 条补充读（`messages?limit=1` + `/state`）算末条与未读——2N 条请求，
  R2 房间变多会拖慢列表装载（N+1）。
- **怎么聚合**（`store.ts` listRoomItems，路由只剩 owner 判定）：rooms 1 + members 1 +
  末条（join 子查询取每房 `MAX(seq)` 行，解析复用 messageRowOf）1 + 房主游标 1 + users（IN 批查）1
  = **5 条固定 SQL**，不随房间数增长（prepare 计数器实测 3 房 = 6 房 = 6 条，含 ownerOf 的 user 查询）；
  逐房 `listRooms()`（自身也是 2 条/房）删除。
- **契约冻结**（architect，前端任务按此消费）：item = 老字段 + `members[].displayName`（判定核心
  userDisplayNameOfRow，与 /:id、@ 解析同一处）+ `members[].joinedAt`（R2·0017，memberRowOf 读 `joined_at`，
  与排序同源）+ `lastMessage?{seq,authorType,authorId,text,createdAt}`
  （空房不带）+ `unread`（maxSeq − user 游标，clamp ≥ 0，缺失按 0）+ `unreadKnown:true`。
  **R3-P2（Task 0050）追加**：`projectId`（房间绑定的项目，建房必填、存量由 `backfillRoomProjects` 回填）
  与 `dmUnread`（私聊未读 = **会话数**）。`dmUnread` 与 `unread`（消息条数）**单位不同、不相加**；
  前端展示两个数时读 `unread + dmUnread`。私聊归属只看 `room_sessions` + `guest_sessions.owner_principal`
  （房主 = private 且无 guest 行），取数不扫会话文件。`POST /api/rooms/:id/dm` 建私聊
  （登记 `room_sessions(kind=private)`，工具集封顶 viewer）；`lifeos_room_dm` 走同一实现。
- **用例**：`test/rooms-list-aggregate.test.mjs`（聚合形状 / 游标推进未读变小 / SQL 计数恒定 / 访客 403）。
- **前端过渡期**：`frontend/src/api/rooms.ts` 的 2N 补充读与头注（「列表响应没有末条与未读数」）是旧事实，
  待前端任务删除；后端新增字段向后兼容，不破坏现网行为。

## 10 分享链接与入房（0033 · R2-2，2026-12-14；同日 architect 复核修订）

- **数据**：`guest_invites.room_id`（非空 = 房间码，此时 `allowed_json` 恒 `"[]"`，**互斥**：创建时校验，
  主人段 invites 带 roomId 显式 400，房间码唯一 HTTP 入口是 share 接口）。
  **不设 rooms 指针列**（architect 复核拍板）：曾设计指针列，但它与 `room_id + revoked_at` 描述
  同一件事，两份状态会在 unrevoke 这类旁路漏同步（双事实源缺陷）——「当前有效链接」由
  `latestRoomInvite()` 派生（`WHERE room_id=? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`，
  invites.ts），有效期/名额判定仍走 `inviteProblem`。加列走 `applyColumnMigrations`（ensureColumn），
  索引在其后建（SCHEMA 的 CREATE INDEX 对存量库会因列缺失失败）。
- **不变量**：一房同时只有**一条未撤销**房码——POST 轮换时 `revokeAllRoomInvites` 全撤再建新，
  即使 unrevoke 复活过旧码也不并存（主人手动 unrevoke 复活旧码是显式旁路，回读取最新一条）。
- **share 三接口**（rooms/share.ts 业务动作，routes.ts 外壳；owner-only=默认拒绝，不加白名单；
  **0037 补房主比对第二刀**：`ownerOf` 只认 owner principal 不认“是不是这间房的房主”，
  `room.ownerUserId !== owner.userId → 403`——写接口不只靠前置判据，验收用「owner principal + 他人房」
  测新刀，非房主成员的 403 是 ownerOf 给的，测不到新刀）：
  POST 复用判据 = 当前链接**有效** 且**显式给出的设置相同**（expiresAt/maxUses；未给的字段不参与比较，
  缺省重复点“生成”恒复用，不因缺省值滚动误轮换）；给了且不同 → **轮换**。
- **轮换语义（知识卡口径）**：轮换 = **撤销旧码（revoked_at）+ 建新码**，不是改旧码的 code——
  旧 code 必须立刻查不到/注册不了；与普通码的 rotateInvite（原地换 code）是两条路径，不复用。
  **unrevoke 语义**：撤销是可逆状态位；房码被撤后 unrevoke 即回读同一条链接（单一事实源，无指针可失同步）。
- **入房**：注册 + 入房同一事务（`registerGuestUser` 事务内 `upsertMember(role="member")`）；
  **0037 同名禁入下沉**：注册在**开事务前**过唯一可入房闸 `assertRoomNameAvailable`（`store.ts`）——
  `tx()` 只收同步回调且对返回错误值是 **COMMIT 不是 ROLLBACK**，检查放 INSERT 后返回错误 = 半个用户落库；
  拒绝时 guest_users / room_members / grants / 名额四样全未动。`registerGuestUser` 因此是 async（全仓 13 个
  调用点已 await）。**成员写入全仓唯一入口 `upsertMember`**（`ON CONFLICT DO NOTHING`，createRoom 的
  owner/agents 也走它，0034 复用）——同一件事不允许第二处 INSERT。
- **幂等形态**：已登录客人再点链接 → `GET /api/guest/invite/:code` 带 cookie 且已是成员 →
  `alreadyMember:true`（+ roomId/roomTitle），前端**不调注册**直接进房——幂等靠“不再注册”实现，
  不靠注册幂等：访客没有密码，同名无法验证身份，再 register 必须 409（文案指去登录码）。
- **P0-2 借道登录**：码失效（撤销/**过期**/**名额用尽**——`inviteProblem` 三种问题都归 `invite_invalid`，
  借道都能命中；名额属注册侧，不挡已成员重登）但 `findRoomMemberForRelogin` 命中（码指向房间 +
  username/email 双匹配 + room_members 命中）→ 放行登录。**status 闸**：active 才放行；
  disabled/pending 命中但回 **403 可行动文案**（user_disabled/user_pending）——不是“邀请码已撤销”，
  否则被禁人反复试码（与 verifyToken 对被吊销 token 的处理同一理由）。**借道 token 显式 override
  30 天**：tokenExpiry 取 min(30d, 码到期)，码已过期时会签出“即期作废”的假放行。撤销不延长码本身：
  新注册/他人凭码照旧拒绝。
- **用例**：`test/room-share.test.mjs` 十用例（验收 1-5 + 4c exhausted 借道 + 2c unrevoke 回读 + owner-only 403）、
  `guest-unit.test.mjs` 房间码七用例、`route-matrix.test.mjs` owner-only 显式断言。
  判据：`grep -rn join_code_id src/` = 0。

## 11 成员管理（0034 · R2-3，2026-12-14）

三条**写/管理**接口全 **owner-only**（不进 `PRINCIPAL_SCOPED`，默认 owner 闸 + 处理器内 `ownerOf` + 房主比对；
读名单 `GET /api/rooms/:id/members` 自 0058 起放行到房间成员（进 `PRINCIPAL_SCOPED`，判据仍是 `canSeeRoom`）；
路径 `/api/rooms/:id/members` 与 `/:type/:pid` —— 成员段参数名必须叫 `:pid`，**不能与房间段同名**：
Hono 同名参数取值不按段，实测四个用例同红一个根因）。用例：`test/room-members.test.mjs` 九条
（含「A 挂起占 running 槽 + B 排队中移除」稳定抓 queued 态）。

- **加成员**：唯一入口 `addRoomMember`（`store.ts`）—— principal 存在性（人 → users/guest_users，
  agent → `readAgent`）→ 同名拒绝（**0037 起走唯一可入房闸 `assertRoomNameAvailable`**；比较核心仍是
  `assertNoDuplicateName`，名字来源必须走 `userDisplayNameOf` 系 / `agent.name`；注册路径同闸）→
  `upsertMember`（0033 唯一写入口）。role 恒 member：owner 只有房主本人，建房时写入，不可授予。
- **改角色**：守门形态 `setRoomMemberRole` —— role:"owner" 一律拒绝；房主本人不可改；只放 member 档转移。
- **移出**：唯一删除入口 `removeMember`（tx：删行 + `queued/running → skipped` + 清 `session_id` 关联，
  会话文件与房间历史保留）。**running 也翻 skipped**（architect 2026-12-14 拍板，防 R2-16
  「被移出后还回一句」）；被结算 turns 由路由层广播 `room_turn`（store 不 import events，单向依赖）。
- **skipped 终态的四处**（少一处即静默错）：① 枚举（`store.ts` RoomTurn）② `turnRowOf` 归一化
  （未知 state 归回 queued 会**再跑一次**）③ schema 注释（`db.ts`）④ **收尾守卫** ——
  `finishRoomTurn` 只翻 `WHERE state='running'` 并返回 `changes>0`；0 行 = 已被外部结算，
  executeTurn 跳过广播与通知（否则把 skipped 覆盖回 done）。启动复位翻 error 走另一入口（不动）。
- **投影丢弃**（R2-16 第二半）：`executeTurn` 投影前查 `isMember(room, "agent", turn.agentId)`
  （与 canSeeRoom 同一判据源 room_members）—— run 返回后成员已被移出 → 丢弃投影与游标 +
  log `reason:"member_removed"`，skipped 保持。前端 `applyRoomTurn` 对 skipped 落到 done/error 同段
  （清 running/pending、不记错误），行为正确（`room-view-lib.ts` 注释已补）。
- **边界**：移出后该用户仍可用有效链接再入（用户拍板，54 §9.2）；Agent 再入时 sessionCreator 重建首跑会话。
- **已知竞态窗（architect 2026-12-14 定性认可，不加机制）**：removeMember 恰发生在「投影已落库、
  finishRoomTurn 未到」的毫秒级窗口时，被移出 Agent 的最后一句话已在时间线上、但终态仍是 skipped ——
  **定性 = 等效“说完这句才移除”**：用户对“删一个正在说话的成员”感知不到 1ms 差别，
  为此加锁会把 removeMember 与调度器耦合（代价不值）。
  **反转条件**（任一成立就回头加锁或收窄窗口）：① 投影内容会被跨房引用 / 导出 / 审计（句子出处敏感，
  「最后一句话」从可忽略变成需解释的事实）；② removeMember 与调度器本来就要共享事务边界
  （调度器重构后耦合代价降为零，顺手收窗）；③ 用户可感知的成员标记（头像/名字条）与最后一句话的时序
  会在 UI 上被并排展示成矛盾状态（0019 做 UI 时若遇到，先回看本条再决定）。
- **前端过渡期（已结束，110b · 2026-12-14）**：`frontend/src/api/rooms.ts` 已改单请求消费
  `listRoomItems` 的聚合字段；2N 补充读、`lastReadFailed`、头注「列表响应没有末条与未读数」均已删除；
  后端不下发游标，前端用 `derivedReadSeq`（`seq − unread` 反推，不变式被 `frontend/test/rooms.test.mjs` 锁住），
  将来后端下发 `readSeq` 时字段优先、反推作废。

## 12 分享链接的前端消费（R2·W3 · 0018 · 2026-12-14）

- **入口**：`room-view.tsx` 顶栏成员条后 `MicroButton「分享」`（`data-testid="room-share-entry"`）；
  owner 可见是**结构性事实**（RoomsPanel/RoomView 只在主人壳渲染，`/g/<码>` 走访客壳），入口处一行注释说明，
  **不写恒真谓词**（architect 2026-12-14 拍板：永远返回 true 的判断是假代码，C-425 家族）；R2 引入房内成员视图后在入口处加判据
  （注意 `profile.id` 与 `room_members.principalId` 是两套命名空间，不可直接比）。
- **卡片**：`views/room-share-card.tsx`（Modal；随 rooms-panel lazy chunk，不二次 lazy）；纯函数在
  `api/room-share-lib.ts`（**零运行时 import** 纪律同 room-view-lib.ts:6，node strip-types 直接加载）。
- **三态**（frontend 2.32）：`loading`/`empty`/`ready` 结构互斥，唯一派生 `shareModeOf(phase, share)`；
  打开即 GET，**每次变更后 GET 回读**（不猜状态）。**失败也是 loaded**（R2-fix-128 · 2026-12-14）：
  GET 失败 → phase 置 loaded + 错误条（文案用 `failureTextOf`，fetch-timeout.ts，api.md 2.3 的一处实现）
  + 重试（回到 loading 再落 loaded）；**不造 timeout 态**——spinner 永转的根因就是失败不落 loaded；
  失败期间隐藏「还没有分享链接」这句确定性断言。UI 契约 `frontend/test/ui-room-share.mjs`（500/403/网络
  三种失败文案各断一次；重试计数取 StrictMode 首载落定后的基线再断恰好 +1）。
- **管理页分离**（R2-fix-128 · D4）：房间码（`roomId` 有值）在 guest-admin 邀请码列表**只展示**——
  无编辑（必 400）/轮换（原地语义与卡片相反）/撤销（房间链接变更归卡片一处）三钮，保 复制链接 +
  「房间链接」标签 + 指路文案；行 testid `guest-invite-room-row`。房间链接的变更入口**只有分享卡片一处**
  （判据：`deleteRoomShare|upsertRoomShare` 非测试调用点只在 room-share-card.tsx）。
- **链路**：生成 = POST（缺省字段不下发——后端同设置复用判定依赖）→ GET；撤销 = ConfirmDialog danger → DELETE → GET；
  **轮换 = DELETE → POST(原设置) → GET**（后端同设置 POST=复用，想换一条必须先撤）；轮换中途失败 →
  `rotateNotice` 警示条「链接已撤销，未生成新的——请重新点生成」，不静默空态。
- **表单语义**：有效期快捷档 `EXPIRY_CHOICES=[7,30,90]`（api/guest.ts，与邀请码表单同一份）；
  **「永久」不是合法语义**——expiresAt 缺省 = 后端默认 TTL 30 天（0033 invites.ts:17）；人数上限空 = 不限（后端 ≥1 整数）。
- **测试档位**：纯函数+调用面落**根 `test/room-share-card.test.mjs`**（pnpm test 自动跑；frontend/test/*.test.mjs 无 script 挂点，
  见 0018 案例 C439）；`rooms.ts` 的 import 链带 `.ts` 后缀所以可进 node 测试。
## 13 客侧房间视图（0020 · R2-W3.5，2026-12-14）

访客界面消费房间的前端事实（§10 是后端；本节是客侧链路，改客侧房间先读这里）：

- **进房坐标（R2-125 改按成员判，2026-12-14）**：`loadGuestWorkspace()` 内并行取 `GET /api/rooms` 裸列表
  （0032 起按成员过滤，判据唯一源 `authorize/room.ts`；`api/guest-rooms.ts` 的 `listGuestRooms`），
  多间时前端按 `createdAt` **降序**取最新（后端 SQL `ORDER BY created_at, id` 升序，`store.ts:282`，
  items[0] 是最老——`latestRoomOf`），`workspace.room = {id, title}` 下发给壳。
  **不再探测 invite 码**：「码还有效吗」≠「我是不是成员」，撤码后已入房成员重登必须仍能进房
  （探测端点保留给入口页的未登录探测）；取数失败降级 `room=null` + `logger.warn`，不拖垮 scopes/sessions。
- **视图分派**：`App.tsx` 访客分支——有房且激活 → `GuestRoom`（lazy chunk `guest-room-*.js`），
  否则原 GuestConversation / 空态。恢复靠 **cookie + 成员判**（刷新即回房）；用户主动离开用
  `guestRoomDismissed` ref 挡住对账回拉（内存态，刷新即重置）。**不用 localStorage 存 roomId**。
- **实时**：后端 `room_message`/`room_turn` 经 event-socket 按 canSeeRoom 过滤后推给成员（含访客）；
  客侧 `api/guest-live.ts` 的 `isRoomFrame` 放行 room 帧（不进 1:1 流状态），**第二重保护**在
  `guest-room.tsx` 订阅回调判 `frame.roomId === 当前房`。store 层只放行、不解释。
- **调用面**：`api/guest-rooms.ts` 是访客房间的唯一出口（历史 limit=50 / 发言 / 已读 / 成员名），
  走 `guest.ts` 的 `request()`（同一错误信封 + mock 分流），路径写全 `/api/rooms/...` 不经 transportOf
  （那层加 `/api/guest` 前缀）。类型 import type 自 `api/rooms.ts`；合并/芯片纯函数复用 `room-view-lib.ts`。
- **渲染同构**：时间线行 = `room-view.tsx` RoomMessageRow 同构（MessageView + relativeTime +
  AgentAvatar/UserAvatar；user 作者统一 `UserAvatar{avatar:null}` 首字母回落，与 guest-conversation 同档
  22px）。输入框 = 主人 Composer（guest-conversation 同款 props）。发送乐观上屏（单独 state，不造假
  seq），POST 回包按 seq 权威落位后撤乐观条目。
- **主人侧遗留**：房主分享卡片/成员管理 UI 是 0018（R2-W3）交付面；访客侧零管理入口（头部只有
  返回/会话/登出）。发送逻辑主人/访客各一份（room-view.tsx 组件内 vs guest-room.tsx 组件内）——
  文件面隔离下的已知债，0018 合并后统一提炼（todo 登记）。
- **用例**：`test/guest-room-frame.test.mjs`（帧放行三用例）、`frontend/test/guest-shell.mjs` R1-R9
  （mock 双浏览器契约）、e2e 真链路 11 用例（Task 0020 evidence）。

## 14 已知竞态窗：同房"同名成员"在并发注册下可同时成立（2026-12-14 · reviewer 0003 复检实测）

**现象（4/4 复现，含纯 HTTP）**：
1. `POST /api/rooms/:id/share` 建码 → `POST /share {maxUses:5}`（设置不同 → 轮换）→
   `PATCH /api/guest/invites/:id {revoked:false}` 把旧码**恢复**（`src/guest/routes.ts:529`，管理界面无此按钮但有 API）
   → **两条码同时有效**；
2. 用两条码**并发**注册**同名**用户 → `200/200` → 同一房间出现**两个同名成员**；
3. 而 `GET /share` 只回**一条**（`latestRoomInvite`），**房主在分享卡片上看不出有两条活码**。

**根因**：可入房闸 `assertRoomNameAvailable` 是**事务外预检**（`src/rooms/store.ts`，0037 加的），
注册路径 `registerGuestUser` 在 `tx()` **之前**过闸 → 预检通过到 INSERT 之间没有互斥。
（为什么不塞进事务：`tx()` 只收同步回调、且对错误返回 COMMIT 不是 ROLLBACK，见 0037 `02-design`。）

**这一版的决定**：**不加锁**。理由：可达路径需要"房主手工 unrevoke 旧码"这个旁路，
正常流程（`revokeAllRoomInvites` 保证一房一条活码）下不可达；而加锁要把闸挪进事务体，代价大于收益。

**反转条件（出现任一条就回来做）**：
- 管理界面给"恢复已撤销码"入口；
- 或出现多码并存的正规场景（如按成员分组的多条邀请链接）；
- 或有人报告"房间里出现两个同名成员"。
修法方向：同事务 INSERT 后复查再 `throw` 回滚，或闸下沉到 `upsertMember`（同步化判据）。

**结构边界（别把它当"结构保证"）**：`room_members` 全仓 **1 处 INSERT**（`store.ts:387`）、
`upsertMember` **3 个调用点**（createRoom / addRoomMember / 注册）——这是**约定 + 可 grep 的约束**，
不是类型或事务层的结构保证。改这三个调用点里的任何一个时，**必须回来读这一节**。

## 15 外部接入三小件（0058 · 2026-12-16）

- **增量读 `?since=<seq>`**（`GET /api/rooms/:id/messages`，与 `?before` 并列）：取 `seq > since` 的**最早**
  `limit` 条、升序；`since=0` 合法（从头）；非整数/负数/空串 400 `invalid_request`（与 `before` 同码）；
  `before` 与 `since` 同时给 400（可见错误，不静默选一个）。
  实现 `store.ts listRoomMessages` 的 since 分支是 **`ASC + LIMIT`**——**不能**复用 before 的 `DESC + LIMIT` 再反序：
  剩余条数大于 limit 时会跳过中间消息（增量漏读）。用例 `test/rooms-since-members.test.mjs` 用
  `limit=2&since=2 → 3,4` 钉住；把 since 分支改成 DESC 后该用例与 `since=2 → 3,4,5` 两条必红（已实测）。
- **成员名单 `GET /api/rooms/:id/members`**：自 0058 起进 `PRINCIPAL_SCOPED`，处理器 `roomFor` → `canSeeRoom`
  （唯一判据）；房主/房间成员 200，非成员仍 **404**（防探测，与「房间不存在」同一响应）。响应按 api 2.1 用
  `{items: [RoomMember & {displayName}]}`；成员对象与 `GET /api/rooms/:id` 的 `room.members` 共用
  `store.ts memberRowsOf()`（同一份事实，替换了路由内自拼 displayName 的旧实现）。成员管理三条（POST/DELETE/PUT）仍 owner-only。
- **`GET /help`**：公开纯文本（`/help` 不在 `/api/*`，不走 `identityGate`），正文唯一来源 `src/help.md`，
  运行时把 `{{BASE}}` 替换成请求 origin；构建把 `src/help.md` 复制到后端产物旁（`dist/help.md`，
  `scripts/build.mjs`）；缺正文 503 `help_unavailable`（不静默给占位）。用例 `test/help.test.mjs`
  （无 token / content-type / 动态 base / 与 `src/help.md` 逐字一致 / 503 失败路径）。
- **访客会话详情 `pendingReply`**：`GET /api/guest/sessions/:id` 返回 `{...SessionRow, pendingReply: boolean}`
  （只加在访客详情，不改共享 `SessionRow` 与列表端点）。三态：`activity.state === "running"`（Agent 在跑）/
  `pendingReply === true`（已回、等主人批准）/ 两者皆非（已回可读或还没问过）。判据
  `guest/messages.ts hasPendingReply()` = 投影里有 `pending` 行（复用 `listReplies`）。
  用例 `test/guest-pending-reply.test.mjs`（挂起/释放 `prompt` 打桩：三态 + 批准翻转 + autoReply）。

## 16 私聊矩阵对称化 + 公屏只房主可见（0069 · 2026-12-18，reviewer 0010 / architect 0010-23）

### 16.1 私聊的"目标"与"归属"分开

`createRoomDm({ roomId, agentId, target, requester })`：
- `agentId` = **跑这条 DM 的 agent**（会话文件在它名下）；
- `target` = **这条私聊给谁**：`{kind:"agent",agentId}`（HTTP `POST /dm` 的 `{agentId}`，**契约不变**）或
  `{kind:"user",userId}`（工具 `lifeos_room_dm` 的 `userId`）。

归属键（写进 `room_sessions.target`，也是复用判据的一维）：`owner:local`（房主自己）/ `user:<id>`（某个人）——
常量 `OWNER_LOCAL_PRINCIPAL` 只在 `guest/sessions.ts` 定义一次（与 `owner_principal` 同一串）。
- HTTP 房主 → `owner:local`；HTTP 访客 → `user:<访客>`；工具 → `user:<目标>`；**目标就是房主** → `owner:local`（A-2）。
- 归属 = `owner:local` 时**不写** `guest_sessions` 行（P2-1：房主私聊 = private 且无 guest 行）；
  其余用 **`insertLink` 唯一写入口**写全八列（`invite_id` 取**目标用户**的邀请码；缺任一列 `toLink` 返回 undefined 目标就看不见）。
- **复用判据** = `(room, agent, created_by, target)`，且候选必须**真属于这个 agent**（登记表没有 agent 列，靠逐个会话文件定位）——
  只比 `created_by` 会让"agent 连发不同目标"或"房主对两个 agent 连点"复用错会话（串人）。
  0069 之前的存量 private 行 `target` 为 NULL → **不参与复用**（不猜，宁多建一条空会话）。
- 入口矩阵：guest 轮只能给自己（工具守卫）；owner 轮可给任意成员（**经 Agent 的 relay**，本轮无 UI）；agent 轮可给任意成员；
  **外部登录用户（`kind==="user" && !isOwner`）调 `POST /dm` → 403**（先于房间解析——不是 404"房间不存在"）。

### 16.2 房间公屏 session 只房主可见（3c）+ 访客一律 404（3d）

- **3c**：`GET /api/rooms/:id/sessions` 里 `kind=public` **只房主可见**（`viewer.isOwner && room.ownerUserId===viewer.userId`
  ——房主口径，不只是 `isOwner`）。成员仍看见**自己的** private；房主看见全部 private。
  这条**显式取代** R3-P2.1 的"成员也能看公屏"：`session-list.ts` 注释、`authorize/routes.ts` 的 why、`room-sessions-list` 用例
  三处同一次提交改掉；architect 0010 的 `03-r3` §6.4/V12 由 architect 加取代指针。
- **3d**：`assertGuestCanAccess` 在读 guest 行之后、**任何 scope/成员判定之前**判 `room_sessions.kind==="public"` → **404**。
  这是**防御纵深**（公屏 session 从不写 guest 行，本来就 404）：UT 用"普通邀请码 + 真实会话文件 + 人工 guest 行"
  造出"除这条规则外全放行"的场景，摘掉规则必红（reviewer B-1 的活性要求）。

### 16.3 访客左栏的普通会话列表排除房间会话（0070 · reviewer A-8 / #190）

`GET /api/guest/sessions` 的**非主人分支**与房主分支用**同一条判据**：
`roomRegisteredSessionIds(ids)`（`room_sessions` 有登记行 → 排除；登记表是唯一判据，不扫文件名）。
房间私聊（与公屏）的入口在房间视图 `GET /api/rooms/:id/sessions`，**不在**访客左栏的普通列表里。
0052 当时的"先不动"在 0070 显式取代；UT 用"普通邀请码访客 + 一条普通会话 + 一条房间私聊"，
断言列表只回普通、房间入口仍可见、房主分支不回归；去掉该过滤必红。

## 17 房间小组归属与归档（0006c1 · 2026-12-23）

- **`rooms.group_id`（可空）**：`guest/db.ts:262` `ensureColumn(db, "rooms", "group_id", "TEXT")`——
  **无 DEFAULT、不 backfill**，迁移后既有房 `group_id` 全 NULL（普通房间）；不写进 SCHEMA 的 CREATE TABLE
  （同 `project_id` 先例，新库也跑 `applyColumnMigrations`）。
- **建房 `POST /api/rooms`**：可选 `groupId`（缺省/`null` → NULL；非空字符串 trim；非法 → 400 `invalid_request`）；
  **不校验组是否存在**（组是 task 的属性，room 侧不做跨模块校验）。`store.ts:949 createRoom` 写 `group_id`。
- **`GET /api/rooms?groupId=`**：不传 = 全部；**空串 = 无组**（`group_id IS NULL`）；非空 = 该组。
  过滤在 `store.ts:378 listRoomItems(viewer, {groupId})` 的 rooms SQL 里（仍 1 条查询）；列表项加可选 `groupId`
  （非 NULL 才落键，老房形状不变）。**listRoomItems 不做可见性过滤（SQL 层也不做），调用方必须 filter**
  （`GET /api/rooms` 的 `.filter(roomVisibleFilter(principal))`；0006c1 检视缺口①）。
- **详情与读写闸**：`RoomRecord.groupId?` / `RoomListItem.groupId?` 均 NULL 不落键。
  `store.ts:304 readRoom(roomId, {includeArchived?})`：**默认排除归档**（保 `publicInvite`「归档房省略」等
  既有语义，backend 2.28）；读写分两列（0006c1 检视回修 · C552）：
  读入口 `rooms/routes.ts:74 roomFor` 传 `includeArchived:true`（归档房仍可读详情/消息/状态/成员）；
  写入口 `rooms/routes.ts:88 roomForWritable` = roomFor + 排除归档房（同 404 防探测）——用于 `/read`、
  `/messages`、`/dm`（归档 = 只读）；`listRoomItems` SQL 保持 `archived_at IS NULL`。
- **归档接口 `POST /api/rooms/:id/archive`**（`rooms/routes.ts:249`）：写 `archived_at`（列早就在，此前无写入点）。
  `store.ts:1014 archiveRoom`（只在 `archived_at IS NULL` 写，幂等不刷首次时间）/ `:1029 restoreRoom`（清 NULL）。
  **恢复 = `?restore=true`**（`false`/缺省 = 归档；其它值 400 `invalid_request`）；**不提供 DELETE**；
  响应 `{room}` 与 `GET /api/rooms/:id` 共用 `rooms/routes.ts:96 roomDetailOf`。
  权限 = **主人或房主并集**：`authorize/routes.ts:69` 进 `PRINCIPAL_SCOPED`（房间规则 9→10，`test/route-matrix.test.mjs`
  计数同步）；处理器判 `isOwnerPrincipal(viewer.principal) || room?.ownerUserId === viewer.userId`，
  不满足一律 403（房间在不在都 403，不泄存在性）；只有授权者路径可达 404。不新增事件类型（无消费方）。
- **用例**：`test/room-group-archive.test.mjs`（R1–R7 + 失败路径；夹具先 `DROP COLUMN group_id` + 5 间老房
  再重开服务验旧库迁移与幂等）。迁移带 DEFAULT 会把老行填成假归属：案例 C551（2026-12-23）。
