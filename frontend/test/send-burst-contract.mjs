#!/usr/bin/env node
/**
 * 连发契约（Task 0016 · R2-W0-111）：建会话窗口期的连发不再静默丢弃。
 *
 * ## 为什么存在
 *
 * `App.tsx` 的 `sendText` 原有两处静默 `return`：建会话 POST 在途时（亚秒窗口）的连发被
 * 无提示、无回填地吃掉（`4664` 三条件合并 return）；入队 409 `session_idle` 回落撞
 * `submittingRef` 也被吃掉（`4758`）。E1 的 100ms 机器人连发可复现，R2 多用户放大窗口。
 * 本契约把修复锁成断言：真浏览器 + route 拦截，不真调模型。
 *
 * ## 锁什么
 *
 * 1. 100ms 连发 5 条（无会话态）：`POST /sessions` 恰好 **1** 次（窗口期共享同一次建会话）；
 * 2. message POST 恰好 **5** 次 = 1 新回合 + 4 条 followUp 入队（不丢、不合并、不做第二套前端队列）；
 * 3. followUp **≥ 2**（"队列峰值 ≥2"的前端等价证据：4 条各自发了入队请求且被受理；
 *    服务端真队列与「一次吃完」由 `scripts/e2e/room-r1.mjs` 步骤 6 真模型回归负责）；
 * 4. 回填不覆盖（architect 拍板）：建会话失败 + 窗口期用户又打了字 → 输入框保留手打内容，只 toast；
 * 5. 人速连发无重复提交：两条消息 = 1 个新回合 POST + 1 个 followUp POST。
 *
 * ## 夹具
 *
 * - `POST /sessions`：延迟 600ms 放行（造稳定窗口）；场景 B 切 fail 模式（300ms 后 500）。
 * - `POST .../messages`：统一 fulfill 合成 202——本契约锁**前端提交行为**（发了没有、几次、
 *   什么形状），不锁服务端队列语义。
 *
 * 用法：node frontend/test/run-isolated.mjs --seed frontend/test/send-burst-contract.mjs
 *      APP_URL=… API_URL=… node frontend/test/send-burst-contract.mjs（直连已起实例）
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

const APP_URL = process.env.APP_URL ?? "http://localhost:5176";
// 缺省走 vite 同源代理（run-isolated 的隔离实例只暴露 appUrl）；直连后端时显式传 API_URL
const API_URL = process.env.API_URL ?? APP_URL;

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 前置：接口活着；取第一个 Agent 与它的第一个项目（无会话态发送要落到某个项目上）。 */
async function preflight() {
  const agents = await (await fetch(`${API_URL}/api/agents`)).json();
  const agentId = agents.items?.[0]?.id;
  if (agentId === undefined) throw new Error("前置失败：没有 Agent（后端没起来或家目录不对）");
  const groups = await (await fetch(`${API_URL}/api/agents/${agentId}/groups`)).json();
  const projectId = groups.items?.[0]?.project?.id;
  if (projectId === undefined) throw new Error("前置失败：该 Agent 没有任何项目");
  return { agentId, projectId };
}

const playwright = await loadPlaywright();
const { agentId, projectId } = await preflight();

const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none"],
});
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();

// ── 拦截与计数 ──────────────────────────────────────────────
const counted = { sessions: 0, messages: [] };   // messages: { followUp: boolean }
let sessionsMode = "delay-ok";                   // "delay-ok" | "fail"
const routeOnce = () => {
  // 幂等：unroute 后重挂，场景间互不串味
  const sessionsPattern = /\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/;
  const messagesPattern = /\/api\/agents\/[^/]+\/sessions\/[^/]+\/messages$/;
  return Promise.all([
    page.route(sessionsPattern, async (route) => {
      counted.sessions += 1;
      if (sessionsMode === "fail") {
        await sleep(300);
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "造失败（夹具）" } }) });
        return;
      }
      await sleep(600);              // 建会话窗口：亚秒级，与真实往返同量级
      await route.continue();
    }),
    page.route(messagesPattern, async (route) => {
      const body = route.request().postDataJSON() ?? {};
      counted.messages.push({ followUp: body.behavior === "followUp" });
      await sleep(120);
      await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ accepted: true }) });
    }),
  ]);
};
const resetCounts = () => { counted.sessions = 0; counted.messages = []; };

