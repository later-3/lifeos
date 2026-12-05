// 房间上下文注入（Task 0052 · 方案三：元数据 + 摘要行）。
//
// ## 它解决什么
//
// 被拉进房间的 Agent 在自己的会话里看不到"我在哪个房间、和谁、谁在协调、最近说了什么"
// —— room 记 session、session 不记 room（Task 0034 硬约束），所以会话自身没有这个事实，
// 只能在装配时**反查**后注进系统提示。
//
// ## 边界（用户 2026-12-04 拍板的纪律，别在这里松动）
//
// - **没绑房间的会话零注入**：`roomsSectionOf([])` 返回 undefined，调用方不注入
//   （装配键缺席，字节零增加）——绝大多数会话不受影响；
// - **不注入房间消息正文**：只给一行摘要 + `lifeos_room_messages` 指路。
//   信息交接靠 task 文档 + send，房间记录是查阅层（不是对话层）；
// - **supervisor 的调度职责是提示词语义**（"你负责协调"一句话），不写代码机制；
// - **第一版不做精确未读追踪**（RoomSession.lastRead 那套）：摘要行取
//   「最后一条 + 总数」；精确未读登记 todo，等裁决再立项。
//
// ## 结构
//
// - `roomsSectionOf()`：**纯函数**——拼装判定可穷举（backend 2.7 / architecture 2.5）；
// - `roomContextInputsOf()`：IO 组装——roomsOfSession（缓存版反查）+ readRoomMessagesChecked。
//   读取失败**不再静默**（backend 2.9 · Task 0052 P2-4）：log.warn 带 roomId/原因，
//   返回值带 `degraded` 标记，注入段尾部标注降级——用户/模型都能看见降级。
//   已知边界（登记 todo，不在此修）：room.json 损坏时 readRoom 返 undefined，
//   房间从反查结果里无声消失，这条失败面在 room.ts 的既有读契约里。
import { readRoomMessagesChecked, type RoomMessage } from "./room-messages.ts";
import { roomsOfSession } from "./room.ts";
import { log } from "./logging.ts";

/** 注入段的原料：一个房间的元数据 + 摘要所需的最后一条消息。 */
export type RoomSectionInput = {
  roomId: string;
  projectId: string;
  title: string;
  supervisorAgentId?: string;
  /** 成员 agentId 列表（room.members 的投影）。 */
  memberIds: string[];
  /** 最后一条房间消息（房间还没有消息时缺席）。 */
  lastMessage?: Pick<RoomMessage, "authorKind" | "authorId" | "body">;
  /** 房间消息总数（摘要行"共 N 条"用）。 */
  messageCount: number;
};

/** 超过这个数量就收缩为名字列表——防装配膨胀。
 *
 * 拍板值：调度方 2026-12-04 交接简报拍板（「超出 3 个房间只注房间名列表」），
 * 暂无实测曲线——specs 3.13 的证据链断点在此诚实标注，不伪装实测；
 * 实测曲线登记 todo（有数据后再调）。机制参考 ds-bot goalBlock
 * （~/.lifeos/reference/ds-bot goals.js:523-541，每轮全量注入、无多房收缩对应物）。
 * 调整时同步 assembly-rooms.test.mjs 的贴边断言（testing 2.23）。 */
const MAX_FULL_ROOMS = 3;

/** 摘要行截断宽度：先压空白再截断（一字一字符，中英文同判）。
 *
 * 拍板值：调度方 2026-12-04 交接简报拍板（「前 60 字」），暂无实测曲线（3.13 断点，诚实标注）。
 * 机制参考 ds-bot headOf（text.js:385，含代理对保护）；我们的 slice **未做**代理对保护
 * （emoji 尾字可能切成乱码），登记 todo 与实测曲线同批处理。 */
const SUMMARY_MAX_CHARS = 60;

/** 摘要正文压成单行：换行/连续空白 → 单空格；超宽截断加省略号。 */
function summarize(body: string): string {
  const oneLine = body.replace(/\s+/g, " ").trim();
  return oneLine.length > SUMMARY_MAX_CHARS ? `${oneLine.slice(0, SUMMARY_MAX_CHARS)}…` : oneLine;
}

/** 摘要行作者标注：user → 用户(id)；agent → id（装配层不查显示名，保持轻）。 */
function authorLabel(message: Pick<RoomMessage, "authorKind" | "authorId">): string {
  return message.authorKind === "user" ? `用户(${message.authorId})` : message.authorId;
}

