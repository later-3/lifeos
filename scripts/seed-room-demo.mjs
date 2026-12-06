#!/usr/bin/env node
// 演示房打桩（Task 0002 · P2）：把「群聊支持的全部场景」填进一个演示房间，供用户审核前端呈现。
//
// ## 覆盖的七类场景（task-brief）
//
// 1. 房间初始化公告（缺陷 1 修复的产物——建房端点自动写进 root session，本脚本不碰它）
// 2. 用户消息多条（含一条带 @ 文本）
// 3. Agent 成员发言行（authorKind:"agent"——发言者头像+名字标注的数据源）
// 4. 成员完成行（system，不同成员）
// 5. 回执行（system："…的回执：…"）
// 6. @ 交互闭环（user(mention) → agent 回应 → done）
// 7. delegate：派发行 + 两个完成行 + 汇合行
//
// ## 边界（已拍板 D4/D5）
//
// - **只在 dev home 建**：LIFEOS_HOME 必须是 ~/.lifeos-dev/<task> 形态，否则拒绝
//   （与 seed-dev-home.mjs 同款防呆；cases/2026-12-05 的前车之鉴：夹具不得进真实家目录）。
// - **不调真模型**：@ 行只带 mention 字段直写 messages.jsonl，不走 POST 投递。
// - 建房走真端点（POST /rooms）——依赖缺陷 1 修复后 root session 随建房落盘，顺带真机验证它。
// - 场景行直接 appendFile（与 appendRoomMessage 落盘格式一致；room-frontend.mjs 夹具同一手法）。
// - 时间 = now + 正偏移（分钟递增）：时间线行不显示时间（RoomTimelineLine 的边界），正偏移无副作用，
//   且保证初始化公告（at=建房时刻）自然排在最前。
//
// ## 用法
//
//   # 前置：dev 后端已启动（建房走真端点）
//   LIFEOS_HOME=~/.lifeos-dev/0002 API_URL=http://127.0.0.1:43143 node scripts/seed-room-demo.mjs
//   LIFEOS_HOME=~/.lifeos-dev/0002 node scripts/seed-room-demo.mjs --clean   # 收尾：删演示房
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const home = resolve(process.env.LIFEOS_HOME ?? "");
const real = resolve(join(homedir(), ".lifeos"));
if (home === "" || home === "/") throw new Error("需要 LIFEOS_HOME（开发实例家目录）");
if (home === real || home.startsWith(real + "/")) {
  throw new Error("LIFEOS_HOME 指向真实家目录——拒绝（D4：夹具只进 dev home）");
}
if (!home.includes(".lifeos-dev")) throw new Error(`LIFEOS_HOME 只认 ~/.lifeos-dev/<task> 形态，拒绝：${home}`);

const API_URL = process.env.API_URL ?? "http://127.0.0.1:43143";
const ROOM_TITLE = "房间视图演示（0002）";
const roomsDir = join(home, "projects", "workspace", "rooms");

/** 删演示房（按标题匹配——房间 id 是随机串，标题是 seed 可控的锚）；顺带删房 root session 文件（防孤儿行）。 */
async function clean() {
  if (!existsSync(roomsDir)) { console.log("rooms/ 不存在，无需清理"); return; }
  let removed = 0;
  for (const entry of await readdir(roomsDir)) {
    const file = join(roomsDir, entry, "room.json");
    if (!existsSync(file)) continue;
    try {
      const room = JSON.parse(await readFile(file, "utf8"));
      if (room.title !== ROOM_TITLE) continue;
      // root session 文件一并删（不删的话 sessions/ 里留下一排「会话 <id>」孤儿行）
      if (typeof room.root?.sessionId === "string" && typeof room.root?.agentId === "string") {
        const sessionsDir = join(home, "agents", room.root.agentId, "projects", room.projectId ?? "workspace", "sessions");
        for (const name of await readdir(sessionsDir).catch(() => [])) {
          if (name.endsWith(`_${room.root.sessionId}.jsonl`)) {
            await rm(join(sessionsDir, name), { force: true });
            break;
          }
        }
      }
      await rm(join(roomsDir, entry), { recursive: true, force: true });
      removed += 1;
    } catch { /* 坏 room.json 跳过（不是演示房） */ }
  }
  console.log(`已删 ${removed} 个演示房（含 root session 文件）`);

  // 清扫历史孤儿（早期 clean 不删 session 留下的）：含建房公告特征、且没有任何房间引用它的 root session
  const roomsAll = await readdir(roomsDir).catch(() => []);
  const referenced = new Set();
  for (const entry of roomsAll) {
    try {
      const room = JSON.parse(await readFile(join(roomsDir, entry, "room.json"), "utf8"));
      if (typeof room.root?.sessionId === "string") referenced.add(room.root.sessionId);
    } catch { /* 坏文件跳过 */ }
  }
  const sessionsDir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  let orphaned = 0;
  for (const name of await readdir(sessionsDir).catch(() => [])) {
    if (!name.endsWith(".jsonl")) continue;
    const sid = name.match(/_([0-9a-f-]+)\.jsonl$/)?.[1];
    if (sid === undefined || referenced.has(sid)) continue;
    const text = await readFile(join(sessionsDir, name), "utf8").catch(() => "");
    if (!text.includes("房间由 Life Agent 创建")) continue;   // 只删我们的公告孤儿，不碰别的
    await rm(join(sessionsDir, name), { force: true });
    orphaned += 1;
  }
  if (orphaned > 0) console.log(`已清扫 ${orphaned} 个孤儿 root session（早期 clean 留下）`);
}

