#!/usr/bin/env node
/**
 * 手机返回栈契约（Task 0002 · feature f-ak1atrehekpe）。
 *
 * 锁五条（04-plan 的测试方案）：
 *  1. 列表 → 聊天 → 返回：导航停在 sessions（当前 Agent/项目），不是 projects；
 *  2. 逐层退：sessions → projects → agents → 关闭；三条路径（导航返回 / 右缘滑 / 系统返回）同一套；
 *  3. 深链（`?agent&project&session`）直接进入：无站内历史 → 返回回根（agents）；
 *  4. 草稿不丢：输入一段 → 返回 → 再进同一会话 → 文字仍在（`lifeos.draft.<sessionId>` 未变）；
 *  5. 桌面（isMobile=false）：没有手机返回键，聊天行为不变。
 *
 * 运行：`APP_URL=http://127.0.0.1:<vite> node frontend/test/back-stack.mjs`
 * 起 dev server 的方式同 `frontend/test/mobile-contract.mjs`（默认 http://localhost:5173）。
 *
 * 活性：把 `mobileChatBackTargetOf` 改回恒 `"projects"`，第 1 条必红；
 * 把 `!fromNav` 分支删掉（深链也去 sessions），第 3 条必红。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};

/** 同一个入口坐标（agent/project/session）——比整串 URL 稳，避免编码/参数顺序的假红。 */
const sameEntry = (url, expected) => {
  const now = new URL(url);
  const want = new URL(expected);
  return ["agent", "project", "session"].every((key) => now.searchParams.get(key) === want.searchParams.get(key));
};

/** 找一个「至少有一条会话」的 Agent×项目，返回它的入口坐标（不依赖这台机器的第一条恰好有会话）。 */
const findTarget = async (page) => page.evaluate(async () => {
  const agents = await (await fetch("/api/agents")).json();
  for (const agent of agents.items ?? []) {
    const projects = await (await fetch(`/api/agents/${encodeURIComponent(agent.id)}/projects`)).json();
    for (const project of projects.items ?? []) {
      const sessions = await (await fetch(`/api/agents/${encodeURIComponent(agent.id)}/projects/${encodeURIComponent(project.id)}/sessions`)).json();
      const session = (sessions.items ?? []).find((item) => typeof item.sessionId === "string");
      if (session !== undefined) {
        return {
          agent: agent.id,
          project: project.id,
          projectName: project.name ?? project.id,
          session: session.sessionId,
          title: session.title?.display ?? session.title?.raw ?? session.sessionId,
        };
      }
    }
  }
  return null;
});

const mobileContext = () => browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const levelOf = async (page) => {
  const nav = page.locator('[data-testid="mobile-nav"]');
  return (await nav.count()) === 0 ? undefined : nav.getAttribute("data-mobile-level");
};
/** 等某一级出现（布尔返回，不让断言因为 waitFor 超时而变成“链路崩了”）。 */
const waitLevel = async (page, level, timeout = 10_000) => {
  await page.waitForFunction((want) => document.querySelector(`[data-testid="mobile-nav"][data-mobile-level="${want}"]`) !== null, level, { timeout }).catch(() => false);
  return (await levelOf(page)) === level;
};

/** 右缘向左滑（与 mobile-contract 同一套合成触摸；走 `useEdgeBack` 的真实监听器）。 */
const edgeSwipe = async (page) => page.evaluate(() => {
  const w = window.innerWidth;
  const make = (x) => new Touch({ identifier: 1, target: document.body, clientX: x, clientY: 400, screenX: x, screenY: 400, pageX: x, pageY: 400 });
  window.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [make(w - 5)], targetTouches: [make(w - 5)], changedTouches: [make(w - 5)] }));
  window.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, cancelable: true, touches: [make(w - 80)], targetTouches: [make(w - 80)], changedTouches: [make(w - 80)] }));
  window.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [make(w - 80)] }));
  return true;
}).catch(() => false);

const browser = await chromium.launch({ headless: true });