/**
 * 拼房间注入段。空数组 → undefined（**零注入**，不是空段）。
 *
 * ≤3 个房间逐房一块（元数据 + 角色 + 摘要三行）；>3 个收缩为名字列表 + 指路。
 * 输出是 `<lifeos_current_speaker>` 同款的 raw 串——外层 tag 由装配层给（`lifeos_rooms`），
 * 这里不带，保持与 `speakerSection` 的分工一致（后者自己带 tag，历史原因）。
 */
export function roomsSectionOf(inputs: readonly RoomSectionInput[], viewerAgentId: string, degraded = false): string | undefined {
  // 降级标注（Task 0052 P2-4）：读了但失败 ≠ 没有房间，用户/模型都要能看见。
  const tail = degraded ? "\n（房间上下文暂时不可用：部分房间数据读取失败，以上信息可能不完整）" : "";
  if (inputs.length === 0) {
    // 空列表 + degraded = 房间反查本身就失败了：是否绑定了房间未知，注入一行降级说明而不是静默装没看见。
    return degraded ? "你所在的房间：（房间上下文暂时不可用——本轮读取失败，无法确认是否绑定了房间）" : undefined;
  }
  if (inputs.length > MAX_FULL_ROOMS) {
    const lines = [
      `你所在的房间（${inputs.length} 个，超出注入上限只列名字；详情用 lifeos_room_sessions(projectId, roomId) 逐房看）：`,
      ...inputs.map((room) => `- 「${room.title}」(${room.roomId})`),
    ];
    return lines.join("\n") + tail;
  }
  const lines: string[] = ["你所在的房间："];
  for (const room of inputs) {
    const supervisor = room.supervisorAgentId ?? "未指定";
    const isSupervisor = room.supervisorAgentId !== undefined && room.supervisorAgentId === viewerAgentId;
    const roleLine = isSupervisor
      ? "你的角色：supervisor（你负责这个房间的协调派活与结果汇合）"
      : "你的角色：成员";
    lines.push(`- 房间「${room.title}」(${room.roomId}) · supervisor: ${supervisor} · 成员: ${room.memberIds.join(", ")}`);
    lines.push(`  ${roleLine}`);
    lines.push(
      room.lastMessage === undefined
        ? "  最近一条房间消息：（还没有）"
        : `  最近一条房间消息：${authorLabel(room.lastMessage)}: ${summarize(room.lastMessage.body)}（共 ${room.messageCount} 条；用 lifeos_room_messages(${room.projectId}, ${room.roomId}) 读全文）`,
    );
  }
  return lines.join("\n") + tail;
}

/** 注入原料的读取结果：inputs + degraded（backend 2.9 · Task 0052 P2-4：吞错必须可见）。 */
export type RoomContextInputs = {
  inputs: RoomSectionInput[];
  /** true = 至少一处读取失败（房间反查或消息读取），注入段带降级标注。 */
  degraded: boolean;
};

/**
 * 从会话事实反查房间并汇总注入原料。
 *
 * 为什么在这里做 IO 而 getParts 不直接做：roomsOfSession 会扫全部 project 的房间
 * （有缓存），消息读取读每个房间的 messages.jsonl——集中在这一个函数里，
 * 调用方拿 `{inputs, degraded}` 一个返回值就能装配；失败在本函数内升级为可见
 * （log.warn + degraded 标记，Task 0052 P2-4），不再要求调用方各自 try/catch。
 */
export async function roomContextInputsOf(agentId: string, sessionId: string): Promise<RoomContextInputs> {
  let degraded = false;
  const rooms = await roomsOfSession(agentId, sessionId).catch((error: unknown) => {
    degraded = true;
    void log.warn("assembly-rooms", "roomContextInputsOf", "房间反查失败（降级注入）", {
      agentId,
      details: { sessionId, message: error instanceof Error ? error.message : String(error) },
    });
    return [];
  });
  const out: RoomSectionInput[] = [];
  for (const room of rooms) {
    const { messages, failed } = await readRoomMessagesChecked({ projectId: room.projectId, roomId: room.id });
    if (failed !== undefined) {
      degraded = true;
      void log.warn("assembly-rooms", "roomContextInputsOf", "房间消息读取失败（降级注入）", {
        agentId,
        details: { roomId: room.id, projectId: room.projectId, message: failed },
      });
    }
    const lastMessage = messages.at(-1);
    out.push({
      roomId: room.id,
      projectId: room.projectId,
      title: room.title,
      ...(room.supervisorAgentId !== undefined ? { supervisorAgentId: room.supervisorAgentId } : {}),
      memberIds: room.members.map((member) => member.agentId),
      ...(lastMessage !== undefined
        ? { lastMessage: { authorKind: lastMessage.authorKind, authorId: lastMessage.authorId, body: lastMessage.body } }
        : {}),
      messageCount: messages.length,
    });
  }
  return { inputs: out, degraded };
}
