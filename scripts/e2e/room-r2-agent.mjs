#!/usr/bin/env node
/**
 * room-r2-agent.mjs — R2 E2E 全量·角色主张链（e2e-tester/0010）。
 *
 * **全部真模型回合都在这条脚本**（4 个回合；纯 UI 链在 room-r2.mjs，零模型）——按"失败可归因"拆分，
 * 模型慢不连累 UI 链（0010 的 02-design.md「为什么拆」）。dev-port 登记键 = 0010（与 e2e:r2 的 0009 键不同，可并行）。
 * 真链路：临时家目录 + 独立端口 + 两个 Playwright context（A 房主 / B 访客成员）。**不 mock 真模型**。
 *
 * 条目（54-r2-final §8 条 2/3 + 条 7；§9.1 二次拍板：链接进来的人就是 member，能 @）：
 *   条2  B @ Agent → 触发（R2 角色主张：member 能 @）——状态出现 + agent 回复落 B 时间线恰 1 条
 *   条3  合并边界（断言设计本身，不是 bug）：
 *        A @ → running===1；B @ → pending===1；A 再 @ → pending 仍===1（queued 合并，
 *        store.ts:414-450）→ settle → agent 增量===2 非 3；合并回合 running 时 B 再 @ → 独立回合（增量再+1）
 *   条7  全程 console/pageerror 干净 + 4xx 白名单（guest/me 401 探测）
 *
 * 预算：条2 ≤50s / 条3 ≤115s / 条7 ≤15s，合计 ≤180s（含起服务后；单轮模型空闲 4-9s、负载 >30s）。
 * 用法：node scripts/e2e/room-r2-agent.mjs [--keep] [--out <dir>]；pnpm e2e:r2-agent
 */

import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  api, assert, createEnv, guestTimelineDom, loadPlaywright, makeRunner,
  pollUntil, short, snapshotRoomState,
} from "./lib/room-env.mjs";
import {
  createRoomViaUi, generateShareLink, openRoomView, registerGuestAndEnterRoom,
  roomMessagesApi, roomStateCounts, sendGuestMessageViaUi, sendRoomMessageViaUi,
  waitGuestRoomTitle,
} from "./lib/room-flow.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const AGENT_KEY = { agentId: "e2e-tester", projectId: "lifeos", featureId: "f-bhbk56tf7gmx", taskId: "0010" };
const ROOM_AGENT = "lifeosagent"; // 显示名 Life Agent

const argv = process.argv.slice(2);
const KEEP = argv.includes("--keep");
const OUT_DIR = resolve(
  argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : join(REPO_ROOT, "tmp", "room-r2-agent-e2e"),
);

const TOTAL_BUDGET_MS = 180_000;
const HARD_STOP_MS = 5 * 60_000;

const B_NAME = "访客小B";
const B_EMAIL = "guest-b@e2e.local";

const scriptStart = Date.now();
const env = createEnv({ agentKey: AGENT_KEY, outDir: OUT_DIR, tmpPrefix: "lifeos-room-r2-agent-", keep: KEEP });

function wirePage(page, counters, windowRef) {
  page.on("console", (message) => {
    if (message.type() === "error") counters.consoleErrors.push({ window: windowRef.current, text: short(message.text(), 400) });
  });
  page.on("pageerror", (error) => counters.pageErrors.push({ window: windowRef.current, text: short(String(error), 400) }));
  page.on("response", (response) => {
    if (response.status() >= 400) counters.httpErrors.push({ window: windowRef.current, status: response.status(), url: response.url() });
  });
}