/** 测试 1/2/4 共用一条连续链路：草稿入口 → 导航下钻 → 会话 → 返回 → 逐层退 → 草稿。 */
let sessionForDeepLink;
let agentForDeepLink;
let projectForDeepLink;
try {
  const context = await mobileContext();
  const page = await context.newPage();
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  const target = await findTarget(page);
  if (target === null) {
    check("0 夹具：至少一个 Agent×项目有会话", false, "接口里找不到任何会话，无法测返回栈");
  } else {
    check("0 夹具：至少一个 Agent×项目有会话", true, `${target.agent}/${target.project}/${target.session}`);
    // 草稿入口（URL 有 project 无 session，`entry-target` ③）：头部是「打开导航」。
    const draftUrl = `${APP_URL}/?${new URLSearchParams({ agent: target.agent, project: target.project }).toString()}`;
    await page.goto(draftUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelector('[data-testid="mobile-chat-back"],button[aria-label="打开导航"]') !== null, null, { timeout: 60_000 });
    await page.waitForTimeout(400);

    const menu = page.getByRole("button", { name: "打开导航" });
    check("1a 草稿入口头部是「打开导航」（没有会话）", (await menu.count()) === 1);
    await menu.first().click();
    await page.waitForSelector('[data-testid="mobile-nav"][data-mobile-level="agents"]', { timeout: 10_000 });

    // 下钻：当前助手 → 目标项目 → 选一条会话。等每一级真的渲染出来再点下一级。
    await page.locator('[data-testid="mobile-agent-row"][aria-current="true"]').first().click();
    await page.waitForSelector('[data-testid="mobile-nav"][data-mobile-level="projects"]', { timeout: 10_000 });
    const projectRow = page.locator('[data-testid="mobile-project-row"]').filter({ hasText: target.projectName }).first();
    check("1b 目标项目行存在", (await projectRow.count()) === 1, target.projectName);
    await projectRow.click();
    await page.waitForSelector('[data-testid="mobile-nav"][data-mobile-level="sessions"]', { timeout: 10_000 });
    const firstSessionRow = page.locator('[data-testid="mobile-session-row"]').first();
    check("1c 会话级有可点的会话行", (await firstSessionRow.count()) > 0);
    const openedRowText = (await firstSessionRow.innerText()).trim();
    await firstSessionRow.click();
    await page.getByTestId("mobile-chat-back").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(500);

    /*
     * 不依赖 URL 来认会话：`dismissMobile` 消费 nav sentinel 时先 `history.back()`，
     * 而 URL-sync effect 可能把新会话写在前一个 entry 上——导航选会话后 URL 仍可能是进抽屉前那条
     * （既有行为，与本任务无关；已记进 log 的遗留）。用夹具的 session + 头部标题认人。
     */
    sessionForDeepLink = target.session;
    agentForDeepLink = target.agent;
    projectForDeepLink = target.project;
    const chatUrl = page.url();
    const headerTitle = (await page.locator('[data-shot-mask="header-data"] h1').first().innerText()).trim();
    check("1d 从导航选会话后进入聊天（头部是该会话）", headerTitle.includes(openedRowText) || openedRowText.includes(headerTitle), `${headerTitle} / ${openedRowText}`);

    // ── 断言 1：列表 → 聊天 → 返回 → sessions（当前 Agent/项目不变）──────────────
    const back = page.getByTestId("mobile-chat-back");
    const backBox = await back.boundingBox();
    check("1e 返回键命中区 ≥44×44", backBox !== null && backBox.width >= 44 && backBox.height >= 44,
      backBox === null ? "取不到布局盒" : `${Math.round(backBox.width)}x${Math.round(backBox.height)}`);
    await back.click();
    await waitLevel(page, "sessions", 5_000);
    check("1 列表→聊天→返回：落在会话级（不是项目级）", (await levelOf(page)) === "sessions", String(await levelOf(page)));
    check("1f 返回后 Agent/项目/会话不变", sameEntry(page.url(), chatUrl), page.url());
    const currentRow = page.locator('[data-testid="mobile-session-row"][aria-current="true"]');
    const currentRowText = (await currentRow.innerText().catch(() => "")).trim();
    check("1g 会话级标出了刚打开的会话（同一行标题 + aria-current）",
      (await currentRow.count()) === 1 && currentRowText !== "" && currentRowText === openedRowText, `${currentRowText} / ${openedRowText}`);
    const subtitle = await page.locator('[data-testid="mobile-nav"] header p').nth(1).innerText();
    check("1h 会话级的副标题是当前项目", subtitle.includes(target.projectName), subtitle);

    // ── 断言 2：逐层退（导航返回 → 右缘滑 → 系统返回），一次只退一层 ─────────────
    await page.getByRole("button", { name: "返回上一级" }).click();
    await waitLevel(page, "projects", 5_000);
    check("2a 导航返回：sessions → projects", (await levelOf(page)) === "projects", String(await levelOf(page)));
    const swiped = await edgeSwipe(page);
    await page.waitForTimeout(500);
    check("2b 右缘滑：projects → agents", swiped && (await levelOf(page)) === "agents", `${swiped} / ${String(await levelOf(page))}`);
    await page.goBack();
    await page.waitForTimeout(500);
    check("2c 系统返回：agents → 关闭（不退出应用）", (await page.locator('[data-testid="mobile-nav"]').count()) === 0 && sameEntry(page.url(), chatUrl), page.url());
    check("2d 关闭导航后聊天页仍在（返回键可见）", (await page.getByTestId("mobile-chat-back").count()) === 1);

    // ── 断言 4：草稿不丢（返回 → 再进同一会话）────────────────────────────────
    if (sessionForDeepLink !== undefined) {
      const draft = `返回栈草稿-${Date.now()}`;
      const textarea = page.locator('[data-testid="composer"] textarea').first();
      await textarea.fill(draft);
      await page.waitForTimeout(250);
      /*
       * 从草稿键反认**实际打开的**会话 id：导航里可能有多条同名会话，
       * URL 又不一定跟着更新（见上一条注释），不能拿夹具的第一条当答案。
       */
      const draftKey = await page.evaluate((value) => Object.keys(localStorage)
        .find((key) => key.startsWith("lifeos.draft.") && localStorage.getItem(key) === value), draft);
      const openedId = typeof draftKey === "string" && draftKey.startsWith("lifeos.draft.") ? draftKey.slice("lifeos.draft.".length) : undefined;
      if (openedId !== undefined) sessionForDeepLink = openedId;
      check("4a 输入后草稿落到 lifeos.draft.<sessionId>", openedId !== undefined, String(draftKey));
      await page.getByTestId("mobile-chat-back").click();
      await page.waitForSelector('[data-testid="mobile-nav"][data-mobile-level="sessions"]', { timeout: 10_000 });
      await page.locator('[data-testid="mobile-session-row"][aria-current="true"]').first().click();
      await page.waitForTimeout(800);
      const value = await page.locator('[data-testid="composer"] textarea').first().inputValue();
      check("4 返回再进同一会话：草稿仍在", value === draft, value);
    } else {
      check("4 返回再进同一会话：草稿仍在", false, "上一步没打开会话，无法验证草稿");
    }
  }
  await context.close();
} catch (error) {
  check("链路执行", false, String(error));
}