const json = async (response) => {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body;
};

/* 幂等建 Agent：POST /api/agents 不收自定义 id（由 name 派生）——按 name 查，建完记实际 id。 */
async function ensureAgent(name) {
  const { items } = await json(await fetch(`${API_URL}/api/agents`));
  const found = (items ?? []).find((item) => item.name === name);
  if (found !== undefined) return found.id;
  const created = await json(await fetch(`${API_URL}/api/agents`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, description: `演示成员 ${name}` }),
  }));
  const id = created.id;
  if (typeof id !== "string" || id === "") throw new Error(`建 ${name} 失败：响应无 id（${JSON.stringify(created)}）`);
  return id;
}

/** dev home 的用户 id（前端按 authorId === profile.id 渲染"你"）：走 /api/profile（与前端同一来源，readProfile 三级回落只在读路径）。 */
async function userIdOf() {
  const profile = await json(await fetch(`${API_URL}/api/profile`));
  if (typeof profile.id !== "string" || profile.id === "") throw new Error("/api/profile 没有给 id");
  return profile.id;
}

/* ── 场景脚本：每行 [偏移分钟, authorKind, authorId, body, 额外字段?] ── */
function sceneLines(userId, coderId, reviewerId, rootSessionId) {
  const t = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  /*
   * Agent 发言的过程块（Task 0002 返工）：演示"过程可折叠只看最终回复"——
   * thinking + toolCall + text 三个块；最终回复与 body 同文本（折叠后正文区只剩它）。
   */
  const coderProcess = (toolName, toolArgs, thinking, final) => ([
    { type: "thinking", text: thinking },
    { type: "toolCall", name: toolName, arguments: toolArgs, result: "已读取，共 42 行，成员条数据源确认无误。", durationMs: 1200 },
    { type: "text", text: final },
  ]);
  const rows = [
    [2, "user", userId, "大家看一下这个房间的演示数据，我按七类场景铺的，看完在房间里说结论就行"],
    [4, "agent", coderId, "收到。root 落盘那个缺陷我已经修了：建房时会写一条初始化公告（就是这条会话的第一行），重启不再丢。", {
      blocks: coderProcess("read", { path: "src/room.ts" }, "先看一眼建房链路里 root session 的落盘时机", "收到。root 落盘那个缺陷我已经修了：建房时会写一条初始化公告（就是这条会话的第一行），重启不再丢。"),
    }],
    [5, "system", coderId, "[Coder 完成了 task 0001：建房后 root session 落盘，重启后房间仍可打开]"],
    [8, "user", userId, "@Reviewer 时间线三类的样式麻烦把把关，特别是发言者头像的灰度", { mention: { agentId: reviewerId, sessionId: `seed-${reviewerId}`, via: "new" } }],
    [10, "agent", reviewerId, "看过了。系统行降级为居中小字条、发言行复用气泡与卡片，形状区分够清楚；我补了两条深色模式下的对比建议。", {
      blocks: [
        { type: "thinking", text: "对照 frontend 2.30 的方向条款逐行看三类呈现" },
        { type: "toolCall", name: "grep", arguments: { pattern: "bg-hover", path: "frontend/src/views" }, result: "8 处命中，全部走 token。", durationMs: 300 },
        { type: "toolCall", name: "read", arguments: { path: "frontend/src/views/Message.tsx" }, result: "复用点确认：气泡、md、过程折叠都在。", durationMs: 800 },
        { type: "text", text: "看过了。系统行降级为居中小字条、发言行复用气泡与卡片，形状区分够清楚；我补了两条深色模式下的对比建议。" },
      ],
    }],
    [12, "system", reviewerId, "[Reviewer 完成了 task 0002：时间线三类视觉可分，未新增色相]"],
    [15, "system", coderId, "[Coder 的回执：缺陷修复已提交，测试 4/4 绿，重启复验通过]"],
    [18, "system", userId, "[Frontend Developer 发起了 delegate：2 个子任务 → Coder、Reviewer]"],
    [21, "system", coderId, "[Coder 完成了 delegate 子任务 1：成员条组件与运行状态接入]"],
    [23, "system", reviewerId, "[Reviewer 完成了 delegate 子任务 2：发言者标注的对比度核对]"],
    [25, "system", userId, "[delegate 汇合：2/2 完成，0 失败]"],
    [28, "user", userId, "成员展示这条主因解决了，接下来我截图给大家看"],
    [31, "user", userId, "补充：@Coder 把派发行的文案也统一成方括号事实行，跟完成行一族", { mention: { agentId: coderId, sessionId: `seed-${coderId}`, via: "reuse" } }],
    [33, "agent", coderId, "统一了：派发/汇合都是居中小字条，视觉与完成行同族。", {
      blocks: coderProcess("read", { path: "frontend/src/views/room-system-line.tsx" }, "确认系统行的呈现形状", "统一了：派发/汇合都是居中小字条，视觉与完成行同族。"),
    }],
    [35, "system", coderId, "[Coder 完成了 task 0004：派发行文案统一为方括号事实行]"],
  ];
  return rows.map(([offset, authorKind, authorId, body, extra], index) => ({
    id: `seed-${String(index + 1).padStart(2, "0")}`,
    at: t(offset),
    authorKind,
    authorId,
    body,
    ...(extra !== undefined ? extra : {}),
  }));
}

