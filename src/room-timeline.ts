// 房间时间线的回合终态行（Task 0056）：Agent 在房间关联的会话里完成/失败一轮后，
// 往房间时间线追加一行**系统事实**（"[coder 完成了 task 0054：一句话]"）。
//
// ## 为什么写进房间消息
//
// 房间时间线是"谁做了什么"的溯源记录（房间六维度里的信息共享 + 溯源）。Agent 的**回复正文**
// 不复制（room-messages.ts 头注的边界不变）；这里写的是**发生过什么**的事实——对齐 ds-bot
// 时间线的 done/notice 行（`src/host/groups.js:117-133` 的 lineText：方括号 + who 标名 + 系统事实）。
// 写进去之后，0052 的装配摘要行（"最近一条房间消息：…"）自然更新——成员不被打扰也能看到。
//
// ## 不打扰（边界）
//
// 写时间线**不发通知、不起回合**：它是记录，不是事件。回合收尾路径上 void fire-and-forget，
// 写失败只 log.warn 不抛——时间线不能炸回合收尾（backend 2.9：失败可见，但可见 ≠ 中断主流程）。
//
// ## 幂等
//
// 同一 turnId 只写一次（进程内 Set：同一回合的终态收尾只发生一次，跨进程重复收尾 = 两个进程
// 写同一会话，本产品单进程写，不设防）。重启后 Set 清空无害：回合不会跨重启恢复运行。
import { roomsOfSession } from "./room.ts";
import { appendRoomMessage, summarizeRoomText } from "./room-messages.ts";
import { readAgent } from "./agents.ts";
import { activeScopeOf } from "./session-scope.ts";
import { log } from "./logging.ts";

/** 会话分支条目的最小形状（只用到 type / customType / data / message）。 */
type EntryLike = {
  type?: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; content?: ReadonlyArray<{ type?: string; text?: string }> };
};

/** 会话管理器的最小接口（activeScopeOf / getBranch 都用它；避免 import Pi 类型链）。 */
type ManagerLike = Parameters<typeof activeScopeOf>[0];

/**
 * 本轮末条 assistant 的文本摘要（D1）：末条 role=assistant 的全部 text 块拼接 → summarizeRoomText
 * （压空白单行 + 60 字截断，与 0052 的注入摘要同一函数）。没有带文本的 assistant → ""（宁可少一句，不编一句）。
 * 接 manager 而非 branch：getBranch 的类型收窄在读取侧做一次（`currentOriginOf` 同一手法）。
 */
export function lastAssistantSummaryOf(manager: ManagerLike): string {
  const branch = manager.getBranch() as ReadonlyArray<EntryLike>;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const text = (entry.message.content ?? [])
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join(" ")
      .trim();
    if (text === "") continue; // 末条 assistant 没有 text 块（纯工具轮）→ 往前找上一条
    return summarizeRoomText(text);
  }
  return "";
}

/** done 行：`[coder 完成了 task 0054：摘要]`；无 scope taskId → `[coder 完成了：摘要]`；无摘要也落行（事实先于内容）。 */
export function timelineDoneLine(agentLabel: string, taskId: string, summary: string): string {
  const scope = taskId !== "" ? ` task ${taskId}` : "";
  const tail = summary !== "" ? `：${summary}` : "";
  return `[${agentLabel} 完成了${scope}${tail}]`;
}

/** error 行：`[coder 失败了：timeout]`（failureKind 是九类失败族的一员，读侧按它对口径）。 */
export function timelineErrorLine(agentLabel: string, failureKind: string): string {
  return `[${agentLabel} 失败了：${failureKind !== "" ? failureKind : "unknown"}]`;
}

/** 去重账本（进程内；跨进程不设防——回合不会跨重启恢复运行）。 */
const writtenTurns = new Set<string>();

/** 去重登记：首次 true（该写），重复 false（这一轮已经写过）。键 = agentId␀sessionId␀turnId。 */
export function markTurnTimelineWritten(agentId: string, sessionId: string, turnId: string): boolean {
  const key = `${agentId}\u0000${sessionId}\u0000${turnId}`;
  if (writtenTurns.has(key)) return false;
  writtenTurns.add(key);
  return true;
}

export type RoomTimelineInput = {
  agentId: string;
  sessionId: string;
  /** 会话分支（activeScopeOf 读 scope、done 摘要也在这里取——IO 内聚，调用点一行）。 */
  manager: ManagerLike;
  /** 会话的项目（scope 判定用；可能 undefined——老会话/测试场景）。 */
  projectId?: string | undefined;
  turnId: string;
  state: "done" | "error";
  failureKind?: string | undefined;
};

/**
 * 回合终态 → 房间时间线行（无房间零写；逐房都写——溯源事实，通常 0-1 个房间）。
 * **永不抛**：任何失败 log.warn 留痕（backend 2.9），回合收尾不被它打断。
 */
export async function appendRoomTimelineForTurn(input: RoomTimelineInput): Promise<void> {
  try {
    if (!markTurnTimelineWritten(input.agentId, input.sessionId, input.turnId)) return;
    const rooms = await roomsOfSession(input.agentId, input.sessionId);
    if (rooms.length === 0) return;
    const scope = activeScopeOf(input.manager, input.projectId ?? "");
    const agentLabel = (await readAgent(input.agentId))?.name ?? input.agentId;
    const body = input.state === "error"
      ? timelineErrorLine(agentLabel, input.failureKind ?? "")
      : timelineDoneLine(agentLabel, scope.taskId ?? "", lastAssistantSummaryOf(input.manager));
    for (const room of rooms) {
      const verdict = await appendRoomMessage({
        projectId: room.projectId,
        roomId: room.id,
        authorKind: "system",
        authorId: input.agentId,
        body,
      });
      if (!verdict.ok) {
        void log.warn("room-timeline", "appendRoomTimelineForTurn", "时间线行写入失败（不阻断回合收尾）", {
          details: { roomId: room.id, projectId: room.projectId, turnId: input.turnId, message: verdict.message },
        });
      }
    }
  } catch (error: unknown) {
    void log.warn("room-timeline", "appendRoomTimelineForTurn", "时间线行追加失败（不阻断回合收尾）", {
      details: {
        agentId: input.agentId, sessionId: input.sessionId, turnId: input.turnId,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}