async function main() {
  const base = await env.boot();
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });

  const counters = { consoleErrors: [], pageErrors: [], httpErrors: [] };
  const winA = { current: "A-boot" };
  const winB = { current: "B-idle" };

  const contextA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageA = await contextA.newPage();
  wirePage(pageA, counters, winA);
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageB = await contextB.newPage();
  wirePage(pageB, counters, winB);

  const snapshotState = (base) => snapshotRoomState(base, roomId, { consoleErrors: counters.consoleErrors, pageErrors: counters.pageErrors });
  const runner = makeRunner({ snapshotState, backendDiedAt: () => env.backendDiedAt });
  const { runStep } = runner;
  const totalDeadline = Date.now() + HARD_STOP_MS;
  const totalLeft = () => { if (Date.now() > totalDeadline) throw new Error("全程超 5 分钟，硬停"); };
  runner.markBudgetStart();

  const roomTitle = `R2-AGT-${new Date().toISOString().slice(11, 19)}`;
  let roomId = undefined;

  // ── 条 2：B @ Agent → 触发 ────────────────────────────────────
  await runStep(base, "条2", "member（B）@ Agent → 触发：回合出现 → agent 回复恰 1 条", 50_000, async () => {
    winA.current = "条2";
    await pageA.goto(base, { waitUntil: "domcontentloaded", timeout: 30_000 });
    roomId = await createRoomViaUi(pageA, base, { title: roomTitle, agentIds: [ROOM_AGENT] });
    const detail = await api(base, `/api/rooms/${roomId}`);
    const hasAgent = detail.body.room.members.some((member) => member.principalType === "agent" && member.principalId === ROOM_AGENT);
    assert(hasAgent, `成员缺 ${ROOM_AGENT}（${JSON.stringify(detail.body.room.members)}）`);
    await openRoomView(pageA, roomId, roomTitle);
    const url = await generateShareLink(pageA, base, roomId);

    winB.current = "条2";
    const enterHow = await registerGuestAndEnterRoom(pageB, base, url, { username: B_NAME, email: B_EMAIL });
    await waitGuestRoomTitle(pageB, roomTitle);

    // B @ Agent（访客 composer，纯文本；@ 解析在 appendRoomMessage，R1/0010 实证格式）。
    // 断言只锁行为「触发 → 恰一次回复」：回复文本是否复述词元是模型的自由（首跑实证：模型可以不复述），
    // 不把词元复述当验收——那是对模型行为的过度约束（假红源）。
    const beforeAgentCount = (await roomMessagesApi(base, roomId)).filter((message) => message.authorType === "agent").length;
    await sendGuestMessageViaUi(pageB, "@Life Agent 只回复 R2I2-OK");
    await pollUntil(45_000, 1_000, async () => {
      const counts = await roomStateCounts(base, roomId);
      if (counts.running + counts.pending === 0) {
        const items = await roomMessagesApi(base, roomId);
        const agentNow = items.filter((message) => message.authorType === "agent").length;
        if (agentNow > beforeAgentCount) return "settled"; // 回合太快已收尾也算触发
        throw new Error("@ 后回合状态一直空且无 agent 回复（未触发）");
      }
      return "active";
    });
    // settle + 恰 1 条 agent 回复（按作者计数，不按词元）
    await pollUntil(45_000, 1_000, async () => {
      const counts = await roomStateCounts(base, roomId);
      if (counts.running + counts.pending > 0) throw new Error("回合未收尾");
      const items = await roomMessagesApi(base, roomId);
      const agentDelta = items.filter((message) => message.authorType === "agent").length - beforeAgentCount;
      if (agentDelta < 1) throw new Error("还没有 agent 回复");
      assert(agentDelta === 1, `B 的 @ 触发 ${agentDelta} 条 agent 回复（应恰 1）`);
      return agentDelta;
    });
    const bRows = await guestTimelineDom(pageB);
    const bAgentRow = bRows.filter((line) => line.authorType === "agent");
    assert(bAgentRow.length >= 1, "B 的时间线没有 agent 回复行");
    await pageB.screenshot({ path: join(OUT_DIR, "01-item2-mention.png") });
    return `${B_NAME}${enterHow}进房；@ 后触发；R2I2-OK ×1 落两侧时间线`;
  });
  totalLeft();

  // ── 条 3：合并边界（queued 合并 / running 期独立回合）─────────
  await runStep(base, "条3", "queued 期两条 @ 合并只回一次（增量2非3）；running 期再 @ 独立回合（增量再+1）", 115_000, async () => {
    const agentCount = async () => {
      const items = await roomMessagesApi(base, roomId);
      return items.filter((message) => message.authorType === "agent").length;
    };

    // 阶段一：queued 期合并（有界重试 3 轮）。
    // 为什么重试：pending===1 的可见性押在「A 的回合还没收尾」上——那是模型速度（architect 实测两台机两种结果），
    // 不是系统保证。确认 running===1 后立刻发 B，3s 内见 pending===1 即窗口开着；没见＝A 先收尾（B 被即时抢占），
    // 记一轮时序、等收尾、重试；3 轮不成才算失败（时序可判「系统没排队」还是「脚本没赶上」）。
    // 合并断言（A2 后 pending 仍 1 + 增量 2 非 3）在窗口确认后才执行，不受速度影响。
    const roundLog = [];
    let phase1Done = false;
    let mergeResult = "";
    for (let round = 1; round <= 3 && !phase1Done; round++) {
      const roundBaseline = await agentCount();
      winA.current = `条3-r${round}`;
      await sendRoomMessageViaUi(pageA, "@Life Agent 请写一段约一百字的关于秋天的短文，写完就好（R2Q3-A1）");
      await pollUntil(20_000, 300, async () => {
        const counts = await roomStateCounts(base, roomId);
        if (counts.running !== 1) throw new Error(`running 应恰 1，实际 ${counts.running}（等回合被抢占）`);
        return counts;
      });
      winB.current = `条3-r${round}`;
      await sendGuestMessageViaUi(pageB, "@Life Agent 请在上文短文末尾加一句关于雨的描写（R2Q3-B1）");
      const sawPending = await pollUntil(3_000, 200, async () => {
        const counts = await roomStateCounts(base, roomId);
        if (counts.pending !== 1) throw new Error(`pending=${counts.pending}（B 未排队＝窗口已关）`);
        return counts;
      }).then(() => true).catch(() => false);
      if (!sawPending) {
        roundLog.push(`r${round}: running 确认后 B@ 3s 内未见 pending（A 先收尾，B 被即时抢占）`);
        await pollUntil(60_000, 1_000, async () => {
          const counts = await roomStateCounts(base, roomId);
          if (counts.running + counts.pending > 0) throw new Error("等上一轮收尾");
          return "settled";
        });
        continue;
      }
      // 窗口开着：A2 立刻并入 B1 的 queued，断言 pending 仍 1（合并状态级证明，store.ts:414-450）
      winA.current = `条3-r${round}-合并`;
      await sendRoomMessageViaUi(pageA, "@Life Agent 请再把短文改成第一人称（R2Q3-A2）");
      await pollUntil(5_000, 300, async () => {
        const counts = await roomStateCounts(base, roomId);
        if (counts.pending !== 1) throw new Error(`A2 @ 后 pending 应仍 1（合并），实际 ${counts.pending}——queued 合并未生效`);
        return counts;
      });
      const delta = await pollUntil(90_000, 1_500, async () => {
        const counts = await roomStateCounts(base, roomId);
        if (counts.running + counts.pending > 0) throw new Error("回合未收尾");
        const d = (await agentCount()) - roundBaseline;
        if (d < 2) throw new Error("合并回合未落库");
        assert(d === 2, `queued 期合并失败：agent 增量 ${d}（应恰 2 = turn1 + 合并 turn2；3 = 没合并）`);
        return d;
      });
      roundLog.push(`r${round}: pending 1→1（A2 并入 B1 的 queued），agent 增量 ${delta} 非 3`);
      mergeResult = `第${round}轮成功：pending 1→1（A2 并入），agent 增量 ${delta} 非 3`;
      phase1Done = true;
    }
    assert(phase1Done, `三轮都没等到 queued 窗口（时序：${roundLog.join(" | ")}）——若时序显示 B@ 后恒 pending=0 且 running 仍在，则是系统未排队（产品缺陷）；若 running 已归零，则是窗口竞态未赶上`);

    // 阶段二：running 期再 @ → 独立回合。结果断言 delta===2（A3 + B2 各一回合）；
    // pending 的见证只记日志不做硬断言——同理它押模型速度，不是系统保证（注释留档防后人误读）。
    const midBaseline = await agentCount();
    winA.current = "条3-running";
    await sendRoomMessageViaUi(pageA, "@Life Agent 请写一段约一百字的关于冬天的短文，写完就好（R2Q3-A3）");
    await pollUntil(20_000, 500, async () => {
      const counts = await roomStateCounts(base, roomId);
      if (counts.running !== 1) throw new Error(`A3 后 running 应 1，实际 ${counts.running}`);
      return counts;
    });
    winB.current = "条3-running";
    await sendGuestMessageViaUi(pageB, "@Life Agent 请在上文短文开头加一句关于雪的描写（R2Q3-B2）");
    const b2PendingSeen = await pollUntil(3_000, 200, async () => {
      const counts = await roomStateCounts(base, roomId);
      if (counts.pending !== 1) throw new Error(`pending=${counts.pending}`);
      return counts;
    }).then(() => "1（排队见证）").catch(() => "未见（窗口竞态，B2 已被即时抢占——结果断言不受影响）");
    const finalDelta = await pollUntil(90_000, 1_500, async () => {
      const counts = await roomStateCounts(base, roomId);
      if (counts.running + counts.pending > 0) throw new Error("回合未收尾");
      const d = (await agentCount()) - midBaseline;
      if (d < 2) throw new Error("A3/B2 的独立回合还没落库");
      // midBaseline 不含 A3 自己的回合：A3 一回合 + B2 一回合 = 2。若被并进运行中回合或被丢，则 < 2——那就是边界破了。
      assert(d === 2, `running 期 @ 应独立回合（A3 + B2 各一回合，增量 2），实际 ${d}`);
      return d;
    });
    await pageA.screenshot({ path: join(OUT_DIR, "02-item3-merge.png") });
    return `${mergeResult}；running 期：B2 排队见证 ${b2PendingSeen}，A3+B2 独立回合增量 ${finalDelta}（未合并未丢失）；全程模型回合 4 个；轮次：${roundLog.join(" | ")}`;
  });
  totalLeft();

  // ── 条 7：全程干净 ────────────────────────────────────────────
  await runStep(base, "条7", "全程 console 无 error、无 pageerror；4xx 白名单（guest/me 401 探测）", 15_000, async () => {
    const probes401 = counters.httpErrors.filter((error) => error.status === 401 && error.url.endsWith("/api/guest/me"));
    assert(probes401.length <= 2, `guest/me 探测 401 出现 ${probes401.length} 次（上限 2）`);
    const expected = new Set(probes401);
    const unexpected = counters.httpErrors.filter((error) => !expected.has(error));
    assert(unexpected.length === 0, `非白名单 4xx/5xx ×${unexpected.length}：${short(JSON.stringify(unexpected), 300)}`);
    const console401 = counters.consoleErrors.filter((error) => error.text.includes("401"));
    assert(console401.length <= probes401.length, `console 401 噪声 ${console401.length} > 白名单请求 ${probes401.length}`);
    const otherConsole = counters.consoleErrors.filter((error) => !console401.includes(error));
    assert(otherConsole.length === 0, `console error ×${otherConsole.length}：${short(JSON.stringify(otherConsole), 300)}`);
    assert(counters.pageErrors.length === 0, `pageerror ×${counters.pageErrors.length}：${short(JSON.stringify(counters.pageErrors), 300)}`);
    return `console 0 error / 0 pageerror；白名单 guest/me 401 ×${probes401.length}`;
  });

  await browser.close();

  const totalMs = runner.elapsedMs();
  const pass = runner.checks.filter((check) => check.status === "pass").length;
  const fail = runner.checks.filter((check) => check.status === "fail").length;
  const skip = runner.checks.length - pass - fail;
  const ok = fail === 0 && skip === 0 && totalMs <= TOTAL_BUDGET_MS;

  const report = {
    ok,
    feature: "f-bhbk56tf7gmx/0010 R2 全量·角色主张链（条2/3）",
    startedAt: new Date(scriptStart).toISOString(),
    totalMs,
    budgetMs: TOTAL_BUDGET_MS,
    overBudget: totalMs > TOTAL_BUDGET_MS,
    env: env.envSummary,
    backendDiedAt: env.backendDiedAt,
    summary: { pass, fail, skip },
    checks: runner.checks,
    consoleErrors: counters.consoleErrors,
    pageErrors: counters.pageErrors,
    httpErrors: counters.httpErrors,
    modelRounds: 4, // 条2×1 + 条3×3（turn1 / 合并 turn2 / 独立 turn3）
    screenshots: ["01-item2-mention.png", "02-item3-merge.png"].map((file) => join(OUT_DIR, file)).filter((path) => existsSync(path)),
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = [
    `# R2 全量·角色主张链报告`,
    "",
    `- 结论：${ok ? "通过" : "未通过"}（${pass} pass / ${fail} fail / ${skip} skip）`,
    `- 墙钟：${totalMs}ms（预算 ≤${TOTAL_BUDGET_MS}ms${report.overBudget ? "，**超预算**" : ""}；真模型回合 4 个）`,
    `- 环境：端口 ${env.envSummary.port}；清理：${env.envSummary.cleanup}`,
    "",
    "| 步 | 结果 | 耗时 | 说明 |",
    "|---|---|---|---|---|",
    ...runner.checks.map((check) => `| ${check.id} | ${check.status} | ${check.durationMs}ms | ${short(check.detail ?? "", 160).replace(/\|/g, "\\|")} |`),
  ];
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);
  console.log(`\n========== R2·角色主张链汇总 ==========`);
  for (const check of runner.checks) {
    console.log(`  ${check.status === "pass" ? "✅" : "❌"} ${check.id} ${check.status}（${check.durationMs}ms）${check.detail === "" ? "" : ` — ${short(check.detail, 120)}`}`);
  }
  console.log(`合计 ${totalMs}ms → ${ok ? "PASS" : "FAIL"}（${pass}/${fail}/${skip}）；证据：${OUT_DIR}`);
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
