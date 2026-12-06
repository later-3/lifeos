// 建房后 root session 必须落盘（Task 0002 · P1，缺陷 1 修复）。
//
// 根因（A 级，源码可核）：Pi 只在会话含 user/assistant message 时创建文件
// （`pi-coding-agent@1.6.0` `dist/core/session-manager.js:801-803` `_hasConversation()`），
// 而建房只写过 setup/custom 条目（`createSession` 的 `setSessionScope` 走 `appendCustomEntry`）
// → root session 文件不存在 → 重启后点房间行报「这个会话或项目不存在」。
//
// 修法：`createRoom` 成功后向 root session 追加一条房间公告（assistant message，
// 方括号事实行 `[房间由 <host> 创建，成员：…]`）——type="message" 触发 `_persist` 首次 flush。
//
// 活性：把 `src/room.ts` 里的公告追加（appendRootAnnouncement 调用点）删掉，RP-1/RP-2 必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, readSessionEntries, findSessionFile } from "../src/agent-host.ts";
import { createRoom } from "../src/room.ts";
import { readRoomMessages } from "../src/room-messages.ts";

const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-persist-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home; // 先设 env 再建 Agent（rooms-api 同款；否则写到默认家目录）
  await createAgent({ id: "host", name: "Host" });
  await createAgent({ id: "coder", name: "Coder" });
  return { home };
};

/** 公告 = root session 里最后一条 assistant message 的 text（没有 → undefined）。 */
const announcementTextOf = async (agentId, sessionId) => {
  const read = await readSessionEntries(agentId, sessionId);
  if (read === undefined) return undefined;
  for (let i = read.entries.length - 1; i >= 0; i -= 1) {
    const entry = read.entries[i];
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "assistant") continue;
    const text = (message.content ?? []).filter((block) => block?.type === "text").map((block) => block.text ?? "").join(" ");
    if (text !== "") return text;
  }
  return undefined;
};

test("RP-1 建房后 root session 文件落盘，公告含 host 与成员名", async () => {
  await setup();
  const rootSession = await createSession("host", process.cwd(), "workspace");
  const result = await createRoom({
    title: "演示房", projectId: "workspace", members: ["coder"],
    caller: { agentId: "host", sessionId: rootSession },
  });
  assert.equal(result.ok, true, JSON.stringify(result));

  // 缺陷 1 的直接判据：文件已存在（readSessionEntries/findSessionFile 是纯磁盘读，
  // 等价于"重启后的新进程"还能找到这条会话）
  const found = await findSessionFile("host", rootSession);
  assert.ok(found !== undefined, "root session 文件应已存在（公告触发 Pi 落盘）");

  const announcement = await announcementTextOf("host", rootSession);
  assert.ok(announcement !== undefined, "root session 应有一条 assistant 公告");
  assert.ok(announcement.includes("房间由 Host 创建"), `公告含 host 显示名：${announcement}`);
  assert.ok(announcement.includes("Coder"), `公告含成员显示名：${announcement}`);

  // 返工补遗：root 的展示名 = 房间标题（列表行不再是裸 sessionId）
  const entriesRead = await readSessionEntries("host", rootSession);
  assert.ok(entriesRead !== undefined);
  const hasTitleEntry = entriesRead.entries.some((e) => e.type === "session_info" && e.name === "演示房");
  assert.ok(hasTitleEntry, "应有一条 session_info 标题条目（= 房间标题）");
});

test("RP-2 公告只写 root session，不写房间时间线（同一事实不落两处）", async () => {
  await setup();
  const rootSession = await createSession("host", process.cwd(), "workspace");
  const result = await createRoom({
    title: "演示房", projectId: "workspace", members: ["coder"],
    caller: { agentId: "host", sessionId: rootSession },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const messages = await readRoomMessages({ projectId: "workspace", roomId: result.room.id });
  assert.equal(messages.length, 0, "建房不产生房间时间线行（公告在会话流里渲染）");
});

test("RP-3 建房失败（成员不存在）→ 无公告、root 不落盘（无脏副作用）", async () => {
  await setup();
  const rootSession = await createSession("host", process.cwd(), "workspace");
  const bad = await createRoom({
    title: "演示房", projectId: "workspace", members: ["ghost"],
    caller: { agentId: "host", sessionId: rootSession },
  });
  assert.equal(bad.ok, false);
  assert.equal(await findSessionFile("host", rootSession), undefined, "建房失败不落盘");
  assert.equal(await announcementTextOf("host", rootSession), undefined, "建房失败不写公告");
});

test("RP-4 工具路径（root=调用者既有会话）同函数生效：公告追加为该会话的 assistant 行", async () => {
  await setup();
  // 模拟"调用者已有会话"：host 的既有会话（工具建房时 root = caller.sessionId）
  const existing = await createSession("host", process.cwd(), "workspace");
  const result = await createRoom({
    title: "工具建房", projectId: "workspace", members: ["coder"],
    rootSessionId: existing,
    caller: { agentId: "host", sessionId: existing },
  });
  assert.equal(result.ok, true);
  const announcement = await announcementTextOf("host", existing);
  assert.ok(announcement !== undefined, "既有会话也追加公告（不重建会话）");
  assert.ok(announcement.includes("房间由 Host 创建"), announcement ?? "");
});
