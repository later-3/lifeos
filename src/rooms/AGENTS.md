# src/rooms/（房间，R1 · B1 起）

人与多个 Agent 的公共日志（设计 42 / 任务书 43）。**B1 是纯数据件：不触发任何模型** ——
本目录不 import `runTurn` / `dispatchNextAfterTurn` / 任何 agent-host 执行路径；触发、投影、
队列（B2/B3）进来时才允许，且必须各自只有一处实现。

## 里面有什么

- `mentions.ts`：`parseMentions(text, members)` **纯函数**（无 IO，可穷举单测）。
  `@` + 显示名最长匹配、`@all`、未匹配进 `unknown` 不报错；歧义（同名成员）在 `createRoom`
  入房时就被拒绝，解析层不面对歧义。
- `store.ts`：四张表（rooms / room_members / room_messages / room_cursors）的**唯一读写实现**。
  seq 在事务内 `MAX+1`（房间内单调整数，不用时间戳），`UNIQUE(room_id, seq)` 兜底重试一次；
  `setRoomMessageListener(fn)` 是 append 的唯一变更钩子（B1 不发事件，B2 把它接到 `/api/events`）。
- `routes.ts`：六条 HTTP 外壳（POST/GET `/api/rooms`、GET `/api/rooms/:id`、
  POST/GET `/api/rooms/:id/messages`、GET `/api/rooms/:id/state`）。
  全部 owner-only：**不**进 `src/authorize/routes.ts` 的任何放行清单（默认拒绝自动生效，
  `test/route-matrix.test.mjs` 从源码枚举覆盖 403）；处理器内过 `canSeeRoom`（R1 = 房主本人）。
  0039 起 POST messages 还组装来源标签 `via`（Bearer 才记；`roomMessageViaOf` 复用 `readGuestToken().via`
  唯一通道实现）+ 客户端自报名清洗 `sanitizeClientLabel` —— **铁律：via 纯展示标签，永不参与授权**。

## 什么时候读

- 改房间相关的任何行为（表、seq、@ 解析、分页、state 读）—— 先读本文件，再按需读对应文件；
- B2 接触发/投影时：`store.ts` 的 `appendRoomMessage` 是唯一写入点，`setRoomMessageListener`
  是唯一广播钩子，不要再开第二条写路径。

## 表结构

见 `src/guest/db.ts` 的 SCHEMA 注释（那一段是唯一 DDL 事实源）；seq 语义见 `store.ts` 头注
（38-inbox-once §9 AG2：服务端单调整数，时间戳会重复）。