async function main() {
  if (process.argv.includes("--clean")) { await clean(); return; }

  // 后端必须活着（建房走真端点；顺带验证缺陷 1 的修复链路）
  const health = await fetch(`${API_URL}/api/agents`).catch(() => undefined);
  if (health === undefined || !health.ok) {
    throw new Error(`dev 后端不可达（${API_URL}）——先起实例（dev-port claim → supervisor）`);
  }

  const userId = await userIdOf();
  const hostId = await ensureAgent("Life Agent");
  const coderId = await ensureAgent("Coder");
  const reviewerId = await ensureAgent("Reviewer");

  // 幂等：同标题演示房先删再建（重跑不累积）
  await clean();

  // 建房走真端点：root session 随建房落盘（缺陷 1 修复的真机验证点）
  const created = await json(await fetch(`${API_URL}/api/agents/${hostId}/projects/workspace/rooms`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: ROOM_TITLE, members: [coderId, reviewerId] }),
  }));
  const room = created.room;
  console.log(`演示房已建：${room.id}（root=${room.root.agentId}/${room.root.sessionId}）`);

  // root session 文件必须已存在（缺陷 1 修复的直接判据）
  const sessionsDir = join(home, "agents", room.root.agentId, "projects", "workspace", "sessions");
  const sessionFile = (await readdir(sessionsDir).catch(() => []))
    .find((name) => name.endsWith(`_${room.root.sessionId}.jsonl`));
  if (sessionFile === undefined) throw new Error("root session 未落盘——缺陷 1 修复未生效（这是缺陷，不是 seed 问题）");
  console.log(`root session 已落盘：${sessionFile}`);

  // 场景行直写 messages.jsonl（appendRoomMessage 的落盘格式；不 POST——@ 投递会调真模型）
  const dir = join(roomsDir, room.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lines = sceneLines(userId, coderId, reviewerId, room.root.sessionId);
  await appendFile(join(dir, "messages.jsonl"),
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });

  const counts = {
    user: lines.filter((l) => l.authorKind === "user").length,
    agent: lines.filter((l) => l.authorKind === "agent").length,
    system: lines.filter((l) => l.authorKind === "system").length,
    mention: lines.filter((l) => l.mention !== undefined).length,
  };
  console.log(`场景行 ${lines.length} 条：user=${counts.user} agent=${counts.agent} system=${counts.system}（含 @ ${counts.mention} 条）`);
  console.log(`完成。前端打开 http://localhost:5181 → 左列 Life Agent → workspace → 「${ROOM_TITLE}」`);
}

await main();
