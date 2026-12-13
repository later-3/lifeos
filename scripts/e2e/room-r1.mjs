#!/usr/bin/env node
/**
 * room-r1.mjs — R1·E1 房间端到端（e2e-tester/0008，任务书 48）。
 *
 * 真链路验收：临时家目录 + 独立端口（dev-port 登记）+ 真模型。**不 mock**。
 * 对象分支：本仓（dev/architect/lifeos/f-bhbk56tf7gmx/0006，B1–B8 + F1–F3）。
 *
 * 七步（每步有断言）：
 *   1 建房（拉 lifeosagent）      → 房间出现在 UI 列表（F1）；成员含 owner + agent
 *   2 连发 3 条无 @               → 3 条都在时间线；等 15s 仍无 agent 回复、state 空转
 *   3 @Life Agent 只回复 E1-OK    → E1-OK 出现且只出现一次；作者是 Life Agent
 *   4 再 @ 只回复 E1-OK2          → 回复出现；agent 会话文件数不增加（复用会话）
 *   5 刷新页面                    → 历史完整条数不变、E1-OK 不重复、无 4xx/5xx
 *   6 会话页连发 4 条（1 条先跑）  → 只起 2 轮回复（排队 3 条合并成 1 轮，B3 一次吃完）
 *   7 全程                        → console 无 error、无 pageerror
 *
 * 说明（与任务书的偏差，均为真模型约束，报告里如实标注）：
 *   - F2/F3 已合入（d78e7a2）：--ui 分支走房间视图（点行进视图/房间输入框发 @/mention 芯片/刷新重开视图）；
 *     默认模式动作走 HTTP API（owner=loopback 匿名），UI 断言落在 F1 房间列表行；
 *   - 真模型单轮实测 4–9 s（空闲）/ >30 s（有并发负载；同一份代码空闲复跑全绿，非产品回归）。
 *     故含真模型回合的单步上限按 p-最坏给：步骤 3/4 各 60 s（一个回合），步骤 6 75 s（两个串行回合）；
 *     **总脚本预算仍 180 s 不变**（典型 ~50 s；极端负载下可能超，报告如实标 overBudget，不隐藏）。
 *
 * 环境三件（2026-12-14 · 0009 抽到 scripts/e2e/lib/room-env.mjs 唯一实现，本脚本只传登记键 0008）：
 *   claim 端口（scripts/dev-port）→ mktemp 临时家目录（src/install.ts 安装）→ 起 scripts/dev-supervisor。
 * 收尾（除非 --keep）：停进程组、等端口释放、release 登记、删临时家目录。
 *
 * 预算：七步合计 ≤180s（不含起服务）；单步默认 30s；全程硬停 5 分钟。
 * 用法：node scripts/e2e/room-r1.mjs [--ui] [--keep] [--out <dir>]
 *   pnpm e2e:room          # API 模式（F1 列表 UI + 房间动作走 API）
 *   pnpm e2e:room -- --ui  # UI 模式：F2 已合入（d78e7a2）——建房后点房间行进房间视图，
 *                          # @ 在房间输入框发、回复在房间时间线看（含 mention 芯片断言）、
 *                          # 刷新后在房间视图里验证仍在且不重复；步骤 2/4 附加时间线实时断言
 */

import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { api, assert, createEnv, loadPlaywright, makeRunner, pollUntil, roomTimelineDom, short, snapshotRoomState } from "./lib/room-env.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const AGENT_KEY = { agentId: "e2e-tester", projectId: "lifeos", featureId: "f-bhbk56tf7gmx", taskId: "0008" };
const ROOM_AGENT = "lifeosagent"; // 显示名 Life Agent（.lifeos/agents/lifeosagent/agent.json）

const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
const UI_MODE = argv.includes("--ui"); // F2（房间视图）路径：步骤 1/3/5 走 UI，2/4 加时间线实时断言
const OUT_DIR = resolve(
  argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : join(REPO_ROOT, "tmp", "room-r1-e2e"),
);

