// 「这条 agent_session 属于哪个房间」的 custom entry 类型常量。
//
// 为什么单独一个零依赖模块（Task 0021 · B4）：写侧（rooms/scheduler.ts 首跑建会话时 appendCustomEntry）
// 与读侧（session-rows.ts 扫描、agent-host.ts 的 pendingSessions 内存读取）都要引用**同一个字符串**——
// 字面量在两处各写一份就是"同一件事两处实现"。本模块不 import 任何东西，两侧都能安全依赖。
//
// 读侧 R4（房间视图）消费 roomId；R1-B4 起列表取数处按它隐藏（ordinarySessionsOf），
// 数据本身保留——按 id 精确取仍可达。
export const ROOM_SESSION_ENTRY = "lifeos_room";