// ── 断言 3：深链直接进入（无站内历史）→ 返回回根（agents）──────────────────────
if (sessionForDeepLink !== undefined && agentForDeepLink !== undefined && projectForDeepLink !== undefined) {
  try {
    const context = await mobileContext();
    const page = await context.newPage();
    const deepUrl = `${APP_URL}/?${new URLSearchParams({ agent: agentForDeepLink, project: projectForDeepLink, session: sessionForDeepLink }).toString()}`;
    await page.goto(deepUrl, { waitUntil: "networkidle" });
    await page.getByTestId("mobile-chat-back").waitFor({ timeout: 30_000 });
    check("3a 深链进入后是聊天页（返回键可见）", (await page.getByTestId("mobile-chat-back").count()) === 1);
    await page.getByTestId("mobile-chat-back").click();
    await waitLevel(page, "agents", 5_000);
    check("3 深链（无历史）→ 返回回根（agents）", (await levelOf(page)) === "agents", String(await levelOf(page)));
    check("3b 深链返回不改 URL", sameEntry(page.url(), deepUrl), page.url());
    await page.getByRole("button", { name: "关闭导航" }).click();
    await page.waitForTimeout(300);
    check("3c 根级关闭导航：留在应用内", (await page.locator('[data-testid="mobile-nav"]').count()) === 0 && sameEntry(page.url(), deepUrl), page.url());
    await context.close();
  } catch (error) {
    check("深链链路执行", false, String(error));
  }
} else {
  check("3 深链（无历史）→ 返回回根（agents）", false, "没有可用的深链坐标");
}

// ── 断言 5：桌面不受影响（isMobile=false 时没有手机返回键）────────────────────
if (sessionForDeepLink !== undefined && agentForDeepLink !== undefined && projectForDeepLink !== undefined) {
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const deepUrl = `${APP_URL}/?${new URLSearchParams({ agent: agentForDeepLink, project: projectForDeepLink, session: sessionForDeepLink }).toString()}`;
    await page.goto(deepUrl, { waitUntil: "networkidle" });
    await page.locator('[data-testid="composer"]').first().waitFor({ timeout: 30_000 });
    check("5 桌面：没有手机返回键 / 手机导航", (await page.getByTestId("mobile-chat-back").count()) === 0 && (await page.locator('[data-testid="mobile-nav"]').count()) === 0);
    check("5b 桌面：URL 与聊天内容不变", sameEntry(page.url(), deepUrl), page.url());
    await context.close();
  } catch (error) {
    check("桌面链路执行", false, String(error));
  }
} else {
  check("5 桌面：没有手机返回键 / 手机导航", false, "没有可用的深链坐标");
}

console.log(`\n${failures.length === 0 ? "全部通过" : `${failures.length} 条失败：${failures.join(" · ")}`}`);
await browser.close();
process.exit(failures.length === 0 ? 0 : 1);