const TOTAL_BUDGET_MS = 180_000; // 七步合计（不含起服务与安装）；超预算如实标 overBudget，不隐藏
const HARD_STOP_MS = 5 * 60_000; // 全程硬停（含起服务）
const STEP_BUDGET_MS = 30_000; // 单步默认（无真模型回合的步骤）
const REPLY_STEP_BUDGET_MS = 60_000; // 步骤 3/4：含一个真模型回合——单轮实测 4–9s（空闲）/ >30s（并发负载），按 p-最坏给
const QUEUE_STEP_BUDGET_MS = 75_000; // 步骤 6：两个串行真模型回合
const SILENT_WAIT_MS = 15_000; // 步骤 2 的任务书固定静默窗
const REPLY_TIMEOUT_MS = 55_000; // @ 回复轮询上限（略低于含回合步骤的预算，让轮询自己的报错先浮出来）

const scriptStart = Date.now();

const env = createEnv({ agentKey: AGENT_KEY, outDir: OUT_DIR, tmpPrefix: "lifeos-room-r1-", keep: KEEP });

/**
 * 会话数：临时家目录下 agents/<a>/projects/<p>/sessions 里的 *.jsonl，按**会话 uuid**去重计数
 * （同一会话可能因重定向出现两个时间戳前缀的文件，按文件数会虚高——实测家目录里有先例）。
 */
function countSessions(home) {
  const uuids = new Set();
  const agentsDir = join(home, "agents");
  if (!existsSync(agentsDir)) return 0;
  for (const agent of readdirSync(agentsDir)) {
    const projectsDir = join(agentsDir, agent, "projects");
    if (!existsSync(projectsDir)) continue;
    for (const project of readdirSync(projectsDir)) {
      const sessionsDir = join(projectsDir, project, "sessions");
      if (!existsSync(sessionsDir)) continue;
      for (const file of readdirSync(sessionsDir)) {
        const match = file.match(/^[0-9TZ-]+_(.+)\.jsonl$/);
        if (match) uuids.add(match[1]);
      }
    }
  }
  return uuids.size;
}

// 房间时间线 DOM 提取（roomTimelineDom）已抽到 lib/room-env.mjs，r2 共用。