const target = `${APP_URL}/?agent=${encodeURIComponent(agentId)}&project=${encodeURIComponent(projectId)}`;
// URL 给了 project 不给 session = 「新建会话」草稿意图（App.tsx 冷启动 ①）：保持无会话态
const composerInput = page.locator("textarea[aria-label='输入消息']");

/** 等一个谓词成立（轮询，不 guess 时序）。 */
async function waitFor(predicate, timeoutMs, label) {
  const t0 = Date.now();
  while (!predicate()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时（${label}）`);
    await sleep(100);
  }
}

try {
  await routeOnce();
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await composerInput.waitFor({ state: "visible", timeout: 20_000 });

  /* ── 场景 A：无会话态 100ms 连发 5 条 ─────────────────────── */
  resetCounts();
  for (let i = 1; i <= 5; i += 1) {
    await composerInput.fill(`连发 ${i}`);
    await composerInput.press("Enter");
    await sleep(100);
  }
  await waitFor(() => counted.messages.length >= 5, 8_000, "5 条 message POST");
  await sleep(300);   // 留出重复提交的暴露窗口：如果实现错了多发了，这里能看见
  const followUps = counted.messages.filter((item) => item.followUp).length;
  check("A1 建会话恰好 1 次（窗口期共享同一次建会话，不建第二个）", counted.sessions === 1, `实际 ${counted.sessions}`);
  check("A2 message POST 恰好 5 次（1 新回合 + 4 入队，不丢不合并）", counted.messages.length === 5, `实际 ${counted.messages.length}`);
  check("A3 首条是新回合、其余全是 followUp 入队", counted.messages.length === 5 && !counted.messages[0].followUp && followUps === 4, `followUp ${followUps}`);
  check("A4 队列峰值 ≥2（4 条 followUp 各自受理）", followUps >= 2, `followUp ${followUps}`);

  /* ── 场景 B：建会话失败 + 窗口期用户又打了字 → 回填不覆盖 ── */
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await composerInput.waitFor({ state: "visible", timeout: 20_000 });
  resetCounts();
  sessionsMode = "fail";
  await composerInput.fill("首条文本");
  await composerInput.press("Enter");            // 首条：清输入 → POST /sessions（300ms 后 500）
  await sleep(50);
  await composerInput.fill("用户手打的字");        // 窗口期：用户又打了字
  await composerInput.press("Enter");            // 第二条：等落定；落定=失败 → 判空回填（非空 → 只 toast）
  await sleep(1_000);                            // 失败 toast（2.6s 存活）+ 两条 catch 跑完
  const valueAfterFail = await composerInput.inputValue();
  check("B1 回填不覆盖：输入框保留手打内容", valueAfterFail === "用户手打的字", `实际「${valueAfterFail}」`);
  // 首条 catch toast 的是服务端错误正文（夹具 500 body），等待者 toast 的是通用文案——两者任一可见即可
  const toastVisible = await page.getByText("造失败（夹具）").first().isVisible().catch(() => false)
    || await page.getByText("发送未完成").first().isVisible().catch(() => false);
  check("B2 失败可见：有错误 toast", toastVisible);
  check("B3 失败路径不发出 message POST", counted.messages.length === 0, `实际 ${counted.messages.length}`);
  sessionsMode = "delay-ok";

  /* ── 场景 C：人速连发无重复提交 ──────────────────────────── */
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await composerInput.waitFor({ state: "visible", timeout: 20_000 });
  resetCounts();
  await composerInput.fill("第一条");
  await composerInput.press("Enter");
  await sleep(900);                              // 建会话（600ms）+ 首条 POST（120ms）落定 → 会话在跑（busy）
  await composerInput.fill("第二条");
  await composerInput.press("Enter");            // 人速第二条：应走 followUp 入队，不再起新回合
  await waitFor(() => counted.messages.length >= 2, 5_000, "第二条提交");
  await sleep(300);
  const cNewTurns = counted.messages.filter((item) => !item.followUp).length;
  check("C1 两条消息 = 1 次建会话", counted.sessions === 1, `实际 ${counted.sessions}`);
  check("C2 两条消息 = 2 次 message POST", counted.messages.length === 2, `实际 ${counted.messages.length}`);
  check("C3 无重复提交：新回合只有 1 个，第二条是 followUp", cNewTurns === 1 && counted.messages[1]?.followUp === true, `新回合 ${cNewTurns}`);
} catch (cause) {
  check("流程跑完（无异常）", false, String(cause));
} finally {
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