async function main() {
  const base = await env.boot();
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = []; // {window, status, url}
  let currentWindow = "boot";
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push({ window: currentWindow, text: short(message.text(), 400) });
  });
  page.on("pageerror", (error) => pageErrors.push({ window: currentWindow, text: short(String(error), 400) }));
  page.on("response", (response) => {
    if (response.status() >= 400) httpErrors.push({ window: currentWindow, status: response.status(), url: response.url() });
  });

  const snapshotState = (base) => snapshotRoomState(base, roomId, { consoleErrors, pageErrors });
  const runner = makeRunner({ snapshotState, backendDiedAt: () => env.backendDiedAt });
  const { runStep } = runner;

  const totalDeadline = Date.now() + HARD_STOP_MS;
  const totalLeft = () => {
    if (Date.now() > totalDeadline) throw new Error("全程超 5 分钟，硬停");
  };
  runner.markBudgetStart();

  const roomTitle = `E1-R1-${new Date().toISOString().slice(11, 19)}`;
  let roomId = undefined;
  let firstMentionDone = false; // 步骤 3 是否成功发出首条 @（决定步骤 4 会话数断言的预期：复用不变 vs 首建 +1）

  async function roomMessages(base) {
    const response = await api(base, `/api/rooms/${roomId}/messages`);
    assert(response.status === 200, `GET /messages → ${response.status}`);
    return response.body.items;
  }
  async function roomState(base) {
    const response = await api(base, `/api/rooms/${roomId}/state`);
    assert(response.status === 200, `GET /state → ${response.status}`);
    return response.body.state;
  }
  /** 回合收尾：running/pending 都空（回复已落库只是下限，收尾才是稳定态）。 */
  async function waitTurnSettled(base) {
    return pollUntil(REPLY_TIMEOUT_MS, 1_500, async () => {
      const messages = await roomMessages(base);
      const state = await roomState(base);
      if (state.running.length > 0 || state.pending.length > 0) throw new Error("回合未收尾");
      return { messages, state };
    });
  }

  // ── 步骤 1：建房 ───────────────────────────────────────────────
  await runStep(base, 1, "建房（拉 1 个 Agent）→ UI 列表出现该房间；成员含 owner+agent", STEP_BUDGET_MS, async () => {
    const created = await api(base, "/api/rooms", { method: "POST", body: { title: roomTitle, agentIds: [ROOM_AGENT] } });
    assert(created.status === 201, `POST /api/rooms → ${created.status}（${short(created.body, 200)}）`);
    roomId = created.body.room.id;

    currentWindow = "step1";
    await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const entry = page.locator('[data-testid="rooms-entry"]');
    await entry.waitFor({ state: "visible", timeout: 20_000 });
    await entry.click();
    const row = page.locator(`[data-testid="room-row-${roomId}"]`);
    await row.waitFor({ state: "visible", timeout: 20_000 });
    let uiDetail = "";
    if (UI_MODE) {
      // F2：点房间行进房间视图（portal 覆盖聊天列）；标题与成员条来自 F2 的取数
      await row.click();
      await page.locator('[data-testid="room-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await pollUntil(10_000, 500, async () => {
        const title = (await page.locator('[data-testid="room-title"]').innerText().catch(() => "")).trim();
        if (title !== roomTitle) throw new Error(`房间视图标题「${title}」≠「${roomTitle}」`);
        return title;
      });
      await page.locator('[data-testid="room-member-lifeosagent"]').waitFor({ state: "visible", timeout: 10_000 });
      uiDetail = "；已点行进房间视图（room-view/标题/成员条含 lifeosagent）";
    }

    const detail = await api(base, `/api/rooms/${roomId}`);
    assert(detail.status === 200, `GET /api/rooms/${roomId} → ${detail.status}`);
    const members = detail.body.room.members;
    const hasUser = members.some((member) => member.principalType === "user" && member.role === "owner");
    const hasAgent = members.some((member) => member.principalType === "agent" && member.principalId === ROOM_AGENT);
    assert(hasUser, `成员缺 owner（${JSON.stringify(members)}）`);
    assert(hasAgent, `成员缺 ${ROOM_AGENT}（${JSON.stringify(members)}）`);

    await page.screenshot({ path: join(OUT_DIR, "01-create-room.png") });
    return `房间 ${roomId}；成员 ${members.length}（owner+agent）；UI 行可见${uiDetail}`;
  });
  totalLeft();

  // ── 步骤 2：3 条无 @，静默 ────────────────────────────────────
  await runStep(base, 2, "连发 3 条无 @ → 都在时间线；等 15s 零回复、state 空转", 30_000, async () => {
    const texts = ["普通消息一（无 @）", "普通消息二（无 @）", "普通消息三（无 @）"];
    for (const [index, text] of texts.entries()) {
      const sent = await api(base, `/api/rooms/${roomId}/messages`, { method: "POST", body: { text } });
      assert(sent.status === 201, `发第 ${index + 1} 条 → ${sent.status}（${short(sent.body, 200)}）`);
    }
    const listed = await roomMessages(base);
    assert(listed.length === 3, `时间线应恰 3 条，实际 ${listed.length}`);
    assert(listed.every((message) => message.authorType === "user"), "时间线出现了非 user 消息");

    await sleep(SILENT_WAIT_MS); // 任务书固定静默窗
    const after = await roomMessages(base);
    const agentMessages = after.filter((message) => message.authorType === "agent");
    assert(agentMessages.length === 0, `15s 内出现 ${agentMessages.length} 条 agent 回复（应为 0）`);
    const state = await roomState(base);
    assert(state.running.length === 0 && state.pending.length === 0, `state 不空转：running=${state.running.length} pending=${state.pending.length}`);

    currentWindow = "step2";
    const row = page.locator(`[data-testid="room-row-${roomId}"]`);
    await row.waitFor({ state: "visible", timeout: 10_000 });
    let silentDetail = "";
    if (UI_MODE && (await page.locator('[data-testid="room-view"]').count()) > 0) {
      // F2 实时：房间视图开着，3 条 user 消息应已出现在房间时间线（room_message 事件，不新开轮询）
      await pollUntil(8_000, 400, async () => {
        const rows = await roomTimelineDom(page);
        if (rows.length < 3) throw new Error(`房间时间线只渲染 ${rows.length}/3（room_message 实时未到）`);
        if (!rows.every((line) => line.authorType === "user")) throw new Error("时间线出现非 user 行");
        return rows.length;
      });
      silentDetail = "；房间时间线实时渲染 3 条 user 消息";
    }
    await page.screenshot({ path: join(OUT_DIR, "02-silent.png") });
    return `3 条 user 消息在时间线；15s 后 agent 回复 0、running/pending 空${silentDetail}`;
  });
  totalLeft();

  // ── 步骤 3：@ 触发 ────────────────────────────────────────────
  await runStep(base, 3, UI_MODE
    ? "房间输入框 @Life Agent 只回复 E1-UI-OK → 时间线回复恰一次 + mention 芯片"
    : "@Life Agent 只回复 E1-OK → 只出现一次，作者是 Life Agent", REPLY_STEP_BUDGET_MS, async () => {
    let seqOfMention;
    if (UI_MODE) {
      // F2 路径：在房间输入框里发 @ 消息，回复直接在房间时间线里看。
      // 房间视图开着时会话 composer 仍在 DOM（portal 覆盖而非卸载），必须限定在 room-view 内取输入框
      const composer = page.locator('[data-testid="room-view"] [data-testid="composer"] textarea');
      await composer.waitFor({ state: "visible", timeout: 10_000 });
      await composer.fill("@Life Agent 只回复 E1-UI-OK");
      await composer.press("Enter");
      const reply = await pollUntil(REPLY_TIMEOUT_MS, 1_000, async () => {
        const rows = await roomTimelineDom(page);
        const hits = rows.filter((line) => line.authorType === "agent" && /\bE1-UI-OK\b/.test(line.text));
        if (hits.length < 1) throw new Error("房间时间线还没有 agent 回复");
        const state = await roomState(base);
        if (state.running.length > 0 || state.pending.length > 0) throw new Error("回合未收尾");
        return hits;
      });
      assert(reply.length === 1, `E1-UI-OK 在时间线出现 ${reply.length} 次（应恰 1 次）`);
      // mention 芯片（F2 验收：@名字 渲染成 chip）挂在发送那条 user 消息上
      const mentionRow = (await roomTimelineDom(page)).find((line) => line.text.includes("只回复 E1-UI-OK"));
      seqOfMention = mentionRow?.seq;
      const chipText = await page
        .locator(`[data-testid="room-message"][data-seq="${seqOfMention}"] [data-testid="room-mention-chips"]`)
        .first().innerText().catch(() => "");
      assert(chipText.includes("Life Agent"), `mention 芯片未渲染 Life Agent（实际：「${chipText}」）`);
      currentWindow = "step3";
      await page.locator('[data-testid="room-view"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.screenshot({ path: join(OUT_DIR, "03-mention-reply.png") });
      firstMentionDone = true;
      return `房间输入框发送；agent 回复 E1-UI-OK ×1（seq=${reply[0].seq}）；mention 芯片 @Life Agent 已渲染（user 消息 seq=${seqOfMention}）`;
    }
    const sent = await api(base, `/api/rooms/${roomId}/messages`, { method: "POST", body: { text: "@Life Agent 只回复 E1-OK" } });
    assert(sent.status === 201, `发 @ 消息 → ${sent.status}（${short(sent.body, 200)}）`);

    const { messages } = await waitTurnSettled(base);
    const e1ok = messages.filter((message) => message.authorType === "agent" && /\bE1-OK\b/.test(message.text)); // \b：不匹配 E1-OK2；只看 agent 作者（用户自己的 @ 消息也含这个词元）
    assert(e1ok.length === 1, `E1-OK 出现 ${e1ok.length} 次（应恰 1 次）`);
    assert(e1ok[0].authorId === ROOM_AGENT, `回复作者 ${e1ok[0].authorId} ≠ ${ROOM_AGENT}`);

    currentWindow = "step3";
    await page.locator(`[data-testid="room-row-${roomId}"]`).waitFor({ state: "visible", timeout: 10_000 });
    await page.screenshot({ path: join(OUT_DIR, "03-mention-reply.png") });
    firstMentionDone = true;
    return `agent 回复含 E1-OK ×1；作者 ${e1ok[0].authorId}；seq=${e1ok[0].seq}`;
  });
  totalLeft();

  // ── 步骤 4：再 @，会话数不增加 ────────────────────────────────
  await runStep(base, 4, "再 @ 只回复 E1-OK2 → 回复出现；agent 会话数不增加（复用）", REPLY_STEP_BUDGET_MS, async () => {
    const sessionsBefore = countSessions(env.tmpHome);
    const sent = await api(base, `/api/rooms/${roomId}/messages`, { method: "POST", body: { text: "@Life Agent 只回复 E1-OK2" } });
    assert(sent.status === 201, `发第二条 @ → ${sent.status}`);

    const { messages } = await waitTurnSettled(base);
    let reuseDetail = ""; // 提前声明：下方条件分支与尾部 UI 实时断言都要拼它
    const e1ok2 = messages.filter((message) => message.authorType === "agent" && /\bE1-OK2\b/.test(message.text));
    assert(e1ok2.length === 1, `E1-OK2 出现 ${e1ok2.length} 次（应恰 1 次）`);
    const sessionsAfter = countSessions(env.tmpHome);
    if (firstMentionDone) {
      assert(sessionsAfter === sessionsBefore, `会话数 ${sessionsBefore} → ${sessionsAfter}（应不变）`);
    } else {
      // 步骤 3 没成功发出首条 @：本条就是首个 @，会话应 +1（如实说明，不冒充复用断言）
      assert(sessionsAfter === sessionsBefore + 1, `会话数 ${sessionsBefore} → ${sessionsAfter}（步骤 3 未成功，本条是首个 @：应 +1）`);
      reuseDetail += "；⚠ 步骤 3 未成功，本条是首个 @（复用断言未执行）";
    }
    const firstReplyToken = UI_MODE ? "E1-UI-OK" : "E1-OK"; // 首条 @ 回复的词元随模式不同
    const firstReplyStill = messages.filter((message) => message.authorType === "agent" && new RegExp(`\\b${firstReplyToken}\\b`).test(message.text)).length;
    assert(firstReplyStill === 1, `首条 @ 回复（${firstReplyToken}）数变 ${firstReplyStill}（应仍为 1）`);
    if (UI_MODE && (await page.locator('[data-testid="room-view"]').count()) > 0) {
      // F2 实时：API 发的第二条 @ 的回复也应出现在开着的时间线里
      await pollUntil(10_000, 500, async () => {
        const rows = await roomTimelineDom(page);
        if (!rows.some((line) => line.authorType === "agent" && /\bE1-OK2\b/.test(line.text))) {
          throw new Error("E1-OK2 未实时出现在房间时间线");
        }
      });
      reuseDetail = "；E1-OK2 已实时出现在房间时间线";
    }
    return `E1-OK2 ×1；会话数 ${sessionsBefore} → ${sessionsAfter}（复用）${reuseDetail}`;
  });
  totalLeft();

  // ── 步骤 5：刷新 ──────────────────────────────────────────────
  await runStep(base, 5, UI_MODE
    ? "刷新 → 房间视图重开，时间线完整不重复、无 4xx/5xx"
    : "刷新页面 → 历史完整条数不变、E1-OK 不重复、无 4xx/5xx", STEP_BUDGET_MS, async () => {
    const before = await roomMessages(base);
    currentWindow = "reload";
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    const entry = page.locator('[data-testid="rooms-entry"]');
    await entry.waitFor({ state: "visible", timeout: 20_000 });
    await entry.click();
    const row = page.locator(`[data-testid="room-row-${roomId}"]`);
    await row.waitFor({ state: "visible", timeout: 20_000 });
    let reloadDetail = "";
    if (UI_MODE) {
      // F2 路径：刷新后重开房间视图，历史从服务端取，时间线应完整且不重复
      await row.click();
      await page.locator('[data-testid="room-view"]').waitFor({ state: "visible", timeout: 10_000 });
      const rows = await pollUntil(10_000, 500, async () => {
        const timeline = await roomTimelineDom(page);
        if (timeline.length < before.length) throw new Error(`时间线只有 ${timeline.length}/${before.length} 条`);
        return timeline;
      });
      const seqs = rows.map((line) => line.seq);
      assert(new Set(seqs).size === seqs.length, `时间线 seq 重复：${seqs.join(",")}`);
      const e1uiOk = rows.filter((line) => line.authorType === "agent" && /\bE1-UI-OK\b/.test(line.text));
      assert(e1uiOk.length === 1, `E1-UI-OK 刷新后出现 ${e1uiOk.length} 次（应恰 1 次）`);
      const e1ok2 = rows.filter((line) => line.authorType === "agent" && /\bE1-OK2\b/.test(line.text));
      assert(e1ok2.length === 1, `E1-OK2 刷新后出现 ${e1ok2.length} 次（应恰 1 次）`);
      reloadDetail = `；房间视图重开，时间线 ${rows.length} 条（seq 唯一、两条 agent 回复各 1 次）`;
    }

    const after = await roomMessages(base);
    assert(after.length === before.length, `刷新后条数 ${after.length} ≠ 刷新前 ${before.length}`);
    const duplicates = new Map();
    for (const message of after) duplicates.set(message.id, (duplicates.get(message.id) ?? 0) + 1);
    assert([...duplicates.values()].every((count) => count === 1), "刷新后出现重复消息 id");
    const agentReplies = after.filter((message) => message.authorType === "agent");
    if (UI_MODE) {
      assert(agentReplies.length === 2, `agent 回复刷新后 ${agentReplies.length} 条（应 2：E1-UI-OK + E1-OK2）`);
    } else {
      // 0009 修正 stale 断言（基线原有）：API 模式原断言 agentReplies===1，但步骤 4 已断言 E1-OK2 ×1 落库，
      // 房间必有两条 agent 消息 —— 原断言算术上永不可能通过（首跑实测：6/1/0 恰红在这条）。
      // 改为逐词元断言（与 UI 分支同强度）：E1-OK ×1 + E1-OK2 ×1。
      const e1ok5 = after.filter((message) => message.authorType === "agent" && /\bE1-OK\b/.test(message.text));
      const e1ok2b5 = after.filter((message) => message.authorType === "agent" && /\bE1-OK2\b/.test(message.text));
      assert(e1ok5.length === 1 && e1ok2b5.length === 1, `agent 回复刷新后 E1-OK ×${e1ok5.length} / E1-OK2 ×${e1ok2b5.length}（应各 1）`);
    }
    const windowErrors = httpErrors.filter((error) => error.window === "reload");
    assert(windowErrors.length === 0, `刷新窗口出现 ${windowErrors.length} 个 4xx/5xx：${short(JSON.stringify(windowErrors), 200)}`);

    await page.screenshot({ path: join(OUT_DIR, "04-after-reload.png") });
    return `刷新后 ${after.length} 条无重复；刷新窗口 0 个 4xx/5xx${reloadDetail}`;
  });
  totalLeft();

  // ── 步骤 6：会话页排队（B3 一次吃完）──────────────────────────
  await runStep(base, 6, "会话页：1 条先跑 + 跑中连发 3 条 → 只起 2 轮（排队合成一条投递）", QUEUE_STEP_BUDGET_MS, async () => {
    currentWindow = "queue";
    await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 }); // 新载入 = 会话模式（非房间列）
    const composer = page.locator('[data-testid="composer"] textarea');
    await composer.waitFor({ state: "visible", timeout: 20_000 });
    const newSession = page.locator('button[aria-label*="新建会话"]').first();
    if ((await newSession.count()) > 0) await newSession.click().catch(() => {});
    await composer.waitFor({ state: "visible", timeout: 10_000 });
    const turnsAtStart = await page.locator('[data-testid="message-turn"]').count();
    assert(turnsAtStart === 0, `草稿不干净：已有 ${turnsAtStart} 轮历史`);

    // 4 条快速连发：第 1 条起回合，后 3 条落队列 → 回合结束后合并成 1 轮（B3 dispatchPendingAfterTurn）
    // 4 条消息：Q1 用长任务（把第一轮拉到 10–20s），Q2–Q4 在跑动中连发（B3 验收场景：会话跑着时连发 → 一次吃完）
    const texts = [
      "请写一段约一百字的关于秋天的短文，写完就好",
      "排队补充一：请把短文里的季节改成春天（等当前任务结束后一起处理）",
      "排队补充二：请在短文末尾加一句关于雨的描写（等当前任务结束后一起处理）",
      "排队补充三：请把全文改成第一人称（等当前任务结束后一起处理）",
    ];
    // Q1 起回合；等会话真正进入 running（四态，rows API）再连发——否则前一条还在建会话时，后面的 send 会被吞
    await composer.fill(texts[0]);
    await composer.press("Enter");
    const runningSession = await pollUntil(20_000, 1_000, async () => {
      const rows = await api(base, "/api/agents/lifeosagent/sessions");
      if (rows.status !== 200) throw new Error(`GET /sessions → ${rows.status}`);
      const item = (rows.body?.items ?? []).find((row) => row.activity?.state === "running");
      if (item === undefined) throw new Error("还没有 running 态的会话");
      return item;
    });
    const sessionId = runningSession.sessionId ?? runningSession.id;

    // 连发 Q2–Q4：每条发后轮询队列确认受理（人速连发 ≈1–2s/条；机器人 100ms 连发会掉进建会话/起跑窗口被静默丢）
    let queueMaxSeen = 0;
    for (const [index, text] of texts.slice(1).entries()) {
      await composer.fill(text);
      await composer.press("Enter");
      const expected = index + 1;
      await pollUntil(8_000, 400, async () => {
        const queue = await api(base, `/api/agents/lifeosagent/sessions/${sessionId}/queue`).catch(() => undefined);
        const count = queue?.body?.items?.length ?? 0;
        queueMaxSeen = Math.max(queueMaxSeen, count);
        if (count < expected) throw new Error(`队列只认了 ${count}/${expected}`);
        return count;
      });
    }

    // 轮询到上限：等两轮都出现且稳定（连续两次采样都是 2 才算稳），终态用户气泡应 4 条
    let stable = 0;
    const finalTurns = await pollUntil(QUEUE_STEP_BUDGET_MS - 5_000, 2_000, async () => {
      const turns = await page.locator('[data-testid="message-turn"]').count();
      stable = turns === 2 ? stable + 1 : 0;
      if (turns > 2) throw new Error(`轮数超预期：${turns}（排队没合并）`);
      if (stable >= 2) return turns;
      throw new Error(`当前 ${turns} 轮（等第 2 轮收尾并稳定）`);
    }).catch(async (error) => {
      const turns = await page.locator('[data-testid="message-turn"]').count();
      const userBubbles = await page.locator('[data-testid="message"][data-role="user"]').count();
      const queue = await api(base, `/api/agents/lifeosagent/sessions/${sessionId}/queue`).catch(() => undefined);
      const rows = await api(base, "/api/agents/lifeosagent/sessions").catch(() => undefined);
      const states = JSON.stringify((rows?.body?.items ?? []).slice(0, 3).map((row) => row.activity?.state));
      await page.screenshot({ path: join(OUT_DIR, "05-queue-state.png") }).catch(() => {});
      throw new Error(`${error.message}；现场：轮数=${turns} 气泡=${userBubbles} 队列峰值=${queueMaxSeen} 队列现存=${queue?.body?.items?.length ?? "?"} 会话态=${states}`);
    });
    const userBubbles = await page.locator('[data-testid="message"][data-role="user"]').count();
    // B3 拼装（queue-dispatch.ts composeBatchText）：忙时排队的 3 条拼成一条合成消息（【队列合并】头部 + #N 作者条目）投递，
    // 所以终态气泡 = Q1 + 合成消息 = 2 条；三条排队文本都必须在合成气泡里（丢一条都不行）
    assert(userBubbles === 2, `用户消息 ${userBubbles} 条（应 2：Q1 + 队列合并合成消息）`);
    const mergedText = await page.locator('[data-testid="message"][data-role="user"]').last().innerText();
    for (const marker of ["排队补充一", "排队补充二", "排队补充三"]) {
      assert(mergedText.includes(marker), `合成气泡缺「${marker}」（队列丢弃或未投递）`);
    }
    return `running 会话 ${sessionId.slice(0, 8)}…；队列峰值 ${queueMaxSeen}；终态 ${userBubbles} 气泡（含合成消息全部 3 条排队文本）+ ${finalTurns} 轮（排队 3 条一次吃完）`;
  });
  totalLeft();

  // ── 步骤 7：全程 console 干净 ─────────────────────────────────
  await runStep(base, 7, "全程 console 无 error、无 pageerror、无 4xx/5xx", STEP_BUDGET_MS, async () => {
    assert(consoleErrors.length === 0, `console error ×${consoleErrors.length}：${short(JSON.stringify(consoleErrors), 300)}`);
    assert(pageErrors.length === 0, `pageerror ×${pageErrors.length}：${short(JSON.stringify(pageErrors), 300)}`);
    assert(httpErrors.length === 0, `全程 4xx/5xx ×${httpErrors.length}：${short(JSON.stringify(httpErrors), 300)}`);
    return "console 0 error / 0 pageerror / 0 4xx-5xx";
  });

  await browser.close();

  const totalMs = runner.elapsedMs();
  const pass = runner.checks.filter((check) => check.status === "pass").length;
  const fail = runner.checks.filter((check) => check.status === "fail").length;
  const skip = runner.checks.length - pass - fail;
  const ok = fail === 0 && skip === 0 && totalMs <= TOTAL_BUDGET_MS;

  const report = {
    ok,
    feature: "f-bhbk56tf7gmx/0008 R1·E1",
    startedAt: new Date(scriptStart).toISOString(),
    totalMs,
    budgetMs: TOTAL_BUDGET_MS,
    overBudget: totalMs > TOTAL_BUDGET_MS,
    env: env.envSummary,
    backendDiedAt: env.backendDiedAt,
    summary: { pass, fail, skip },
    checks: runner.checks,
    consoleErrors,
    pageErrors,
    httpErrors,
    screenshots: ["01-create-room.png", "02-silent.png", "03-mention-reply.png", "04-after-reload.png", "05-queue-state.png"]
      .map((file) => join(OUT_DIR, file))
      .filter((path) => existsSync(path)),
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);

  const lines = [
    `# R1·E1 房间端到端报告`,
    "",
    `- 结论：${ok ? "通过" : "未通过"}（${pass} pass / ${fail} fail / ${skip} skip）`,
    `- 七步墙钟：${totalMs}ms（预算 ≤${TOTAL_BUDGET_MS}ms${report.overBudget ? "，**超预算**" : ""}；不含起服务/安装）`,
    `- 环境：端口 ${env.envSummary.port}；家目录 ${env.envSummary.home}；清理：${env.envSummary.cleanup}`,
    `- 房间：${roomTitle}（${roomId ?? "未创建"}）`,
    "",
    "| # | 步骤 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|---|",
    ...runner.checks.map((check) => `| ${check.id} | ${check.name} | ${check.status} | ${check.durationMs}ms | ${short(check.detail ?? "", 160).replace(/\|/g, "\\|")} |`),
  ];
  if (httpErrors.length > 0) lines.push("", `- 全程 4xx/5xx：${short(JSON.stringify(httpErrors), 500)}`);
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);

  console.log(`\n========== R1·E1 汇总 ==========`);
  for (const check of runner.checks) {
    console.log(`  ${check.status === "pass" ? "✅" : "❌"} 步骤${check.id} ${check.status}（${check.durationMs}ms）${check.detail === "" ? "" : ` — ${short(check.detail, 120)}`}`);
  }
  console.log(`七步合计 ${totalMs}ms（预算 ${TOTAL_BUDGET_MS}ms）→ ${ok ? "PASS" : "FAIL"}（${pass}/${fail}/${skip}）`);
  console.log(`证据：${OUT_DIR}`);
  return ok ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (error) {
  console.error(`\n[硬停/异常] ${short(String(error?.stack ?? error), 1200)}`);
} finally {
  await env.cleanup();
  process.exit(exitCode);
}
